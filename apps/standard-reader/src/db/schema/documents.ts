import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import { tsvector } from "./_shared.ts";

/**
 * `site.standard.document` records — a published article / blog post.
 *
 * Keyed by the record's AT-URI. Required lexicon fields: `site`, `title`,
 * `publishedAt`. A document's `site` may point at a publication record
 * (`at://…/site.standard.publication/…`) or, for "loose" documents, at an
 * `https://` URL with no publication record — so `publicationUri` is nullable.
 */
export const documents = pgTable(
  "documents",
  {
    /** AT-URI of the document record. */
    uri: text("uri").primaryKey(),
    cid: text("cid"),
    /** DID of the authoring repo. */
    did: text("did").notNull(),
    rkey: text("rkey").notNull(),

    /** Document title (required). */
    title: text("title").notNull(),
    /** Raw `site` value from the record (at:// publication OR https:// site). */
    siteUri: text("site_uri").notNull(),
    /** Resolved publication AT-URI, when `site` references / matches a known
     * publication. Null for loose documents or not-yet-indexed publications. */
    publicationUri: text("publication_uri"),
    /** Path component (leading slash). Combined with the publication/site URL
     * to build the canonical URL. */
    path: text("path"),
    /** Fully-resolved canonical URL (publication.url + path), when known. */
    canonicalUrl: text("canonical_url"),

    /** Short excerpt / description. */
    description: text("description"),
    /** Plaintext for full-text search: record textContent + extracted blocks. */
    textContent: text("text_content"),
    /** Raw `content` union object as stored in the record. */
    contentJson: jsonb("content_json"),
    /** `$type` of the content union entry (e.g. the markdown content lexicon). */
    contentFormat: text("content_format"),
    /** Standard Reader collection manifest from `app.standard-reader.collection`
     * (indexed from the sidecar at the same rkey as this document). Null for
     * ordinary documents; its presence marks a doc as a collection. */
    collectionJson: jsonb("collection_json"),
    /** App-derived: whether the reader can render an in-app body for this doc.
     * False for "external" posts (plain text / bsky-anchored / no structured
     * content) — feed cards link those straight out to the publication site in
     * a new tab instead of routing through `/a/$did/$rkey`. Defaults to `true`
     * so un-backfilled rows keep the prior in-app routing until recomputed. */
    hasRenderableBody: boolean("has_renderable_body").notNull().default(true),

    /** App-derived: how many images this document's body renders, in reading
     * order (see `#/lib/document/images`). The comic reader flattens a serial
     * publication's documents into one continuous page list, and absolute page
     * numbering needs each document's length *without* loading every body — this
     * is that number. NULL means "not derived yet"; the comic spine fills it on
     * demand and persists it. */
    bodyImageCount: integer("body_image_count"),

    /** `coverImage` blob (the hero/thumbnail). Raw ref (CID); the browser URL
     *  is derived at read time via `cdnImageUrl(did, cid)` — see api-shapes.ts. */
    coverImageCid: text("cover_image_cid"),
    coverImageMime: text("cover_image_mime"),

    /** Free-form tags from the record. */
    tags: text("tags").array(),

    /** App-derived: featured for the masthead lead. Lexicon has no featured
     * flag, so this is set by our derivation/editorial logic. */
    featured: boolean("featured").notNull().default(false),

    /** App-derived: Constellation Bluesky backlink count (precomputed). */
    backlinkCount: integer("backlink_count").notNull().default(0),
    /** Previous backlink count snapshot for velocity delta. */
    backlinkCountPrev: integer("backlink_count_prev").notNull().default(0),
    backlinkSyncedAt: timestamp("backlink_synced_at", { withTimezone: true }),

    /** App-derived: precomputed trending score (recompute cron). */
    trendingScore: doublePrecision("trending_score").notNull().default(0),
    trendingRecomputedAt: timestamp("trending_recomputed_at", {
      withTimezone: true,
    }),

    /** App-derived: distinct recommenders (excl. self) at last trending recompute. */
    distinctRecommenderCount: integer("distinct_recommender_count")
      .notNull()
      .default(0),

    /** `bskyPostRef` strongRef (off-platform comments anchor). */
    bskyPostUri: text("bsky_post_uri"),
    bskyPostCid: text("bsky_post_cid"),

    /** Record timestamps. */
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    recordUpdatedAt: timestamp("record_updated_at", { withTimezone: true }),

    deleted: boolean("deleted").notNull().default(false),

    /** Generated full-text search vector over title, description, tags, and body
     * text. Tags are folded in (weight B) so a search for a tag word — or a
     * `#hashtag`, since `websearch_to_tsquery` strips the leading `#` — surfaces
     * documents carrying that tag, served by the existing `documents_search_idx`
     * GIN index. */
    searchVector: tsvector("search_vector").generatedAlwaysAs(
      (): ReturnType<typeof sql> =>
        sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(description, '')), 'B') || setweight(to_tsvector('english', coalesce(immutable_array_to_string(tags), '')), 'B') || setweight(to_tsvector('english', coalesce(text_content, '')), 'C')`,
    ),

    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("documents_did_idx").on(table.did),
    // Follow-feed's authored-by-followed-user branch: newest-first within an
    // author's documents (`did IN (…followed)` ordered by published_at). NULLS
    // LAST + `deleted = false` match the feed query's ORDER BY and predicate.
    index("documents_did_published_idx")
      .on(table.did, sql`${table.publishedAt} desc nulls last`)
      .where(sql`deleted = false`),
    // Feed / "more from publication": newest-first within a publication.
    index("documents_publication_published_idx").on(
      table.publicationUri,
      table.publishedAt.desc(),
    ),
    // Global Latest feed, newest first.
    index("documents_published_idx").on(table.publishedAt.desc()),
    // Featured-lead lookups.
    index("documents_featured_idx").on(
      table.featured,
      table.publishedAt.desc(),
    ),
    index("documents_site_idx").on(table.siteUri),
    index("documents_search_idx").using("gin", table.searchVector),
    index("documents_trending_idx").on(table.trendingScore.desc()),
    // Trending's top-k: `ORDER BY trending_score DESC NULLS LAST, published_at
    // DESC NULLS LAST LIMIT k` (`trendingOrder` in `#/server/reader/queries`).
    // Only a few dozen documents carry a score at any time, so the walk is the
    // scored head and then the newest unscored rows — without the second key
    // an unfloored query read and disk-sorted the whole 4-day window instead.
    index("documents_trending_published_idx")
      .on(
        sql`${table.trendingScore} desc nulls last`,
        sql`${table.publishedAt} desc nulls last`,
      )
      .where(sql`deleted = false`),
    // Extension page-URL resolution: lookup live documents by canonical URL.
    index("documents_canonical_url_idx")
      .on(table.canonicalUrl)
      .where(sql`deleted = false`),
    // URL-shaped article searches match `canonical_url ILIKE '%host/path%'`; a
    // trigram index serves that leading-wildcard match (the btree above can't).
    index("documents_canonical_url_trgm_idx").using(
      "gin",
      table.canonicalUrl.op("gin_trgm_ops"),
    ),
  ],
);

