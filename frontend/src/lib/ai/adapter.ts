import { DomainError } from "../domain/errors";
import { aiSettingsSchema, normalizeBaseUrl, type AiProvider, type AiSettings } from "./settings";
import { declaredCapabilities } from "./providers";
import { providerFetch, probeCorsReachability, probeOrigin, readBoundedText, watchCspViolations, type FetchLike } from "./transport";

export const AI_CHAT_TIMEOUT_MS = 60_000;
export const AI_CHAT_RESPONSE_LIMIT_BYTES = 1_048_576;
export const AI_MESSAGE_TEXT_LIMIT = 200_000;
export const AI_CHAT_TOKENS_LIMIT = 200_000;
export const AI_PROBE_MAX_TOKENS = 128;

const openAiCompatibleProviders = ["openai", "openrouter", "deepseek", "moonshot", "ollama", "custom"] as const;
const messageRoles = new Set(["system", "user", "assistant"]);

export type AiChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type AiStructuredMode = "native_json_schema" | "json_mode" | "tool_use" | "prompt_json" | "plain";

export const AI_ERROR_BODY_LIMIT_BYTES = 8_192;
/** Appended only for the local `prompt_json` fallback; providers ignore it otherwise. */
export const AI_PROMPT_JSON_NUDGE = "Return only one JSON object. Do not use Markdown fences, reasoning or commentary.";

/**
 * Some models advertise JSON support in their description but reject the
 * `response_format`/`tools` parameter (e.g. OpenRouter `:free` variants). A
 * bounded provider error is the only reliable signal, so one retry without
 * provider-side enforcement is allowed.
 */
const STRUCTURED_ENFORCEMENT_ERROR = /response_format|json_schema|json_object|structured[\s_-]?output|tool_choice|\btools\b|unsupported (parameter|field)|unknown (parameter|field)|unrecognized|not supported/i;
/**
 * OpenRouter answers 404 (not 400) when no routed endpoint can honour the
 * requested parameters: "No endpoints found that can handle the requested
 * parameters", with `failed_routing_step: Filter by Parameters`. A plain
 * "model not found" 404 does not match and keeps the normal error path.
 */
