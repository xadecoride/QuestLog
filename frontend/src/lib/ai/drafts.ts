import Dexie, { type Table } from "dexie";
import { z } from "../schema";
import { timestampSchema, uuidSchema } from "../domain/contracts";
import { DomainError, type DomainErrorCode } from "../domain/errors";
import { newId } from "../domain/ids";
import { aiFinishKind, type AiFinishKind } from "./adapter";
import { requestInboxDrafts, type AiInboxResult } from "./inbox";
import { AI_INBOX_INPUT_LIMIT, type AiContext } from "./prompt";
import { aiProviderSchema, type AiProvider, type AiSettings } from "./settings";
import type { FetchLike } from "./transport";

/**
 * Device-local AI inbox draft and run log (CLAUDE.md §5.10 / ADR-031). This is a
 * separate non-synchronized database: the composer draft is not a task, not a
 * Review draft and never enters the workspace DB, outbox, sync payload or task
 * backup. Logs keep metadata only — never the key, the prompt, the input text or
 * the provider response.
 */
export const AI_DRAFTS_DB_NAME = "questlog::ai-drafts";
export const AI_DRAFT_SLOT = "composer";
export const AI_LOG_LIMIT = 50;

export const aiRunOutcomeSchema = z.enum(["ok", "refused", "truncated", "repair_failed", "error"]);
export type AiRunOutcome = z.infer<typeof aiRunOutcomeSchema>;

/** Safe codes only, so a log row can never smuggle free-form provider text. */
export const AI_LOG_ERROR_CODES = [
  "AI_NOT_CONFIGURED", "AI_CONSENT_REQUIRED", "AI_INVALID_SETTINGS", "AI_INVALID_REQUEST",
  "AI_CONTEXT_TOO_LARGE", "AI_NETWORK_ERROR", "AI_OLLAMA_UNREACHABLE", "AI_TIMEOUT", "AI_CANCELLED",
  "AI_UNAUTHORIZED", "AI_RATE_LIMITED", "AI_PROVIDER_ERROR", "AI_PROVIDER_UNSUPPORTED",
  "AI_INVALID_RESPONSE", "AI_INBOX_INVALID", "AI_INBOX_INVALID_REFERENCE",
  "AI_REFUSED", "AI_TRUNCATED", "AI_REPAIR_FAILED", "AI_STORAGE_ERROR",
] as const;

const aiLogErrorCodeSchema = z.enum(AI_LOG_ERROR_CODES);
export type AiLogErrorCode = z.infer<typeof aiLogErrorCodeSchema>;

function isLogErrorCode(code: DomainErrorCode | null): code is AiLogErrorCode | null {
  return code === null || (AI_LOG_ERROR_CODES as readonly string[]).includes(code);
}

const aiFinishKindSchema = z.enum(["stop", "truncated", "refusal", "other"]);

const aiUsageSchema = z.strictObject({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
});

const aiRunFields = {
  provider: aiProviderSchema,
  model: z.string().trim().min(1).max(200),
  outcome: aiRunOutcomeSchema,
  error_code: aiLogErrorCodeSchema.nullable(),
  finish_kind: aiFinishKindSchema.nullable(),
  attempts: z.number().int().min(1).max(2).nullable(),
  repairs: z.number().int().min(0).max(1).nullable(),
  latency_ms: z.number().int().nonnegative().nullable(),
  usage: aiUsageSchema.nullable(),
  text_length: z.number().int().nonnegative(),
};

export const aiRunMetaSchema = z.strictObject({ attempted_at: timestampSchema, ...aiRunFields });
export type AiRunMeta = z.infer<typeof aiRunMetaSchema>;

export const aiDraftSchema = z.strictObject({
  slot: z.literal(AI_DRAFT_SLOT),
  text: z.string().min(1).max(AI_INBOX_INPUT_LIMIT).refine((value) => value.trim().length > 0, "Empty draft"),
  updated_at: timestampSchema,
  last_run: aiRunMetaSchema.nullable(),
});
export type AiDraft = z.infer<typeof aiDraftSchema>;

export const aiLogSchema = z.strictObject({
  id: uuidSchema,
  created_at: timestampSchema,
  draft_slot: z.literal(AI_DRAFT_SLOT),
  ...aiRunFields,
});
export type AiLog = z.infer<typeof aiLogSchema>;

export class AiDraftsDatabase extends Dexie {
  drafts!: Table<AiDraft, string>;
  logs!: Table<AiLog, string>;
  constructor() {
    super(AI_DRAFTS_DB_NAME);
    this.version(1).stores({ drafts: "&slot, updated_at", logs: "&id, created_at, draft_slot" });
  }
}

function storageError(error: unknown): DomainError {
  return error instanceof DomainError ? error : new DomainError("AI_STORAGE_ERROR");
}

function parseStored<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DomainError("AI_STORAGE_ERROR");
  return parsed.data;
}

/**
 * Reads the saved composer draft; `null` means there is nothing to restore.
 * The probe keeps the promise that opening the app does not create this database:
 * only an explicit text write does (ADR-031).
 */
