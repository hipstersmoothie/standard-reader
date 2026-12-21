/**
 * Shared read-model query helpers for the data layer (`APP_VISION.md` §5).
 *
 * These are pure functions over the Drizzle client + schema (threaded in from a
 * server fn's `dbMiddleware` context), so the same logic backs both the Home
 * rails and the Discover sections without duplicating SQL. The discovery
 * rankings here are reads over the precomputed aggregates (`publication_stats`,
 * `publication_cosubscriptions`, `publication_corecommends`, `documents.trending_score`).
 * Likes (`site.standard.graph.recommend`) feed trending, popularity, and personalized rails
 * alongside subscriptions and Constellation Bluesky backlink counts (precomputed on recompute).
 * Discover rails dedupe against the trending set so Recommended / social-proof
 * rails stay distinct.
 */

import type { SQL } from "drizzle-orm";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  NETWORK_DOCUMENT_COUNT_KEY,
  NETWORK_DOCUMENT_COUNT_NO_WEB_BRIDGE_KEY,
  UNTAGGED_LANGUAGE_KEY,
  networkDocumentCountLanguageKey,
} from "#/db/schema/network-stats";
import type {
  ArticleCard,
  Db,
  ProfileSummary,
  PublicationCard,
  Schema,
} from "#/integrations/tanstack-query/api-shapes";
import {
  articleCardColumns,
  articleQueueCardColumns,
  documentIsCollectionColumn,
  documentRecommendCountSql,
  publicationCardColumns,
  publicationSortNameSql,
  toArticleCard,
  toPublicationCard,
} from "#/integrations/tanstack-query/api-shapes";
import type { BridgeExclusion } from "#/lib/atproto/bridged-repo";
import {
  bridgeHandlePattern,
  isExcludedBridgeHandle,
} from "#/lib/atproto/bridged-repo";
import { EXCLUDED_PUBLICATION_URL_PATTERN } from "#/lib/publication/exclusions";
import { atUriAuthoritySql, notBlockedByViewer } from "#/server/blocks/blocks";
import { notMutedByViewer } from "#/server/mutes/mutes";
import {
  notAdultArticleWhere,
  notAdultDocumentSql,
  notAdultPublicationSql,
  notAdultPublicationWhere,
} from "#/server/reader/adult-filters";
import { documentPublishedNotInFuture } from "#/server/reader/document-filters";
import {
  documentInLanguagesSql,
  documentInLanguagesWhere,
} from "#/server/reader/language-filters";
import {
  discoverEligibleArticleWhere,
  discoverEligiblePublicationWhere,
  notBridgedArticleWhere,
  notBridgedPublicationOwnerWhere,
  notBridgedPublicationWhere,
} from "#/server/reader/publication-filters";
import {
  publicationSearchMatchSql,
  publicationSearchRankSql,
  publicationSearchTerms,
} from "#/server/reader/publication-search";
import {
  ROTATION_POOL_MULTIPLIER,
  rotateRail,
  rotationSeed,
} from "#/server/reader/rail-rotation";
import {
  notSpamAccountSql,
  notSpamDocumentSql,
} from "#/server/reader/spam-filters";
import {
  MIN_ARTICLE_RECOMMENDERS,
  TRENDING_MAX_AGE_DAYS,
  WEEK_BACKLINK_WEIGHT,
  WEEK_HALF_LIFE_HOURS,
  WEEK_MIN_BODY_BYTES,
  applyTrendingDiversityCaps,
  AUTHOR_BURST_HOURS,
  AUTHOR_BURST_POSTS,
  MAX_PER_SOURCE_ON_PAGE,
  halfLifeDecaySql,
  trendingFetchPoolSize,
} from "#/server/reader/trending-scoring";

/** Blend weights for personalized publication ranking (tunable). */
const RECOMMENDATION_BLEND = {
  cosub: 1,
  corecommend: 1.5,
  coReaderLike: 2,
  coReaderFollow: 2,
} as const;

/**
 * When the subscription cutoff ("count old posts as unread" = off) is applied,
 * each union branch over-fetches by this multiple so the page still fills after
 * the cutoff removes pre-subscription rows. The cutoff is applied *after* the
 * union on the bounded candidate pool (not inside each branch — see
 * {@link buildFollowFeedCandidateSql}), so a small pool absorbs the removed rows
 * without an extra round trip. 5× is generous for the perf account; the pool
 * stays tiny (≤ 5·page) so the cutoff joins are cheap.
 */
const CUTOFF_POOL_MULT = 5;

/**
 * Ranking for a plain (non-follow-feed) article list.
 *
 * - `recent` — newest first (`published_at desc`). The default everywhere.
 * - `trending` — precomputed `documents.trending_score` first, then recency.
 *   The score is only maintained for the 4-day discover slice (see
 *   `recompute.ts`), so this ranks rather than filters: currently-hot articles
 *   float to the top and everything else keeps its chronological order, which
 *   keeps the list paginable instead of near-empty on a niche tag.
 * - `popular` — all-time likes (`recommends`), then Bluesky backlinks, then
 *   recency. Computed live because `distinct_recommender_count` shares
 *   `trending_score`'s 4-day staleness and would rank an all-time list wrong.
 *
 * PERF: `popular` sorts on a correlated subquery, so Postgres evaluates it for
 * every row the `WHERE` admits — not just the page. That is fine for a filtered
 * list (today: one tag, served by `documents_tags_norm_idx`, with each count an
 * index-only scan on the partial `recommends_doc_recommender_created_idx`), but
 * do NOT reach for it on an unfiltered feed; pre-aggregate instead.
 */
export type ArticleCardSort = "recent" | "trending" | "popular";

export interface ArticleCardQuery {
  /** Restrict to documents in these publications (e.g. a reader's follows). */
  publicationUris?: Array<string>;
  /** When set, only documents this DID has NOT marked read (unread filter). */
  unreadForDid?: string;
  /**
   * When set, each card carries this DID's `isRead` flag (computed inline) so
   * the UI can render real read state on first paint without a follow-up query.
   */
  readForDid?: string;
  /** Only documents flagged featured (for the masthead lead). */
  featuredOnly?: boolean;
  /** Only documents that belong to a discover-eligible publication. */
  discoverOnly?: boolean;
  /**
   * Drop documents authored by — or published under — one of Bridgy Fed's bulk
   * web-bridge mirrors (`*.web.brid.gy`), for a reader who turned "Hide
   * mirrored websites" on (see `#/lib/exclude-web-bridge`). Network-wide
   * surfaces only: callers pass it alongside `discoverOnly` / `tag`, never on
   * the follow feed, where every source is one the reader chose.
   */
  excludeBridged?: BridgeExclusion;
  /**
   * Show only an author's newest few posts from any one stretch of hours — see
   * {@link notBuriedByAuthorWhere}. For the signed-out feeds, where a reader
   * follows nobody and can mute nobody.
   */
  limitAuthorBursts?: boolean;
  /**
   * Drop adult content whatever the bridge setting — for network-wide Latest,
   * which hides it from everyone, and the OPDS catalog, which is public but
   * carries its own rule for mirrors. Other surfaces only hide it signed out,
   * through `excludeBridged: "signed-out"`. Never pass it on the follow feed.
   */
  excludeAdult?: boolean;
  /**
   * Restrict to documents written in one of these languages, for a reader who
   * picked some in Settings → Feed → Languages (see
   * `#/server/reader/language-filters`). Untagged documents always pass.
   *
   * Same rule as {@link excludeBridged}: network-wide surfaces only. Callers
   * pass it alongside `discoverOnly` / `tag`, never on the follow feed.
   */
  languages?: ReadonlyArray<string>;
  /** Match documents whose `tags` array includes this label (case-insensitive). */
  tag?: string;
  /**
   * Only documents with a body the app can render (`has_renderable_body`).
   *
   * For the OPDS catalog and the EPUB/CBZ downloads, where an entry the reader
   * cannot take offline is dead weight: catalog clients show a download button
   * for every entry, and a bridged link post has nothing to put behind it. Off
   * everywhere else — a feed row for an external post is useful, it just links
   * out.
   */
  renderableOnly?: boolean;
  /**
   * Followed-user DIDs. When present (even alongside `publicationUris`), the
   * query switches to "follow-feed union" mode: it returns documents authored
   * by these users OR recommended by them OR belonging to `publicationUris`,
   * ordered by a computed `feedAt` (the document's `publishedAt` for the first
   * two sources, the latest followed-user recommend `createdAt` for the third).
   */
  followedUserDids?: Array<string>;
  /**
   * When false, suppress unread state (dot + `unreadForDid` filter) for
   * documents published before the reader subscribed to their source. Defaults
   * to today's behaviour. See {@link UnreadCutoffOpts}.
   */
  countOldPostsAsUnread?: boolean;
  /**
   * Ranking for the plain (non-follow-feed) path. Ignored in follow-feed union
   * mode, which is always ordered by its computed `feedAt`. Defaults to
   * `recent`.
   */
  sort?: ArticleCardSort;
  /**
   * The reader this page is being rendered for. Documents by an account they
   * are blocked from — in either direction — are excluded in SQL rather than
   * dropped afterwards, so a block never shortens a page or strands results
   * behind an offset. See {@link notBlockedByViewer}.
   *
   * Distinct from `readForDid` / `unreadForDid`, which are about read state:
   * blocks apply whether or not the reader tracks reading, and to signed-in
   * readers on discover surfaces where the other two are unset.
   */
  viewerDid?: string;
  /**
   * The reader this page is being rendered for, for mute filtering. Documents
   * by a muted user, from a publication a muted user owns, or in a muted
   * publication are excluded in SQL for the same reason as `viewerDid`.
   *
   * **Resolve through `muteFilterDid`, never a raw session DID** — the
   * predicate is correlated subqueries per candidate row, and the gate is what
   * keeps readers who mute nothing from paying for it. See
   * {@link notMutedByViewer}.
   */
  muterDid?: string;
  limit: number;
  offset?: number;
}

/**
 * Options controlling subscription-cutoff suppression of unread state. When
 * `countOldPostsAsUnread` is false, a document published *before* the reader
 * subscribed to its source (publication subscription or author follow) is
 * treated as read — no dot, not counted — without any read record being written
 * (turning the preference back on restores the dot). See
 * `#/lib/count-old-posts-as-unread`. Defaults to today's behaviour: everything
 * a source ever posted counts as unread until read.
 */
export interface UnreadCutoffOpts {
  countOldPostsAsUnread?: boolean;
}

/**
 * Scalar subquery: the earliest moment a source the reader follows began
 * surfacing a document — `min(coalesce(created_at, indexed_at))` across *every*
 * followed source that can surface it: an active subscription to `pubUriExpr`,
 * and an active user-follow of the document's author (`authorDidExpr`), of a
 * credited contributor, or of a recommender.
 *
 * All four branches matter: a document reaches the follow feed through any of
 * them (see {@link followFeedUnionSql}), so omitting one leaves a document whose
 * *only* followed source is a recommend/contributor credit with a `NULL` cutoff.
 * `NULL` means "no followed source" (e.g. a discover card) and callers leave
 * unread state alone — so a missing branch silently exempts those documents from
 * the cutoff and counts a followed user's back catalogue of recommends as
 * unread.
 *
 * `pubUriExpr` / `authorDidExpr` / `docUriExpr` are the outer publication-uri /
 * author-did / document-uri column expressions to correlate on (e.g.
 * `"documents"."publication_uri"`, or a CTE's `cand.publication_uri`).
 *
 * SLOW PER-ROW FORM. Because this is a correlated scalar subquery, Postgres
 * can't combine it with an indexed `ORDER BY published_at DESC LIMIT` scan — it
 * runs the 4-branch union once per candidate row and walks the whole `documents`
 * table (verified ~1.6s for the perf account vs ~3.7ms without it). Retained
 * only for the weekly digest ({@link documentUnreadWhere} /
 * {@link documentReadExistsColumn} called with `countOldPostsAsUnread:false},
 * which is a batched offline run, not a per-request feed read). The hot feed
 * paths — {@link selectFollowFeedCandidateUris} and {@link countFollowedDocuments}
 * — use the fast per-source-join equivalent (four small precomputed cutoff CTEs
 * joined to the candidate set). Extend that join pattern for new feed-path
 * cutoff work; do NOT add new hot-path callers of this subquery.
 */
function readerSourceCutoffSql(
  schema: Schema,
  readerDid: string,
  pubUriExpr: SQL,
  authorDidExpr: SQL,
  docUriExpr: SQL,
): SQL {
  const sub = schema.subscriptions;
  const uf = schema.userFollows;
  const rec = schema.recommends;
  const dc = schema.documentContributors;
  return sql`(
    select min(cutoff) from (
      select min(coalesce(${sub.createdAt}, ${sub.indexedAt})) as cutoff
      from ${sub}
      where ${sub.subscriberDid} = ${readerDid}
        and ${sub.publicationUri} = ${pubUriExpr}
        and ${sub.deleted} = false
      union all
      select min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
      from ${uf}
      where ${uf.followerDid} = ${readerDid}
        and ${uf.subjectDid} = ${authorDidExpr}
        and ${uf.deleted} = false
      union all
      select min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
      from ${uf}
      join ${dc} on ${dc.did} = ${uf.subjectDid}
      where ${uf.followerDid} = ${readerDid}
        and ${uf.deleted} = false
        and ${dc.documentUri} = ${docUriExpr}
      union all
      select min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
      from ${uf}
      join ${rec} on ${rec.recommenderDid} = ${uf.subjectDid}
        and ${rec.deleted} = false
      where ${uf.followerDid} = ${readerDid}
        and ${uf.deleted} = false
        and ${rec.documentUri} = ${docUriExpr}
    ) c
  )`;
}

/**
 * `NOT EXISTS` predicate: the reader has no (non-deleted) `reads` row for
 * `"documents"."uri"`. Cheap and index-served. Qualifies the outer
 * `documents.uri` — unqualified `${d.uri}` in a subquery compiles to `"uri"`
 * and breaks correlation.
 */
function documentNotReadWhere(schema: Schema, readForDid: string): SQL {
  const r = schema.reads;
  return sql`not exists(
    select 1
    from ${r}
    where ${r.documentUri} = "documents"."uri"
      and ${r.ownerDid} = ${readForDid}
      and ${r.deleted} = false
  )`;
}

/**
 * Inline `isRead` for a reader. Qualifies the outer `documents.uri` — unqualified
 * `${d.uri}` in a subquery compiles to `"uri"` and breaks correlation. When
 * `countOldPostsAsUnread` is false, also reports pre-subscription posts as read
 * (see {@link UnreadCutoffOpts}).
 */
function documentReadExistsColumn(
  schema: Schema,
  readForDid: string,
  opts?: UnreadCutoffOpts,
): SQL<boolean> {
  const readExists = sql`not (${documentNotReadWhere(schema, readForDid)})`;
  if (opts?.countOldPostsAsUnread === false) {
    const cutoff = readerSourceCutoffSql(
      schema,
      readForDid,
      sql`"documents"."publication_uri"`,
      sql`"documents"."did"`,
      sql`"documents"."uri"`,
    );
    return sql<boolean>`(${readExists} or (
      ${cutoff} is not null and "documents"."published_at" < ${cutoff}
    ))`.mapWith(Boolean);
  }
  return sql<boolean>`${readExists}`.mapWith(Boolean);
}

/**
 * `NOT EXISTS` predicate excluding documents this reader has already read (and,
 * when `countOldPostsAsUnread` is false, documents published before the reader
 * subscribed to their source). Same correlated subquery as
 * {@link documentReadExistsColumn} but as a WHERE condition — used by the weekly
 * digest so it never re-surfaces read articles. A no-op for readers who don't
 * track reading history (no `reads` rows exist).
 *
 * NOTE: the cutoff branch here is the slow per-row correlated form
 * ({@link readerSourceCutoffSql}). It is fine for the weekly digest (one batched
 * run per reader, not a per-request feed read), but the hot feed paths
 * (`selectFollowFeedCandidateUris`, `countFollowedDocuments`) use the fast
 * per-source-join equivalent instead. Extend that join pattern rather than
 * calling this from a new hot path.
 */
function documentUnreadWhere(
  schema: Schema,
  readForDid: string,
  opts?: UnreadCutoffOpts,
): SQL {
  const notRead = documentNotReadWhere(schema, readForDid);
  if (opts?.countOldPostsAsUnread === false) {
    const cutoff = readerSourceCutoffSql(
      schema,
      readForDid,
      sql`"documents"."publication_uri"`,
      sql`"documents"."did"`,
      sql`"documents"."uri"`,
    );
    return sql`(${notRead} and (
      ${cutoff} is null or "documents"."published_at" >= ${cutoff}
    ))`;
  }
  return notRead;
}

/**
 * The follow-feed source set as an index-friendly `UNION` of two subqueries,
 * each producing `(uri, published_at, publication_uri, did)` (the latter two let
 * callers correlate the reader's subscription cutoff — see
 * {@link readerSourceCutoffSql}):
 *   1. Direct sources — documents in a followed publication OR authored by a
 *      followed user (served by the publication/author/published indexes).
 *   2. Recommend-sourced — documents recommended by a followed user (a tiny
 *      aggregate over `recommends`, filtered to followed recommenders).
 *
 * Shared by the feed page, the follow counts, and the unread-uri list. Kept as a
 * `UNION` (not an `OR ... EXISTS` predicate) because the OR form forces Postgres
 * to seq-scan `documents` and evaluate a correlated `EXISTS` per row (~1–2s on a
 * large corpus); the union lets each branch use its index. Callers wrap this in
 * a CTE and add their own read-state join / ordering / limit.
 */
function followFeedUnionSql(
  schema: Schema,
  publicationUris: Array<string>,
  followedUserDids: Array<string>,
): SQL {
  const d = schema.documents;
  const rec = schema.recommends;
  const directParts: Array<SQL> = [inArray(d.did, followedUserDids)];
  if (publicationUris.length > 0) {
    directParts.push(inArray(d.publicationUri, publicationUris));
  }
  const directOr = or(...directParts) ?? sql`false`;
  const base = and(eq(d.deleted, false), documentPublishedNotInFuture(d));
  return sql`(
    select ${d.uri} as uri, ${d.publishedAt} as published_at,
           ${d.publicationUri} as publication_uri, ${d.did} as did
    from ${d}
    where ${base} and (${directOr})
    union
    select ${d.uri} as uri, ${d.publishedAt} as published_at,
           ${d.publicationUri} as publication_uri, ${d.did} as did
    from ${d}
    join ${creditedDocumentUrisSql(schema, followedUserDids)} fc
      on fc.document_uri = ${d.uri}
    where ${base}
    union
    select ${d.uri} as uri, ${d.publishedAt} as published_at,
           ${d.publicationUri} as publication_uri, ${d.did} as did
    from ${d}
    join (
      select ${rec.documentUri} as document_uri
      from ${rec}
      where ${inArray(rec.recommenderDid, followedUserDids)} and ${eq(rec.deleted, false)}
      group by ${rec.documentUri}
    ) fr on fr.document_uri = ${d.uri}
    where ${base}
  )`;
}

/**
 * Documents crediting any of these DIDs as a contributor
 * (`site.standard.document#contributor[]`) — guest posts and co-writes that live
 * in someone *else's* repo, so `documents.did` never names them.
 *
 * Always joined as its own union branch, never `or`-ed against
 * `documents.did`: the `or` is unindexable and costs a full seq-scan of
 * `documents` (see {@link followFeedUnionSql}). This branch rides
 * `document_contributors_did_idx` and is empty for most readers' follow sets.
 */
function creditedDocumentUrisSql(schema: Schema, dids: Array<string>): SQL {
  const dc = schema.documentContributors;
  return sql`(
    select ${dc.documentUri} as document_uri
    from ${dc}
    where ${inArray(dc.did, dids)}
    group by ${dc.documentUri}
  )`;
}

/** Read rows off a drizzle `db.execute` result (array or `{ rows }`). */
function executeRows<T>(result: unknown): Array<T> {
  if (Array.isArray(result)) return result as Array<T>;
  return ((result as { rows?: Array<T> }).rows ?? []) as Array<T>;
}

/**
 * Ordered page of document URIs for the follow-feed union, computed cheaply.
 *
 * The naive union — `WHERE pub OR author OR recommended ORDER BY <computed feedAt>`
 * — is unindexable on the sort key, so Postgres materializes and sorts every
 * matching row (100k+ for an active reader). Instead we union two index-friendly
 * branches and take the top of each:
 *   1. Direct sources (followed publications OR authored-by-followed) ordered by
 *      `published_at` — served by the published/publication/author indexes.
 *   2. Recommend-sourced — a tiny aggregate over `recommends` (followed
 *      recommenders only) ordered by the recommend time.
 * Merging two `limit+offset`-capped branches sorts at most `2·(limit+offset)`
 * rows, turning a ~2s scan into a ~100ms keyset read. `feedAt` = the doc's
 * publish time for direct sources, the latest followed recommend time otherwise.
 *
 * Unread filter + cutoff: the `NOT EXISTS reads` predicate is cheap and always
 * pushed into each branch's `WHERE` when `unreadForDid` is set. The subscription
 * cutoff (`countOldPostsAsUnread === false`) is the expensive part — built only
 * when `suppressOld`, via four small precomputed cutoff CTEs joined per branch
 * (mirrors {@link countFollowedDocuments}). This replaces a per-row correlated
 * subquery that defeated the `ORDER BY published_at DESC LIMIT` index scan
 * (~1.6s → ~110ms for the perf account). The no-cutoff path is untouched.
 */
