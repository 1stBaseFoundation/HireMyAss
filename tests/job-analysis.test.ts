import { describe, expect, it } from "vitest";
import type { JobRow } from "@/lib/db/jobs";
import type { Profile } from "@/lib/db/profile";
import { analyzeJobGaps } from "@/lib/match/analyze";

const NOW = Date.parse("2026-11-12T12:00:00Z");

function job(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 42,
    fingerprint: "fp",
    source: "test",
    sourceId: null,
    title: "Senior Frontend Engineer",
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

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 1,
    label: "Frontend",
    targetRole: null,
    fullName: "Jane Doe",
    headline: "Senior Developer",
    email: "jane@example.test",
    phone: null,
    location: "London",
    yearsExperience: 8,
    seniority: "senior",
    rawText: "cv",
    keywords: ["React", "TypeScript", "SSR"],
    titles: ["Senior Developer"],
    locations: ["London"],
    sourceFile: "cv.txt",
    parseMethod: "plain",
    confirmedAt: NOW,
    confidence: {},
    keywordPriority: {},
    preferredRemoteModes: [],
    isActive: true,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

const POSTING_TEXT =
  "We build things with React and TypeScript, using server-side rendering for SEO. " +
  "3+ years of GraphQL APIs required. Kubernetes is a nice to have. " +
  "Great communication skills essential.";

function chatStub(content: string): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("analyzeJobGaps", () => {
  it("validates evidence, merges deterministic exacts, and tiers missing skills", async () => {
    const posting = job({ description: POSTING_TEXT });
    const modelReply = JSON.stringify({
      exact: [
        // Already a deterministic hit — must not duplicate.
        { skill: "React", evidence: "We build things with React" },
        // Semantic exact the deterministic matcher cannot see.
        { skill: "SSR", evidence: "server-side rendering for SEO" },
        // Evidence quote not in the posting — must be dropped.
        { skill: "TypeScript", evidence: "TypeScript in production at scale" },
      ],
      missingRequired: [
        { skill: "GraphQL", evidence: "3+ years of GraphQL APIs required" },
        // Not in the posting at all — hallucination guard drops it.
        { skill: "Rust", evidence: "must know Rust" },
        // In the profile already — not a gap.
        { skill: "react", evidence: "We build things with React" },
      ],
      missingNiceToHave: [
        { skill: "Kubernetes", evidence: "Kubernetes is a nice to have" },
        // Already claimed as required above — must not repeat.
        { skill: "GraphQL", evidence: "3+ years of GraphQL APIs required" },
      ],
    });

    const analysis = await analyzeJobGaps(profile(), posting, {
      fetchImpl: chatStub(modelReply),
      retryDelayMs: 0,
    });

    expect(analysis.jobId).toBe(42);

    const exactBySkill = Object.fromEntries(analysis.exact.map((f) => [f.skill, f]));
    expect(exactBySkill.React).toMatchObject({ source: "deterministic", evidence: null });
    expect(exactBySkill.SSR).toMatchObject({
      source: "llm",
      evidence: "server-side rendering for SEO",
    });
    expect(analysis.exact.filter((f) => f.skill === "React")).toHaveLength(1);

    expect(analysis.missingRequired.map((f) => f.skill)).toEqual(["GraphQL"]);
    expect(analysis.missingRequired[0]?.evidence).toContain("GraphQL APIs required");
    expect(analysis.missingNiceToHave.map((f) => f.skill)).toEqual(["Kubernetes"]);
  });

  it("throws a readable error when the model returns unusable JSON", async () => {
    await expect(
      analyzeJobGaps(profile(), job({ description: POSTING_TEXT }), {
        fetchImpl: chatStub("not json at all"),
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/unusable JSON/);
  });

  it("propagates model unavailability instead of inventing flags", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    await expect(
      analyzeJobGaps(profile(), job({ description: POSTING_TEXT }), {
        fetchImpl: failing,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/unreachable/);
  });
});
