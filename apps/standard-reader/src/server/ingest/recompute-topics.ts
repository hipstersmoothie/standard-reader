import type { SQL } from "drizzle-orm";
import { and, eq, notInArray, sql } from "drizzle-orm";

import { WEB_BRIDGE_HANDLE_PATTERN } from "#/lib/atproto/bridged-repo";
import { chunk } from "#/lib/concurrency";
import { EXCLUDED_PUBLICATION_URL_PATTERN } from "#/lib/publication/exclusions";
import { logEvent } from "#/server/observability/log";
import { notSpamDocumentSql } from "#/server/reader/spam-filters";

import { db } from "../../db/index.ts";
import { topics, topicPublications, topicTags } from "../../db/schema.ts";
import {
  clusterTags,
  cosineWeight,
  tagSetSimilarity,
} from "./tag-clustering.ts";
import { isTagEmbeddingEnabled, semanticTagEdges } from "./tag-embeddings.ts";
import type { DedupeThresholds, DedupeTopic } from "./topic-dedupe.ts";
import { dedupeByName, dedupeTopics, pairKey } from "./topic-dedupe.ts";
import {
  topicSlug,
  fallbackTopicName,
  isTopicNamingConfigured,
  nameTopics,
} from "./topic-naming.ts";
import {
  clearsEntryBar,
  clearsRetentionBar,
  findSuccessors,
  refineSuccessors,
  shouldCarryForward,
} from "./topic-succession.ts";

/**
 * Derive topics from the tag co-occurrence graph.
 *
 * See `src/db/schema/topics.ts` for what a topic is and
 * `./tag-clustering.ts` for the clustering itself. This module owns the SQL
 * that builds the graph, the quality bar, identity matching across sweeps, and
 * persistence.
 */

/**
 * Minimum publications carrying a tag for it to enter the graph. The full
 * vocabulary is 450k+ tags, almost all of them single-use; this trims it to a
 * few thousand that could plausibly anchor a topic.
 */
const MIN_TAG_PUBLICATIONS = 5;

/**
 * Placeholder words that are never a topic, only the absence of one.
 *
 * These reach the vocabulary honestly — `uncategorized` really is on 87
 * publications — but they carry no meaning to cluster on, so they act as weak
 * bridges between unrelated areas and end up as sub-area chips that tell a
 * reader nothing. Structural junk (emails, URLs, bare numbers, single letters)
 * is caught by pattern in {@link selectEdges} instead of listed here.
 *
 * Deliberately conservative: ambiguous words that could be a real subject stay
 * in — `notes` is a section on plenty of blogs. This list is now the only
 * filter standing between a meaningless tag and a topic's article feed: the
 * feed used to match a cluster's ten most central tags and so ignored a
 * generic one sitting in the tail, but it matches every member tag now.
 */
const JUNK_TAGS = [
  "uncategorized",
  "untitled",
  "other",
  "misc",
  "miscellaneous",
  "general",
  "none",
  "n/a",
  "null",
  "undefined",
  "tbd",
  "test",
  "todo",
  "draft",
  "read more",
  "readmore",
  "continue reading",
  // Named in review as meaningless artifacts rather than subjects.
  "note",
  "error",
  "overkill",
  "down",
  "replaced",
];
/**
 * Minimum *independent publishers* that must put both tags on the same article
 * for the pair to count as an edge. See {@link selectEdges} for why the unit is
 * publishers rather than documents.
 */
const MIN_EDGE_PUBLISHERS = 3;

/**
 * Bridgy Fed's passive web bridge shapes the clusters but is never shown.
 *
 * A `*.web.brid.gy` repo is a website Bridgy discovered and mirrored — nobody
 * at that site asked to be here (see `#/lib/atproto/bridged-repo`), so no
 * bridged publication or article ever appears in a topic. But the bridge is
 * **75% of the tagged corpus** (999k of 1.33M documents), and it is the only
 * evidence the network has that, say, `nasa` and `apollo` belong together.
 * Excluding it from the graph as well collapses the graph from 4,498 tags to
 * 502 and leaves **5** publishable topics; keeping it as a clustering
 * signal gives **44**, with nothing of it visible.
 *
 * So: the graph learns from everything, membership and the article feed are
 * restricted to publications and authors that opted in. Topic membership is
 * filtered here; the feed applies the matching author-level test in
 * `topicDocumentWhere` (`#/server/reader/topics`) — the author is the
 * load-bearing key there, because most bridged content is *loose* documents
 * with no publication row for a publication-level test to catch.
 *
 * `*.ap.brid.gy` is never excluded — those authors chose to bridge, and they
 * are squarely the sort of writing this reader is for.
 */

/** Tags stored as a topic's identity fingerprint and shown to the namer. */
export const SIGNATURE_SIZE = 24;

/**
 * Quality bar for publishing a topic. Clusters below it keep their row
 * (so identity survives) but are hidden.
 */
/**
 * Smallest cluster worth publishing — a floor on substance, not a quota.
 *
 * How many topics exist is the network's answer, not a target: as the
 * corpus grows this number should grow with it. 14 is where a cluster stops
 * being a handful of tags and starts having real sub-areas to browse. (For
 * scale, on the corpus at time of writing it yields ~82; raising it to 16 would
 * give 69, to 22 would give 57 — the knob is here if the tail ever thins out.)
 */
export const MIN_CLUSTER_TAGS = 14;
export const MIN_CLUSTER_PUBLICATIONS = 10;
export const MIN_CLUSTER_AUTHORS = 5;

/**
 * Tag floor for a cluster that clears {@link REACH_WAIVER_AUTHORS}.
 *
 * {@link MIN_CLUSTER_TAGS} measures vocabulary breadth, and takes it as a proxy
 * for substance. That proxy fails for a subject the network writes about with
 * one dominant tag: `photography` has 186 publishers, but its strongest
 * co-occurrence partner appears alongside it on 13 of them and its satellites
 * (`photojournalism`, `photographer`, `street photography`) are 8–17 publishers
 * wide, so the cluster comes out at 12 tags and misses the floor by two — while
 * carrying 65 publications and 64 authors, more reach than 116 of the 148
 * topics that *were* published. Measured across the corpus, 52 clusters fail on
 * tag count alone, with 1,461 publications behind them.
 *
 * So reach can stand in for breadth, down to a hard floor. Below this many tags
 * there are no sub-areas to browse and the topic page has nothing to show,
 * however many people are in it — that is why the waiver has a floor rather
 * than scaling all the way down.
 */
export const ABSOLUTE_MIN_CLUSTER_TAGS = 8;
/**
 * Authors a short cluster needs before {@link ABSOLUTE_MIN_CLUSTER_TAGS}
 * applies instead of the full tag floor.
 *
 * Set just above the median author count of the topics already published (26),
 * so the rule reads: a cluster with more reach than a typical live topic is not
 * disqualified for having a compact vocabulary. Swept over real clusters with
 * `pnpm topics:analyze-tag-floor` — at this setting it admits 13, every one a
 * real subject (Books and the Writing Life at 151 authors, Security and
 * Privacy at 99, Web Development at 82, Street Photography at 64, WordPress,
 * Firefox, SQL, terminal tooling, fitness, linguistics). Dropping to 20 admits
 * 22 and starts pulling in thinner clusters; the knob is there if the site ever
 * wants them.
 */
export const REACH_WAIVER_AUTHORS = 30;

