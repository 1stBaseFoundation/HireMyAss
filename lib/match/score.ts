import type { JobRow } from "@/lib/db/jobs";
import { isSoftSkill, skillAliases } from "@/lib/extract/lexicon";
import { priorityMultiplier, type KeywordPriorityMap } from "./priority";

/**
 * Ranking.
 *
 * Deliberately model-free: a 4B LLM scoring 2,600 jobs would take hours and be
 * less consistent than arithmetic. What matters here is that the number is
 * explainable — every point of a score must be attributable to a term the user
 * confirmed on the review screen, so `reasons` and `score` always reconcile.
 */

export interface RankingProfile {
  keywords: string[];
  titles: string[];
  locations: string[];
  location: string | null;
  seniority: string | null;
  yearsExperience: number | null;
  /** Review-screen decisions; absent entries rank as "normal". */
  keywordPriority?: KeywordPriorityMap;
}

/**
 * Deterministic skill flags for the results list: hard skills evidenced in
 * the posting (green), hard profile skills absent from it (red), and soft
 * skills evidenced (muted). The LLM "double check" pass adds per-role
 * required-skill gaps on top of this; it does not replace it.
 */
export interface SkillFlags {
  exact: string[];
  missing: string[];
  softMatched: string[];
}

export interface ScoreResult {
  score: number;
  reasons: string[];
  matchedKeywords: string[];
  titleMatches: string[];
  /** Keywords the user pinned that this job matched. */
  pinnedMatches: string[];
  skillFlags: SkillFlags;
  recencyDays: number | null;
}

export interface ScoreOptions {
  now?: number;
  idf?: Map<string, number>;
  titleMultiplier?: number;
  recencyHalfLifeDays?: number;
}

const DAY_MS = 86_400_000;

/**
 * Weights sum to 1. Tuned so role relevance beats incidental freshness.
 * Soft skills get a deliberately tiny slice (0.04): enough to order jobs
 * that are otherwise tied on hard skills, never enough to outrank one.
 * Profiles with no soft keywords give the slice back to hard keywords.
 */
const WEIGHTS = {
  keyword: 0.58,
  soft: 0.04,
  recency: 0.14,
  location: 0.14,
  seniority: 0.1,
} as const;

/** Word-boundary containment that also works for "c++", ".net" and "ci/cd". */
function mentions(haystack: string, term: string): boolean {
  if (!term) return false;
  if (/^[a-z0-9 ]+$/.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(haystack);
  }
  return haystack.includes(term);
}

/**
 * Alias-canonical match: a lexicon skill matches on any of its aliases in
 * either direction ("PostgreSQL" profile <-> "Postgres" posting). Free-text
 * terms not in the lexicon match literally, as before.
 */
function keywordInText(text: string, keyword: string): boolean {
  const aliases = skillAliases(keyword)?.filter((alias) => alias.length >= 2);
  if (aliases && aliases.length > 0) {
    return aliases.some((alias) => mentions(text, alias));
  }
  return mentions(text, keyword.toLowerCase());
}

/** Whether this posting evidences a profile keyword (alias-canonical). */
export function jobMatchesKeyword(
  job: Pick<JobRow, "title" | "description">,
  keyword: string,
): boolean {
  return keywordInText(`${job.title} ${job.description ?? ""}`.toLowerCase(), keyword);
}

/**
 * Inverse document frequency across the candidate set, so "React" (in 400 jobs)
 * counts far less than "Solidity" (in 3). Without this, every score is
 * dominated by whichever term is most common on the boards.
 */
export function buildIdf(jobs: JobRow[], keywords: string[]): Map<string, number> {
  const idf = new Map<string, number>();
  const total = Math.max(jobs.length, 1);

  for (const keyword of keywords) {
    const term = keyword.toLowerCase();
    if (term.length < 2) continue;
    let df = 0;
    for (const job of jobs) {
      const body = `${job.title} ${job.description ?? ""}`.toLowerCase();
      if (keywordInText(body, keyword)) df += 1;
    }
    idf.set(term, Math.log(1 + total / (1 + df)));
  }
  return idf;
}

