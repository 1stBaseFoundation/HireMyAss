import type { DatabaseSync } from "node:sqlite";
import { bool, getDb, nowMs, parseJson, transaction } from "./index";
import {
  normalizePriorities,
  prunePriorities,
  type KeywordPriorityMap,
} from "@/lib/match/priority";

/**
 * Work arrangement chosen on the review screen ("remote / hybrid / on-site").
 * Empty means "no preference" — search then applies no arrangement filter.
 * Values intentionally mirror `RemoteModeFilter` in lib/sources/types so a
 * confirmed preference can be dropped straight into JobFilters.remoteModes.
 */
export type PreferredRemoteMode = "remote" | "hybrid" | "onsite";

export const PREFERRED_REMOTE_MODES: readonly PreferredRemoteMode[] = [
  "remote",
  "hybrid",
  "onsite",
];

/** Keeps only known arrangement values, deduped, order preserved. */
export function normalizePreferredRemoteModes(value: unknown): PreferredRemoteMode[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<PreferredRemoteMode>();
  const result: PreferredRemoteMode[] = [];
  for (const item of value) {
    if (item === "remote" || item === "hybrid" || item === "onsite") {
      if (!seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
  }
  return result;
}

export interface Profile {
  /** Résumé row id in the `resumes` table; null for hand-built snapshots. */
  id: number | null;
  /** User-facing name for this résumé (e.g. "Backend & Node.js"). */
  label: string | null;
  /** Role this résumé targets, when the user named one. */
  targetRole: string | null;
  fullName: string | null;
  headline: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  yearsExperience: number | null;
  seniority: string | null;
  rawText: string;
  keywords: string[];
  titles: string[];
  locations: string[];
  sourceFile: string | null;
  parseMethod: string | null;
  /** NULL until the user confirms the parse on the review screen. */
  confirmedAt: number | null;
  /** Per-field provenance/confidence, produced by the review stage. */
  confidence: Record<string, unknown>;
  /** User decisions from the review screen; only non-default entries are stored. */
  keywordPriority: KeywordPriorityMap;
  /** Work-arrangement preference confirmed on the review screen. */
  preferredRemoteModes: PreferredRemoteMode[];
  /** Exactly one résumé is active; it is the one search runs against. */
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

export type ProfileInput = Omit<
  Profile,
  | "id"
  | "createdAt"
  | "updatedAt"
  | "confirmedAt"
  | "confidence"
  | "keywordPriority"
  | "label"
  | "targetRole"
  | "preferredRemoteModes"
  | "isActive"
> & {
  label?: string | null;
  targetRole?: string | null;
  preferredRemoteModes?: PreferredRemoteMode[];
};

export interface SaveProfileOptions {
  /**
   * Keep an existing confirmation. Any fresh parse or edit resets it by default,
   * because changing the profile changes what the search will be run with.
   */
  keepConfirmation?: boolean;
  confidence?: Record<string, unknown>;
  /** Replaces the stored priority map. Omit to keep whatever the user chose. */
  keywordPriority?: KeywordPriorityMap;
  /** Target an existing résumé by id instead of the active one. */
  resumeId?: number | null;
  label?: string | null;
  targetRole?: string | null;
  /** Replaces the stored arrangement preference. Omit to keep the current one. */
  preferredRemoteModes?: PreferredRemoteMode[];
  /** Make the written résumé the active one (create/update paths). */
  activate?: boolean;
}

/** Lightweight list entry for the résumé switcher — no raw text or grades. */
export interface ResumeSummary {
  id: number;
  label: string | null;
  targetRole: string | null;
  headline: string | null;
  sourceFile: string | null;
  confirmedAt: number | null;
  preferredRemoteModes: PreferredRemoteMode[];
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

interface RawResumeRow {
  id: number;
  label: string | null;
  target_role: string | null;
  full_name: string | null;
  headline: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  years_experience: number | null;
  seniority: string | null;
  raw_text: string;
  keywords_json: string;
  titles_json: string;
  locations_json: string;
  source_file: string | null;
  parse_method: string | null;
  confirmed_at: number | null;
  confidence_json: string;
  keyword_priority_json: string;
  preferred_remote_modes_json: string;
  is_active: number;
  created_at: number;
  updated_at: number;
}

function rowToProfile(row: RawResumeRow): Profile {
  return {
    id: row.id,
    label: row.label,
    targetRole: row.target_role,
    fullName: row.full_name,
    headline: row.headline,
    email: row.email,
    phone: row.phone,
    location: row.location,
    yearsExperience: row.years_experience,
    seniority: row.seniority,
    rawText: row.raw_text,
    keywords: parseJson<string[]>(row.keywords_json, []),
    titles: parseJson<string[]>(row.titles_json, []),
    locations: parseJson<string[]>(row.locations_json, []),
    sourceFile: row.source_file,
    parseMethod: row.parse_method,
    confirmedAt: row.confirmed_at,
    confidence: parseJson<Record<string, unknown>>(row.confidence_json, {}),
    keywordPriority: normalizePriorities(
      parseJson<Record<string, unknown>>(row.keyword_priority_json, {}),
    ),
    preferredRemoteModes: normalizePreferredRemoteModes(
      parseJson<unknown>(row.preferred_remote_modes_json, []),
    ),
    isActive: bool.from(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSummary(row: RawResumeRow): ResumeSummary {
  return {
    id: row.id,
    label: row.label,
    targetRole: row.target_role,
    headline: row.headline,
    sourceFile: row.source_file,
    confirmedAt: row.confirmed_at,
    preferredRemoteModes: normalizePreferredRemoteModes(
      parseJson<unknown>(row.preferred_remote_modes_json, []),
    ),
    isActive: bool.from(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getResume(id: number, db: DatabaseSync = getDb()): Profile | null {
  const row = db.prepare("SELECT * FROM resumes WHERE id = ?").get(id) as RawResumeRow | undefined;
  return row ? rowToProfile(row) : null;
}

/**
 * The active résumé — the one search runs against. Falls back to the oldest
 * résumé if the active flag is somehow unset, so callers never see a phantom
 * "no profile" while résumés exist.
 */
export function getProfile(db: DatabaseSync = getDb()): Profile | null {
  const active = db.prepare("SELECT * FROM resumes WHERE is_active = 1").get() as
    | RawResumeRow
    | undefined;
  if (active) return rowToProfile(active);
  const oldest = db.prepare("SELECT * FROM resumes ORDER BY id ASC LIMIT 1").get() as
    | RawResumeRow
    | undefined;
  return oldest ? rowToProfile(oldest) : null;
}

export function listResumes(db: DatabaseSync = getDb()): Profile[] {
  const rows = db
    .prepare("SELECT * FROM resumes ORDER BY is_active DESC, id ASC")
    .all() as unknown as RawResumeRow[];
  return rows.map(rowToProfile);
}

export function listResumeSummaries(db: DatabaseSync = getDb()): ResumeSummary[] {
  const rows = db
    .prepare("SELECT * FROM resumes ORDER BY is_active DESC, id ASC")
    .all() as unknown as RawResumeRow[];
  return rows.map(rowToSummary);
}

function resolvePriorities(
  existing: RawResumeRow | undefined,
  options: SaveProfileOptions,
  keywords: string[],
): KeywordPriorityMap {
  // Priorities belong to the user, not to the parse: keep what they chose
  // unless the caller explicitly replaces it, then drop terms that are gone.
  return prunePriorities(
    options.keywordPriority ??
      normalizePriorities(parseJson<Record<string, unknown>>(existing?.keyword_priority_json, {})),
    keywords,
  );
}

function resolveConfidenceJson(
  existing: RawResumeRow | undefined,
  options: SaveProfileOptions,
): string {
  if (options.confidence !== undefined) return JSON.stringify(options.confidence);
  return existing?.confidence_json ?? "{}";
}

function resolvePreferredModes(
  existing: RawResumeRow | undefined,
  options: SaveProfileOptions,
  input: ProfileInput,
): PreferredRemoteMode[] {
  if (options.preferredRemoteModes !== undefined) {
    return normalizePreferredRemoteModes(options.preferredRemoteModes);
  }
  if (input.preferredRemoteModes !== undefined) {
    return normalizePreferredRemoteModes(input.preferredRemoteModes);
  }
  return existing
    ? normalizePreferredRemoteModes(parseJson<unknown>(existing.preferred_remote_modes_json, []))
    : [];
}

const INSERT_RESUME = `INSERT INTO resumes (
     label, target_role, full_name, headline, email, phone, location,
     years_experience, seniority, raw_text, keywords_json, titles_json,
     locations_json, source_file, parse_method, confirmed_at, confidence_json,
     keyword_priority_json, preferred_remote_modes_json, is_active, created_at, updated_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPDATE_RESUME = `UPDATE resumes SET
     label = ?, target_role = ?, full_name = ?, headline = ?, email = ?, phone = ?,
     location = ?, years_experience = ?, seniority = ?, raw_text = ?,
     keywords_json = ?, titles_json = ?, locations_json = ?, source_file = ?,
     parse_method = ?, confirmed_at = ?, confidence_json = ?,
     keyword_priority_json = ?, preferred_remote_modes_json = ?, updated_at = ?
   WHERE id = ?`;

/** Adds a new résumé. Activates it (the default) unless told not to. */
export function createResume(
  input: ProfileInput,
  db: DatabaseSync = getDb(),
  options: SaveProfileOptions = {},
): Profile {
  const saved = transaction(db, () => {
    const ts = nowMs();
    const count = db.prepare("SELECT COUNT(*) AS n FROM resumes").get() as { n: number };
    // The first résumé ever stored must be active whatever the caller asked.
    const activate = Number(count.n) === 0 || options.activate !== false;
    if (activate) {
      db.prepare("UPDATE resumes SET is_active = 0 WHERE is_active = 1").run();
    }

    const info = db.prepare(INSERT_RESUME).run(
      options.label ?? input.label ?? null,
      options.targetRole ?? input.targetRole ?? null,
      input.fullName,
      input.headline,
      input.email,
      input.phone,
      input.location,
      input.yearsExperience,
      input.seniority,
      input.rawText,
      JSON.stringify(input.keywords),
      JSON.stringify(input.titles),
      JSON.stringify(input.locations),
      input.sourceFile,
      input.parseMethod,
      null,
      resolveConfidenceJson(undefined, options),
      JSON.stringify(resolvePriorities(undefined, options, input.keywords)),
      JSON.stringify(resolvePreferredModes(undefined, options, input)),
      bool.to(activate),
      ts,
      ts,
    );
    return getResume(Number(info.lastInsertRowid), db);
  });

  if (!saved) throw new Error("résumé vanished immediately after write");
  return saved;
}

/** Rewrites one résumé in place. Returns null when the id does not exist. */
export function updateResume(
  id: number,
  input: ProfileInput,
  db: DatabaseSync = getDb(),
  options: SaveProfileOptions = {},
): Profile | null {
  const saved = transaction(db, () => {
    const existing = db.prepare("SELECT * FROM resumes WHERE id = ?").get(id) as
      | RawResumeRow
      | undefined;
    if (!existing) return null;

    const ts = nowMs();
    db.prepare(UPDATE_RESUME).run(
      options.label ?? input.label ?? existing.label,
      options.targetRole ?? input.targetRole ?? existing.target_role,
      input.fullName,
      input.headline,
      input.email,
      input.phone,
      input.location,
      input.yearsExperience,
      input.seniority,
      input.rawText,
      JSON.stringify(input.keywords),
      JSON.stringify(input.titles),
      JSON.stringify(input.locations),
      input.sourceFile,
      input.parseMethod,
      // A fresh parse/edit withdraws confirmation unless explicitly kept:
      // what search would run with has changed.
      options.keepConfirmation ? existing.confirmed_at : null,
      resolveConfidenceJson(existing, options),
      JSON.stringify(resolvePriorities(existing, options, input.keywords)),
      JSON.stringify(resolvePreferredModes(existing, options, input)),
      ts,
      id,
    );

    if (options.activate) {
      db.prepare("UPDATE resumes SET is_active = 0 WHERE is_active = 1 AND id != ?").run(id);
      db.prepare("UPDATE resumes SET is_active = 1 WHERE id = ?").run(id);
    }
    return getResume(id, db);
  });

  return saved;
}

/**
 * Back-compatible write used by the classic single-résumé flow: updates the
 * active résumé in place, creating the first one when none exists yet.
 * Pass `resumeId` to target a specific résumé, or use createResume() to add
 * a new one alongside the others.
 */
export function saveProfile(
  input: ProfileInput,
  db: DatabaseSync = getDb(),
  options: SaveProfileOptions = {},
): Profile {
  if (options.resumeId !== null && options.resumeId !== undefined) {
    const updated = updateResume(options.resumeId, input, db, options);
    if (!updated) throw new Error(`résumé ${options.resumeId} not found`);
    return updated;
  }

  const active = getProfile(db);
  if (!active || active.id === null) {
    return createResume(input, db, options);
  }
  const updated = updateResume(active.id, input, db, options);
  if (!updated) throw new Error("profile vanished immediately after write");
  return updated;
}

/** Makes one résumé the active one. Returns the newly active résumé. */
export function activateResume(id: number, db: DatabaseSync = getDb()): Profile | null {
  const activated = transaction(db, () => {
    const existing = db.prepare("SELECT id FROM resumes WHERE id = ?").get(id);
    if (!existing) return null;
    const ts = nowMs();
    db.prepare("UPDATE resumes SET is_active = 0, updated_at = ? WHERE is_active = 1").run(ts);
    db.prepare("UPDATE resumes SET is_active = 1, updated_at = ? WHERE id = ?").run(ts, id);
    return getResume(id, db);
  });
  return activated;
}

/**
 * Deletes a résumé. Deleting the active one promotes the oldest remaining
 * résumé so search always has a definite target.
 */
export function deleteResume(id: number, db: DatabaseSync = getDb()): boolean {
  const result = transaction(db, () => {
    const existing = db.prepare("SELECT * FROM resumes WHERE id = ?").get(id) as
      | RawResumeRow
      | undefined;
    if (!existing) return { deleted: false, promoted: null as number | null };

    const wasActive = bool.from(existing.is_active);
    db.prepare("DELETE FROM resumes WHERE id = ?").run(id);

    let promoted: number | null = null;
    if (wasActive) {
      const next = db.prepare("SELECT id FROM resumes ORDER BY id ASC LIMIT 1").get() as
        | { id: number }
        | undefined;
      if (next) {
        db.prepare("UPDATE resumes SET is_active = 1 WHERE id = ?").run(next.id);
        promoted = next.id;
      }
    }
    return { deleted: true, promoted };
  });

  return result.deleted;
}

/** Renames / retargets a résumé without touching its parse. */
export function updateResumeMeta(
  id: number,
  meta: {
    label?: string | null;
    targetRole?: string | null;
    preferredRemoteModes?: PreferredRemoteMode[];
  },
  db: DatabaseSync = getDb(),
): Profile | null {
  const existing = getResume(id, db);
  if (!existing) return null;
  const ts = nowMs();
  db.prepare(
    `UPDATE resumes SET label = ?, target_role = ?, preferred_remote_modes_json = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    meta.label !== undefined ? meta.label : existing.label,
    meta.targetRole !== undefined ? meta.targetRole : existing.targetRole,
    JSON.stringify(
      meta.preferredRemoteModes !== undefined
        ? normalizePreferredRemoteModes(meta.preferredRemoteModes)
        : existing.preferredRemoteModes,
    ),
    ts,
    id,
  );
  return getResume(id, db);
}

/**
 * Marks a résumé as reviewed. This is the gate that unlocks searching: until
 * it happens the parse is a draft and no vacancy query may run against it.
 * Defaults to the active résumé; pass a resumeId to confirm a specific one.
 */
export function confirmProfile(
  db: DatabaseSync = getDb(),
  resumeId?: number | null,
): Profile | null {
  const target =
    resumeId !== null && resumeId !== undefined ? getResume(resumeId, db) : getProfile(db);
  if (!target || target.id === null) return null;

  const ts = nowMs();
  db.prepare("UPDATE resumes SET confirmed_at = ?, updated_at = ? WHERE id = ?").run(
    ts,
    ts,
    target.id,
  );
  return getResume(target.id, db);
}

/** Withdraws confirmation (used when the résumé is re-parsed). */
export function unconfirmProfile(
  db: DatabaseSync = getDb(),
  resumeId?: number | null,
): Profile | null {
  const target =
    resumeId !== null && resumeId !== undefined ? getResume(resumeId, db) : getProfile(db);
  if (!target || target.id === null) return null;

  const ts = nowMs();
  db.prepare("UPDATE resumes SET confirmed_at = NULL, updated_at = ? WHERE id = ?").run(
    ts,
    target.id,
  );
  return getResume(target.id, db);
}

export function isProfileConfirmed(profile: Profile | null): boolean {
  return Boolean(profile && profile.confirmedAt);
}

/** Thrown when a search is attempted before the user has reviewed the parse. */
export class ProfileNotConfirmedError extends Error {
  readonly code = "PROFILE_NOT_CONFIRMED";
  constructor() {
    super(
      "profile has not been reviewed yet — open /profile, check the extracted terms, then confirm before searching",
    );
    this.name = "ProfileNotConfirmedError";
  }
}

/** The résumé ranking is allowed to use (active by default). */
export function getConfirmedProfile(
  db: DatabaseSync = getDb(),
  resumeId?: number | null,
): Profile {
  const profile =
    resumeId !== null && resumeId !== undefined ? getResume(resumeId, db) : getProfile(db);
  if (!profile) throw new ProfileNotConfirmedError();
  if (!profile.confirmedAt) throw new ProfileNotConfirmedError();
  return profile;
}

/** Applies a keyword-level edit (used by the chat `refine_profile` tool). */
export function updateProfileKeywords(
  keywords: string[],
  db: DatabaseSync = getDb(),
  resumeId?: number | null,
): Profile | null {
  const current =
    resumeId !== null && resumeId !== undefined ? getResume(resumeId, db) : getProfile(db);
  if (!current || current.id === null) return null;
  // An edit changes the search terms, so confirmation must be re-given.
  return updateResume(current.id, toProfileInput(current, keywords), db);
}

/** Narrow a full Profile row back to a writable input, overriding keywords. */
export function toProfileInput(profile: Profile, keywords?: string[]): ProfileInput {
  return {
    label: profile.label,
    targetRole: profile.targetRole,
    fullName: profile.fullName,
    headline: profile.headline,
    email: profile.email,
    phone: profile.phone,
    location: profile.location,
    yearsExperience: profile.yearsExperience,
    seniority: profile.seniority,
    rawText: profile.rawText,
    keywords: keywords ?? profile.keywords,
    titles: profile.titles,
    locations: profile.locations,
    sourceFile: profile.sourceFile,
    parseMethod: profile.parseMethod,
    preferredRemoteModes: profile.preferredRemoteModes,
  };
}
