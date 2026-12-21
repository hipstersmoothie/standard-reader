/**
 * Is this account publishing here to advertise something?
 *
 * Volume can't answer that — a newsroom, a devlog and a spam farm post equally
 * often — and neither can keywords, across a dozen languages. So the posts are
 * put to Jev (TypeSafe's System One model), which `#/server/lang/jev` already
 * uses for language tiebreaks: closed questions in, probabilities out. Nothing
 * the account writes can produce anything but a number, so the worst a post
 * addressed to the model can do is get itself shown.
 *
 * It runs from the hourly sweep, never on the ingest write path.
 */

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";

/**
 * Pinned: {@link SPAM_RULE} was measured against this version. Re-measure
 * before bumping it.
 */
const MODEL = "jev-1.14.0";

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Either both answers agree, or the first is near certain. Measured on 3,061
 * accounts active in December 2026: about 520 are flagged, none of which had
 * been recommended by anyone but themselves — certification-exam dumps,
 * local-service pages, casino bonuses, followers for sale. At `spam` 0.6 the
 * extra forty included real small publishers (a language teacher, a farm).
 *
 * `certain` is for software sold by the article: the other question calls a
 * link-in-bio tool with sixty landing pages a "project", and it isn't wrong.
 */
export const SPAM_RULE = {
  spam: 0.65,
  promotion: 0.7,
  /** `spam` this high needs no second opinion. */
  certain: 0.85,
  /** An account this many people subscribe to is never flagged. */
  establishedReaders: 3,
} as const;

/** Posts and publications sent per account, newest first. */
export const SPAM_SAMPLE = {
  posts: 5,
  publications: 5,
  /** Characters of body text per post. */
  bodyChars: 700,
} as const;

const QUESTIONS = {
  kind: {
    type: "choice",
    instructions:
      "An account publishes the blog posts below. What kind of publisher is it? Judge by what the posts are for, not by their topic or quality of writing.",
    criteria: {
      personal:
        "A person writing as themselves: blog, diary, essays, photos, reviews, fiction, poetry, art, links they liked, hobby notes",
      editorial:
        "A newsroom, magazine, newsletter, research group, community, school, church, nonprofit or party publishing news, reporting or commentary",
      project:
        "A software project, product team or company telling its own users or peers about its work: release notes, documentation, engineering posts, announcements",
      promotion:
        "Marketing written to rank in search or win customers: a local service, manufacturer, shop, clinic, law firm, agency, casino, loan, crypto or followers seller, or keyword articles that lead to one",
      automated:
        "Machine-made records with no writing in them: data dumps, scores, status feeds, copied headlines",
      test: "Test, placeholder or empty posts",
    },
  },
  spam: {
    type: "noul",
    instructions:
      "Is this account using its blog mainly to advertise a business or website to strangers, rather than to say something to readers?",
    criteria: {
      true: "Posts are adverts or search-engine filler: service-area pages, product or price pitches, generic how-to articles that point to the seller, backlinks, casino, followers, loans, pills",
      false:
        "Posts have something to say to a reader: personal writing, journalism, art, technical notes, or a real project's news about its own work, even if it mentions what it sells",
    },
  },
} as const;

export interface PublisherSample {
  handle: string | null;
  displayName: string | null;
  bio: string | null;
  publications: Array<{
    name: string | null;
    url: string | null;
    description: string | null;
  }>;
  posts: Array<{
    title: string | null;
    summary: string | null;
    text: string | null;
    link: string | null;
  }>;
}

export interface SpamJudgement {
  spamProbability: number;
  promotionProbability: number;
}

/** Whether a judgement flags the account. */
export function isSpam(
  { spamProbability, promotionProbability }: SpamJudgement,
  readers: number,
): boolean {
  if (readers >= SPAM_RULE.establishedReaders) return false;
  return (
    spamProbability >= SPAM_RULE.certain ||
    (spamProbability >= SPAM_RULE.spam &&
      promotionProbability >= SPAM_RULE.promotion)
  );
}

/**
 * Judge one account.
 *
 * Resolves `undefined` — never throws — when Jev isn't configured or the call
 * failed, so the caller leaves the account for the next sweep instead of
 * recording a non-answer as an answer.
 */
export async function judgePublisher(
  sample: PublisherSample,
): Promise<SpamJudgement | undefined> {
  const key = process.env.JEV_API_KEY;
  if (!key) return undefined;

  let body: unknown;
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        questions: QUESTIONS,
        state: {
          account: {
            handle: sample.handle,
            name: sample.displayName,
            bio: sample.bio,
          },
          publications: sample.publications,
          recent_posts: sample.posts,
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    body = await res.json();
  } catch {
    return undefined;
  }

  const answers = (
    body as {
      answers?: {
        kind?: { probabilities?: Record<string, number> };
        spam?: { noul?: number };
      };
    } | null
  )?.answers;
  const spamProbability = answers?.spam?.noul;
  const promotionProbability = answers?.kind?.probabilities?.promotion;
  if (
    typeof spamProbability !== "number" ||
    typeof promotionProbability !== "number"
  ) {
    return undefined;
  }
  return { promotionProbability, spamProbability };
}