/**
 * Largest share of a topic's publications one repo may account for.
 *
 * This is what separates a topic from a single operator's publication
 * fleet. The network's three highest-count tags (`chart`, `weekly`, `song` —
 * 700+ publications each) are one bot network auto-generating a publication per
 * user, all from **one DID**, and it clears every count-based threshold:
 * hundreds of publications, and — because tags that generic are also used
 * incidentally by real publications — enough distinct DIDs to pass an
 * author-*count* bar too (measured: 769 publications across 8 DIDs, of which
 * one DID is 99.5%). Concentration catches it where counting does not.
 */
export const MAX_TOP_AUTHOR_SHARE = 0.5;
/** The entry bar as one value, so the repair pass cannot drift from the sweep. */
export const ENTRY_BAR = {
  absoluteMinTags: ABSOLUTE_MIN_CLUSTER_TAGS,
  maxTopAuthorShare: MAX_TOP_AUTHOR_SHARE,
  minAuthors: MIN_CLUSTER_AUTHORS,
  minPublications: MIN_CLUSTER_PUBLICATIONS,
  minTags: MIN_CLUSTER_TAGS,
  reachWaiverAuthors: REACH_WAIVER_AUTHORS,
};

/**
 * How far a topic already published may slip before it is unlisted.
 *
 * The bars above are an *entry* test, and applying them unchanged every sweep
 * makes a topic sitting near one of them flap: published today, gone tomorrow,
 * back the day after. A URL that 404s on alternate days is worse than a topic
 * that is a little thin, and these are public links people share. So a topic
 * that has cleared the bar once keeps its place while it still clears this
 * fraction of it — real growth and decay move slowly, so only a topic that has
 * genuinely fallen apart drops out.
 */
const RETENTION_FACTOR = 0.7;
/** Concentration is the anti-fleet rule, so it slackens far less than the counts. */
const RETENTION_TOP_AUTHOR_SHARE = 0.6;
const RETENTION_BAR = {
  minTags: MIN_CLUSTER_TAGS * RETENTION_FACTOR,
  minPublications: MIN_CLUSTER_PUBLICATIONS * RETENTION_FACTOR,
  minAuthors: MIN_CLUSTER_AUTHORS * RETENTION_FACTOR,
  maxTopAuthorShare: RETENTION_TOP_AUTHOR_SHARE,
};

/**
 * Weakest overlap that still counts as "this topic became that one".
 *
 * Far below {@link IDENTITY_MATCH_SIMILARITY} by definition: anything at or
 * above that would have been matched as the *same* topic rather than a
 * successor. This is the looser question of where a reader who followed a link
 * to a dissolved topic should land, and a quarter of its tags surviving in one
 * place is a better answer than the index.
 */
const SUPERSEDE_SIMILARITY = 0.25;

/** Tag-set overlap at which a re-derived cluster is judged the same topic. */
const IDENTITY_MATCH_SIMILARITY = 0.5;

/**
 * How much of a published topic a new cluster must contain before the topic is
 * treated as absorbed rather than carried forward on its own tags.
 *
 * Sits above {@link IDENTITY_MATCH_SIMILARITY} on purpose, because it is
 * measured with containment rather than Jaccard (see `tagSetCoverage`) and the
 * two scales are not comparable: a cluster covering three quarters of a topic
 * while failing the Jaccard identity test is a cluster that kept the topic's
 * substance and shed its tail — publishing both would put two versions of the
 * same area on the site. Below that, whatever formed is a different, narrower
 * subject and the broad topic stands on its own.
 */
export const CARRY_FORWARD_MAX_COVERAGE = 0.75;
/** Below this overlap with its stored fingerprint, a topic is re-named. */
const RENAME_SIMILARITY = 0.8;

/**
 * What it takes for a publication to be *in* a topic.
 *
 * Membership used to be any publication with a single document carrying any
 * one of the topic's tags, and a topic's Articles tab is "member publications'
 * documents with a member tag" — so a stray tag let a publication's
 * unrelated posts into the feed. Measured on the November 2026 set: **49%** of
 * the 62,817 memberships rested on one document and 43% on under 5% of the
 * publication's own posts, which is how a Docker-on-WSL post (`wsl` — the World
 * Surf League) landed in Brazilian Sports and Vim tips in AI Governance, and
 * how one generalist blog came to sit in 761 topics.
 *
 * So a publication now needs a body of work on the subject: at least
 * {@link MEMBER_MIN_DOCUMENTS} matching posts, and those either a real share of
 * what it writes ({@link MEMBER_MIN_SHARE}) or — for prolific generalists,
 * whose share of anything is small — enough posts that the topic is plainly
 * one of their beats ({@link MEMBER_DOCUMENTS_REGARDLESS_OF_SHARE}). On the
 * same data this kept 24% of memberships but 78% of feed documents: it cuts the
 * long tail of one-off matches, not the substance.
 */
export const MEMBER_MIN_DOCUMENTS = 2;
export const MEMBER_MIN_SHARE = 0.1;
export const MEMBER_DOCUMENTS_REGARDLESS_OF_SHARE = 50;

/**
 * Duplicate test for the published set; see `./topic-dedupe`. Tuned on the
 * November 2026 set (830 published): at these values the AI area went from 61
 * topics to 7 distinct ones and no surviving pair shared most of a feed, while
 * looser values (0.5 / 0.4) started merging neighbours a reader would keep
 * apart.
 */
export const DEDUPE_THRESHOLDS: DedupeThresholds = {
  establishedAdvantage: 1.5,
  minDocumentOverlap: 0.6,
  minTagOverlap: 0.5,
};

/** Rows per insert statement when writing tags and memberships. */
export const INSERT_CHUNK = 500;

export interface TopicsRecomputeSummary {
  /** Tags that entered the graph. */
  tags: number;
  edges: number;
  semanticEdges: number;
  clusters: number;
  published: number;
  /** Clusters rejected by each condition, for tuning the bar from real data. */
  droppedByTags: number;
  droppedByPublications: number;
  droppedByAuthors: number;
  /** Rejected as one operator's publication fleet rather than a topic. */
  droppedByConcentration: number;
  /**
   * Topics that cleared the bar but duplicated a stronger one — by feed or
   * tag overlap, or by ending up with the same name — and now redirect to it.
   */
  droppedAsDuplicates: number;
  droppedAsDuplicateNames: number;
  /** Clusters sent to the naming model this sweep. */
  named: number;
  /**
   * Published topics no cluster re-derived that were kept on their own tags.
   * Watch this: a steadily rising number means the clustering has stopped
   * agreeing with itself between sweeps, which is worth knowing even though
   * readers no longer feel it.
   */
  carriedForward: number;
}

/** Read rows off a drizzle `db.execute` result (array or `{ rows }`). */
function executeRows<T>(result: unknown): Array<T> {
  if (Array.isArray(result)) return result as Array<T>;
  return ((result as { rows?: Array<T> }).rows ?? []) as Array<T>;
}

interface EdgeRow {
  t1: string;
  t2: string;
  co: number;
  n1: number;
  n2: number;
}

interface MembershipRow {
  cluster_key: string;
  publication_uri: string;
  did: string;
  matched_tag_count: number;
  score: number;
  document_count: number;
}

interface Candidate {
  key: string;
  tags: Array<{ tag: string; weight: number }>;
  signature: Array<string>;
  publications: Array<{ uri: string; score: number; matchedTagCount: number }>;
  authorCount: number;
  /** Share of the cluster's publications owned by its single largest repo. */
  topAuthorShare: number;
  documentCount: number;
  published: boolean;
  /**
   * Set when the cluster cleared the bar but duplicates a stronger topic: the
   * key of the candidate it would redirect to. Such a cluster is not published.
   */
  duplicateOf?: string;
}

