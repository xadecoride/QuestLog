import { beforeEach, describe, expect, it } from "vitest";
import {
  AI_SETTINGS_DB_NAME, AiSettingsDatabase, aiBaseUrlSchema, aiSettingsSchema, clearAiKey, defaultAiSettings,
  draftOf, normalizeBaseUrl, providerDefaults, readAiSettings, saveAiSettings,
} from "./settings";

function reset() {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(AI_SETTINGS_DB_NAME);
    request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); request.onblocked = () => resolve();
  });
}

beforeEach(reset);

describe("AI settings contracts", () => {
  it("accepts only HTTPS or loopback HTTP base URLs without credentials/query/fragment", () => {
    for (const value of ["https://api.openai.com/v1", "http://localhost:11434", "http://127.0.0.1:8080/v1", "http://[::1]:11434", "https://example.com"]) {
      expect(aiBaseUrlSchema.safeParse(value).success).toBe(true);
    }
    for (const value of ["http://example.com/v1", "ftp://example.com", "javascript:alert(1)", "data:text/plain,x", "https://user:pass@example.com", "https://example.com?token=1", "https://example.com#x", "", "   "]) {
      expect(aiBaseUrlSchema.safeParse(value).success).toBe(false);
    }
  });

  it("normalizes trailing slashes without losing a path", () => {
    expect(normalizeBaseUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(normalizeBaseUrl("https://example.com/")).toBe("https://example.com");
    expect(normalizeBaseUrl(" http://127.0.0.1:11434 ")).toBe("http://127.0.0.1:11434");
  });

  it("strips an endpoint path the transport appends itself", () => {
    // Users often paste the complete endpoint instead of its base URL. Keeping
    // the suffix would duplicate it into `…/chat/completions/chat/completions`.
    expect(normalizeBaseUrl("https://api.inceptionlabs.ai/v1/chat/completions")).toBe("https://api.inceptionlabs.ai/v1");
    expect(normalizeBaseUrl("https://api.inceptionlabs.ai/v1/chat/completions/")).toBe("https://api.inceptionlabs.ai/v1");
    expect(normalizeBaseUrl("https://api.anthropic.com/v1/messages")).toBe("https://api.anthropic.com/v1");
    expect(normalizeBaseUrl("https://api.openai.com/v1/models")).toBe("https://api.openai.com/v1");
    expect(normalizeBaseUrl("http://127.0.0.1:11434/api/tags")).toBe("http://127.0.0.1:11434");
    // Without a path prefix only the exact endpoint is removed.
    expect(normalizeBaseUrl("https://example.com/chat/completions")).toBe("https://example.com");
    // A plain base URL and a path that merely resembles the suffix stay intact.
    expect(normalizeBaseUrl("https://llm.example.com/v1")).toBe("https://llm.example.com/v1");
    expect(normalizeBaseUrl("https://llm.example.com/v1/model-store")).toBe("https://llm.example.com/v1/model-store");
  });

  it("keeps provider presets separate and defaults unconsented", () => {
    const openai = defaultAiSettings("openai"), ollama = defaultAiSettings("ollama");
    expect(openai.base_url).toBe(providerDefaults("openai").base_url);
    expect(ollama.base_url).toBe("http://127.0.0.1:11434");
    expect(openai.api_key).toBeNull(); expect(openai.consent_version).toBe(0);
    expect(aiSettingsSchema.safeParse({ ...openai, extra: true }).success).toBe(false);
  });

  it("accepts the custom provider only with user-supplied URL and model", () => {
    const custom = defaultAiSettings("custom");
    expect(custom.provider).toBe("custom");
    expect(custom.base_url).toBe("");
    expect(custom.model).toBe("");
    // An empty custom preset is not storable: the user must fill both fields.
    expect(aiSettingsSchema.safeParse(custom).success).toBe(false);
    const filled = { ...custom, base_url: "https://llm.example.com/v1", model: "my-model" };
    expect(aiSettingsSchema.safeParse(filled).success).toBe(true);
  });

  it("rejects inconsistent consent metadata", () => {
    const base = defaultAiSettings();
    expect(aiSettingsSchema.safeParse({ ...base, consent_version: 1 }).success).toBe(false);
    expect(aiSettingsSchema.safeParse({ ...base, consented_provider: "openai", consented_at: new Date().toISOString() }).success).toBe(false);
    expect(aiSettingsSchema.safeParse({ ...base, consent_version: 1, consented_provider: "openai", consented_base_url: base.base_url, consented_at: new Date().toISOString() }).success).toBe(true);
  });
});

describe("AI settings storage", () => {
  it("returns null before the first explicit save", async () => {
    expect(await readAiSettings()).toBeNull();
  });

  it("saves, trims the key and round-trips strict fields", async () => {
    const saved = await saveAiSettings({
      ...draftOf(defaultAiSettings()), model: "  gpt-test  ", api_key: "  sk-test-123  ", custom_instructions: "Коротко", temperature: 0.4, max_output_tokens: 512,
    });
    expect(saved.api_key).toBe("sk-test-123"); expect(saved.model).toBe("gpt-test"); expect(saved.consent_version).toBe(0);
    const read = await readAiSettings();
    expect(read).toEqual(saved);
  });

  it("stores an empty key as null and clears an existing key without touching consent", async () => {
    const saved = await saveAiSettings({ ...draftOf(defaultAiSettings()), api_key: "sk-1", consent: true });
    expect(saved.consent_version).toBe(1);
    const empty = await saveAiSettings({ ...draftOf(saved), api_key: "   " });
    expect(empty.api_key).toBeNull(); expect(empty.consent_version).toBe(1);
    await saveAiSettings({ ...draftOf(empty), api_key: "sk-2" });
    const cleared = await clearAiKey();
    expect(cleared?.api_key).toBeNull(); expect(cleared?.consent_version).toBe(1);
    expect(await clearAiKey()).not.toBeNull();
  });

  it("invalidates consent when the provider or base URL changes, requiring confirmation", async () => {
    const first = await saveAiSettings({ ...draftOf(defaultAiSettings()), consent: true });
    expect(first.consent_version).toBe(1);
    const moved = await saveAiSettings({ ...draftOf(first), provider: "deepseek", base_url: providerDefaults("deepseek").base_url, model: "deepseek-chat", consent: true });
    expect(moved.consent_version).toBe(0); expect(moved.consented_provider).toBeNull();
    const confirmed = await saveAiSettings({ ...draftOf(moved), consent: true });
    expect(confirmed.consent_version).toBe(1); expect(confirmed.consented_provider).toBe("deepseek");
    const sameDestination = await saveAiSettings({ ...draftOf(confirmed), model: "other", consent: true });
    expect(sameDestination.consent_version).toBe(1);
  });

  it("rejects invalid temperature, token limits and unknown fields", async () => {
    const draft = draftOf(defaultAiSettings());
    await expect(saveAiSettings({ ...draft, temperature: 3 })).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
    await expect(saveAiSettings({ ...draft, temperature: Number.NaN })).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
    await expect(saveAiSettings({ ...draft, max_output_tokens: 0 })).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
    await expect(saveAiSettings({ ...draft, api_key: "bad key" })).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
    await expect(saveAiSettings({ ...draft, base_url: "http://example.com" })).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
    await expect(saveAiSettings({ ...draft, extra: true } as never)).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
    await expect(saveAiSettings({ ...draft, provider: "unknown" } as never)).rejects.toMatchObject({ code: "AI_INVALID_SETTINGS" });
  });

  it("does not silently reset corrupted storage", async () => {
    const db = new AiSettingsDatabase();
    await db.settings.put({ slot: "default", provider: "openai" } as never);
    db.close();
    await expect(readAiSettings()).rejects.toMatchObject({ code: "AI_STORAGE_ERROR" });
    const check = new AiSettingsDatabase();
    expect(await check.settings.get("default")).toEqual({ slot: "default", provider: "openai" });
    check.close();
  });

  it("keeps the last complete record when saves race", async () => {
    const draft = draftOf(defaultAiSettings());
    const results = await Promise.all([
      saveAiSettings({ ...draft, model: "first" }),
      saveAiSettings({ ...draft, model: "second" }),
    ]);
    const read = await readAiSettings();
    expect(["first", "second"]).toContain(read?.model);
    expect(read).toEqual(results.find((item) => item.model === read?.model));
  });
});