const PARAMETER_ROUTING_ERROR = /no endpoints found[^"]*parameters|filter by parameters|failed_routing_step/i;
const PARAMETER_REJECTION_STATUSES = new Set([400, 404, 422]);

/** Provider-specific finish reasons collapse into these four transport outcomes. */
export type AiFinishKind = "stop" | "truncated" | "refusal" | "other";

export type AiChatUsage = {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
};

export type AiChatResult = {
  provider: AiProvider;
  model: string;
  mode: AiStructuredMode;
  content: string;
  json: unknown | null;
  finish_reason: string | null;
  finish_kind: AiFinishKind;
  /** Provider-reported refusal text, bounded; never the raw response body. */
  refusal: string | null;
  usage: AiChatUsage | null;
  latency_ms: number;
  completed_at: string;
};

const AI_REFUSAL_TEXT_LIMIT = 500;

const successFinishReasons = new Set(["stop", "end_turn", "stop_sequence", "tool_use", "tool_calls", "function_call"]);
const truncatedFinishReasons: Record<"openai" | "anthropic", ReadonlySet<string>> = {
  openai: new Set(["length"]),
  anthropic: new Set(["max_tokens"]),
};
const refusalFinishReasons: Record<"openai" | "anthropic", ReadonlySet<string>> = {
  openai: new Set(["content_filter"]),
  anthropic: new Set(["refusal"]),
};

/**
 * Normalizes a raw `finish_reason`/`stop_reason` into a transport outcome. Only
 * the adapter knows provider-specific vocabulary, so truncation and refusal are
 * classified here instead of leaking provider strings to the caller.
 */
export function aiFinishKind(family: "openai" | "anthropic", reason: string | null): AiFinishKind {
  if (reason === null) return "other";
  if (successFinishReasons.has(reason)) return "stop";
  if (truncatedFinishReasons[family].has(reason)) return "truncated";
  if (refusalFinishReasons[family].has(reason)) return "refusal";
  return "other";
}

export type AiChatRequest = {
  messages: AiChatMessage[];
  schema?: object;
  schema_name?: string;
  model?: string;
  temperature?: number;
  max_tokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  /**
   * Internal override for one locally parsed retry. The inbox repair uses
   * `prompt_json` when provider-side structured output proved unreliable.
   */
  structuredMode?: AiStructuredMode;
};

/**
 * Anthropic Messages API is not OpenAI-compatible and has its own branch in
 * the same transport. Every other known provider uses Chat Completions.
 */
export function isOpenAiCompatible(provider: AiProvider): boolean {
  return (openAiCompatibleProviders as readonly string[]).includes(provider);
}

export function isAnthropic(provider: AiProvider): boolean {
  return provider === "anthropic";
}

export function aiChatEndpoint(baseUrl: string, provider: AiProvider): string {
  const base = normalizeBaseUrl(baseUrl);
  if (provider === "ollama") return `${base}/v1/chat/completions`;
  if (provider === "anthropic") return `${base}/messages`;
  return `${base}/chat/completions`;
}

/** Consent is bound to the exact saved provider and normalized base URL. */
export function aiConsentGranted(settings: AiSettings): boolean {
  if (settings.consent_version !== 1) return false;
  if (settings.consented_provider !== settings.provider) return false;
  if (!settings.consented_base_url) return false;
  try {
    // Normalize both sides: records saved before full-endpoint stripping may
    // still store `…/v1/chat/completions`, which is the same destination as `…/v1`.
    return normalizeBaseUrl(settings.consented_base_url) === normalizeBaseUrl(settings.base_url);
  } catch {
    return false;
  }
}

export function aiStructuredMode(provider: AiProvider, hasSchema: boolean): AiStructuredMode {
  if (!hasSchema) return "plain";
  const capabilities = declaredCapabilities(provider);
  if (capabilities.native_json_schema) return "native_json_schema";
  if (capabilities.json_mode) return "json_mode";
  if (capabilities.tool_use) return "tool_use";
  // No declared capability still allows a local strict parse: the schema is
  // added to the prompt instead of being enforced by the provider.
  return "prompt_json";
}

function validateMessages(messages: AiChatMessage[]): void {
  if (!Array.isArray(messages) || messages.length === 0) throw new DomainError("AI_INVALID_REQUEST");
  for (const message of messages) {
    if (!message || !messageRoles.has(message.role) || typeof message.content !== "string") {
      throw new DomainError("AI_INVALID_REQUEST");
    }
    if (message.content.length > AI_MESSAGE_TEXT_LIMIT) throw new DomainError("AI_INVALID_REQUEST");
  }
}

function chatLimits(settings: AiSettings, request: AiChatRequest) {
  const maxTokens = request.max_tokens ?? settings.max_output_tokens;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > AI_CHAT_TOKENS_LIMIT) {
    throw new DomainError("AI_INVALID_REQUEST");
  }
  const temperature = request.temperature ?? settings.temperature;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new DomainError("AI_INVALID_REQUEST");
  }
  const model = (request.model ?? settings.model).trim();
  if (!model || model.length > 200) throw new DomainError("AI_INVALID_REQUEST");
  return { maxTokens, temperature, model };
}

function schemaToolName(request: AiChatRequest): string {
  const name = request.schema_name ?? "questlog_response";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new DomainError("AI_INVALID_REQUEST");
  return name;
}

function buildAnthropicBody(
  request: AiChatRequest,
  mode: AiStructuredMode,
  model: string,
  maxTokens: number,
  temperature: number,
): Record<string, unknown> {
  const system: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      system.push(message.content);
      continue;
    }
    messages.push({ role: message.role, content: message.content });
  }
  // Anthropic rejects an empty list and a conversation that starts with assistant.
  if (messages.length === 0 || messages[0]!.role !== "user") throw new DomainError("AI_INVALID_REQUEST");
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    temperature: Math.min(1, temperature),
    messages,
    stream: false,
  };
  if (system.length > 0) body.system = system.join("\n\n");
  if (request.schema && mode === "tool_use") {
    const name = schemaToolName(request);
    body.tools = [{
      name,
      description: "Return the answer as structured data matching the provided input schema.",
      input_schema: request.schema,
    }];
    body.tool_choice = { type: "tool", name };
  }
  return body;
}

