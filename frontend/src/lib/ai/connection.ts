import { DomainError } from "../domain/errors";
import { aiSettingsSchema, normalizeBaseUrl, type AiProvider, type AiSettings } from "./settings";
import { declaredCapabilities, type AiCapabilities } from "./providers";
import { providerFetch, probeCorsReachability, probeOrigin, readBoundedText, watchCspViolations, type FetchLike } from "./transport";

export const AI_CONNECTION_TIMEOUT_MS = 10_000;
/** How many model ids the UI is offered; real catalogs can be much larger. */
export const AI_MODELS_LIMIT = 200;
export const AI_MODEL_ID_LIMIT = 200;
/**
 * Model catalogs are metadata, not user text. OpenRouter currently returns
 * ~900 KiB (468 models), so the old 256 KiB bound rejected a valid response
 * with AI_INVALID_RESPONSE. The catalog is still hard-bounded, and the chat
 * response keeps its own 1 MiB cap.
 */
export const AI_MODELS_RESPONSE_LIMIT_BYTES = 4_194_304;
/** Defensive bound for pathological catalogs; the byte cap is the real limit. */
export const AI_MODELS_CATALOG_LIMIT = 5_000;

export type AiConnectionResult = {
  provider: AiProvider;
  base_url: string;
  model: string;
  /** Visible selector entries: the saved model first, then the catalog order. */
  models: string[];
  /** Total unique ids found in the provider catalog, not just the visible ones. */
  catalog_size: number;
  model_available: boolean;
  capabilities: AiCapabilities;
  latency_ms: number;
  checked_at: string;
};

export function aiModelsEndpoint(baseUrl: string, provider: AiProvider): string {
  return `${normalizeBaseUrl(baseUrl)}${provider === "ollama" ? "/api/tags" : "/models"}`;
}

function requestHeaders(provider: AiProvider, apiKey: string | null): Record<string, string> {
  if (provider === "anthropic") {
    return {
      accept: "application/json",
      "x-api-key": apiKey ?? "",
      "anthropic-version": "2023-06-01",
      // Anthropic blocks cross-origin browser calls without this explicit opt-in.
      "anthropic-dangerous-direct-browser-access": "true",
    };
  }
  if (provider === "ollama") {
    return apiKey ? { accept: "application/json", authorization: `Bearer ${apiKey}` } : { accept: "application/json" };
  }
  return { accept: "application/json", authorization: `Bearer ${apiKey ?? ""}` };
}

/**
 * Reads the provider catalog. The full catalog is preserved: truncating to the
 * selector size used to report a saved model as absent when it sat past the
 * first 200 entries (OpenRouter returns 468).
 */
function parseModelCatalog(payload: unknown, provider: AiProvider): string[] {
  if (!payload || typeof payload !== "object") throw new DomainError("AI_INVALID_RESPONSE");
  const record = payload as Record<string, unknown>;
  const entries = provider === "ollama" ? record.models : record.data;
  if (!Array.isArray(entries)) throw new DomainError("AI_INVALID_RESPONSE");
  const seen = new Set<string>();
  const models: string[] = [];
  for (const entry of entries.slice(0, AI_MODELS_CATALOG_LIMIT)) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    const raw = typeof candidate.id === "string" ? candidate.id
      : typeof candidate.name === "string" ? candidate.name
        : typeof candidate.model === "string" ? candidate.model : null;
    if (!raw) continue;
    const id = raw.trim();
    if (!id || id.length > AI_MODEL_ID_LIMIT || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models;
}

/**
 * The selector stays bounded. The saved model is pinned first so a large
 * catalog can never hide the model the user actually configured.
 */
function visibleModels(catalog: string[], selected: string): string[] {
  const wanted = selected.trim().toLowerCase();
  const match = catalog.find((id) => id.toLowerCase() === wanted) ?? null;
  const visible: string[] = match ? [match] : [];
  for (const id of catalog) {
    if (visible.length >= AI_MODELS_LIMIT) break;
    if (id === match) continue;
    visible.push(id);
  }
  return visible;
}

function modelAvailable(model: string, catalog: string[]): boolean {
  const wanted = model.trim().toLowerCase();
  return catalog.some((id) => id.toLowerCase() === wanted);
}

export async function testAiConnection(input: {
  settings: AiSettings;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): Promise<AiConnectionResult> {
  const parsed = aiSettingsSchema.safeParse(input.settings);
  if (!parsed.success) throw new DomainError("AI_INVALID_SETTINGS");
  const settings = parsed.data;
  if (settings.provider !== "ollama" && !settings.api_key) throw new DomainError("AI_NOT_CONFIGURED");
  if (input.signal?.aborted) throw new DomainError("AI_CANCELLED");

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, input.timeoutMs ?? AI_CONNECTION_TIMEOUT_MS);
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  const startedAt = Date.now();
  const cspWatch = watchCspViolations();
  try {
    const response = await providerFetch(settings.provider, input.fetchImpl)(aiModelsEndpoint(settings.base_url, settings.provider), {
      method: "GET",
      headers: requestHeaders(settings.provider, settings.api_key),
      signal: controller.signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new DomainError("AI_UNAUTHORIZED");
      if (response.status === 429) throw new DomainError("AI_RATE_LIMITED");
      throw new DomainError("AI_PROVIDER_ERROR");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await readBoundedText(response, AI_MODELS_RESPONSE_LIMIT_BYTES));
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("AI_INVALID_RESPONSE");
    }
    const catalog = parseModelCatalog(payload, settings.provider);
    return {
      provider: settings.provider,
      base_url: normalizeBaseUrl(settings.base_url),
      model: settings.model,
      models: visibleModels(catalog, settings.model),
      catalog_size: catalog.length,
      model_available: modelAvailable(settings.model, catalog),
      capabilities: declaredCapabilities(settings.provider),
      latency_ms: Math.max(0, Date.now() - startedAt),
      checked_at: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (controller.signal.aborted) throw new DomainError(timedOut ? "AI_TIMEOUT" : "AI_CANCELLED");
    if (cspWatch.stop()) throw new DomainError("AI_CSP_BLOCKED");
    if (settings.provider === "ollama") throw new DomainError("AI_OLLAMA_UNREACHABLE");
    // Separate "host unreachable" from "host answered without CORS headers".
    const origin = probeOrigin(aiModelsEndpoint(settings.base_url, settings.provider));
    if (origin && await probeCorsReachability(origin, { fetchImpl: input.fetchImpl, signal: input.signal })) {
      throw new DomainError("AI_CORS_BLOCKED");
    }
    if (controller.signal.aborted) throw new DomainError(timedOut ? "AI_TIMEOUT" : "AI_CANCELLED");
    throw new DomainError("AI_NETWORK_ERROR");
  } finally {
    cspWatch.stop();
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", forwardAbort);
  }
}
