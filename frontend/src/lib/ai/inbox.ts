import { z } from "../schema";
import { dateSchema, difficultySchema, prioritySchema, recurrenceRuleSchema, timezoneSchema, uuidSchema } from "../domain/contracts";
import { DomainError, type DomainErrorCode } from "../domain/errors";
import type { AiChatMessage, AiChatResult, AiChatUsage, AiStructuredMode } from "./adapter";
import { chatCompletion } from "./adapter";
import { aiContextSchema, buildInboxPrompt, type AiContext } from "./prompt";
import type { AiSettings } from "./settings";
import type { FetchLike } from "./transport";

/** Approved inbox response version from CLAUDE.md §5.6. */
export const AI_INBOX_SCHEMA_VERSION = "1";
export const AI_INBOX_SCHEMA_NAME = "questlog_inbox_parse";
export const AI_INBOX_MAX_TASKS = 50;
export const AI_INBOX_MAX_HABITS = 50;
export const AI_INBOX_MAX_WARNINGS = 20;
export const AI_INBOX_WARNING_LIMIT = 500;
export const AI_INBOX_DRAFT_ID_LIMIT = 64;
export const AI_INBOX_MAX_DEPTH = 3;
export const AI_INBOX_TAGS_LIMIT = 50;
export const AI_INBOX_TITLE_LIMIT = 300;
export const AI_INBOX_DESCRIPTION_LIMIT = 20_000;
/**
 * Per-attempt request budget for the inbox (§5.10). Measured live runs took
 * ~47 s for 13 habits and ~128 s for a 39-task tree at the documented token
 * caps, so the 60 s chat default is too short for this one flow.
 */
export const AI_INBOX_TIMEOUT_MS = 180_000;

const draftIdSchema = z.string().trim().min(1).max(AI_INBOX_DRAFT_ID_LIMIT);
const draftTitleSchema = z.string().trim().min(1).max(AI_INBOX_TITLE_LIMIT);
const draftDescriptionSchema = z.string().max(AI_INBOX_DESCRIPTION_LIMIT);
const draftTagIdsSchema = z.array(uuidSchema).max(AI_INBOX_TAGS_LIMIT)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate tags");
const draftWarningSchema = z.string().trim().min(1).max(AI_INBOX_WARNING_LIMIT);

/**
 * §5.6 task draft. Every field is required and nullable values are explicit, so
 * a model cannot drop a field and have it silently defaulted.
 */
export const inboxTaskDraftSchema = z.strictObject({
  draft_id: draftIdSchema,
  title: draftTitleSchema,
  description: draftDescriptionSchema,
  project_id: uuidSchema.nullable(),
  section_id: uuidSchema.nullable(),
  parent_draft_id: draftIdSchema.nullable(),
  tag_ids: draftTagIdsSchema,
  priority: prioritySchema,
  difficulty: difficultySchema,
  scheduled_date: dateSchema.nullable(),
  due_date: dateSchema.nullable(),
  due_at: z.iso.datetime({ offset: true }).nullable(),
  timezone: timezoneSchema,
  recurrence: recurrenceRuleSchema.nullable(),
}).superRefine((task, ctx) => {
  if (task.due_date !== null && task.due_at !== null) {
    ctx.addIssue({ code: "custom", path: ["due_at"], message: "Only one deadline is allowed" });
  }
  // §3.17: a recurring task keeps its schedule in the rule, not in a one-off day.
  if (task.recurrence !== null && task.scheduled_date !== null) {
    ctx.addIssue({ code: "custom", path: ["scheduled_date"], message: "Recurring task must not be scheduled on a single day" });
  }
  // A section always belongs to a project; a section without a project cannot
  // be validated against the context.
  if (task.section_id !== null && task.project_id === null) {
    ctx.addIssue({ code: "custom", path: ["section_id"], message: "Section requires a project" });
  }
});

/** §5.6 habit draft: a habit is always recurring, so the rule is not nullable. */
export const inboxHabitDraftSchema = z.strictObject({
  draft_id: draftIdSchema,
  title: draftTitleSchema,
  description: draftDescriptionSchema,
  project_id: uuidSchema.nullable(),
  tag_ids: draftTagIdsSchema,
  difficulty: difficultySchema,
  recurrence: recurrenceRuleSchema,
});

export const aiInboxResponseSchema = z.strictObject({
  schema_version: z.literal(AI_INBOX_SCHEMA_VERSION),
  tasks: z.array(inboxTaskDraftSchema).max(AI_INBOX_MAX_TASKS),
  habits: z.array(inboxHabitDraftSchema).max(AI_INBOX_MAX_HABITS),
  warnings: z.array(draftWarningSchema).max(AI_INBOX_MAX_WARNINGS),
});

