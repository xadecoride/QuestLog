import { describe, expect, it, vi } from "vitest";
import { DomainError } from "../domain/errors";
import { errorMessage } from "../ui-errors";
import { defaultAiSettings, type AiSettings } from "./settings";
import { testAiConnection } from "./connection";
import { chatCompletion } from "./adapter";
import { aiConnectivityAdvice, aiConnectivityHints, isLoopbackHost } from "./ollama";
import type { FetchLike } from "./transport";

const OLLAMA = "http://127.0.0.1:11434";
const PAGE_HTTP = { protocol: "http:", origin: "http://127.0.0.1:4179" };

function ollamaSettings(patch: Partial<AiSettings> = {}): AiSettings {
  const base = defaultAiSettings("ollama");
  return {
    ...base,
    consent_version: 1,
    consented_provider: "ollama",
    consented_base_url: base.base_url,
    consented_at: "2026-11-29T10:00:00.000Z",
    ...patch,
  };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, but the call resolved`);
}

describe("aiConnectivityAdvice", () => {
  it("explains CORS for loopback Ollama reached from another port", () => {
    const advice = aiConnectivityAdvice({ provider: "ollama", base_url: OLLAMA }, PAGE_HTTP);
    expect(advice).not.toBeNull();
    expect(advice!.endpoint).toBe("http://127.0.0.1:11434/api/tags");
    expect(advice!.cross_origin).toBe(true);
    expect(advice!.issues).toEqual(["cors"]);
    expect(advice!.origin_env).toBe("OLLAMA_ORIGINS=http://127.0.0.1:4179");
  });

  it("flags mixed content and Private Network Access for an HTTPS page hitting HTTP loopback", () => {
    const advice = aiConnectivityAdvice(
      { provider: "ollama", base_url: OLLAMA },
      { protocol: "https:", origin: "https://questlog.example.com" },
    );
    expect(advice!.issues).toEqual(["mixed_content", "private_network", "cors"]);
    const hints = aiConnectivityHints(advice!);
    expect(hints.join(" ")).toContain("mixed content");
    expect(hints.join(" ")).toContain("Private Network Access");
    expect(hints.join(" ")).toContain("OLLAMA_ORIGINS=https://questlog.example.com");
  });

  it("accepts a same-origin HTTPS reverse proxy without warnings", () => {
    const advice = aiConnectivityAdvice(
      { provider: "ollama", base_url: "https://ollama.example.com" },
      { protocol: "https:", origin: "https://ollama.example.com" },
    );
    expect(advice!.issues).toEqual([]);
    expect(advice!.cross_origin).toBe(false);
    expect(advice!.endpoint).toBe("https://ollama.example.com/api/tags");
    expect(aiConnectivityHints(advice!)).toEqual([]);
  });

  it("flags a /v1 base URL because the native API lives at the root", () => {
    const advice = aiConnectivityAdvice(
      { provider: "ollama", base_url: `${OLLAMA}/v1` },
      { protocol: "http:", origin: OLLAMA },
    );
    expect(advice!.endpoint).toBe("http://127.0.0.1:11434/v1/api/tags");
    expect(advice!.issues).toEqual(["wrong_base_url"]);
    expect(aiConnectivityHints(advice!)[0]).toContain("без /v1");
  });

  it("returns no advice for cloud providers or an unparseable base URL", () => {
    expect(aiConnectivityAdvice({ provider: "openai", base_url: "https://api.openai.com/v1" }, PAGE_HTTP)).toBeNull();
    expect(aiConnectivityAdvice({ provider: "ollama", base_url: "not a url" }, PAGE_HTTP)).toBeNull();
  });

  it("recognizes loopback hosts only", () => {
    expect(["localhost", "127.0.0.1", "[::1]", "LOCALHOST"].every(isLoopbackHost)).toBe(true);
    expect(isLoopbackHost("192.168.1.10")).toBe(false);
  });
});

describe("Ollama network failures", () => {
  const failing = vi.fn<FetchLike>(async () => { throw new TypeError("Failed to fetch"); });

  it("maps a network-level failure to AI_OLLAMA_UNREACHABLE and mentions the checks", async () => {
    await expectCode(testAiConnection({ settings: defaultAiSettings("ollama"), fetchImpl: failing }), "AI_OLLAMA_UNREACHABLE");
    const message = errorMessage(new DomainError("AI_OLLAMA_UNREACHABLE"));
    expect(message).toContain("Ollama не ответил");
    expect(message).toContain("OLLAMA_ORIGINS");
    expect(message).toContain("mixed content");
  });

  it("keeps AI_NETWORK_ERROR for cloud providers", async () => {
    const settings = { ...defaultAiSettings("openai"), api_key: "sk-openai-secret" };
    await expectCode(testAiConnection({ settings, fetchImpl: failing }), "AI_NETWORK_ERROR");
  });

  it("fails the Ollama chat transport with the same code and no key or task text leak", async () => {
    const settings = ollamaSettings({ api_key: "sk-ollama-secret" });
    const failure = chatCompletion({
      settings,
      messages: [{ role: "user", content: "секретная задача" }],
      fetchImpl: failing,
    });
    await expectCode(failure, "AI_OLLAMA_UNREACHABLE");
    const message = errorMessage(new DomainError("AI_OLLAMA_UNREACHABLE"));
    expect(message).not.toContain("sk-ollama-secret");
    expect(message).not.toContain("секретная задача");
  });

  it("still reports AI_TIMEOUT for an unresponsive Ollama", async () => {
    const hanging = vi.fn<FetchLike>((_input, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    await expectCode(testAiConnection({ settings: defaultAiSettings("ollama"), fetchImpl: hanging, timeoutMs: 5 }), "AI_TIMEOUT");
  });

  it("keeps AI_CANCELLED for a pre-aborted caller", async () => {
    const controller = new AbortController();
    controller.abort();
    await expectCode(testAiConnection({ settings: defaultAiSettings("ollama"), fetchImpl: failing, signal: controller.signal }), "AI_CANCELLED");
  });
});
