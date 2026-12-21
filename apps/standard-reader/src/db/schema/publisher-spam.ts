import {
  boolean,
  doublePrecision,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Accounts judged for spam: marketing written to rank in search or win
 * customers, posted here for the backlink. Filled by `recomputePublisherSpam`;
 * the question asked and the thresholds are in `#/server/spam/judge`, and
 * `#/server/reader/spam-filters` is what hides the flagged ones.
 *
 * One row per *judged* account, not per spammer, so the sweep knows who it has
 * already asked about. An account with no row is shown.
 *
 * Keyed by account rather than publication because that is how spam arrives:
 * one account, several publications, or none (loose documents).
 */
export const publisherSpam = pgTable("publisher_spam", {
  did: text("did").primaryKey(),
  spam: boolean("spam").notNull(),
  /**
   * `jev` (the classifier) or `manual` (set by hand, either way; the sweep
   * never re-judges these, so it is how a wrong guess is overruled for good).
   */
  source: text("source").notNull(),
  /** 0-1, that the posts are mainly advertising. NULL on a `manual` row. */
  spamProbability: doublePrecision("spam_probability"),
  /** 0-1, that the account is a marketer rather than a writer, newsroom, project… */
  promotionProbability: doublePrecision("promotion_probability"),
  /** How many posts the verdict was based on. A thin sample is re-judged sooner. */
  postsJudged: integer("posts_judged").notNull().default(0),
  checkedAt: timestamp("checked_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type PublisherSpam = typeof publisherSpam.$inferSelect;
export type NewPublisherSpam = typeof publisherSpam.$inferInsert;
