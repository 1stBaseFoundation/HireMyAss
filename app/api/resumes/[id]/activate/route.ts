import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { activateResume, listResumeSummaries } from "@/lib/db/profile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Switches the active résumé. The newly active résumé keeps its own
 * confirmation state: if it was never confirmed, search stays locked until
 * the review screen confirms it — switching is never a silent confirm.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const id = Number.parseInt((await params).id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "invalid résumé id" }, { status: 400 });
  }

  const db = getDb();
  const profile = activateResume(id, db);
  if (!profile) {
    return NextResponse.json({ error: `résumé ${id} not found` }, { status: 404 });
  }
  return NextResponse.json({ profile, resumes: listResumeSummaries(db), activeId: profile.id });
}
