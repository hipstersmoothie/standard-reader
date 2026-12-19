import { describe, expect, it } from "vitest";

import {
  EXPLICIT_PATTERN,
  isExplicitTitle,
  isSelfDescribedAdult,
  toPostgresPattern,
} from "./adult-content";

describe("isExplicitTitle", () => {
  it.each([
    "Tipsy redhead in fishnets sucks cock on a mattress",
    "Petite girlfriend gives a handjob",
    "Example Network Porn Pics",
  ])("matches %j", (title) => {
    expect(isExplicitTitle(title)).toBe(true);
  });

  // One of these hidden is a real article lost, so they matter as much.
  it.each([
    "Police escort convoy through the city",
    "Pussy Riot members sentenced in absentia",
    "How OnlyFans changed sex work",
    "Amy Schumer slams movie moms resembling 'porn stars'",
    "Comedian says she was sexually assaulted by 'famous man'",
    "We are fucked",
    "Boston cream pie, three ways",
    "The history of Deep Throat and Watergate",
    "Hancock and the Essex coast",
  ])("leaves %j alone", (title) => {
    expect(isExplicitTitle(title)).toBe(false);
  });
});

describe("isSelfDescribedAdult", () => {
  it.each([
    "An 18+ blog.",
    "Regalys en public 🔞",
    "https://nsfw.offprint.app",
    "Wholesome Smut",
    "ガッツリ成人向け記事もします",
  ])("matches %j", (text) => {
    expect(isSelfDescribedAdult(text)).toBe(true);
  });

  it.each([
    "All-inclusive and adults-only resort guides worldwide.",
    "A carpenter with 18+ years of experience",
    "Comics for all ages, no NSFW",
    "Quran classes for kids and adults",
    "Adult ADHD, explained",
  ])("leaves %j alone", (text) => {
    expect(isSelfDescribedAdult(text)).toBe(false);
  });
});

describe("toPostgresPattern", () => {
  it("leaves no JavaScript word boundary behind", () => {
    // In a Postgres regex `\b` is a backspace, so a missed one silently
    // matches nothing.
    const pattern = toPostgresPattern(EXPLICIT_PATTERN);
    expect(pattern).toContain(String.raw`\y`);
    expect(pattern).not.toContain(String.raw`\b`);
  });
});
