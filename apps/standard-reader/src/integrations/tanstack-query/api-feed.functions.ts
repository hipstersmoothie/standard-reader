import { queryOptions } from "@tanstack/react-query";
import { createServerFn } from "@tanstack/react-start";
import { getCookie, getRequest } from "@tanstack/react-start/server";
import { z } from "zod";

import type { BridgeExclusion } from "#/lib/atproto/bridged-repo";
import {
  DEFAULT_GUEST_HOME_SCOPE,
  HOME_SCOPE_COOKIE,
  dbValueToHomeScope,
  parseHomeScope,
} from "#/lib/home-scope";
import {
  articleCardsAsAllRead,
  dbValueToTrackReadingHistory,
} from "#/lib/track-reading-history";
import { getReaderContextForRequest } from "#/middleware/auth-session.server";
import { blockFilterDid, filterBlockedCards } from "#/server/blocks/blocks";
import {
  attachLabelsFromMap,
  attachSubscribedLabels,
  filterHiddenDocuments,
  hiddenUrisFromLabels,
  isCardHidden,
  labelSubjects,
  readLabelsForSubjects,
} from "#/server/labeler/labels.server";
import {
  filterMutedCards,
  muteFilterDid,
  mutedSubjectsAmong,
} from "#/server/mutes/mutes";
import type { Span } from "#/server/observability/log";
import { observe } from "#/server/observability/log";
import { attachReaderSpanContext } from "#/server/observability/span-context.ts";
import { attachCommentCountsToArticles } from "#/server/reader/document-comments";
import {
  countFollowedDocuments,
  countNetworkDocuments,
  countTrendingPageArticles,
  popularPublications,
  readerHasAnyFollows,
  recommendedPublications,
  selectArticleCards,
  trendingArticles,
  trendingPublicationUris,
  trendingPublications,
} from "#/server/reader/queries";
import { rotationSeed } from "#/server/reader/rail-rotation";
import {
  attachRecommendedByToArticles,
  attachViewerRecommendedToArticles,
} from "#/server/reader/recommended-by";
import {
  effectiveFollowSets,
  effectiveFollowUris,
} from "#/server/reader/saved-lists";
import { loadSidebarData } from "#/server/reader/shell-snapshot.server";

import type {
  ArticleCard,
  ArticleCardLabel,
  Db,
  PublicationCard,
  Schema,
} from "./api-shapes";
import { dbMiddleware } from "./db-middleware";

/**
 * Feed queries (`APP_VISION.md` §5): the signed-in reader's Home (featured lead
 * + latest unread + Trending/You-might-follow rails) and Latest (chronological
 * Unread/Subscriptions/All-network with counts). Reads come from the Neon read-model; personal
 * unread-state is joined from the reader's own `reads`. Signed-out / cold-start
 * readers fall back to discover-eligible network content + popularity.
 */

const HOME_ROW_LIMIT = 8;
const HOME_RAIL_LIMIT = 6;
/** Trending articles shown as the main column on the Trending tab. */
const HOME_TRENDING_ROW_LIMIT = 10;
/** Full trending tab on Latest — home rail stays at {@link HOME_RAIL_LIMIT}. */
export const TRENDING_PAGE_LIMIT = 100;
const LATEST_PAGE_SIZE = 20;

const homeInput = z.object({
  /** `follows` — subscriptions (default); `trending` — network-wide trending articles. */
  scope: z.enum(["follows", "trending"]).default("follows"),
});

export type HomeScope = z.infer<typeof homeInput>["scope"];

