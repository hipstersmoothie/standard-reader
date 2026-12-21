import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

/**
 * Read-model filters that keep spam accounts off every surface that puts
 * writing in front of people who didn't ask for that account: Latest, Trending,
 * Discover, search, tags, topics. The table is filled hourly by
 * `recomputePublisherSpam`.
 *
 * Unlike the adult filter this is not a matter of taste, so it applies signed in
 * as well. It is never applied to a subscription, a page opened by link, or a
 * publication looked up by its address.
 */

/** `did` is not a flagged account. A NULL `did` passes. */
export function notSpamAccountSql(did: SQL): SQL {
  return sql`not exists (
    select 1 from publisher_spam ps where ps.did = ${did} and ps.spam
  )`;
}

/**
 * Neither the author nor the publication's owner is flagged. Both, because
 * either can be the spammer. Two probes rather than one `in (…)` so the planner
 * can still hash them on the queries that scan the corpus.
 */
export function notSpamDocumentSql(authorDid: SQL, ownerDid: SQL): SQL {
  return sql`(${notSpamAccountSql(authorDid)} and ${notSpamAccountSql(ownerDid)})`;
}
