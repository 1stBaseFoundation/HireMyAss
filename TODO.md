# HireMyAss — Job Prospect Pooler

Local-first, private job-board aggregator for Windows. Next.js 16 + built-in `node:sqlite`
+ two `llama-server` instances on CUDA. Nothing leaves the machine except job-board reads.

Status: `[ ]` todo · `[~]` in progress · `[x]` done · `[!]` blocked

---

## Environment (verified, not assumed)

| Item | Value |
|---|---|
| Node | 26.13.0 — `node:sqlite` 3.54.0 built in, **no native compile needed** |
| npm | 11.20.0 (no pnpm/yarn) |
| GPU | 2× RTX 3060 12 GB, compute 8.6 |
| Driver | 621.14 / CUDA UMD 13.5 |
| Runtime | `K:\HireMyAss\llama\llama-server.exe` (build b11982, CUDA 13.4) |
| Models | `K:\HireMyAss\Models\` |
| Workspace | `K:\HireMyAss` (48 GB free) |

## Model roster

| Port | Card | Role | Files | Key flags |
|---|---|---|---|---|
| 3011 | CUDA0 | Coordinator — chat→filters, résumé→JSON, `refine_profile` | `Qwen3.5-4B-IQ4_XS.gguf` (2.31 GB) | `--jinja`, ctx 16384 |
| 3012 | CUDA1 | Vision / OCR — scanned PDFs, images | `granite-docling-v2-2b-text-q8_0.gguf` (1.76 GB) + `granite-docling-v2-2b-mmproj-f16.gguf` (0.91 GB), PR-built server | `--mmproj`, `--special`, ctx 12288 |
| — | — | Deterministic extractor (0 GPU, always on) | skills lexicon + heuristics | n/a |

Retired: `qwen3-vl-4b-heretic.safetensors` — wrong container (llama.cpp loads GGUF only) and
Qwen3-VL is absent from llama.cpp's documented mtmd support list. Not used.

## Review stage — ambiguity resolution BEFORE search

Resume parsing produces *claims*, not facts. Every uncertain value must be presented for the
user to confirm, correct or delete **before a single vacancy is fetched** — a wrong keyword set
silently poisons every ranking downstream, and the damage is invisible (the list just looks
"slightly off").

So each extracted field carries **provenance** and **confidence**, not just a value:

| Field | Provenance | Confidence | Default in review |
|---|---|---|---|
| keyword | lexicon hit inside the Skills section | high | included |
| keyword | lexicon hit in prose | medium | included |
| keyword | model-suggested, not in lexicon | low | **excluded until confirmed** |
| keyword | model-suggested but contradicted by text | — | **rejected outright** |
| yearsExperience | explicit "N years" | high | included |
| yearsExperience | derived from date-range span | medium | included, flagged |
| yearsExperience | absent | — | shown as a gap to fill |
| location | city/country gazetteer hit | medium | included |
| location | model guess | low | needs confirmation |
| seniority | title cue | high | included |
| seniority | model guess | low | needs confirmation |
| email / phone | regex hit | high | included |
| email / phone | **not found** | — | surfaced as *missing*, **never invented** |

Review screen contract:
- Every field editable in place; keywords are removable/appendable chips.
- Low-confidence items are visually distinct and start **excluded**.
- Missing contact details are described as gaps, not errors (a CV legitimately may omit them).
- A chat box drives `refine_profile` ("drop Kubernetes, I only used it in 2021").
- **Search is blocked until "Confirm profile" is pressed.** The confirmed snapshot — not the raw
  parse — is what ranking and the vacancy query run against.
- Re-uploading a resume re-opens review; previously confirmed values survive unless the new parse
  contradicts them.

## Data sources (response shapes captured live during planning)

Arbeitnow · Remotive · Jobicy · RemoteOK · Himalayas · Greenhouse (+ Lever/Ashby/Workable/SmartRecruiters shape).
Deliberately excluded: LinkedIn, Indeed, Glassdoor, Monster — ToS-prohibited and actively defended.

---

## Phase 0 — Scaffold & runtime validation  ✅ COMPLETE
- [x] `git init`, `.gitignore` (`Models/`, `llama/`, `data/`, `node_modules/`, `.env*`)
- [x] `package.json`, `tsconfig.json` (strict), `next.config.ts`, `postcss.config.mjs` (Tailwind v4)
- [x] `app/layout.tsx`, `app/globals.css`, placeholder `app/page.tsx`
- [x] `lib/env.ts` — typed env (ports, model paths, data dir) with sane defaults
- [x] `scripts/preflight.mjs` — Node version, GGUF discovery + sizes, llama-server presence, `/health` of 3011 & 3012
- [x] `scripts/servers.ps1` — launches both instances in the house style (`--load-mode none`, q8_0 KV cache, `--jinja`, `--flash-attn on`) with `--split-mode none` pinned to one card each
- [x] **GATE 0** — `npm run build` clean · preflight finds both models · **`qwen3.5` arch loads on b11982** (tiny-ctx load test) · both `/health` → 200 · one image OCR round-trip returns text

### Phase 0 findings (things that were not true until tested)
- `qwen3.5-4B` **does** load on b11982 — no llama.cpp upgrade needed. Vision + mmproj load too.
- **Turbopack bug avoided:** `next build` panicked (`os error 1450`) because it constant-folded
  `path.join(modelsDir, "...gguf")` into a real path and tried to hash a 2.3 GB model. Fix: `lib/env.ts`
  holds no model paths at all — the app only speaks HTTP. Confirmed by rebuild.
- `--device CUDA1` filters the device list to one entry, so `--main-gpu` must be **0** for both
  instances. Passing `1` fails with `invalid value for main_gpu: 1 (available devices: 1)`.
- PowerShell 5.1 mis-decodes UTF-8 non-ASCII in `.ps1` (broke the script on an em dash). Scripts are
  now ASCII-only and the npm script uses `pwsh`.
- Measured VRAM: GPU0 **3.2 GB**, GPU1 **7.9 GB**.
- OCR smoke test transcribed a generated image verbatim in 4.7 s.

## Phase 1 — Data layer  ✅ COMPLETE
- [x] `lib/db/schema.sql` → **`lib/db/schema.ts`** (embedded SQL so it never depends on fs/bundler asset tracing)
- [x] `lib/db/index.ts` — `node:sqlite` `DatabaseSync` singleton, WAL, idempotent migrations, `transaction()`, `parseJson()`
- [x] Repos: `lib/db/jobs.ts`, `lib/db/profile.ts`, `lib/db/sources.ts`
- [x] **GATE 1** — schema applies twice idempotently · job upsert · fingerprint uniqueness enforced → **14/14 vitest green**

### Phase 1 findings
- `node:sqlite` refuses JS booleans as bound values (throws). All 0/1 crosses through `bool.to/from`.
- Cross-source identity needed **two** keys: strict `fingerprintJob` (company+title+location, the UNIQUE
  constraint) and `looseFingerprint` (company+title) for spotting the same posting on several boards —
  boards disagree wildly on the location string ("Remote", "Remote, US", "", "Anywhere").
- Upserts must never let an `unknown` value overwrite a known one, or the 3rd source to report a job
  silently erases the fields the 1st source got right.

## Phase 2 — Résumé ingest  ✅ COMPLETE
- [x] `lib/extract/text.ts` — `.docx` via mammoth, `.pdf` via unpdf, **magic-byte sniffing** (a `.pdf` that is really a `.docx` happens)
- [x] `lib/extract/raster.ts` — pdfjs-dist + `@napi-rs/canvas` → PNG pages, 2200 px edge cap, `maxPages` guard
- [x] `lib/extract/skills.json` + `lib/extract/lexicon.ts` — **157 skills / 383 aliases** across 13 categories
- [x] `lib/extract/deterministic.ts` — sectioning, titles, years, seniority, locations, weighted keywords
- [x] `lib/llm/client.ts` — OpenAI-compatible wrapper: JSON-schema constrained, health probe, timeouts, `extractJson`
- [x] `lib/extract/ocr.ts` — VLM OCR against :3012
- [x] `lib/extract/llm-extract.ts` — gap-fill only, zod-validated, never overwrites evidence
- [x] `lib/extract/pipeline.ts` — orchestration with `allowLlm` / `allowOcr` switches for hermetic tests
- [x] `app/api/resume/route.ts` — GET / POST / DELETE, 25 MB cap, extension + magic validation
- [x] **GATE 2** — parses the real PDF · 24 keywords extracted · scanned path exercised live on GPU (10.7 s) · **identical result with the model stopped** → **39 tests green + 1 live GPU test**

### Phase 2 findings (bugs that only showed up against a real CV)
- **Qwen3.5-4B is a reasoning model.** First production run returned `content: ""` with
  `finish_reason: "length"` — it had spent the whole budget inside `reasoning_content`. Fix:
  `chat_template_kwargs: { enable_thinking: false }` (verified: `finish=stop`, clean JSON).
  `reasoning_budget: 0` is **not** supported by b11982 — silently ignored.
- **Naive year math invents experience.** "Microsoft Office 2010, 2013, 2016, 2019" and
  "Windows 7/8/10" produced a bogus 10-year span. Now only `Month YYYY` / `YYYY–YYYY` ranges count,
  and "present" resolves to the current year. Real answer: **9 years**.
- **Title extraction needs shape filters**, not just keywords: "with tasks assigned by manager using a
  ticketing system" matched because it contained "manager". Now requires a capitalised start, ≤5 words,
  no `&`.
- pdf.js v6 teardown lives on the **loading task** (`loadingTask.destroy()`), not the document proxy.
- Uploaded bytes are **not persisted** — only extracted text + structured facts land in SQLite.

## Phase 3 — Source adapters  ✅ COMPLETE
- [x] `lib/sources/types.ts` — `JobSource` interface, capability flags, injectable `fetchImpl` for hermetic tests
- [x] `lib/sources/normalize.ts` — `toEpochMs`, `inferEmploymentType`, `inferRemoteMode`, `stripHtml`, title/date cleaning
- [x] Adapters: `boards.ts` (arbeitnow, remotive, jobicy, remoteok, himalayas) + `ats.ts` (greenhouse, lever, ashby)
- [x] `lib/sources/registry.ts` — registry, allow-listing, `describeSources()`
- [x] `lib/sources/collect.ts` — fan-out + `source_runs` TTL cache + upsert, per-source error isolation
- [x] `scripts/fetch-fixtures.mjs` — captures one live payload per source into `tests/fixtures/sources/`
- [x] **GATE 3** — 13 fixture-driven adapter tests · zero network in the suite · **8/8 adapters verified live (2,678 jobs)** → **59 tests green**

### Phase 3 findings
- **RemoteOK's element 0 is a legal notice, not a job.** Filtering on `id && position` is required; a
  naive `json.map` produces a job titled "API Terms of Service".
- **Arbeitnow's `remote: false` means on-site, not unknown.** Treating an explicit boolean as a hint
  instead of a fact loses the single most useful filter signal on that board.
- ATS boards are worth the fan-out: Ashby returns a real `applyUrl` ending in `/application`, and
  Greenhouse's `absolute_url` is the form itself — strictly better than aggregator listing pages.
- One broken company board must not kill the source: `fanOut()` isolates failures and only throws if
  *every* board failed.
- Fixtures caught a real `stripHtml` bug — tags left stray spaces either side of inserted newlines.

## Phase 3.5 — Review & confirmation gate  ✅ COMPLETE
- [x] `lib/extract/confidence.ts` — attach provenance + confidence to every parsed field
- [x] `profile.confirmed_at` + `confidence_json` column; confirmation is an explicit act  *(done in Phase 4)*
- [x] `app/api/profile/confirm/route.ts` — accepts the user-edited snapshot, validates, stores  *(done in Phase 4)*
- [x] `/profile` review UI — editable fields, confidence styling, missing-value gaps, upload/re-upload.
      The chat panel (`refine_profile`) waits for Phase 7's tool loop and the screen says so
- [x] **Keyword priority** — pin / deprioritise / soften each term (schema v3, `lib/match/priority.ts`).
      This is where "which words actually describe the job I want" gets decided by the user, and it
      replaces the uniform keyword weighting that currently lets "Communication" outrank "React"
- [x] Search APIs reject requests when `confirmed_at` is null, with a clear "review your profile first" error  *(done in Phase 4)*
- [x] **GATE 3.5** — low-confidence keywords start excluded · editing then confirming persists · search refuses to run before confirmation · re-upload preserves confirmed values → **96 tests green**

### Phase 3.5 findings
- **Provenance has to be produced at parse time, not reconstructed later.** The enrichment pass was
  merging model keywords into the same `Set` as evidence-backed hits, so by the time the UI asked
  "where did this come from?" the answer was gone. It now returns `modelKeywords`, `modelFields` and
  `contradictions` separately.
- **"Confirm" with an untouched draft is the dangerous case.** If the body omits keywords, the route
  used to confirm everything in `profile.keywords`, including model guesses. It now defaults to the
  assessed-included set, so pressing Confirm immediately cannot admit a guess into ranking.
- **Priority is a user decision, not parser output.** Storing it in `keyword_priority_json` (not in
  `confidence_json`) means a re-upload can re-derive confidence without discarding what the user
  chose — and saving the profile without mentioning priorities no longer wipes them.
- **Re-upload reconciliation is the only place a confirmed value outranks fresh evidence**, and it
  always withdraws confirmation so the review screen reopens. Contradictions are reported as notes
  instead of being resolved silently.

## Phase 4 — Search, rank, dedupe  ✅ COMPLETE
> Runs exclusively against the **confirmed** profile snapshot (Phase 3.5). A draft parse is never
> used for ranking, so the list the user sees always reflects terms they have actually agreed to.
- [x] `lib/match/fingerprint.ts` — strict + loose keys, hiring-noise normalisation
- [x] `lib/match/score.ts` — IDF keyword overlap (title ×5) + recency decay + location/type fit, emits reasons
- [x] `lib/match/dedupe.ts` — collapses the same posting across boards, unions every source reference
- [x] `lib/match/filters.ts` — type / region / remote-mode / posted-within, plus the applied-seen visibility rules
- [x] `lib/match/search.ts` — pure ranking over SQLite (no network, no model)
- [x] `app/api/profile/confirm/route.ts` — the gate (POST confirms the edited snapshot, DELETE withdraws)
- [x] `app/api/jobs/search/route.ts` — **428 `PROFILE_NOT_CONFIRMED`** before review, ranked results after
- [x] Schema v2: `confirmed_at`, `confidence_json`, with an `ALTER TABLE` path for v1 databases
- [x] **GATE 4** — same job from 2 boards = 1 row · 24h/3d/7d windows correct · applied job never returns · gate returns 428 then 200 → **74 tests green**

### Phase 4 findings
- **Single-letter skills poison everything.** `C` and `R` matched every stray letter, so unrelated
  jobs scored on "C, Security, Collaboration". Lexicon now requires ≥2 characters for a match (the
  long forms "c language" / "R language" still resolve) and scoring ignores 1-char keywords, so
  profiles saved before the fix stop misbehaving too.
- **Recency was outranking relevance.** At weight 0.2 a "posted today" job with two generic hits beat
  an exact role match posted 2 days ago. Now 0.14 with title matches at ×5.
- Dedupe must key on company+title (loose), not company+title+location — boards disagree about the
  location string, and the strict key is only for storage uniqueness.
- **Live run:** 2,547 jobs stored, 532 inside a 7-day window, ranked in ~650 ms with a warm cache.

### Known limitation, deferred to Phase 3.5 on purpose
Keyword weighting is currently uniform, ordered only by how often a term appears in the resume. That
is why a QA role can outrank an exact React full-stack match: "Collaboration" and "Communication"
are noise that matches every posting. The correct fix is **user-defined keyword priority in the
review screen** (pin/prioritise/exclude), not more magic constants in the scorer.

## Phase 5 — UI
- [ ] `/` filter chip bar + job cards (score ring, reason chips, source credit link, checkbox, Apply →)
- [ ] `/profile` — uploaded file, editable keyword chips, chat review panel
- [ ] `/applications` — applied log + CSV export
- [ ] `/settings` — sources on/off, model endpoints, strict-mode toggle
- [ ] **GATE 5** — `npm run build` clean, manual click-through of every route

## Phase 6 — Applied / seen state machine
- [ ] `app/api/jobs/[id]/status/route.ts` — `new|seen|applied|dismissed|rejected`
- [ ] `applied`/`dismissed` hidden permanently · `seen` badged + sunk · strict mode hides `seen` too
- [ ] **GATE 6** — unit tests over full transition matrix; an applied job never resurfaces

## Phase 7 — LLM coordination
- [ ] `lib/llm/tools.ts` — `search_jobs`, `refine_profile`, `explain_match`, `mark_applied`, `ocr_resume`
- [ ] `app/api/chat/route.ts` — tool loop, zod validation, one retry, deterministic NL→filter fallback
- [ ] `lib/llm/sidecar.ts` — lazy spawn / idle-kill of the 3012 vision server
- [ ] **GATE 7** — "contract React in Berlin this week, not ones I applied to" → correct filter object · chat still functional with 3011 down

## Phase 8 — Hardening
- [ ] Per-source failure isolation, timeouts, retries, graceful empty-cache UX
- [ ] `README.md` — run instructions, model setup, source attribution
- [ ] **GATE 8** — full `npm test` + `npm run build` green from a clean install

---

## Open risks
1. **`qwen3.5` architecture support in b11982 is unverified.** First action inside Gate 0. If it fails, pin `Agents-A1-4B` (known-good Qwen2 lineage) as coordinator rather than updating llama.cpp — per instruction, no runtime updates.
2. 4B tool-calling accuracy — mitigated by constrained decoding, zod validation, and a deterministic NL→filter parser.
3. Remotive caps at ~4 requests/day and delays data 24 h — TTL cache, never fetched on page load.
4. `D:\` has 6.9 GB free. Nothing new gets written there.
5. `Models/` lives inside the repo (6.7 GB) — gitignored; the app only ever reads paths from env.