/**
 * Build the co-occurrence graph.
 *
 * Two tags are related when they appear on the same *article* — not merely
 * somewhere in the same publication, which would make every pair of topics a
 * wide-ranging publication covers look related.
 *
 * But the pair is counted **once per publisher, not once per article**, and
 * that distinction is what makes the clusters trustworthy. Counting articles
 * lets a single prolific author manufacture relatedness out of a personal
 * tagging habit: one fediverse-hosted music blog tagging every post
 * `fediverse` + `j-pop` produced 55 article-level co-occurrences, enough to
 * make `fediverse` the music cluster's 14th-strongest member. Counting
 * distinct publishers caps that blog's contribution at 1, and `fediverse`'s
 * neighbours become what you would expect — activitypub, mastodon, peertube,
 * pixelfed, indieweb — with `j-pop` falling from its strongest neighbour to
 * its eleventh.
 *
 * Loose documents (no publication row) count as their own publisher, since
 * each is an independent act rather than one author's repetition.
 *
 * Deliberately unfiltered — not by discover-eligibility and not by the bridge.
 * Which tags are related is a property of the whole corpus; *who gets shown* is
 * decided downstream, at membership and in the feed. Narrowing the graph to
 * what is displayable was tried and is much worse: see the bridge note above.
 */
/**
 * What counts as a real tag, against a `discover_topic_counts` row.
 *
 * Shared by the graph and by the carry-forward re-measurement
 * ({@link selectCarryForwardTags}) so the two cannot disagree about which tags
 * are alive — a topic must not be retained on tags the graph would refuse.
 */
function vocabularyWhere(alias: SQL): SQL {
  return sql`
    ${alias}.publication_count >= ${MIN_TAG_PUBLICATIONS}
    AND ${alias}.topic <> ALL (array[${sql.join(
      JUNK_TAGS.map((tag) => sql`${tag}`),
      sql`, `,
    )}])
    -- Structural junk: scraped emails and URLs, bare numbers or
    -- punctuation, and single ASCII letters. The character-class tests are
    -- written so they never catch a non-Latin tag — a one-character CJK
    -- topic is a real topic.
    AND ${alias}.topic NOT LIKE '%@%'
    AND ${alias}.topic !~* '^https?://'
    AND ${alias}.topic !~ '^[[:digit:][:punct:][:space:]]+$'
    AND ${alias}.topic !~* '^[a-z]$'
  `;
}

/**
 * Which of `tags` are still real subjects on the network.
 *
 * The repair pass ({@link import("./repair-topics.ts")}) rebuilds topics from
 * their stored signature, and a signature can be months old — so it has to ask
 * the same liveness question the graph asks, through the same predicate. A tag
 * the graph would refuse must never prop up a republished topic.
 */
export async function liveVocabularyTags(
  tags: ReadonlyArray<string>,
): Promise<Set<string>> {
  if (tags.length === 0) return new Set();
  const result = await db.execute(sql`
    SELECT dtc.topic
    FROM discover_topic_counts dtc
    JOIN jsonb_array_elements_text(${JSON.stringify([...new Set(tags)])}::jsonb)
      AS w(tag) ON w.tag = dtc.topic
    WHERE ${vocabularyWhere(sql`dtc`)}
  `);
  return new Set(executeRows<{ topic: string }>(result).map((r) => r.topic));
}

async function selectEdges(): Promise<Array<EdgeRow>> {
  const result = await db.execute(sql`
    WITH vocab AS (
      SELECT dtc.topic
      FROM discover_topic_counts dtc
      WHERE ${vocabularyWhere(sql`dtc`)}
    ),
    doc_tag AS (
      -- Publishers, not documents: a loose document is its own publisher, so a
      -- bridged repo's thousands of posts cannot outvote anyone.
      SELECT DISTINCT d.uri,
                      coalesce(d.publication_uri, d.did) AS src,
                      lower(btrim(t)) AS tag
      FROM documents d
      LEFT JOIN publications p ON p.uri = d.publication_uri
      LEFT JOIN profiles ppr ON ppr.did = p.did
      LEFT JOIN profiles apr ON apr.did = d.did
      CROSS JOIN unnest(d.tags) AS t
      WHERE d.deleted = false AND btrim(t) <> ''
        -- Tested on the author, not just the publication: most bridged content
        -- has no publication row, so a publication-only test misses nearly all
        -- of it. A null handle is never treated as bridged — identity
        -- resolution fails for ordinary reasons, and dropping a real
        -- publisher's tags over a briefly unreachable DID document is worse.
    ),
    vocab_doc_tag AS (
      SELECT dt.uri, dt.src, dt.tag
      FROM doc_tag dt
      JOIN vocab v ON v.topic = dt.tag
    ),
    tag_df AS (
      SELECT tag, count(DISTINCT src)::int AS n FROM vocab_doc_tag GROUP BY tag
    ),
    pairs AS (
      SELECT a.tag AS t1, b.tag AS t2, count(DISTINCT a.src)::int AS co
      FROM vocab_doc_tag a
      JOIN vocab_doc_tag b ON b.uri = a.uri AND a.tag < b.tag
      GROUP BY 1, 2
      HAVING count(DISTINCT a.src) >= ${MIN_EDGE_PUBLISHERS}
    )
    SELECT p.t1, p.t2, p.co, d1.n AS n1, d2.n AS n2
    FROM pairs p
    JOIN tag_df d1 ON d1.tag = p.t1
    JOIN tag_df d2 ON d2.tag = p.t2
  `);
  return executeRows<EdgeRow>(result);
}

/** An `overlap` row: the left key rides in `cluster_key`, as for members. */
interface OverlapRow {
  kind: "overlap";
  cluster_key: string;
  right_key: string;
  shared: number;
}

/** What {@link selectMemberships} measured. */
export interface MembershipResult {
  rows: Array<MembershipRow>;
  /**
   * Feed documents shared by each pair of clusters, keyed by `pairKey`. Only
   * pairs sharing at least {@link DEDUPE_THRESHOLDS}' document share of the
   * smaller feed are returned — the rest cannot make a duplicate.
   */
  sharedDocuments: Map<string, number>;
}

/**
 * Resolve each cluster's publications, authors, document count, and how much
 * of its feed it shares with every other cluster — in one pass.
 *
 * One statement because the cost is the corpus scan, not the cluster count
 * (~32s however many clusters are mapped), so the overlap the dedupe pass needs
 * is computed off the same scan rather than paying for a second one. The rows
 * come back tagged by `kind`.
 *
 * Membership applies the bar described at {@link MEMBER_MIN_DOCUMENTS}, and
 * everything downstream — document counts, overlap, the stored membership the
 * feed is scoped to — is measured over members only.
 *
 * The tag→cluster mapping is handed to Postgres as a single JSON parameter
 * rather than a bound array: a JS array in a `sql` template binds as one scalar
 * value, which silently breaks array operators.
 */
