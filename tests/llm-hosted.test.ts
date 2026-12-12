import { beforeAll, describe, expect, it } from "vitest";

/**
 * Hosted-endpoint wiring is read from the environment at import time, so set
 * it before the client module loads (same pattern as llm-fallback.test.ts).
 */
process.env.COORDINATOR_MODEL = "primary-model";
process.env.COORDINATOR_API_KEY = "primary-key";
process.env.LLM_FALLBACK_URL = "http://fallback.test";
process.env.LLM_FALLBACK_MODEL = "fallback-model";
process.env.LLM_FALLBACK_API_KEY = "fallback-key";

type Client = typeof import("@/lib/llm/client");
let chat: Client["chat"];

beforeAll(async () => {
  ({ chat } = await import("@/lib/llm/client"));
});

interface RecordedCall {
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

function okJson(text: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Builds a fetch stub that records calls and delegates the response choice
 * to `handler(callNumberForThatHost, url)`.
 */
function stubFetch(handler: (host: string, callIndex: number, url: string) => Response | Error) {
  const calls: RecordedCall[] = [];
  const counts = new Map<string, number>();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const host = new URL(url).host;
    const index = counts.get(host) ?? 0;
    counts.set(host, index + 1);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      authorization: headers.get("authorization"),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    const outcome = handler(host, index, url);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const MESSAGES = [{ role: "user" as const, content: "hello" }];

describe("hosted AI endpoint wiring", () => {
  it("sends the env model and bearer key to the primary endpoint", async () => {
    const { fetchImpl, calls } = stubFetch(() => okJson("primary ok"));

    const result = await chat({ messages: MESSAGES, retryDelayMs: 0, fetchImpl });

    expect(result.text).toBe("primary ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.model).toBe("primary-model");
    expect(calls[0]?.authorization).toBe("Bearer primary-key");
  });

  it("retries a 5xx once, then falls back to the env fallback endpoint", async () => {
    const { fetchImpl, calls } = stubFetch((host) =>
      host === "fallback.test" ? okJson("from fallback") : new Response("boom", { status: 503 }),
    );

    const result = await chat({ messages: MESSAGES, retryDelayMs: 0, fetchImpl });

    expect(result.text).toBe("from fallback");
    const primaryCalls = calls.filter((c) => !c.url.includes("fallback.test"));
    const fallbackCalls = calls.filter((c) => c.url.includes("fallback.test"));
    expect(primaryCalls).toHaveLength(2);
    expect(fallbackCalls).toHaveLength(1);
    expect(fallbackCalls[0]?.body.model).toBe("fallback-model");
    expect(fallbackCalls[0]?.authorization).toBe("Bearer fallback-key");
  });

  it("falls back after a network failure on the primary", async () => {
    const { fetchImpl, calls } = stubFetch((host) =>
      host === "fallback.test" ? okJson("rescued") : new TypeError("fetch failed"),
    );

    const result = await chat({ messages: MESSAGES, retryDelayMs: 0, fetchImpl });

    expect(result.text).toBe("rescued");
    expect(calls.filter((c) => c.url.includes("fallback.test"))).toHaveLength(1);
  });

  it("retries a schema-rejecting 400 without constraints and does not fall back", async () => {
    const { fetchImpl, calls } = stubFetch((_host, index) =>
      index === 0 ? new Response("bad schema", { status: 400 }) : okJson("stripped ok"),
    );

    const result = await chat({
      messages: MESSAGES,
      retryDelayMs: 0,
      fetchImpl,
      jsonSchema: { name: "test", schema: { type: "object" } },
    });

    expect(result.text).toBe("stripped ok");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body.response_format).toBeDefined();
    expect(calls[1]?.body.response_format).toBeUndefined();
    expect(calls[1]?.body.chat_template_kwargs).toBeUndefined();
  });

  it("throws the last error when primary and fallback both fail", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("down", { status: 503 }));

    await expect(chat({ messages: MESSAGES, retryDelayMs: 0, fetchImpl })).rejects.toThrow(/HTTP 503/);
    expect(calls).toHaveLength(4);
  });

  it("honours fallback:false even when an env fallback is configured", async () => {
    const { fetchImpl, calls } = stubFetch((host) =>
      host === "fallback.test" ? okJson("should not happen") : new Response("down", { status: 500 }),
    );

    await expect(
      chat({ messages: MESSAGES, retryDelayMs: 0, fallback: false, fetchImpl }),
    ).rejects.toThrow(/HTTP 500/);
    expect(calls.every((c) => !c.url.includes("fallback.test"))).toBe(true);
  });

  it("never env-falls-back an explicit vision call", async () => {
    const { fetchImpl, calls } = stubFetch((host) =>
      host === "fallback.test" ? okJson("should not happen") : new Response("down", { status: 500 }),
    );

    await expect(
      chat({
        messages: MESSAGES,
        retryDelayMs: 0,
        baseUrl: "http://127.0.0.1:3012",
        fetchImpl,
      }),
    ).rejects.toThrow(/HTTP 500/);
    expect(calls.every((c) => !c.url.includes("fallback.test"))).toBe(true);
    expect(calls[0]?.url).toContain("127.0.0.1:3012");
  });

  it("uses per-call model and key overrides over the env config", async () => {
    const { fetchImpl, calls } = stubFetch(() => okJson("override ok"));

    await chat({
      messages: MESSAGES,
      retryDelayMs: 0,
      model: "custom-model",
      apiKey: "custom-key",
      fetchImpl,
    });

    expect(calls[0]?.body.model).toBe("custom-model");
    expect(calls[0]?.authorization).toBe("Bearer custom-key");
  });
});