export async function readAiDraft(): Promise<AiDraft | null> {
  if (!(await Dexie.exists(AI_DRAFTS_DB_NAME))) return null;
  const db = new AiDraftsDatabase();
  try {
    const value = await db.drafts.get(AI_DRAFT_SLOT);
    return value ? parseStored(aiDraftSchema, value) : null;
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/**
 * Saves the composer text. Blank text deletes the record (there is nothing to
 * restore) and an over-limit text is rejected without touching the stored copy.
 */
export async function saveAiDraftText(text: string): Promise<AiDraft | null> {
  // Same unit as `buildInboxPrompt` and the strict draft schema (`String.length`),
  // so a length rejection can never surface as a misleading storage error.
  if (typeof text !== "string" || text.length > AI_INBOX_INPUT_LIMIT) throw new DomainError("AI_INVALID_REQUEST");
  const db = new AiDraftsDatabase();
  try {
    return await db.transaction("rw", db.drafts, async () => {
      if (!text.trim()) {
        await db.drafts.delete(AI_DRAFT_SLOT);
        return null;
      }
      const current = await db.drafts.get(AI_DRAFT_SLOT);
      const lastRun = current ? parseStored(aiDraftSchema, current).last_run : null;
      const record = parseStored(aiDraftSchema, { slot: AI_DRAFT_SLOT, text, updated_at: new Date().toISOString(), last_run: lastRun });
      await db.drafts.put(record);
      return record;
    });
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/** Deletes the composer draft; the append-only run log is intentionally kept. */
export async function clearAiDraft(): Promise<void> {
  const db = new AiDraftsDatabase();
  try {
    await db.drafts.delete(AI_DRAFT_SLOT);
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/** Newest-first run log, bounded by the retention limit. */
export async function readAiLogs(limit = AI_LOG_LIMIT): Promise<AiLog[]> {
  const db = new AiDraftsDatabase();
  try {
    const rows = await db.logs.orderBy("created_at").reverse().limit(limit).toArray();
    return rows.map((row) => parseStored(aiLogSchema, row));
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

function outcomeOf(code: DomainErrorCode | null): AiRunOutcome {
  if (code === "AI_REFUSED") return "refused";
  if (code === "AI_TRUNCATED") return "truncated";
  if (code === "AI_REPAIR_FAILED") return "repair_failed";
  return "error";
}

function finishKindOf(provider: AiProvider, result: AiInboxResult | null): AiFinishKind | null {
  if (!result) return null;
  return aiFinishKind(provider === "anthropic" ? "anthropic" : "openai", result.finish_reason);
}

/** Keeps only complete token counts; a partial `usage` is not "metadata we know". */
function usageOf(result: AiInboxResult | null): AiRunMeta["usage"] {
  const usage = result?.usage;
  if (!usage) return null;
  const { prompt_tokens, completion_tokens, total_tokens } = usage;
  if (prompt_tokens === null || completion_tokens === null || total_tokens === null) return null;
  return { prompt_tokens, completion_tokens, total_tokens };
}

function runMeta(input: {
  settings: AiSettings; text: string; result: AiInboxResult | null; code: DomainErrorCode | null;
}): AiRunMeta {
  const outcome = input.result ? "ok" : outcomeOf(input.code);
  const logCode = isLogErrorCode(input.code) ? input.code : null;
  return {
    attempted_at: new Date().toISOString(),
    provider: input.settings.provider,
    model: input.settings.model,
    outcome,
    error_code: input.result ? null : logCode,
    finish_kind: finishKindOf(input.settings.provider, input.result),
    attempts: input.result ? input.result.attempts : outcome === "repair_failed" ? 2 : null,
    repairs: input.result ? input.result.repairs : outcome === "repair_failed" ? 1 : null,
    latency_ms: input.result ? Math.max(0, Math.round(input.result.latency_ms)) : null,
    usage: usageOf(input.result),
    text_length: [...input.text].length,
  };
}

async function writeRun(meta: AiRunMeta): Promise<void> {
  const db = new AiDraftsDatabase();
  try {
    await db.transaction("rw", db.drafts, db.logs, async () => {
      const current = await db.drafts.get(AI_DRAFT_SLOT);
      if (current) {
        // The timestamp of the text itself is untouched: a run is not an edit.
        const draft = parseStored(aiDraftSchema, { ...parseStored(aiDraftSchema, current), last_run: meta });
        await db.drafts.put(draft);
      }
      const { attempted_at, ...run } = meta;
      await db.logs.put(parseStored(aiLogSchema, { id: newId(), created_at: attempted_at, draft_slot: AI_DRAFT_SLOT, ...run }));
      const excess = (await db.logs.count()) - AI_LOG_LIMIT;
      if (excess > 0) {
        const stale = await db.logs.orderBy("created_at").limit(excess).primaryKeys();
        await db.logs.bulkDelete(stale);
      }
    });
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/**
 * Runs the inbox flow (4.1.07/4.1.08) and keeps the device-local draft/log
 * history: the text survives any failure, the run metadata is recorded, and the
 * validated drafts stay in memory for the future Review (4.2). No task is
 * created and the provider response itself is never written to storage.
 */
export async function persistInboxRun(input: {
  settings: AiSettings;
  context: AiContext;
  inputText: string;
  customInstructions: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}): Promise<AiInboxResult> {
  // Keep the text first, so a transport failure cannot lose what the user typed.
  await saveAiDraftText(input.inputText);
  try {
    const result = await requestInboxDrafts(input);
    await writeRun(runMeta({ settings: input.settings, text: input.inputText, result, code: null }));
    return result;
  } catch (error) {
    const code = error instanceof DomainError ? error.code : null;
    await writeRun(runMeta({ settings: input.settings, text: input.inputText, result: null, code }));
    throw error;
  }
}
