import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * DATA_DIR is redirected before any route/pipeline module (and therefore
 * lib/env) loads, so these tests never touch the real database. Repository
 * tests additionally run against in-memory databases.
 */
process.env.DATA_DIR = path.join(process.cwd(), "data", "test-resumes-db");

const RESUME_TEXT = (name: string, skills: string) =>
  [
    name,
    "jane.doe@example.test | London",
    "Skills:",
    skills,
    "Work Experience",
    "Senior Developer",
    "Acme Ltd 2019 - present",
  ].join("\n");

type Repo = typeof import("@/lib/db/profile");
type ProfileInput = import("@/lib/db/profile").ProfileInput;
type PreferredRemoteMode = import("@/lib/db/profile").PreferredRemoteMode;
type DbModule = typeof import("@/lib/db");
type JobsModule = typeof import("@/lib/db/jobs");
type SearchModule = typeof import("@/lib/match/search");
type PipelineModule = typeof import("@/lib/extract/pipeline");

let repo: Repo;
let dbModule: DbModule;
let jobsModule: JobsModule;
let searchModule: SearchModule;
let pipelineModule: PipelineModule;
let routes: {
  resumes: typeof import("@/app/api/resumes/route");
  resumeById: typeof import("@/app/api/resumes/[id]/route");
  activate: typeof import("@/app/api/resumes/[id]/activate/route");
  profile: typeof import("@/app/api/profile/route");
  resume: typeof import("@/app/api/resume/route");
};

function input(overrides: Partial<ProfileInput> = {}): ProfileInput {
  return {
    label: "Backend",
    targetRole: "Backend Engineer",
    fullName: "Jane Doe",
    headline: "Senior Developer",
    email: "jane@example.test",
    phone: null,
    location: "London",
    yearsExperience: 8,
    seniority: "senior",
    rawText: "cv text",
    keywords: ["React", "TypeScript"],
    titles: ["Senior Developer"],
    locations: ["London"],
    sourceFile: "cv.txt",
    parseMethod: "plain",
    ...overrides,
  };
}

beforeAll(async () => {
  repo = await import("@/lib/db/profile");
  dbModule = await import("@/lib/db");
  jobsModule = await import("@/lib/db/jobs");
  searchModule = await import("@/lib/match/search");
  pipelineModule = await import("@/lib/extract/pipeline");
  routes = {
    resumes: await import("@/app/api/resumes/route"),
    resumeById: await import("@/app/api/resumes/[id]/route"),
    activate: await import("@/app/api/resumes/[id]/activate/route"),
    profile: await import("@/app/api/profile/route"),
    resume: await import("@/app/api/resume/route"),
  };
});

function freshDb() {
  const db = dbModule.openDatabase(":memory:");
  dbModule.migrate(db);
  return db;
}

