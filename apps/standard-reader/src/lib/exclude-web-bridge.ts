/**
 * "Bridged accounts" preference — how much of Bridgy Fed one reader hides from
 * every network-wide surface. A {@link BridgeExclusionSetting}:
 *
 * - `false` — show everything. Opt-in.
 * - `"web"` — hide the bulk web bridge (`*.web.brid.gy`) only. **The default.**
 *   Those repos are sites Bridgy discovered and mirrored; nobody at them asked
 *   to be here (see `#/lib/atproto/bridged-repo`), and of 600 mirrored
 *   publications sampled in December 2026 not one site vouched for its mirror
 *   at `/.well-known/site.standard.publication` — nine named a native
 *   publication of their own instead. They were also 93% of a week's posts, so
 *   while they were shown by default the network-wide feeds were mostly them.
 *   `*.ap.brid.gy` authors opted into the bridge, so this keeps them.
 * - `"all"` — hide every `*.brid.gy` repo, the opted-in bridge included, for a
 *   reader who wants only writing published natively to AT Protocol.
 *
 * Deliberately **not** applied to anything the reader chose: their
 * subscriptions feed, a publication page they opened, an article they clicked.
 * Subscribing to a bridged site is an explicit "yes, this one", and a setting
 * about discovery should not quietly retract it.
 *
 * Persisted across two nullable booleans on `user` — `exclude_web_bridge` (the
 * original, web-only setting) and `exclude_all_bridges` (added later, wins when
 * set) — so the older column keeps its meaning and no backfill is needed.
 * `null` means the reader never chose and gets the default; an explicit `false`
 * is a reader who picked "Show all" and keeps it.
 * Account-level only: there is no cookie mirror.
 */

import type { BridgeExclusionSetting } from "#/lib/atproto/bridged-repo";

export const DEFAULT_BRIDGE_EXCLUSION: BridgeExclusionSetting = "web";

export const BRIDGE_EXCLUSION_OPTIONS = ["show", "web", "all"] as const;

/** A {@link BridgeExclusion} as a string key, for pickers and validators. */
export type BridgeExclusionKey = (typeof BRIDGE_EXCLUSION_OPTIONS)[number];

export function bridgeExclusionToKey(
  exclusion: BridgeExclusionSetting,
): BridgeExclusionKey {
  return exclusion === false ? "show" : exclusion;
}

export function bridgeExclusionFromKey(
  key: BridgeExclusionKey,
): BridgeExclusionSetting {
  return key === "show" ? false : key;
}

export function isBridgeExclusionKey(
  value: unknown,
): value is BridgeExclusionKey {
  return (
    typeof value === "string" &&
    (BRIDGE_EXCLUSION_OPTIONS as ReadonlyArray<string>).includes(value)
  );
}

export function bridgeExclusionToDbValues(exclusion: BridgeExclusionSetting): {
  excludeWebBridge: boolean;
  excludeAllBridges: boolean;
} {
  return {
    excludeWebBridge: exclusion !== false,
    excludeAllBridges: exclusion === "all",
  };
}

export function dbValuesToBridgeExclusion(row: {
  excludeWebBridge?: boolean | null;
  excludeAllBridges?: boolean | null;
}): BridgeExclusionSetting {
  if (row.excludeAllBridges === true) return "all";
  if (row.excludeWebBridge == null) return DEFAULT_BRIDGE_EXCLUSION;
  return row.excludeWebBridge ? "web" : false;
}
