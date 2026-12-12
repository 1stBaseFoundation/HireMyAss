import { env } from "@/lib/env";

/**
 * Thin OpenAI-compatible client for llama-server.
 *
 * Two servers, one per GPU:
 *   coordinator (:3011) — text, tool calling, JSON extraction
 *   vision      (:3012) — vision/OCR, loaded with --mmproj
 *
 * Everything degrades: a missing server must never break the app, because the
 * deterministic extractor already produces a usable profile without any model.
 */

export type Role = "system" | "user" | "assistant" | "tool";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: Role;
  content: string | ContentPart[];
  tool_call_id?: string;
  tool_calls?: unknown;
}

export interface JsonSchemaFormat {
  name: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

/** An OpenAI-compatible endpoint: base URL plus optional model id and key. */
export interface EndpointConfig {
  baseUrl: string;
  model?: string;
  apiKey?: string;
}

export interface ChatOptions {
  baseUrl?: string;
  model?: string;
  /** Bearer key for hosted endpoints. Omit to use the endpoint's env key. */
  apiKey?: string;
  /**
   * Fallback endpoint tried when the primary fails. Omit to use the env
   * fallback (LLM_FALLBACK_*) for coordinator calls; pass false to disable
   * fallback for this call (e.g. vision OCR, where a text model cannot help).
   */
  fallback?: EndpointConfig | false;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Delay before the single same-endpoint retry. Default 250 ms. */
  retryDelayMs?: number;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  jsonSchema?: JsonSchemaFormat;
  tools?: unknown[];
  toolChoice?: "auto" | "none" | "required";
  signal?: AbortSignal;
  /**
   * Qwen3.5 is a reasoning model: by default it burns the token budget in
   * `reasoning_content` and returns empty `content`. We disable the thinking
   * pass unless a caller explicitly wants the chain of thought.
   */
  thinking?: boolean;
}

export interface ChatResult {
  text: string;
  /** Present only if the model emitted a thinking pass. */
  reasoning: string;
  toolCalls: Array<{ name: string; arguments: string }>;
  raw: unknown;
  ms: number;
}

export class LlmUnavailableError extends Error {
  constructor(baseUrl: string, cause?: unknown) {
    super(`llama-server unreachable at ${baseUrl} — is it running? (npm run servers)`);
    this.name = "LlmUnavailableError";
    this.cause = cause;
  }
}

export function coordinatorUrl(): string {
  return env.coordinator.url;
}

export function visionUrl(): string {
  return env.vision.url;
}

function composeSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  return AbortSignal.any([timeout, external]);
}

interface ResolvedEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
}

