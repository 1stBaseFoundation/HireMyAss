import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getProfile, listResumeSummaries } from "@/lib/db/profile";
import { readConfidence } from "@/lib/extract/confidence";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The review screen's data source.
 *
 * Returns the active résumé's draft parse *and* its provenance, plus the
 * résumé list for the switcher. `confidence` is null only for profiles stored
 * before Phase 3.5 — the screen treats that as "nothing is graded yet" rather
 * than inventing confidence it does not have.
 */
export async function GET() {
  try {
    const db = getDb();
    const profile = getProfile(db);
    const resumes = listResumeSummaries(db);
    if (!profile) {
      return NextResponse.json({ profile: null, confidence: null, resumes, activeId: null });
    }
    return NextResponse.json({
      profile,
      confidence: readConfidence(profile.confidence),
      resumes,
      activeId: profile.id,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "failed to read profile" },
      { status: 500 },
    );
  }
}
