import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getProfile, listResumeSummaries } from "@/lib/db/profile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every stored résumé (summary form), active first, plus the active id. */
export async function GET() {
  try {
    const db = getDb();
    const active = getProfile(db);
    return NextResponse.json({
      resumes: listResumeSummaries(db),
      activeId: active?.id ?? null,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "failed to list résumés" },
      { status: 500 },
    );
  }
}