async function selectFollowFeedCandidateUris(
  db: Db,
  schema: Schema,
  opts: {
    publicationUris: Array<string>;
    followedUserDids: Array<string>;
    featuredOnly?: boolean;
    unreadForDid?: string;
    countOldPostsAsUnread?: boolean;
    /** See {@link ArticleCardQuery.renderableOnly}. */
    renderableOnly?: boolean;
    /** See {@link ArticleCardQuery.viewerDid}. */
    viewerDid?: string;
    /** See {@link ArticleCardQuery.muterDid}. */
    muterDid?: string;
    limit: number;
    offset: number;
  },
): Promise<Array<string>> {
  const rows = await db.execute<{ uri: string }>(
    buildFollowFeedCandidateSql(schema, opts),
  );
  return executeRows<{ uri: string }>(rows).map((row) => row.uri);
}

/**
 * Builds the candidate-URI SQL for {@link selectFollowFeedCandidateUris}.
 * Extracted so the same parameterized SQL can be wrapped in
 * `EXPLAIN (ANALYZE, BUFFERS)` by the gated perf benchmark
 * (`queries.explain.test.ts`) without reconstructing it by hand.
 */
export function buildFollowFeedCandidateSql(
  schema: Schema,
  opts: {
    publicationUris: Array<string>;
    followedUserDids: Array<string>;
    featuredOnly?: boolean;
    unreadForDid?: string;
    countOldPostsAsUnread?: boolean;
    /** See {@link ArticleCardQuery.renderableOnly}. */
    renderableOnly?: boolean;
    /** See {@link ArticleCardQuery.viewerDid}. */
    viewerDid?: string;
    /** See {@link ArticleCardQuery.muterDid}. */
    muterDid?: string;
    limit: number;
    offset: number;
  },
): SQL {
  const d = schema.documents;
  const rec = schema.recommends;
  const sub = schema.subscriptions;
  const uf = schema.userFollows;
  const dc = schema.documentContributors;
  const { publicationUris, followedUserDids } = opts;
  const k = opts.limit + opts.offset;

  // The unread filter has two concerns: (1) NOT EXISTS a reads row — cheap and
  // index-served, pushed into `base` when `unreadForDid` is set; and (2) the
  // subscription-cutoff ("count old posts as unread" = off), which is the
  // expensive part. Splitting them keeps the common no-cutoff path (existing
  // readers default `countOldPostsAsUnread=true`) on the fast ~3.7ms index scan.
  const suppressOld =
    Boolean(opts.unreadForDid) && opts.countOldPostsAsUnread === false;

  const base: Array<SQL> = [
    eq(d.deleted, false),
    documentPublishedNotInFuture(d),
  ];
  if (opts.featuredOnly) base.push(eq(d.featured, true));
  if (opts.renderableOnly) base.push(eq(d.hasRenderableBody, true));
  if (opts.unreadForDid)
    base.push(documentNotReadWhere(schema, opts.unreadForDid));
  // Applied to every union branch, not just the direct one: a followed
  // publication can carry a guest post by an account the reader blocks, and a
  // followed user can recommend one. Both the author and the publication's
  // owner are checked — a guest post carries the owner in its byline.
  //
  // Reached only through `blockFilterDid`, so this never enters the lateral for
  // a reader who blocks nobody. That gate is what makes it safe to add a
  // correlated predicate to `baseWhere` at all: see the strategy note below.
  if (opts.viewerDid) {
    base.push(
      notBlockedByViewer(
        schema,
        opts.viewerDid,
        sql`${d.did}`,
        atUriAuthoritySql(sql`${d.publicationUri}`),
      ),
    );
  }
  // Same union-branch reasoning as blocks: a followed publication can carry a
  // guest post by a muted author, and a followed user can recommend into a
  // muted publication. Reached only through `muteFilterDid`.
  if (opts.muterDid) {
    base.push(
      notMutedByViewer(schema, opts.muterDid, {
        authorDidExpr: sql`${d.did}`,
        ownerDidExpr: atUriAuthoritySql(sql`${d.publicationUri}`),
        pubUriExpr: sql`${d.publicationUri}`,
        textExprs: [sql`${d.title}`, sql`${d.description}`],
      }),
    );
  }
  const baseWhere = and(...base) ?? sql`true`;

  // Cutoff strategy: apply the cutoff AFTER the union, on a small bounded
  // candidate pool — NOT inside each union branch. The union branches rely on an
  // indexed `ORDER BY published_at DESC LIMIT k` scan (per-source composite
  // indexes for the two direct branches below, `documents_published_idx` for the
  // rest) to stay cheap; joining the four cutoff CTEs *inside* each branch (the
  // `countFollowedDocuments` shape) blocks that index pushdown and regresses to
  // walking ~364K documents + joining the cutoffs per row (~1.8s, verified via
  // EXPLAIN). `countFollowedDocuments` can use the in-branch join shape because
  // it COUNTS all candidates (no LIMIT/ORDER BY); this query needs top-k, so the
  // cutoff must move out here.
  //
  // So when `suppressOld`: over-fetch each branch by `CUTOFF_POOL_MULT` so the
  // page still fills after the cutoff removes pre-subscription rows, dedupe,
  // THEN join the four cutoff CTEs to the small deduped set and apply
  // `published_at >= least(...)`. `least()` ignores NULLs, so a doc reached
  // through only one followed source still gets that source's cutoff — matching
  // `readerSourceCutoffSql`'s `min` over the union.
  const poolK = suppressOld ? k * CUTOFF_POOL_MULT : k;

  /**
   * Newest-`poolK` documents for one class of followed source (publications, or
   * authors), as a top-k-per-source lateral merged back down to `poolK`.
   *
   * The obvious form — a single branch with `where did in (...) or
   * publication_uri in (...) order by published_at desc limit k` — is a trap.
   * Neither IN-list is index-served under the `OR`, so Postgres walks
   * `documents_published_idx` newest-first and filters: measured **257,677 rows
   * discarded to return 214**, 1651ms of a 1672ms query, for a reader following
   * ~177 publications + 9 authors. That cost scales with the whole corpus, so it
   * degrades for every reader as `documents` grows.
   *
   * Splitting the `OR` into two branches is necessary but not sufficient — the
   * planner still prefers the date index for a bare `in (...)`, and the unread
   * `NOT EXISTS` pushes it back there even on the `did` branch (4603ms, 459,153
   * rows discarded). Driving each branch from `unnest(...) cross join lateral`
   * forces the per-source composite index
   * (`documents_publication_published_idx` / `documents_did_published_idx`) —
   * one bounded top-k scan per followed source. Measured: **40.5ms** for both
   * branches together, now scaling with the reader's follow count instead of the
   * corpus.
   *
   * `order by` must stay `desc nulls last` to match those indexes (see memory
   * `drizzle-nulls-last-index-mismatch`).
   */
  const followedSourceBranch = (column: SQL, values: Array<string>): SQL => {
    const list = sql.join(
      values.map((value) => sql`${value}`),
      sql`, `,
    );
    return sql`
        (
          select src_doc.uri as uri, src_doc.published_at as feed_at,
                 src_doc.published_at as published_at, 0 as src,
                 src_doc.publication_uri as publication_uri, src_doc.did as did
          from unnest(array[${list}]::text[]) as src_key(value)
          cross join lateral (
            select ${d.uri} as uri, ${d.publishedAt} as published_at,
                   ${d.publicationUri} as publication_uri, ${d.did} as did
            from ${d}
            where ${column} = src_key.value and ${baseWhere}
            order by ${d.publishedAt} desc nulls last, ${d.uri} desc
            limit ${poolK}
          ) src_doc
          order by src_doc.published_at desc nulls last, src_doc.uri desc
          limit ${poolK}
        )`;
  };

  // Followed authors is always non-empty in union mode (`selectArticleCards`
  // short-circuits otherwise); publications can legitimately be empty.
  const directBranches: Array<SQL> = [
    followedSourceBranch(sql`${d.did}`, followedUserDids),
  ];
  if (publicationUris.length > 0) {
    directBranches.push(
      followedSourceBranch(sql`${d.publicationUri}`, publicationUris),
    );
  }

  const cutoffCtes = suppressOld
    ? sql`with
      sc as (
        select ${sub.publicationUri} as publication_uri,
               min(coalesce(${sub.createdAt}, ${sub.indexedAt})) as cutoff
        from ${sub}
        where ${sub.subscriberDid} = ${opts.unreadForDid} and ${sub.deleted} = false
        group by ${sub.publicationUri}
      ),
      uc as (
        select ${uf.subjectDid} as subject_did,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${uf}
        where ${uf.followerDid} = ${opts.unreadForDid} and ${uf.deleted} = false
        group by ${uf.subjectDid}
      ),
      cc as (
        select ${dc.documentUri} as document_uri,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${dc}
        join ${uf} on ${uf.subjectDid} = ${dc.did}
          and ${uf.followerDid} = ${opts.unreadForDid} and ${uf.deleted} = false
        group by ${dc.documentUri}
      ),
      rc as (
        select ${rec.documentUri} as document_uri,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${rec}
        join ${uf} on ${uf.subjectDid} = ${rec.recommenderDid}
          and ${uf.followerDid} = ${opts.unreadForDid} and ${uf.deleted} = false
        where ${rec.deleted} = false
        group by ${rec.documentUri}
      )`
    : sql``;

  // `union all` + `distinct on (uri)` de-dupes by document (a doc that is both a
  // direct source and recommended by a followed user would otherwise appear
  // twice, since its two rows carry different `feed_at`). `src=0` (direct) sorts
  // before `src=1` (recommend), so a doc that is both keeps its publish time.
  // The contributor branch is `src=0` too: a guest post is a direct source, so
  // it belongs at its publish time, not at whenever someone recommended it.
  //
  // The recommend branch keeps `recommends` aggregation in the `fr` subquery
  // (joined to `documents` AFTER grouping). DO NOT inline the `GROUP BY` across
  // the join (e.g. `GROUP BY d.uri`): that regresses to a ~30s seq scan via a
  // 113M-row nested loop — Postgres plans the aggregation after the join
  // instead of before. Any rewrite of this branch must keep the aggregation
  // inside a subquery joined to `documents`.
  return sql`
    ${cutoffCtes}
    select deduped.uri from (
      select distinct on (u.uri)
        u.uri as uri, u.feed_at as feed_at, u.published_at as published_at,
        u.publication_uri as publication_uri, u.did as did
      from (
        ${sql.join(directBranches, sql` union all `)}
        union all
        (
          select ${d.uri} as uri, ${d.publishedAt} as feed_at,
                 ${d.publishedAt} as published_at, 0 as src,
                 ${d.publicationUri} as publication_uri, ${d.did} as did
          from ${d}
          join ${creditedDocumentUrisSql(schema, followedUserDids)} fc
            on fc.document_uri = ${d.uri}
          where ${baseWhere}
          order by ${d.publishedAt} desc nulls last, ${d.uri} desc
          limit ${poolK}
        )
        union all
        (
          select ${d.uri} as uri, fr.rec_at as feed_at,
                 ${d.publishedAt} as published_at, 1 as src,
                 ${d.publicationUri} as publication_uri, ${d.did} as did
          from ${d}
          join (
            select ${rec.documentUri} as document_uri, max(${rec.createdAt}) as rec_at
            from ${rec}
            where ${inArray(rec.recommenderDid, followedUserDids)} and ${eq(rec.deleted, false)}
            group by ${rec.documentUri}
          ) fr on fr.document_uri = ${d.uri}
          where ${baseWhere}
          order by fr.rec_at desc nulls last
          limit ${poolK}
        )
      ) u
      order by u.uri, u.src asc
    ) deduped
    ${
      suppressOld
        ? sql`
      left join sc on sc.publication_uri = deduped.publication_uri
      left join uc on uc.subject_did = deduped.did
      left join cc on cc.document_uri = deduped.uri
      left join rc on rc.document_uri = deduped.uri
      where least(sc.cutoff, uc.cutoff, cc.cutoff, rc.cutoff) is null
        or deduped.published_at >= least(sc.cutoff, uc.cutoff, cc.cutoff, rc.cutoff)`
        : sql``
    }
    order by deduped.feed_at desc nulls last, deduped.uri desc
    limit ${opts.limit} offset ${opts.offset}
  `;
}

/**
 * Newest-first {@link ArticleCard}s, filtered to follows / unread / featured /
 * discover-eligible as requested. Excludes posts whose `publishedAt` is still in
 * the future. Returns `[]` when `publicationUris` is set but empty (a reader with
 * no follows), avoiding an `IN ()` that can never match.
 *
 * When `followedUserDids` is non-empty the query runs in follow-feed union mode:
 * publication-sourced + author-sourced + recommend-sourced documents merged and
 * ordered by a computed `feedAt` (publish time for direct sources; latest
 * followed-user recommend time for recommend-sourced rows).
 */
export async function selectArticleCards(
  db: Db,
  schema: Schema,
  opts: ArticleCardQuery,
): Promise<Array<ArticleCard>> {
  const followedUserDids = opts.followedUserDids ?? [];
  const hasFollowedUsers = followedUserDids.length > 0;
  // A follows query with no publications AND no followed users has no sources —
  // short-circuit (an empty `IN ()` can never match). In union mode an empty
  // publication set is fine as long as there are followed users.
  if (
    opts.publicationUris &&
    opts.publicationUris.length === 0 &&
    !hasFollowedUsers
  ) {
    return [];
  }

  const pubUris = opts.publicationUris ?? [];

  // Follow-feed union mode: documents authored by a followed user, OR in a
  // followed publication, OR recommended by a followed user. Resolve the page's
  // URIs with the cheap index-friendly union first, then hydrate display columns
  // for just that page — avoids sorting the whole (huge) match set by a
  // non-indexable computed timestamp.
  if (hasFollowedUsers) {
    const candidateUris = await selectFollowFeedCandidateUris(db, schema, {
      publicationUris: pubUris,
      followedUserDids,
      featuredOnly: opts.featuredOnly,
      unreadForDid: opts.unreadForDid,
      countOldPostsAsUnread: opts.countOldPostsAsUnread,
      renderableOnly: opts.renderableOnly,
      viewerDid: opts.viewerDid,
      muterDid: opts.muterDid,
      limit: opts.limit,
      offset: opts.offset ?? 0,
    });
    const pageUris = [...new Set(candidateUris)]; // defensive: never render a doc twice
    return selectArticleCardsByUris(db, schema, pageUris, {
      readForDid: opts.readForDid,
      countOldPostsAsUnread: opts.countOldPostsAsUnread,
      viewerDid: opts.viewerDid,
      muterDid: opts.muterDid,
    });
  }

  // Tag feed with the mirrors hidden: resolve the page's URIs through the
  // tag-first query below, which is the only shape that survives a tag whose
  // matches are almost all `*.web.brid.gy`. See `selectTagArticleUris`.
  //
  // `renderableOnly` opts out of this shape rather than being threaded through
  // it: that predicate already removes almost every mirror (they are exactly
  // the documents with no renderable body), so the two would be doing the same
  // work twice — and silently dropping the option here would hand a catalog
  // client entries it cannot download.
  if (
    opts.tag &&
    opts.excludeBridged &&
    !opts.unreadForDid &&
    !opts.renderableOnly
  ) {
    const pageUris = await selectTagArticleUris(db, schema, {
      tag: opts.tag,
      sort: opts.sort,
      limit: opts.limit,
      offset: opts.offset ?? 0,
      excludeBridged: opts.excludeBridged,
      languages: opts.languages,
    });
    return selectArticleCardsByUris(db, schema, pageUris, {
      readForDid: opts.readForDid,
      countOldPostsAsUnread: opts.countOldPostsAsUnread,
    });
  }

  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");
  const r = schema.reads;

  const conds = [eq(d.deleted, false), documentPublishedNotInFuture(d)];

  if (opts.publicationUris) {
    conds.push(inArray(d.publicationUri, opts.publicationUris));
  }
  if (opts.featuredOnly) {
    conds.push(eq(d.featured, true));
  }
  if (opts.discoverOnly) {
    // Loose documents (publicationUri IS NULL, no publication row) are
    // discover-eligible; publication-bound documents must be on a discover-
    // eligible publication. `p` is leftJoin'd below, so loose docs surface as
    // `p.uri IS NULL` and pass the `or(isNull(p.uri), …)` clause.
    conds.push(discoverEligibleArticleWhere(d, p));
  }
  if (opts.excludeBridged) {
    conds.push(notBridgedArticleWhere(schema, opts.excludeBridged));
  }
  // `"signed-out"` already carries this filter; don't run it twice.
  if (opts.excludeAdult && opts.excludeBridged !== "signed-out") {
    conds.push(notAdultArticleWhere(schema));
  }
  if (opts.limitAuthorBursts) {
    conds.push(notBuriedByAuthorWhere(schema));
  }
  const languageWhere = documentInLanguagesWhere(schema, opts.languages);
  if (languageWhere) {
    conds.push(languageWhere);
  }
  if (opts.tag) {
    conds.push(documentCarriesTagWhere(d, opts.tag));
  }
  if (opts.renderableOnly) {
    conds.push(eq(d.hasRenderableBody, true));
  }
  if (opts.viewerDid) {
    conds.push(
      notBlockedByViewer(
        schema,
        opts.viewerDid,
        sql`${d.did}`,
        atUriAuthoritySql(sql`${d.publicationUri}`),
      ),
    );
  }
  if (opts.muterDid) {
    conds.push(
      notMutedByViewer(schema, opts.muterDid, {
        authorDidExpr: sql`${d.did}`,
        ownerDidExpr: atUriAuthoritySql(sql`${d.publicationUri}`),
        pubUriExpr: sql`${d.publicationUri}`,
        textExprs: [sql`${d.title}`, sql`${d.description}`],
      }),
    );
  }

  const columns = articleCardColumns(schema);
  const selection = opts.readForDid
    ? {
        ...columns,
        isRead: documentReadExistsColumn(schema, opts.readForDid, {
          countOldPostsAsUnread: opts.countOldPostsAsUnread,
        }),
      }
    : columns;

  let query = db
    .select(selection)
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .$dynamic();

  if (opts.unreadForDid) {
    query = query.leftJoin(
      r,
      and(
        eq(r.documentUri, d.uri),
        eq(r.ownerDid, opts.unreadForDid),
        eq(r.deleted, false),
      ),
    );
    conds.push(isNull(r.uri));
    if (opts.countOldPostsAsUnread === false) {
      const cutoff = readerSourceCutoffSql(
        schema,
        opts.unreadForDid,
        sql`${d.publicationUri}`,
        sql`${d.did}`,
        sql`${d.uri}`,
      );
      conds.push(sql`(${cutoff} is null or ${d.publishedAt} >= ${cutoff})`);
    }
  }

  const rows = await query
    .where(and(...conds))
    .orderBy(...articleCardOrderBy(schema, opts.sort))
    .limit(opts.limit)
    .offset(opts.offset ?? 0);

  return rows.map((row) => toArticleCard(row));
}

/** Reader-scoped view filters on a publication's archive. */
export type PublicationDocumentFilter =
  | "all"
  | "unread"
  | "read"
  | "recommended";

/**
 * WHERE clause for a publication page's reader-scoped filter, or `undefined`
 * when there is nothing to narrow (the default `all` view, or a signed-out
 * reader who has no read/recommend state to filter by).
 *
 * `read` is the exact complement of {@link documentUnreadWhere}, so the rows it
 * returns are precisely the ones whose inline `isRead` renders true — the two
 * views always partition the archive with no row in both or neither.
 */
function publicationFilterWhere(
  schema: Schema,
  filter: PublicationDocumentFilter | undefined,
  readerDid: string | undefined,
  opts?: UnreadCutoffOpts,
): SQL | undefined {
  if (!filter || filter === "all" || !readerDid) return undefined;
  if (filter === "recommended") {
    const rec = schema.recommends;
    // Qualifies the outer `documents.uri` — see `documentReadExistsColumn`.
    return sql`exists (
      select 1 from ${rec}
      where ${rec.documentUri} = "documents"."uri"
        and ${rec.recommenderDid} = ${readerDid}
        and ${rec.deleted} = false
    )`;
  }
  const unread = documentUnreadWhere(schema, readerDid, opts);
  return filter === "unread" ? unread : sql`not (${unread})`;
}