export async function selectMemberships(
  clusters: ReadonlyArray<{
    key: string;
    tags: Array<{ tag: string; weight: number }>;
  }>,
): Promise<MembershipResult> {
  const mapping = clusters.flatMap((cluster) =>
    cluster.tags.map((member) => ({
      k: cluster.key,
      t: member.tag,
      w: member.weight,
    })),
  );
  if (mapping.length === 0) return { rows: [], sharedDocuments: new Map() };

  const result = await db.execute(sql`
    WITH mapping AS (
      SELECT m->>'k' AS cluster_key,
             m->>'t' AS tag,
             (m->>'w')::float8 AS weight
      FROM jsonb_array_elements(${JSON.stringify(mapping)}::jsonb) AS m
    ),
    doc_tag AS (
      SELECT DISTINCT d.uri AS doc_uri,
                      d.publication_uri,
                      p.did,
                      lower(btrim(t)) AS tag
      FROM documents d
      JOIN publications p ON p.uri = d.publication_uri
      LEFT JOIN profiles ppr ON ppr.did = p.did
      LEFT JOIN profiles apr ON apr.did = d.did
      CROSS JOIN unnest(d.tags) AS t
      WHERE d.deleted = false
        AND p.deleted = false
        AND p.show_in_discover = true
        AND p.url NOT ILIKE ${EXCLUDED_PUBLICATION_URL_PATTERN}
        AND (apr.handle IS NULL OR apr.handle NOT ILIKE ${WEB_BRIDGE_HANDLE_PATTERN})
        AND (ppr.handle IS NULL OR ppr.handle NOT ILIKE ${WEB_BRIDGE_HANDLE_PATTERN})
        AND ${notSpamDocumentSql(sql`d.did`, sql`p.did`)}
        AND btrim(t) <> ''
    ),
    -- Everything a publication writes with a tag, the denominator of its
    -- share in any one topic.
    pub_documents AS (
      SELECT publication_uri, count(DISTINCT doc_uri)::int AS n
      FROM doc_tag
      GROUP BY publication_uri
    ),
    matched AS (
      SELECT m.cluster_key, dt.doc_uri, dt.publication_uri, dt.did, dt.tag, m.weight
      FROM doc_tag dt
      JOIN mapping m ON m.tag = dt.tag
    ),
    pub_tag AS (
      SELECT DISTINCT cluster_key, publication_uri, did, tag, weight FROM matched
    ),
    pub_rows AS (
      SELECT cluster_key, publication_uri, did,
             count(*)::int AS matched_tag_count,
             sum(weight) AS score
      FROM pub_tag
      GROUP BY cluster_key, publication_uri, did
    ),
    pub_matched_documents AS (
      SELECT cluster_key, publication_uri, count(DISTINCT doc_uri)::int AS n
      FROM matched
      GROUP BY cluster_key, publication_uri
    ),
    members AS (
      SELECT pr.*
      FROM pub_rows pr
      JOIN pub_matched_documents pm
        ON pm.cluster_key = pr.cluster_key
       AND pm.publication_uri = pr.publication_uri
      JOIN pub_documents pd ON pd.publication_uri = pr.publication_uri
      WHERE pm.n >= ${MEMBER_MIN_DOCUMENTS}
        AND (pm.n >= ${MEMBER_MIN_SHARE}::float8 * pd.n
             OR pm.n >= ${MEMBER_DOCUMENTS_REGARDLESS_OF_SHARE})
    ),
    -- A cluster's feed as the topic page will serve it: member publications'
    -- documents carrying a member tag.
    member_docs AS MATERIALIZED (
      SELECT DISTINCT m.cluster_key, m.doc_uri
      FROM matched m
      JOIN members mb
        ON mb.cluster_key = m.cluster_key
       AND mb.publication_uri = m.publication_uri
    ),
    doc_counts AS (
      SELECT cluster_key, count(*)::int AS document_count
      FROM member_docs
      GROUP BY cluster_key
    ),
    feed_overlaps AS (
      SELECT a.cluster_key AS left_key, b.cluster_key AS right_key,
             count(*)::int AS shared
      FROM member_docs a
      JOIN member_docs b
        ON b.doc_uri = a.doc_uri AND a.cluster_key < b.cluster_key
      GROUP BY 1, 2
    )
    SELECT 'member' AS kind, mb.cluster_key, mb.publication_uri, mb.did,
           mb.matched_tag_count, mb.score, dc.document_count,
           NULL::text AS right_key, NULL::int AS shared
    FROM members mb
    JOIN doc_counts dc ON dc.cluster_key = mb.cluster_key
    UNION ALL
    SELECT 'overlap', o.left_key, NULL, NULL, NULL, NULL, NULL,
           o.right_key, o.shared
    FROM feed_overlaps o
    JOIN doc_counts l ON l.cluster_key = o.left_key
    JOIN doc_counts r ON r.cluster_key = o.right_key
    WHERE o.shared >= ${DEDUPE_THRESHOLDS.minDocumentOverlap}::float8
                      * least(l.document_count, r.document_count)
  `);

  const rows: Array<MembershipRow> = [];
  const sharedDocuments = new Map<string, number>();
  for (const row of executeRows<
    (MembershipRow & { kind: "member" }) | OverlapRow
  >(result)) {
    if (row.kind === "member") {
      rows.push(row);
    } else {
      sharedDocuments.set(
        pairKey(row.cluster_key, row.right_key),
        Number(row.shared),
      );
    }
  }
  return { rows, sharedDocuments };
}

/** One cluster's resolved membership, before the quality bar is applied. */
export interface MembershipGroup {
  publications: Array<{ uri: string; score: number; matchedTagCount: number }>;
  publicationsByDid: Map<string, number>;
  documentCount: number;
}

export function groupMemberships(
  rows: ReadonlyArray<MembershipRow>,
): Map<string, MembershipGroup> {
  const byCluster = new Map<string, MembershipGroup>();
  for (const row of rows) {
    let entry = byCluster.get(row.cluster_key);
    if (!entry) {
      entry = {
        publications: [],
        publicationsByDid: new Map(),
        documentCount: row.document_count,
      };
      byCluster.set(row.cluster_key, entry);
    }
    entry.publications.push({
      uri: row.publication_uri,
      score: Number(row.score),
      matchedTagCount: row.matched_tag_count,
    });
    entry.publicationsByDid.set(
      row.did,
      (entry.publicationsByDid.get(row.did) ?? 0) + 1,
    );
  }
  return byCluster;
}

/** Publications best first, author spread, and reach — the quality bar's inputs. */
export function membershipShape(entry: MembershipGroup | undefined) {
  const publications = entry?.publications ?? [];
  const publicationsByDid =
    entry?.publicationsByDid ?? new Map<string, number>();
  const topAuthorPublications = Math.max(0, ...publicationsByDid.values());
  publications.sort(
    (left, right) =>
      right.score - left.score ||
      (left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : 0),
  );
  return {
    authorCount: publicationsByDid.size,
    documentCount: entry?.documentCount ?? 0,
    publications,
    topAuthorShare:
      publications.length === 0
        ? 1
        : topAuthorPublications / publications.length,
  };
}

interface CarriedTagRow {
  topic_slug: string;
  tag: string;
  weight: number;
}

/**
 * A published topic's stored tags, filtered to those still in the vocabulary.
 *
 * The input to re-measuring a topic that no cluster re-derived. `topic_tags`
 * holds the full member list (not the 24-tag signature), and it is still
 * intact at this point in the sweep — the table is only rewritten inside the
 * final transaction.
 *
 * Tags that have fallen out of the vocabulary are dropped rather than counted,
 * so a topic assembled from tags the network has abandoned shrinks toward the
 * retention bar and eventually fails it. That is the path by which a topic
 * genuinely dies.
 */
