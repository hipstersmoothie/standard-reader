import { describe, expect, it, vi } from "vitest";

import * as schema from "#/db/schema";

import type { XrpcDbContext } from "./db";
import {
  decodeCursor,
  effectiveBridgeExclusion,
  encodeCursor,
  nextCursor,
} from "./db";

describe("XRPC cursor pagination", () => {
  it("round-trips offsets through base64url cursors", () => {
    expect(decodeCursor(encodeCursor(24))).toBe(24);
    expect(decodeCursor()).toBe(0);
    expect(decodeCursor("not-a-cursor")).toBe(0);
  });

  it("nextCursor returns null when the page is exhausted", () => {
    expect(nextCursor(0, 20, 15)).toBeNull();
    expect(nextCursor(0, 20, 40)).toBe(encodeCursor(20));
  });
});

describe("effectiveBridgeExclusion", () => {
  const context = (
    saved: { excludeWebBridge: boolean | null } | undefined,
    session: Pick<XrpcDbContext, "excludeBridged" | "hasReaderSession">,
  ) => {
    const findFirst = vi.fn(() => Promise.resolve(saved));
    return {
      ctx: {
        ...session,
        db: {
          query: { user: { findFirst } },
        } as unknown as XrpcDbContext["db"],
        schema,
      },
      findFirst,
    };
  };
  const auth = { did: "did:plc:example" };
  const anonymous = {
    excludeBridged: "signed-out",
    hasReaderSession: false,
  } as const;

  it("shows an anonymous caller what the signed-out app shows", async () => {
    const { ctx } = context(undefined, anonymous);
    expect(await effectiveBridgeExclusion(ctx, null)).toBe("signed-out");
  });

  it("gives a DID-token caller the setting saved on their account", async () => {
    const { ctx } = context({ excludeWebBridge: false }, anonymous);
    expect(await effectiveBridgeExclusion(ctx, auth)).toBe(false);
  });

  it("hides mirrors from a DID-token caller with no saved setting", async () => {
    const { ctx } = context(undefined, anonymous);
    expect(await effectiveBridgeExclusion(ctx, auth)).toBe("web");
  });

  it("honours a cookie session's own preference without asking again", async () => {
    const { ctx, findFirst } = context(undefined, {
      excludeBridged: false,
      hasReaderSession: true,
    });
    expect(await effectiveBridgeExclusion(ctx, auth)).toBe(false);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
