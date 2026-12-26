import { describe, expect, it, vi } from "vitest";
import { DomainError, type DomainErrorCode } from "../domain/errors";
import { defaultAiSettings, type AiProvider, type AiSettings } from "./settings";
import {
  AI_CHAT_RESPONSE_LIMIT_BYTES, AI_MESSAGE_TEXT_LIMIT, AI_PROMPT_JSON_NUDGE, AI_PROBE_MAX_TOKENS,
  aiChatEndpoint, aiConsentGranted, aiFinishKind, aiStructuredMode, chatCompletion, probeStructuredOutput,
} from "./adapter";

const KEY = "sk-adapter-secret-999";
const TASK_TEXT = "Секретная задача не для провайдера";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function settings(provider: AiProvider, patch: Partial<AiSettings> = {}): AiSettings {
  const base = defaultAiSettings(provider);
  return {
    ...base, api_key: KEY,
    consent_version: 1, consented_provider: provider, consented_base_url: base.base_url,
    consented_at: "2026-11-29T00:00:00.000Z",
    ...patch,
  };
}

function payloadWith(content: unknown) {
  return {
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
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

const messages = [{ role: "user" as const, content: "Верни JSON" }];

describe("OpenAI-compatible chat adapter", () => {
  it("uses native Custom chat with manual model and no browser or catalog call", async () => {
    const base = "https://gateway.example/tenant/v1";
    const invoke = vi.fn(async () => ({ status: 200, body: JSON.stringify(payloadWith("ok")) }));
    const browser = vi.fn().mockRejectedValue(new Error("blocked"));
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    vi.stubGlobal("fetch", browser);
    try {
      await chatCompletion({ settings: settings("custom", { base_url: base, consented_base_url: base, model: "org/private" }), messages });
      expect(invoke).toHaveBeenCalledExactlyOnceWith("ai_request", expect.objectContaining({
        url: `${base}/chat/completions`, key: KEY, body: expect.stringContaining('"model":"org/private"'),
      }));
      expect(browser).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it("posts a non-streaming request with the key only in the Authorization header", async () => {
    const schema = { type: "object" as const, additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };
    const fetchImpl = jsonFetch(payloadWith('{"ok":true}'));
    const result = await chatCompletion({ settings: settings("openai"), messages, schema, schema_name: "probe", fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(url).not.toContain(KEY);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.referrerPolicy).toBe("no-referrer");
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.accept).toBe("application/json");

    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: "gpt-4.1-mini", temperature: 0.2, max_tokens: 2048, stream: false });
    expect(body.messages).toEqual(messages);
    expect(body.response_format).toEqual({ type: "json_schema", json_schema: { name: "probe", strict: true, schema } });
    expect(JSON.stringify(body)).not.toContain(KEY);

    expect(result.mode).toBe("native_json_schema");
    expect(result.json).toEqual({ ok: true });
    expect(result.content).toBe('{"ok":true}');
    expect(result.finish_reason).toBe("stop");
    expect(result.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("uses the same transport and JSON mode for OpenRouter, DeepSeek and Moonshot", async () => {
    for (const provider of ["openrouter", "deepseek", "moonshot"] as const) {
      const fetchImpl = jsonFetch(payloadWith('{"ok":true}'));
      const result = await chatCompletion({ settings: settings(provider), messages, schema: { type: "object" }, fetchImpl });
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(aiChatEndpoint(settings(provider).base_url, provider));
      expect(url.endsWith("/chat/completions")).toBe(true);
      expect(JSON.parse(init.body as string).response_format).toEqual({ type: "json_object" });
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      expect(result.mode).toBe("json_mode");
    }
  });

  it("treats the custom provider as an OpenAI-compatible endpoint with a required key", async () => {
    const custom = { ...defaultAiSettings("custom"), base_url: "https://llm.example.com/v1", model: "my-model" };
    const settingsCustom = {
      ...custom, api_key: KEY,
      consent_version: 1, consented_provider: "custom", consented_base_url: "https://llm.example.com/v1",
      consented_at: "2026-12-03T00:00:00.000Z",
    };
    const fetchImpl = jsonFetch(payloadWith('{"ok":true}'));
    const result = await chatCompletion({ settings: settingsCustom, messages, schema: { type: "object" }, fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://llm.example.com/v1/chat/completions");
    expect(url).not.toContain(KEY);
    expect(JSON.parse(init.body as string).response_format).toEqual({ type: "json_object" });
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(result.mode).toBe("json_mode");
    expect(result.json).toEqual({ ok: true });

    // A custom endpoint without a saved key is refused before any network call.
    await expectCode(chatCompletion({ settings: { ...settingsCustom, api_key: null }, messages, fetchImpl }), "AI_NOT_CONFIGURED");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("targets /v1/chat/completions for Ollama and omits a missing key", async () => {
    const fetchImpl = jsonFetch(payloadWith("plain answer"));
    const result = await chatCompletion({
      settings: settings("ollama", { api_key: null }), messages, fetchImpl,
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(result.mode).toBe("plain");
    expect(result.content).toBe("plain answer");
    expect(result.json).toBeNull();
  });

  it("requires consent bound to the exact saved provider and URL", async () => {
    const fetchImpl = jsonFetch(payloadWith("{}"));
    await expectCode(chatCompletion({
      settings: settings("openai", { consent_version: 0, consented_provider: null, consented_base_url: null, consented_at: null }),
      messages, fetchImpl,
    }), "AI_CONSENT_REQUIRED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requires a saved key for cloud providers but not for Ollama", async () => {
    const fetchImpl = jsonFetch(payloadWith("{}"));
    await expectCode(chatCompletion({ settings: settings("openai", { api_key: null }), messages, fetchImpl }), "AI_NOT_CONFIGURED");
    expect(fetchImpl).not.toHaveBeenCalled();
    const ollama = vi.fn<FetchLike>(async () => new Response(JSON.stringify(payloadWith("ok")), { status: 200 }));
    await expect(chatCompletion({ settings: settings("ollama", { api_key: null }), messages, fetchImpl: ollama })).resolves.toMatchObject({ provider: "ollama" });
  });

  it("maps provider statuses to safe codes without echoing the key", async () => {
    for (const [status, code] of [[401, "AI_UNAUTHORIZED"], [403, "AI_UNAUTHORIZED"], [429, "AI_RATE_LIMITED"], [500, "AI_PROVIDER_ERROR"], [404, "AI_PROVIDER_ERROR"]] as const) {
      const fetchImpl = vi.fn<FetchLike>(async () => new Response(`{"error":"${KEY}"}`, { status }));
      const failure = await chatCompletion({ settings: settings("openai"), messages, fetchImpl }).then(() => null, (error: unknown) => error);
      expect((failure as DomainError).code).toBe(code);
      expect(String((failure as Error).message)).not.toContain(KEY);
    }
  });

  it("times out, honours explicit cancellation and rejects pre-aborted calls", async () => {
    const hanging: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
    await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl: hanging, timeoutMs: 5 }), "AI_TIMEOUT");

    const controller = new AbortController();
    const cancelled = chatCompletion({ settings: settings("openai"), messages, fetchImpl: hanging, signal: controller.signal });
    controller.abort();
    await expectCode(cancelled, "AI_CANCELLED");

    const fetchImpl = jsonFetch(payloadWith("{}"));
    const preAborted = new AbortController();
    preAborted.abort();
    await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl, signal: preAborted.signal }), "AI_CANCELLED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("bounds the response and rejects malformed chat payloads", async () => {
    const huge = vi.fn<FetchLike>(async () => new Response("x".repeat(AI_CHAT_RESPONSE_LIMIT_BYTES + 1)));
    await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl: huge }), "AI_INVALID_RESPONSE");

    const invalid = [
      "{not json",
      {},
      { choices: [] },
      { choices: [{ message: { content: 42 } }] },
      { choices: [{ message: {} }] },
      { choices: "nope" },
    ];
    for (const payload of invalid) {
      await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl: jsonFetch(payload) }), "AI_INVALID_RESPONSE");
    }
  });

  it("requires valid JSON object content only when a schema is requested", async () => {
    await expectCode(chatCompletion({
      settings: settings("openai"), messages, schema: { type: "object" }, fetchImpl: jsonFetch(payloadWith("not json")),
    }), "AI_INVALID_RESPONSE");
    await expectCode(chatCompletion({
      settings: settings("openai"), messages, schema: { type: "object" }, fetchImpl: jsonFetch(payloadWith("[1,2]")),
    }), "AI_INVALID_RESPONSE");

    const plain = await chatCompletion({ settings: settings("openai"), messages, fetchImpl: jsonFetch(payloadWith("просто текст")) });
    expect(plain.content).toBe("просто текст");
    expect(plain.json).toBeNull();
  });

  it("validates messages and request limits before sending anything", async () => {
    const fetchImpl = jsonFetch(payloadWith("{}"));
    await expectCode(chatCompletion({ settings: settings("openai"), messages: [], fetchImpl }), "AI_INVALID_REQUEST");
    await expectCode(chatCompletion({ settings: settings("openai"), messages: [{ role: "user", content: "x".repeat(AI_MESSAGE_TEXT_LIMIT + 1) }], fetchImpl }), "AI_INVALID_REQUEST");
    await expectCode(chatCompletion({ settings: settings("openai"), messages, max_tokens: 0, fetchImpl }), "AI_INVALID_REQUEST");
    await expectCode(chatCompletion({ settings: settings("openai"), messages, temperature: 3, fetchImpl }), "AI_INVALID_REQUEST");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("structured output rejection", () => {
  // Real symptom: OpenRouter `:free` variants advertise tools/structured outputs
  // in their description but reject `response_format`. The transport reports a
  // dedicated code and never retries, so the caller owns the request budget.
  const REJECTION = {
    error: { message: "response_format is unsupported for this model", code: 400 },
  };

  function sequence(...steps: Array<{ status: number; body: string }>) {
    let index = 0;
    return vi.fn<FetchLike>(async () => {
      const step = steps[Math.min(index, steps.length - 1)]!;
      index += 1;
      return new Response(step.body, { status: step.status, headers: { "content-type": "application/json" } });
    });
  }

  it("reports a rejected response_format after exactly one request", async () => {
    const fetchImpl = sequence({ status: 400, body: JSON.stringify(REJECTION) });
    const settingsOpenRouter = settings("openrouter", { model: "nvidia/nemotron-3-ultra-550b-a55b:free" });
    await expectCode(chatCompletion({
      settings: settingsOpenRouter, messages, schema: { type: "object", additionalProperties: false }, schema_name: "probe", fetchImpl,
    }), "AI_STRUCTURED_UNSUPPORTED");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.model).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("detects OpenRouter's parameter-routing 404 and keeps unrelated failures generic", async () => {
    const routing = sequence({
      status: 404,
      body: JSON.stringify({
        error: {
          message: "No endpoints found that can handle the requested parameters. Try disabling endpoint filtering.",
          metadata: { failed_routing_step: "Filter by Parameters" },
        },
      }),
    });
    await expectCode(chatCompletion({ settings: settings("openrouter"), messages, schema: { type: "object" }, fetchImpl: routing }), "AI_STRUCTURED_UNSUPPORTED");
    expect(routing).toHaveBeenCalledTimes(1);

    // A plain "model not found" 404 is not a structured-output rejection.
    const missing = sequence({ status: 404, body: JSON.stringify({ error: { message: "No endpoints found for model" } }) });
    await expectCode(chatCompletion({ settings: settings("openrouter"), messages, schema: { type: "object" }, fetchImpl: missing }), "AI_PROVIDER_ERROR");
    expect(missing).toHaveBeenCalledTimes(1);

    const plainBad = sequence({ status: 400, body: JSON.stringify({ error: { message: "invalid request" } }) });
    await expectCode(chatCompletion({ settings: settings("openai"), messages, schema: { type: "object" }, fetchImpl: plainBad }), "AI_PROVIDER_ERROR");
    expect(plainBad).toHaveBeenCalledTimes(1);

    // A 5xx is never treated as proof that the parameter is unsupported.
    const serverError = sequence({ status: 500, body: JSON.stringify(REJECTION) });
    await expectCode(chatCompletion({ settings: settings("openai"), messages, schema: { type: "object" }, fetchImpl: serverError }), "AI_PROVIDER_ERROR");
    expect(serverError).toHaveBeenCalledTimes(1);

    // Without a schema there is no structured parameter to blame.
    const noSchema = sequence({ status: 400, body: JSON.stringify(REJECTION) });
    await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl: noSchema }), "AI_PROVIDER_ERROR");
    expect(noSchema).toHaveBeenCalledTimes(1);

    // Status mapping keeps priority: an auth failure is not a parameter issue.
    const unauthorized = sequence({ status: 401, body: JSON.stringify(REJECTION) });
    await expectCode(chatCompletion({ settings: settings("openai"), messages, schema: { type: "object" }, fetchImpl: unauthorized }), "AI_UNAUTHORIZED");
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it("builds a local prompt_json request on override and tolerates one code fence", async () => {
    const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
    const fetchImpl = sequence({ status: 200, body: JSON.stringify(payloadWith("```json\n{\"ok\":true}\n```")) });
    const result = await chatCompletion({
      settings: settings("openrouter"), messages, schema, schema_name: "probe", structuredMode: "prompt_json", fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.response_format).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content.startsWith(AI_PROMPT_JSON_NUDGE)).toBe(true);
    expect(body.messages[0].content).toContain(JSON.stringify(schema));
    expect(body.messages.slice(1)).toEqual(messages);
    expect(result.mode).toBe("prompt_json");
    expect(result.json).toEqual({ ok: true });
  });

  it("still rejects prose and truncated local JSON", async () => {
    const prose = sequence({ status: 200, body: JSON.stringify(payloadWith("Вот задачи: (список опущен)")) });
    await expectCode(chatCompletion({
      settings: settings("openrouter"), messages, schema: { type: "object" }, structuredMode: "prompt_json", fetchImpl: prose,
    }), "AI_INVALID_RESPONSE");
    expect(prose).toHaveBeenCalledTimes(1);

    const truncated = sequence({
      status: 200,
      body: JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"ok":tr' }, finish_reason: "length" }] }),
    });
    await expectCode(chatCompletion({
      settings: settings("openrouter"), messages, schema: { type: "object" }, structuredMode: "prompt_json", fetchImpl: truncated,
    }), "AI_TRUNCATED");
    expect(truncated).toHaveBeenCalledTimes(1);
  });
});

describe("structured output probe fallback", () => {
  function sequence(...steps: Array<{ status: number; body: string }>) {
    let index = 0;
    return vi.fn<FetchLike>(async () => {
      const step = steps[Math.min(index, steps.length - 1)]!;
      index += 1;
      return new Response(step.body, { status: step.status, headers: { "content-type": "application/json" } });
    });
  }

  it("retries once with prompt_json when the provider rejects enforcement", async () => {
    const fetchImpl = sequence(
      { status: 400, body: JSON.stringify({ error: { message: "response_format is unsupported" } }) },
      { status: 200, body: JSON.stringify(payloadWith('{"ok":true,"note":"ready"}')) },
    );
    const result = await probeStructuredOutput({ settings: settings("openrouter"), fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const second = JSON.parse(fetchImpl.mock.calls[1]![1].body as string);
    expect(second.response_format).toBeUndefined();
    expect(second.messages[0].content.startsWith(AI_PROMPT_JSON_NUDGE)).toBe(true);
    expect(second.max_tokens).toBe(AI_PROBE_MAX_TOKENS);
    expect(JSON.stringify(second)).not.toContain(KEY);
    expect(result).toMatchObject({ ok: true, note: "ready", mode: "prompt_json" });
  });

  it("retries once when enforcement was ignored and the body was not JSON", async () => {
    const fetchImpl = sequence(
      { status: 200, body: JSON.stringify(payloadWith("Извините, вот ответ:")) },
      { status: 200, body: JSON.stringify(payloadWith('{"ok":true,"note":"ok"}')) },
    );
    const result = await probeStructuredOutput({ settings: settings("openai"), fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const first = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    const second = JSON.parse(fetchImpl.mock.calls[1]![1].body as string);
    expect(first.response_format.type).toBe("json_schema");
    expect(second.response_format).toBeUndefined();
    expect(result.mode).toBe("prompt_json");
  });

  it("stops after one fallback and never sends a third request", async () => {
    const twice = sequence(
      { status: 400, body: JSON.stringify({ error: { message: "json_schema not supported" } }) },
      { status: 200, body: JSON.stringify(payloadWith("not json")) },
    );
    await expectCode(probeStructuredOutput({ settings: settings("openrouter"), fetchImpl: twice }), "AI_INVALID_RESPONSE");
    expect(twice).toHaveBeenCalledTimes(2);

    // Auth failures are terminal: no fallback attempt is wasted on them.
    const unauthorized = sequence({ status: 401, body: JSON.stringify({ error: "nope" }) });
    await expectCode(probeStructuredOutput({ settings: settings("openai"), fetchImpl: unauthorized }), "AI_UNAUTHORIZED");
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });
});

describe("structured output probe", () => {
  it("sends only fixed synthetic text with bounded tokens and reports the mode", async () => {
    const fetchImpl = jsonFetch(payloadWith('{"ok":true,"note":"ready"}'));
    const result = await probeStructuredOutput({ settings: settings("openai"), fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0]!;
    const body = JSON.parse(init.body as string);

    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[1].role).toBe("user");
    expect(JSON.stringify(body)).not.toContain(TASK_TEXT);
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(body.max_tokens).toBe(AI_PROBE_MAX_TOKENS);
    expect(body.temperature).toBe(0);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(result).toMatchObject({ ok: true, note: "ready", mode: "native_json_schema", provider: "openai" });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("rejects a shape outside the probe schema and still requires consent", async () => {
    await expectCode(probeStructuredOutput({ settings: settings("openai"), fetchImpl: jsonFetch(payloadWith('{"ok":"yes"}')) }), "AI_INVALID_RESPONSE");
    await expectCode(probeStructuredOutput({ settings: settings("openai"), fetchImpl: jsonFetch(payloadWith('{"note":"x"}')) }), "AI_INVALID_RESPONSE");
    await expectCode(probeStructuredOutput({
      settings: settings("openai", { consent_version: 0, consented_provider: null, consented_base_url: null, consented_at: null }),
      fetchImpl: jsonFetch(payloadWith('{"ok":true,"note":"x"}')),
    }), "AI_CONSENT_REQUIRED");
  });

  it("uses JSON mode for providers without native schema support", async () => {
    const fetchImpl = jsonFetch(payloadWith('{"ok":true,"note":"x"}'));
    const result = await probeStructuredOutput({ settings: settings("deepseek"), fetchImpl });
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(result.mode).toBe("json_mode");
  });

  it("reports a probe refusal as a terminal AI_REFUSED", async () => {
    const refusal = { choices: [{ message: { role: "assistant", content: null, refusal: "no" }, finish_reason: "stop" }] };
    await expectCode(probeStructuredOutput({ settings: settings("openai"), fetchImpl: jsonFetch(refusal) }), "AI_REFUSED");
  });
});

describe("Anthropic Messages adapter", () => {
  function anthropicText(text: string, stop_reason = "end_turn") {
    return {
      content: [{ type: "text", text }],
      stop_reason,
      usage: { input_tokens: 12, output_tokens: 5 },
    };
  }

  function toolPayload(input: unknown) {
    return {
      content: [{ type: "tool_use", id: "toolu_1", name: "questlog_structured_probe", input }],
      stop_reason: "tool_use",
      usage: { input_tokens: 12, output_tokens: 5 },
    };
  }

  it("posts /messages with browser CORS opt-in, top-level system and tool schema", async () => {
    const schema = { type: "object" as const, additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };
    const fetchImpl = jsonFetch(toolPayload({ ok: true, note: "ready" }));
    const result = await chatCompletion({
      settings: settings("anthropic", { temperature: 1.7 }),
      messages: [{ role: "system", content: "Только JSON" }, { role: "user", content: "Верни JSON" }],
      schema, schema_name: "questlog_structured_probe", fetchImpl,
    });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(url).not.toContain(KEY);
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(KEY);
    expect(headers.authorization).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(headers.accept).toBe("application/json");
    expect(headers["content-type"]).toBe("application/json");

    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: "claude-sonnet-4-5", temperature: 1, max_tokens: 2048, stream: false, system: "Только JSON" });
    expect(body.messages).toEqual([{ role: "user", content: "Верни JSON" }]);
    expect(body.tools).toEqual([{ name: "questlog_structured_probe", description: expect.any(String), input_schema: schema }]);
    expect(body.tool_choice).toEqual({ type: "tool", name: "questlog_structured_probe" });
    expect(JSON.stringify(body)).not.toContain(KEY);

    expect(result).toMatchObject({
      mode: "tool_use", json: { ok: true, note: "ready" }, content: '{"ok":true,"note":"ready"}', finish_reason: "tool_use",
    });
    expect(result.usage).toEqual({ prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("concatenates text blocks in plain mode without tools or system", async () => {
    const fetchImpl = jsonFetch({ ...anthropicText("просто текст"), content: [{ type: "text", text: "просто " }, { type: "text", text: "текст" }] });
    const result = await chatCompletion({ settings: settings("anthropic"), messages, fetchImpl });
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.system).toBeUndefined();
    expect(result).toMatchObject({ mode: "plain", content: "просто текст", json: null, finish_reason: "end_turn" });
  });

  it("accepts JSON text when a compatible proxy skips the tool_use block", async () => {
    const fetchImpl = jsonFetch(anthropicText('{"ok":true,"note":"fallback"}'));
    const result = await chatCompletion({ settings: settings("anthropic"), messages, schema: { type: "object" }, fetchImpl });
    expect(result).toMatchObject({ mode: "tool_use", json: { ok: true, note: "fallback" } });
  });

  it("runs the synthetic probe through tool_use without task text or key in the body", async () => {
    const fetchImpl = jsonFetch(toolPayload({ ok: true, note: "ready" }));
    const result = await probeStructuredOutput({ settings: settings("anthropic"), fetchImpl });
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe("user");
    expect(body.system).toContain("probe");
    expect(body.temperature).toBe(0);
    expect(body.max_tokens).toBe(AI_PROBE_MAX_TOKENS);
    expect(body.tools[0].input_schema.required).toEqual(["ok", "note"]);
    expect(body.tool_choice).toEqual({ type: "tool", name: "questlog_structured_probe" });
    expect(JSON.stringify(body)).not.toContain(TASK_TEXT);
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(result).toMatchObject({ mode: "tool_use", ok: true, note: "ready", provider: "anthropic" });
  });

  it("rejects assistant-first conversations and invalid Anthropic payloads", async () => {
    const fetchImpl = jsonFetch(toolPayload({ ok: true }));
    await expectCode(chatCompletion({ settings: settings("anthropic"), messages: [{ role: "assistant", content: "x" }], fetchImpl }), "AI_INVALID_REQUEST");
    await expectCode(chatCompletion({ settings: settings("anthropic"), messages: [{ role: "system", content: "x" }], fetchImpl }), "AI_INVALID_REQUEST");
    expect(fetchImpl).not.toHaveBeenCalled();

    for (const payload of [
      {},
      { content: "nope" },
      { content: [] },
      { content: [{ type: "tool_use", input: [1, 2] }] },
    ]) {
      await expectCode(chatCompletion({
        settings: settings("anthropic"), messages, schema: { type: "object" }, fetchImpl: jsonFetch(payload),
      }), "AI_INVALID_RESPONSE");
    }
  });

  it("still requires the saved key and consent before the Anthropic request", async () => {
    const fetchImpl = jsonFetch(toolPayload({ ok: true }));
    await expectCode(chatCompletion({ settings: settings("anthropic", { api_key: null }), messages, fetchImpl }), "AI_NOT_CONFIGURED");
    await expectCode(chatCompletion({
      settings: settings("anthropic", { consent_version: 0, consented_provider: null, consented_base_url: null, consented_at: null }),
      messages, fetchImpl,
    }), "AI_CONSENT_REQUIRED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("adapter helpers", () => {
  it("builds compatible endpoints and structured modes deterministically", () => {
    expect(aiChatEndpoint("https://api.openai.com/v1/", "openai")).toBe("https://api.openai.com/v1/chat/completions");
    expect(aiChatEndpoint("https://openrouter.ai/api/v1", "openrouter")).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(aiChatEndpoint("http://127.0.0.1:11434/", "ollama")).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(aiStructuredMode("openai", true)).toBe("native_json_schema");
    expect(aiStructuredMode("deepseek", true)).toBe("json_mode");
    expect(aiStructuredMode("anthropic", true)).toBe("tool_use");
    expect(aiStructuredMode("openai", false)).toBe("plain");
    expect(aiChatEndpoint("https://api.anthropic.com/v1/", "anthropic")).toBe("https://api.anthropic.com/v1/messages");
  });

  it("does not duplicate a complete endpoint the user pasted as the base URL", () => {
    // This exact paste caused `…/v1/chat/completions/chat/completions` and a 404.
    expect(aiChatEndpoint("https://api.inceptionlabs.ai/v1/chat/completions", "custom"))
      .toBe("https://api.inceptionlabs.ai/v1/chat/completions");
    expect(aiChatEndpoint("https://api.inceptionlabs.ai/v1/chat/completions/", "custom"))
      .toBe("https://api.inceptionlabs.ai/v1/chat/completions");
    expect(aiChatEndpoint("https://api.openai.com/v1/models", "openai"))
      .toBe("https://api.openai.com/v1/chat/completions");
  });

  it("only treats consent for the same normalized destination as granted", () => {
    expect(aiConsentGranted(settings("openai"))).toBe(true);
    expect(aiConsentGranted(settings("openai", { consent_version: 0, consented_provider: null, consented_base_url: null, consented_at: null }))).toBe(false);
    expect(aiConsentGranted(settings("openai", { base_url: "https://api.openai.com/v2" }))).toBe(false);
    expect(aiConsentGranted(settings("openai", { consented_base_url: null }))).toBe(false);
  });

  it("keeps consent for records saved with the complete endpoint", () => {
    const endpoint = "https://api.inceptionlabs.ai/v1/chat/completions";
    const legacy = settings("custom", { base_url: endpoint, model: "mercury-3", consented_base_url: endpoint });
    expect(aiConsentGranted(legacy)).toBe(true);
    // One side already normalized by a later save must still match.
    const mixed = settings("custom", { base_url: "https://api.inceptionlabs.ai/v1", consented_base_url: endpoint });
    expect(aiConsentGranted(mixed)).toBe(true);
  });
});

describe("CSP-blocked transport", () => {
  function withPage<T>(page: EventTarget, run: () => Promise<T>): Promise<T> {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { value: page, configurable: true, writable: true });
    return run().finally(() => {
      if (original) Object.defineProperty(globalThis, "window", original);
      else delete (globalThis as { window?: unknown }).window;
    });
  }

  function violation(target: EventTarget, directive: string) {
    const event = new Event("securitypolicyviolation") as Event & { violatedDirective?: string };
    event.violatedDirective = directive;
    target.dispatchEvent(event);
  }

  it("explains a blocked request as AI_CSP_BLOCKED", async () => {
    const page = new EventTarget();
    await withPage(page, async () => {
      const fetchImpl = vi.fn<FetchLike>(async () => {
        violation(page, "connect-src");
        throw new TypeError("Failed to fetch");
      });
      await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl }), "AI_CSP_BLOCKED");
      // CSP wins before the CORS probe: the provider was never contacted.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps an ordinary network failure as AI_NETWORK_ERROR", async () => {
    const page = new EventTarget();
    await withPage(page, async () => {
      const fetchImpl = vi.fn<FetchLike>(async () => { throw new TypeError("Failed to fetch"); });
      await expectCode(chatCompletion({ settings: settings("openai"), messages, fetchImpl }), "AI_NETWORK_ERROR");
      // The probe was attempted and also failed, so the host is genuinely unreachable.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });

  it("reports a reachable host without CORS headers as AI_CORS_BLOCKED", async () => {
    const page = new EventTarget();
    await withPage(page, async () => {
      const baseUrl = "https://code.verboo.ai/router/v1";
      const fetchImpl = vi.fn<FetchLike>(async (_input, init) => {
        if (init.mode === "no-cors") return new Response(null, { status: 204 });
        throw new TypeError("Failed to fetch");
      });
      await expectCode(chatCompletion({
        settings: settings("custom", { base_url: baseUrl, model: "deepseek-v4.1-flash", consented_base_url: baseUrl }),
        messages,
        fetchImpl,
      }), "AI_CORS_BLOCKED");

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const [url, init] = fetchImpl.mock.calls[1]!;
      expect(url).toBe("https://code.verboo.ai/");
      expect(init.mode).toBe("no-cors");
      expect(init.redirect).toBe("follow");
      expect(init.headers).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(JSON.stringify(init)).not.toContain(KEY);
      expect(JSON.stringify(init)).not.toContain(TASK_TEXT);
    });
  });
});

describe("finish reason classification", () => {
  const schema = { type: "object" as const };

  it("normalizes both provider vocabularies", () => {
    for (const reason of ["stop", "end_turn", "stop_sequence", "tool_use", "tool_calls", "function_call"]) {
      expect(aiFinishKind("openai", reason)).toBe("stop");
      expect(aiFinishKind("anthropic", reason)).toBe("stop");
    }
    expect(aiFinishKind("openai", "length")).toBe("truncated");
    expect(aiFinishKind("anthropic", "max_tokens")).toBe("truncated");
    expect(aiFinishKind("openai", "content_filter")).toBe("refusal");
    expect(aiFinishKind("anthropic", "refusal")).toBe("refusal");
    expect(aiFinishKind("openai", "max_tokens")).toBe("other");
    expect(aiFinishKind("anthropic", "length")).toBe("other");
    expect(aiFinishKind("openai", null)).toBe("other");
    expect(aiFinishKind("anthropic", "mystery")).toBe("other");
  });

  it("surfaces an OpenAI refusal without parsing JSON", async () => {
    const fetchImpl = jsonFetch({
      choices: [{ message: { role: "assistant", content: null, refusal: "I can't help." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
    });
    const result = await chatCompletion({ settings: settings("openai"), messages, schema, fetchImpl });
    expect(result).toMatchObject({ finish_kind: "refusal", refusal: "I can't help.", json: null, finish_reason: "stop" });
    expect(result.content).toBe("");
  });

  it("classifies content_filter as refusal and truncated JSON as AI_TRUNCATED", async () => {
    const filtered = await chatCompletion({
      settings: settings("openai"), messages,
      fetchImpl: jsonFetch({ choices: [{ message: { role: "assistant", content: "blocked" }, finish_reason: "content_filter" }] }),
    });
    expect(filtered.finish_kind).toBe("refusal");

    const validButCut = await chatCompletion({
      settings: settings("openai"), messages, schema,
      fetchImpl: jsonFetch({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "length" }] }),
    });
    expect(validButCut.finish_kind).toBe("truncated");
    expect(validButCut.json).toEqual({ ok: true });

    for (const content of ['{"ok":', "garbage"]) {
      await expectCode(chatCompletion({
        settings: settings("openai"), messages, schema,
        fetchImpl: jsonFetch({ choices: [{ message: { content }, finish_reason: "length" }] }),
      }), "AI_TRUNCATED");
    }
  });

  it("classifies Anthropic refusal and max_tokens", async () => {
    const refusal = await chatCompletion({
      settings: settings("anthropic"), messages, schema,
      fetchImpl: jsonFetch({ content: [{ type: "text", text: "Не могу помочь." }], stop_reason: "refusal" }),
    });
    expect(refusal).toMatchObject({ finish_kind: "refusal", json: null, refusal: "Не могу помочь." });

    const emptyRefusal = await chatCompletion({
      settings: settings("anthropic"), messages,
      fetchImpl: jsonFetch({ content: [], stop_reason: "refusal" }),
    });
    expect(emptyRefusal).toMatchObject({ finish_kind: "refusal", refusal: null, content: "" });

    await expectCode(chatCompletion({
      settings: settings("anthropic"), messages, schema,
      fetchImpl: jsonFetch({ content: [{ type: "text", text: '{"schema_version":' }], stop_reason: "max_tokens" }),
    }), "AI_TRUNCATED");

    const tool = await chatCompletion({
      settings: settings("anthropic"), messages, schema,
      fetchImpl: jsonFetch({ content: [{ type: "tool_use", input: { ok: true } }], stop_reason: "max_tokens" }),
    });
    expect(tool).toMatchObject({ finish_kind: "truncated", json: { ok: true } });
  });

  it("does not treat an unknown reason as success", async () => {
    const result = await chatCompletion({
      settings: settings("openai"), messages,
      fetchImpl: jsonFetch({ choices: [{ message: { content: "text" }, finish_reason: "mystery" }] }),
    });
    expect(result.finish_kind).toBe("other");
  });
});