/**
 * Article cards for a single publication profile — documents table only (no
 * publication/profile join). Publication-scoped pages set `showByline={false}`,
 * so per-card publication metadata is omitted.
 */
export async function selectPublicationArticleCards(
  db: Db,
  schema: Schema,
  opts: {
    publicationUri: string;
    limit: number;
    offset?: number;
    /** Inline read flag for the requesting reader (see {@link ArticleCardQuery.readForDid}). */
    readForDid?: string;
    /** When false, treat posts published before the reader subscribed to this
     * publication as read (see {@link UnreadCutoffOpts}). */
    countOldPostsAsUnread?: boolean;
    /**
     * Reader-scoped view filter. Every value but `all` needs `readerDid`; the
     * caller drops the filter for signed-out readers. Unlike the network feeds
     * this is scoped to one publication by an indexed equality, so the
     * correlated read/cutoff subqueries only run over that publication's rows.
     */
    filter?: PublicationDocumentFilter;
    /** The requesting reader, for `filter`. Usually the same as `readForDid`,
     * but set even when reading history is off (recommends don't need it). */
    readerDid?: string;
    /**
     * Archive ordering. Defaults to newest-first; `"oldest"` is a reader asking
     * to start at the beginning (see `#/lib/publication/archive-order`).
     * Callers must keep this stable across a paginated run — the offsets are
     * computed against one ordering.
     */
    order?: "newest" | "oldest";
    /** See {@link ArticleCardQuery.renderableOnly}. */
    renderableOnly?: boolean;
    /** See {@link ArticleCardQuery.viewerDid}. */
    viewerDid?: string;
  },
): Promise<Array<ArticleCard>> {
  const d = schema.documents;
  const rec = schema.recommends;

  const baseSelection = {
    uri: d.uri,
    did: d.did,
    title: d.title,
    description: d.description,
    path: d.path,
    canonicalUrl: d.canonicalUrl,
    coverImageCid: d.coverImageCid,
    publishedAt: d.publishedAt,
    featured: d.featured,
    publicationUri: d.publicationUri,
    tags: d.tags,
    hasRenderableBody: d.hasRenderableBody,
    isCollection: documentIsCollectionColumn(d.collectionJson),
    // Qualify the outer `documents.uri` — unqualified `${d.uri}` in a
    // subquery compiles to `"uri"` and breaks correlation without a join.
    recommendCount: sql<number>`coalesce((
        select count(*)::int
        from ${rec}
        where ${rec.documentUri} = "documents"."uri"
          and ${rec.deleted} = false
      ), 0)`.mapWith(Number),
  };

  const selection = opts.readForDid
    ? {
        ...baseSelection,
        isRead: documentReadExistsColumn(schema, opts.readForDid, {
          countOldPostsAsUnread: opts.countOldPostsAsUnread,
        }),
      }
    : baseSelection;

  const rows = await db
    .select(selection)
    .from(d)
    .where(
      and(
        eq(d.deleted, false),
        documentPublishedNotInFuture(d),
        eq(d.publicationUri, opts.publicationUri),
        ...(opts.renderableOnly ? [eq(d.hasRenderableBody, true)] : []),
        publicationFilterWhere(schema, opts.filter, opts.readerDid, {
          countOldPostsAsUnread: opts.countOldPostsAsUnread,
        }),
        // A publication the reader can still open (they are not blocked from
        // its owner) can carry guest posts by accounts they are blocked from.
        ...(opts.viewerDid
          ? [
              notBlockedByViewer(
                schema,
                opts.viewerDid,
                sql`${d.did}`,
                atUriAuthoritySql(sql`${d.publicationUri}`),
              ),
            ]
          : []),
      ),
    )
    .orderBy(
      ...(opts.order === "oldest"
        ? documentsOldestFirst(d)
        : documentsNewestFirst(d)),
    )
    .limit(opts.limit)
    .offset(opts.offset ?? 0);

  return rows.map((row) =>
    toArticleCard({
      ...row,
      // The publication page never renders card bodies — skipping textContent
      // keeps full essays out of the profile payload and SSR dehydration.
      textContent: null,
      publicationName: null,
      publicationIconCid: null,
      publicationDid: null,
      publicationOwnerAvatarUrl: null,
      publicationOwnerHandle: null,
      publicationBannerUrl: null,
      publicationTopic: null,
      // These documents belong to a publication, so the author-byline fields
      // (used only for loose docs) are not needed here.
      authorHandle: null,
      authorAvatarUrl: null,
      authorDisplayName: null,
    }),
  );
}

/**
 * How many unread URIs a single "mark all as read" pass will claim when the
 * caller doesn't specify. Callers that write these to the PDS batch them, so
 * this is a throughput/latency choice rather than a protocol limit — a reader
 * with a backlog deeper than this still needs more than one pass.
 */
const DEFAULT_UNREAD_URI_LIMIT = 200;

/**
 * Position in the unread walk, matching the `published_at desc, uri desc`
 * ordering both branches below use. `documents.published_at` is `notNull`, so
 * a plain row-wise `<` is a complete keyset — no NULL tiebreak needed.
 */
export interface UnreadDocumentCursor {
  /** ISO-8601; cast to `timestamptz` at the comparison. */
  publishedAt: string;
  uri: string;
}

export interface UnreadDocumentRow {
  uri: string;
  publishedAt: Date;
}

/**
 * One page of a reader's unread documents, newest first.
 *
 * Offline sync walks the reader's *entire* unread set, which has no ceiling —
 * so this pages by keyset rather than accepting a single `limit` the way
 * "mark all as read" does. Offset would drift as new documents arrive at the
 * head mid-walk and degrade on deep backlogs; the keyset does neither.
 */
export async function selectUnreadDocumentPage(
  db: Db,
  schema: Schema,
  opts: {
    readerDid: string;
    publicationUris?: Array<string>;
    followedUserDids?: Array<string>;
    countOldPostsAsUnread?: boolean;
    limit?: number;
    cursor?: UnreadDocumentCursor;
  },
): Promise<Array<UnreadDocumentRow>> {
  const {
    readerDid,
    publicationUris,
    followedUserDids,
    countOldPostsAsUnread,
    limit = DEFAULT_UNREAD_URI_LIMIT,
    cursor,
  } = opts;
  const hasFollowedUsers = (followedUserDids?.length ?? 0) > 0;
  if (publicationUris && publicationUris.length === 0 && !hasFollowedUsers) {
    return [];
  }

  const d = schema.documents;
  const r = schema.reads;

  // Union mode: unread URIs from the index-friendly source union (avoids the
  // correlated OR ... EXISTS scan).
  if (hasFollowedUsers) {
    const cutoffFilter =
      countOldPostsAsUnread === false
        ? sql`and (${readerSourceCutoffSql(schema, readerDid, sql`cand.publication_uri`, sql`cand.did`, sql`cand.uri`)} is null
            or cand.published_at >= ${readerSourceCutoffSql(schema, readerDid, sql`cand.publication_uri`, sql`cand.did`, sql`cand.uri`)})`
        : sql``;
    const cursorFilter = cursor
      ? sql`and (cand.published_at, cand.uri) < (${cursor.publishedAt}::timestamptz, ${cursor.uri})`
      : sql``;
    const rows = await db.execute(sql`
      with cand as ${followFeedUnionSql(schema, publicationUris ?? [], followedUserDids ?? [])}
      select cand.uri, cand.published_at as "publishedAt"
      from cand
      left join ${r} on ${r.documentUri} = cand.uri
        and ${r.ownerDid} = ${readerDid} and ${r.deleted} = false
      where ${r.uri} is null ${cutoffFilter} ${cursorFilter}
      order by cand.published_at desc nulls last, cand.uri desc
      limit ${limit}
    `);
    return executeRows<UnreadDocumentRow>(rows).map((row) => ({
      publishedAt: new Date(row.publishedAt),
      uri: row.uri,
    }));
  }

  const conds = [eq(d.deleted, false), documentPublishedNotInFuture(d)];
  if (publicationUris) {
    conds.push(inArray(d.publicationUri, publicationUris));
  }
  if (countOldPostsAsUnread === false) {
    const cutoff = readerSourceCutoffSql(
      schema,
      readerDid,
      sql`${d.publicationUri}`,
      sql`${d.did}`,
      sql`${d.uri}`,
    );
    conds.push(sql`(${cutoff} is null or ${d.publishedAt} >= ${cutoff})`);
  }
  if (cursor) {
    conds.push(
      sql`(${d.publishedAt}, ${d.uri}) < (${cursor.publishedAt}::timestamptz, ${cursor.uri})`,
    );
  }

  const rows = await db
    .select({ publishedAt: d.publishedAt, uri: d.uri })
    .from(d)
    .leftJoin(
      r,
      and(
        eq(r.documentUri, d.uri),
        eq(r.ownerDid, readerDid),
        eq(r.deleted, false),
      ),
    )
    .where(and(...conds, isNull(r.uri)))
    .orderBy(...documentsNewestFirst(d))
    .limit(limit);

  return rows;
}

/** Unread document AT-URIs for a reader, optionally scoped to publications
 * and/or followed users (union — matches the follow feed). */
export async function selectUnreadDocumentUris(
  db: Db,
  schema: Schema,
  opts: {
    readerDid: string;
    publicationUris?: Array<string>;
    followedUserDids?: Array<string>;
    countOldPostsAsUnread?: boolean;
    limit?: number;
  },
): Promise<Array<string>> {
  const rows = await selectUnreadDocumentPage(db, schema, opts);
  return rows.map((row) => row.uri);
}

/**
 * The reader's followed publications as {@link PublicationCard}s, ordered by
 * most recent document activity — backs the sidebar "Following" list. Returns
 * `[]` for readers with no follows.
 */
export async function followedPublications(
  db: Db,
  schema: Schema,
  publicationUris: Array<string>,
): Promise<Array<PublicationCard>> {
  if (publicationUris.length === 0) {
    return [];
  }
  const p = schema.publications;
  const st = schema.publicationStats;
  const pr = schema.profiles;
  const sortName = publicationSortNameSql(p.name, p.url);
  const rows = await db
    .select(publicationCardColumns(schema))
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(and(inArray(p.uri, publicationUris), eq(p.deleted, false)))
    .orderBy(
      sql`${st.lastDocumentAt} desc nulls last`,
      asc(sortName),
      asc(p.uri),
    );
  return rows.map((row) => toPublicationCard(row));
}

/** Directory-table stats for a followed person: their own publishing activity
 * and how many readers follow them. */
export interface FollowedUserStats {
  did: string;
  /** `publishedAt` of their most recent document (null if they've published none). */
  lastDocumentAt: string | null;
  documentCount: number;
  followerCount: number;
}

/**
 * Per-person aggregates for the /subscriptions directory — the people-row
 * equivalent of `publication_stats`. Two grouped index scans (documents by
 * author DID, user_follows by subject DID) rather than a per-row correlated
 * subquery, so the cost is one round trip regardless of how many people the
 * reader follows.
 */
export async function followedUserStats(
  db: Db,
  schema: Schema,
  dids: Array<string>,
): Promise<Array<FollowedUserStats>> {
  if (dids.length === 0) {
    return [];
  }
  const d = schema.documents;
  const uf = schema.userFollows;

  const [docRows, followerRows] = await Promise.all([
    db
      .select({
        did: d.did,
        lastDocumentAt: sql<string | null>`max(${d.publishedAt})`,
        documentCount: sql<number>`count(*)::int`,
      })
      .from(d)
      .where(and(inArray(d.did, dids), eq(d.deleted, false)))
      .groupBy(d.did),
    db
      .select({
        did: uf.subjectDid,
        followerCount: sql<number>`count(distinct ${uf.followerDid})::int`,
      })
      .from(uf)
      .where(and(inArray(uf.subjectDid, dids), eq(uf.deleted, false)))
      .groupBy(uf.subjectDid),
  ]);

  const followers = new Map(
    followerRows.map((row) => [row.did, row.followerCount]),
  );
  const byDid = new Map<string, FollowedUserStats>(
    docRows.map((row) => {
      const parsed = row.lastDocumentAt ? new Date(row.lastDocumentAt) : null;
      return [
        row.did,
        {
          did: row.did,
          lastDocumentAt:
            parsed && !Number.isNaN(parsed.getTime())
              ? parsed.toISOString()
              : null,
          documentCount: row.documentCount,
          followerCount: followers.get(row.did) ?? 0,
        },
      ];
    }),
  );

  // People who have published nothing still need a row (0 articles, no date).
  return dids.map(
    (did) =>
      byDid.get(did) ?? {
        did,
        lastDocumentAt: null,
        documentCount: 0,
        followerCount: followers.get(did) ?? 0,
      },
  );
}

/** Distinct publication AT-URIs a reader currently follows (active records). */
export async function selectFollowUris(
  db: Db,
  schema: Schema,
  did: string,
): Promise<Array<string>> {
  const sub = schema.subscriptions;
  const rows = await db
    .selectDistinct({ uri: sub.publicationUri })
    .from(sub)
    .where(and(eq(sub.subscriberDid, did), eq(sub.deleted, false)));
  return rows.map((row) => row.uri);
}

/**
 * Cheap boolean: does the reader have any follows at all — a subscription, a
 * followed user, or a saved list? One round trip of indexed `EXISTS` probes,
 * for gates (the welcome-redirect) that only need the boolean, not the full
 * (expensive) sidebar computation.
 */
export async function readerHasAnyFollows(
  db: Db,
  schema: Schema,
  did: string,
): Promise<boolean> {
  const sub = schema.subscriptions;
  const uf = schema.userFollows;
  const ls = schema.listSaves;
  const result = await db.execute(sql`
    select (
      exists(select 1 from ${sub} where ${sub.subscriberDid} = ${did} and ${sub.deleted} = false)
      or exists(select 1 from ${uf} where ${uf.followerDid} = ${did} and ${uf.deleted} = false)
      or exists(select 1 from ${ls} where ${ls.saverDid} = ${did} and ${ls.deleted} = false)
    ) as has
  `);
  return executeRows<{ has: boolean }>(result)[0]?.has ?? false;
}

/** Distinct DIDs of the users a reader currently follows (active records). */
export async function selectFollowedUserDids(
  db: Db,
  schema: Schema,
  did: string,
): Promise<Array<string>> {
  const uf = schema.userFollows;
  const rows = await db
    .selectDistinct({ did: uf.subjectDid })
    .from(uf)
    .where(and(eq(uf.followerDid, did), eq(uf.deleted, false)));
  return rows.map((row) => row.did);
}

/** Count of unread documents across a reader's follows (for the Latest filter).
 * Union of followed publications + followed users (authored + recommended), so
 * the badge matches the follow feed. A document recommended by several followed
 * users is counted once (`count(*)` over one row per document). */
export async function countFollowedDocuments(
  db: Db,
  schema: Schema,
  publicationUris: Array<string>,
  did: string,
  followedUserDids: Array<string> = [],
  opts?: UnreadCutoffOpts,
): Promise<{ all: number; unread: number }> {
  if (publicationUris.length === 0 && followedUserDids.length === 0) {
    return { all: 0, unread: 0 };
  }
  const r = schema.reads;
  const suppressOld = opts?.countOldPostsAsUnread === false;
  const sub = schema.subscriptions;
  const uf = schema.userFollows;
  const rec = schema.recommends;
  const dc = schema.documentContributors;

  // No followed users → the fast publication-only path (indexed `IN`). When
  // suppressing old posts, left-join the per-publication subscription cutoff so
  // the unread tally excludes posts published before the reader subscribed.
  if (followedUserDids.length === 0) {
    const d = schema.documents;
    const cutoffJoin = suppressOld
      ? sql`left join (
          select ${sub.publicationUri} as publication_uri,
                 min(coalesce(${sub.createdAt}, ${sub.indexedAt})) as cutoff
          from ${sub}
          where ${sub.subscriberDid} = ${did} and ${sub.deleted} = false
          group by ${sub.publicationUri}
        ) sc on sc.publication_uri = ${d.publicationUri}`
      : sql``;
    const cutoffPred = suppressOld
      ? sql`and (sc.cutoff is null or ${d.publishedAt} >= sc.cutoff)`
      : sql``;
    const result = await db.execute(sql`
      select
        count(*)::int as all,
        count(*) filter (where ${r.uri} is null ${cutoffPred})::int as unread
      from ${d}
      left join ${r} on ${r.documentUri} = ${d.uri}
        and ${r.ownerDid} = ${did} and ${r.deleted} = false
      ${cutoffJoin}
      where ${d.deleted} = false
        and ${documentPublishedNotInFuture(d)}
        and ${inArray(d.publicationUri, publicationUris)}
    `);
    const [row] = executeRows<{ all: number; unread: number }>(result);
    return { all: row?.all ?? 0, unread: row?.unread ?? 0 };
  }

  // Union mode: count distinct documents from the index-friendly source union,
  // joining reads for the unread tally (avoids the correlated OR ... EXISTS scan).
  // When suppressing old posts, take the earliest cutoff across every followed
  // source that can surface the document (`least` ignores nulls): the
  // publication subscription, the author follow, and — because a document can
  // reach the feed through them alone — a followed contributor or recommender.
  // The contributor/recommend aggregates are bounded by the reader's follows, so
  // they stay small. Mirrors {@link readerSourceCutoffSql}.
  const cutoffJoins = suppressOld
    ? sql`left join (
        select ${sub.publicationUri} as publication_uri,
               min(coalesce(${sub.createdAt}, ${sub.indexedAt})) as cutoff
        from ${sub}
        where ${sub.subscriberDid} = ${did} and ${sub.deleted} = false
        group by ${sub.publicationUri}
      ) sc on sc.publication_uri = cand.publication_uri
      left join (
        select ${uf.subjectDid} as subject_did,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${uf}
        where ${uf.followerDid} = ${did} and ${uf.deleted} = false
        group by ${uf.subjectDid}
      ) uc on uc.subject_did = cand.did
      left join (
        select ${dc.documentUri} as document_uri,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${dc}
        join ${uf} on ${uf.subjectDid} = ${dc.did}
          and ${uf.followerDid} = ${did} and ${uf.deleted} = false
        group by ${dc.documentUri}
      ) cc on cc.document_uri = cand.uri
      left join (
        select ${rec.documentUri} as document_uri,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${rec}
        join ${uf} on ${uf.subjectDid} = ${rec.recommenderDid}
          and ${uf.followerDid} = ${did} and ${uf.deleted} = false
        where ${rec.deleted} = false
        group by ${rec.documentUri}
      ) rc on rc.document_uri = cand.uri`
    : sql``;
  const cutoffPred = suppressOld
    ? sql`and (least(sc.cutoff, uc.cutoff, cc.cutoff, rc.cutoff) is null
        or cand.published_at >= least(sc.cutoff, uc.cutoff, cc.cutoff, rc.cutoff))`
    : sql``;
  const result = await db.execute(sql`
    with cand as ${followFeedUnionSql(schema, publicationUris, followedUserDids)}
    select
      count(*)::int as all,
      count(*) filter (where ${r.uri} is null ${cutoffPred})::int as unread
    from cand
    left join ${r} on ${r.documentUri} = cand.uri
      and ${r.ownerDid} = ${did} and ${r.deleted} = false
    ${cutoffJoins}
  `);
  const [row] = executeRows<{ all: number; unread: number }>(result);
  return { all: row?.all ?? 0, unread: row?.unread ?? 0 };
}

/**
 * Count of discover-eligible documents across the whole network (Latest "All"
 * tab badge).
 *
 * Served from the `network_stats` scalar maintained by `recomputeNetworkStats()`
 * — a single primary-key lookup. Counting it live is an unbounded `count(*)`
 * over every document row joined to publications, which no index can serve;
 * it measured ~1.08s as a parallel seq scan and sat on `/latest`'s blocking
 * route loader. A badge total that the sweep refreshes every few minutes does
 * not justify that, nor the buffer-cache churn it inflicted on the sibling feed
 * queries.
 *
 * {@link countNetworkDocumentsLive} is the fallback for the window before the
 * first sweep populates the row.
 *
 * `excludeBridged` reads the parallel scalar the same sweep maintains for
 * readers hiding the web-bridge mirrors — never a filtered live count, which
 * measured **26.5s** against production because the anti-joins discard ~86% of
 * the corpus row by row.
 *
 * `languages` sums the same sweep's per-language rows instead, plus the
 * untagged bucket (untagged documents are always shown, so they are always in
 * the total). Same reasoning: a live count with the language predicate on top
 * is the 26.5s query with an extra clause, and this is one primary-key lookup.
 */