async function selectCarryForwardTags(
  slugs: ReadonlyArray<string>,
): Promise<Map<string, Array<{ tag: string; weight: number }>>> {
  const byTopic = new Map<string, Array<{ tag: string; weight: number }>>();
  if (slugs.length === 0) return byTopic;

  // Slugs go over as one jsonb parameter: a JS array bound into a `sql`
  // template arrives as a single scalar and silently breaks array operators.
  const result = await db.execute(sql`
    SELECT tt.topic_slug, tt.tag, tt.weight::float8 AS weight
    FROM topic_tags tt
    JOIN jsonb_array_elements_text(${JSON.stringify(slugs)}::jsonb) AS w(slug)
      ON w.slug = tt.topic_slug
    JOIN discover_topic_counts dtc ON dtc.topic = tt.tag
    WHERE ${vocabularyWhere(sql`dtc`)}
    ORDER BY tt.weight DESC, tt.tag
  `);

  for (const row of executeRows<CarriedTagRow>(result)) {
    const entry = byTopic.get(row.topic_slug);
    const member = { tag: row.tag, weight: Number(row.weight) };
    if (entry) entry.push(member);
    else byTopic.set(row.topic_slug, [member]);
  }
  return byTopic;
}

/**
 * Match re-derived clusters onto existing topics so slugs (and therefore
 * URLs) survive the cluster shifting between sweeps.
 *
 * Greedy and one-to-one, largest cluster first: each candidate claims the
 * unclaimed topic its fingerprint overlaps most, provided the overlap
 * clears {@link IDENTITY_MATCH_SIMILARITY}. Everything else is a new topic.
 */
function matchIdentities(
  candidates: ReadonlyArray<{ key: string; signature: Array<string> }>,
  existing: ReadonlyArray<{ slug: string; signatureTags: Array<string> }>,
): Map<string, string> {
  const claimed = new Set<string>();
  const matches = new Map<string, string>();

  for (const candidate of candidates) {
    let bestSlug: string | null = null;
    let bestScore = 0;
    for (const topic of existing) {
      if (claimed.has(topic.slug)) continue;
      const score = tagSetSimilarity(candidate.signature, topic.signatureTags);
      if (score < IDENTITY_MATCH_SIMILARITY) continue;
      // Ties break on slug so the outcome never depends on row order.
      if (
        bestSlug === null ||
        score > bestScore ||
        (score === bestScore && topic.slug < bestSlug)
      ) {
        bestScore = score;
        bestSlug = topic.slug;
      }
    }
    if (bestSlug) {
      claimed.add(bestSlug);
      matches.set(candidate.key, bestSlug);
    }
  }

  return matches;
}

/**
 * Put semantic edge weights on the co-occurrence scale.
 *
 * The two signals are both cosines but of completely different things, and
 * their ranges do not overlap: a strong behavioural edge sits around 0.1–0.3,
 * while every semantic edge is above the 0.72 similarity floor by construction.
 * Mixed raw, the semantic edges win every top-N neighbour cut and the graph
 * stops being behavioural at all — measured, that fragmented 56 topics
 * into 35 by turning co-occurrence structure into noise.
 *
 * So similarity is mapped onto the *observed* spread of co-occurrence weights:
 * the floor becomes a median behavioural edge, a perfect 1.0 becomes a strong
 * (p90) one. A semantic edge can then argue as loudly as real evidence, never
 * louder, and the mapping re-derives itself as the corpus moves.
 */
function rescaleToCooccurrence(
  semantic: ReadonlyArray<{ a: string; b: string; weight: number }>,
  cooccurrence: ReadonlyArray<{ weight: number }>,
): Array<{ a: string; b: string; weight: number }> {
  if (semantic.length === 0 || cooccurrence.length === 0) return [];

  const weights = cooccurrence
    .map((edge) => edge.weight)
    .toSorted((a, b) => a - b);
  const at = (quantile: number) =>
    weights[
      Math.min(weights.length - 1, Math.floor(weights.length * quantile))
    ] ?? 0;
  const low = at(0.5);
  const high = at(0.9);

  const minSimilarity = Math.min(...semantic.map((edge) => edge.weight));
  const span = Math.max(1e-6, 1 - minSimilarity);

  return semantic.map((edge) => ({
    a: edge.a,
    b: edge.b,
    weight:
      low + ((edge.weight - minSimilarity) / span) * Math.max(0, high - low),
  }));
}

/** What the derivation found, before naming or persistence. */
export interface TopicDerivation {
  candidates: Array<Candidate>;
  tags: number;
  edges: number;
  /** Extra edges contributed by embeddings; zero when the signal is off. */
  semanticEdges: number;
  clusters: number;
  droppedByTags: number;
  droppedByPublications: number;
  droppedByAuthors: number;
  droppedByConcentration: number;
  /** Cleared the bar but duplicated a stronger cluster; see `./topic-dedupe`. */
  droppedAsDuplicates: number;
  /**
   * Signatures of the clusters that never reached the membership query because
   * they were too small. Carried purely so the inspection script can show what
   * the tag bar is excluding — the sweep itself ignores this.
   */
  belowTagBar: Array<Array<string>>;
}

/** The graph and its clusters, before any membership is resolved. */
interface ClusterDerivation {
  /** Clusters big enough to be worth a membership query, most tags first. */
  sized: Array<{ key: string; tags: Array<{ tag: string; weight: number }> }>;
  tags: number;
  edges: number;
  semanticEdges: number;
  clusters: number;
  /** Clusters too short for any rule to admit, so never measured. */
  belowTagBar: Array<Array<string>>;
}

/**
 * Build the co-occurrence graph and cluster it.
 *
 * Stops short of resolving memberships, because that query costs ~32s
 * regardless of how many clusters are in the mapping — the price is the
 * whole-corpus scan, not the cluster count — so the sweep must run it exactly
 * once, with everything it will ever need in the same call. See
 * {@link resolveCandidates}.
 */
async function deriveClusters(): Promise<ClusterDerivation> {
  const edgeRows = await selectEdges();
  const edges: Array<{ a: string; b: string; weight: number }> = edgeRows.map(
    (row) => ({
      a: row.t1,
      b: row.t2,
      weight: cosineWeight(row.co, row.n1, row.n2),
    }),
  );

  const tagCount = new Set(edgeRows.flatMap((row) => [row.t1, row.t2])).size;

  // Additive only: semantic edges join subjects whose publishers split (see
  // `./tag-embeddings`), and never remove or reweight a behavioural edge.
  let semanticEdges = 0;
  if (isTagEmbeddingEnabled()) {
    try {
      const vocabulary = [
        ...new Set(edgeRows.flatMap((row) => [row.t1, row.t2])),
      ].toSorted();
      const semantic = await semanticTagEdges(vocabulary);
      semanticEdges = semantic.length;
      edges.push(...rescaleToCooccurrence(semantic, edges));
    } catch {
      // A model that will not load must not take the sweep with it; the graph
      // is still complete without semantic edges, just more fragmented.
    }
  }

  const clusters = clusterTags(edges);

  // Only clusters that could clear a tag bar are worth resolving memberships
  // for — that query is the expensive one. The cut is at the lowest floor any
  // rule below could apply: the *retention* floor, so a published topic that
  // has shrunk still reaches the hysteresis test rather than vanishing here,
  // or the reach waiver's absolute floor when that is lower still.
  const resolveMinTags = Math.min(
    Math.floor(MIN_CLUSTER_TAGS * RETENTION_FACTOR),
    ABSOLUTE_MIN_CLUSTER_TAGS,
  );
  const sized = clusters
    .filter((cluster) => cluster.length >= resolveMinTags)
    .map((cluster, index) => ({ key: String(index), tags: cluster }));
  // Too short for any rule to admit, so never measured. Clusters between this
  // and MIN_CLUSTER_TAGS are still live candidates via the reach waiver, and
  // are counted as tag rejections in `resolveCandidates` only if it declines
  // them — otherwise the dropped-by reasons would exceed the rejections.
  const belowTagBar = clusters
    .filter((cluster) => cluster.length < resolveMinTags)
    .map((cluster) => cluster.map((member) => member.tag));

  return {
    belowTagBar,
    clusters: clusters.length,
    edges: edges.length,
    semanticEdges,
    sized,
    tags: tagCount,
  };
}