export type AiInboxTaskDraft = z.infer<typeof inboxTaskDraftSchema>;
export type AiInboxHabitDraft = z.infer<typeof inboxHabitDraftSchema>;
export type AiInboxResponse = z.infer<typeof aiInboxResponseSchema>;

export type AiInboxRequest = {
  messages: AiChatMessage[];
  schema: object;
  schema_name: string;
};

export type AiInboxResult = {
  drafts: AiInboxResponse;
  mode: AiStructuredMode;
  usage: AiChatUsage | null;
  finish_reason: string | null;
  latency_ms: number;
  /** Provider calls actually made for this request (1 or 2). */
  attempts: number;
  /** Automatic repair attempts made (0 or 1). */
  repairs: number;
  repaired: boolean;
};

let cachedJsonSchema: object | null = null;

/**
 * JSON Schema sent to the provider for native json_schema/tool_use modes. It is
 * derived from the Zod contract so the runtime check and the advertised schema
 * cannot diverge; §5.6 stays the canonical human-readable description.
 */
export function aiInboxJsonSchema(): object {
  cachedJsonSchema ??= z.toJSONSchema(aiInboxResponseSchema, { target: "draft-2020-12", io: "output" }) as object;
  return cachedJsonSchema;
}

/**
 * Builds the approved prompt plus the response schema. It performs no network
 * calls and never touches storage; the caller decides whether to send it.
 */
export function buildInboxRequest(input: { context: AiContext; inputText: string; customInstructions: string }): AiInboxRequest {
  const prompt = buildInboxPrompt(input);
  return {
    messages: [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ],
    schema: aiInboxJsonSchema(),
    schema_name: AI_INBOX_SCHEMA_NAME,
  };
}

function invalidDraft(condition: boolean): void {
  if (!condition) throw new DomainError("AI_INBOX_INVALID");
}

function invalidReference(condition: boolean): void {
  if (!condition) throw new DomainError("AI_INBOX_INVALID_REFERENCE");
}

/**
 * Validates a parsed provider response against §5.6 (structure) and §5.7
 * (semantics, IDs, tree). It only normalizes by trimming strings — it never
 * repairs or guesses references, and it never persists drafts.
 */
export function validateInboxResponse(input: { response: unknown; context: AiContext }): AiInboxResponse {
  const context = aiContextSchema.safeParse(input.context);
  if (!context.success) throw new DomainError("AI_INVALID_REQUEST");

  const parsed = aiInboxResponseSchema.safeParse(input.response);
  if (!parsed.success) throw new DomainError("AI_INBOX_INVALID");
  const drafts = parsed.data;

  const projectIds = new Set(context.data.projects.map((project) => project.id));
  const sections = new Map(context.data.sections.map((section) => [section.id, section]));
  const tagIds = new Set(context.data.tags.map((tag) => tag.id));
  const taskById = new Map(drafts.tasks.map((task) => [task.draft_id, task]));

  const seenDraftIds = new Set<string>();
  for (const draft of [...drafts.tasks, ...drafts.habits]) {
    invalidDraft(!seenDraftIds.has(draft.draft_id));
    seenDraftIds.add(draft.draft_id);
    if (draft.project_id !== null) invalidReference(projectIds.has(draft.project_id));
    for (const tagId of draft.tag_ids) invalidReference(tagIds.has(tagId));
  }

  for (const task of drafts.tasks) {
    if (task.section_id !== null) {
      const section = sections.get(task.section_id);
      invalidReference(section !== undefined && section.project_id === task.project_id);
    }

    const visited = new Set<string>([task.draft_id]);
    let depth = 1;
    let parentId = task.parent_draft_id;
    while (parentId !== null) {
      const parent = taskById.get(parentId);
      // Unknown parents and cycles are invalid drafts, not fixable references.
      // A parent and its children always live in the same project.
      if (parent === undefined || visited.has(parentId) || parent.project_id !== task.project_id) {
        throw new DomainError("AI_INBOX_INVALID");
      }
      visited.add(parentId);
      depth += 1;
      if (depth > AI_INBOX_MAX_DEPTH) throw new DomainError("AI_INBOX_INVALID");
      parentId = parent.parent_draft_id;
    }
  }

  return drafts;
}

/**
 * Static feedback per failure category. It never echoes the rejected answer,
 * invented IDs or the key; it only names the kind of problem to correct.
 */
