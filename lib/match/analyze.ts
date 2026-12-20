import { z } from "zod";
import type { JobRow } from "@/lib/db/jobs";
import type { Profile } from "@/lib/db/profile";
import { canonicalSkill, isSoftSkill, matchSkills } from "@/lib/extract/lexicon";
import { chat, extractJson } from "@/lib/llm/client";
import { jobMatchesKeyword } from "./score";

/**
 * Per-role "double check" analysis.
 *
 * Deterministic ranking (score.ts) already says which of the candidate's
 * hard skills the posting evidences. This pass answers the inverse question
 * a flat keyword diff cannot: what does *this role* require that the
 * candidate does not list? It is manual (one role per click), uncached, and
 * evidence-bound — every LLM flag must quote the posting, and quotes that
 * cannot be found in the posting text are dropped before they reach the UI.
 */

export interface FlaggedSkill {
  skill: string;
  /** Verbatim posting quote supporting the flag; null for deterministic hits. */
  evidence: string | null;
  source: "deterministic" | "llm";
}

export interface JobAnalysis {
  jobId: number;
  /** Hard skills evidenced in the posting (deterministic ∪ LLM-confirmed). */
  exact: FlaggedSkill[];
  /** Skills the posting explicitly requires that the candidate does not list. */
  missingRequired: FlaggedSkill[];
  /** Skills the posting lists as preferred/nice-to-have that are absent. */
  missingNiceToHave: FlaggedSkill[];
}

export interface AnalyzeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  retryDelayMs?: number;
}

const ANALYSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["exact", "missingRequired", "missingNiceToHave"],
  properties: {
    exact: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["skill", "evidence"],
        properties: {
          skill: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    missingRequired: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["skill", "evidence"],
        properties: {
          skill: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    missingNiceToHave: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["skill", "evidence"],
        properties: {
          skill: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
  },
} as const;

const FlagSchema = z.object({ skill: z.string(), evidence: z.string() });
const AnalysisSchema = z.object({
  exact: z.array(FlagSchema).default([]),
  missingRequired: z.array(FlagSchema).default([]),
  missingNiceToHave: z.array(FlagSchema).default([]),
});

const MAX_DESCRIPTION_CHARS = 6000;
const MAX_MISSING_PER_TIER = 8;
const MAX_CANDIDATES = 40;

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

interface ValidatedFlag extends FlaggedSkill {
  evidenceIndex: number;
}

export async function analyzeJobGaps(
  profile: Profile,
  job: JobRow,
  options: AnalyzeOptions = {},
): Promise<JobAnalysis> {
  const hardSkills = profile.keywords.filter(
    (keyword) => keyword.trim().length >= 2 && !isSoftSkill(keyword),
  );
  const profileCanonicals = new Set(
    profile.keywords.map((keyword) => canonicalSkill(keyword).toLowerCase()),
  );

  // Deterministic exacts are evidence, not model output: they ship quoted-free
  // and the LLM can only add to them, never talk its way past them.
  const deterministicExact: FlaggedSkill[] = hardSkills
    .filter((keyword) => jobMatchesKeyword(job, keyword))
    .map((keyword) => ({ skill: keyword, evidence: null, source: "deterministic" as const }));

  const jobText = `${job.title}\n${job.description ?? ""}`;
  const haystack = normalize(jobText);

  // Cheap grounding hint for the model: lexicon skills the posting mentions
  // that the candidate does not list. The model still decides required vs
  // incidental — this only stops it hunting blind.
  const candidates = matchSkills(jobText)
    .filter((hit) => !profileCanonicals.has(hit.canonical.toLowerCase()))
    .map((hit) => hit.canonical)
    .slice(0, MAX_CANDIDATES);

  const system = [
    "You compare a candidate's hard skills against one job posting.",
    "exact: skills from the CANDIDATE list that the posting evidences the role uses.",
    "missingRequired: skills the posting explicitly requires (required, must-have, essential) that are NOT in the candidate list.",
    "missingNiceToHave: skills the posting lists as preferred or nice-to-have that are NOT in the candidate list.",
    "Every item needs evidence: a short quote copied verbatim from the posting.",
    "Only report skills actually named in the posting. Never invent a skill. If unsure, omit it.",
    "Reply with JSON only.",
  ].join(" ");

  const user = [
    `CANDIDATE HARD SKILLS: ${hardSkills.join(", ") || "(none listed)"}`,
    `CANDIDATE TITLES: ${profile.titles.join(", ") || profile.headline || "(none)"}`,
    `SKILLS MENTIONED IN POSTING (lexicon hint, may include incidental mentions): ${candidates.join(", ") || "(none)"}`,
    "",
    `POSTING: ${job.title} at ${job.company}${job.location ? ` (${job.location})` : ""}`,
    "DESCRIPTION:",
    (job.description ?? "").slice(0, MAX_DESCRIPTION_CHARS),
  ].join("\n");

  const result = await chat({
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0,
    // Long postings can produce a full 8+8+exact flag list; 1024 truncated
    // the JSON mid-object on real listings.
    maxTokens: 2048,
    // Per-role analysis is interactive: a hung model must fail in bounded time
    // rather than holding the button hostage for the full chat budget.
    timeoutMs: options.timeoutMs ?? 60_000,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    retryDelayMs: options.retryDelayMs,
    jsonSchema: { name: "job_gap_analysis", schema: ANALYSIS_SCHEMA as unknown as Record<string, unknown> },
  });

  const parsed = AnalysisSchema.safeParse(extractJson(result.text) ?? extractJson(result.reasoning));
  if (!parsed.success) {
    throw new Error(
      `model returned unusable JSON (${parsed.error.issues[0]?.message ?? "parse error"})`,
    );
  }

  const seen = new Set(deterministicExact.map((flag) => flag.skill.toLowerCase()));

  // One shared `seen` set across tiers: deterministic exacts seed it, and a
  // skill claimed as exact or required cannot reappear as nice-to-have.
  function validate(
    items: Array<{ skill: string; evidence: string }>,
    eligible: (canonical: string) => boolean,
  ): ValidatedFlag[] {
    const validated: ValidatedFlag[] = [];
    for (const item of items) {
      const skillRaw = item.skill.trim();
      const evidence = item.evidence.trim();
      if (!skillRaw || !evidence) continue;
      const evidenceIndex = haystack.indexOf(normalize(evidence));
      if (evidenceIndex < 0) continue;
      const canonical = canonicalSkill(skillRaw);
      const key = canonical.toLowerCase();
      if (seen.has(key) || !eligible(canonical)) continue;
      seen.add(key);
      validated.push({ skill: canonical, evidence, source: "llm", evidenceIndex });
    }
    return validated.sort((a, b) => a.evidenceIndex - b.evidenceIndex);
  }

  const inProfile = (canonical: string) => profileCanonicals.has(canonical.toLowerCase());
  const notInProfile = (canonical: string) => !inProfile(canonical);

  const llmExact = validate(parsed.data.exact, inProfile);
  const missingRequired = validate(parsed.data.missingRequired, notInProfile).slice(
    0,
    MAX_MISSING_PER_TIER,
  );
  const missingNiceToHave = validate(parsed.data.missingNiceToHave, notInProfile).slice(
    0,
    MAX_MISSING_PER_TIER,
  );

  const strip = (flags: ValidatedFlag[]): FlaggedSkill[] =>
    flags.map(({ skill, evidence, source }) => ({ skill, evidence, source }));

  const analysis: JobAnalysis = {
    jobId: job.id,
    exact: [...deterministicExact, ...strip(llmExact)],
    missingRequired: strip(missingRequired),
    missingNiceToHave: strip(missingNiceToHave),
  };
  console.log(
    `[G3:flags] analyze jobId=${job.id} exact=${analysis.exact.length} missingRequired=${analysis.missingRequired.length} missingNiceToHave=${analysis.missingNiceToHave.length}`,
  );
  return analysis;
}