describe("multi-résumé repository", () => {
  it("creates a new active résumé alongside existing ones", () => {
    const db = freshDb();
    const first = repo.createResume(input({ label: "First" }), db);
    expect(first.isActive).toBe(true);
    expect(repo.getProfile(db)?.id).toBe(first.id);

    const second = repo.createResume(
      input({ label: "Second", keywords: ["Node.js"] }),
      db,
      { preferredRemoteModes: ["remote"] },
    );
    expect(second.id).not.toBe(first.id);
    expect(second.isActive).toBe(true);
    expect(second.preferredRemoteModes).toEqual(["remote"]);

    // The first résumé is preserved and still carries its own parse.
    const reloadedFirst = repo.getResume(first.id!, db)!;
    expect(reloadedFirst.isActive).toBe(false);
    expect(reloadedFirst.keywords).toEqual(["React", "TypeScript"]);

    // getProfile follows the active flag, not insertion order.
    expect(repo.getProfile(db)?.id).toBe(second.id);

    const listed = repo.listResumes(db);
    expect(listed.map((r) => r.id)).toEqual([second.id, first.id]);

    const summaries = repo.listResumeSummaries(db);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({ id: second.id, label: "Second", isActive: true });
    expect(summaries[0]).not.toHaveProperty("rawText");
    db.close();
  });

  it("saveProfile keeps its single-résumé behaviour against the active résumé", () => {
    const db = freshDb();
    const created = repo.saveProfile(input({ label: "Only" }), db);
    const updated = repo.saveProfile(input({ label: "Only", headline: "Staff Engineer" }), db);
    expect(updated.id).toBe(created.id);
    expect(repo.listResumes(db)).toHaveLength(1);
    expect(repo.getProfile(db)?.headline).toBe("Staff Engineer");

    // With a resumeId it targets that résumé instead of the active one.
    const other = repo.createResume(input({ label: "Other" }), db);
    const targeted = repo.saveProfile(
      input({ label: "Other", headline: "Principal" }),
      db,
      { resumeId: other.id },
    );
    expect(targeted.id).toBe(other.id);
    expect(repo.getProfile(db)?.id).toBe(other.id);
    expect(() => repo.saveProfile(input(), db, { resumeId: 999_999 })).toThrow(/not found/);
    db.close();
  });

  it("keeps confirmation per résumé: switching active reopens the gate", () => {
    const db = freshDb();
    const a = repo.createResume(input({ label: "A" }), db);
    repo.confirmProfile(db, a.id);
    expect(repo.isProfileConfirmed(repo.getConfirmedProfile(db))).toBe(true);

    const b = repo.createResume(input({ label: "B" }), db);
    // B is active and never confirmed: search must stay locked.
    expect(repo.getProfile(db)?.id).toBe(b.id);
    expect(() => repo.getConfirmedProfile(db)).toThrow(repo.ProfileNotConfirmedError);

    // A kept its own confirmation and is usable again once active.
    repo.activateResume(a.id!, db);
    expect(repo.getConfirmedProfile(db).id).toBe(a.id);

    // Confirming a non-active résumé works by id without switching.
    repo.confirmProfile(db, b.id);
    expect(repo.getConfirmedProfile(db, b.id).id).toBe(b.id);
    expect(repo.getProfile(db)?.id).toBe(a.id);
    db.close();
  });

  it("activateResume enforces exactly one active row and rejects unknown ids", () => {
    const db = freshDb();
    const a = repo.createResume(input({ label: "A" }), db);
    const b = repo.createResume(input({ label: "B" }), db);

    const activated = repo.activateResume(a.id!, db)!;
    expect(activated.id).toBe(a.id);
    expect(activated.isActive).toBe(true);

    const activeCount = db
      .prepare("SELECT COUNT(*) AS n FROM resumes WHERE is_active = 1")
      .get() as { n: number };
    expect(Number(activeCount.n)).toBe(1);
    expect(repo.getResume(b.id!, db)?.isActive).toBe(false);

    expect(repo.activateResume(999_999, db)).toBeNull();
    db.close();
  });

  it("deleteResume promotes the oldest remaining résumé", () => {
    const db = freshDb();
    const a = repo.createResume(input({ label: "A" }), db);
    const b = repo.createResume(input({ label: "B" }), db);
    const c = repo.createResume(input({ label: "C" }), db);
    expect(repo.getProfile(db)?.id).toBe(c.id);

    // Deleting a non-active résumé leaves the active one alone.
    expect(repo.deleteResume(b.id!, db)).toBe(true);
    expect(repo.getProfile(db)?.id).toBe(c.id);

    // Deleting the active one promotes the oldest survivor.
    expect(repo.deleteResume(c.id!, db)).toBe(true);
    expect(repo.getProfile(db)?.id).toBe(a.id);

    expect(repo.deleteResume(999_999, db)).toBe(false);

    expect(repo.deleteResume(a.id!, db)).toBe(true);
    expect(repo.getProfile(db)).toBeNull();
    expect(repo.listResumes(db)).toEqual([]);
    db.close();
  });

  it("metadata edits rename without touching the parse or confirmation", () => {
    const db = freshDb();
    const a = repo.createResume(input({ label: "Old" }), db);
    repo.confirmProfile(db, a.id);

    const renamed = repo.updateResumeMeta(
      a.id!,
      { label: "New label", targetRole: "Platform Engineer", preferredRemoteModes: ["hybrid"] },
      db,
    )!;
    expect(renamed.label).toBe("New label");
    expect(renamed.targetRole).toBe("Platform Engineer");
    expect(renamed.preferredRemoteModes).toEqual(["hybrid"]);
    expect(renamed.keywords).toEqual(["React", "TypeScript"]);
    expect(renamed.confirmedAt).not.toBeNull();

    expect(repo.updateResumeMeta(999_999, { label: "x" }, db)).toBeNull();
    db.close();
  });

  it("normalizes arrangement preferences, dropping unknowns and duplicates", () => {
    expect(
      repo.normalizePreferredRemoteModes(["remote", "bogus", "remote", 42, null, "onsite"]),
    ).toEqual(["remote", "onsite"]);
    expect(repo.normalizePreferredRemoteModes("remote")).toEqual([]);
    expect(repo.normalizePreferredRemoteModes(undefined)).toEqual([]);
  });

  it("keyword edits withdraw only the edited résumé's confirmation", () => {
    const db = freshDb();
    const a = repo.createResume(input({ label: "A" }), db);
    repo.confirmProfile(db, a.id);
    const b = repo.createResume(input({ label: "B" }), db);
    repo.confirmProfile(db, b.id);

    repo.updateProfileKeywords(["React"], db, a.id);
    expect(repo.getResume(a.id!, db)?.confirmedAt).toBeNull();
    expect(repo.getResume(b.id!, db)?.confirmedAt).not.toBeNull();
    db.close();
  });
});

