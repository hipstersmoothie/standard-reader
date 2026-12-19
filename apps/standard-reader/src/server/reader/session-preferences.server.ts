import { getCookie, getRequest } from "@tanstack/react-start/server";
import { eq } from "drizzle-orm";

import { AUTH_SESSION_TOKEN_COOKIE } from "#/integrations/auth/constants";
import type { Db, Schema } from "#/integrations/tanstack-query/api-shapes";
import type { BridgeExclusion } from "#/lib/atproto/bridged-repo";
import type { ContentLanguageCode } from "#/lib/content-language";
import {
  DEFAULT_FEED_LANGUAGES,
  parseFeedLanguages,
  trendingLanguagesFor,
} from "#/lib/content-language";
import {
  COUNT_OLD_POSTS_AS_UNREAD_COOKIE,
  DEFAULT_COUNT_OLD_POSTS_AS_UNREAD,
  dbValueToCountOldPostsAsUnread,
  parseCountOldPostsAsUnreadCookie,
} from "#/lib/count-old-posts-as-unread";
import { dbValuesToBridgeExclusion } from "#/lib/exclude-web-bridge";
import { LOCALE_COOKIE, dbValueToLocale, isLocale } from "#/lib/locale";
import {
  TRACK_READING_HISTORY_COOKIE,
  dbValueToTrackReadingHistory,
  parseTrackReadingHistoryCookie,
} from "#/lib/track-reading-history";
import { localeFromAcceptLanguage } from "#/server/locale-preference";

export interface ReaderSessionPreferences {
  trackReadingEnabled: boolean;
  countOldPostsAsUnreadEnabled: boolean;
  /**
   * How much of Bridgy Fed this request hides — see {@link BridgeExclusion}.
   *
   * `"signed-out"` for anyone without a reader session: the signed-out app
   * shows no bridged accounts at all, and no adult content. A signed-in reader gets their own "Hide mirrored
   * websites" setting (`#/lib/exclude-web-bridge`) instead, which covers the
   * web bridge only, is account-level with no cookie mirror, and is off by
   * default — so signing in *adds* the bridges back rather than taking
   * anything away.
   */
  excludeBridged: BridgeExclusion;
  /**
   * Whether a live reader session backed the preferences above. Callers that
   * authenticate some *other* way — the XRPC AppView, whose clients carry a
   * DID token and no cookie — use it to tell a genuine signed-out reader from
   * a signed-in caller this resolver cannot see.
   */
  hasReaderSession: boolean;
  /**
   * Languages the reader narrowed network-wide surfaces to. Empty = no filter,
   * which is the default and what guests always get. Account-level only, like
   * `excludeBridged`. See `#/lib/content-language`.
   */
  feedLanguages: ReadonlyArray<ContentLanguageCode>;
  /**
   * Languages Trending is narrowed to: {@link feedLanguages} when the reader
   * chose some, otherwise English plus their interface language — guests
   * included. See `trendingLanguagesFor`.
   */
  trendingLanguages: ReadonlyArray<ContentLanguageCode>;
}

/**
 * What a request with no reader session sees: every `*.brid.gy` repo hidden,
 * both the bulk web mirrors and the opt-in ActivityPub bridge, and adult
 * publishers with them.
 *
 * Signed out there is nothing of the reader's own on the page — no
 * subscriptions, no preferences, no history — so the network-wide surfaces are
 * the whole product, and what they should show is writing published natively to
 * AT Protocol. The bridges come back on sign-in, where the reader's own setting
 * governs them.
 */
const SIGNED_OUT_EXCLUDE_BRIDGED: BridgeExclusion = "signed-out";

function readSessionTokenCookie(
  cookieHeader: string | null,
): string | undefined {
  if (!cookieHeader) return undefined;
  for (const pair of cookieHeader.split("; ")) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) continue;
    const name = pair.slice(0, eqIdx);
    if (name === AUTH_SESSION_TOKEN_COOKIE) {
      return pair.slice(eqIdx + 1);
    }
  }
  return undefined;
}