/** What {@link resolveCandidates} found once memberships were known. */
interface ResolvedCandidates {
  candidates: Array<Candidate>;
  /** Memberships for the carried-forward clusters passed alongside. */
  carriedGroups: Map<string, MembershipGroup>;
  /** Feed overlap between every measured cluster pair; see `selectMemberships`. */
  sharedDocuments: Map<string, number>;
  droppedByTags: number;
  droppedByPublications: number;
  droppedByAuthors: number;
  droppedByConcentration: number;
}

/**
 * Resolve memberships and apply the entry bar.
 *
 * `carried` rides along in the same query rather than getting its own. The
 * membership query's cost is the corpus scan, so a second call to re-measure a
 * handful of carried topics would double the sweep's database time for work
 * that fits in the first call's mapping for free.
 */
async function resolveCandidates(
  sized: ReadonlyArray<{
    key: string;
    tags: Array<{ tag: string; weight: number }>;
  }>,
  carried: ReadonlyArray<{
    key: string;
    tags: Array<{ tag: string; weight: number }>;
  }>,
): Promise<ResolvedCandidates> {
  const measured = await selectMemberships([...sized, ...carried]);
  const groups = groupMemberships(measured.rows);
  const carriedGroups = new Map(
    carried.map((cluster) => [
      cluster.key,
      groups.get(cluster.key) ?? {
        documentCount: 0,
        publications: [],
        publicationsByDid: new Map<string, number>(),
      },
    ]),
  );

  let droppedByTags = 0;
  let droppedByPublications = 0;
  let droppedByAuthors = 0;
  let droppedByConcentration = 0;

  const candidates: Array<Candidate> = sized.map((cluster) => {
    const { authorCount, documentCount, publications, topAuthorShare } =
      membershipShape(groups.get(cluster.key));

    const shape = {
      authorCount,
      publicationCount: publications.length,
      tagCount: cluster.tags.length,
      topAuthorShare,
    };
    const published = clearsEntryBar(shape, ENTRY_BAR);

    // Attribute each rejection to its first failing condition, so the reasons
    // sum to the rejections rather than double-counting.
    if (!published) {
      const enoughTags =
        shape.tagCount >= MIN_CLUSTER_TAGS ||
        (shape.tagCount >= ABSOLUTE_MIN_CLUSTER_TAGS &&
          authorCount >= REACH_WAIVER_AUTHORS);
      if (!enoughTags) droppedByTags++;
      else if (publications.length < MIN_CLUSTER_PUBLICATIONS) {
        droppedByPublications++;
      } else if (authorCount < MIN_CLUSTER_AUTHORS) droppedByAuthors++;
      else droppedByConcentration++;
    }

    return {
      key: cluster.key,
      tags: cluster.tags,
      signature: cluster.tags
        .slice(0, SIGNATURE_SIZE)
        .map((member) => member.tag),
      publications,
      authorCount,
      topAuthorShare,
      documentCount,
      published,
    } satisfies Candidate;
  });

  return {
    candidates,
    carriedGroups,
    sharedDocuments: measured.sharedDocuments,
    droppedByAuthors,
    droppedByConcentration,
    droppedByPublications,
    droppedByTags,
  };
}

/**
 * Everything up to (but not including) naming and persistence: build the graph,
 * cluster it, resolve memberships, apply the quality bar.
 *
 * Split out so it can be run read-only — `scripts/derive-topics.ts` uses it to
 * check cluster quality and the bar against real data without writing. Carries
 * nothing forward: that is a property of what is already published, which a
 * read-only inspection of the derivation has no business asserting.
 */
export async function deriveTopics(): Promise<TopicDerivation> {
  const derivation = await deriveClusters();
  const resolved = await resolveCandidates(derivation.sized, []);

  // Nothing is established in a read-only look, so this is the dedupe the
  // sweep would run on a fresh table. Name collisions are not checked: they
  // need the naming model, which this never calls.
  const absorbed = dedupeTopics(
    resolved.candidates
      .filter((candidate) => candidate.published)
      .map((candidate) => dedupeInput(candidate, candidate.key, false)),
    resolved.sharedDocuments,
    DEDUPE_THRESHOLDS,
  );
  const candidates = resolved.candidates.map((candidate) => {
    const duplicateOf = absorbed.get(candidate.key);
    return duplicateOf
      ? { ...candidate, duplicateOf, published: false }
      : candidate;
  });

  return {
    belowTagBar: derivation.belowTagBar,
    candidates,
    clusters: derivation.clusters,
    droppedAsDuplicates: absorbed.size,
    droppedByAuthors: resolved.droppedByAuthors,
    droppedByConcentration: resolved.droppedByConcentration,
    droppedByPublications: resolved.droppedByPublications,
    droppedByTags: resolved.droppedByTags + derivation.belowTagBar.length,
    edges: derivation.edges,
    semanticEdges: derivation.semanticEdges,
    tags: derivation.tags,
  };
}

/**
 * A candidate as the dedupe pass sees it. `key` is the key the membership
 * query measured it under, which is what its overlap figures are keyed by.
 */
function dedupeInput(
  candidate: Candidate,
  key: string,
  established: boolean,
): DedupeTopic {
  return {
    authorCount: candidate.authorCount,
    documentCount: candidate.documentCount,
    established,
    key,
    tags: candidate.tags.map((member) => member.tag),
  };
}

/** A published topic re-measured on its own tags after losing its cluster. */
interface CarriedTopic {
  slug: string;
  candidate: Candidate;
}

/**
 * The published topics no cluster claimed, with the tags they still have.
 *
 * These go into the membership query alongside the fresh clusters so both are
 * measured in one pass; {@link keepCarriedTopics} decides afterwards which of
 * them survive. Splitting the decision in two is what keeps the sweep to a
 * single membership query — the absorption test needs to know which fresh
 * clusters published, and that is not known until memberships come back.
 *
 * Before any of this existed, losing your cluster *was* dying: a topic survived
 * only if some newly derived cluster resembled it at
 * {@link IDENTITY_MATCH_SIMILARITY}. But clustering is not stable — label
 * propagation reshuffles as the corpus moves — so a topic could be taken off
 * the site while every one of its tags was still live and its membership
 * intact. See `shouldCarryForward` for the case that prompted this.
 */
async function carryForwardCandidates(
  existing: ReadonlyArray<{ slug: string; published: boolean }>,
  matches: ReadonlyMap<string, string>,
): Promise<
  Array<{ key: string; tags: Array<{ tag: string; weight: number }> }>
> {
  const claimed = new Set(matches.values());
  const unclaimed = existing
    .filter((topic) => topic.published && !claimed.has(topic.slug))
    .map((topic) => topic.slug);
  if (unclaimed.length === 0) return [];

  // Keyed by slug rather than index, so these cannot collide with the fresh
  // clusters' keys in the shared membership query.
  const tagsBySlug = await selectCarryForwardTags(unclaimed);
  return unclaimed
    .filter((slug) => (tagsBySlug.get(slug) ?? []).length > 0)
    .map((slug) => ({ key: slug, tags: tagsBySlug.get(slug) ?? [] }));
}

