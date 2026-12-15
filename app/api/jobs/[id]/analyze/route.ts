import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getJob } from "@/lib/db/jobs";
import { getConfirmedProfile, ProfileNotConfirmedError } from "@/lib/db/profile";
import { analyzeJobGaps } from "@/lib/match/analyze";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

/**
 * Per-role "double check": the manual LLM pass that flags required skills
 * this posting demands but the confirmed profile does not list.
 *
 * Deliberately separate from search (which stays deterministic and instant)
 * and uncached: each click re-runs the analysis against the current profile.
 * The response carries evidence quotes for every LLM flag; the analysis
 * module drops flags whose quotes cannot be found in the posting.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const id = Number.parseInt((await params).id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "invalid job id" }, { status: 400 });
  }

  const db = getDb();
  const job = getJob(id, db);
  if (!job) {
    return NextResponse.json({ error: `job ${id} not found` }, { status: 404 });
  }

  let profile;
  try {
    profile = getConfirmedProfile(db);
  } catch (error) {
    if (error instanceof ProfileNotConfirmedError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 428 },
      );
    }
    throw error;
  }

  try {
    const analysis = await analyzeJobGaps(profile, job, { signal: request.signal });
    return NextResponse.json(analysis);
  } catch (error) {
    const message = error instanceof Error ? error.message : "analysis failed";
    return NextResponse.json(
      { error: `analysis unavailable — ${message.slice(0, 200)}`, code: "ANALYSIS_UNAVAILABLE" },
      { status: 502 },
    );
  }
}
