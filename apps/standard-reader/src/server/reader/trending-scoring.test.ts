import { describe, expect, it } from "vitest";

import {
  applyTrendingDiversityCaps,
  MAX_PER_SOURCE_ON_PAGE,
} from "./trending-scoring";

const article = (did: string, n: number, publicationUri = `${did}/pub`) => ({
  uri: `${did}/${n}`,
  did,
  publicationUri,
});

describe("applyTrendingDiversityCaps", () => {
  const flood = Array.from({ length: 50 }, (_, n) => article("spammer", n));

  it("keeps one account from filling the Trending page", () => {
    const listed = applyTrendingDiversityCaps(
      [...flood, article("writer", 1)],
      100,
      MAX_PER_SOURCE_ON_PAGE,
    );
    expect(listed.map((a) => a.did)).toEqual(["spammer", "spammer", "writer"]);
  });

  it("counts an account once however many publications it opens", () => {
    const spread = flood.map((a, n) => ({ ...a, publicationUri: `pub-${n}` }));
    expect(
      applyTrendingDiversityCaps(spread, 100, MAX_PER_SOURCE_ON_PAGE),
    ).toHaveLength(MAX_PER_SOURCE_ON_PAGE);
  });

  it("defaults to the rails' one apiece", () => {
    expect(applyTrendingDiversityCaps(flood, 10)).toHaveLength(1);
  });
});
