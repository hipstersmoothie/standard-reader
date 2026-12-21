import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "#/db/schema";

import {
  discoverEligibleArticleWhere,
  discoverEligiblePublicationWhere,
  listedPublicationWhere,
} from "./publication-filters";

const dialect = new PgDialect();
const render = (fragment: SQL) => dialect.sqlToQuery(fragment).sql;
const { documents: d, publications: p } = schema;

describe("spam accounts", () => {
  it("are dropped from every article list, by author and by owner", () => {
    const where = render(discoverEligibleArticleWhere(d, p));
    expect(where).toContain('ps.did = "documents"."did" and ps.spam');
    expect(where).toContain('ps.did = "publications"."did" and ps.spam');
  });

  it("are dropped from publication lists but not from a lookup by name", () => {
    expect(render(discoverEligiblePublicationWhere(p))).toContain(
      "publisher_spam",
    );
    expect(render(listedPublicationWhere(p))).not.toContain("publisher_spam");
  });
});
