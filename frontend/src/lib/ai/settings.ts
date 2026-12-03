import Dexie, { type Table } from "dexie";
import { z } from "../schema";
import { timestampSchema } from "../domain/contracts";
import { DomainError } from "../domain/errors";

export const AI_SETTINGS_DB_NAME = "questlog::ai-settings";

export const aiProviderSchema = z.enum(["openai", "anthropic", "openrouter", "deepseek", "moonshot", "ollama", "custom"]);
export type AiProvider = z.infer<typeof aiProviderSchema>;

export const AI_PROVIDERS: Array<{ value: AiProvider; label: string }> = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "deepseek", label: "DeepSeek" },
  { value: "moonshot", label: "Moonshot" },
  { value: "ollama", label: "Ollama (локальный)" },
  { value: "custom", label: "Custom (OpenAI-совместимый)" },
];

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function providerDefaults(provider: AiProvider): { base_url: string; model: string } {
  switch (provider) {
    case "openai": return { base_url: "https://api.openai.com/v1", model: "gpt-4.1-mini" };
    case "anthropic": return { base_url: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5" };
    case "openrouter": return { base_url: "https://openrouter.ai/api/v1", model: "openai/gpt-4.1-mini" };
    case "deepseek": return { base_url: "https://api.deepseek.com/v1", model: "deepseek-chat" };
    case "moonshot": return { base_url: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" };
    case "ollama": return { base_url: "http://127.0.0.1:11434", model: "llama3.2" };
    // Custom endpoint: no preset — the user must supply both values.
    case "custom": return { base_url: "", model: "" };
  }
}

export const aiBaseUrlSchema = z.string().trim().min(1).max(2048).superRefine((value, ctx) => {
  let url: URL;
  try { url = new URL(value); } catch { ctx.addIssue({ code: "custom", message: "Invalid URL" }); return; }
  if (url.protocol !== "https:" && url.protocol !== "http:") ctx.addIssue({ code: "custom", message: "Only HTTPS is allowed" });
  if (url.protocol === "http:" && !loopbackHosts.has(url.hostname)) ctx.addIssue({ code: "custom", message: "HTTP is allowed only for loopback" });
  if (!url.hostname) ctx.addIssue({ code: "custom", message: "Missing host" });
  if (url.username || url.password) ctx.addIssue({ code: "custom", message: "Credentials in URL are not allowed" });
  if (url.search || url.hash) ctx.addIssue({ code: "custom", message: "Query and fragment are not allowed" });
});

/**
 * Paths QuestLog appends itself. Users often paste a complete endpoint such as
 * `https://host/v1/chat/completions`; without stripping it the transport would
 * request `…/v1/chat/completions/chat/completions` and fail. Only these exact
 * suffixes are removed — a plain `/v1` base stays untouched.
 */
const QUESTLOG_ENDPOINT_SUFFIXES = ["/chat/completions", "/api/tags", "/messages", "/models"] as const;

function stripEndpointSuffix(pathname: string): string {
  for (const suffix of QUESTLOG_ENDPOINT_SUFFIXES) {
    if (pathname === suffix) return "/";
    if (pathname.endsWith(suffix)) return pathname.slice(0, -suffix.length) || "/";
  }
  return pathname;
}

export function normalizeBaseUrl(value: string): string {
  const url = new URL(aiBaseUrlSchema.parse(value));
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  url.pathname = stripEndpointSuffix(pathname);
  const normalized = url.toString();
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

const apiKeySchema = z.string().max(4096).refine((value) => [...value].every((char) => {
  const code = char.codePointAt(0) ?? 0;
  return code > 32 && code !== 127;
}), "Invalid API key characters");

export const aiSettingsSchema = z.strictObject({
  slot: z.literal("default"),
  provider: aiProviderSchema,
  base_url: aiBaseUrlSchema,
  model: z.string().trim().min(1).max(200),
  api_key: apiKeySchema.nullable(),
  custom_instructions: z.string().max(20_000),
  temperature: z.number().min(0).max(2).refine(Number.isFinite, "Invalid temperature"),
  max_output_tokens: z.number().int().min(1).max(200_000),
  consent_version: z.union([z.literal(0), z.literal(1)]),
  consented_provider: aiProviderSchema.nullable(),
  consented_base_url: aiBaseUrlSchema.nullable(),
  consented_at: timestampSchema.nullable(),
  updated_at: timestampSchema,
}).superRefine((value, ctx) => {
  if (value.consent_version === 1) {
    if (value.consented_provider !== value.provider) ctx.addIssue({ code: "custom", message: "Consent provider mismatch" });
    if (value.consented_base_url !== value.base_url) ctx.addIssue({ code: "custom", message: "Consent URL mismatch" });
    if (!value.consented_at) ctx.addIssue({ code: "custom", message: "Consent timestamp is required" });
  } else if (value.consented_provider !== null || value.consented_base_url !== null || value.consented_at !== null) {
    ctx.addIssue({ code: "custom", message: "Consent fields must be empty" });
  }
});

export type AiSettings = z.infer<typeof aiSettingsSchema>;

export const aiSettingsDraftSchema = z.strictObject({
  provider: aiProviderSchema,
  base_url: aiBaseUrlSchema,
  model: z.string().trim().min(1).max(200),
  api_key: z.string().max(4096).nullable(),
  custom_instructions: z.string().max(20_000),
  temperature: z.number().refine(Number.isFinite, "Invalid temperature"),
  max_output_tokens: z.number().int(),
  consent: z.boolean(),
});
export type AiSettingsDraft = z.infer<typeof aiSettingsDraftSchema>;

export function defaultAiSettings(provider: AiProvider = "openai"): AiSettings {
  const preset = providerDefaults(provider);
  return {
    slot: "default", provider, base_url: preset.base_url, model: preset.model, api_key: null,
    custom_instructions: "", temperature: 0.2, max_output_tokens: 2048,
    consent_version: 0, consented_provider: null, consented_base_url: null, consented_at: null,
    updated_at: new Date().toISOString(),
  };
}

export function draftOf(settings: AiSettings): AiSettingsDraft {
  return {
    provider: settings.provider, base_url: settings.base_url, model: settings.model, api_key: settings.api_key,
    custom_instructions: settings.custom_instructions, temperature: settings.temperature,
    max_output_tokens: settings.max_output_tokens, consent: settings.consent_version === 1,
  };
}

export class AiSettingsDatabase extends Dexie {
  settings!: Table<AiSettings, string>;
  constructor() { super(AI_SETTINGS_DB_NAME); this.version(1).stores({ settings: "&slot" }); }
}

function storageError(error: unknown): DomainError {
  return error instanceof DomainError ? error : new DomainError("AI_STORAGE_ERROR");
}

export async function readAiSettings(): Promise<AiSettings | null> {
  const db = new AiSettingsDatabase();
  try {
    const value = await db.settings.get("default");
    return value ? aiSettingsSchema.parse(value) : null;
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

export async function saveAiSettings(input: AiSettingsDraft): Promise<AiSettings> {
  const draft = aiSettingsDraftSchema.safeParse(input);
  if (!draft.success) throw new DomainError("AI_INVALID_SETTINGS");
  const baseUrl = normalizeBaseUrl(draft.data.base_url);
  const apiKey = draft.data.api_key?.trim() || null;
  const now = new Date().toISOString();
  const db = new AiSettingsDatabase();
  try {
    return await db.transaction("rw", db.settings, async () => {
      const current = await db.settings.get("default");
      let consent = draft.data.consent;
      if (current) {
        const previous = aiSettingsSchema.safeParse(current);
        if (!previous.success) throw new DomainError("AI_STORAGE_ERROR");
        // Changing the destination invalidates consent until the user confirms
        // the new provider/URL in a separate explicit save. Both sides are
        // normalized so a legacy full-endpoint URL does not invalidate consent
        // once QuestLog recognizes the equivalent base path.
        let previousBase: string | null;
        try { previousBase = normalizeBaseUrl(previous.data.base_url); } catch { previousBase = null; }
        if (previous.data.provider !== draft.data.provider || previousBase !== baseUrl) consent = false;
      }
      const record = aiSettingsSchema.safeParse({
        slot: "default", provider: draft.data.provider, base_url: baseUrl, model: draft.data.model.trim(),
        api_key: apiKey, custom_instructions: draft.data.custom_instructions,
        temperature: draft.data.temperature, max_output_tokens: draft.data.max_output_tokens,
        consent_version: consent ? 1 : 0,
        consented_provider: consent ? draft.data.provider : null,
        consented_base_url: consent ? baseUrl : null,
        consented_at: consent ? now : null,
        updated_at: now,
      });
      if (!record.success) throw new DomainError("AI_INVALID_SETTINGS");
      await db.settings.put(record.data);
      return record.data;
    });
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

export async function clearAiKey(): Promise<AiSettings | null> {
  const db = new AiSettingsDatabase();
  try {
    return await db.transaction("rw", db.settings, async () => {
      const current = await db.settings.get("default");
      if (!current) return null;
      const parsed = aiSettingsSchema.safeParse(current);
      if (!parsed.success) throw new DomainError("AI_STORAGE_ERROR");
      const record = aiSettingsSchema.parse({ ...parsed.data, api_key: null, updated_at: new Date().toISOString() });
      await db.settings.put(record);
      return record;
    });
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}
