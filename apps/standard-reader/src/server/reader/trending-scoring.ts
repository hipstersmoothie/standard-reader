/**
 * Tunable constants and helpers for the trending discovery engine.
 *
 * Scores are precomputed on the recompute cron pass and cached on rows;
 * rail reads only ORDER BY + diversity caps.
 */

import type { ArticleCard } from "#/integrations/tanstack-query/api-shapes";

/** Gravity-style half-life for time-decay (hours). */
export const HALF_LIFE_HOURS = 30;

/**
 * Gentler half-life for the weekly "week in review" thread (~3.5 days). Unlike
 * the 30h trending half-life this lets a heavily-liked early-week article stay
 * competitive with a fresh one, so the Top 5 reflects the whole week rather than
 * just the last day or two. Used by {@link weekInReviewArticles}.
 */
export const WEEK_HALF_LIFE_HOURS = 84;

/** Weight on Bluesky backlinks relative to a decayed like in the week score. */
export const WEEK_BACKLINK_WEIGHT = 1.5;

/**
 * Body floor for the week-in-review ranking, in UTF-8 bytes of `text_content`:
 * ~250 English words, or ~500 CJK characters at three bytes apiece. A handful
 * of mutual likes is enough to chart in a quiet week, and what clears that bar
 * without a body is a "trying this out" post or a one-line announcement — fine
 * in a feed, not what "the hottest reads this week" should hold up. Bytes
 * rather than characters because `octet_length` reads the TOAST header instead
 * of decompressing every candidate's body.
 */
export const WEEK_MIN_BODY_BYTES = 1500;

/** Only articles published within this many days are trending-eligible. */
export const TRENDING_MAX_AGE_DAYS = 4;

/** Publication-level velocity windows (days). */
export const PUBLICATION_RECENT_WINDOW_DAYS = 7;
export const PUBLICATION_PRIOR_WINDOW_DAYS = 7;

/** Article-level velocity windows (hours) — fits inside the 4-day gate. */
export const ARTICLE_RECENT_WINDOW_HOURS = 24;
export const ARTICLE_PRIOR_WINDOW_HOURS = 24;

/** Blend weights for publication trending (after z-score normalization). */
export const PUBLICATION_BLEND = {
  documents: 1.5,
  subscribers: 1,
  recommends: 1,
  backlinks: 0.75,
  velocity: 1.25,
} as const;

/** Blend weights for article trending (after z-score normalization). */
export const ARTICLE_BLEND = {
  recommends: 1.5,
  recommendVelocity: 1,
  freshness: 1,
  backlinks: 1,
  backlinkVelocity: 0.75,
  parentPublication: 0.5,
} as const;

/** Minimum distinct recommenders (excluding self) for an article to trend. */
export const MIN_ARTICLE_RECOMMENDERS = 2;

/** Max articles from one publication, and from one author, in one rail. */
export const MAX_PER_SOURCE_IN_RAIL = 1;

/**
 * Max articles from one publication, and from one author, on the full Trending
 * page. Looser than the rail's one, because the page is meant to be the longer
 * list — but the page's floor is a single recommender, so without a cap one
 * account and one friend could fill it.
 */
export const MAX_PER_SOURCE_ON_PAGE = 2;

/**
 * The signed-out chronological feeds show at most this many of an author's
 * posts per {@link AUTHOR_BURST_HOURS}.
 */
export const AUTHOR_BURST_POSTS = 2;
export const AUTHOR_BURST_HOURS = 6;

/** Constellation backlink sync: max concurrent HTTP requests. */
export const BACKLINK_SYNC_CONCURRENCY = 16;

/**
 * Pool multiplier for rail reads — fetch extra rows so diversity caps can
 * still fill the rail.
 */
export const TRENDING_POOL_MULTIPLIER = 8;

/** SQL interval literal for the recency gate. */
export function trendingMaxAgeIntervalSql(): string {
  return `'${TRENDING_MAX_AGE_DAYS} days'`;
}

/** Half-life decay weight: exp(-ln(2) * age_hours / halfLifeHours). */
export function halfLifeDecaySql(
  ageHoursExpr: string,
  halfLifeHours: number,
): string {
  return `exp(-ln(2) * (${ageHoursExpr}) / ${halfLifeHours}.0)`;
}

/** Half-life decay weight at the trending half-life (30h). */
export function decayWeightSql(ageHoursExpr: string): string {
  return halfLifeDecaySql(ageHoursExpr, HALF_LIFE_HOURS);
}

/** Freshness score from published_at (newer = higher). */
export function freshnessFromPublishedAtSql(publishedAtCol: string): string {
  const ageHours = `extract(epoch from (now() - ${publishedAtCol})) / 3600.0`;
  return decayWeightSql(ageHours);
}

/**
 * Apply per-publication and per-author diversity caps over a score-ordered list.
 * `maxPerSource` caps both, defaulting to the rails' one apiece.
 */
export function applyTrendingDiversityCaps<
  T extends Pick<ArticleCard, "uri" | "publicationUri" | "did">,
>(
  articles: Array<T>,
  limit: number,
  maxPerSource: number = MAX_PER_SOURCE_IN_RAIL,
): Array<T> {
  const result: Array<T> = [];
  const pubCounts = new Map<string, number>();
  const authorCounts = new Map<string, number>();

  for (const article of articles) {
    if (result.length >= limit) break;

    const pubKey = article.publicationUri ?? article.uri;
    const pubCount = pubCounts.get(pubKey) ?? 0;
    const authorCount = authorCounts.get(article.did) ?? 0;

    if (pubCount >= maxPerSource || authorCount >= maxPerSource) {
      continue;
    }

    result.push(article);
    pubCounts.set(pubKey, pubCount + 1);
    authorCounts.set(article.did, authorCount + 1);
  }

  return result;
}

/** Fetch pool size for diversity-capped rails. */
export function trendingFetchPoolSize(limit: number): number {
  // Full-page trending needs a larger pool so per-pub caps can still fill the list.
  const multiplier = limit > 10 ? 20 : TRENDING_POOL_MULTIPLIER;
  return Math.max(limit * multiplier, limit + 24);
}