/**
 * The interface language without a DB read: the locale cookie, then
 * `Accept-Language`. A signed-in reader's saved `user.locale` wins over both —
 * the caller passes it in. Mirrors `localeForRequest`.
 */
function requestUiLocale(savedLocale?: string | null): string {
  if (isLocale(savedLocale)) return dbValueToLocale(savedLocale);
  const cookie = getCookie(LOCALE_COOKIE);
  if (isLocale(cookie)) return cookie;
  return localeFromAcceptLanguage();
}

/** Cookie-only fallback, used off-request and for guests / expired sessions. */
function preferencesFromCookies(): ReaderSessionPreferences {
  return {
    trackReadingEnabled: parseTrackReadingHistoryCookie(
      getCookie(TRACK_READING_HISTORY_COOKIE),
    ),
    countOldPostsAsUnreadEnabled: parseCountOldPostsAsUnreadCookie(
      getCookie(COUNT_OLD_POSTS_AS_UNREAD_COOKIE),
    ),
    excludeBridged: SIGNED_OUT_EXCLUDE_BRIDGED,
    hasReaderSession: false,
    feedLanguages: DEFAULT_FEED_LANGUAGES,
    trendingLanguages: trendingLanguagesFor(
      DEFAULT_FEED_LANGUAGES,
      requestUiLocale(),
    ),
  };
}

/**
 * Every reader feed preference in a single session lookup.
 *
 * These all live on the same `user` row reached through the same session token,
 * so resolving them separately issued one identical `session.findFirst` query
 * each per request. Every caller wants the set, so read the row once and derive
 * them together.
 *
 * Resolved from the DB row — **not** via `getAtprotoSessionForRequest()`, which
 * restores the PDS client (a network round trip). Neither preference needs it.
 */
export async function resolveReaderSessionPreferences(
  db: Db,
  schema: Schema,
): Promise<ReaderSessionPreferences> {
  let request: Request;
  try {
    request = getRequest();
  } catch {
    // Scripts and in-process callers outside TanStack Start request scope.
    return {
      trackReadingEnabled: false,
      countOldPostsAsUnreadEnabled: DEFAULT_COUNT_OLD_POSTS_AS_UNREAD,
      // Not a page view: scripts and the digest resolve the reader they run
      // for themselves, so nothing here is "signed out".
      excludeBridged: false,
      hasReaderSession: false,
      feedLanguages: DEFAULT_FEED_LANGUAGES,
      trendingLanguages: DEFAULT_FEED_LANGUAGES,
    };
  }

  const sessionToken = readSessionTokenCookie(request.headers.get("cookie"));
  if (sessionToken) {
    const sessionRow = await db.query.session.findFirst({
      where: eq(schema.session.token, sessionToken),
      with: {
        user: {
          columns: {
            trackReadingHistory: true,
            countOldPostsAsUnread: true,
            excludeWebBridge: true,
            excludeAllBridges: true,
            feedLanguages: true,
            locale: true,
          },
        },
      },
    });

    if (
      sessionRow &&
      sessionRow.expiresAt.getTime() > Date.now() &&
      sessionRow.user
    ) {
      const feedLanguages = parseFeedLanguages(sessionRow.user.feedLanguages);
      return {
        trackReadingEnabled: dbValueToTrackReadingHistory(
          sessionRow.user.trackReadingHistory ?? null,
        ),
        countOldPostsAsUnreadEnabled: dbValueToCountOldPostsAsUnread(
          sessionRow.user.countOldPostsAsUnread ?? null,
        ),
        excludeBridged: dbValuesToBridgeExclusion(sessionRow.user),
        hasReaderSession: true,
        feedLanguages,
        trendingLanguages: trendingLanguagesFor(
          feedLanguages,
          requestUiLocale(sessionRow.user.locale),
        ),
      };
    }
  }

  return preferencesFromCookies();
}
