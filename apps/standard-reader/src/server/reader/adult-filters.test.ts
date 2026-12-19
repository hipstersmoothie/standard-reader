import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "#/db/schema";
import type { BridgeExclusion } from "#/lib/atproto/bridged-repo";

import {
  notBridgedArticleWhere,
  notBridgedPublicationOwnerWhere,
  notBridgedPublicationWhere,
} from "./publication-filters";

const dialect = new PgDialect();
const render = (fragment: SQL) => dialect.sqlToQuery(fragment).sql;

type Active = Exclude<BridgeExclusion, false>;

// Every network surface already passes its bridge exclusion through one of
// these three, which is what carries the adult filter to all of them.
describe.each([
  ["articles", (e: Active) => notBridgedArticleWhere(schema, e)],
  ["publications", (e: Active) => notBridgedPublicationOwnerWhere(schema, e)],
  ["publication cards", (e: Active) => notBridgedPublicationWhere(schema, e)],
])("adult content on %s", (_name, where) => {
  it("is hidden from a signed-out visitor", () => {
    expect(render(where("signed-out"))).toContain("adult_publishers");
  });

  it("is not hidden by a reader's own bridge setting", () => {
    expect(render(where("web"))).not.toContain("adult_publishers");
    expect(render(where("all"))).not.toContain("adult_publishers");
  });
});