function trimBase(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Env model/key for a known local endpoint; foreign URLs default to none. */
function configFor(baseUrl: string): { model: string; apiKey: string } {
  if (baseUrl === trimBase(env.coordinator.url)) {
    return { model: env.coordinator.model, apiKey: env.coordinator.apiKey };
  }
  if (baseUrl === trimBase(env.vision.url)) {
    return { model: env.vision.model, apiKey: env.vision.apiKey };
  }
  return { model: "local", apiKey: "" };
}

function resolvePrimary(options: ChatOptions): ResolvedEndpoint {
  const baseUrl = trimBase(options.baseUrl ?? env.coordinator.url);
  const cfg = configFor(baseUrl);
  return {
    baseUrl,
    model: options.model ?? cfg.model,
    apiKey: options.apiKey ?? cfg.apiKey,
  };
}

function resolveFallback(
  options: ChatOptions,
  primary: ResolvedEndpoint,
): ResolvedEndpoint | null {
  if (options.fallback === false) return null;

  const fromConfig = (config: EndpointConfig): ResolvedEndpoint => ({
    baseUrl: trimBase(config.baseUrl),
    model: config.model ?? "local",
    apiKey: config.apiKey ?? "",
  });

  if (options.fallback) {
    const fallback = fromConfig(options.fallback);
    return fallback.baseUrl && fallback.baseUrl !== primary.baseUrl ? fallback : null;
  }

  // The env fallback serves coordinator (chat) calls only. Vision OCR passes
  // an explicit non-coordinator base URL, and a text fallback cannot OCR.
  const isCoordinatorCall =
    options.baseUrl === undefined || trimBase(options.baseUrl) === trimBase(env.coordinator.url);
  if (!isCoordinatorCall) return null;

  const fallback = fromConfig({ baseUrl: env.llmFallback.url, model: env.llmFallback.model, apiKey: env.llmFallback.apiKey });
  return fallback.baseUrl && fallback.baseUrl !== primary.baseUrl ? fallback : null;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * POST /v1/chat/completions against the primary endpoint, with one retry on
 * transient failures (network error, 429/5xx) and then an optional fallback
 * endpoint. Throws LlmUnavailableError when every endpoint is unreachable.
 */
export async function chat(options: ChatOptions): Promise<ChatResult> {
  const timeoutMs = options.timeoutMs ?? env.timeouts.chatMs;
  const doFetch = options.fetchImpl ?? fetch;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const started = Date.now();

  const primary = resolvePrimary(options);
  const fallback = resolveFallback(options, primary);
  const endpoints = fallback ? [primary, fallback] : [primary];

  let lastError: Error | null = null;

  for (let endpointIndex = 0; endpointIndex < endpoints.length; endpointIndex += 1) {
    const endpoint = endpoints[endpointIndex]!;

    let strippedRetryUsed = false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const body: Record<string, unknown> = {
        model: endpoint.model,
        messages: options.messages,
        temperature: options.temperature ?? 0.2,
        max_tokens: options.maxTokens ?? 2048,
        stream: false,
      };

      if (!strippedRetryUsed) {
        // Verified against b11982: without this, Qwen3.5 returns empty `content`
        // with finish_reason=length and a full `reasoning_content` block.
        body.chat_template_kwargs = { enable_thinking: options.thinking === true };
        if (options.jsonSchema) {
          body.response_format = {
            type: "json_schema",
            json_schema: {
              name: options.jsonSchema.name,
              strict: options.jsonSchema.strict ?? true,
              schema: options.jsonSchema.schema,
            },
          };
        }
      }
      if (options.tools) {
        body.tools = options.tools;
        body.tool_choice = options.toolChoice ?? "auto";
      }

      let response: Response;
      try {
        response = await doFetch(`${endpoint.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal: composeSignal(timeoutMs, options.signal),
        });
      } catch (error) {
        lastError = new LlmUnavailableError(endpoint.baseUrl, error);
        if (options.signal?.aborted) throw lastError;
        const isTimeout = error instanceof Error && error.name === "TimeoutError";
        // A hung endpoint will not improve within the same attempt budget:
        // move straight to the fallback instead of paying the timeout twice.
        if (!isTimeout && attempt === 0) {
          await sleep(retryDelayMs);
          continue;
        }
        break;
      }

      // Some builds/hosted APIs reject response_format or chat_template_kwargs;
      // retry once without the constraints and let the caller parse defensively.
      if (
        !response.ok &&
        response.status === 400 &&
        !strippedRetryUsed &&
        (body.response_format || body.chat_template_kwargs)
      ) {
        strippedRetryUsed = true;
        continue;
      }

      if (!response.ok && RETRYABLE_STATUS.has(response.status) && attempt === 0) {
        lastError = new Error(`llama-server ${endpoint.baseUrl} -> HTTP ${response.status}`);
        await sleep(retryDelayMs);
        continue;
      }

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 400);
        lastError = new Error(`llama-server ${endpoint.baseUrl} -> HTTP ${response.status}: ${detail}`);
        break;
      }

      const json = (await response.json()) as {
        choices?: Array<{
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
          };
        }>;
      };

      const message = json.choices?.[0]?.message;
      return {
        text: (message?.content ?? "").trim(),
        reasoning: (message?.reasoning_content ?? "").trim(),
        toolCalls: (message?.tool_calls ?? []).map((call) => ({
          name: call.function?.name ?? "",
          arguments: call.function?.arguments ?? "{}",
        })),
        raw: json,
        ms: Date.now() - started,
      };
    }
  }

  throw lastError ?? new Error("llm request failed");
}

/** GET /health — resolves false instead of throwing. */
export async function isHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(env.timeouts.healthMs),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => ({}))) as { status?: string };
    return body.status === "ok";
  } catch {
    return false;
  }
}

/**
 * Extracts the first balanced JSON object from a model reply. Small models love
 * to wrap JSON in prose or fences even when told not to.
 */
export function extractJson<T = unknown>(text: string): T | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const char = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1)) as T;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