function promptJsonMessages(messages: AiChatMessage[], schema: object): AiChatMessage[] {
  return [{ role: "system", content: `${AI_PROMPT_JSON_NUDGE}\n\n${schemaInstruction(schema)}` }, ...messages];
}

/**
 * `json_mode` only guarantees syntactically valid JSON, while `prompt_json`
 * has no provider-side enforcement at all. In both cases the model has to be
 * told the actual schema, otherwise it can only guess field names and required
 * properties. Native schema/tool modes already send it and stay untouched.
 */
function schemaInstruction(schema: object): string {
  return `The JSON object must validate against this JSON Schema:\n${JSON.stringify(schema)}`;
}

function withSchemaInstruction(messages: AiChatMessage[], schema: object): AiChatMessage[] {
  const instruction = schemaInstruction(schema);
  const index = messages.findIndex((message) => message.role === "system");
  if (index < 0) return [{ role: "system", content: instruction }, ...messages];
  return messages.map((message, position) => position === index
    ? { ...message, content: `${message.content}\n\n${instruction}` }
    : message);
}

function buildRequestBody(
  settings: AiSettings,
  request: AiChatRequest,
  modeOverride?: AiStructuredMode,
): { body: Record<string, unknown>; mode: AiStructuredMode } {
  const mode = modeOverride ?? aiStructuredMode(settings.provider, Boolean(request.schema));
  const { maxTokens, temperature, model } = chatLimits(settings, request);
  const schema = request.schema;
  const messages = !schema
    ? request.messages
    : mode === "prompt_json"
      ? promptJsonMessages(request.messages, schema)
      : mode === "json_mode"
        ? withSchemaInstruction(request.messages, schema)
        : request.messages;

  if (settings.provider === "anthropic") {
    return { body: buildAnthropicBody({ ...request, messages }, mode, model, maxTokens, temperature), mode };
  }

  const body: Record<string, unknown> = {
    model,
    messages: messages.map(({ role, content }) => ({ role, content })),
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };

  if (schema && mode === "native_json_schema") {
    const name = schemaToolName(request);
    body.response_format = { type: "json_schema", json_schema: { name, strict: true, schema } };
  } else if (schema && mode === "json_mode") {
    body.response_format = { type: "json_object" };
  }
  return { body, mode };
}

function chatHeaders(settings: AiSettings): Record<string, string> {
  if (settings.provider === "anthropic") {
    return {
      accept: "application/json",
      "content-type": "application/json",
      "x-api-key": settings.api_key ?? "",
      "anthropic-version": "2023-06-01",
      // Anthropic blocks cross-origin browser calls without this explicit opt-in.
      "anthropic-dangerous-direct-browser-access": "true",
    };
  }
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
  // A key is optional for local Ollama and mandatory for cloud providers (checked earlier).
  if (settings.api_key) headers.authorization = `Bearer ${settings.api_key}`;
  return headers;
}

type ParsedChat = {
  content: string;
  json: unknown | null;
  finish_reason: string | null;
  finish_kind: AiFinishKind;
  refusal: string | null;
  usage: AiChatUsage | null;
};

const countTokens = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * Local JSON extraction may receive a single Markdown code fence even when the
 * prompt forbids it. Only the `prompt_json` mode tolerates that: the JSON
 * itself is still parsed strictly and validated by the caller.
 */