const AI_REPAIR_FEEDBACK: Partial<Record<DomainErrorCode, string>> = {
  AI_TRUNCATED: "Предыдущий ответ был обрезан по лимиту вывода. Верни только один полный JSON-объект по той же схеме, без Markdown и пояснений.",
  AI_INVALID_RESPONSE: "Предыдущий ответ не был валидным JSON-объектом. Верни только один JSON-объект по той же схеме, без Markdown и пояснений.",
  AI_STRUCTURED_UNSUPPORTED: "Провайдер не применил структурированный вывод. Верни только один JSON-объект строго по схеме из системного сообщения, без Markdown и пояснений.",
  AI_INBOX_INVALID: "Предыдущий ответ нарушил схему или её инварианты. Верни исправленный JSON-объект строго по той же схеме; не добавляй поля, не меняй типы и не пропускай обязательные поля.",
  AI_INBOX_INVALID_REFERENCE: "Предыдущий ответ сослался на неизвестные или несогласованные project_id, section_id или tag_ids. Используй только ID из CONTEXT либо null и [].",
};

/**
 * `prompt_json` puts the schema into the system prompt and parses locally.
 * It is the repair mode when the provider either rejected `response_format`
 * or silently ignored it and answered with non-JSON content. Schema-level
 * failures (truncation, wrong refs, valid JSON with a bad tree) keep the
 * normal mode: enforcement already delivered usable JSON there.
 */
function repairMode(code: DomainErrorCode): "prompt_json" | undefined {
  return code === "AI_STRUCTURED_UNSUPPORTED" || code === "AI_INVALID_RESPONSE"
    ? "prompt_json"
    : undefined;
}

const AI_REPAIR_PLACEHOLDER = "Предыдущий ответ отклонён: он не соответствовал требуемой схеме.";

function repairFeedback(code: DomainErrorCode): string | null {
  return AI_REPAIR_FEEDBACK[code] ?? null;
}

function repairMessages(messages: AiChatMessage[], code: DomainErrorCode): AiChatMessage[] {
  return [
    ...messages,
    { role: "assistant", content: AI_REPAIR_PLACEHOLDER },
    { role: "user", content: repairFeedback(code) ?? "" },
  ];
}

/**
 * Explicit endpoint for the inbox flow. Consent, key, timeout and body limits
 * are enforced by the adapter on every call. Exactly one automatic repair is
 * allowed for an unusable answer; a refusal is terminal and never retried.
 * The result stays in memory and no draft is written anywhere.
 */
export async function requestInboxDrafts(input: {
  settings: AiSettings;
  context: AiContext;
  inputText: string;
  customInstructions: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}): Promise<AiInboxResult> {
  const request = buildInboxRequest(input);
  // The budget is per call, not for the whole run: a repair after a slow first
  // answer must still fit (worst case is two calls, §5.10).
  const timeoutMs = input.timeoutMs ?? AI_INBOX_TIMEOUT_MS;

  const send = async (
    messages: AiChatMessage[],
    structuredMode?: AiStructuredMode,
  ): Promise<{ drafts: AiInboxResponse; result: AiChatResult }> => {
    const result = await chatCompletion({
      settings: input.settings,
      messages,
      schema: request.schema,
      schema_name: request.schema_name,
      signal: input.signal,
      timeoutMs,
      fetchImpl: input.fetchImpl,
      structuredMode,
    });
    // An explicit refusal is an answer, not a formatting problem: no retry.
    if (result.finish_kind === "refusal") throw new DomainError("AI_REFUSED");
    if (result.json === null) {
      throw new DomainError(result.finish_kind === "truncated" ? "AI_TRUNCATED" : "AI_INVALID_RESPONSE");
    }
    return { drafts: validateInboxResponse({ response: result.json, context: input.context }), result };
  };

  const finish = (attempt: { drafts: AiInboxResponse; result: AiChatResult }, attempts: number): AiInboxResult => ({
    drafts: attempt.drafts,
    mode: attempt.result.mode,
    usage: attempt.result.usage,
    finish_reason: attempt.result.finish_reason,
    latency_ms: attempt.result.latency_ms,
    attempts,
    repairs: attempts - 1,
    repaired: attempts > 1,
  });

  try {
    return finish(await send(request.messages), 1);
  } catch (error) {
    const code = error instanceof DomainError ? error.code : null;
    if (code === null || repairFeedback(code) === null) throw error;

    try {
      return finish(await send(repairMessages(request.messages, code), repairMode(code)), 2);
    } catch (retryError) {
      const retryCode = retryError instanceof DomainError ? retryError.code : null;
      // A second unusable answer or another refusal ends the automatic budget.
      if (retryCode !== null && (repairFeedback(retryCode) !== null || retryCode === "AI_REFUSED")) {
        throw new DomainError("AI_REPAIR_FAILED");
      }
      throw retryError;
    }
  }
}
