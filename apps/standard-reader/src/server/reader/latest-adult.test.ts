import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";

import * as schema from "#/db/schema";
import type { BridgeExclusion } from "#/lib/atproto/bridged-repo";

import { selectArticleCards } from "./queries";

type Db = Parameters<typeof selectArticleCards>[0];

/** The SQL `selectArticleCards` sends, captured instead of run. */
async function latestSql(excludeBridged: BridgeExclusion): Promise<string> {
  const sent: Array<string> = [];
  const db = drizzle(
    (query) => {
      sent.push(query);
      return Promise.resolve({ rows: [] });
    },
    { schema },
  ) as unknown as Db;
  await selectArticleCards(db, schema, {
    discoverOnly: true,
    excludeAdult: true,
    excludeBridged,
    limit: 20,
  });
  return sent.join("\n");
}

describe("network-wide Latest", () => {
  // Signed out, the bridge scope brings the same filter: once is enough.
  it.each<[string, BridgeExclusion]>([
    ["every bridge shown", false],
    ["mirrors hidden", "web"],
    ["all bridges hidden", "all"],
    ["signed out", "signed-out"],
  ])("filters adult content exactly once with %s", async (_name, scope) => {
    const sql = await latestSql(scope);
    expect(sql.split("from adult_publishers")).toHaveLength(2);
  });
});
