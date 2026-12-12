import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  deleteResume,
  getResume,
  listResumeSummaries,
  updateResumeMeta,
} from "@/lib/db/profile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MetaSchema = z.object({
  label: z.string().trim().min(1).max(120).nullable().optional(),
  targetRole: z.string().trim().min(1).max(200).nullable().optional(),
  preferredRemoteModes: z.array(z.enum(["remote", "hybrid", "onsite"])).max(3).optional(),
});

function parseId(raw: string): number | null {
  const id = Number.parseInt(raw, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const id = parseId((await params).id);
  const db = getDb();
  const resume = id === null ? null : getResume(id, db);
  if (!resume) {
    return NextResponse.json({ error: `résumé ${id ?? "unknown"} not found` }, { status: 404 });
  }
  return NextResponse.json({ profile: resume });
}

/** Renames / retargets a résumé. Does not touch its parse or confirmation. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const id = parseId((await params).id);
  if (id === null) {
    return NextResponse.json({ error: "invalid résumé id" }, { status: 400 });
  }

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "expected a JSON body" }, { status: 400 });
  }

  const parsed = MetaSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid résumé payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  if (
    parsed.data.label === undefined &&
    parsed.data.targetRole === undefined &&
    parsed.data.preferredRemoteModes === undefined
  ) {
    return NextResponse.json({ error: "nothing to update" }, { status: 400 });
  }

  const db = getDb();
  const updated = updateResumeMeta(id, parsed.data, db);
  if (!updated) {
    return NextResponse.json({ error: `résumé ${id} not found` }, { status: 404 });
  }
  return NextResponse.json({ profile: updated });
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const id = parseId((await params).id);
  if (id === null) {
    return NextResponse.json({ error: "invalid résumé id" }, { status: 400 });
  }
  const db = getDb();
  const deleted = deleteResume(id, db);
  if (!deleted) {
    return NextResponse.json({ error: `résumé ${id} not found` }, { status: 404 });
  }
  return NextResponse.json({
    ok: true,
    deletedId: id,
    resumes: listResumeSummaries(db),
  });
}