const latestInput = z.object({
  /**
   * - `unread` — unread documents from the reader's subscriptions
   * - `subscriptions` — all documents from the reader's subscriptions
   * - `all` — the whole network (discover-eligible publications)
   * - `trending` — network-wide articles ranked by trending score
   */
  filter: z
    .enum(["unread", "subscriptions", "all", "trending"])
    .default("subscriptions"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(TRENDING_PAGE_LIMIT)
    .default(LATEST_PAGE_SIZE),
  offset: z.number().int().min(0).default(0),
});

export type LatestFilter = z.infer<typeof latestInput>["filter"];

export interface HomeFeed {
  /** Full-width featured lead (newest featured unread, else newest unread). */
  featured: ArticleCard | null;
  /** Latest unread rows from follows (excludes the featured lead). */
  latestUnread: Array<ArticleCard>;
  /**
   * Network-wide trending articles. Populated only on the Trending tab, where
   * they render as the main column; empty on the follows tab.
   */
  trending: Array<ArticleCard>;
  /** Trending publications rail (sidebar, shown on every tab). */
  trendingPublications: Array<PublicationCard>;
  /** Recommended publications rail ("You might follow"). */
  youMightFollow: Array<PublicationCard>;
  /** True when tailored to the reader's follows (vs cold-start/signed-out). */
  personalized: boolean;
  /** True when the signed-in reader has at least one follow. */
  hasFollows: boolean;
  /**
   * Unread count across follows. `null` on the critical path — loaded lazily via
   * {@link getHomeExtras} so the first paint is not blocked on a count scan.
   */
  unreadCount: number | null;
}

/**
 * The deferred "You might follow" rail. Trending ships in the critical
 * {@link HomeFeed} payload (cheap, above the fold), so it's not here. Unread
 * masthead counts come from the sidebar snapshot (`getShellBootstrap` /
 * `getSidebar`), not this payload.
 */
export interface HomeFeedExtras {
  unreadCount: number | null;
  youMightFollow: Array<PublicationCard>;
}

export interface HomePageData {
  scope: HomeScope;
  /** Cache scope for personalized feed queries (`did` or `"guest"`). */
  readerScope: string;
  /**
   * Critical, above-the-fold payload: lead + latest rows + the Trending rail.
   * Only the below-the-fold "You might follow" rail is deferred (loaded via
   * {@link getHomeExtras} after first paint), so SSR never blocks on the
   * recommendation scans.
   */
  feed: HomeFeed;
}

const homePageInput = z.object({
  scope: z.enum(["follows", "trending"]).optional(),
});

const homeExtrasInput = homeInput;

export interface LatestFeedCounts {
  /** Unread documents across the reader's subscriptions. */
  unread: number;
  /** All documents across the reader's subscriptions. */
  subscriptions: number;
  /** All discover-eligible documents across the network. */
  all: number;
  /** Articles in the trending candidate set. */
  trending: number;
}

export interface LatestFeed {
  items: Array<ArticleCard>;
  /**
   * Tab badges + masthead totals. `null` on the critical path — loaded lazily via
   * {@link getLatestFeedCounts} so the first paint is not blocked on count scans.
   */
  counts: LatestFeedCounts | null;
  /** Offset for the next page, or null when the last page was reached. */
  nextOffset: number | null;
}

export type FollowingPublication = PublicationCard & { unreadCount: number };

export interface FollowingUser {
  did: string;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  /** Unread documents this user contributes (authored or recommended). 0 when
   * read-tracking is off or the reader has read everything. */
  unreadCount?: number;
  /** When the reader followed this person (ISO string), the only recency
   * signal the sidebar has for people — used by the "Recent activity" sort
   * to interleave people alongside publications' own `lastDocumentAt`. */
  followedAt: string | null;
}

export interface SidebarData {
  /** Whether the reader is signed in (drives empty-state copy + auth chrome). */
  signedIn: boolean;
  /** Subscriptions or saved-list follows — mirrors home feed `personalized`. */
  hasFollows: boolean;
  /** Followed publications (most recent activity first) for the sidebar list. */
  following: Array<FollowingPublication>;
  /** Followed users (most recently followed first) — the "People" section. */
  followingUsers: Array<FollowingUser>;
  /** Unread count across follows (null when signed out / no follows). */
  unreadCount: number | null;
  /** Saved-for-later count (null when signed out). */
  savedCount: number | null;
}

const getSidebar = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .handler(
    observe("feed.getSidebar", async ({ context }, span) => {
      const { db, schema, trackReadingEnabled, countOldPostsAsUnreadEnabled } =
        context;
      const did = await attachReaderSpanContext(span, getRequest());

      const trackReading = did ? trackReadingEnabled : false;
      if (did) {
        span.set("did", did);
        const followUris = await effectiveFollowUris(db, schema, did);
        span.set("follows", followUris.length);
      }

      return loadSidebarData(
        db,
        schema,
        did,
        trackReading,
        countOldPostsAsUnreadEnabled,
      );
    }),
  );

/** Cheap "does the reader follow anything" check — for the welcome-redirect
 * gate, which only needs the boolean, not the full (expensive) sidebar. */
const getHasFollows = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .handler(
    observe("feed.getHasFollows", async ({ context }, span) => {
      const { db, schema } = context;
      const did = await attachReaderSpanContext(span, getRequest());
      if (!did) {
        return { hasFollows: false };
      }
      span.set("did", did);
      const hasFollows = await readerHasAnyFollows(db, schema, did);
      span.set("hasFollows", hasFollows);
      return { hasFollows };
    }),
  );

async function resolveHomeFeedContext(
  db: Db,
  schema: Schema,
  did: string | null | undefined,
  scope: HomeScope,
  span: Span,
  {
    trackReading: trackReadingOverride,
    trackReadingEnabled,
    countOldPostsAsUnreadEnabled,
    excludeBridged = false,
    feedLanguages,
    trendingLanguages,
  }: {
    trackReading?: boolean;
    trackReadingEnabled?: boolean;
    countOldPostsAsUnreadEnabled?: boolean;
    excludeBridged?: BridgeExclusion;
    feedLanguages?: ReadonlyArray<string>;
    /** See `ReaderSessionPreferences.trendingLanguages`. */
    trendingLanguages?: ReadonlyArray<string>;
  } = {},
) {
  const trackReading =
    trackReadingOverride ?? (did ? (trackReadingEnabled ?? false) : false);
  const countOldPostsAsUnread = did
    ? (countOldPostsAsUnreadEnabled ?? true)
    : true;
  // Same rule as the web-bridge preference: account-level, so a guest never
  // carries one, and applied only on the network branch below — the follow feed
  // is entirely sources this reader picked.
  const languages = did ? (feedLanguages ?? []) : [];

  const [
    { publicationUris: rawFollowUris, userDids: rawFollowedUserDids },
    blockDid,
    muteDid,
  ] = await Promise.all([
    did
      ? effectiveFollowSets(db, schema, did)
      : Promise.resolve({ publicationUris: [], userDids: [] }),
    blockFilterDid(db, schema, did),
    muteFilterDid(db, schema, did),
  ]);
  // Pre-filter the follow sets rather than relying on the SQL predicate alone:
  // removing a muted user here is what removes their *recommend*-sourced
  // entries (the recommend union branch keys off `followedUserDids`), and
  // removing a muted publication keeps its whole branch out of the union. The
  // `muterDid` predicate below still catches what pre-filtering can't see —
  // e.g. a guest post by a muted author inside a followed publication.
  const muted =
    muteDid && (rawFollowedUserDids.length > 0 || rawFollowUris.length > 0)
      ? await mutedSubjectsAmong(db, schema, muteDid, {
          dids: rawFollowedUserDids,
          uris: rawFollowUris,
        })
      : null;
  const followUris = muted
    ? rawFollowUris.filter((uri) => !muted.uris.has(uri))
    : rawFollowUris;
  const followedUserDids = muted
    ? rawFollowedUserDids.filter((mutedDid) => !muted.dids.has(mutedDid))
    : rawFollowedUserDids;
  const hasFollows = followUris.length > 0 || followedUserDids.length > 0;
  const isTrending = scope === "trending";
  const personalized = hasFollows && scope === "follows";
  span.set("follows", followUris.length);
  span.set("followedUsers", followedUserDids.length);
  span.set("scope", scope);
  span.set("personalized", personalized);

  const rowQuery = personalized
    ? {
        publicationUris: followUris,
        followedUserDids,
        countOldPostsAsUnread,
        ...(blockDid ? { viewerDid: blockDid } : {}),
        ...(muteDid ? { muterDid: muteDid } : {}),
        ...(trackReading && did ? { readForDid: did, unreadForDid: did } : {}),
      }
    : {
        discoverOnly: true,
        excludeAdult: true,
        excludeBridged,
        limitAuthorBursts: !did,
        languages,
        ...(blockDid ? { viewerDid: blockDid } : {}),
        ...(muteDid ? { muterDid: muteDid } : {}),
      };

  return {
    did,
    blockDid,
    muteDid,
    followUris,
    followedUserDids,
    trackReading,
    hasFollows,
    isTrending,
    personalized,
    excludeBridged,
    languages,
    // Guests included: Trending's English default is not account-level.
    trendingLanguages: trendingLanguages ?? languages,
    rowQuery,
  };
}

type HomeFeedContext = Awaited<ReturnType<typeof resolveHomeFeedContext>>;

async function buildHomeFeedCritical(
  db: Db,
  schema: Schema,
  ctx: HomeFeedContext,
  span: Span,
): Promise<HomeFeed> {
  const { trackReading, hasFollows, isTrending, personalized, rowQuery } = ctx;

  // Trending tab: the main column is network-wide trending articles, with the
  // top article promoted to the featured lead (like the subscriptions view).
  // The publications rail (sidebar) is fetched alongside so both ship in the
  // critical payload.
  if (isTrending) {
    const [trendingPubsRaw, trendingRaw] = await Promise.all([
      trendingPublications(db, schema, HOME_RAIL_LIMIT, {
        excludeBridged: ctx.excludeBridged,
      }),
      trendingArticles(db, schema, HOME_TRENDING_ROW_LIMIT + 1, {
        readForDid: trackReading && ctx.did ? ctx.did : undefined,
        excludeBridged: ctx.excludeBridged,
        languages: ctx.trendingLanguages,
        viewerDid: ctx.blockDid,
        muterDid: ctx.muteDid,
      }),
    ]);
    // Publication rails aren't paginated, so blocked/muted owners are dropped
    // from the page rather than excluded in SQL — a shorter rail is fine where
    // a shorter *feed* page would strand results behind the offset.
    const trendingPubs = await filterMutedCards(
      db,
      schema,
      ctx.did,
      await filterBlockedCards(db, schema, ctx.did, trendingPubsRaw),
    );
    span.set("trendingPublications", trendingPubs.length);

    const trendingFiltered = await filterHiddenDocuments(
      db,
      schema,
      ctx.did,
      trendingRaw,
    );
    const trendingVisible = trendingFiltered.slice(
      0,
      HOME_TRENDING_ROW_LIMIT + 1,
    );
    const trendingLabeled = await attachSubscribedLabels(
      db,
      schema,
      ctx.did,
      await attachCommentCountsToArticles(
        db,
        schema,
        trackReading ? trendingVisible : articleCardsAsAllRead(trendingVisible),
      ),
    );
    const trendingCards = await attachViewerRecommendedToArticles(
      db,
      schema,
      ctx.did,
      trendingLabeled,
    );
    span.set("trending", trendingCards.length);

    return {
      featured: trendingCards[0] ?? null,
      latestUnread: [],
      trending: trendingCards.slice(1),
      trendingPublications: trendingPubs,
      youMightFollow: [],
      personalized,
      hasFollows,
      unreadCount: null,
    } satisfies HomeFeed;
  }

  // Trending publications rail (sidebar). Cheap indexed top-N, fetched
  // alongside the main rows so it's part of the critical payload.
  const [trendingPubsRaw, featuredLead, rows] = await Promise.all([
    trendingPublications(db, schema, HOME_RAIL_LIMIT, {
      excludeBridged: ctx.excludeBridged,
    }),
    selectArticleCards(db, schema, {
      ...rowQuery,
      featuredOnly: true,
      limit: 1,
    }),
    selectArticleCards(db, schema, {
      ...rowQuery,
      limit: HOME_ROW_LIMIT + 1,
    }),
  ]);
  const trendingPubs = await filterMutedCards(
    db,
    schema,
    ctx.did,
    await filterBlockedCards(db, schema, ctx.did, trendingPubsRaw),
  );
  span.set("trendingPublications", trendingPubs.length);

  let featured: ArticleCard | null = featuredLead[0] ?? rows[0] ?? null;
  let latestUnread = rows
    .filter((row) => row.uri !== featured?.uri)
    .slice(0, HOME_ROW_LIMIT);

  if (!trackReading || !personalized) {
    featured = featured ? { ...featured, isRead: true } : null;
    latestUnread = articleCardsAsAllRead(latestUnread);
  }

  // Labels and recommend attribution are independent reads over the same cards,
  // so fetch them concurrently rather than chaining. Both are computed over the
  // pre-hide-filter set and the hidden rows are dropped afterwards — filtering
  // only ever removes cards, so the result is identical to filtering first.
  //
  // This replaced three serial round trips (hidden → labels → recommends, where
  // the first two issued the *same* `document_labels` query) with one wave.
  const cards = [...(featured ? [featured] : []), ...latestUnread];
  const [labelsByUri, withRecs] = await Promise.all([
    ctx.did
      ? readLabelsForSubjects(db, schema, ctx.did, labelSubjects(cards))
      : Promise.resolve(new Map<string, Array<ArticleCardLabel>>()),
    ctx.followedUserDids.length > 0
      ? attachRecommendedByToArticles(db, schema, ctx.followedUserDids, cards)
      : Promise.resolve(cards),
  ]);
  // Flag the viewer's own recommends so cards fill the like-count heart.
  const withViewerRecs = await attachViewerRecommendedToArticles(
    db,
    schema,
    ctx.did,
    withRecs,
  );

  // Drop anything the reader hid via a subscribed labeler's label.
  const hidden = hiddenUrisFromLabels(labelsByUri);
  if (hidden.size > 0) {
    if (featured && isCardHidden(featured, hidden)) featured = null;
    latestUnread = latestUnread.filter(
      (article) => !isCardHidden(article, hidden),
    );
  }

  span.set("rows", latestUnread.length);

  // No DB work: reads cached counts and schedules background revalidation.
  const withCounts = await attachCommentCountsToArticles(
    db,
    schema,
    withViewerRecs.filter((article) => !isCardHidden(article, hidden)),
  );
  const enrichedWithRecs = attachLabelsFromMap(withCounts, labelsByUri);
  const byUri = new Map(
    enrichedWithRecs.map((article) => [article.uri, article]),
  );

  return {
    featured: featured ? (byUri.get(featured.uri) ?? featured) : null,
    latestUnread: latestUnread.map(
      (article) => byUri.get(article.uri) ?? article,
    ),
    trending: [],
    trendingPublications: trendingPubs,
    youMightFollow: [],
    personalized,
    hasFollows,
    unreadCount: null,
  } satisfies HomeFeed;
}

/**
 * The deferred "You might follow" rail — the one expensive part of the home
 * page (co-subscription / co-recommend / co-reader-like blend). Below the fold,
 * so it's loaded after first paint via {@link getHomeExtras} rather than
 * blocking SSR. Trending is not here: it's cheap and above the fold, so it
 * ships in the critical {@link buildHomeFeedCritical} payload.
 */
async function buildHomeFeedExtras(
  db: Db,
  schema: Schema,
  ctx: HomeFeedContext,
  span: Span,
): Promise<HomeFeedExtras> {
  const { personalized, did, followUris, excludeBridged } = ctx;

  const trendingPubUris = await trendingPublicationUris(
    db,
    schema,
    HOME_RAIL_LIMIT,
    { excludeBridged },
  );

  const youMightFollowRaw =
    personalized && did
      ? await recommendedPublications(db, schema, did, HOME_RAIL_LIMIT, {
          excludeUris: trendingPubUris,
          excludeBridged,
          followUris,
          seed: rotationSeed("home", did),
        })
      : await popularPublications(
          db,
          schema,
          HOME_RAIL_LIMIT,
          trendingPubUris,
          rotationSeed("home", did ?? "anon"),
          { excludeBridged },
        );
  // Never recommend a publication whose owner the reader is blocked from or
  // has muted — "you might follow" is the one rail where that would read as an
  // endorsement.
  const youMightFollow = await filterMutedCards(
    db,
    schema,
    did,
    await filterBlockedCards(db, schema, did, youMightFollowRaw),
  );

  span.set("youMightFollow", youMightFollow.length);

  return {
    unreadCount: null,
    youMightFollow,
  } satisfies HomeFeedExtras;
}

async function loadHomeFeedCritical(
  db: Db,
  schema: Schema,
  did: string | null | undefined,
  scope: HomeScope,
  span: Span,
  options: {
    trackReading?: boolean;
    trackReadingEnabled?: boolean;
    countOldPostsAsUnreadEnabled?: boolean;
    excludeBridged?: BridgeExclusion;
    feedLanguages?: ReadonlyArray<string>;
    /** See `ReaderSessionPreferences.trendingLanguages`. */
    trendingLanguages?: ReadonlyArray<string>;
  } = {},
): Promise<HomeFeed> {
  const ctx = await resolveHomeFeedContext(
    db,
    schema,
    did,
    scope,
    span,
    options,
  );
  return buildHomeFeedCritical(db, schema, ctx, span);
}

async function loadHomeFeedExtras(
  db: Db,
  schema: Schema,
  did: string | null | undefined,
  scope: HomeScope,
  span: Span,
  options: {
    trackReading?: boolean;
    trackReadingEnabled?: boolean;
    countOldPostsAsUnreadEnabled?: boolean;
    excludeBridged?: BridgeExclusion;
    feedLanguages?: ReadonlyArray<string>;
    /** See `ReaderSessionPreferences.trendingLanguages`. */
    trendingLanguages?: ReadonlyArray<string>;
  } = {},
): Promise<HomeFeedExtras> {
  const ctx = await resolveHomeFeedContext(
    db,
    schema,
    did,
    scope,
    span,
    options,
  );
  return buildHomeFeedExtras(db, schema, ctx, span);
}

const getHomeFeed = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .validator(homeInput)
  .handler(
    observe("feed.getHomeFeed", async ({ data, context }, span) => {
      const {
        db,
        schema,
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      } = context;
      const did = await attachReaderSpanContext(span, getRequest());
      return loadHomeFeedCritical(db, schema, did, data.scope, span, {
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      });
    }),
  );

/**
 * Scope preference + critical home feed in one round trip for the route loader.
 * The Trending / You-might-follow rails are below the fold and fetched
 * separately via {@link getHomeExtras} after first paint, so the SSR response
 * isn't blocked on the recommendation/trending scans.
 */
const getHomePage = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .validator(homePageInput)
  .handler(
    observe("feed.getHomePage", async ({ data, context }, span) => {
      const {
        db,
        schema,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      } = context;
      const did = await attachReaderSpanContext(span, getRequest());
      const reader = did
        ? await getReaderContextForRequest(getRequest())
        : undefined;

      let scope: HomeScope;
      if (reader) {
        scope = data.scope ?? dbValueToHomeScope(reader.homeScope ?? null);
      } else {
        // Signed-out: default to Trending (see DEFAULT_GUEST_HOME_SCOPE) since a
        // guest has no follows to personalize.
        scope =
          data.scope ??
          parseHomeScope(
            getCookie(HOME_SCOPE_COOKIE),
            DEFAULT_GUEST_HOME_SCOPE,
          );
      }

      const trackReading =
        reader == null
          ? undefined
          : dbValueToTrackReadingHistory(reader.trackReadingHistory ?? null);

      const feed = await loadHomeFeedCritical(db, schema, did, scope, span, {
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
        ...(trackReading === undefined ? {} : { trackReading }),
      });
      return {
        scope,
        readerScope: did ?? "guest",
        feed,
      } satisfies HomePageData;
    }),
  );

/** "You might follow" rail — loaded after the critical feed paints. */
const getHomeExtras = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .validator(homeExtrasInput)
  .handler(
    observe("feed.getHomeExtras", async ({ data, context }, span) => {
      const {
        db,
        schema,
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      } = context;
      const did = await attachReaderSpanContext(span, getRequest());

      return loadHomeFeedExtras(db, schema, did, data.scope, span, {
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      });
    }),
  );

async function loadLatestFeedCritical(
  db: Db,
  schema: Schema,
  did: string | null | undefined,
  data: z.infer<typeof latestInput>,
  span: Span,
  trackReadingEnabled: boolean,
  countOldPostsAsUnreadEnabled = true,
  excludeBridged: BridgeExclusion = false,
  feedLanguages: ReadonlyArray<string> = [],
  trendingLanguages: ReadonlyArray<string> = feedLanguages,
): Promise<LatestFeed> {
  span.set("filter", data.filter);
  span.set("offset", data.offset);

  const [
    { publicationUris: rawFollowUris, userDids: rawFollowedUserDids },
    blockDid,
    muteDid,
  ] = await Promise.all([
    did
      ? effectiveFollowSets(db, schema, did)
      : Promise.resolve({ publicationUris: [], userDids: [] }),
    blockFilterDid(db, schema, did),
    muteFilterDid(db, schema, did),
  ]);
  // Same pre-filter as the home feed: dropping muted sources from the input
  // sets removes their recommend-sourced entries; the `muterDid` predicate
  // catches guest posts by muted authors inside followed publications.
  const muted =
    muteDid && (rawFollowedUserDids.length > 0 || rawFollowUris.length > 0)
      ? await mutedSubjectsAmong(db, schema, muteDid, {
          dids: rawFollowedUserDids,
          uris: rawFollowUris,
        })
      : null;
  const followUris = muted
    ? rawFollowUris.filter((uri) => !muted.uris.has(uri))
    : rawFollowUris;
  const followedUserDids = muted
    ? rawFollowedUserDids.filter((mutedDid) => !muted.dids.has(mutedDid))
    : rawFollowedUserDids;
  span.set("follows", followUris.length);
  span.set("followedUsers", followedUserDids.length);
  const trackReading = did == null ? false : trackReadingEnabled;
  const countOldPostsAsUnread =
    did == null ? true : countOldPostsAsUnreadEnabled;
  const languages = did == null ? [] : feedLanguages;

  const trendingLimit =
    data.filter === "trending"
      ? Math.min(data.limit, TRENDING_PAGE_LIMIT - data.offset)
      : data.limit;

  const items =
    data.filter === "trending"
      ? trendingLimit > 0
        ? await trendingArticles(db, schema, trendingLimit, {
            offset: data.offset,
            readForDid: trackReading && did ? did : undefined,
            scope: "page",
            excludeBridged,
            // Not `languages`: Trending defaults to English even for a guest.
            languages: trendingLanguages,
            viewerDid: blockDid,
            muterDid: muteDid,
          })
        : []
      : await selectArticleCards(db, schema, {
          ...(!did || data.filter === "all"
            ? {
                discoverOnly: true,
                excludeAdult: true,
                excludeBridged,
                limitAuthorBursts: !did,
                languages,
              }
            : {
                publicationUris: followUris,
                followedUserDids,
                unreadForDid:
                  trackReading && data.filter === "unread" ? did : undefined,
              }),
          readForDid: trackReading && did ? did : undefined,
          countOldPostsAsUnread,
          viewerDid: blockDid,
          muterDid: muteDid,
          limit: data.limit,
          offset: data.offset,
        });

  span.set("count", items.length);

  // Labels and recommend attribution are independent reads over the same rows,
  // so fetch them concurrently rather than chaining. Both are computed over the
  // pre-hide-filter set and hidden rows are dropped afterwards — filtering only
  // ever removes rows, so the result is identical to filtering first.
  //
  // This replaced three serial round trips (hidden → labels → recommends, where
  // the first two issued the *same* `document_labels` query) with one wave.
  // "Recommended by" attribution only applies to followed-user rows (skips the
  // "all" / signed-out / trending paths, which have no followed-user context).
  const [labelsByUri, withRecs] = await Promise.all([
    did
      ? readLabelsForSubjects(db, schema, did, labelSubjects(items))
      : Promise.resolve(new Map<string, Array<ArticleCardLabel>>()),
    did && data.filter !== "all" && followedUserDids.length > 0
      ? attachRecommendedByToArticles(db, schema, followedUserDids, items)
      : Promise.resolve(items),
  ]);

  // Hide labeled posts for the reader, but page on the pre-filter count so
  // pagination still advances (a page may just show slightly fewer rows).
  const hidden = hiddenUrisFromLabels(labelsByUri);
  const visibleItems = withRecs.filter((item) => !isCardHidden(item, hidden));
  // No DB work: reads cached counts and schedules background revalidation.
  const enrichedItems = await attachCommentCountsToArticles(
    db,
    schema,
    trackReading ? visibleItems : articleCardsAsAllRead(visibleItems),
  );
  const withViewerRecs = await attachViewerRecommendedToArticles(
    db,
    schema,
    did,
    enrichedItems,
  );
  const attributedItems = attachLabelsFromMap(withViewerRecs, labelsByUri);

  return {
    items: attributedItems,
    counts: null,
    nextOffset:
      data.filter === "trending"
        ? null
        : items.length === data.limit
          ? data.offset + data.limit
          : null,
  } satisfies LatestFeed;
}

async function loadLatestFeedCounts(
  db: Db,
  schema: Schema,
  did: string | null | undefined,
  span: Span,
  trackReadingEnabled: boolean,
  countOldPostsAsUnreadEnabled = true,
  excludeBridged: BridgeExclusion = false,
  feedLanguages: ReadonlyArray<string> = [],
  trendingLanguages: ReadonlyArray<string> = feedLanguages,
): Promise<LatestFeedCounts> {
  const [
    { publicationUris: rawFollowUris, userDids: rawFollowedUserDids },
    muteDid,
  ] = await Promise.all([
    did
      ? effectiveFollowSets(db, schema, did)
      : Promise.resolve({ publicationUris: [], userDids: [] }),
    muteFilterDid(db, schema, did),
  ]);
  // Counts must agree with the rows: the feed pre-filters muted sources out of
  // its input sets, so the badge totals drop them the same way. (Blocks skip
  // counts entirely — the correlated predicate is too expensive for a badge —
  // and the same goes for muted guest posts inside followed publications.)
  const muted =
    muteDid && (rawFollowedUserDids.length > 0 || rawFollowUris.length > 0)
      ? await mutedSubjectsAmong(db, schema, muteDid, {
          dids: rawFollowedUserDids,
          uris: rawFollowUris,
        })
      : null;
  const followUris = muted
    ? rawFollowUris.filter((uri) => !muted.uris.has(uri))
    : rawFollowUris;
  const followedUserDids = muted
    ? rawFollowedUserDids.filter((mutedDid) => !muted.dids.has(mutedDid))
    : rawFollowedUserDids;
  span.set("follows", followUris.length);
  span.set("followedUsers", followedUserDids.length);
  const trackReading = did == null ? false : trackReadingEnabled;
  const countOldPostsAsUnread =
    did == null ? true : countOldPostsAsUnreadEnabled;
  const languages = did == null ? [] : feedLanguages;

  const [followCounts, networkCount, trendingCount] = await Promise.all([
    did
      ? countFollowedDocuments(db, schema, followUris, did, followedUserDids, {
          countOldPostsAsUnread,
        })
      : Promise.resolve({ all: 0, unread: 0 }),
    countNetworkDocuments(db, schema, { excludeBridged, languages }),
    did
      ? countTrendingPageArticles(db, schema, {
          excludeBridged,
          languages: trendingLanguages,
          cap: TRENDING_PAGE_LIMIT,
        })
      : Promise.resolve(0),
  ]);

  return {
    unread: trackReading ? followCounts.unread : 0,
    subscriptions: followCounts.all,
    all: networkCount,
    trending: trendingCount,
  } satisfies LatestFeedCounts;
}

const getLatestFeed = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .validator(latestInput)
  .handler(
    observe("feed.getLatestFeed", async ({ data, context }, span) => {
      const {
        db,
        schema,
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      } = context;
      const did = await attachReaderSpanContext(span, getRequest());
      return loadLatestFeedCritical(
        db,
        schema,
        did,
        data,
        span,
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      );
    }),
  );

/** Tab badges + masthead totals — loaded after the critical latest feed paints. */
const getLatestFeedCounts = createServerFn({ method: "GET" })
  .middleware([dbMiddleware])
  .handler(
    observe("feed.getLatestFeedCounts", async ({ context }, span) => {
      const {
        db,
        schema,
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      } = context;
      const did = await attachReaderSpanContext(span, getRequest());
      return loadLatestFeedCounts(
        db,
        schema,
        did,
        span,
        trackReadingEnabled,
        countOldPostsAsUnreadEnabled,
        excludeBridged,
        feedLanguages,
        trendingLanguages,
      );
    }),
  );

function getLatestFeedCountsQueryOptions(readerScope = "guest") {
  return queryOptions({
    queryKey: ["feed", "latest", "counts", readerScope] as const,
    queryFn: async () => getLatestFeedCounts(),
    staleTime: 60_000,
  });
}

function getHomeFeedQueryOptions({
  scope = "follows",
  readerScope = "guest",
}: z.input<typeof homeInput> & { readerScope?: string } = {}) {
  return queryOptions({
    queryKey: ["feed", "home", scope, readerScope] as const,
    queryFn: async () => getHomeFeed({ data: { scope } }),
    staleTime: 60_000,
  });
}

function getHomeExtrasQueryOptions({
  scope = "follows",
  readerScope = "guest",
}: z.input<typeof homeExtrasInput> & { readerScope?: string } = {}) {
  return queryOptions({
    queryKey: ["feed", "home", "extras", scope, readerScope] as const,
    queryFn: async () => getHomeExtras({ data: { scope } }),
    staleTime: 60_000,
  });
}

export function latestFeedPageSize(filter: LatestFilter = "subscriptions") {
  return filter === "trending" ? TRENDING_PAGE_LIMIT : LATEST_PAGE_SIZE;
}

function getLatestFeedQueryOptions({
  filter = "subscriptions",
  limit = latestFeedPageSize(filter),
  offset = 0,
  readerScope = "guest",
}: z.input<typeof latestInput> & { readerScope?: string } = {}) {
  return queryOptions({
    queryKey: ["feed", "latest", filter, limit, offset, readerScope] as const,
    queryFn: async () => getLatestFeed({ data: { filter, limit, offset } }),
    staleTime: 60_000,
  });
}

function getSidebarQueryOptions() {
  return queryOptions({
    queryKey: ["feed", "sidebar"] as const,
    queryFn: async () => getSidebar(),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
}

function getHasFollowsQueryOptions() {
  return queryOptions({
    queryKey: ["feed", "hasFollows"] as const,
    queryFn: async () => getHasFollows(),
    staleTime: 5 * 60_000,
  });
}

export const feedApi = {
  getHomeFeed,
  getHomeFeedQueryOptions,
  getHomeExtras,
  getHomeExtrasQueryOptions,
  getHomePage,
  getLatestFeed,
  getLatestFeedCounts,
  getLatestFeedCountsQueryOptions,
  getLatestFeedQueryOptions,
  getSidebar,
  getSidebarQueryOptions,
  getHasFollows,
  getHasFollowsQueryOptions,
};
