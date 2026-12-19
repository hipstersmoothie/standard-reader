import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Publishers kept off Trending and the signed-out app because what they publish
 * is adult content. Rebuilt hourly by `recomputeAdultPublishers`; the rules are
 * in `#/lib/adult-content`.
 *
 * A table rather than a column on `publications` because a subject can be an
 * account too: a spammer with five publications, or with none (loose
 * documents), is one row here.
 */
export const adultPublishers = pgTable("adult_publishers", {
  /** An account DID, or the AT-URI of a single publication. */
  subject: text("subject").primaryKey(),
  /**
   * False only on a `manual` row, where it means "looked at, not adult" — the
   * way to overrule a wrong guess without the next sweep putting it back.
   */
  adult: boolean("adult").notNull().default(true),
  /**
   * Why: `posts` (an account whose posts are largely explicit), `description`
   * (a publication that says so itself) or `manual` (set by hand; the sweep
   * never touches these).
   */
  source: text("source").notNull(),
  detectedAt: timestamp("detected_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type AdultPublisher = typeof adultPublishers.$inferSelect;
export type NewAdultPublisher = typeof adultPublishers.$inferInsert;