export async function countNetworkDocuments(
  db: Db,
  schema: Schema,
  {
    excludeBridged = false,
    languages,
  }: {
    excludeBridged?: BridgeExclusion;
    languages?: ReadonlyArray<string>;
  } = {},
): Promise<number> {
  if (languages && languages.length > 0) {
    const keys = [...languages, UNTAGGED_LANGUAGE_KEY].map((lang) =>
      // Same approximation as the scalar key below: the sweep keeps one
      // bridge-excluded breakdown, and both "web" and "all" read it.
      networkDocumentCountLanguageKey(lang, Boolean(excludeBridged)),
    );
    const rows = await db
      .select({ value: schema.networkStats.value })
      .from(schema.networkStats)
      .where(inArray(schema.networkStats.key, keys));
    // No rows at all means the sweep has not run since language tagging
    // shipped — a language with genuinely zero documents just contributes
    // nothing to the sum. Fall back for the former only.
    if (rows.length > 0) {
      return rows.reduce((total, row) => total + row.value, 0);
    }
    return countNetworkDocumentsLive(db, schema, {
      excludeBridged,
      languages,
    });
  }

  const key = excludeBridged
    ? NETWORK_DOCUMENT_COUNT_NO_WEB_BRIDGE_KEY
    : NETWORK_DOCUMENT_COUNT_KEY;
  const [row] = await db
    .select({ value: schema.networkStats.value })
    .from(schema.networkStats)
    .where(eq(schema.networkStats.key, key))
    .limit(1);
  // Only missing before the first sweep after deploy (or on a fresh DB), so the
  // expensive path runs for minutes, not indefinitely.
  return (
    row?.value ??
    (await countNetworkDocumentsLive(db, schema, { excludeBridged }))
  );
}

/**
 * The live scan behind {@link countNetworkDocuments}. This is the definition of
 * record for what the "All" tab counts — `recomputeNetworkStats()` mirrors this
 * predicate, so the two must change together.
 */
export async function countNetworkDocumentsLive(
  db: Db,
  schema: Schema,
  {
    excludeBridged = false,
    languages,
  }: {
    excludeBridged?: BridgeExclusion;
    languages?: ReadonlyArray<string>;
  } = {},
): Promise<number> {
  const d = schema.documents;
  const p = schema.publications;
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .where(
      and(
        eq(d.deleted, false),
        documentPublishedNotInFuture(d),
        discoverEligibleArticleWhere(d, p),
        ...(excludeBridged
          ? [
              // The list also leaves out adult content, which the sweep's
              // precomputed count doesn't subtract — a few hundred out of
              // hundreds of thousands, and a regex over every title to find out.
              notBridgedArticleWhere(
                schema,
                excludeBridged === "signed-out" ? "all" : excludeBridged,
              ),
            ]
          : []),
        documentInLanguagesWhere(schema, languages),
      ),
    );
  return row?.count ?? 0;
}

/** Unread document counts keyed by publication AT-URI for a reader's follows.
 * When `countOldPostsAsUnread` is false, posts published before the reader
 * subscribed to a publication are excluded from its tally. */
export async function countUnreadByPublication(
  db: Db,
  schema: Schema,
  publicationUris: Array<string>,
  did: string,
  opts?: UnreadCutoffOpts,
): Promise<Map<string, number>> {
  if (publicationUris.length === 0) {
    return new Map();
  }
  const d = schema.documents;
  const r = schema.reads;
  const sub = schema.subscriptions;
  const suppressOld = opts?.countOldPostsAsUnread === false;

  const cutoffJoin = suppressOld
    ? sql`left join (
        select ${sub.publicationUri} as publication_uri,
               min(coalesce(${sub.createdAt}, ${sub.indexedAt})) as cutoff
        from ${sub}
        where ${sub.subscriberDid} = ${did} and ${sub.deleted} = false
          and ${inArray(sub.publicationUri, publicationUris)}
        group by ${sub.publicationUri}
      ) sc on sc.publication_uri = ${d.publicationUri}`
    : sql``;
  const cutoffPred = suppressOld
    ? sql`and (sc.cutoff is null or ${d.publishedAt} >= sc.cutoff)`
    : sql``;

  const result = await db.execute(sql`
    select ${d.publicationUri} as publication_uri,
      count(*) filter (where ${r.uri} is null ${cutoffPred})::int as unread
    from ${d}
    left join ${r} on ${r.documentUri} = ${d.uri}
      and ${r.ownerDid} = ${did} and ${r.deleted} = false
    ${cutoffJoin}
    where ${d.deleted} = false
      and ${documentPublishedNotInFuture(d)}
      and ${inArray(d.publicationUri, publicationUris)}
      and ${d.publicationUri} is not null
    group by ${d.publicationUri}
  `);

  return new Map(
    executeRows<{ publication_uri: string | null; unread: number }>(
      result,
    ).flatMap((row) =>
      row.publication_uri ? [[row.publication_uri, row.unread]] : [],
    ),
  );
}

/**
 * Unread document counts keyed by followed-user DID — the sidebar "People"
 * badges. A user contributes a document if they authored it OR recommended it;
 * `(did, uri)` pairs are de-duped so a user's own recommend of their own post
 * counts once. Bounded by the followed users' content, so cheap.
 */
export async function countUnreadByFollowedUser(
  db: Db,
  schema: Schema,
  followedUserDids: Array<string>,
  did: string,
  opts?: UnreadCutoffOpts,
): Promise<Map<string, number>> {
  if (followedUserDids.length === 0) {
    return new Map();
  }
  const d = schema.documents;
  const rec = schema.recommends;
  const dc = schema.documentContributors;
  const r = schema.reads;
  const uf = schema.userFollows;
  const base = and(eq(d.deleted, false), documentPublishedNotInFuture(d));
  const suppressOld = opts?.countOldPostsAsUnread === false;

  // When suppressing old posts, the cutoff for a contributor is when the reader
  // followed them (documents from before that count as caught-up).
  const cutoffJoin = suppressOld
    ? sql`left join (
        select ${uf.subjectDid} as subject_did,
               min(coalesce(${uf.createdAt}, ${uf.indexedAt})) as cutoff
        from ${uf}
        where ${uf.followerDid} = ${did} and ${uf.deleted} = false
        group by ${uf.subjectDid}
      ) uc on uc.subject_did = contrib.contributor`
    : sql``;
  const cutoffPred = suppressOld
    ? sql`and (uc.cutoff is null or contrib.published_at >= uc.cutoff)`
    : sql``;

  const result = await db.execute(sql`
    with contrib as (
      select ${d.did} as contributor, ${d.uri} as uri,
             ${d.publishedAt} as published_at
      from ${d}
      where ${base} and ${inArray(d.did, followedUserDids)}
      union
      select ${dc.did} as contributor, ${d.uri} as uri,
             ${d.publishedAt} as published_at
      from ${dc}
      join ${d} on ${d.uri} = ${dc.documentUri}
      where ${base} and ${inArray(dc.did, followedUserDids)}
      union
      select ${rec.recommenderDid} as contributor, ${d.uri} as uri,
             ${d.publishedAt} as published_at
      from ${rec}
      join ${d} on ${d.uri} = ${rec.documentUri}
      where ${base} and ${inArray(rec.recommenderDid, followedUserDids)}
        and ${eq(rec.deleted, false)}
    )
    select contrib.contributor as contributor, count(*)::int as unread
    from contrib
    left join ${r} on ${r.documentUri} = contrib.uri
      and ${r.ownerDid} = ${did} and ${r.deleted} = false
    ${cutoffJoin}
    where ${r.uri} is null ${cutoffPred}
    group by contrib.contributor
  `);

  return new Map(
    executeRows<{ contributor: string; unread: number }>(result).map((row) => [
      row.contributor,
      row.unread,
    ]),
  );
}

// ── Discovery rails (reads over precomputed aggregates) ─────────────────────

/**
 * `rail` = strict engagement floor + diversity caps; `page` = the longer list,
 * every article in the window that at least one other person recommended.
 */
export type TrendingArticlesScope = "rail" | "page";

/**
 * Discover-eligible articles ranked by precomputed `documents.trending_score`
 * (recomputed on the cron pass). Cheap read: recency gate + engagement floor +
 * diversity caps only.
 */
export interface TrendingArticlesQuery {
  excludeUris?: Array<string>;
  offset?: number;
  readForDid?: string;
  scope?: TrendingArticlesScope;
  /** Hide bridged repos — see {@link ArticleCardQuery.excludeBridged}. */
  excludeBridged?: BridgeExclusion;
  /** See {@link ArticleCardQuery.languages}. */
  languages?: ReadonlyArray<string>;
  /** See {@link ArticleCardQuery.viewerDid}. */
  viewerDid?: string;
  /** See {@link ArticleCardQuery.muterDid}. */
  muterDid?: string;
}

/**
 * Somebody other than the author recommended this document recently — the
 * Trending page's engagement floor.
 *
 * Without a floor the page is the scored head (a dozen or so articles) and then
 * whatever the network published in the last few minutes, all tied on a score
 * of 0. That is an open door: anyone who publishes often enough "trends", which
 * is how a porn site's feed came to fill a third of the page.
 *
 * Driven from `recommends` rather than `documents.distinct_recommender_count`
 * because of the plan. Fewer documents pass than the page's LIMIT, so a filter
 * on `documents` never fills it and reads the whole 4-day window looking for
 * more (~78k rows, 2.8s). `recommends` is ~11k rows in total, so this starts
 * from the hundred or so recently recommended URIs and probes each by key.
 * `= any(array(…))` rather than `in (…)` so that it has to: the array is built
 * before the scan, where a semi-join is the planner's to reorder — and it did,
 * back to the 2s window scan, once the adult-content filter joined the query.
 *
 * Bounding on `indexed_at` is safe: a document inside the window cannot have
 * been recommended before it was published.
 */
function recentlyRecommendedWhere(schema: Schema): SQL {
  const r = schema.recommends;
  return sql`${schema.documents.uri} = any(array(
    select ${r.documentUri} from ${r}
    where ${r.deleted} = false
      and ${r.recommenderDid} <> ${atUriAuthoritySql(sql`${r.documentUri}`)}
      and ${r.indexedAt} > now() - (${TRENDING_MAX_AGE_DAYS}::text || ' days')::interval
  ))`;
}

function trendingArticleWhere(
  schema: Schema,
  scope: TrendingArticlesScope,
  excludeUris: Array<string> = [],
  excludeBridged: BridgeExclusion = false,
  languages?: ReadonlyArray<string>,
  viewerDid?: string,
  muterDid?: string,
) {
  const d = schema.documents;
  const p = schema.publications;

  const conds = [
    eq(d.deleted, false),
    // Loose documents (no publication) are eligible; publication-bound ones
    // must be on a discover-eligible publication. `p` is leftJoin'd in the
    // trending query builders.
    discoverEligibleArticleWhere(d, p),
    documentPublishedNotInFuture(d),
    sql`${d.publishedAt} > now() - (${TRENDING_MAX_AGE_DAYS}::text || ' days')::interval`,
    // For everyone, signed in or not. The recompute doesn't score adult
    // publishers either; this also covers the page's unscored rows, and the
    // hour before a new one is flagged.
    notAdultArticleWhere(schema),
  ];

  if (excludeBridged) {
    conds.push(notBridgedArticleWhere(schema, excludeBridged));
  }

  const languageWhere = documentInLanguagesWhere(schema, languages);
  if (languageWhere) {
    conds.push(languageWhere);
  }

  if (scope === "rail") {
    conds.push(
      sql`${d.trendingScore} > 0`,
      sql`${d.distinctRecommenderCount} >= ${MIN_ARTICLE_RECOMMENDERS}`,
    );
  } else {
    conds.push(recentlyRecommendedWhere(schema));
  }

  if (excludeUris.length > 0) {
    conds.push(notInArray(d.uri, excludeUris));
  }

  if (viewerDid) {
    conds.push(
      notBlockedByViewer(
        schema,
        viewerDid,
        sql`${d.did}`,
        atUriAuthoritySql(sql`${d.publicationUri}`),
      ),
    );
  }

  if (muterDid) {
    conds.push(
      notMutedByViewer(schema, muterDid, {
        authorDidExpr: sql`${d.did}`,
        ownerDidExpr: atUriAuthoritySql(sql`${d.publicationUri}`),
        pubUriExpr: sql`${d.publicationUri}`,
        textExprs: [sql`${d.title}`, sql`${d.description}`],
      }),
    );
  }

  return conds;
}

function trendingArticleSelection(schema: Schema, readForDid?: string) {
  const columns = articleCardColumns(schema);

  return readForDid
    ? {
        ...columns,
        isRead: documentReadExistsColumn(schema, readForDid),
      }
    : columns;
}

export async function trendingArticles(
  db: Db,
  schema: Schema,
  limit: number,
  {
    excludeUris = [],
    excludeBridged = false,
    languages,
    offset = 0,
    readForDid,
    scope = "rail",
    viewerDid,
    muterDid,
  }: TrendingArticlesQuery = {},
): Promise<Array<ArticleCard>> {
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");

  const totalNeeded = offset + limit;

  if (scope === "page") {
    // Capped in memory, so the offset applies to the capped list. The pool is
    // everything recommended in four days — dozens of rows, not a window scan.
    const rows = await trendingPageQuery(
      db,
      schema,
      trendingFetchPoolSize(totalNeeded),
      {
        excludeBridged,
        excludeUris,
        languages,
        muterDid,
        readForDid,
        viewerDid,
      },
    );
    return applyTrendingDiversityCaps(
      rows.map((row) => toArticleCard(row)),
      totalNeeded,
      MAX_PER_SOURCE_ON_PAGE,
    ).slice(offset);
  }

  const poolSize = trendingFetchPoolSize(totalNeeded);

  const rows = await db
    .select(trendingArticleSelection(schema, readForDid))
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(
      and(
        ...trendingArticleWhere(
          schema,
          scope,
          excludeUris,
          excludeBridged,
          languages,
          viewerDid,
          muterDid,
        ),
      ),
    )
    .orderBy(...trendingOrder(d))
    .limit(poolSize);

  const cards = rows.map((row) => toArticleCard(row));
  const capped = applyTrendingDiversityCaps(cards, totalNeeded);
  return capped.slice(offset, offset + limit);
}

/**
 * The Trending page's query, unexecuted — {@link trendingArticles} awaits it,
 * and the gated EXPLAIN spec (`queries.explain.test.ts`) plans it via
 * `.getSQL()` so the index it depends on is checked against prod-scale data.
 */
export function trendingPageQuery(
  db: Db,
  schema: Schema,
  limit: number,
  {
    excludeUris = [],
    excludeBridged = false,
    languages,
    readForDid,
    viewerDid,
    muterDid,
  }: Omit<TrendingArticlesQuery, "offset" | "scope"> = {},
) {
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");
  return db
    .select(trendingArticleSelection(schema, readForDid))
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(
      and(
        ...trendingArticleWhere(
          schema,
          "page",
          excludeUris,
          excludeBridged,
          languages,
          viewerDid,
          muterDid,
        ),
      ),
    )
    .orderBy(...trendingOrder(d))
    .limit(limit);
}

/**
 * Trending's sort, spelled to match `documents_trending_published_idx`
 * (`trending_score desc nulls last, published_at desc nulls last`). A bare
 * drizzle `desc()` means NULLS FIRST, which that index cannot serve, so a
 * query with no tighter filter reads every document in the window and sorts
 * them on disk (~400 MB, 0.5–7 s). Both columns are NOT NULL, so the order is
 * the same rows either way.
 */
function trendingOrder(d: Schema["documents"]): Array<SQL> {
  return [
    sql`${d.trendingScore} desc nulls last`,
    sql`${d.publishedAt} desc nulls last`,
  ];
}

/**
 * "Best of your follows" for the weekly digest: articles from the reader's
 * followed publications, published within the last `sinceDays`, ranked by the
 * precomputed `documents.trending_score` (recommends + velocity + freshness +
 * backlinks) and passed through the same per-publication / per-author diversity
 * caps as the Discover trending rail so one prolific follow can't dominate.
 *
 * Unlike {@link trendingArticles} this is NOT gated on discover-eligibility or
 * an engagement floor — everything from a publication you chose to follow is
 * fair game; we only rank it. Returns `[]` for a reader with no follows.
 */
export async function bestOfFollows(
  db: Db,
  schema: Schema,
  {
    publicationUris,
    sinceDays,
    limit,
    readForDid,
    excludeReadForDid,
  }: {
    publicationUris: Array<string>;
    sinceDays: number;
    limit: number;
    readForDid?: string;
    /** Omit documents this reader has already read (weekly digest). */
    excludeReadForDid?: string;
  },
): Promise<Array<ArticleCard>> {
  if (publicationUris.length === 0) return [];

  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");

  const conds = [
    eq(d.deleted, false),
    documentPublishedNotInFuture(d),
    inArray(d.publicationUri, publicationUris),
    sql`${d.publishedAt} > now() - (${sinceDays}::text || ' days')::interval`,
  ];
  if (excludeReadForDid) {
    conds.push(documentUnreadWhere(schema, excludeReadForDid));
  }

  const rows = await db
    .select(trendingArticleSelection(schema, readForDid))
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(and(...conds))
    .orderBy(...trendingOrder(d))
    .limit(trendingFetchPoolSize(limit));

  const cards = rows.map((row) => toArticleCard(row));
  return applyTrendingDiversityCaps(cards, limit).slice(0, limit);
}

/**
 * "Top on the network this week" for the weekly digest: the best discover-
 * eligible articles across the whole network, published within the last
 * `sinceDays`, ranked by `documents.trending_score` with the same diversity
 * caps. Like {@link bestOfFollows} but network-wide (no follow filter, discover-
 * eligible only). Pass `excludeUris` (the reader's best-of picks) so the same
 * article never appears in both sections.
 */
export async function topNetworkArticles(
  db: Db,
  schema: Schema,
  {
    sinceDays,
    limit,
    excludeUris = [],
    excludeReadForDid,
    excludeBridged = false,
    languages,
  }: {
    sinceDays: number;
    limit: number;
    excludeUris?: Array<string>;
    /** Omit documents this reader has already read (weekly digest). */
    excludeReadForDid?: string;
    /** Hide bridged repos — see {@link ArticleCardQuery.excludeBridged}. */
    excludeBridged?: BridgeExclusion;
    /** See {@link ArticleCardQuery.languages}. */
    languages?: ReadonlyArray<string>;
  },
): Promise<Array<ArticleCard>> {
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");

  const conds = [
    eq(d.deleted, false),
    discoverEligibleArticleWhere(d, p),
    documentPublishedNotInFuture(d),
    sql`${d.publishedAt} > now() - (${sinceDays}::text || ' days')::interval`,
  ];
  if (excludeUris.length > 0) {
    conds.push(notInArray(d.uri, excludeUris));
  }
  if (excludeReadForDid) {
    conds.push(documentUnreadWhere(schema, excludeReadForDid));
  }
  if (excludeBridged) {
    conds.push(notBridgedArticleWhere(schema, excludeBridged));
  }
  const languageWhere = documentInLanguagesWhere(schema, languages);
  if (languageWhere) {
    conds.push(languageWhere);
  }

  const rows = await db
    .select(trendingArticleSelection(schema))
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(and(...conds))
    .orderBy(...trendingOrder(d))
    .limit(trendingFetchPoolSize(limit));

  const cards = rows.map((row) => toArticleCard(row));
  return applyTrendingDiversityCaps(cards, limit).slice(0, limit);
}

/**
 * The reader's most recently saved-for-later articles (`app.standard-reader.bookmark`
 * records), newest first, for the weekly digest's "Saved for later" section.
 *
 * Unlike {@link bestOfFollows} / {@link topNetworkArticles} there's no time
 * window, trending rank, or diversity cap — it's a straight recency read of the
 * reader's own bookmarks, mirroring the in-app "Saved for later" queue. Deleted
 * bookmarks and deleted documents are excluded; pass `excludeUris` (the picks
 * already shown in earlier sections) so a saved article isn't repeated.
 */
export async function savedForLater(
  db: Db,
  schema: Schema,
  {
    did,
    limit,
    excludeUris = [],
  }: {
    did: string;
    limit: number;
    excludeUris?: Array<string>;
  },
): Promise<Array<ArticleCard>> {
  const b = schema.bookmarks;
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");

  const conds = [
    eq(b.ownerDid, did),
    eq(b.deleted, false),
    eq(d.deleted, false),
  ];
  if (excludeUris.length > 0) {
    conds.push(notInArray(d.uri, excludeUris));
  }

  const rows = await db
    .select(articleCardColumns(schema))
    .from(b)
    .innerJoin(d, eq(d.uri, b.documentUri))
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(and(...conds))
    // NULLS LAST matches `bookmarks_owner_idx` (see the getSaved handler).
    .orderBy(sql`${b.createdAt} desc nulls last`)
    .limit(limit);

  return rows.map((row) => toArticleCard(row));
}