describe("work arrangement in search", () => {
  const NOW = Date.parse("2026-11-12T12:00:00Z");

  function seedJobs(db: ReturnType<typeof freshDb>) {
    const base = {
      source: "himalayas",
      location: "Remote, Europe",
      employmentType: "full_time" as const,
      description: "Build React and TypeScript apps.",
      postedAt: NOW - 86_400_000,
    };
    const remote = jobsModule.upsertJob(
      { ...base, sourceId: "r-1", title: "React Developer", company: "RemoteCo", remoteMode: "remote", applyUrl: "https://example.test/r" },
      db,
    );
    const hybrid = jobsModule.upsertJob(
      { ...base, sourceId: "h-1", title: "React Developer", company: "HybridCo", remoteMode: "hybrid", applyUrl: "https://example.test/h" },
      db,
    );
    const onsite = jobsModule.upsertJob(
      { ...base, sourceId: "o-1", title: "React Developer", company: "OnsiteCo", remoteMode: "onsite", applyUrl: "https://example.test/o" },
      db,
    );
    const unknown = jobsModule.upsertJob(
      { ...base, sourceId: "u-1", title: "React Developer", company: "UnknownCo", remoteMode: "unknown", applyUrl: "https://example.test/u" },
      db,
    );
    return { remote, hybrid, onsite, unknown };
  }

  function confirmedProfile(db: ReturnType<typeof freshDb>, modes: PreferredRemoteMode[]) {
    const created = repo.createResume(input(), db, { preferredRemoteModes: modes });
    repo.confirmProfile(db, created.id);
    return repo.getConfirmedProfile(db);
  }

  it("applies the confirmed preference as the default filter, keeping unknown-mode jobs", () => {
    const db = freshDb();
    const ids = seedJobs(db);
    const profile = confirmedProfile(db, ["remote"]);
    repo.confirmProfile(db, profile.id);

    const { jobs } = searchModule.searchJobs(repo.getConfirmedProfile(db), {}, db, NOW);
    const got = jobs.map((j) => j.id);
    expect(got).toContain(ids.remote.id);
    expect(got).toContain(ids.unknown.id);
    expect(got).not.toContain(ids.hybrid.id);
    expect(got).not.toContain(ids.onsite.id);
    db.close();
  });

  it("lets an explicit per-request filter override the stored preference", () => {
    const db = freshDb();
    const ids = seedJobs(db);
    const profile = confirmedProfile(db, ["remote"]);
    repo.confirmProfile(db, profile.id);
    const confirmed = repo.getConfirmedProfile(db);

    const onsiteOnly = searchModule.searchJobs(
      confirmed,
      { filters: { remoteModes: ["onsite"] } },
      db,
      NOW,
    );
    const got = onsiteOnly.jobs.map((j) => j.id);
    expect(got).toContain(ids.onsite.id);
    expect(got).toContain(ids.unknown.id);
    expect(got).not.toContain(ids.remote.id);
    db.close();
  });

  it("applies no arrangement filter when the preference is empty", () => {
    const db = freshDb();
    const ids = seedJobs(db);
    const profile = confirmedProfile(db, []);
    repo.confirmProfile(db, profile.id);

    const { jobs } = searchModule.searchJobs(repo.getConfirmedProfile(db), {}, db, NOW);
    const got = jobs.map((j) => j.id);
    expect(got).toEqual(expect.arrayContaining([ids.remote.id, ids.hybrid.id, ids.onsite.id, ids.unknown.id]));
    db.close();
  });
});

