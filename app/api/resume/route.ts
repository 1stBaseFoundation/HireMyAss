import { NextResponse } from "next/server";
import { ingestResume } from "@/lib/extract/pipeline";
import {
  deleteResume,
  getProfile,
  getResume,
  listResumeSummaries,
} from "@/lib/db/profile";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 25 * 1024 * 1024;
const ALLOWED = /\.(pdf|docx|txt|md)$/i;

/**
 * The active parsed résumé plus the full résumé list, so the review screen
 * can render its switcher from one call. `profile` is null before the first
 * upload.
 */
export async function GET() {
  try {
    const db = getDb();
    return NextResponse.json({
      profile: getProfile(db),
      resumes: listResumeSummaries(db),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "failed to read profile" },
      { status: 500 },
    );
  }
}

/**
 * Upload a résumé.
 *
 * By default the file becomes a *new* résumé and is made active (one-pagers
 * for different roles sit side by side). Send a `resumeId` form field to
 * re-parse that résumé in place instead — confirmed values are then
 * reconciled, exactly as a re-upload used to behave. Optional `label` and
 * `targetRole` fields name a new résumé.
 */
export async function POST(request: Request) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "expected multipart/form-data with a `file` field" },
      { status: 400 },
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "missing `file` field" }, { status: 400 });
  }
  if (file.size === 0) {
    return NextResponse.json({ error: "file is empty" }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: `file too large (${(file.size / 1024 / 1024).toFixed(1)} MB, max 25 MB)` },
      { status: 413 },
    );
  }
  if (!ALLOWED.test(file.name)) {
    return NextResponse.json(
      { error: `unsupported file type "${file.name}" — use PDF, DOCX or TXT` },
      { status: 415 },
    );
  }

  const labelRaw = form.get("label");
  const targetRoleRaw = form.get("targetRole");
  const resumeIdRaw = form.get("resumeId");
  const label = typeof labelRaw === "string" && labelRaw.trim() ? labelRaw.trim().slice(0, 120) : null;
  const targetRole =
    typeof targetRoleRaw === "string" && targetRoleRaw.trim()
      ? targetRoleRaw.trim().slice(0, 200)
      : null;

  let resumeId: number | null = null;
  if (typeof resumeIdRaw === "string" && resumeIdRaw.trim()) {
    resumeId = Number.parseInt(resumeIdRaw, 10);
    if (!Number.isInteger(resumeId) || resumeId <= 0) {
      return NextResponse.json({ error: "invalid `resumeId` field" }, { status: 400 });
    }
    if (!getResume(resumeId, getDb())) {
      return NextResponse.json({ error: `résumé ${resumeId} not found` }, { status: 404 });
    }
  }

  try {
    const buffer = new Uint8Array(await file.arrayBuffer());
    const result = await ingestResume(buffer, file.name, {
      resumeId,
      label,
      targetRole,
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "resume ingest failed",
      },
      { status: 422 },
    );
  }
}

/**
 * Deletes one résumé — the active one by default, or `?id=<n>` for a specific
 * résumé. When the active résumé goes away the oldest remaining one is
 * promoted, so there is always a definite search target while résumés remain.
 */
export async function DELETE(request: Request) {
  try {
    const db = getDb();
    const idParam = new URL(request.url).searchParams.get("id");
    const targetId = idParam !== null ? Number.parseInt(idParam, 10) : null;
    if (idParam !== null && (targetId === null || !Number.isInteger(targetId) || targetId <= 0)) {
      return NextResponse.json({ error: "invalid `id` query parameter" }, { status: 400 });
    }

    const active = getProfile(db);
    const id = targetId ?? active?.id ?? null;
    if (id === null) {
      return NextResponse.json({ ok: true });
    }
    const deleted = deleteResume(id, db);
    return NextResponse.json({ ok: true, deleted, deletedId: id });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "failed to clear profile" },
      { status: 500 },
    );
  }
}
