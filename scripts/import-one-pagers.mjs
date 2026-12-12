/**
 * Imports every One-Pager/*.docx into HireMyAss as its own résumé.
 *
 * Each file is POSTed to /api/resume as a new résumé (no resumeId), so every
 * one-pager lands as an independently parsed draft and becomes active in
 * turn. The last file processed ends up active — switch to whichever variant
 * you want in /profile, review it, and confirm. Nothing is searched until a
 * résumé is confirmed.
 *
 * Usage:
 *   npm run dev                      # in another terminal
 *   node scripts/import-one-pagers.mjs [baseUrl]
 *
 * Base URL defaults to $HIREMYASS_BASE_URL or http://localhost:3010.
 * The label for each résumé is derived from its filename: "Matthew Tong -
 * Backend & Node.js Engineer.docx" becomes "Backend & Node.js Engineer".
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = path.join(root, "One-Pager");
const baseUrl = (process.argv[2] ?? process.env.HIREMYASS_BASE_URL ?? "http://localhost:3010").replace(
  /\/+$/,
  "",
);

function labelFor(filename) {
  const stem = filename.replace(/\.[^.]+$/, "");
  const cleaned = stem
    .replace(/^Matthew[ _]+(?:Tong)?[\s\-–—_]*/i, "")
    .replace(/_/g, " ")
    .trim();
  return cleaned || stem;
}

async function main() {
  const entries = (await readdir(dir))
    .filter((name) => /\.(docx|pdf|txt|md)$/i.test(name))
    .sort((a, b) => a.localeCompare(b));

  if (entries.length === 0) {
    console.error(`No résumé files found in ${dir}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Importing ${entries.length} résumé(s) from ${dir} via ${baseUrl}`);
  let failures = 0;

  for (const name of entries) {
    const label = labelFor(name);
    const bytes = await readFile(path.join(dir, name));
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), name);
    form.append("label", label);

    try {
      const response = await fetch(`${baseUrl}/api/resume`, { method: "POST", body: form });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        failures += 1;
        console.error(`FAIL ${name}: HTTP ${response.status} ${body.error ?? ""}`.trim());
        continue;
      }
      const profile = body.profile ?? {};
      console.log(
        `OK   ${name} -> résumé #${profile.id ?? "?"} "${label}" (${(profile.keywords ?? []).length} keywords, ${profile.parseMethod ?? "?"})`,
      );
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (failures > 0) {
    console.error(`${failures} import(s) failed. Is the dev server running (npm run dev)?`);
    process.exitCode = 1;
    return;
  }

  console.log("Done. Open /profile, pick the résumé you want active, set its work arrangement, and confirm.");
}

await main();