describe("pipeline multi-résumé ingest", () => {
  let db: ReturnType<typeof dbModule.getDb>;
  beforeEach(() => {
    db = dbModule.getDb();
    db.exec("DELETE FROM resumes");
  });
  afterEach(() => {
    db.exec("DELETE FROM resumes");
  });

  it("creates separate résumés per upload and updates in place by resumeId", async () => {
    const opts = { allowLlm: false, allowOcr: false } as const;

    const first = await pipelineModule.ingestResume(
      new TextEncoder().encode(RESUME_TEXT("Jane Doe", "TypeScript, React")),
      "backend.txt",
      { ...opts, label: "Backend" },
    );
    expect(first.profile.label).toBe("Backend");
    expect(first.profile.isActive).toBe(true);

    const second = await pipelineModule.ingestResume(
      new TextEncoder().encode(RESUME_TEXT("Jane Doe", "Go, Kubernetes")),
      "platform.txt",
      { ...opts, label: "Platform" },
    );
    expect(second.profile.id).not.toBe(first.profile.id);
    expect(second.profile.label).toBe("Platform");
    expect(repo.getProfile(db)?.id).toBe(second.profile.id);
    expect(repo.listResumes(db)).toHaveLength(2);

    // The first résumé kept its own parse, untouched by the second upload.
    const reloadedFirst = repo.getResume(first.profile.id!, db)!;
    expect(reloadedFirst.keywords).toEqual(expect.arrayContaining(["TypeScript", "React"]));
    expect(reloadedFirst.keywords).not.toContain("Kubernetes");

    const reparsed = await pipelineModule.ingestResume(
      new TextEncoder().encode(RESUME_TEXT("Jane Doe", "TypeScript, React, Node.js")),
      "backend-v2.txt",
      { ...opts, resumeId: first.profile.id },
    );
    expect(reparsed.profile.id).toBe(first.profile.id);
    expect(reparsed.profile.sourceFile).toBe("backend-v2.txt");
    expect(repo.listResumes(db)).toHaveLength(2);

    await expect(
      pipelineModule.ingestResume(new TextEncoder().encode(RESUME_TEXT("Jane Doe", "Go")), "x.txt", {
        ...opts,
        resumeId: 999_999,
      }),
    ).rejects.toThrow(/not found/);
  });
});

