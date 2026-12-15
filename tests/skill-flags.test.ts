import { describe, expect, it } from "vitest";
import type { JobRow } from "@/lib/db/jobs";
import type { RankingProfile } from "@/lib/match/score";
import { jobMatchesKeyword, scoreJob } from "@/lib/match/score";

const NOW = Date.parse("2026-11-12T12:00:00Z");

function job(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 1,
    fingerprint: "fp",
    source: "test",
    sourceId: null,
    title: "Software Engineer",
    company: "Acme",
    location: "Remote",
    remoteMode: "remote",
    employmentType: "full_time",
    description: "",
    applyUrl: "https://example.test/apply",
    postedAt: NOW,
    fetchedAt: NOW,
    updatedAt: NOW,
    sources: [],
    ...overrides,
  };
}

function profile(overrides: Partial<RankingProfile> = {}): RankingProfile {
  return {
    keywords: ["React", "Communication"],
    titles: [],
    locations: [],
    location: null,
    seniority: null,
    yearsExperience: null,
    ...overrides,
  };
}

const IDF = new Map([
  ["react", 1],
  ["communication", 1],
  ["postgresql", 1],
  ["graphql", 1],
]);

describe("alias-canonical matching", () => {
  it("matches PostgreSQL against the alias Postgres in a posting", () => {
    const posting = job({ description: "We run Postgres and Redis in production." });
    expect(jobMatchesKeyword(posting, "PostgreSQL")).toBe(true);

    const result = scoreJob(
      posting,
      profile({ keywords: ["PostgreSQL"] }),
      { idf: IDF, now: NOW },
    );
    expect(result.skillFlags.exact).toEqual(["PostgreSQL"]);
    expect(result.skillFlags.missing).toEqual([]);
  });

  it("resolves user-side aliases (JS) to the canonical skill", () => {
    const posting = job({ description: "Vanilla JavaScript, no frameworks." });
    expect(jobMatchesKeyword(posting, "JS")).toBe(true);
  });
});

describe("skill flags", () => {
  it("partitions hard skills into exact and missing", () => {
    const posting = job({ title: "React Developer", description: "React and TypeScript." });
    const result = scoreJob(
      posting,
      profile({ keywords: ["React", "GraphQL", "Communication"] }),
      { idf: IDF, now: NOW },
    );
    expect(result.skillFlags.exact).toEqual(["React"]);
    expect(result.skillFlags.missing).toEqual(["GraphQL"]);
    // Soft skills are never reported missing, even when absent.
    expect(result.skillFlags.missing).not.toContain("Communication");
    expect(result.skillFlags.softMatched).toEqual([]);
  });

  it("reports soft skills separately from hard exact matches", () => {
    const posting = job({
      title: "Community Manager",
      description: "Communication and presentation skills essential.",
    });
    const result = scoreJob(posting, profile(), { idf: IDF, now: NOW });
    expect(result.skillFlags.exact).toEqual([]);
    expect(result.skillFlags.softMatched).toEqual(["Communication"]);
  });
});

describe("tiny soft weighting", () => {
  it("cannot outrank a hard-skill match", () => {
    const hardJob = job({ title: "React Developer", description: "Build React apps." });
    const softJob = job({
      title: "Communication Lead",
      description: "Excellent communication and collaboration essential.",
    });
    const p = profile();

    const hard = scoreJob(hardJob, p, { idf: IDF, now: NOW });
    const soft = scoreJob(softJob, p, { idf: IDF, now: NOW });

    expect(hard.score).toBeGreaterThan(soft.score + 10);
  });

  it("a softened hard skill still beats a soft-only title match", () => {
    const reactJob = job({ title: "React Developer", description: "Frontend work." });
    const commsJob = job({
      title: "Communication Lead",
      description: "Internal communication.",
    });
    const p = profile({ keywordPriority: { React: "soften" } });

    const react = scoreJob(reactJob, p, { idf: IDF, now: NOW });
    const comms = scoreJob(commsJob, p, { idf: IDF, now: NOW });

    expect(react.score).toBeGreaterThan(comms.score);
    expect(react.matchedKeywords).toContain("React");
  });

  it("profiles without soft keywords are not penalised for the soft slice", () => {
    const posting = job({ title: "React Developer", description: "React everywhere." });
    const withoutSoft = scoreJob(
      posting,
      profile({ keywords: ["React"] }),
      { idf: IDF, now: NOW },
    );
    const withUnmatchedSoft = scoreJob(posting, profile(), { idf: IDF, now: NOW });

    expect(withoutSoft.score).toBeGreaterThanOrEqual(withUnmatchedSoft.score);
  });
});
