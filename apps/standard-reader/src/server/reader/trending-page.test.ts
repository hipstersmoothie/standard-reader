import { QueryBuilder } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "#/db/schema";

import { trendingPageQuery } from "./queries";

type Db = Parameters<typeof trendingPageQuery>[0];

/** Builds SQL without a connection — the query is rendered, never run. */
const builder = new QueryBuilder() as unknown as Db;

describe("trendingPageQuery", () => {
  // Nothing else on this page asks whether anyone read the article: unscored
  // documents all tie on 0, so without a floor the newest posts on the network
  // fill it, and whoever publishes most often "trends".
  it("lists only articles someone other than the author recommended", () => {
    const { sql } = trendingPageQuery(builder, schema, 100).toSQL();

    expect(sql).toMatch(
      /"documents"\."uri" = any\(array\(\s*select .* from "recommends"/,
    );
    expect(sql).toMatch(
      /"recommender_did" <> nullif\(split_part\("recommends"\."document_uri", '\/', 3\), ''\)/,
    );
    expect(sql).toContain('"recommends"."deleted" = false');
  });

  it("leaves adult content out for everyone, not just signed-out visitors", () => {
    const { sql } = trendingPageQuery(builder, schema, 100).toSQL();
    expect(sql).toContain("adult_publishers");
  });
});