/**
 * "Week in review" ranking, shared by the weekly Bluesky thread and the weekly
 * digest's "Top on the network this week" section: the biggest discover-eligible
 * articles across the whole network over the last `sinceDays`, ranked by
 * engagement ACCUMULATED across the window rather than by `trending_score`.
 *
 * Unlike {@link topNetworkArticles} (which orders by the precomputed
 * `trending_score` — a 30h half-life, freshness-weighted, 4-day-gated "hot right
 * now" signal that collapses toward the last day or two) this computes the score
 * live from `recommends` with a gentler {@link WEEK_HALF_LIFE_HOURS} (~3.5 day)
 * decay and no published-at freshness term, so a heavily-liked early-week article
 * can out-rank a barely-liked fresh one. The score blends decay-weighted distinct
 * likes with {@link WEEK_BACKLINK_WEIGHT}× Bluesky backlinks, and an article must
 * clear the {@link MIN_ARTICLE_RECOMMENDERS} distinct-liker floor to chart. It
 * must also have a real body ({@link WEEK_MIN_BODY_BYTES}) — the liker floor is
 * low enough that a platform owner's one-line test post once came second.
 *
 * Counts are computed live because `documents.trending_score`,
 * `distinct_recommender_count`, and `backlink_count` are only maintained for the
 * 4-day discover slice and are stale for days 5–7 (see `recompute.ts`). Backlinks
 * have no per-event timestamp so they're added undecayed off `backlink_count`,
 * which itself under-counts days 5–7 — a small, accepted asymmetry (likes are the
 * primary, fully-accurate signal).
 */
export async function weekInReviewArticles(
  db: Db,
  schema: Schema,
  {
    sinceDays,
    limit,
    excludeUris = [],
    excludeReadForDid,
    excludeBridged = false,
    languages,
  }: {
    sinceDays: number;
    limit: number;
    /** Articles already shown elsewhere (the digest's best-of picks). */
    excludeUris?: Array<string>;
    /** Omit documents this reader has already read (weekly digest). */
    excludeReadForDid?: string;
    /** Hide bridged repos — see {@link ArticleCardQuery.excludeBridged}. */
    excludeBridged?: BridgeExclusion;
    /** See {@link ArticleCardQuery.languages}. */
    languages?: ReadonlyArray<string>;
  },
): Promise<Array<ArticleCard>> {
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");

  // Decay-weighted sum of the article's distinct-ish likes over the window. Each
  // like is weighted by its own age at WEEK_HALF_LIFE_HOURS; mirrors the `rec`
  // CTE in recompute.ts but with the gentler week half-life.
  const likeAgeHours =
    "extract(epoch from (now() - coalesce(r.created_at, r.indexed_at))) / 3600.0";
  const windowPredicate = sql`
      r.document_uri = ${d.uri}
      and r.deleted = false
      and r.recommender_did <> ${d.did}
      and coalesce(r.created_at, r.indexed_at) > now() - (${sinceDays}::text || ' days')::interval`;

  const decayedLikes = sql`coalesce((
    select sum(${sql.raw(halfLifeDecaySql(likeAgeHours, WEEK_HALF_LIFE_HOURS))})
    from recommends r
    where ${windowPredicate}
  ), 0)`;
  const distinctLikers = sql`(
    select count(distinct r.recommender_did)::int
    from recommends r
    where ${windowPredicate}
  )`;
  const weekScore = sql`${decayedLikes} + ${WEEK_BACKLINK_WEIGHT}::float8 * coalesce(${d.backlinkCount}, 0)`;

  const conds = [
    eq(d.deleted, false),
    discoverEligibleArticleWhere(d, p),
    documentPublishedNotInFuture(d),
    notAdultArticleWhere(schema),
    sql`${d.publishedAt} > now() - (${sinceDays}::text || ' days')::interval`,
    sql`coalesce(octet_length(${d.textContent}), 0) >= ${WEEK_MIN_BODY_BYTES}`,
    sql`${distinctLikers} >= ${MIN_ARTICLE_RECOMMENDERS}`,
  ];
  if (excludeUris.length > 0) {
    conds.push(notInArray(d.uri, excludeUris));
  }
  if (excludeReadForDid) {
    conds.push(documentUnreadWhere(schema, excludeReadForDid));
  }
  if (excludeBridged) {
    conds.push(notBridgedArticleWhere(schema, excludeBridged));
  }
  const languageWhere = documentInLanguagesWhere(schema, languages);
  if (languageWhere) {
    conds.push(languageWhere);
  }

  const rows = await db
    .select({
      ...trendingArticleSelection(schema),
      weekScore: weekScore.mapWith(Number),
      distinctLikers: distinctLikers.mapWith(Number),
    })
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(and(...conds))
    .orderBy(desc(weekScore), desc(distinctLikers), desc(d.publishedAt))
    .limit(trendingFetchPoolSize(limit));

  const cards = rows.map((row) => toArticleCard(row));
  return applyTrendingDiversityCaps(cards, limit).slice(0, limit);
}

/**
 * How many articles the full Trending page lists, stopping at `cap` (the page's
 * own maximum). Applies the page's per-source cap, so the badge and the list
 * agree.
 */
export async function countTrendingPageArticles(
  db: Db,
  schema: Schema,
  {
    excludeBridged = false,
    languages,
    cap,
  }: {
    excludeBridged?: BridgeExclusion;
    languages?: ReadonlyArray<string>;
    cap: number;
  },
): Promise<number> {
  const d = schema.documents;
  const p = schema.publications;

  const rows = await db
    .select({ uri: d.uri, did: d.did, publicationUri: d.publicationUri })
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .where(
      and(
        ...trendingArticleWhere(schema, "page", [], excludeBridged, languages),
      ),
    )
    .orderBy(...trendingOrder(d))
    .limit(trendingFetchPoolSize(cap));
  return applyTrendingDiversityCaps(rows, cap, MAX_PER_SOURCE_ON_PAGE).length;
}

/**
 * Trending publications ranked by the precomputed `publication_stats`
 * (`trending_score` = normalized decay/velocity blend with Constellation
 * backlink aggregate, recomputed on a schedule by `recomputeDerived()`).
 * Requires at least one indexed article and one subscriber so empty shells
 * never surface.
 */