function unfence(text: string): string {
  const trimmed = text.trim();
  const match = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Parses strict JSON object content. A response cut off by the output limit is
 * reported as `AI_TRUNCATED` so the caller can distinguish it from garbage.
 */
function parseJsonObject(text: string, kind: AiFinishKind = "other", tolerateFence = false): Record<string, unknown> {
  const unusable = kind === "truncated" ? "AI_TRUNCATED" : "AI_INVALID_RESPONSE";
  let json: unknown;
  try {
    json = JSON.parse(tolerateFence ? unfence(text) : text);
  } catch {
    throw new DomainError(unusable);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new DomainError(unusable);
  return json as Record<string, unknown>;
}

function readUsage(payload: Record<string, unknown>): AiChatUsage | null {
  if (!payload.usage || typeof payload.usage !== "object") return null;
  const usage = payload.usage as Record<string, unknown>;
  return {
    prompt_tokens: countTokens(usage.prompt_tokens),
    completion_tokens: countTokens(usage.completion_tokens),
    total_tokens: countTokens(usage.total_tokens),
  };
}

function readAnthropicUsage(payload: Record<string, unknown>): AiChatUsage | null {
  if (!payload.usage || typeof payload.usage !== "object") return null;
  const usage = payload.usage as Record<string, unknown>;
  const prompt = countTokens(usage.input_tokens);
  const completion = countTokens(usage.output_tokens);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt !== null && completion !== null ? prompt + completion : null,
  };
}

function parseChatPayload(payload: unknown, mode: AiStructuredMode): ParsedChat {
  if (!payload || typeof payload !== "object") throw new DomainError("AI_INVALID_RESPONSE");
  const record = payload as Record<string, unknown>;
  const choices = record.choices;
  if (!Array.isArray(choices) || choices.length === 0) throw new DomainError("AI_INVALID_RESPONSE");
  const first = choices[0];
  if (!first || typeof first !== "object") throw new DomainError("AI_INVALID_RESPONSE");
  const choice = first as Record<string, unknown>;
  const message = choice.message;
  if (!message || typeof message !== "object") throw new DomainError("AI_INVALID_RESPONSE");
  const messageRecord = message as Record<string, unknown>;
  const content = messageRecord.content;
  const finish = typeof choice.finish_reason === "string" ? choice.finish_reason : null;
  let kind = aiFinishKind("openai", finish);
  // OpenAI reports an explicit refusal separately; `content` may be null then.
  const refusalText = typeof messageRecord.refusal === "string" && messageRecord.refusal.trim()
    ? messageRecord.refusal.trim().slice(0, AI_REFUSAL_TEXT_LIMIT)
    : null;
  if (refusalText !== null) kind = "refusal";
  if (kind === "refusal") {
    if (typeof content === "string" && content.length > AI_MESSAGE_TEXT_LIMIT) throw new DomainError("AI_INVALID_RESPONSE");
    return {
      content: typeof content === "string" ? content : "",
      json: null,
      finish_reason: finish,
      finish_kind: "refusal",
      refusal: refusalText,
      usage: readUsage(record),
    };
  }
  if (typeof content !== "string") throw new DomainError("AI_INVALID_RESPONSE");
  if (content.length > AI_MESSAGE_TEXT_LIMIT) throw new DomainError("AI_INVALID_RESPONSE");

  const json = mode === "plain" ? null : parseJsonObject(content, kind, mode === "prompt_json");
  return { content, json, finish_reason: finish, finish_kind: kind, refusal: null, usage: readUsage(record) };
}

function parseAnthropicPayload(payload: unknown, mode: AiStructuredMode): ParsedChat {
  if (!payload || typeof payload !== "object") throw new DomainError("AI_INVALID_RESPONSE");
  const record = payload as Record<string, unknown>;
  const blocks = record.content;
  if (!Array.isArray(blocks)) throw new DomainError("AI_INVALID_RESPONSE");

  let text = "";
  let toolInput: Record<string, unknown> | null = null;
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as Record<string, unknown>;
    if (candidate.type === "text" && typeof candidate.text === "string") text += candidate.text;
    if (candidate.type === "tool_use" && toolInput === null
      && candidate.input && typeof candidate.input === "object" && !Array.isArray(candidate.input)) {
      toolInput = candidate.input as Record<string, unknown>;
    }
  }
  if (text.length > AI_MESSAGE_TEXT_LIMIT) throw new DomainError("AI_INVALID_RESPONSE");

  const finish = typeof record.stop_reason === "string" ? record.stop_reason : null;
  const kind = aiFinishKind("anthropic", finish);
  const usage = readAnthropicUsage(record);
  if (kind === "refusal") {
    // Anthropic has no dedicated refusal field; a refusal block is empty or textual.
    return {
      content: text,
      json: null,
      finish_reason: finish,
      finish_kind: "refusal",
      refusal: text.trim() ? text.trim().slice(0, AI_REFUSAL_TEXT_LIMIT) : null,
      usage,
    };
  }
  if (mode === "tool_use") {
    if (toolInput) {
      return { content: JSON.stringify(toolInput), json: toolInput, finish_reason: finish, finish_kind: kind, refusal: null, usage };
    }
    // A compatible proxy may answer with plain JSON instead of a tool block.
    if (!text.trim()) throw new DomainError("AI_INVALID_RESPONSE");
    return { content: text, json: parseJsonObject(text, kind), finish_reason: finish, finish_kind: kind, refusal: null, usage };
  }
  if (mode !== "plain") {
    return { content: text, json: parseJsonObject(text, kind, mode === "prompt_json"), finish_reason: finish, finish_kind: kind, refusal: null, usage };
  }
  return { content: text, json: null, finish_reason: finish, finish_kind: kind, refusal: null, usage };
}