/**
 * Of the topics measured alongside the sweep, the ones still standing.
 *
 * A carried topic is judged on exactly the same four measurements as anything
 * else, at the retention bar it has already earned by being published. It
 * keeps its name: it did not re-derive, so there is no new fingerprint for the
 * namer to react to, and renaming a topic merely because it aged would churn
 * the one thing readers recognise it by.
 */
function keepCarriedTopics(
  carriedClusters: ReadonlyArray<{
    key: string;
    tags: Array<{ tag: string; weight: number }>;
  }>,
  carriedGroups: ReadonlyMap<string, MembershipGroup>,
  candidates: ReadonlyArray<Candidate>,
): Array<CarriedTopic> {
  const publishedClusters = candidates
    .filter((candidate) => candidate.published)
    .map((candidate) => candidate.tags.map((member) => member.tag));

  const carried: Array<CarriedTopic> = [];
  for (const cluster of carriedClusters) {
    const tags = cluster.tags;
    if (
      !shouldCarryForward(
        tags.map((member) => member.tag),
        publishedClusters,
        CARRY_FORWARD_MAX_COVERAGE,
      )
    ) {
      continue;
    }

    const { authorCount, documentCount, publications, topAuthorShare } =
      membershipShape(carriedGroups.get(cluster.key));

    // Failing here is the topic genuinely dying. It is left out of `resolved`
    // entirely, so it takes the ordinary unpublish-and-supersede path below.
    if (
      !clearsRetentionBar(
        {
          authorCount,
          publicationCount: publications.length,
          tagCount: tags.length,
          topAuthorShare,
        },
        RETENTION_BAR,
      )
    ) {
      continue;
    }

    carried.push({
      slug: cluster.key,
      candidate: {
        authorCount,
        documentCount,
        key: `carry:${cluster.key}`,
        published: true,
        publications,
        signature: tags.slice(0, SIGNATURE_SIZE).map((member) => member.tag),
        tags,
        topAuthorShare,
      },
    });
  }
  return carried;
}

