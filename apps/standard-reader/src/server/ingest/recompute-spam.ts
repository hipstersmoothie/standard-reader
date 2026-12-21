import { sql } from "drizzle-orm";

import { WEB_BRIDGE_HANDLE_PATTERN } from "#/lib/atproto/bridged-repo";
import { chunk, mapWithConcurrency } from "#/lib/concurrency";
import type { PublisherSample } from "#/server/spam/judge";
import { isSpam, judgePublisher, SPAM_SAMPLE } from "#/server/spam/judge";

import { db } from "../../db/index.ts";
import { publisherSpam } from "../../db/schema.ts";
import type { NewPublisherSpam } from "../../db/schema.ts";
import { logEvent } from "../observability/log.ts";

/** Accounts judged per sweep. Steady state is a few dozen an hour. */
const SWEEP_CAP = 2000;
const READ_BATCH = 100;
const CONCURRENCY = 8;
/** Enough to ride out a blip; past it the API is down and the next sweep retries. */
const MAX_CONSECUTIVE_FAILURES = 10;
/** An account still posting is asked about again after this long. */
const REJUDGE_DAYS = 14;

export interface PublisherSpamSummary {
  judged: number;
  flagged: number;
  failures: number;
}

/**
 * Accounts nobody has judged yet, plus ones that have posted since they were:
 * daily while there are too few posts to be sure, every {@link REJUDGE_DAYS}
 * after that. Newest writing first, so what is on Latest now is settled before
 * the archive.
 *
 * The bulk web bridge is left out: the mirrors are hidden by default as a whole
 * (`#/lib/exclude-web-bridge`), and they are twice as many accounts again.
 */
async function dueAccounts(
  limit: number,
): Promise<Array<{ did: string; readers: number }>> {
  const result = await db.execute<{ did: string; readers: number }>(sql`
    WITH account AS (
      SELECT p.did,
        sum(st.subscriber_count) AS readers,
        max(st.last_document_at) AS last_post
      FROM publications p
      JOIN publication_stats st ON st.publication_uri = p.uri
      WHERE p.deleted = false AND st.document_count > 0
      GROUP BY p.did
      UNION ALL
      SELECT d.did, 0, max(d.published_at)
      FROM documents d
      WHERE d.publication_uri IS NULL
        AND d.deleted = false
        AND d.published_at > now() - interval '90 days'
        AND d.published_at <= now()
      GROUP BY d.did
    )
    SELECT a.did, max(a.readers)::int AS readers
    FROM account a
    LEFT JOIN profiles pr ON pr.did = a.did
    LEFT JOIN publisher_spam ps ON ps.did = a.did
    WHERE (pr.handle IS NULL OR pr.handle NOT ILIKE ${WEB_BRIDGE_HANDLE_PATTERN})
      AND (
        ps.did IS NULL
        OR (
          ps.source <> 'manual'
          AND a.last_post > ps.checked_at
          AND ps.checked_at < now() - CASE
            WHEN ps.posts_judged < ${SPAM_SAMPLE.posts}::int THEN interval '1 day'
            ELSE ${REJUDGE_DAYS}::int * interval '1 day'
          END
        )
      )
    GROUP BY a.did
    ORDER BY max(a.last_post) DESC NULLS LAST
    LIMIT ${limit}
  `);
  return result.rows;
}

/** What each account is judged on: who it says it is, and its latest posts. */
async function publisherSamples(
  dids: Array<string>,
): Promise<Map<string, PublisherSample>> {
  const result = await db.execute(sql`
    SELECT a.did,
      pr.handle,
      pr.display_name AS "displayName",
      left(pr.description, 300) AS bio,
      coalesce((
        SELECT json_agg(json_build_object(
          'name', p.name, 'url', p.url, 'description', left(p.description, 300)
        ))
        FROM (
          SELECT name, url, description
          FROM publications
          WHERE did = a.did AND deleted = false
          ORDER BY indexed_at DESC
          LIMIT ${SPAM_SAMPLE.publications}
        ) p
      ), '[]') AS publications,
      coalesce((
        SELECT json_agg(json_build_object(
          'title', left(d.title, 200),
          'summary', left(d.description, 200),
          'text', left(
            regexp_replace(left(d.text_content, 4000), '\\s+', ' ', 'g'),
            ${SPAM_SAMPLE.bodyChars}
          ),
          'link', d.canonical_url
        ))
        FROM (
          SELECT title, description, text_content, canonical_url
          FROM documents
          WHERE did = a.did AND deleted = false AND published_at <= now()
          ORDER BY published_at DESC NULLS LAST
          LIMIT ${SPAM_SAMPLE.posts}
        ) d
      ), '[]') AS posts
    FROM unnest(array[${sql.join(
      dids.map((did) => sql`${did}`),
      sql`, `,
    )}]::text[]) AS a(did)
    LEFT JOIN profiles pr ON pr.did = a.did
  `);
  const rows = result.rows as unknown as Array<
    PublisherSample & { did: string }
  >;
  return new Map(rows.map(({ did, ...sample }) => [did, sample]));
}

async function writeVerdicts(rows: Array<NewPublisherSpam>): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(publisherSpam)
    .values(rows)
    .onConflictDoUpdate({
      target: publisherSpam.did,
      set: {
        checkedAt: sql`excluded.checked_at`,
        postsJudged: sql`excluded.posts_judged`,
        promotionProbability: sql`excluded.promotion_probability`,
        source: sql`excluded.source`,
        spam: sql`excluded.spam`,
        spamProbability: sql`excluded.spam_probability`,
      },
      // A verdict set by hand while this sweep was running still wins.
      setWhere: sql`${publisherSpam.source} <> 'manual'`,
    });
}

/**
 * Judge accounts for spam and record the verdicts in `publisher_spam`, which
 * `#/server/reader/spam-filters` reads. See `#/server/spam/judge` for the
 * question and the thresholds.
 *
 * Does nothing without `JEV_API_KEY`: every account stays unjudged, and an
 * unjudged account is shown.
 */
export async function recomputePublisherSpam(
  opts: {
    /** Stop after this many accounts. The sweep's cap by default. */
    limit?: number;
    onProgress?: (summary: PublisherSpamSummary) => void;
  } = {},
): Promise<PublisherSpamSummary> {
  const summary: PublisherSpamSummary = { failures: 0, flagged: 0, judged: 0 };
  if (!process.env.JEV_API_KEY) return summary;

  let consecutiveFailures = 0;
  const due = await dueAccounts(opts.limit ?? SWEEP_CAP);
  for (const accounts of chunk(due, READ_BATCH)) {
    const samples = await publisherSamples(accounts.map(({ did }) => did));
    const verdicts = await mapWithConcurrency(
      accounts,
      CONCURRENCY,
      async ({ did, readers }): Promise<NewPublisherSpam | undefined> => {
        const sample = samples.get(did);
        if (!sample || consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return;
        const judgement = await judgePublisher(sample);
        if (!judgement) {
          consecutiveFailures += 1;
          summary.failures += 1;
          return;
        }
        consecutiveFailures = 0;
        return {
          ...judgement,
          checkedAt: new Date(),
          did,
          postsJudged: sample.posts.length,
          source: "jev",
          spam: isSpam(judgement, readers),
        };
      },
    );
    const rows = verdicts.filter((row) => row !== undefined);
    await writeVerdicts(rows);
    summary.judged += rows.length;
    summary.flagged += rows.filter((row) => row.spam).length;
    opts.onProgress?.(summary);
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) break;
  }

  if (due.length > 0) logEvent("ingest.publisherSpam", { ...summary });
  return summary;
}
