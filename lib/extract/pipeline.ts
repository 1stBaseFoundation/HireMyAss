import { extractProfile } from "./deterministic";
import { assessProfile, type ProfileConfidence } from "./confidence";
import { enrichProfile } from "./llm-extract";
import { reconcileWithConfirmed } from "./reconcile";
import { ocrPages } from "./ocr";
import { rasterizePdf } from "./raster";
import { extractText, type TextExtraction } from "./text";
import {
  createResume,
  getResume,
  updateResume,
  type Profile,
} from "@/lib/db/profile";
import { getDb } from "@/lib/db";

export interface IngestResult {
  profile: Profile;
  /** Provenance/confidence per field, for the review screen. */
  confidence: ProfileConfidence;
  parseMethod: "pdf-text" | "pdf-ocr" | "docx" | "plain";
  pages: number;
  ocrUsed: boolean;
  llmUsed: boolean;
  notes: string[];
  warnings: string[];
  textChars: number;
}

/**
 * Resume → stored profile.
 *
 * Order matters: cheap deterministic extraction first, OCR only when the text
 * layer is missing, and the model only for fields the parser could not
 * establish. Every stage degrades instead of failing — a downed model still
 * yields a usable profile.
 *
 * Privacy note: the uploaded bytes are NOT persisted. Only the extracted text
 * and the structured facts are stored in the local SQLite file.
 */
export interface IngestOptions {
  /** Set false to keep the pipeline fully offline (tests). Default true. */
  allowLlm?: boolean;
  /** Set false to skip OCR fallback entirely. Default true. */
  allowOcr?: boolean;
  /**
   * Re-parse this existing résumé in place. Omit (the default for a fresh
   * upload) to create a new résumé alongside the others and make it active.
   * Reconciliation against confirmed values only happens in this mode:
   * carrying one résumé's confirmed facts into a different résumé would
   * silently mix two documents.
   */
  resumeId?: number | null;
  /** Display name for a newly created résumé. Defaults to headline/filename. */
  label?: string | null;
  /** Role a newly created résumé targets. Defaults to the parsed headline. */
  targetRole?: string | null;
  /** Activate the result. Default true for new résumés, false for re-parses. */
  activate?: boolean;
}

function defaultLabel(filename: string, headline: string | null): string {
  const stem = filename.replace(/\.[^.]+$/, "").trim();
  return headline?.trim() || stem || "Résumé";
}

export async function ingestResume(
  buffer: Uint8Array,
  filename: string,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const { allowLlm = true, allowOcr = true } = options;
  const notes: string[] = [];

  let extracted: TextExtraction = await extractText(buffer, filename);
  let text = extracted.text;
  let ocrUsed = false;
  let pages = extracted.pageCount;

  if (extracted.needsOcr) {
    notes.push("no usable text layer — falling back to vision OCR");
    if (!allowOcr) {
      notes.push("OCR disabled for this run");
    } else {
      const images = await rasterizePdf(buffer, { scale: 1.5, maxPages: 4 });
      pages = images.length || pages;
      const ocr = await ocrPages(images.map((image) => image.png));

      if (ocr.ok) {
        text = ocr.text;
        ocrUsed = true;
        notes.push(`ocr: ${ocr.pages} page(s) in ${ocr.ms} ms`);
      } else {
        notes.push(`ocr failed: ${ocr.error ?? "unknown error"}`);
        // Keep whatever fragments OCR did return, if anything.
        if (ocr.text.length > text.length) {
          text = ocr.text;
          ocrUsed = true;
        }
      }
    }
  }

  if (text.trim().length === 0) {
    throw new Error(
      `could not read any text from "${filename}". If it is a scan, make sure the vision server is running (npm run servers).`,
    );
  }

  const deterministic = extractProfile(text);
  notes.push(
    `deterministic: ${deterministic.keywords.length} keywords, ${deterministic.titles.length} titles`,
  );

  const enriched = allowLlm
    ? await enrichProfile(deterministic, text)
    : { profile: deterministic, usedLlm: false, filled: [], note: "model skipped", modelFields: [], modelKeywords: [], contradictions: [] };
  if (enriched.note) notes.push(`model: ${enriched.note}`);

  // The deterministic parse is the evidence base; the enrichment pass only
  // tells us what it *guessed*, so confidence is assessed against both.
  const confidence = assessProfile(deterministic, text, {
    modelFields: enriched.modelFields,
    modelKeywords: enriched.modelKeywords,
    contradictions: enriched.contradictions,
  });
  const excluded = confidence.keywords.filter((keyword) => !keyword.included).length;
  if (excluded > 0) notes.push(`${excluded} low-confidence keyword(s) start excluded`);
  if (confidence.gaps.length > 0) {
    notes.push(`missing: ${confidence.gaps.join(", ")}`);
  }

  const db = getDb();

  // A confirmed résumé is user intent, not parser output: re-parsing the same
  // résumé keeps whatever the user already agreed to unless the new document
  // contradicts it. A *fresh* upload starts clean — it is a different résumé,
  // and inheriting another document's confirmed facts would corrupt it.
  // Confirmation itself is always withdrawn, which reopens the review screen.
  const previous =
    options.resumeId !== null && options.resumeId !== undefined
      ? getResume(options.resumeId, db)
      : null;
  if (options.resumeId !== null && options.resumeId !== undefined && !previous) {
    throw new Error(`résumé ${options.resumeId} not found`);
  }
  const reconciled = reconcileWithConfirmed(previous, enriched.profile, confidence);
  notes.push(...reconciled.notes);
  if (reconciled.carriedFields.length > 0) {
    notes.push(`kept confirmed: ${reconciled.carriedFields.join(", ")}`);
  }

  const method: IngestResult["parseMethod"] = ocrUsed
    ? "pdf-ocr"
    : extracted.method === "pdf-text"
      ? "pdf-text"
      : extracted.method === "docx"
        ? "docx"
        : "plain";

  const input = {
    fullName: reconciled.values.fullName,
    headline: reconciled.values.headline,
    email: reconciled.values.email,
    phone: reconciled.values.phone,
    location: reconciled.values.location,
    yearsExperience: reconciled.values.yearsExperience,
    seniority: reconciled.values.seniority,
    rawText: text,
    keywords: reconciled.keywords,
    titles: enriched.profile.titles,
    locations: enriched.profile.locations,
    sourceFile: filename,
    parseMethod: method,
  };
  const confidenceJson = reconciled.confidence as unknown as Record<string, unknown>;

  const profile = previous?.id
    ? updateResume(previous.id, input, db, {
        confidence: confidenceJson,
        label: options.label ?? undefined,
        targetRole: options.targetRole ?? undefined,
        activate: options.activate === true,
      })
    : createResume(input, db, {
        confidence: confidenceJson,
        label: options.label ?? defaultLabel(filename, reconciled.values.headline),
        targetRole: options.targetRole ?? reconciled.values.headline,
        activate: options.activate ?? true,
      });
  if (!profile) throw new Error("résumé vanished immediately after write");

  return {
    profile,
    confidence: reconciled.confidence,
    parseMethod: method,
    pages,
    ocrUsed,
    llmUsed: enriched.usedLlm,
    notes,
    warnings: extracted.warnings,
    textChars: text.length,
  };
}