export async function recomputeTopics(): Promise<TopicsRecomputeSummary> {
  const derivation = await deriveClusters();

  const existing = await db
    .select({
      slug: topics.slug,
      name: topics.name,
      description: topics.description,
      signatureTags: topics.signatureTags,
      nameModel: topics.nameModel,
      namedAt: topics.namedAt,
      published: topics.published,
      supersededBy: topics.supersededBy,
    })
    .from(topics);
  const existingBySlug = new Map(existing.map((row) => [row.slug, row]));

  // Identity is matched on signatures alone, so it can run before the
  // membership query — which is what lets the topics that lost their cluster
  // ride along in that one query instead of paying for a second.
  const matches = matchIdentities(
    derivation.sized.map((cluster) => ({
      key: cluster.key,
      signature: cluster.tags
        .slice(0, SIGNATURE_SIZE)
        .map((member) => member.tag),
    })),
    existing,
  );
  const carriedClusters = await carryForwardCandidates(existing, matches);

  const resolvedCandidates = await resolveCandidates(
    derivation.sized,
    carriedClusters,
  );
  const { candidates } = resolvedCandidates;
  const carried = keepCarriedTopics(
    carriedClusters,
    resolvedCandidates.carriedGroups,
    candidates,
  );

  // Whether each fresh cluster would publish, before any naming. Hysteresis: a
  // topic that has already been published keeps its place while it still
  // clears the retention bar, so a marginal sweep does not take a live URL off
  // the site. See RETENTION_FACTOR.
  const priorOf = (candidate: Candidate) => {
    const slug = matches.get(candidate.key);
    return slug ? existingBySlug.get(slug) : undefined;
  };
  const clearsBar = new Map(
    candidates.map((candidate) => [
      candidate.key,
      candidate.published ||
        (priorOf(candidate)?.published === true &&
          clearsRetentionBar(
            {
              tagCount: candidate.tags.length,
              publicationCount: candidate.publications.length,
              authorCount: candidate.authorCount,
              topAuthorShare: candidate.topAuthorShare,
            },
            RETENTION_BAR,
          )),
    ]),
  );

  // Collapse duplicates across everything that would publish — fresh clusters
  // and carried topics alike, since the carried ones are where duplicates come
  // from. Keyed by the key each was measured under (a fresh cluster's index, a
  // carried topic's slug), which is what the overlap figures use. This runs
  // before naming so that nothing about to be merged away is sent to the
  // model.
  const absorbedByOverlap = dedupeTopics(
    [
      ...candidates
        .filter((candidate) => clearsBar.get(candidate.key))
        .map((candidate) =>
          dedupeInput(
            candidate,
            candidate.key,
            priorOf(candidate)?.published === true,
          ),
        ),
      ...carried.map(({ slug, candidate }) =>
        dedupeInput(candidate, slug, true),
      ),
    ],
    resolvedCandidates.sharedDocuments,
    DEDUPE_THRESHOLDS,
  );
  const survives = (measureKey: string, candidate: Candidate) =>
    clearsBar.get(candidate.key) === true && !absorbedByOverlap.has(measureKey);

  // Name only what will publish and needs it: a brand-new cluster, one whose
  // fingerprint drifted far enough that its old name may no longer fit, or one
  // still carrying the deterministic fallback name from a sweep that ran
  // without naming. A cluster below the bar keeps the fallback name until it
  // publishes, and is named then (the `nameModel` check below).
  const namingConfigured = isTopicNamingConfigured();
  const needsNaming = candidates.filter((candidate) => {
    if (!survives(candidate.key, candidate)) return false;
    const prior = priorOf(candidate);
    if (!prior) return true;
    if (namingConfigured && !prior.nameModel) return true;
    return (
      tagSetSimilarity(candidate.signature, prior.signatureTags) <
      RENAME_SIMILARITY
    );
  });

  const namings = await nameTopics(
    needsNaming.map((candidate) => candidate.signature),
  );
  const namingByKey = new Map(
    needsNaming.map((candidate, index) => [
      candidate.key,
      namings[index] ?? fallbackTopicName(candidate.signature),
    ]),
  );

  // Assign slugs. Existing topics keep theirs; new ones mint from the name
  // and must not collide with any slug already in the table.
  const takenSlugs = new Set(existing.map((row) => row.slug));
  const resolved = candidates.map((candidate) => {
    const matchedSlug = matches.get(candidate.key);
    const prior = priorOf(candidate);
    const naming = namingByKey.get(candidate.key);
    const name =
      naming?.name ??
      prior?.name ??
      fallbackTopicName(candidate.signature).name;
    const description = naming
      ? naming.description
      : (prior?.description ?? null);
    const nameModel = naming ? naming.model : (prior?.nameModel ?? null);
    const namedAt = naming ? new Date() : (prior?.namedAt ?? null);

    const slug =
      matchedSlug ?? topicSlug(name, candidate.signature.join(" "), takenSlugs);
    takenSlugs.add(slug);

    return {
      candidate,
      established: prior?.published === true,
      measureKey: candidate.key,
      published: survives(candidate.key, candidate),
      slug,
      name,
      description,
      nameModel,
      namedAt,
    };
  });

  // Carried topics keep everything the sweep did not re-derive — name,
  // description, and the namer that wrote them. One absorbed by a duplicate is
  // simply not written: its row stays as it is, the unpublish below takes it
  // off the site, and the redirect points it at what absorbed it.
  for (const { slug, candidate } of carried) {
    if (absorbedByOverlap.has(slug)) continue;
    const prior = existingBySlug.get(slug);
    resolved.push({
      candidate,
      established: true,
      measureKey: slug,
      published: true,
      slug,
      name: prior?.name ?? fallbackTopicName(candidate.signature).name,
      description: prior?.description ?? null,
      nameModel: prior?.nameModel ?? null,
      namedAt: prior?.namedAt ?? null,
    });
  }

  // Same-name topics read as duplicates however their tags differ; see
  // `dedupeByName`. Run once names are final, over what is still published.
  const absorbedByName = dedupeByName(
    resolved
      .filter((row) => row.published)
      .map((row) => ({
        ...dedupeInput(row.candidate, row.slug, row.established),
        name: row.name,
      })),
    DEDUPE_THRESHOLDS.establishedAdvantage,
  );
  for (const row of resolved) {
    if (absorbedByName.has(row.slug)) row.published = false;
  }

  const publishedSlugs = resolved
    .filter((row) => row.published)
    .map((row) => row.slug);
  const successors = findSuccessors(
    resolved.map((row) => ({
      slug: row.slug,
      published: row.published,
      signature: row.candidate.signature,
    })),
    existing,
    SUPERSEDE_SIMILARITY,
  );

  // Overlap and dedupe results are keyed by measurement key (a fresh cluster's
  // index, a carried topic's slug); redirects are written by slug.
  const slugByMeasureKey = new Map(
    resolved.map((row) => [row.measureKey, row.slug]),
  );
  const slugOfKey = (key: string) =>
    slugByMeasureKey.get(key) ?? (existingBySlug.has(key) ? key : undefined);

  const absorbedInto = new Map(absorbedByName);
  for (const [measureKey, survivorKey] of absorbedByOverlap) {
    const absorbedSlug = slugOfKey(measureKey);
    const survivorSlug = slugByMeasureKey.get(survivorKey);
    if (absorbedSlug && survivorSlug) {
      absorbedInto.set(absorbedSlug, survivorSlug);
    }
  }
  const sharedBySlug: Array<[string, string, number]> = [];
  for (const [key, shared] of resolvedCandidates.sharedDocuments) {
    const [leftKey = "", rightKey = ""] = key.split("\u0000");
    const left = slugOfKey(leftKey);
    const right = slugOfKey(rightKey);
    if (left && right) sharedBySlug.push([left, right, shared]);
  }
  refineSuccessors(successors, {
    absorbedInto,
    previous: new Map(existing.map((row) => [row.slug, row.supersededBy])),
    published: new Set(publishedSlugs),
    sharedDocuments: sharedBySlug,
  });

  await db.transaction(async (tx) => {
    // One statement rather than a loop: the ingest worker and the database sit
    // in different regions, so a per-topic round trip would dominate the
    // pass's wall clock.
    for (const batch of chunk(resolved, INSERT_CHUNK)) {
      await tx
        .insert(topics)
        .values(
          batch.map((row) => ({
            slug: row.slug,
            name: row.name,
            description: row.description,
            signatureTags: row.candidate.signature,
            tagCount: row.candidate.tags.length,
            publicationCount: row.candidate.publications.length,
            authorCount: row.candidate.authorCount,
            documentCount: row.candidate.documentCount,
            // Distinct writers, not publications: what makes a topic worth
            // showing is how many people are in it. The Discover rail rotates
            // over a wider pool on top of this, so a fixed ranking here does
            // not mean a fixed rail.
            score: row.candidate.authorCount,
            published: row.published,
            nameModel: row.nameModel,
            namedAt: row.namedAt,
          })),
        )
        .onConflictDoUpdate({
          target: topics.slug,
          set: {
            name: sql`excluded.name`,
            description: sql`excluded.description`,
            signatureTags: sql`excluded.signature_tags`,
            tagCount: sql`excluded.tag_count`,
            publicationCount: sql`excluded.publication_count`,
            authorCount: sql`excluded.author_count`,
            documentCount: sql`excluded.document_count`,
            score: sql`excluded.score`,
            published: sql`excluded.published`,
            // A published topic redirects nowhere; a pointer left from when it
            // was dark is stale (and read as a cycle by anyone inspecting the
            // table). If it goes dark again the sweep points it afresh.
            supersededBy: sql`CASE WHEN excluded.published THEN NULL ELSE ${topics.supersededBy} END`,
            nameModel: sql`excluded.name_model`,
            namedAt: sql`excluded.named_at`,
            updatedAt: sql`now()`,
          },
        });
    }

    // Anything not published this sweep is hidden rather than deleted, so a
    // topic that dips below the bar and comes back keeps its URL.
    await tx
      .update(topics)
      .set({ published: false, updatedAt: new Date() })
      .where(
        publishedSlugs.length === 0
          ? eq(topics.published, true)
          : and(
              eq(topics.published, true),
              notInArray(topics.slug, publishedSlugs),
            ),
      );

    // Point every unpublished topic at its closest surviving neighbour, so its
    // URL redirects instead of 404ing. Recomputed each sweep rather than
    // written once: the successor may itself be unpublished later, and pointing
    // at whatever is closest *today* keeps the chain short.
    //
    // One statement, not one per topic: this covers every unpublished row
    // (thousands), and at the ~230ms region round trip a per-row loop was
    // most of the sweep's wall clock. Rows whose target did not change are
    // left alone.
    if (successors.size > 0) {
      const pointers = [...successors].map(([slug, target]) => ({
        slug,
        target,
      }));
      await tx.execute(sql`
        UPDATE topics t
        SET superseded_by = v.target, updated_at = now()
        FROM jsonb_to_recordset(${JSON.stringify(pointers)}::jsonb)
          AS v(slug text, target text)
        WHERE t.slug = v.slug
          AND t.superseded_by IS DISTINCT FROM v.target
      `);
    }

    // Tags and memberships are stored for published topics only — the
    // read path never asks for them otherwise, and the below-bar tail is a few
    // hundred clusters wide.
    await tx.execute(sql`DELETE FROM topic_tags`);
    await tx.execute(sql`DELETE FROM topic_publications`);

    const tagValues = resolved
      .filter((row) => row.published)
      .flatMap((row) =>
        row.candidate.tags.map((member) => ({
          topicSlug: row.slug,
          tag: member.tag,
          weight: member.weight,
        })),
      );
    for (const batch of chunk(tagValues, INSERT_CHUNK)) {
      await tx.insert(topicTags).values(batch);
    }

    const publicationValues = resolved
      .filter((row) => row.published)
      .flatMap((row) =>
        row.candidate.publications.map((publication) => ({
          topicSlug: row.slug,
          publicationUri: publication.uri,
          score: publication.score,
          matchedTagCount: publication.matchedTagCount,
        })),
      );
    for (const batch of chunk(publicationValues, INSERT_CHUNK)) {
      await tx.insert(topicPublications).values(batch);
    }
  });

  const summary: TopicsRecomputeSummary = {
    tags: derivation.tags,
    edges: derivation.edges,
    semanticEdges: derivation.semanticEdges,
    clusters: derivation.clusters,
    published: publishedSlugs.length,
    droppedByTags:
      resolvedCandidates.droppedByTags + derivation.belowTagBar.length,
    droppedByPublications: resolvedCandidates.droppedByPublications,
    droppedByAuthors: resolvedCandidates.droppedByAuthors,
    droppedByConcentration: resolvedCandidates.droppedByConcentration,
    droppedAsDuplicates: absorbedByOverlap.size,
    droppedAsDuplicateNames: absorbedByName.size,
    named: needsNaming.length,
    // Carried topics still standing, not ones measured and then absorbed.
    carriedForward: carried.filter(({ slug }) => !absorbedByOverlap.has(slug))
      .length,
  };
  logEvent("ingest.recomputeTopics", { ...summary });
  return summary;
}
