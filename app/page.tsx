"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

interface SkillFlags {
  exact: string[];
  missing: string[];
  softMatched: string[];
}

interface RankedJob {
  id: number;
  title: string;
  company: string;
  location: string | null;
  remoteMode: string;
  employmentType: string;
  applyUrl: string;
  score: number;
  reasons: string[];
  skillFlags: SkillFlags;
  recencyDays: number | null;
}

interface FlaggedSkill {
  skill: string;
  evidence: string | null;
  source: "deterministic" | "llm";
}

interface JobAnalysis {
  jobId: number;
  exact: FlaggedSkill[];
  missingRequired: FlaggedSkill[];
  missingNiceToHave: FlaggedSkill[];
}

type AnalysisState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "done"; analysis: JobAnalysis }
  | { status: "error"; message: string };

function scoreTone(score: number): string {
  if (score >= 70) return "border-lime-400/40 bg-lime-400/10 text-lime-400";
  if (score >= 40) return "border-amber-400/40 bg-amber-400/10 text-amber-400";
  return "border-ink-700 bg-ink-850 text-ink-200";
}

function Chip({
  label,
  title,
  tone,
}: {
  label: string;
  title?: string | null;
  tone: "exact" | "missing" | "nice" | "soft";
}) {
  const tones: Record<string, string> = {
    exact: "border-lime-400/40 bg-lime-400/10 text-lime-400",
    missing: "border-rose-400/40 bg-rose-400/10 text-rose-400",
    nice: "border-ink-600 bg-ink-850 text-ink-400",
    soft: "border-ink-700 bg-ink-850 text-ink-400",
  };
  return (
    <span
      title={title ?? undefined}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${tones[tone]}`}
    >
      {tone === "exact" ? "✓" : tone === "missing" ? "✗" : null}
      {label}
    </span>
  );
}

export default function Home() {
  const [jobs, setJobs] = useState<RankedJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tookMs, setTookMs] = useState<number | null>(null);
  const [analyses, setAnalyses] = useState<Record<number, AnalysisState>>({});

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/jobs/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(refresh ? { refresh: true } : {}),
      });
      const body = (await response.json()) as {
        jobs?: RankedJob[];
        tookMs?: number;
        error?: string;
        code?: string;
      };
      if (response.status === 428 || body.code === "PROFILE_NOT_CONFIRMED") {
        setLocked(true);
        setJobs([]);
        return;
      }
      if (!response.ok) throw new Error(body.error ?? "search failed");
      setLocked(false);
      setJobs(body.jobs ?? []);
      setTookMs(typeof body.tookMs === "number" ? body.tookMs : null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function doubleCheck(jobId: number) {
    setAnalyses((current) => ({ ...current, [jobId]: { status: "checking" } }));
    try {
      const response = await fetch(`/api/jobs/${jobId}/analyze`, { method: "POST" });
      const body = (await response.json()) as JobAnalysis & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "analysis failed");
      setAnalyses((current) => ({ ...current, [jobId]: { status: "done", analysis: body } }));
    } catch (caught) {
      setAnalyses((current) => ({
        ...current,
        [jobId]: {
          status: "error",
          message: caught instanceof Error ? caught.message : String(caught),
        },
      }));
    }
  }

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-6 py-12">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight">
            HireMyAss
            <span className="ml-2 text-sm font-normal text-ink-400">job prospect pooler</span>
          </h1>
          <p className="max-w-2xl text-sm leading-relaxed text-ink-200">
            Ranked against your active résumé. Green chips are skills the posting evidences;
            run <em>Double check</em> on a role to flag what it requires that you don&apos;t list.
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href="/profile"
            className="rounded-lg border border-ink-700 px-4 py-2 text-sm text-ink-200 hover:border-ink-600"
          >
            Review résumé
          </Link>
          {!locked && (
            <button
              type="button"
              disabled={loading}
              onClick={() => void load(true)}
              className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-ink-50 hover:bg-accent-500 disabled:opacity-50"
            >
              {loading ? "Searching…" : "Refresh search"}
            </button>
          )}
        </div>
      </header>

      {error && (
        <p className="rounded-lg border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-400">
          {error}
        </p>
      )}

      {loading && jobs.length === 0 ? (
        <p className="text-sm text-ink-400">Searching boards — first run may take a while…</p>
      ) : locked ? (
        <section className="rounded-xl border border-amber-400/40 bg-amber-400/10 px-4 py-4 text-sm text-amber-400">
          Search is locked.{" "}
          <Link href="/profile" className="underline">
            Review and confirm your active résumé
          </Link>{" "}
          (including its work arrangement) to unlock ranking.
        </section>
      ) : (
        <>
          <ul className="flex flex-col gap-3">
            {jobs.map((job) => {
              const analysis = analyses[job.id] ?? ({ status: "idle" } as AnalysisState);
              const exactSkills =
                analysis.status === "done"
                  ? analysis.analysis.exact.map((flag) => flag.skill)
                  : job.skillFlags.exact;
              return (
                <li
                  key={job.id}
                  className="rounded-xl border border-ink-700 bg-ink-900 px-4 py-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <a
                        href={job.applyUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sm font-medium text-ink-50 hover:underline"
                      >
                        {job.title}
                      </a>
                      <p className="mt-0.5 truncate text-xs text-ink-400">
                        {job.company}
                        {job.location ? ` · ${job.location}` : ""} · {job.remoteMode} ·{" "}
                        {job.employmentType.replace(/_/g, " ")}
                        {job.recencyDays !== null
                          ? ` · ${job.recencyDays < 1 ? "posted today" : `posted ${Math.floor(job.recencyDays)}d ago`}`
                          : ""}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full border px-2.5 py-1 font-mono text-xs ${scoreTone(job.score)}`}
                      title={job.reasons.join(" · ")}
                    >
                      {job.score}
                    </span>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    {exactSkills.map((skill) => (
                      <Chip
                        key={skill}
                        label={skill}
                        tone="exact"
                        title={
                          analysis.status === "done"
                            ? (analysis.analysis.exact.find((f) => f.skill === skill)
                                ?.evidence ?? undefined)
                            : undefined
                        }
                      />
                    ))}
                    {job.skillFlags.softMatched.map((skill) => (
                      <Chip key={skill} label={skill} tone="soft" />
                    ))}

                    {analysis.status === "done" && (
                      <>
                        {analysis.analysis.missingRequired.map((flag) => (
                          <Chip
                            key={flag.skill}
                            label={flag.skill}
                            tone="missing"
                            title={flag.evidence}
                          />
                        ))}
                        {analysis.analysis.missingNiceToHave.map((flag) => (
                          <Chip
                            key={flag.skill}
                            label={`${flag.skill} (nice to have)`}
                            tone="nice"
                            title={flag.evidence}
                          />
                        ))}
                      </>
                    )}

                    <button
                      type="button"
                      disabled={analysis.status === "checking"}
                      onClick={() => void doubleCheck(job.id)}
                      className="ml-auto rounded-full border border-ink-700 px-3 py-1 text-xs text-ink-200 hover:border-ink-600 disabled:opacity-50"
                    >
                      {analysis.status === "checking"
                        ? "Checking…"
                        : analysis.status === "done"
                          ? "Re-check"
                          : analysis.status === "error"
                            ? "Try again"
                            : "Double check"}
                    </button>
                  </div>

                  {analysis.status === "done" &&
                    analysis.analysis.missingRequired.length === 0 &&
                    analysis.analysis.missingNiceToHave.length === 0 && (
                      <p className="mt-2 text-xs text-lime-400">
                        Double-checked: no required-skill gaps found in this posting.
                      </p>
                    )}
                  {analysis.status === "error" && (
                    <p className="mt-2 text-xs text-rose-400">
                      Analysis unavailable — {analysis.message}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>

          {jobs.length === 0 && !loading && (
            <p className="text-sm text-ink-400">
              No jobs matched yet. Try <em>Refresh search</em> to pull fresh boards.
            </p>
          )}
          {tookMs !== null && (
            <p className="font-mono text-xs text-ink-400">
              {jobs.length} jobs · searched in {tookMs} ms
            </p>
          )}
        </>
      )}
    </main>
  );
}