export async function trendingPublications(
  db: Db,
  _schema: Schema,
  limit: number,
  opts: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<PublicationCard>> {
  const rows = await selectTrendingPublicationRows(db, limit, opts);
  return rows.map((row) => toPublicationCard(row));
}

/** URIs of the current trending set — used to dedupe other Discover rails. */
export async function trendingPublicationUris(
  db: Db,
  _schema: Schema,
  limit: number,
  opts: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<string>> {
  const rows = await selectTrendingPublicationRows(db, limit, opts);
  return rows.map((row) => row.uri);
}

type TrendingPublicationRow = Parameters<typeof toPublicationCard>[0];

async function selectTrendingPublicationRows(
  db: Db,
  limit: number,
  { excludeBridged = false }: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<TrendingPublicationRow>> {
  // `pr` is LEFT JOINed, so the NULL branch is load-bearing: an unresolved
  // handle keeps the publication (see `notBridgedPublicationWhere`).
  const bridgeFilter = excludeBridged
    ? sql`AND (pr.handle IS NULL OR pr.handle NOT ILIKE ${bridgeHandlePattern(
        excludeBridged,
      )})`
    : sql``;
  const result = await db.execute(sql`
    SELECT
      p.uri,
      p.did,
      p.name,
      p.url,
      p.description,
      p.icon_cid AS "iconCid",
      pr.avatar_url AS "ownerAvatarUrl",
      pr.handle AS "ownerHandle",
      p.topic,
      p.verified,
      coalesce(st.subscriber_count, 0)::int AS "subscriberCount",
      coalesce(st.document_count, 0)::int AS "documentCount",
      st.last_document_at AS "lastDocumentAt"
    FROM publications p
    LEFT JOIN profiles pr ON pr.did = p.did
    JOIN publication_stats st ON st.publication_uri = p.uri
    WHERE p.show_in_discover = true
      AND p.deleted = false
      AND p.url NOT ILIKE ${EXCLUDED_PUBLICATION_URL_PATTERN}
      AND coalesce(st.document_count, 0) > 0
      AND coalesce(st.subscriber_count, 0) > 0
      AND ${notAdultPublicationSql(sql`p.uri`, sql`p.did`)}
      AND ${notSpamAccountSql(sql`p.did`)}
      ${bridgeFilter}
    ORDER BY
      coalesce(st.trending_score, 0) DESC,
      coalesce(st.subscriber_count, 0) DESC,
      coalesce(st.document_count, 0) DESC,
      p.name ASC
    LIMIT ${limit}
  `);

  return result.rows as Array<TrendingPublicationRow>;
}

export type DiscoverDirectorySort = "readers" | "active" | "az";

export interface DiscoverTopicChip {
  topic: string;
  count: number;
}

/** Primary topic for a publication: indexed `topic`, else top document tag. */
function publicationEffectiveTopicSql(
  p: Schema["publications"],
): ReturnType<typeof sql<string | null>> {
  return sql<string | null>`coalesce(
    ${p.topic},
    (
      SELECT lower(btrim(tag))
      FROM documents d, unnest(d.tags) AS tag
      WHERE d.publication_uri = ${p.uri}
        AND d.deleted = false
        AND btrim(tag) <> ''
      GROUP BY lower(btrim(tag))
      ORDER BY count(*) DESC, lower(btrim(tag)) ASC
      LIMIT 1
    )
  )`;
}

/** Match a tag against a publication's effective topic or any indexed document tag. */
function publicationTagMatchSql(
  p: Schema["publications"],
  effectiveTopic: ReturnType<typeof publicationEffectiveTopicSql>,
  tag: string,
): ReturnType<typeof sql<boolean>> {
  return sql<boolean>`(
    lower(btrim(${effectiveTopic})) = lower(btrim(${tag}))
    OR exists (
      select 1
      from documents doc, unnest(doc.tags) as doc_tag
      where doc.publication_uri = ${p.uri}
        and doc.deleted = false
        and btrim(doc_tag) <> ''
        and lower(btrim(doc_tag)) = lower(btrim(${tag}))
    )
  )`;
}

/**
 * Total publications the network knows about: every non-deleted publication
 * that isn't an excluded platform profile (blento.app). Deliberately ignores
 * `show_in_discover` and topic/document gating — this is the headline "Known
 * publications" tally, a simple count of real publications.
 */
export async function countKnownPublications(
  db: Db,
  { excludeBridged = false }: { excludeBridged?: BridgeExclusion } = {},
): Promise<number> {
  const bridgeFilter = excludeBridged
    ? sql`AND NOT EXISTS (
        SELECT 1 FROM profiles wb
        WHERE wb.did = publications.did
          AND wb.handle ILIKE ${bridgeHandlePattern(excludeBridged)}
      )`
    : sql``;
  const result = await db.execute(sql`
    SELECT count(*)::int AS count
    FROM publications
    WHERE deleted = false
      AND url NOT ILIKE ${EXCLUDED_PUBLICATION_URL_PATTERN}
      ${bridgeFilter}
  `);
  const row = result.rows[0] as { count?: number } | undefined;
  return row?.count ?? 0;
}

/**
 * Topic chips for Discover — the full tag vocabulary of the network, not just
 * each publication's single dominant tag. A chip is any distinct document tag
 * (plus any explicit `publications.topic`) across discover-eligible
 * publications, counted by how many publications a reader would reach by
 * selecting it. That count mirrors the chip click path, which filters with
 * `topicMatch: "document"` — matching a publication's effective topic OR any of
 * its document tags — so every chip is guaranteed to return results.
 *
 * Reads the precomputed `discover_topic_counts` table (refreshed daily by
 * `recomputeDiscoverTopicCounts()`); aggregating the vocabulary live is a ~2s network-wide
 * `unnest(tags)` scan, far too slow for this request-path, Suspense-gated
 * query. `query`, when set, filters the vocabulary by a case-insensitive
 * substring (trigram-indexed) so the popover search can reach tags past the
 * default `limit`.
 */
export async function discoverPublicationTopics(
  db: Db,
  { limit, query = null }: { limit: number; query?: string | null },
): Promise<Array<DiscoverTopicChip>> {
  const trimmedQuery = query?.trim() ?? "";
  const queryCond = trimmedQuery
    ? sql`topic ILIKE ${`%${trimmedQuery}%`}`
    : sql`true`;

  const result = await db.execute(sql`
    SELECT topic, publication_count AS count
    FROM discover_topic_counts
    WHERE ${queryCond}
    ORDER BY publication_count DESC, topic ASC
    LIMIT ${limit}
  `);

  return result.rows as unknown as Array<DiscoverTopicChip>;
}

/**
 * Discover "All publications" directory — topic filter + pagination, sorted by
 * the precomputed `publication_stats` aggregates: subscriber/recommend totals
 * (Readers), latest indexed article (Active), or display name (A–Z). The stats
 * are refreshed on a schedule by `recomputeDerived()`.
 */
export type DiscoverDirectoryTopicMatch = "effective" | "document";

export async function discoverDirectoryPublications(
  db: Db,
  schema: Schema,
  {
    topic = null,
    topicMatch = "effective",
    sort,
    limit,
    offset,
    query = null,
    excludeBridged = false,
    excludeAdult = false,
    viewerDid,
    muterDid,
  }: {
    topic?: string | null;
    /** `effective` = publication topic only; `document` = topic or any document tag. */
    topicMatch?: DiscoverDirectoryTopicMatch;
    sort: DiscoverDirectorySort;
    limit: number;
    offset: number;
    query?: string | null;
    /** Hide bridged repos — see {@link ArticleCardQuery.excludeBridged}. */
    excludeBridged?: BridgeExclusion;
    /** See {@link ArticleCardQuery.excludeAdult}. */
    excludeAdult?: boolean;
    /** See {@link ArticleCardQuery.viewerDid}. */
    viewerDid?: string;
    /** See {@link ArticleCardQuery.muterDid}. */
    muterDid?: string;
  },
): Promise<Array<PublicationCard>> {
  const p = schema.publications;
  const pr = schema.profiles;
  const st = schema.publicationStats;

  const effectiveTopic = publicationEffectiveTopicSql(p);

  const conds = [discoverEligiblePublicationWhere(p)];
  if (excludeBridged) {
    conds.push(notBridgedPublicationOwnerWhere(schema, excludeBridged));
  }
  if (excludeAdult) {
    conds.push(notAdultPublicationWhere(schema));
  }
  if (viewerDid) {
    conds.push(notBlockedByViewer(schema, viewerDid, sql`${p.did}`));
  }
  if (muterDid) {
    conds.push(
      notMutedByViewer(schema, muterDid, {
        authorDidExpr: sql`${p.did}`,
        pubUriExpr: sql`${p.uri}`,
        textExprs: [sql`${p.name}`, sql`${p.description}`],
      }),
    );
  }
  if (topic) {
    conds.push(
      topicMatch === "document"
        ? publicationTagMatchSql(p, effectiveTopic, topic)
        : sql`lower(btrim(${effectiveTopic})) = lower(btrim(${topic}))`,
    );
  }

  const trimmedQuery = query?.trim() ?? "";
  // Shared with `/search`'s Publications section so the two directory searches
  // can't drift apart again — see `publication-search.ts`.
  const searchTerms = trimmedQuery
    ? publicationSearchTerms(trimmedQuery)
    : null;
  const searchArms = { effectiveTopicExpr: effectiveTopic };

  if (searchTerms) {
    conds.push(publicationSearchMatchSql(p, pr, searchTerms, searchArms));
  }

  const sortName = publicationSortNameSql(p.name, p.url);

  const sortTieBreak =
    sort === "az"
      ? [asc(sortName), asc(p.uri)]
      : sort === "active"
        ? [sql`${st.lastDocumentAt} desc nulls last`, asc(sortName), asc(p.uri)]
        : [
            sql`(coalesce(${st.subscriberCount}, 0) * 2.0 + coalesce(${st.recommendCount}, 0) * 1.0) desc`,
            asc(sortName),
            asc(p.uri),
          ];

  const orderBy = searchTerms
    ? [
        desc(publicationSearchRankSql(p, pr, searchTerms, searchArms)),
        ...sortTieBreak,
      ]
    : sortTieBreak;

  const rows = await db
    .select({
      uri: p.uri,
      did: p.did,
      name: p.name,
      url: p.url,
      description: p.description,
      iconCid: p.iconCid,
      ownerAvatarUrl: pr.avatarUrl,
      ownerHandle: pr.handle,
      topic: effectiveTopic,
      verified: p.verified,
      subscriberCount: sql<number>`coalesce(${st.subscriberCount}, 0)`.mapWith(
        Number,
      ),
      documentCount: sql<number>`coalesce(${st.documentCount}, 0)`.mapWith(
        Number,
      ),
      lastDocumentAt: st.lastDocumentAt,
    })
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(and(...conds))
    .orderBy(...orderBy)
    .limit(limit)
    .offset(offset);

  return rows.map((row) => toPublicationCard(row));
}

/** Document `tags` array includes `tag` (case-insensitive). */
/**
 * Normalized form of a tag as stored in the `documents_tags_norm_idx` GIN index
 * (lowercased, trimmed). Callers compare against
 * `immutable_normalized_tags(tags)` so the index can serve the predicate.
 */
function normalizedTagSql(tag: string): SQL {
  return sql`lower(btrim(${tag}))`;
}

/**
 * Document carries `tag` (case/whitespace-insensitive).
 *
 * Expressed as array containment against `immutable_normalized_tags(tags)` so
 * the GIN index answers it directly. The equivalent `exists (... unnest(tags)
 * ...)` form is not indexable and forced a full seq scan of `documents` — a tag
 * page cost seconds even when the tag matched nothing (see migration 0014).
 */
function documentCarriesTagWhere(d: Schema["documents"], tag: string): SQL {
  return sql`immutable_normalized_tags(${d.tags}) @> array[${normalizedTagSql(tag)}]`;
}

/**
 * A tag page's document URIs with the web-bridge mirrors excluded, tag-first.
 *
 * Only for readers hiding the mirrors — {@link selectArticleCards} keeps its
 * ordinary shape otherwise, and this one must not replace it. The ordinary shape
 * lets Postgres walk `documents_published_idx` in date order and apply the tag
 * as a filter, stopping once it has a page. That is excellent when most matches
 * survive (the "news" tag: 86ms) and catastrophic when almost none do: the
 * mirrors are ~99.85% of that tag, so the same walk discards ~200k index rows to
 * find 24, at **3.2s** — and on tags whose survivors sit further down, **19s**.
 *
 * So the tag predicate is forced first instead, in a `MATERIALIZED` CTE that
 * carries its own ordering columns: the GIN index yields the tag's documents,
 * the mirror and eligibility filters run over that bounded set, and the top-N
 * sort never returns to `documents`. Cost then tracks the tag's size rather than
 * the survival rate — 142ms to 3.0s across the corpus's largest tags, against
 * 3.2s to 19.2s for the ordinary shape with the same filter.
 *
 * Do NOT "simplify" this by joining the CTE back to `documents` to reuse the
 * existing predicates: that hands the planner a hash join over the whole table
 * and measured 6.5s. The CTE must carry every column the outer query needs.
 *
 * Same lesson, same fix as `topicDocumentUris` in `#/server/reader/topics`.
 */
async function selectTagArticleUris(
  db: Db,
  schema: Schema,
  {
    tag,
    sort = "recent",
    limit,
    offset,
    excludeBridged,
    languages,
  }: {
    tag: string;
    sort?: ArticleCardSort;
    limit: number;
    offset: number;
    excludeBridged: Exclude<BridgeExclusion, false>;
    languages?: ReadonlyArray<string>;
  },
): Promise<Array<string>> {
  const orderBy =
    sort === "trending"
      ? sql`t.trending_score desc, t.published_at desc nulls last, t.uri desc`
      : sort === "popular"
        ? sql`(
              select count(*)::int from ${schema.recommends} rec
              where rec.document_uri = t.uri and rec.deleted = false
            ) desc,
            coalesce(t.backlink_count, 0) desc,
            t.published_at desc nulls last, t.uri desc`
        : sql`t.published_at desc nulls last, t.uri desc`;

  const adultFilter =
    excludeBridged === "signed-out"
      ? sql`and ${notAdultDocumentSql({
          did: sql`t.did`,
          publicationUri: sql`t.publication_uri`,
          title: sql`t.title`,
        })}`
      : sql``;

  const result = await db.execute(sql`
    with tagged as materialized (
      select uri, title, published_at, did, publication_uri, trending_score, backlink_count
      from ${schema.documents}
      where deleted = false
        and (published_at is null or published_at <= now())
        and immutable_normalized_tags(tags) @> array[${normalizedTagSql(tag)}]
        ${documentInLanguagesSql(sql`${schema.documents.uri}`, languages)}
    )
    select t.uri
    from tagged t
    left join ${schema.publications} p on p.uri = t.publication_uri
    where (
        p.uri is null
        or (
          p.deleted = false
          and p.show_in_discover = true
          and p.url not ilike ${EXCLUDED_PUBLICATION_URL_PATTERN}
        )
      )
      and not exists (
        select 1 from ${schema.profiles} wba
        where wba.did = t.did
          and wba.handle ilike ${bridgeHandlePattern(excludeBridged)}
      )
      and not exists (
        select 1 from ${schema.profiles} wbp
        where wbp.did = p.did
          and wbp.handle ilike ${bridgeHandlePattern(excludeBridged)}
      )
      ${adultFilter}
      and ${notSpamDocumentSql(sql`t.did`, sql`p.did`)}
    order by ${orderBy}
    limit ${limit} offset ${offset}
  `);

  return executeRows<{ uri: string }>(result).map((row) => row.uri);
}

/**
 * The author hasn't published {@link AUTHOR_BURST_POSTS} newer documents within
 * {@link AUTHOR_BURST_HOURS} of this one — so a burst of seventy posts takes
 * two places in a chronological feed instead of the whole page.
 *
 * A property of the document rather than of the page, so offsets stay stable.
 * `uri` breaks ties for batches published with a single timestamp.
 */
function notBuriedByAuthorWhere(schema: Schema): SQL {
  const d = schema.documents;
  return sql`not exists (
    select 1 from ${d} newer
    where newer.did = ${d.did}
      and newer.deleted = false
      and newer.published_at >= ${d.publishedAt}
      and newer.published_at <= least(
        now(),
        ${d.publishedAt} + ${AUTHOR_BURST_HOURS} * interval '1 hour'
      )
      and (newer.published_at, newer.uri) > (${d.publishedAt}, ${d.uri})
    offset ${AUTHOR_BURST_POSTS - 1} limit 1
  )`;
}

/**
 * Newest-first document ordering, spelled to match the `published_at DESC NULLS
 * LAST` indexes (`documents_published_idx`,
 * `documents_publication_published_idx`).
 *
 * Drizzle's `desc()` emits a bare `DESC`, which Postgres reads as NULLS FIRST —
 * and it will not match a NULLS LAST index even though `published_at` is
 * `NOT NULL`, so the ordering is semantically identical. That mismatch cost a
 * full scan: `/latest?filter=all` planned a parallel Seq Scan over ~345k
 * documents plus a top-N heapsort (726ms) where the index gives an ordered scan
 * that stops after ~37 rows (0.3ms).
 */
export function documentsNewestFirst(d: Schema["documents"]): Array<SQL> {
  return [sql`${d.publishedAt} desc nulls last`, desc(d.uri)];
}

/**
 * Oldest-first document ordering — publication order rather than
 * reverse-chronological, for a reader who has asked to read an archive from its
 * beginning (see `#/lib/publication/archive-order`), and for the comic spine,
 * whose absolute page numbers only mean anything front-to-back.
 *
 * Spelled as the exact reverse of {@link documentsNewestFirst}, down to the NULLS
 * placement, so the two are mirror images and Postgres can serve either by
 * walking the same `(publication_uri, published_at)` index in the matching
 * direction rather than sorting.
 */
export function documentsOldestFirst(d: Schema["documents"]): Array<SQL> {
  return [sql`${d.publishedAt} asc nulls first`, asc(d.uri)];
}

/**
 * `ORDER BY` for an {@link ArticleCardSort}. Every ranking falls back to
 * newest-first, so score ties (the common case — `trending_score` is 0 outside
 * the 4-day discover slice, and most articles have no likes) stay chronological
 * and `documents.uri` keeps paging deterministic.
 */
function articleCardOrderBy(
  schema: Schema,
  sort: ArticleCardSort = "recent",
): Array<SQL> {
  const d = schema.documents;
  const newestFirst = documentsNewestFirst(d);

  if (sort === "trending") {
    return [sql`${d.trendingScore} desc`, ...newestFirst];
  }
  if (sort === "popular") {
    return [
      sql`${documentRecommendCountSql(schema)} desc`,
      sql`coalesce(${d.backlinkCount}, 0) desc`,
      ...newestFirst,
    ];
  }
  return newestFirst;
}

/** Count indexed, published articles carrying a tag on discover-eligible pubs. */
export async function countTagArticles(
  db: Db,
  schema: Schema,
  tag: string,
  {
    excludeBridged = false,
    languages,
  }: {
    excludeBridged?: BridgeExclusion;
    languages?: ReadonlyArray<string>;
  } = {},
): Promise<number> {
  const d = schema.documents;
  const p = schema.publications;

  const row = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .where(
      and(
        eq(d.deleted, false),
        documentPublishedNotInFuture(d),
        discoverEligibleArticleWhere(d, p),
        documentCarriesTagWhere(d, tag),
        ...(excludeBridged
          ? [notBridgedArticleWhere(schema, excludeBridged)]
          : []),
        documentInLanguagesWhere(schema, languages),
      ),
    );

  return row[0]?.count ?? 0;
}

/** Publication has at least one indexed, published document carrying `tag`. */
function publicationHasTaggedDocumentSql(
  p: Schema["publications"],
  d: Schema["documents"],
  tag: string,
): SQL {
  return sql`exists (
    select 1
    from ${d} doc
    where doc.publication_uri = ${p.uri}
      and doc.deleted = false
      and doc.published_at <= now()
      and immutable_normalized_tags(doc.tags) @> array[${normalizedTagSql(tag)}]
  )`;
}

/** Indexed, published documents on a publication that carry a given tag. */
function publicationTaggedPostCountSql(
  p: Schema["publications"],
  d: Schema["documents"],
  tag: string,
): ReturnType<typeof sql<number>> {
  return sql<number>`coalesce((
    select count(*)::int
    from ${d} doc
    where doc.publication_uri = ${p.uri}
      and doc.deleted = false
      and doc.published_at <= now()
      and immutable_normalized_tags(doc.tags) @> array[${normalizedTagSql(tag)}]
  ), 0)`;
}

export interface TagPublicationCard extends PublicationCard {
  /** Posts on this publication indexed with the directory tag. */
  taggedPostCount: number;
}

export type TagDirectorySort = DiscoverDirectorySort | "tagged";

/**
 * Tag directory — discover-eligible publications with at least one indexed,
 * published document carrying the tag, plus per-publication tagged-post counts.
 */
export async function tagDirectoryPublications(
  db: Db,
  schema: Schema,
  {
    tag,
    sort,
    limit,
    offset,
    excludeBridged = false,
    viewerDid,
    muterDid,
  }: {
    tag: string;
    sort: TagDirectorySort;
    limit: number;
    offset: number;
    /** Hide bridged repos — see {@link ArticleCardQuery.excludeBridged}. */
    excludeBridged?: BridgeExclusion;
    /** See {@link ArticleCardQuery.viewerDid}. */
    viewerDid?: string;
    /** See {@link ArticleCardQuery.muterDid}. */
    muterDid?: string;
  },
): Promise<Array<TagPublicationCard>> {
  const p = schema.publications;
  const pr = schema.profiles;
  const st = schema.publicationStats;
  const d = schema.documents;

  const effectiveTopic = publicationEffectiveTopicSql(p);
  const taggedPostCount = publicationTaggedPostCountSql(p, d, tag);

  const conds = [
    discoverEligiblePublicationWhere(p),
    publicationHasTaggedDocumentSql(p, d, tag),
    ...(excludeBridged
      ? [notBridgedPublicationOwnerWhere(schema, excludeBridged)]
      : []),
  ];
  if (viewerDid) {
    conds.push(notBlockedByViewer(schema, viewerDid, sql`${p.did}`));
  }
  if (muterDid) {
    conds.push(
      notMutedByViewer(schema, muterDid, {
        authorDidExpr: sql`${p.did}`,
        pubUriExpr: sql`${p.uri}`,
        textExprs: [sql`${p.name}`, sql`${p.description}`],
      }),
    );
  }

  const sortName = publicationSortNameSql(p.name, p.url);

  const sortTieBreak =
    sort === "tagged"
      ? [desc(taggedPostCount), asc(sortName), asc(p.uri)]
      : sort === "az"
        ? [asc(sortName), asc(p.uri)]
        : sort === "active"
          ? [
              sql`${st.lastDocumentAt} desc nulls last`,
              asc(sortName),
              asc(p.uri),
            ]
          : [
              sql`(coalesce(${st.subscriberCount}, 0) * 2.0 + coalesce(${st.recommendCount}, 0) * 1.0) desc`,
              asc(sortName),
              asc(p.uri),
            ];

  const rows = await db
    .select({
      uri: p.uri,
      did: p.did,
      name: p.name,
      url: p.url,
      description: p.description,
      iconCid: p.iconCid,
      ownerAvatarUrl: pr.avatarUrl,
      ownerHandle: pr.handle,
      topic: effectiveTopic,
      verified: p.verified,
      subscriberCount: sql<number>`coalesce(${st.subscriberCount}, 0)`.mapWith(
        Number,
      ),
      documentCount: sql<number>`coalesce(${st.documentCount}, 0)`.mapWith(
        Number,
      ),
      lastDocumentAt: st.lastDocumentAt,
      taggedPostCount: taggedPostCount.mapWith(Number),
    })
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(and(...conds))
    .orderBy(...sortTieBreak)
    .limit(limit)
    .offset(offset);

  return rows.map((row) => ({
    ...toPublicationCard(row),
    taggedPostCount: row.taggedPostCount,
  }));
}

/** Count discover-eligible publications with indexed posts carrying `tag`. */
export async function countTagPublications(
  db: Db,
  schema: Schema,
  tag: string,
  { excludeBridged = false }: { excludeBridged?: BridgeExclusion } = {},
): Promise<number> {
  const p = schema.publications;
  const d = schema.documents;

  const row = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(p)
    .where(
      and(
        discoverEligiblePublicationWhere(p),
        publicationHasTaggedDocumentSql(p, d, tag),
        ...(excludeBridged
          ? [notBridgedPublicationOwnerWhere(schema, excludeBridged)]
          : []),
      ),
    );

  return row[0]?.count ?? 0;
}

/** Every discover-eligible publication URI with indexed posts carrying `tag`. */
export async function selectTagPublicationUris(
  db: Db,
  schema: Schema,
  tag: string,
  { excludeBridged = false }: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<string>> {
  const p = schema.publications;
  const d = schema.documents;

  const rows = await db
    .select({ uri: p.uri })
    .from(p)
    .where(
      and(
        discoverEligiblePublicationWhere(p),
        publicationHasTaggedDocumentSql(p, d, tag),
        ...(excludeBridged
          ? [notBridgedPublicationOwnerWhere(schema, excludeBridged)]
          : []),
      ),
    )
    .orderBy(asc(p.uri));

  return rows.map((row) => row.uri);
}

export interface PublicationRailOpts {
  /** Publication URIs to omit (e.g. the current trending set). */
  excludeUris?: Array<string>;
  /**
   * Follow set to anchor on / exclude from suggestions. Pass the reader's
   * *effective* follows (subscriptions + saved-list publications) so list
   * members aren't re-suggested; defaults to raw subscriptions.
   */
  followUris?: Array<string>;
  /**
   * Rotation seed (see {@link rotationSeed}). Pass a surface-specific seed so
   * home / discover / digest rails draw different slices of the candidate
   * pool; defaults to a per-viewer daily seed.
   */
  seed?: string;
  /**
   * Drop Bridgy Fed's bulk web-bridge mirrors (`*.web.brid.gy`) from the rail —
   * see {@link notBridgedPublicationWhere}. Filtered in SQL (not after the
   * fact) so the rail still fills to `limit`.
   */
  excludeBridged?: BridgeExclusion;
}

function mergeExcludeUris(...groups: Array<Array<string>>): Array<string> {
  return [...new Set(groups.flat())];
}

type ScoredUri = { uri: string; score: number };

function mergeScoredUris(
  groups: Array<{ weight: number; scores: Array<ScoredUri> }>,
): Array<ScoredUri> {
  const merged = new Map<string, number>();
  for (const { weight, scores } of groups) {
    for (const { uri, score } of scores) {
      merged.set(uri, (merged.get(uri) ?? 0) + score * weight);
    }
  }
  return [...merged.entries()]
    .map(([uri, score]) => ({ uri, score }))
    .toSorted((a, b) => b.score - a.score);
}

/** Fetch {@link PublicationCard}s for `uris`, preserving rank order. */
async function publicationCardsByOrderedUris(
  db: Db,
  schema: Schema,
  uris: Array<string>,
  { excludeBridged = false }: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<PublicationCard>> {
  if (uris.length === 0) {
    return [];
  }

  const p = schema.publications;
  const st = schema.publicationStats;
  const pr = schema.profiles;
  const rows = await db
    .select(publicationCardColumns(schema))
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(
      and(
        inArray(p.uri, uris),
        eq(p.deleted, false),
        discoverEligiblePublicationWhere(p),
        hasIndexedDocuments(db, schema, p.uri),
        ...(excludeBridged
          ? [notBridgedPublicationWhere(schema, excludeBridged)]
          : []),
      ),
    );

  const byUri = new Map(rows.map((row) => [row.uri, toPublicationCard(row)]));
  return uris
    .map((uri) => byUri.get(uri))
    .filter((pub): pub is PublicationCard => pub != null);
}

async function cosubScoresForAnchors(
  db: Db,
  schema: Schema,
  anchorUris: Array<string>,
  excludeUris: Array<string>,
): Promise<Array<ScoredUri>> {
  if (anchorUris.length === 0) {
    return [];
  }

  const cs = schema.publicationCosubscriptions;
  const conds = [inArray(cs.publicationUri, anchorUris)];
  if (excludeUris.length > 0) {
    conds.push(notInArray(cs.relatedPublicationUri, excludeUris));
  }

  const rows = await db
    .select({
      uri: cs.relatedPublicationUri,
      score: sql<number>`sum(${cs.score})`.mapWith(Number),
    })
    .from(cs)
    .where(and(...conds))
    .groupBy(cs.relatedPublicationUri);

  return rows.map((row) => ({ uri: row.uri, score: row.score }));
}

async function corecommendScoresForAnchors(
  db: Db,
  schema: Schema,
  anchorUris: Array<string>,
  excludeUris: Array<string>,
): Promise<Array<ScoredUri>> {
  if (anchorUris.length === 0) {
    return [];
  }

  const cc = schema.publicationCorecommends;
  const conds = [inArray(cc.publicationUri, anchorUris)];
  if (excludeUris.length > 0) {
    conds.push(notInArray(cc.relatedPublicationUri, excludeUris));
  }

  const rows = await db
    .select({
      uri: cc.relatedPublicationUri,
      score: sql<number>`sum(${cc.score})`.mapWith(Number),
    })
    .from(cc)
    .where(and(...conds))
    .groupBy(cc.relatedPublicationUri);

  return rows.map((row) => ({ uri: row.uri, score: row.score }));
}

/**
 * Publications liked by readers who also follow the anchor set (personalized
 * social signal). Scores are normalized by each publication's total recommend
 * base (`count / sqrt(total)`) so already-huge publications don't drown out
 * niche ones that are disproportionately liked by the reader's cohort.
 */
async function coReaderLikeScores(
  db: Db,
  schema: Schema,
  anchorUris: Array<string>,
  readerDid: string,
  excludeUris: Array<string>,
): Promise<Array<ScoredUri>> {
  if (anchorUris.length === 0) {
    return [];
  }

  const sub = schema.subscriptions;
  const rc = schema.recommends;
  const doc = schema.documents;
  const st = schema.publicationStats;

  const coReaders = db
    .selectDistinct({ did: sub.subscriberDid })
    .from(sub)
    .where(
      and(
        inArray(sub.publicationUri, anchorUris),
        ne(sub.subscriberDid, readerDid),
        eq(sub.deleted, false),
      ),
    )
    .as("co_readers");

  const recConds = [eq(rc.deleted, false), eq(doc.deleted, false)];
  if (excludeUris.length > 0) {
    recConds.push(notInArray(doc.publicationUri, excludeUris));
  }

  const rows = await db
    .select({
      uri: doc.publicationUri,
      score: sql<number>`count(distinct ${rc.recommenderDid})::float8
        / sqrt(greatest(max(coalesce(${st.recommendCount}, 0)), 1)::float8)`.mapWith(
        Number,
      ),
    })
    .from(rc)
    .innerJoin(doc, eq(doc.uri, rc.documentUri))
    .innerJoin(coReaders, eq(coReaders.did, rc.recommenderDid))
    .leftJoin(st, eq(st.publicationUri, doc.publicationUri))
    .where(and(...recConds, isNotNull(doc.publicationUri)))
    .groupBy(doc.publicationUri);

  return rows
    .filter((row): row is { uri: string; score: number } => row.uri != null)
    .map((row) => ({ uri: row.uri, score: row.score }));
}

/** Publications with at least one indexed, non-deleted document. */
function hasIndexedDocuments(
  db: Db,
  schema: Schema,
  publicationUri: typeof schema.publications.uri,
) {
  const doc = schema.documents;
  return exists(
    db
      .select({ one: sql`1` })
      .from(doc)
      .where(
        and(eq(doc.publicationUri, publicationUri), eq(doc.deleted, false)),
      ),
  );
}

async function backfillPublicationRail(
  db: Db,
  schema: Schema,
  primary: Array<PublicationCard>,
  limit: number,
  excludeUris: Array<string>,
  seed?: string,
  opts: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<PublicationCard>> {
  if (primary.length >= limit) {
    return primary.slice(0, limit);
  }

  const seen = mergeExcludeUris(
    excludeUris,
    primary.map((pub) => pub.uri),
  );
  const backfill = await popularPublications(
    db,
    schema,
    limit - primary.length,
    seen,
    seed,
    opts,
  );
  return [...primary, ...backfill].slice(0, limit);
}

/**
 * Most-subscribed discover-eligible publications (cold-start "popular"), with an
 * optional exclusion set (e.g. publications the reader already follows).
 *
 * When `seed` is provided, a wider candidate pool is fetched and rank-weighted
 * sampling ({@link rotateRail}) draws the final `limit`, so the rail rotates
 * daily/per-surface instead of showing the identical top-N to everyone.
 */
export async function popularPublications(
  db: Db,
  schema: Schema,
  limit: number,
  excludeUris: Array<string> = [],
  seed?: string,
  { excludeBridged = false }: { excludeBridged?: BridgeExclusion } = {},
): Promise<Array<PublicationCard>> {
  const p = schema.publications;
  const st = schema.publicationStats;
  const pr = schema.profiles;

  const conds = [
    discoverEligiblePublicationWhere(p),
    hasIndexedDocuments(db, schema, p.uri),
  ];
  if (excludeUris.length > 0) {
    conds.push(notInArray(p.uri, excludeUris));
  }
  if (excludeBridged) {
    conds.push(notBridgedPublicationWhere(schema, excludeBridged));
  }

  const poolSize = seed ? limit * ROTATION_POOL_MULTIPLIER : limit;
  const rows = await db
    .select(publicationCardColumns(schema))
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(and(...conds))
    .orderBy(
      desc(sql`coalesce(${st.trendingScore}, 0)`),
      desc(sql`coalesce(${st.recommendCount}, 0)`),
      desc(sql`coalesce(${st.subscriberCount}, 0)`),
    )
    .limit(poolSize);
  const cards = rows.map((row) => toPublicationCard(row));
  return seed ? rotateRail(cards, limit, seed) : cards;
}

/**
 * "Recommended for you" — blends co-subscription similarity, co-recommend
 * affinity, and live likes from readers who follow the same publications.
 * Cold-start readers fall back to {@link popularPublications}.
 */
export async function recommendedPublications(
  db: Db,
  schema: Schema,
  did: string,
  limit: number,
  opts: PublicationRailOpts = {},
): Promise<Array<PublicationCard>> {
  const excludeUris = opts.excludeUris ?? [];
  const seed = opts.seed ?? rotationSeed("recommended", did);
  const railOpts = { excludeBridged: opts.excludeBridged ?? false };
  const followUris =
    opts.followUris ?? (await selectFollowUris(db, schema, did));
  if (followUris.length === 0) {
    return popularPublications(db, schema, limit, excludeUris, seed, railOpts);
  }

  const mergedExclude = mergeExcludeUris(excludeUris, followUris);
  const [cosub, corecommend, coReaderLikes] = await Promise.all([
    cosubScoresForAnchors(db, schema, followUris, mergedExclude),
    corecommendScoresForAnchors(db, schema, followUris, mergedExclude),
    coReaderLikeScores(db, schema, followUris, did, mergedExclude),
  ]);

  const ranked = mergeScoredUris([
    { weight: RECOMMENDATION_BLEND.cosub, scores: cosub },
    { weight: RECOMMENDATION_BLEND.corecommend, scores: corecommend },
    { weight: RECOMMENDATION_BLEND.coReaderLike, scores: coReaderLikes },
  ]);

  // Fetch a wider pool than needed, then rotate: rank-weighted sampling keeps
  // the strongest matches likely while letting the long tail surface across
  // days/surfaces, so the rail stops showing the same handful every time.
  const pool = await publicationCardsByOrderedUris(
    db,
    schema,
    ranked.slice(0, limit * ROTATION_POOL_MULTIPLIER).map((row) => row.uri),
    railOpts,
  );
  const primary = rotateRail(pool, limit, seed);

  return backfillPublicationRail(
    db,
    schema,
    primary,
    limit,
    mergedExclude,
    seed,
    railOpts,
  );
}

/**
 * "Followed by people you follow" — publications co-subscribed or liked by
 * readers who also follow the ones you already follow.
 */
export async function followedByPeopleYouFollow(
  db: Db,
  schema: Schema,
  did: string,
  limit: number,
  opts: PublicationRailOpts = {},
): Promise<Array<PublicationCard>> {
  const excludeUris = opts.excludeUris ?? [];
  const seed = opts.seed ?? rotationSeed("followed-by", did);
  const followUris =
    opts.followUris ?? (await selectFollowUris(db, schema, did));
  if (followUris.length === 0) {
    return [];
  }

  const sub = schema.subscriptions;
  const mergedExclude = mergeExcludeUris(excludeUris, followUris);

  const coReaders = db
    .selectDistinct({ did: sub.subscriberDid })
    .from(sub)
    .where(
      and(
        inArray(sub.publicationUri, followUris),
        ne(sub.subscriberDid, did),
        eq(sub.deleted, false),
      ),
    )
    .as("co_readers");

  const subConds = [
    notInArray(sub.publicationUri, followUris),
    eq(sub.deleted, false),
  ];
  if (excludeUris.length > 0) {
    subConds.push(notInArray(sub.publicationUri, excludeUris));
  }

  const [followScores, likeScores] = await Promise.all([
    db
      .select({
        uri: sub.publicationUri,
        score: sql<number>`count(distinct ${sub.subscriberDid})`.mapWith(
          Number,
        ),
      })
      .from(sub)
      .innerJoin(coReaders, eq(coReaders.did, sub.subscriberDid))
      .where(and(...subConds))
      .groupBy(sub.publicationUri),
    coReaderLikeScores(db, schema, followUris, did, mergedExclude),
  ]);

  const ranked = mergeScoredUris([
    { weight: RECOMMENDATION_BLEND.coReaderFollow, scores: followScores },
    { weight: RECOMMENDATION_BLEND.coReaderLike, scores: likeScores },
  ]);

  const pool = await publicationCardsByOrderedUris(
    db,
    schema,
    ranked.slice(0, limit * ROTATION_POOL_MULTIPLIER).map((row) => row.uri),
    { excludeBridged: opts.excludeBridged ?? false },
  );
  return rotateRail(pool, limit, seed);
}

/**
 * "Readers also follow" for a publication profile — blends co-subscription and
 * co-recommend similarity.
 */
export async function readersAlsoFollow(
  db: Db,
  schema: Schema,
  publicationUri: string,
  limit: number,
): Promise<Array<PublicationCard>> {
  const [cosub, corecommend] = await Promise.all([
    cosubScoresForAnchors(db, schema, [publicationUri], []),
    corecommendScoresForAnchors(db, schema, [publicationUri], []),
  ]);

  const ranked = mergeScoredUris([
    { weight: RECOMMENDATION_BLEND.cosub, scores: cosub },
    { weight: RECOMMENDATION_BLEND.corecommend, scores: corecommend },
  ]);

  return publicationCardsByOrderedUris(
    db,
    schema,
    ranked.slice(0, limit).map((row) => row.uri),
  );
}

/**
 * Publication recommendations for the article footer — co-subscribed readers
 * first, then personalized/popular fallbacks when the graph is sparse.
 */
export async function articleRecommendedPublications(
  db: Db,
  schema: Schema,
  opts: {
    publicationUri: string | null;
    readerDid?: string;
    limit: number;
  },
): Promise<Array<PublicationCard>> {
  const exclude = opts.publicationUri ? [opts.publicationUri] : [];

  if (opts.publicationUri) {
    const alsoFollow = await readersAlsoFollow(
      db,
      schema,
      opts.publicationUri,
      opts.limit,
    );
    if (alsoFollow.length > 0) {
      return alsoFollow
        .filter((pub) => !exclude.includes(pub.uri))
        .slice(0, opts.limit);
    }
  }

  if (opts.readerDid) {
    const personalized = await recommendedPublications(
      db,
      schema,
      opts.readerDid,
      opts.limit,
    );
    const filtered = personalized.filter((pub) => !exclude.includes(pub.uri));
    if (filtered.length > 0) {
      return filtered.slice(0, opts.limit);
    }
  }

  return popularPublications(db, schema, opts.limit, exclude);
}

export interface CoReaderSocialProofReader {
  did: string;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface CoReaderSocialProof {
  readers: Array<CoReaderSocialProofReader>;
  total: number;
}

/**
 * Publication-profile social proof — Bluesky accounts you follow who also
 * subscribe to or like this publication.
 */
export async function publicationFollowedByCoReaders(
  db: Db,
  schema: Schema,
  readerDid: string,
  publicationUri: string,
  limit: number,
  _opts: PublicationRailOpts = {},
): Promise<CoReaderSocialProof> {
  const { filterDidsFollowedByActor } =
    await import("#/server/atproto/bsky-relationships");

  const sub = schema.subscriptions;
  const pr = schema.profiles;
  const rc = schema.recommends;
  const doc = schema.documents;

  const [followRows, likeRows] = await Promise.all([
    db
      .selectDistinct({
        did: sub.subscriberDid,
        handle: pr.handle,
        displayName: pr.displayName,
        avatarUrl: pr.avatarUrl,
      })
      .from(sub)
      .leftJoin(pr, eq(pr.did, sub.subscriberDid))
      .where(
        and(
          eq(sub.publicationUri, publicationUri),
          eq(sub.deleted, false),
          ne(sub.subscriberDid, readerDid),
        ),
      ),
    db
      .selectDistinct({
        did: rc.recommenderDid,
        handle: pr.handle,
        displayName: pr.displayName,
        avatarUrl: pr.avatarUrl,
      })
      .from(rc)
      .innerJoin(doc, eq(doc.uri, rc.documentUri))
      .leftJoin(pr, eq(pr.did, rc.recommenderDid))
      .where(
        and(
          eq(doc.publicationUri, publicationUri),
          eq(rc.deleted, false),
          eq(doc.deleted, false),
          ne(rc.recommenderDid, readerDid),
        ),
      ),
  ]);

  const candidateDids = [
    ...new Set([
      ...followRows.map((row) => row.did),
      ...likeRows.map((row) => row.did),
    ]),
  ];
  const followedDids = await filterDidsFollowedByActor(
    readerDid,
    candidateDids,
  );
  if (followedDids.size === 0) {
    return { readers: [], total: 0 };
  }

  const filteredFollowRows = followRows.filter((row) =>
    followedDids.has(row.did),
  );
  const filteredLikeRows = likeRows.filter((row) => followedDids.has(row.did));

  const ranked = new Map<
    string,
    CoReaderSocialProofReader & { score: number }
  >();

  for (const row of filteredFollowRows) {
    ranked.set(row.did, {
      did: row.did,
      handle: row.handle,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      score: RECOMMENDATION_BLEND.coReaderFollow,
    });
  }

  for (const row of filteredLikeRows) {
    const existing = ranked.get(row.did);
    if (existing) {
      existing.score += RECOMMENDATION_BLEND.coReaderLike;
      existing.handle ??= row.handle;
      existing.displayName ??= row.displayName;
      existing.avatarUrl ??= row.avatarUrl;
    } else {
      ranked.set(row.did, {
        did: row.did,
        handle: row.handle,
        displayName: row.displayName,
        avatarUrl: row.avatarUrl,
        score: RECOMMENDATION_BLEND.coReaderLike,
      });
    }
  }

  const sorted = [...ranked.values()].toSorted((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aLabel = a.handle ?? a.displayName ?? a.did;
    const bLabel = b.handle ?? b.displayName ?? b.did;
    return aLabel.localeCompare(bLabel);
  });

  return {
    readers: sorted
      .slice(0, limit)
      .map(({ did, handle, displayName, avatarUrl }) => ({
        did,
        handle,
        displayName,
        avatarUrl,
      })),
    total: sorted.length,
  };
}

/** Blend weights for cross-publication related-article ranking. */
const RELATED_ARTICLE_BLEND = {
  coRead: 2,
  tagOverlap: 1,
} as const;

/** Fetch {@link ArticleCard}s for `uris`, preserving rank order. */
export async function selectArticleCardsByUris(
  db: Db,
  schema: Schema,
  uris: Array<string>,
  /**
   * When `lite`, omit the document body (`textContent`) from the projection.
   * Callers that only need card metadata (collection editor + newsletter
   * compose) avoid pulling full essay bodies into the payload + SSR dehydration.
   * Reading-time labels go blank for these rows, which those surfaces don't show.
   */
  opts?: {
    lite?: boolean;
    readForDid?: string;
    countOldPostsAsUnread?: boolean;
    /** See {@link ArticleCardQuery.viewerDid}. */
    viewerDid?: string;
    /** See {@link ArticleCardQuery.muterDid}. */
    muterDid?: string;
  },
): Promise<Array<ArticleCard>> {
  if (uris.length === 0) {
    return [];
  }

  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");
  const baseColumns = opts?.lite
    ? articleQueueCardColumns(schema)
    : articleCardColumns(schema);
  const selection = opts?.readForDid
    ? {
        ...baseColumns,
        isRead: documentReadExistsColumn(schema, opts.readForDid, {
          countOldPostsAsUnread: opts.countOldPostsAsUnread,
        }),
      }
    : baseColumns;
  const rows = await db
    .select(selection)
    .from(d)
    .leftJoin(p, eq(p.uri, d.publicationUri))
    .leftJoin(pr, eq(pr.did, p.did))
    .leftJoin(pa, eq(pa.did, d.did))
    .where(
      and(
        inArray(d.uri, uris),
        eq(d.deleted, false),
        documentPublishedNotInFuture(d),
        ...(opts?.viewerDid
          ? [
              notBlockedByViewer(
                schema,
                opts.viewerDid,
                sql`${d.did}`,
                atUriAuthoritySql(sql`${d.publicationUri}`),
              ),
            ]
          : []),
        ...(opts?.muterDid
          ? [
              notMutedByViewer(schema, opts.muterDid, {
                authorDidExpr: sql`${d.did}`,
                ownerDidExpr: atUriAuthoritySql(sql`${d.publicationUri}`),
                pubUriExpr: sql`${d.publicationUri}`,
                textExprs: [sql`${d.title}`, sql`${d.description}`],
              }),
            ]
          : []),
      ),
    );

  const byUri = new Map(rows.map((row) => [row.uri, toArticleCard(row)]));
  return uris
    .map((uri) => byUri.get(uri))
    .filter((doc): doc is ArticleCard => doc != null);
}

async function coReadScoresForDocument(
  db: Db,
  documentUri: string,
  publicationUri: string | null,
): Promise<Array<ScoredUri>> {
  const samePubFilter = publicationUri
    ? sql`AND d.publication_uri IS DISTINCT FROM ${publicationUri}`
    : sql``;

  const result = await db.execute(sql`
    SELECT r2.document_uri AS uri,
           count(*)::float AS score
    FROM reads r1
    INNER JOIN reads r2 ON r1.owner_did = r2.owner_did
    INNER JOIN documents d ON d.uri = r2.document_uri
    WHERE r1.document_uri = ${documentUri}
      AND r2.document_uri != ${documentUri}
      AND d.deleted = false
      AND d.published_at <= now()
      ${samePubFilter}
    GROUP BY r2.document_uri
    ORDER BY count(*) DESC
    LIMIT 30
  `);

  return result.rows as Array<ScoredUri>;
}

/**
 * Cross-publication tag-overlap scores for one document.
 *
 * The candidate scan is gated by `immutable_normalized_tags(tags) && <anchor>`
 * so `documents_tags_norm_idx` serves it — the same lesson as
 * `documentCarriesTagWhere` / migration 0014, which this query predated. The
 * `unnest(d.tags) ... WHERE lower(btrim(doc_tag)) IN (...)` form it replaces
 * wrapped the column in functions the GIN index couldn't match, so the planner
 * seq-scanned all ~3M `documents` rows into an ~11.8M-row nested loop and a
 * disk-spilling HashAggregate: 16.9s mean, and **27% of all database time**
 * across the fleet, since this fires on every article page view.
 *
 * The anchor stays a `MATERIALIZED` CTE rather than a second query — one round
 * trip matters more than the SQL here (see memory `railway-neon-region-mismatch`).
 * Scoring still unnests per candidate, but only over rows the index matched.
 * Measured on the heaviest anchor (11 tags, ~18.9K matching docs): **254ms**.
 */
export function buildTagOverlapScoresSql(
  documentUri: string,
  publicationUri: string | null,
): SQL {
  const samePubFilter = publicationUri
    ? sql`AND d.publication_uri IS DISTINCT FROM ${publicationUri}`
    : sql``;

  return sql`
    WITH anchor AS MATERIALIZED (
      SELECT immutable_normalized_tags(tags) AS tags
      FROM documents
      WHERE uri = ${documentUri}
    ),
    shared AS (
      SELECT d.uri,
             count(*)::float AS score
      FROM documents d,
           unnest(immutable_normalized_tags(d.tags)) AS doc_tag
      WHERE d.deleted = false
        AND d.uri != ${documentUri}
        AND d.published_at <= now()
        ${samePubFilter}
        AND immutable_normalized_tags(d.tags) && (SELECT tags FROM anchor)
        AND doc_tag = ANY((SELECT tags FROM anchor)::text[])
      GROUP BY d.uri
    )
    SELECT uri, score
    FROM shared
    ORDER BY score DESC
    LIMIT 30
  `;
}

async function tagOverlapScoresForDocument(
  db: Db,
  documentUri: string,
  publicationUri: string | null,
): Promise<Array<ScoredUri>> {
  const result = await db.execute(
    buildTagOverlapScoresSql(documentUri, publicationUri),
  );

  return result.rows as Array<ScoredUri>;
}

/**
 * Cross-publication articles related by shared tags and co-read patterns —
 * complements same-publication "More from" rails.
 */
export async function relatedArticles(
  db: Db,
  schema: Schema,
  opts: {
    documentUri: string;
    publicationUri: string | null;
    limit: number;
    /** Hide bridged repos — see {@link ArticleCardQuery.excludeBridged}. */
    excludeBridged?: BridgeExclusion;
    /** See {@link ArticleCardQuery.languages}. */
    languages?: ReadonlyArray<string>;
  },
): Promise<Array<ArticleCard>> {
  const [coRead, tagOverlap] = await Promise.all([
    coReadScoresForDocument(db, opts.documentUri, opts.publicationUri),
    tagOverlapScoresForDocument(db, opts.documentUri, opts.publicationUri),
  ]);

  const ranked = mergeScoredUris([
    { weight: RELATED_ARTICLE_BLEND.coRead, scores: coRead },
    { weight: RELATED_ARTICLE_BLEND.tagOverlap, scores: tagOverlap },
  ]);

  if (ranked.length === 0) {
    return [];
  }

  const exclusion = opts.excludeBridged ?? false;

  // Bridged repos are dropped after hydration rather than inside the two
  // scoring queries: the tag-overlap scan is the query that once accounted for
  // 27% of all database time (see `buildTagOverlapScoresSql`), and it is not
  // worth another predicate. Both scorers cap at 30 URIs, so hydrating the whole
  // merged pool and taking the first `limit` survivors still fills the rail —
  // and the cards already carry both handles.
  // Every filter here can drop candidates, so they get the whole merged pool to
  // still fill `limit`.
  let uris = ranked.map((row) => row.uri);

  // The language filter cannot be applied after hydration the way the
  // web-bridge one is — an `ArticleCard` carries both handles but not `lang` —
  // so narrow the pool first. Both scorers cap at 30 URIs, so this is a
  // primary-key lookup over at most 60 rows, not a scan.
  // The spam and signed-out adult filters read tables the card doesn't carry
  // either.
  const poolWhere = and(
    notSpamDocumentSql(
      sql`${schema.documents.did}`,
      atUriAuthoritySql(sql`${schema.documents.publicationUri}`),
    ),
    documentInLanguagesWhere(schema, opts.languages),
    exclusion === "signed-out" ? notAdultArticleWhere(schema) : undefined,
  );
  const allowed = await db
    .select({ uri: schema.documents.uri })
    .from(schema.documents)
    .where(and(inArray(schema.documents.uri, uris), poolWhere));
  const keep = new Set(allowed.map((row) => row.uri));
  uris = uris.filter((uri) => keep.has(uri));
  // With no bridge to hide, the rest of the pool has nothing left to lose.
  if (!exclusion) uris = uris.slice(0, opts.limit);
  if (uris.length === 0) return [];

  const cards = await selectArticleCardsByUris(db, schema, uris);
  if (!exclusion) return cards;

  return cards
    .filter(
      (card) =>
        !isExcludedBridgeHandle(card.authorHandle, exclusion) &&
        !isExcludedBridgeHandle(card.publicationOwnerHandle, exclusion),
    )
    .slice(0, opts.limit);
}

export interface AuthorProfileStats {
  publicationCount: number;
  documentCount: number;
  subscriberCount: number;
  subscriptionCount: number;
  recommendationCount: number;
}

/** @deprecated Use {@link AuthorProfileStats}. */
export type AuthorPublicationStats = AuthorProfileStats;

/**
 * Publications carrying at least one document this DID has a byline on — their
 * own repo records *plus* ones crediting them via
 * `site.standard.document#contributor[]` in someone else's repo.
 *
 * Gathers publications *from the author's documents* (two index-driven branches
 * unioned) rather than the natural phrasing — "for each publication, does a
 * matching document exist". That correlated `exists` makes Postgres seq-scan
 * `publications` and probe `documents` once per row (~6.5k index searches,
 * ~1.3s); this shape is sub-millisecond. `union` (not `union all`) because a
 * document can both live in the author's repo and credit them as a contributor.
 */
function bylinePublicationUris(schema: Schema, did: string): SQL {
  const d = schema.documents;
  const dc = schema.documentContributors;
  return sql`(
    select ${d.publicationUri} from ${d}
     where ${d.did} = ${did}
       and ${d.publicationUri} is not null
       and ${d.deleted} = false
       and ${documentPublishedNotInFuture(d)}
    union
    select ${d.publicationUri} from ${d}
      join ${dc} on ${dc.documentUri} = ${d.uri} and ${dc.did} = ${did}
     where ${d.publicationUri} is not null
       and ${d.deleted} = false
       and ${documentPublishedNotInFuture(d)}
  )`;
}

/**
 * Publications this DID is *featured in* rather than owns: someone else's
 * publication carrying at least one published post they wrote or are credited
 * on. Correlates against the `publications` relation in the outer query.
 */
function featuredInPublication(schema: Schema, did: string): SQL {
  const p = schema.publications;
  return sql`(${p.did} <> ${did} and ${p.uri} in ${bylinePublicationUris(schema, did)})`;
}

/**
 * Aggregate stats for an author profile header: publications plus
 * `site.standard.graph.subscription` / `recommend` activity.
 *
 * `publicationCount` and `documentCount` gate tab visibility and render as tab
 * badges, so both count exactly what their tab lists: publications the author
 * owns *or* is featured in, and documents they have a byline on (their own
 * repo plus contributor credits elsewhere). `subscriberCount` stays owned-only
 * — it measures the author's own reach.
 */
export async function authorProfileStats(
  db: Db,
  schema: Schema,
  did: string,
): Promise<AuthorProfileStats> {
  const p = schema.publications;
  const st = schema.publicationStats;
  const sub = schema.subscriptions;
  const rec = schema.recommends;
  const d = schema.documents;
  const dc = schema.documentContributors;

  const [pubRow, featuredPubRow, subRow, recRow, ownDocRow, creditDocRow] =
    await Promise.all([
      db
        .select({
          publicationCount: sql<number>`count(*)::int`.mapWith(Number),
          subscriberCount:
            sql<number>`coalesce(sum(${st.subscriberCount}), 0)::int`.mapWith(
              Number,
            ),
        })
        .from(p)
        .leftJoin(st, eq(st.publicationUri, p.uri))
        .where(
          and(
            eq(p.did, did),
            eq(p.deleted, false),
            sql`${p.url} not ilike ${EXCLUDED_PUBLICATION_URL_PATTERN}`,
          ),
        ),
      // Publications owned by someone else that carry this author's writing.
      // Unlike owned pubs, opted-out ones never count — the tab hides them.
      db
        .select({ count: sql<number>`count(*)::int`.mapWith(Number) })
        .from(p)
        .where(
          and(
            eq(p.deleted, false),
            eq(p.showInDiscover, true),
            sql`${p.url} not ilike ${EXCLUDED_PUBLICATION_URL_PATTERN}`,
            featuredInPublication(schema, did),
          ),
        ),
      db
        .select({
          count:
            sql<number>`count(distinct ${sub.publicationUri})::int`.mapWith(
              Number,
            ),
        })
        .from(sub)
        .where(and(eq(sub.subscriberDid, did), eq(sub.deleted, false))),
      db
        .select({
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(rec)
        .where(and(eq(rec.recommenderDid, did), eq(rec.deleted, false))),
      // Every document this author has a byline on, wherever it lives: their own
      // publications, someone else's, or "loose" (an `https://` `site` with no
      // matching publication row). Same two disjoint index-driven branches as
      // `authorDocuments`, so the counts simply add — see the note there for why
      // this isn't one `or`.
      db
        .select({ count: sql<number>`count(*)::int`.mapWith(Number) })
        .from(d)
        .where(
          and(
            eq(d.did, did),
            eq(d.deleted, false),
            documentPublishedNotInFuture(d),
          ),
        ),
      db
        .select({ count: sql<number>`count(*)::int`.mapWith(Number) })
        .from(dc)
        .innerJoin(d, eq(d.uri, dc.documentUri))
        .where(
          and(
            eq(dc.did, did),
            ne(d.did, did),
            eq(d.deleted, false),
            documentPublishedNotInFuture(d),
          ),
        ),
    ]);

  return {
    publicationCount:
      (pubRow[0]?.publicationCount ?? 0) + (featuredPubRow[0]?.count ?? 0),
    documentCount: (ownDocRow[0]?.count ?? 0) + (creditDocRow[0]?.count ?? 0),
    subscriberCount: pubRow[0]?.subscriberCount ?? 0,
    subscriptionCount: subRow[0]?.count ?? 0,
    recommendationCount: recRow[0]?.count ?? 0,
  };
}

/** @deprecated Use {@link authorProfileStats}. */
export const authorPublicationStats = authorProfileStats;

/** Hydrate publication cards for `uris`, preserving order (no discover filter). */
async function orderedPublicationCardsForUris(
  db: Db,
  schema: Schema,
  uris: Array<string>,
): Promise<Array<PublicationCard>> {
  if (uris.length === 0) {
    return [];
  }

  const p = schema.publications;
  const st = schema.publicationStats;
  const pr = schema.profiles;
  const rows = await db
    .select(publicationCardColumns(schema))
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(
      and(
        inArray(p.uri, uris),
        eq(p.deleted, false),
        sql`${p.url} not ilike ${EXCLUDED_PUBLICATION_URL_PATTERN}`,
      ),
    );

  const byUri = new Map(rows.map((row) => [row.uri, toPublicationCard(row)]));
  return uris
    .map((uri) => byUri.get(uri))
    .filter((pub): pub is PublicationCard => pub != null);
}

export interface AuthorActivityPage<T> {
  items: Array<T>;
  total: number;
}

export interface AuthorSubscriptionsQueryResult {
  items: Array<PublicationCard>;
  total: number;
  /**
   * Number of subscription rows consumed by this page (before hydration
   * drops any publication that's deleted/excluded) — use this, not
   * `items.length`, to decide whether another page exists. A publication
   * dropped during hydration would otherwise make `items.length < limit`
   * mid-list and prematurely look like the end of the list.
   */
  fetchedCount: number;
}

/**
 * Publications this DID subscribes to (`site.standard.graph.subscription`),
 * newest subscription first.
 */
export async function authorSubscriptions(
  db: Db,
  schema: Schema,
  opts: { did: string; limit: number; offset?: number },
): Promise<AuthorSubscriptionsQueryResult> {
  const sub = schema.subscriptions;
  const where = and(eq(sub.subscriberDid, opts.did), eq(sub.deleted, false));

  const [countRow, uriRows] = await Promise.all([
    db
      .select({
        count: sql<number>`count(distinct ${sub.publicationUri})::int`.mapWith(
          Number,
        ),
      })
      .from(sub)
      .where(where),
    db
      .select({
        publicationUri: sub.publicationUri,
      })
      .from(sub)
      .where(where)
      .groupBy(sub.publicationUri)
      .orderBy(desc(sql`max(${sub.createdAt})`), asc(sub.publicationUri))
      .limit(opts.limit)
      .offset(opts.offset ?? 0),
  ]);

  const uris = uriRows.map((row) => row.publicationUri);
  const items = await orderedPublicationCardsForUris(db, schema, uris);

  return {
    items,
    total: countRow[0]?.count ?? 0,
    fetchedCount: uris.length,
  };
}

export interface AuthorReader {
  did: string;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

/**
 * Distinct readers subscribed to any of this DID's publications
 * (`site.standard.graph.subscription`), most recently subscribed first.
 */
export async function authorReaders(
  db: Db,
  schema: Schema,
  opts: { did: string; limit: number; offset?: number },
): Promise<AuthorActivityPage<AuthorReader>> {
  const p = schema.publications;
  const sub = schema.subscriptions;
  const pr = schema.profiles;

  const pubRows = await db
    .select({ uri: p.uri })
    .from(p)
    .where(and(eq(p.did, opts.did), eq(p.deleted, false)));
  const pubUris = pubRows.map((row) => row.uri);

  if (pubUris.length === 0) {
    return { items: [], total: 0 };
  }

  const where = and(
    inArray(sub.publicationUri, pubUris),
    eq(sub.deleted, false),
  );

  const [countRow, didRows] = await Promise.all([
    db
      .select({
        count: sql<number>`count(distinct ${sub.subscriberDid})::int`.mapWith(
          Number,
        ),
      })
      .from(sub)
      .where(where),
    db
      .select({ subscriberDid: sub.subscriberDid })
      .from(sub)
      .where(where)
      .groupBy(sub.subscriberDid)
      .orderBy(desc(sql`max(${sub.createdAt})`), asc(sub.subscriberDid))
      .limit(opts.limit)
      .offset(opts.offset ?? 0),
  ]);

  const dids = didRows.map((row) => row.subscriberDid);
  if (dids.length === 0) {
    return { items: [], total: countRow[0]?.count ?? 0 };
  }

  const profileRows = await db
    .select({
      did: pr.did,
      handle: pr.handle,
      displayName: pr.displayName,
      avatarUrl: pr.avatarUrl,
    })
    .from(pr)
    .where(inArray(pr.did, dids));
  const byDid = new Map(profileRows.map((row) => [row.did, row]));

  const items = dids.map(
    (did): AuthorReader =>
      byDid.get(did) ?? {
        did,
        handle: null,
        displayName: null,
        avatarUrl: null,
      },
  );

  return { items, total: countRow[0]?.count ?? 0 };
}

/**
 * Distinct readers subscribed to a single publication
 * (`site.standard.graph.subscription`), most recently subscribed first. The
 * publication-scoped counterpart of {@link authorReaders}; rides
 * `subscriptions_publication_idx`.
 */
export async function publicationSubscribers(
  db: Db,
  schema: Schema,
  opts: { publicationUri: string; limit: number; offset?: number },
): Promise<AuthorActivityPage<ProfileSummary>> {
  const sub = schema.subscriptions;
  const pr = schema.profiles;

  const where = and(
    eq(sub.publicationUri, opts.publicationUri),
    eq(sub.deleted, false),
  );

  const [countRow, didRows] = await Promise.all([
    db
      .select({
        count: sql<number>`count(distinct ${sub.subscriberDid})::int`.mapWith(
          Number,
        ),
      })
      .from(sub)
      .where(where),
    db
      .select({ subscriberDid: sub.subscriberDid })
      .from(sub)
      .where(where)
      .groupBy(sub.subscriberDid)
      .orderBy(desc(sql`max(${sub.createdAt})`), asc(sub.subscriberDid))
      .limit(opts.limit)
      .offset(opts.offset ?? 0),
  ]);

  const dids = didRows.map((row) => row.subscriberDid);
  if (dids.length === 0) {
    return { items: [], total: countRow[0]?.count ?? 0 };
  }

  const profileRows = await db
    .select({
      did: pr.did,
      handle: pr.handle,
      displayName: pr.displayName,
      description: pr.description,
      avatarUrl: pr.avatarUrl,
      bannerUrl: pr.bannerUrl,
      isBot: pr.isBot,
    })
    .from(pr)
    .where(inArray(pr.did, dids));
  const byDid = new Map(profileRows.map((row) => [row.did, row]));

  // Preserve the recency order from the subscription query; fill unindexed
  // subscribers (no profile row yet) with a DID-only summary.
  const items = dids.map(
    (did): ProfileSummary =>
      byDid.get(did) ?? {
        did,
        handle: null,
        displayName: null,
        description: null,
        avatarUrl: null,
        bannerUrl: null,
        isBot: false,
      },
  );

  return { items, total: countRow[0]?.count ?? 0 };
}

/**
 * Articles this DID has liked (`site.standard.graph.recommend`), newest first.
 */
export async function authorRecommendations(
  db: Db,
  schema: Schema,
  opts: { did: string; limit: number; offset?: number },
): Promise<AuthorActivityPage<ArticleCard>> {
  const rec = schema.recommends;
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");
  const where = and(eq(rec.recommenderDid, opts.did), eq(rec.deleted, false));

  const [countRow, rows] = await Promise.all([
    db
      .select({
        count: sql<number>`count(*)::int`.mapWith(Number),
      })
      .from(rec)
      .where(where),
    db
      .select(articleCardColumns(schema))
      .from(rec)
      .leftJoin(d, eq(d.uri, rec.documentUri))
      .leftJoin(p, eq(p.uri, d.publicationUri))
      .leftJoin(pr, eq(pr.did, p.did))
      .leftJoin(pa, eq(pa.did, d.did))
      .where(and(where, eq(d.deleted, false)))
      .orderBy(desc(rec.createdAt), desc(rec.uri))
      .limit(opts.limit)
      .offset(opts.offset ?? 0),
  ]);

  const items = rows
    .filter(
      (
        row,
      ): row is typeof row & {
        uri: string;
        did: string;
        title: string;
        publishedAt: Date;
      } =>
        row.uri != null &&
        row.did != null &&
        row.title != null &&
        row.publishedAt != null,
    )
    .map((row) =>
      toArticleCard({
        ...row,
        featured: row.featured ?? false,
      }),
    );

  return {
    items,
    total: countRow[0]?.count ?? 0,
  };
}

/**
 * Publications one DID owns *or is featured in* — someone else's publication
 * that carries a post they wrote or are credited on as a contributor. Owned
 * ones sort first, then each group by most recent activity, then name. Callers
 * tell the two apart by comparing `card.did` to the profile DID, and label the
 * borrowed ones "Featured in". Excludes blento.app platform profiles.
 *
 * Publications that opted out of discovery (`showInDiscover = false`) are hidden
 * from everyone except the owner viewing their own profile: pass
 * `includeHidden: true` (only when the viewer *is* the owner) to keep them in the
 * result so the UI can render them dimmed with an explanatory label. The
 * `hiddenFromDiscover` flag on each returned card marks which ones. That escape
 * hatch is owner-only by construction, so it never unhides a *featured* pub —
 * those belong to someone else.
 */
export async function authorPublications(
  db: Db,
  schema: Schema,
  opts: {
    did: string;
    limit: number;
    offset?: number;
    includeHidden?: boolean;
  },
): Promise<Array<PublicationCard>> {
  const p = schema.publications;
  const st = schema.publicationStats;
  const pr = schema.profiles;
  const sortName = publicationSortNameSql(p.name, p.url);

  const rows = await db
    .select(publicationCardColumns(schema))
    .from(p)
    .leftJoin(st, eq(st.publicationUri, p.uri))
    .leftJoin(pr, eq(pr.did, p.did))
    .where(
      and(
        eq(p.deleted, false),
        sql`${p.url} not ilike ${EXCLUDED_PUBLICATION_URL_PATTERN}`,
        or(
          and(
            eq(p.did, opts.did),
            opts.includeHidden ? undefined : eq(p.showInDiscover, true),
          ),
          and(
            featuredInPublication(schema, opts.did),
            eq(p.showInDiscover, true),
          ),
        ),
      ),
    )
    .orderBy(
      // Owned publications lead; `true` sorts before `false` under DESC.
      sql`(${p.did} = ${opts.did}) desc`,
      sql`${st.lastDocumentAt} desc nulls last`,
      asc(sortName),
      asc(p.uri),
    )
    .limit(opts.limit)
    .offset(opts.offset ?? 0);

  return rows.map((row) => toPublicationCard(row));
}

/**
 * Every document this DID has a byline on — `site.standard.document` records
 * in their own repo, whether attached to one of their own publications, to
 * someone else's, or "loose" (an `https://` `site` with no matching publication
 * row), *plus* records in another repo that credit them as a contributor.
 * Newest first. Backs the "Posts" tab of the author profile, so authors who
 * publish off-platform (e.g. Leaflet-hosted) or guest-write for other
 * publications have all of their writing listed in one place.
 */
export async function authorDocuments(
  db: Db,
  schema: Schema,
  opts: { did: string; limit: number; offset?: number },
): Promise<AuthorActivityPage<ArticleCard>> {
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;
  const pa = alias(schema.profiles, "pa");
  const dc = schema.documentContributors;
  const offset = opts.offset ?? 0;
  const published = and(
    eq(d.deleted, false),
    documentPublishedNotInFuture(d),
  ) as SQL;

  // Two *disjoint* branches, each on its own index, merged here rather than in
  // SQL. A single `d.did = $did or exists (contributor row)` is unindexable:
  // Postgres seq-scans all ~380k documents, and for the largest repo (~272k
  // docs) that is several seconds. Branch A rides
  // `documents_did_published_idx` exactly as it did before contributors were
  // included; branch B rides `document_contributors_did_idx` and is empty for
  // the overwhelming majority of authors. `ne(d.did, ...)` in branch B makes
  // the two sets disjoint, so totals add and the merge needs no dedupe.
  const rowColumns = {
    ...articleCardColumns(schema),
    isRead: documentReadExistsColumn(schema, opts.did),
  };
  // Each branch must yield the whole head of the merged list, since either one
  // could supply every row up to `offset + limit`.
  const head = offset + opts.limit;
  const ownWhere = and(eq(d.did, opts.did), published) as SQL;
  const creditWhere = and(
    eq(dc.did, opts.did),
    ne(d.did, opts.did),
    published,
  ) as SQL;

  const [ownCount, creditCount, ownRows, creditRows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int`.mapWith(Number) })
      .from(d)
      .where(ownWhere),
    db
      .select({ count: sql<number>`count(*)::int`.mapWith(Number) })
      .from(dc)
      .innerJoin(d, eq(d.uri, dc.documentUri))
      .where(creditWhere),
    // `pr` (publication owner profile) is null for loose documents
    // (publication_uri IS NULL → no `p` row → no `pr` match), but
    // `articleCardColumns` references `pr.avatarUrl`/`pr.handle`/`pr.bannerUrl`,
    // so the table must be present in the query or Drizzle throws.
    db
      .select(rowColumns)
      .from(d)
      .leftJoin(p, eq(p.uri, d.publicationUri))
      .leftJoin(pr, eq(pr.did, p.did))
      .leftJoin(pa, eq(pa.did, d.did))
      .where(ownWhere)
      .orderBy(...documentsNewestFirst(d))
      .limit(head),
    db
      .select(rowColumns)
      .from(dc)
      .innerJoin(d, eq(d.uri, dc.documentUri))
      .leftJoin(p, eq(p.uri, d.publicationUri))
      .leftJoin(pr, eq(pr.did, p.did))
      .leftJoin(pa, eq(pa.did, d.did))
      .where(creditWhere)
      .orderBy(...documentsNewestFirst(d))
      .limit(head),
  ]);

  const merged =
    creditRows.length === 0
      ? ownRows
      : [...ownRows, ...creditRows].toSorted(
          (a, b) =>
            b.publishedAt.getTime() - a.publishedAt.getTime() ||
            b.uri.localeCompare(a.uri),
        );

  return {
    items: merged
      .slice(offset, offset + opts.limit)
      .map((row) => toArticleCard(row)),
    total: (ownCount[0]?.count ?? 0) + (creditCount[0]?.count ?? 0),
  };
}

// ── Saved-page facets ───────────────────────────────────────────────────────

/** One selectable value in a `/saved` filter facet, and how many of the
 * reader's saved articles carry it. */
export interface SavedFacetOption {
  /** What the URL carries back: a publication AT-URI, an author DID, or a
   * normalized tag. */
  id: string;
  label: string;
  /** Second line under the label — an author's handle. Null where the label is
   * already the whole identity (publications, tags). */
  detail: string | null;
  count: number;
}

export interface SavedFacets {
  publications: Array<SavedFacetOption>;
  authors: Array<SavedFacetOption>;
  tags: Array<SavedFacetOption>;
  /** A facet hit {@link SAVED_FACET_LIMIT} and was cut. The popover says so
   * rather than presenting a partial list as the whole set. */
  truncated: boolean;
}

/**
 * Payload guard, not a design decision: the popover is type-ahead filtered and
 * scrolls, so it can hold every publication, author, and tag a reader has saved
 * — and cutting the list would quietly hide the rare value a reader is most
 * likely to be searching for. This only stops a pathological repo from shipping
 * tens of thousands of rows to the client. `truncated` says when it bit.
 */
const SAVED_FACET_LIMIT = 500;

/**
 * Every publication, author, and tag present in one reader's saved articles,
 * with counts — the option list behind `/saved`'s filter popover.
 *
 * One round trip for all three facets (a `UNION ALL` over a shared CTE) rather
 * than three queries: the Railway↔Neon hop dominates this page's latency, so
 * what costs is the number of statements, not the size of the SQL.
 *
 * Tags group by their normalized form (`lower(btrim(...))`, matching
 * `immutable_normalized_tags`) so "AT Proto" and "atproto" are one option, and
 * the id sent back through the URL is that same normalized value.
 */
export async function selectSavedFacets(
  db: Db,
  schema: Schema,
  did: string,
): Promise<SavedFacets> {
  const b = schema.bookmarks;
  const d = schema.documents;
  const p = schema.publications;
  const pr = schema.profiles;

  // `rank` is applied per facet (`partition by kind`) and one row past the cap
  // is kept, so the caller can tell "exactly at the cap" from "cut" without a
  // second count.
  const result = await db.execute(sql`
    with saved as (
      select ${d.did} as author_did,
             ${d.publicationUri} as publication_uri,
             ${d.tags} as tags
      from ${b}
      join ${d} on ${d.uri} = ${b.documentUri}
      where ${b.ownerDid} = ${did}
        and ${b.deleted} = false
        and ${d.deleted} = false
    ),
    facets as (
      select 'publication' as kind,
             s.publication_uri as id,
             coalesce(${p.name}, s.publication_uri) as label,
             null::text as detail,
             count(*)::int as hits
      from saved s
      join ${p} on ${p.uri} = s.publication_uri
      group by s.publication_uri, ${p.name}
      union all
      select 'author' as kind,
             s.author_did as id,
             coalesce(nullif(btrim(${pr.displayName}), ''), ${pr.handle}, s.author_did) as label,
             ${pr.handle} as detail,
             count(*)::int as hits
      from saved s
      left join ${pr} on ${pr.did} = s.author_did
      group by s.author_did, ${pr.displayName}, ${pr.handle}
      union all
      select 'tag' as kind,
             lower(btrim(t.tag)) as id,
             lower(btrim(t.tag)) as label,
             null::text as detail,
             count(*)::int as hits
      from saved s
      cross join lateral unnest(s.tags) as t(tag)
      where btrim(t.tag) <> ''
      group by lower(btrim(t.tag))
    )
    select kind, id, label, detail, hits
    from (
      select f.*,
             row_number() over (
               partition by f.kind order by f.hits desc, f.label asc
             ) as rank
      from facets f
    ) ranked
    where rank <= ${SAVED_FACET_LIMIT + 1}
    order by kind asc, hits desc, label asc
  `);

  const facets: SavedFacets = {
    authors: [],
    publications: [],
    tags: [],
    truncated: false,
  };
  const buckets: Record<string, Array<SavedFacetOption>> = {
    author: facets.authors,
    publication: facets.publications,
    tag: facets.tags,
  };

  for (const row of executeRows<{
    kind: string;
    id: string | null;
    label: string | null;
    detail: string | null;
    hits: number | string;
  }>(result)) {
    const bucket = buckets[row.kind];
    if (!bucket || row.id == null) continue;
    if (bucket.length >= SAVED_FACET_LIMIT) {
      facets.truncated = true;
      continue;
    }
    bucket.push({
      count: Number(row.hits) || 0,
      detail: row.detail,
      id: row.id,
      label: row.label ?? row.id,
    });
  }

  return facets;
}
