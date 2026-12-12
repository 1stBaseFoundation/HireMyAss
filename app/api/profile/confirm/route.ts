import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  confirmProfile,
  getProfile,
  getResume,
  normalizePreferredRemoteModes,
  unconfirmProfile,
  updateResume,
  toProfileInput,
} from "@/lib/db/profile";
import { defaultConfirmedKeywords } from "@/lib/extract/confidence";
import { normalizePriorities } from "@/lib/match/priority";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Accepts the user-reviewed snapshot and marks the profile confirmed.
 *
 * This is the gate described in TODO.md "Review stage": nothing may search
 * against a draft parse. The body carries the *edited* values, so whatever the
 * user corrected on screen is exactly what ranking will use.
 *
 * With several résumés stored, the payload may name one via `resumeId`;
 * omitting it confirms the active résumé. `preferredRemoteModes` is the
 * work-arrangement choice made on the same screen: omit to keep the stored
 * preference, send a list (possibly empty) to replace it.
 */
const ConfirmSchema = z.object({
  resumeId: z.number().int().positive().optional(),
  fullName: z.string().max(120).nullable().optional(),
  headline: z.string().max(200).nullable().optional(),
  email: z.string().max(200).nullable().optional(),
  phone: z.string().max(60).nullable().optional(),
  location: z.string().max(120).nullable().optional(),
  yearsExperience: z.number().min(0).max(60).nullable().optional(),
  seniority: z.string().max(40).nullable().optional(),
  keywords: z.array(z.string().min(1).max(60)).max(80).optional(),
  titles: z.array(z.string().min(1).max(120)).max(30).optional(),
  locations: z.array(z.string().min(1).max(80)).max(30).optional(),
  /** Review-screen decisions: {"React":"pin","Communication":"soften"}. */
  keywordPriority: z
    .record(z.string().max(60), z.enum(["pin", "normal", "soften"]))
    .optional(),
  /** Work arrangement: any of remote / hybrid / onsite; [] = no preference. */
  preferredRemoteModes: z.array(z.enum(["remote", "hybrid", "onsite"])).max(3).optional(),
});

export async function POST(request: Request) {
  const db = getDb();

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    // An empty body is valid: "confirm exactly what was parsed".
  }

  const parsed = ConfirmSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid profile payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const edits = parsed.data;
  const existing =
    edits.resumeId !== undefined ? getResume(edits.resumeId, db) : getProfile(db);
  if (!existing || existing.id === null) {
    return NextResponse.json(
      { error: "no profile to confirm — upload a resume first" },
      { status: 404 },
    );
  }

  const base = toProfileInput(existing);
  const { keywordPriority, preferredRemoteModes, resumeId, ...fieldEdits } = edits;

  // An empty body means "confirm exactly what was parsed", and "exactly what
  // was parsed" excludes low-confidence terms — a model guess must never sneak
  // into ranking just because the reviewer pressed Confirm without touching it.
  if (fieldEdits.keywords === undefined) {
    fieldEdits.keywords = defaultConfirmedKeywords(existing.keywords, existing.confidence);
  }

  const merged = {
    ...base,
    ...Object.fromEntries(
      Object.entries(fieldEdits).filter(([, value]) => value !== undefined),
    ),
  } as typeof base;

  // Dedupe keywords case-insensitively while preserving the user's ordering.
  const seen = new Set<string>();
  merged.keywords = merged.keywords.filter((keyword) => {
    const key = keyword.trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const modes =
    preferredRemoteModes !== undefined
      ? normalizePreferredRemoteModes(preferredRemoteModes)
      : existing.preferredRemoteModes;
  updateResume(existing.id, merged, db, {
    // Confirming a specific résumé makes it the one search runs against.
    activate: resumeId !== undefined,
    keywordPriority: keywordPriority ? normalizePriorities(keywordPriority) : undefined,
    preferredRemoteModes: modes,
    // The edited snapshot is about to be confirmed below; saving it must not
    // first withdraw confirmation only for confirmProfile to re-add it — the
    // net state is the same, but keepConfirmation preserves created->confirmed
    // ordering semantics of a single save+confirm.
    keepConfirmation: true,
  });
  const confirmed = confirmProfile(db, existing.id);

  return NextResponse.json({ profile: confirmed });
}

/** Withdraws confirmation, e.g. after uploading a different resume. */
export async function DELETE() {
  const db = getDb();
  const profile = unconfirmProfile(db);
  // Fallback for databases with résumés but no active flag set (defensive;
  // unconfirmProfile already targets the oldest résumé in that case).
  if (!profile) {
    db.prepare("UPDATE resumes SET confirmed_at = NULL").run();
  }
  return NextResponse.json({ profile: getProfile(db) });
}
