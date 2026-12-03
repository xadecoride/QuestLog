import { describe, expect, it, vi } from "vitest";
import { DomainError, type DomainErrorCode } from "../domain/errors";
import { defaultAiSettings, type AiProvider, type AiSettings } from "./settings";
import {
  AI_MODELS_CATALOG_LIMIT,
  AI_MODELS_LIMIT,
  AI_MODELS_RESPONSE_LIMIT_BYTES,
  aiModelsEndpoint,
  testAiConnection,
} from "./connection";
import { AI_MODEL_SUGGESTIONS, declaredCapabilities } from "./providers";

const KEY = "sk-test-secret-456";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function settings(provider: AiProvider, patch: Partial<AiSettings> = {}): AiSettings {
  return { ...defaultAiSettings(provider), api_key: KEY, ...patch };
}

function jsonFetch(payload: unknown, status = 200) {
  return vi.fn<FetchLike>(async () => new Response(JSON.stringify(payload), {
    status, headers: { "content-type": "application/json" },
  }));
}

async function expectCode(run: Promise<unknown>, code: DomainErrorCode) {
  const failure = await run.then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(DomainError);
  expect((failure as DomainError).code).toBe(code);
}

describe("AI connection test", () => {
  it("uses the OpenAI-compatible models endpoint with the key only in the Authorization header", async () => {
    const fetchImpl = jsonFetch({ data: [{ id: "gpt-4.1-mini" }, { id: "gpt-4.1" }, { id: "gpt-4.1-mini" }] });
    const result = await testAiConnection({ settings: settings("openai"), fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/models");
    expect(url).not.toContain(KEY);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.referrerPolicy).toBe("no-referrer");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(result.models).toEqual(["gpt-4.1-mini", "gpt-4.1"]);
    expect(result.model_available).toBe(true);
    expect(result.capabilities).toEqual(declaredCapabilities("openai"));
    expect(result.latency_ms).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(result.checked_at))).toBe(false);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("uses the plain models endpoint and bearer auth for a custom provider", async () => {
    const custom = {
      ...defaultAiSettings("custom"), base_url: "https://llm.example.com/v1", model: "my-model",
      api_key: KEY,
    };
    const fetchImpl = jsonFetch({ data: [{ id: "my-model" }, { id: "other" }] });
    const result = await testAiConnection({ settings: custom, fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://llm.example.com/v1/models");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(result.models).toEqual(["my-model", "other"]);
    expect(result.model_available).toBe(true);
    expect(result.capabilities).toEqual(declaredCapabilities("custom"));
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("queries the models endpoint when the saved base URL is the complete chat endpoint", async () => {
    const custom = {
      ...defaultAiSettings("custom"), base_url: "https://api.inceptionlabs.ai/v1/chat/completions",
      model: "mercury-3", api_key: KEY,
    };
    const fetchImpl = jsonFetch({ data: [{ id: "mercury-3" }] });
    const result = await testAiConnection({ settings: custom, fetchImpl });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.inceptionlabs.ai/v1/models");
    expect(result.base_url).toBe("https://api.inceptionlabs.ai/v1");
    expect(result.model_available).toBe(true);
  });

  it("uses Anthropic headers and its models endpoint", async () => {
    const fetchImpl = jsonFetch({ data: [{ id: "claude-sonnet-4-5" }] });
    const result = await testAiConnection({ settings: settings("anthropic"), fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/models");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(KEY);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(headers.authorization).toBeUndefined();
    expect(result.model_available).toBe(true);
  });

  it("queries Ollama tags without requiring or inventing a key", async () => {
    const fetchImpl = jsonFetch({ models: [{ name: "llama3.2" }, { model: "qwen2.5" }] });
    const result = await testAiConnection({ settings: { ...defaultAiSettings("ollama") }, fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:11434/api/tags");
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(result.models).toEqual(["llama3.2", "qwen2.5"]);
    expect(result.model_available).toBe(true);
  });

  it("sends an optional Ollama bearer token but never a key in the URL", async () => {
    const fetchImpl = jsonFetch({ models: [{ name: "llama3.2" }] });
    await testAiConnection({ settings: settings("ollama"), fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).not.toContain(KEY);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });

  it("requires a saved key for cloud providers and validates settings first", async () => {
    const fetchImpl = jsonFetch({ data: [] });
    await expectCode(testAiConnection({ settings: settings("openai", { api_key: null }), fetchImpl }), "AI_NOT_CONFIGURED");
    await expectCode(testAiConnection({ settings: settings("openai", { base_url: "http://example.com/v1" }), fetchImpl }), "AI_INVALID_SETTINGS");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps provider statuses to safe codes without echoing the key", async () => {
    for (const [status, code] of [[401, "AI_UNAUTHORIZED"], [403, "AI_UNAUTHORIZED"], [429, "AI_RATE_LIMITED"], [500, "AI_PROVIDER_ERROR"], [404, "AI_PROVIDER_ERROR"]] as const) {
      const fetchImpl = vi.fn(async () => new Response(`{"error":"${KEY}"}`, { status }));
      await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl }), code);
    }
  });

  it("maps network failures to AI_NETWORK_ERROR", async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError(`Failed to fetch ${KEY}`); });
    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl }), "AI_NETWORK_ERROR");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reports a reachable host without CORS headers as AI_CORS_BLOCKED", async () => {
    const baseUrl = "https://code.verboo.ai/router/v1";
    const fetchImpl = vi.fn<FetchLike>(async (_input, init) => {
      if (init.mode === "no-cors") return new Response(null, { status: 204 });
      throw new TypeError("Failed to fetch");
    });
    await expectCode(testAiConnection({
      settings: settings("custom", { base_url: baseUrl, model: "deepseek-v4.1-flash" }),
      fetchImpl,
    }), "AI_CORS_BLOCKED");

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1]!;
    expect(url).toBe("https://code.verboo.ai/");
    expect(init.mode).toBe("no-cors");
    expect(init.headers).toBeUndefined();
    expect(JSON.stringify(init)).not.toContain(KEY);
  });

  it("reports a CSP-blocked model request as AI_CSP_BLOCKED", async () => {
    const page = new EventTarget();
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { value: page, configurable: true, writable: true });
    try {
      const fetchImpl = vi.fn(async () => {
        const event = new Event("securitypolicyviolation") as Event & { violatedDirective?: string };
        event.violatedDirective = "connect-src";
        page.dispatchEvent(event);
        throw new TypeError("Failed to fetch");
      });
      await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl }), "AI_CSP_BLOCKED");
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else delete (globalThis as { window?: unknown }).window;
    }
  });

  it("aborts on timeout and on explicit cancellation", async () => {
    const hanging: (input: string, init: RequestInit) => Promise<Response> = (_input, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl: hanging, timeoutMs: 5 }), "AI_TIMEOUT");

    const controller = new AbortController();
    const cancelled = testAiConnection({ settings: settings("openai"), fetchImpl: hanging, signal: controller.signal });
    controller.abort();
    await expectCode(cancelled, "AI_CANCELLED");

    const fetchImpl = jsonFetch({ data: [] });
    const preAborted = new AbortController();
    preAborted.abort();
    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl, signal: preAborted.signal }), "AI_CANCELLED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("bounds the response size and rejects non-model payloads", async () => {
    const huge = vi.fn(async () => new Response("x".repeat(AI_MODELS_RESPONSE_LIMIT_BYTES + 1)));
    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl: huge }), "AI_INVALID_RESPONSE");

    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl: vi.fn(async () => new Response("{not json")) }), "AI_INVALID_RESPONSE");
    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl: jsonFetch({}) }), "AI_INVALID_RESPONSE");
    await expectCode(testAiConnection({ settings: settings("openai"), fetchImpl: jsonFetch({ data: "nope" }) }), "AI_INVALID_RESPONSE");
  });

  it("accepts a real-size catalog that is larger than the old 256 KiB bound", async () => {
    // OpenRouter currently returns ~909 KiB / 468 entries; the response itself is
    // valid metadata and must not be rejected because of the selector size.
    const data = Array.from({ length: 468 }, (_, index) => ({
      id: `vendor/model-${index}:free`,
      description: "x".repeat(1_900),
    }));
    const body = JSON.stringify({ data });
    expect(body.length).toBeGreaterThan(262_144);
    expect(body.length).toBeLessThan(AI_MODELS_RESPONSE_LIMIT_BYTES);

    const result = await testAiConnection({
      settings: settings("openrouter", { model: "vendor/model-300:free" }),
      fetchImpl: jsonFetch({ data }),
    });
    expect(result.catalog_size).toBe(468);
    expect(result.model_available).toBe(true);
    // The saved model sits past the 200-entry selector window, so it is pinned.
    expect(result.models).toHaveLength(AI_MODELS_LIMIT);
    expect(result.models[0]).toBe("vendor/model-300:free");
    expect(new Set(result.models).size).toBe(AI_MODELS_LIMIT);
  });

  it("keeps a selected model available and visible beyond the catalog selector window", async () => {
    const data = Array.from({ length: 468 }, (_, index) => ({ id: `model-${index}` }));
    const result = await testAiConnection({
      settings: settings("openai", { model: "model-215" }),
      fetchImpl: jsonFetch({ data }),
    });
    expect(result.catalog_size).toBe(468);
    expect(result.model_available).toBe(true);
    expect(result.models[0]).toBe("model-215");
    expect(result.models).toContain("model-0");
    expect(result.models).toHaveLength(AI_MODELS_LIMIT);
    expect(result.models).not.toContain("model-468");
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("deduplicates, trims and bounds the visible model list", async () => {
    const data = Array.from({ length: AI_MODELS_LIMIT + 20 }, (_, index) => ({ id: ` model-${index} ` }));
    data.push({ id: "model-0" }, { id: "x".repeat(300) }, { id: "" });
    const result = await testAiConnection({ settings: settings("openai"), fetchImpl: jsonFetch({ data }) });
    expect(result.models).toHaveLength(AI_MODELS_LIMIT);
    expect(result.models[0]).toBe("model-0");
    expect(result.catalog_size).toBe(AI_MODELS_LIMIT + 20);
    expect(result.models).not.toContain("");
    expect(result.models.some((id) => id.length > 200)).toBe(false);
  });

  it("caps a pathological catalog without dropping the saved model", async () => {
    const data = Array.from({ length: AI_MODELS_CATALOG_LIMIT + 50 }, (_, index) => ({ id: `model-${index}` }));
    data.push({ id: "model-9000" });
    const result = await testAiConnection({ settings: settings("openai"), fetchImpl: jsonFetch({ data }) });
    expect(result.catalog_size).toBe(AI_MODELS_CATALOG_LIMIT);
    expect(result.model_available).toBe(false);
  });

  it("reports a missing selected model without failing the connection", async () => {
    const result = await testAiConnection({ settings: settings("openai", { model: "custom-model" }), fetchImpl: jsonFetch({ data: [{ id: "gpt-4.1" }] }) });
    expect(result.model_available).toBe(false);
  });

  it("builds endpoints from the normalized base URL for every provider", () => {
    expect(aiModelsEndpoint("https://api.openai.com/v1/", "openai")).toBe("https://api.openai.com/v1/models");
    expect(aiModelsEndpoint("https://api.deepseek.com/v1", "deepseek")).toBe("https://api.deepseek.com/v1/models");
    expect(aiModelsEndpoint("http://127.0.0.1:11434/", "ollama")).toBe("http://127.0.0.1:11434/api/tags");
  });
});

describe("declared AI capabilities", () => {
  it("declares a complete profile for every provider and suggests unique models", () => {
    for (const provider of Object.keys(AI_MODEL_SUGGESTIONS) as AiProvider[]) {
      const suggestions = AI_MODEL_SUGGESTIONS[provider];
      // Custom endpoints have no preset model suggestions; all known providers do.
      if (provider === "custom") expect(suggestions).toEqual([]);
      else {
        expect(suggestions.length).toBeGreaterThan(0);
        expect(new Set(suggestions).size).toBe(suggestions.length);
      }
      const capabilities = declaredCapabilities(provider);
      expect(Object.values(capabilities)).toHaveLength(3);
      expect(Object.values(capabilities).every((value) => typeof value === "boolean")).toBe(true);
    }
  });
});
