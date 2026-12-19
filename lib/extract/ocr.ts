import { env } from "@/lib/env";
import { chat, LlmUnavailableError, visionUrl, type ContentPart } from "@/lib/llm/client";
import { toDataUrl } from "./raster";

/**
 * Vision OCR for scanned resumes.
 *
 * Two prompt backends, selected by VISION_BACKEND:
 *
 * - "qwen": generic instruct-VLM OCR. Deliberately terse prompt — formatting
 *   instructions make small VLMs hallucinate structure. "Preserve line
 *   breaks, no commentary" produces the cleanest raw text for the
 *   deterministic extractor downstream.
 * - "docling": Granite Docling V2. Prompt-locked: it only understands the
 *   exact `<doclang>` task prompts (spacing is part of the contract) and
 *   answers free-form instructions with markup. Output is DocLang XML, so
 *   stripDocLang reduces it to plain lines before it reaches the extractor.
 */
const QWEN_OCR_PROMPT = [
  "You are an OCR engine. Transcribe ALL text in this image exactly as written.",
  "Preserve the reading order and line breaks.",
  "Do not summarise, translate, correct spelling, or add commentary.",
  "Output the transcription only. If the image contains no text, output nothing.",
].join(" ");

/** Exact prompt shape from the model card; ` [<ocr>]` limits output to text. */
const DOCLING_OCR_PROMPT = "<doclang> [<ocr>]";

export interface OcrResult {
  text: string;
  pages: number;
  ms: number;
  ok: boolean;
  error?: string;
}

/**
 * DocLang markup → plain text.
 *
 * DocLang wraps each element in typed open/close tags (section_header, text,
 * paragraph, list_item, caption …). Line breaks inside text bodies are real
 * newlines; the tags are not — they carry layout we don't need downstream.
 * Unwrapping means: drop every tag, keep the text between them, drop empty
 * lines. Robust to unbalanced/unknown tags because the model occasionally
 * emits vendor-internal tokens; anything in <…> that is not real content is
 * safe to lose for OCR purposes.
 */
export function stripDocLang(doclang: string): string {
  // CDATA sections carry real text (quotes/apostrophes); unwrap, don't drop.
  const unwrapped = doclang.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const withoutTags = unwrapped.replace(/<[^<>]{0,120}>/g, "\n");
  return withoutTags
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** Transcribes one or more page images, concatenating in page order. */
export async function ocrPages(pngs: Buffer[]): Promise<OcrResult> {
  const started = Date.now();
  const docling = env.vision.backend === "docling";
  const prompt = docling ? DOCLING_OCR_PROMPT : QWEN_OCR_PROMPT;
  const chunks: string[] = [];

  for (const [index, png] of pngs.entries()) {
    const content: ContentPart[] = [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: toDataUrl(png) } },
    ];

    try {
      const result = await chat({
        baseUrl: visionUrl(),
        model: "vlm",
        messages: [{ role: "user", content }],
        temperature: 0,
        maxTokens: 4096,
        timeoutMs: env.timeouts.visionMs,
      });
      if (result.text) chunks.push(docling ? stripDocLang(result.text) : result.text);
    } catch (error) {
      const reason =
        error instanceof LlmUnavailableError
          ? "vision server not running (npm run servers)"
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        text: chunks.join("\n\n"),
        pages: index + 1,
        ms: Date.now() - started,
        ok: false,
        error: `page ${index + 1}: ${reason}`,
      };
    }
  }

  const text = chunks.join("\n\n").trim();
  return {
    text,
    pages: pngs.length,
    ms: Date.now() - started,
    ok: text.length > 0,
    ...(text.length === 0 ? { error: "vision model returned no text" } : {}),
  };
}
