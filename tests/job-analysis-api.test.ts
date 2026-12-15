import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DATA_DIR is redirected before the route (and therefore lib/env) loads, so
 * these tests never touch the real database. The LLM HTTP call is stubbed at
 * the global fetch the client falls back to.
 */
process.env.DATA_DIR = path.join(process.cwd(), "data", "test-analyze-db");

type AnalyzeRoute = typeof import("@/app/api/jobs/[id]/analyze/route");
type DbModule = typeof import("@/lib/db");
type JobsModule = typeof import("@/lib/db/jobs");
type Repo = typeof import("@/lib/db/profile");

let route: AnalyzeRoute;
let dbModule: DbModule;
let jobsModule: JobsModule;
let repo: Repo;
let db: ReturnType<DbModule["getDb"]>;

const POSTING =
  "We build things with React. 3+ years of GraphQL APIs required. Kubernetes is a nice to have.";

function seedJob(): number {
  const { id } = jobsModule.upsertJob(
    {
      source: "himalayas",
      sourceId: "job-1",
      title: "Senior Frontend Engineer",
      company: "Acme",
      location: "Remote",
      remoteMode: "remote",
      employmentType: "full_time",
      description: POSTING,
      applyUrl: "https://example.test/apply",
      postedAt: Date.now(),
    },
    db,
  );
  return id;
}

function seedProfile(confirmed: boolean) {
  repo.saveProfile(
    {
      label: "Frontend",
      fullName: "Jane Doe",
      headline: "Senior Developer",
      email: "jane@example.test",
      phone: null,
      location: "London",
      yearsExperience: 8,
      seniority: "senior",
      rawText: "cv",
      keywords: ["React", "TypeScript"],
      titles: ["Senior Developer"],
      locations: ["London"],
      sourceFile: "cv.txt",
      parseMethod: "plain",
    },
    db,
  );
  if (confirmed) repo.confirmProfile(db);
}

function analyze(id: number) {
  return route.POST(new Request(`http://test/api/jobs/${id}/analyze`, { method: "POST" }), {
    params: Promise.resolve({ id: String(id) }),
  });
}

function chatResponse(payload: unknown): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

beforeAll(async () => {
  route = await import("@/app/api/jobs/[id]/analyze/route");
  dbModule = await import("@/lib/db");
  jobsModule = await import("@/lib/db/jobs");
  repo = await import("@/lib/db/profile");
  db = dbModule.getDb();
});

beforeEach(() => {
  db.exec("DELETE FROM resumes");
  db.exec("DELETE FROM jobs");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/jobs/[id]/analyze (double check)", () => {
  it("404s for an unknown job", async () => {
    seedProfile(true);
    const response = await analyze(999_999);
    expect(response.status).toBe(404);
  });

  it("400s for a malformed job id", async () => {
    const response = await route.POST(
      new Request("http://test/api/jobs/nope/analyze", { method: "POST" }),
      { params: Promise.resolve({ id: "nope" }) },
    );
    expect(response.status).toBe(400);
  });

  it("428s while the active profile is still a draft", async () => {
    const jobId = seedJob();
    seedProfile(false);

    const response = await analyze(jobId);
    expect(response.status).toBe(428);
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe("PROFILE_NOT_CONFIRMED");
  });

  it("returns evidence-validated flags for the confirmed profile", async () => {
    const jobId = seedJob();
    seedProfile(true);
    vi.stubGlobal(
      "fetch",
      async () =>
        chatResponse({
          exact: [],
          missingRequired: [
            { skill: "GraphQL", evidence: "3+ years of GraphQL APIs required" },
          ],
          missingNiceToHave: [
            { skill: "Kubernetes", evidence: "Kubernetes is a nice to have" },
          ],
        }),
    );

    const response = await analyze(jobId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      jobId: number;
      exact: Array<{ skill: string; source: string }>;
      missingRequired: Array<{ skill: string }>;
      missingNiceToHave: Array<{ skill: string }>;
    };
    expect(body.jobId).toBe(jobId);
    // React is a deterministic exact even though the model listed none.
    expect(body.exact).toEqual(
      expect.arrayContaining([expect.objectContaining({ skill: "React", source: "deterministic" })]),
    );
    expect(body.missingRequired.map((f) => f.skill)).toEqual(["GraphQL"]);
    expect(body.missingNiceToHave.map((f) => f.skill)).toEqual(["Kubernetes"]);
  });

  it("502s with a readable error when the model is unreachable", async () => {
    const jobId = seedJob();
    seedProfile(true);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });

    const response = await analyze(jobId);
    expect(response.status).toBe(502);
    const body = (await response.json()) as { code?: string; error?: string };
    expect(body.code).toBe("ANALYSIS_UNAVAILABLE");
    expect(body.error).toMatch(/analysis unavailable/i);
  });
});
