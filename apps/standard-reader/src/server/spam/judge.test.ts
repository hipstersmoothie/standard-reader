import { afterEach, describe, expect, it, vi } from "vitest";

import { isSpam, judgePublisher } from "./judge";

const sample = {
  handle: "leaderrco.example",
  displayName: "Leaderr",
  bio: null,
  publications: [],
  posts: [
    { title: "Need Aircon Repair", summary: null, text: null, link: null },
  ],
};

const respond = (body: unknown, status = 200) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(body, { status }))),
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("isSpam", () => {
  const advert = { promotionProbability: 0.98, spamProbability: 0.97 };

  it("needs both answers to agree", () => {
    const likely = { promotionProbability: 0.8, spamProbability: 0.7 };
    expect(isSpam(likely, 0)).toBe(true);
    // A real product team's changelog: promotional in tone, not a marketer.
    expect(isSpam({ ...likely, promotionProbability: 0.4 }, 0)).toBe(false);
    // A small business that writes something worth reading.
    expect(isSpam({ ...likely, spamProbability: 0.6 }, 0)).toBe(false);
  });

  it("takes a near-certain advert without a second opinion", () => {
    expect(isSpam({ ...advert, promotionProbability: 0.3 }, 0)).toBe(true);
  });

  it("never flags an account people subscribe to", () => {
    expect(isSpam(advert, 2)).toBe(true);
    expect(isSpam(advert, 3)).toBe(false);
  });
});

describe("judgePublisher", () => {
  it("reads both probabilities", async () => {
    vi.stubEnv("JEV_API_KEY", "key");
    respond({
      answers: {
        kind: { choice: "promotion", probabilities: { promotion: 0.98 } },
        spam: { noul: 0.97 },
      },
    });
    expect(await judgePublisher(sample)).toEqual({
      promotionProbability: 0.98,
      spamProbability: 0.97,
    });
  });

  it("gives no verdict rather than a wrong one when the call fails", async () => {
    expect(await judgePublisher(sample)).toBeUndefined();
    vi.stubEnv("JEV_API_KEY", "key");
    respond({ error: "rate limited" }, 429);
    expect(await judgePublisher(sample)).toBeUndefined();
    respond({ answers: { kind: { choice: "personal" } } });
    expect(await judgePublisher(sample)).toBeUndefined();
  });
});