describe("résumés API", () => {
  let db: ReturnType<typeof dbModule.getDb>;
  beforeEach(() => {
    db = dbModule.getDb();
    db.exec("DELETE FROM resumes");
  });
  afterEach(() => {
    db.exec("DELETE FROM resumes");
  });

  function seedTwo() {
    const a = repo.createResume(input({ label: "Backend" }), db);
    const b = repo.createResume(input({ label: "Platform", keywords: ["Go"] }), db, {
      preferredRemoteModes: ["remote"],
    });
    return { a, b };
  }

  function params(id: number) {
    return { params: Promise.resolve({ id: String(id) }) };
  }

  function jsonRequest(url: string, method: string, body: unknown) {
    return new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("lists résumés with the active one first", async () => {
    const { a, b } = seedTwo();
    const response = await routes.resumes.GET();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      resumes: Array<{ id: number; label: string | null; isActive: boolean }>;
      activeId: number | null;
    };
    expect(body.activeId).toBe(b.id);
    expect(body.resumes.map((r) => r.id)).toEqual([b.id, a.id]);
    expect(body.resumes[0]).toMatchObject({ label: "Platform", isActive: true });
  });

  it("activates a résumé by id and 404s on unknown ids", async () => {
    const { a, b } = seedTwo();

    const switched = await routes.activate.POST(
      new Request("http://test/api/resumes/1/activate", { method: "POST" }),
      params(a.id!),
    );
    expect(switched.status).toBe(200);
    const body = (await switched.json()) as { activeId: number | null };
    expect(body.activeId).toBe(a.id);
    expect(repo.getProfile(db)?.id).toBe(a.id);
    expect(repo.getResume(b.id!, db)?.isActive).toBe(false);

    const missing = await routes.activate.POST(
      new Request("http://test/api/resumes/999999/activate", { method: "POST" }),
      params(999_999),
    );
    expect(missing.status).toBe(404);
  });

  it("patches label and arrangement, validating the payload", async () => {
    const { a } = seedTwo();

    const patched = await routes.resumeById.PATCH(
      jsonRequest("http://test/api/resumes/1", "PATCH", {
        label: "Backend & Node.js",
        preferredRemoteModes: ["remote", "hybrid"],
      }),
      params(a.id!),
    );
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as {
      profile: { label: string | null; preferredRemoteModes: string[] };
    };
    expect(body.profile.label).toBe("Backend & Node.js");
    expect(body.profile.preferredRemoteModes).toEqual(["remote", "hybrid"]);

    const empty = await routes.resumeById.PATCH(
      jsonRequest("http://test/api/resumes/1", "PATCH", {}),
      params(a.id!),
    );
    expect(empty.status).toBe(400);

    const invalid = await routes.resumeById.PATCH(
      jsonRequest("http://test/api/resumes/1", "PATCH", { preferredRemoteModes: ["anywhere"] }),
      params(a.id!),
    );
    expect(invalid.status).toBe(400);

    const missing = await routes.resumeById.PATCH(
      jsonRequest("http://test/api/resumes/999999", "PATCH", { label: "x" }),
      params(999_999),
    );
    expect(missing.status).toBe(404);
  });

  it("deletes a résumé and promotes the survivor", async () => {
    const { a, b } = seedTwo();

    const response = await routes.resumeById.DELETE(
      new Request("http://test/api/resumes/2", { method: "DELETE" }),
      params(b.id!),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      resumes: Array<{ id: number; isActive: boolean }>;
    };
    expect(body.resumes).toHaveLength(1);
    expect(body.resumes[0]).toMatchObject({ id: a.id, isActive: true });
    expect(repo.getProfile(db)?.id).toBe(a.id);

    const missing = await routes.resumeById.DELETE(
      new Request("http://test/api/resumes/999999", { method: "DELETE" }),
      params(999_999),
    );
    expect(missing.status).toBe(404);
  });

  it("serves one résumé in full and includes the list on /api/profile", async () => {
    const { b } = seedTwo();

    const single = await routes.resumeById.GET(
      new Request("http://test/api/resumes/2"),
      params(b.id!),
    );
    expect(single.status).toBe(200);
    const singleBody = (await single.json()) as { profile: { label: string | null; keywords: string[] } };
    expect(singleBody.profile.label).toBe("Platform");
    expect(singleBody.profile.keywords).toContain("Go");

    const profileResponse = await routes.profile.GET();
    expect(profileResponse.status).toBe(200);
    const profileBody = (await profileResponse.json()) as {
      profile: { id: number | null };
      resumes: Array<{ id: number }>;
      activeId: number | null;
    };
    expect(profileBody.activeId).toBe(b.id);
    expect(profileBody.profile.id).toBe(b.id);
    expect(profileBody.resumes).toHaveLength(2);
  });

  it("rejects malformed uploads before any parsing happens", async () => {
    const noFile = await routes.resume.POST(
      new Request("http://test/api/resume", { method: "POST", body: new FormData() }),
    );
    expect(noFile.status).toBe(400);

    const wrongType = new FormData();
    wrongType.append("file", new File(["x"], "notes.exe", { type: "application/octet-stream" }));
    const rejected = await routes.resume.POST(
      new Request("http://test/api/resume", { method: "POST", body: wrongType }),
    );
    expect(rejected.status).toBe(415);

    const badResumeId = new FormData();
    badResumeId.append("file", new File(["Jane Doe\nSkills:\nGo"], "cv.txt", { type: "text/plain" }));
    badResumeId.append("resumeId", "nope");
    const badId = await routes.resume.POST(
      new Request("http://test/api/resume", { method: "POST", body: badResumeId }),
    );
    expect(badId.status).toBe(400);
  });
});