/**
 * Document contributors (`site.standard.document#contributor[]`). One row per
 * (document, DID) so we can join to `profiles` for bylines.
 */
export const documentContributors = pgTable(
  "document_contributors",
  {
    documentUri: text("document_uri")
      .notNull()
      .references(() => documents.uri, { onDelete: "cascade" }),
    /** Contributor DID (also materialized as a profile row). */
    did: text("did").notNull(),
    /** Optional role label (e.g. "author", "editor"). */
    role: text("role"),
    /** Snapshot of the display name embedded in the record. */
    displayName: text("display_name"),
  },
  (table) => [
    primaryKey({ columns: [table.documentUri, table.did] }),
    index("document_contributors_did_idx").on(table.did),
  ],
);

/**
 * App-derived: the language each document is written in. Backs the reader's
 * "Languages" feed preference.
 *
 * `site.standard.document` has no language field — nothing in the lexicon
 * records one — so this is detected from the indexed text by
 * `#/server/lang/detect`, never read off the record.
 *
 * A table of its own rather than columns on `documents` on purpose. The
 * columns would have to be indexed (the filter and both work queues read
 * them), and changing an indexed column defeats Postgres's HOT update: every
 * tag written would rewrite the whole `documents` row — including recomputing
 * the stored `search_vector` from the full body — plus an entry in every one
 * of its seventeen indexes. Tagging the existing corpus that way ran at ~20
 * documents a second against prod (days, and a 14 GB table rewritten). Here a
 * tag is one narrow insert.
 *
 * No row means detection has never looked at the document. A row with a NULL
 * `lang` means it looked and had no answer — too little prose, or a language
 * outside the vocabulary — and, like no row, is **never filtered out**: a
 * language filter narrows by positive evidence only (see
 * `#/server/reader/language-filters`).
 */
export const documentLanguages = pgTable(
  "document_languages",
  {
    documentUri: text("document_uri")
      .primaryKey()
      .references(() => documents.uri, { onDelete: "cascade" }),
    /**
     * BCP-47 primary subtag from the closed vocabulary in
     * `#/lib/content-language`, or NULL when the detector had no answer (or
     * the row is `pending`).
     */
    lang: text("lang"),
    /**
     * 0–1, the deciding model's probability for its pick (see {@link source}).
     * Not used to filter — a row is either tagged or it isn't — but kept so a
     * bad threshold is diagnosable after the fact rather than only in the
     * abstract.
     */
    confidence: doublePrecision("confidence"),
    /**
     * Who settled {@link lang}: `glotlid`, `glotlid-unsure` (waiting on the Jev
     * tiebreak the hourly sweep runs), `jev`, or `pending` — written by a
     * process without the model loaded (the web server indexing on demand) for
     * the ingest worker's sweep to detect. NULL when there was too little prose
     * to ask a model. See `LanguageSource` in `#/server/lang/detect`.
     */
    source: text("source"),
    /** When detection last ran. NULL while `pending`. */
    detectedAt: timestamp("detected_at", { withTimezone: true }),
  },
  (table) => [
    // The two work queues. Partial, so each only ever holds the rows still
    // waiting — in steady state, almost none.
    index("document_languages_pending_idx")
      .on(table.documentUri)
      .where(sql`source = 'pending'`),
    index("document_languages_tiebreak_idx")
      .on(table.documentUri)
      .where(sql`source = 'glotlid-unsure'`),
  ],
);

export type Document = typeof documents.$inferSelect;
export type NewDocument = typeof documents.$inferInsert;
export type DocumentContributor = typeof documentContributors.$inferSelect;
export type NewDocumentContributor = typeof documentContributors.$inferInsert;
export type DocumentLanguage = typeof documentLanguages.$inferSelect;
export type NewDocumentLanguage = typeof documentLanguages.$inferInsert;
