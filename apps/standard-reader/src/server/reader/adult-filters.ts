import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

import type { Schema } from "#/integrations/tanstack-query/api-shapes";
import { EXPLICIT_PATTERN, toPostgresPattern } from "#/lib/adult-content";
import { atUriAuthoritySql } from "#/server/blocks/blocks";

/**
 * Read-model filters that keep adult content off the signed-out app,
 * Trending and network-wide Latest. The rules are in `#/lib/adult-content`; the table they read is
 * rebuilt hourly by `recomputeAdultPublishers`.
 */

const EXPLICIT_SQL_PATTERN = toPostgresPattern(EXPLICIT_PATTERN);

/**
 * None of `subjects` (account DIDs, publication AT-URIs) is a flagged
 * publisher. NULL subjects are fine — they match nothing.
 */
function notAdultSubjectSql(...subjects: Array<SQL>): SQL {
  return sql`not exists (
    select 1 from adult_publishers adult_pub
    where adult_pub.adult
      and adult_pub.subject in (${sql.join(subjects, sql`, `)})
  )`;
}

/**
 * Drop a document that is adult content: by a flagged author, in a flagged
 * publication (or one owned by a flagged account), or explicit in its own
 * title. The title check is what covers the hour before a new spammer's account
 * is flagged.
 *
 * Takes expressions rather than the schema so raw-SQL queries with their own
 * aliases spell the rule the same way.
 */
export function notAdultDocumentSql({
  did,
  publicationUri,
  title,
}: {
  did: SQL;
  publicationUri: SQL;
  title: SQL;
}): SQL {
  return sql`(${notAdultSubjectSql(
    did,
    publicationUri,
    atUriAuthoritySql(publicationUri),
  )} and ${title} !~* ${EXPLICIT_SQL_PATTERN})`;
}

/** {@link notAdultDocumentSql} for a query on `documents` itself. */
export function notAdultArticleWhere(schema: Schema): SQL {
  const d = schema.documents;
  return notAdultDocumentSql({
    did: sql`${d.did}`,
    publicationUri: sql`${d.publicationUri}`,
    title: sql`${d.title}`,
  });
}

/** Drop a publication that is flagged itself or owned by a flagged account. */
export function notAdultPublicationSql(uri: SQL, ownerDid: SQL): SQL {
  return notAdultSubjectSql(uri, ownerDid);
}

/** {@link notAdultPublicationSql} for a query on `publications` itself. */
export function notAdultPublicationWhere(schema: Schema): SQL {
  const p = schema.publications;
  return notAdultPublicationSql(sql`${p.uri}`, sql`${p.did}`);
}