function rejectsStructuredEnforcement(response: Response, mode: AiStructuredMode): Promise<boolean> {
  if (mode === "plain" || mode === "prompt_json") return Promise.resolve(false);
  if (!PARAMETER_REJECTION_STATUSES.has(response.status)) return Promise.resolve(false);
  return readBoundedText(response, AI_ERROR_BODY_LIMIT_BYTES)
    .then((text) => STRUCTURED_ENFORCEMENT_ERROR.test(text) || PARAMETER_ROUTING_ERROR.test(text))
    // An unreadable/oversized error body is not proof that enforcement caused
    // the rejection, so the normal provider error path is kept.
    .catch(() => false);
}

/**
 * Sends one non-streaming Chat Completions request. Requires saved settings,
 * a saved key for cloud providers and the explicit text-sending consent. The
 * returned JSON is transport output only: no inbox schema or semantic checks.
 */
export async function chatCompletion(input: { settings: AiSettings } & AiChatRequest): Promise<AiChatResult> {
  const parsed = aiSettingsSchema.safeParse(input.settings);
  if (!parsed.success) throw new DomainError("AI_INVALID_SETTINGS");
  const settings = parsed.data;
  if (!isOpenAiCompatible(settings.provider) && !isAnthropic(settings.provider)) {
    throw new DomainError("AI_PROVIDER_UNSUPPORTED");
  }
  if (settings.provider !== "ollama" && !settings.api_key) throw new DomainError("AI_NOT_CONFIGURED");
  if (!aiConsentGranted(settings)) throw new DomainError("AI_CONSENT_REQUIRED");
  if (input.signal?.aborted) throw new DomainError("AI_CANCELLED");
  validateMessages(input.messages);
  const request = buildRequestBody(settings, input, input.structuredMode);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, input.timeoutMs ?? AI_CHAT_TIMEOUT_MS);
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  const startedAt = Date.now();
  const cspWatch = watchCspViolations();
  try {
    const response = await providerFetch(settings.provider, input.fetchImpl)(aiChatEndpoint(settings.base_url, settings.provider), {
      method: "POST",
      headers: chatHeaders(settings),
      body: JSON.stringify(request.body),
      signal: controller.signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) {
      if (controller.signal.aborted) throw new DomainError(timedOut ? "AI_TIMEOUT" : "AI_CANCELLED");
      // The transport never silently retries: the caller owns the retry budget,
      // so a rejected structured-output parameter is reported as its own code.
      if (await rejectsStructuredEnforcement(response, request.mode)) {
        if (controller.signal.aborted) throw new DomainError(timedOut ? "AI_TIMEOUT" : "AI_CANCELLED");
        throw new DomainError("AI_STRUCTURED_UNSUPPORTED");
      }
      if (response.status === 401 || response.status === 403) throw new DomainError("AI_UNAUTHORIZED");
      if (response.status === 429) throw new DomainError("AI_RATE_LIMITED");
      throw new DomainError("AI_PROVIDER_ERROR");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await readBoundedText(response, AI_CHAT_RESPONSE_LIMIT_BYTES));
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("AI_INVALID_RESPONSE");
    }
    const parsedPayload = isAnthropic(settings.provider)
      ? parseAnthropicPayload(payload, request.mode)
      : parseChatPayload(payload, request.mode);
    return {
      provider: settings.provider,
      model: request.body.model as string,
      mode: request.mode,
      content: parsedPayload.content,
      json: parsedPayload.json,
      finish_reason: parsedPayload.finish_reason,
      finish_kind: parsedPayload.finish_kind,
      refusal: parsedPayload.refusal,
      usage: parsedPayload.usage,
      latency_ms: Math.max(0, Date.now() - startedAt),
      completed_at: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (controller.signal.aborted) throw new DomainError(timedOut ? "AI_TIMEOUT" : "AI_CANCELLED");
    // A blocked fetch is reported by the browser as a generic TypeError; the
    // CSP event is the only reliable way to explain it to the user.
    if (cspWatch.stop()) throw new DomainError("AI_CSP_BLOCKED");
    if (settings.provider === "ollama") throw new DomainError("AI_OLLAMA_UNREACHABLE");
    // Same TypeError for "host unreachable" and "host answered without CORS".
    // A keyless no-cors probe separates them; it never sends user data.
    const origin = probeOrigin(aiChatEndpoint(settings.base_url, settings.provider));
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

export const AI_STRUCTURED_PROBE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "note"],
  properties: {
    ok: { type: "boolean" },
    note: { type: "string" },
  },
} as const;

