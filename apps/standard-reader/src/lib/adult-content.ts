/**
 * What counts as adult content, for keeping it off the surfaces that put
 * writing in front of people who didn't ask for it: the signed-out app,
 * Trending and network-wide Latest. Nothing here unpublishes anything — a direct
 * link, a subscription and signed-in search and Discover are untouched.
 *
 * We detect it ourselves because nobody else does in time. The account that
 * prompted this (a porn site posting 70 times a day) carried no Bluesky
 * moderation label on the account or on a single post.
 *
 * Three lists, because the same word means different things in different places.
 * All are written as JavaScript regex source, with `\b` for a word boundary;
 * {@link toPostgresPattern} translates for SQL, so the unit tests and the
 * queries read the same text.
 */

/**
 * Terms that are explicit wherever they appear. Used on single post titles, so
 * each has to survive the news: "porn star", "OnlyFans" and "escort" are all
 * ordinary headline words and live in {@link SUGGESTIVE_PATTERN} instead.
 */
export const EXPLICIT_PATTERN = String.raw`\b(pussy(?! (riot|willow|cat|bow))|pussies|blow-?jobs?|hand-?jobs?|tit-?jobs?|cum-?shots?|creampies?|gang-?bangs?|bukkake|deepthroat(s|ed|ing)?|porn (pics|videos?|tube)|sex (tube|cams?)|double penetration|hentai|(big|huge|natural) tits|big cock|sucks? (cock|dick))\b`;

/**
 * Terms that say nothing once and a lot when most of an account's posts carry
 * them — "Police escort…" against a page of escort listings.
 */
export const SUGGESTIVE_PATTERN = String.raw`\b(escorts?|call girls?|cam ?girls?|jav|xxx|milfs?|porn\w*|onlyfans|horny|tits|erotica?|nsfw)\b`;

/**
 * A publication telling you it is for adults, in its name, address or
 * description. "Adults-only" is left out: it mostly describes hotels.
 */
export const SELF_DESCRIBED_PATTERN = String.raw`(\b(?<!\b(no|not|non)[- ])nsfw\b|\b(porn\w*|hentai|smut\w*|erotic\w*|milf\w*|jav|escorts?|onlyfans)\b|🔞|\b18 ?\+(?! ?(years?|yrs?)\b)|\+ ?18\b|成人向け|無修正|アダルト)`;

/**
 * How much of an account's recent output has to be explicit before the whole
 * account is treated as adult. Porn and escort accounts measured 27–100%; every
 * other account with three or more matches was at 1% or below.
 */
export const ADULT_ACCOUNT_RULE = {
  /** Posts sampled per account, newest first. */
  samplePosts: 100,
  sampleDays: 90,
  /** Never judge an account on fewer matching posts than this. */
  minMatches: 3,
  explicitShare: 0.1,
  suggestiveShare: 0.5,
  /** A flagged account is cleared only on evidence: this many clean posts. */
  minPostsToClear: 10,
} as const;

/** The same pattern for Postgres, whose word boundary is `\y`. */
export function toPostgresPattern(pattern: string): string {
  return pattern.replaceAll(String.raw`\b`, String.raw`\y`);
}

export function isExplicitTitle(title: string): boolean {
  return new RegExp(EXPLICIT_PATTERN, "iu").test(title);
}

export function isSelfDescribedAdult(text: string): boolean {
  return new RegExp(SELF_DESCRIBED_PATTERN, "iu").test(text);
}