export function scoreJob(
  job: JobRow,
  profile: RankingProfile,
  options: ScoreOptions = {},
): ScoreResult {
  const {
    now = Date.now(),
    idf = new Map<string, number>(),
    titleMultiplier = 5,
    recencyHalfLifeDays = 7,
  } = options;

  const title = job.title.toLowerCase();
  const body = `${job.title} ${job.description ?? ""}`.toLowerCase();

  // ---- keyword overlap (the bulk of the score)
  let hardPoints = 0;
  let softPoints = 0;
  const matchedKeywords: string[] = [];
  const titleMatches: string[] = [];
  const pinnedMatches: string[] = [];
  const exactHard: string[] = [];
  const missingHard: string[] = [];
  const softMatched: string[] = [];
  let hasSoftKeywords = false;

  for (const keyword of profile.keywords) {
    // A one-character "skill" is never evidence — it matches every stray letter
    // and silently dominates the score. The lexicon stops producing these, but
    // a profile saved before that fix can still contain them.
    if (keyword.trim().length < 2) continue;

    const term = keyword.toLowerCase();
    const soft = isSoftSkill(keyword);
    if (soft) hasSoftKeywords = true;
    const multiplier = priorityMultiplier(profile.keywordPriority, keyword);
    // Pinned terms dominate; softened terms still count as evidence but must
    // not be the reason a job outranks an exact role match.
    const weight = (titleMultiplier > 0 ? idf.get(term) ?? 1 : 1) * multiplier;
    const inTitle = keywordInText(title, keyword);
    const inBody = inTitle || keywordInText(body, keyword);
    if (!inBody) {
      if (!soft) missingHard.push(keyword);
      continue;
    }

    matchedKeywords.push(keyword);
    if (multiplier > 1) pinnedMatches.push(keyword);
    if (soft) softMatched.push(keyword);
    else exactHard.push(keyword);
    const gained = (inTitle ? titleMultiplier : 1) * weight;
    if (inTitle) titleMatches.push(keyword);
    if (soft) softPoints += gained;
    else hardPoints += gained;
  }

  // Flag ordering: pinned first, then title matches, then profile order.
  // Missing leads with pinned gaps — the skills the user said define the role.
  const rankFlag = (a: string, b: string): number => {
    const pinA = priorityMultiplier(profile.keywordPriority, a) > 1 ? 0 : 1;
    const pinB = priorityMultiplier(profile.keywordPriority, b) > 1 ? 0 : 1;
    if (pinA !== pinB) return pinA - pinB;
    const titleA = titleMatches.includes(a) ? 0 : 1;
    const titleB = titleMatches.includes(b) ? 0 : 1;
    return titleA - titleB;
  };
  exactHard.sort(rankFlag);
  missingHard.sort(rankFlag);

  // Saturating curve: 8 points ≈ 63%, 16 ≈ 86%, 24 ≈ 95%. Dividing by the
  // theoretical maximum (every keyword in every title) would leave realistic
  // jobs stuck near 8%, which reads as broken rather than strict.
  const keywordScore = 1 - Math.exp(-hardPoints / 8);
  const softScore = 1 - Math.exp(-softPoints / 8);

  // ---- recency
  const recencyDays =
    job.postedAt === null ? null : Math.max(0, (now - job.postedAt) / DAY_MS);
  const recencyScore =
    recencyDays === null ? 0.5 : Math.exp((-Math.LN2 * recencyDays) / recencyHalfLifeDays);

  // ---- location fit
  const jobLocation = (job.location ?? "").toLowerCase();
  const profilePlaces = [profile.location, ...profile.locations]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toLowerCase());

  let locationScore = 0.3;
  if (profilePlaces.some((place) => place && jobLocation.includes(place))) locationScore = 1;
  else if (job.remoteMode === "remote") locationScore = 0.6;

  // ---- seniority fit
  const seniorityScore =
    profile.seniority && mentions(body, profile.seniority.toLowerCase()) ? 1 : 0.5;

  const score = Math.round(
    100 *
      Math.min(
        1,
        // Relevance dominates. Recency was originally 0.2, which let a
        // "posted today" job with two generic keyword hits outrank an exact
        // role match posted two days ago — the wrong ordering for this tool,
        // especially since recency is already an explicit filter chip.
        (hasSoftKeywords ? WEIGHTS.keyword : WEIGHTS.keyword + WEIGHTS.soft) * keywordScore +
          (hasSoftKeywords ? WEIGHTS.soft : 0) * softScore +
          WEIGHTS.recency * recencyScore +
          WEIGHTS.location * locationScore +
          WEIGHTS.seniority * seniorityScore,
      ),
  );

  const reasons: string[] = [];
  if (pinnedMatches.length > 0) {
    reasons.push(`pinned: ${pinnedMatches.slice(0, 3).join(", ")}`);
  }
  if (titleMatches.length > 0) {
    reasons.push(`${titleMatches.slice(0, 3).join(", ")} in title`);
  }
  const otherMatches = matchedKeywords.filter((keyword) => !titleMatches.includes(keyword));
  if (otherMatches.length > 0) {
    reasons.push(otherMatches.slice(0, 3).join(", "));
  }
  if (recencyDays !== null) {
    reasons.push(
      recencyDays < 1
        ? "posted today"
        : `posted ${Math.floor(recencyDays)}d ago`,
    );
  } else {
    reasons.push("posting date unknown");
  }
  if (locationScore === 1) {
    const hit = profilePlaces.find((place) => place && jobLocation.includes(place));
    reasons.push(`location: ${hit}`);
  } else {
    reasons.push(job.remoteMode);
  }
  if (seniorityScore === 1 && profile.seniority) reasons.push(`${profile.seniority} match`);

  return {
    score: Math.max(0, Math.min(100, score)),
    reasons: reasons.slice(0, 5),
    matchedKeywords,
    titleMatches,
    pinnedMatches,
    skillFlags: { exact: exactHard, missing: missingHard, softMatched },
    recencyDays,
  };
}