export type AiProbeResult = {
  provider: AiProvider;
  model: string;
  mode: AiStructuredMode;
  ok: boolean;
  note: string;
  finish_reason: string | null;
  usage: AiChatUsage | null;
  latency_ms: number;
  completed_at: string;
};

const PROBE_MESSAGES: AiChatMessage[] = [
  { role: "system", content: "You are a QuestLog connectivity probe. Reply with JSON only." },
  { role: "user", content: 'Return exactly {"ok":true,"note":"probe"} as JSON.' },
];

/** User-triggered transport probe; sends only synthetic text, never task data. */
export async function probeStructuredOutput(input: {
  settings: AiSettings;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}): Promise<AiProbeResult> {
  const probe = (structuredMode?: AiStructuredMode) => chatCompletion({
    settings: input.settings,
    messages: PROBE_MESSAGES,
    schema: AI_STRUCTURED_PROBE_SCHEMA,
    schema_name: "questlog_structured_probe",
    max_tokens: AI_PROBE_MAX_TOKENS,
    temperature: 0,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
    structuredMode,
  });
  let result: AiChatResult;
  try {
    result = await probe();
  } catch (error) {
    const code = error instanceof DomainError ? error.code : null;
    // A model that rejects structured output or ignores its enforcement gets
    // one locally parsed retry, so the user can still see the destination
    // works. The reported mode stays honest (`prompt_json`) and the probe never
    // sends more than two requests.
    if (code !== "AI_INVALID_RESPONSE" && code !== "AI_STRUCTURED_UNSUPPORTED") throw error;
    result = await probe("prompt_json");
  }
  if (result.finish_kind === "refusal") throw new DomainError("AI_REFUSED");
  const value = result.json as Record<string, unknown> | null;
  if (!value || typeof value.ok !== "boolean" || typeof value.note !== "string") {
    throw new DomainError("AI_INVALID_RESPONSE");
  }
  return {
    provider: result.provider,
    model: result.model,
    mode: result.mode,
    ok: value.ok,
    note: value.note.slice(0, 200),
    finish_reason: result.finish_reason,
    usage: result.usage,
    latency_ms: result.latency_ms,
    completed_at: result.completed_at,
  };
}
