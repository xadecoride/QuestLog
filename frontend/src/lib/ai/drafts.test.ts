import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_DRAFT_SLOT, AI_DRAFTS_DB_NAME, AI_LOG_LIMIT, AiDraftsDatabase, aiDraftSchema, aiLogSchema,
  clearAiDraft, persistInboxRun, readAiDraft, readAiLogs, saveAiDraftText,
} from "./drafts";
import { buildAiContext, type AiContext } from "./prompt";
import { defaultAiSettings, type AiSettings } from "./settings";

const KEY = "sk-drafts-secret-999";
const TEXT = "Завтра до 18:00 отправить клиенту смету";
type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function reset() {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(AI_DRAFTS_DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

beforeEach(reset);

function settings(patch: Partial<AiSettings> = {}): AiSettings {
  const base = defaultAiSettings("openai");
  return {
    ...base, api_key: KEY,
    consent_version: 1, consented_provider: "openai", consented_base_url: base.base_url,
    consented_at: "2026-12-01T00:00:00.000Z",
    ...patch,
  };
}

function context(): AiContext {
  return buildAiContext({ now: "2026-12-01T10:00:00.000Z", timezone: "Europe/Moscow", locale: "ru-RU", projects: [], sections: [], tags: [] });
}

function validDrafts() {
  return {
    schema_version: "1",
    tasks: [{
      draft_id: "t1", title: "Отправить клиенту смету", description: "", project_id: null, section_id: null,
      parent_draft_id: null, tag_ids: [], priority: "high", difficulty: "medium",
      scheduled_date: null, due_date: null, due_at: "2026-12-02T18:00:00+03:00",
      timezone: "Europe/Moscow", recurrence: null,
    }],
    habits: [],
    warnings: [],
  };
}

function chatFetch(content: string, finish_reason = "stop"): ReturnType<typeof vi.fn<FetchLike>> {
  return vi.fn<FetchLike>(async () => new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content }, finish_reason }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  }), { status: 200, headers: { "content-type": "application/json" } }));
}

function sequencedFetch(contents: Array<{ content: string; finish_reason?: string }>): ReturnType<typeof vi.fn<FetchLike>> {
  let index = 0;
  return vi.fn<FetchLike>(async () => {
    const item = contents[Math.min(index++, contents.length - 1)]!;
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: item.content }, finish_reason: item.finish_reason ?? "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
}

const okBody = () => validDrafts();

describe("AI inbox draft storage", () => {
  it("round-trips the composer text and survives a reopen", async () => {
    const saved = await saveAiDraftText(TEXT);
    expect(saved).toMatchObject({ slot: AI_DRAFT_SLOT, text: TEXT, last_run: null });
    expect(await readAiDraft()).toEqual(saved);

    const reopened = new AiDraftsDatabase();
    expect(await reopened.drafts.get(AI_DRAFT_SLOT)).toEqual(saved);
    reopened.close();
  });

  it("does not create the database just to look for a draft", async () => {
    const names = async () => (await indexedDB.databases()).map((database) => database.name);
    expect(await readAiDraft()).toBeNull();
    expect(await names()).not.toContain(AI_DRAFTS_DB_NAME);

    await saveAiDraftText(TEXT);
    expect(await names()).toContain(AI_DRAFTS_DB_NAME);
  });

  it("deletes the record for blank text and on clear, without touching the run log", async () => {
    await persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl: chatFetch(JSON.stringify(okBody())) });
    expect(await saveAiDraftText("   \n ")).toBeNull();
    expect(await readAiDraft()).toBeNull();
    expect((await readAiLogs()).length).toBe(1);

    await saveAiDraftText(TEXT);
    await clearAiDraft();
    expect(await readAiDraft()).toBeNull();
    expect(await clearAiDraft()).toBeUndefined();
    expect((await readAiLogs()).length).toBe(1);
  });

  it("rejects over-limit and non-string text without dropping the stored draft", async () => {
    await saveAiDraftText(TEXT);
    await expect(saveAiDraftText("я".repeat(20_001))).rejects.toMatchObject({ code: "AI_INVALID_REQUEST" });
    // Surrogate pairs: 10 001 code points are 20 002 UTF-16 units, the unit the
    // prompt and stored schema use, so this is a validation error, not storage.
    await expect(saveAiDraftText("😀".repeat(10_001))).rejects.toMatchObject({ code: "AI_INVALID_REQUEST" });
    await expect(saveAiDraftText(42 as never)).rejects.toMatchObject({ code: "AI_INVALID_REQUEST" });
    expect((await readAiDraft())?.text).toBe(TEXT);

    const edge = "я".repeat(20_000);
    expect((await saveAiDraftText(edge))?.text).toHaveLength(20_000);
  });

  it("keeps the run metadata when the same text is saved again", async () => {
    await persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl: chatFetch(JSON.stringify(okBody())) });
    const before = await readAiDraft();
    expect(before?.last_run).toMatchObject({ outcome: "ok" });

    const after = await saveAiDraftText(`${TEXT} (правка)`);
    expect(after).not.toBeNull();
    expect(after?.last_run).toEqual(before?.last_run);
    expect(after!.updated_at >= before!.updated_at).toBe(true);
  });
});

describe("AI inbox draft contracts", () => {
  it("rejects unknown fields such as key, base URL, prompt or raw response", async () => {
    const draft = { slot: AI_DRAFT_SLOT, text: TEXT, updated_at: "2026-12-01T10:00:00.000Z", last_run: null };
    expect(aiDraftSchema.safeParse(draft).success).toBe(true);
    for (const extra of [{ api_key: KEY }, { base_url: "https://api.openai.com/v1" }, { prompt: "x" }, { raw_response: "{}" }, { drafts_json: [] }, { acceptance_id: "a" }]) {
      expect(aiDraftSchema.safeParse({ ...draft, ...extra }).success).toBe(false);
    }
    for (const lastRunExtra of [{ api_key: KEY }, { text: TEXT }, { raw_response: "{}" }]) {
      const lastRun = { attempted_at: "2026-12-01T10:00:00.000Z", provider: "openai", model: "gpt-test", outcome: "ok", error_code: null, finish_kind: "stop", attempts: 1, repairs: 0, latency_ms: 10, usage: null, text_length: 3 };
      expect(aiDraftSchema.safeParse({ ...draft, last_run: { ...lastRun, ...lastRunExtra } }).success).toBe(false);
    }
  });

  it("rejects text for logs and requires safe codes and complete usage", () => {
    const log = { id: "01900000-0000-7000-8000-000000000001", created_at: "2026-12-01T10:00:00.000Z", draft_slot: AI_DRAFT_SLOT, provider: "openai", model: "gpt-test", outcome: "error", error_code: "AI_TIMEOUT", finish_kind: null, attempts: null, repairs: null, latency_ms: null, usage: null, text_length: 3 };
    expect(aiLogSchema.safeParse(log).success).toBe(true);
    for (const extra of [{ text: TEXT }, { api_key: KEY }, { base_url: "https://api.openai.com/v1" }, { raw_response: "{}" }, { prompt: "x" }, { acceptance_id: "a" }, { drafts_json: [] }]) {
      expect(aiLogSchema.safeParse({ ...log, ...extra }).success).toBe(false);
    }
    expect(aiLogSchema.safeParse({ ...log, error_code: "NOT_FOUND" }).success).toBe(false);
    expect(aiLogSchema.safeParse({ ...log, usage: { prompt_tokens: 1, completion_tokens: 2 } }).success).toBe(false);
    expect(aiLogSchema.safeParse({ ...log, attempts: 3 }).success).toBe(false);
  });

  it("never writes the key, input text or provider response to storage", async () => {
    const response = JSON.stringify(okBody());
    await persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl: chatFetch(response) });

    const db = new AiDraftsDatabase();
    const rawDraft = await db.drafts.get(AI_DRAFT_SLOT);
    const rawLogs = await db.logs.toArray();
    db.close();

    const draftJson = JSON.stringify(rawDraft);
    const logsJson = JSON.stringify(rawLogs);
    expect(draftJson).not.toContain(KEY);
    expect(draftJson).not.toContain("api_key");
    expect(draftJson).not.toContain("base_url");
    expect(draftJson).not.toContain("raw_response");
    expect(draftJson).not.toContain(response);

    // The composer text is the one thing the draft must keep; the run log never does.
    expect(logsJson).not.toContain(KEY);
    expect(logsJson).not.toContain("api_key");
    expect(logsJson).not.toContain("base_url");
    expect(logsJson).not.toContain(TEXT);
    expect(logsJson).not.toContain(response);
    expect(logsJson).not.toContain("Отправить клиенту смету");
    expect(rawDraft).toMatchObject({ text: TEXT, last_run: { text_length: [...TEXT].length } });
    expect(rawLogs[0]).toMatchObject({ draft_slot: AI_DRAFT_SLOT, text_length: [...TEXT].length, outcome: "ok" });
    expect(Object.keys(rawLogs[0]!).sort()).toEqual([
      "attempts", "created_at", "draft_slot", "error_code", "finish_kind", "id", "latency_ms", "model", "outcome", "provider", "repairs", "text_length", "usage",
    ]);
  });

  it("uses only the two documented tables", async () => {
    await saveAiDraftText(TEXT);
    const db = new AiDraftsDatabase();
    expect(db.tables.map((table) => table.name).sort()).toEqual(["drafts", "logs"]);
    expect(AI_DRAFTS_DB_NAME).toBe("questlog::ai-drafts");
    db.close();
  });

  it("reports corrupted storage instead of repairing it", async () => {
    const db = new AiDraftsDatabase();
    await db.drafts.put({ slot: AI_DRAFT_SLOT, text: "" } as never);
    await db.logs.put({ id: "01900000-0000-7000-8000-000000000001", created_at: "2026-12-01T10:00:00.000Z", provider: "unknown" } as never);
    db.close();

    await expect(readAiDraft()).rejects.toMatchObject({ code: "AI_STORAGE_ERROR" });
    await expect(readAiLogs()).rejects.toMatchObject({ code: "AI_STORAGE_ERROR" });

    const check = new AiDraftsDatabase();
    expect(await check.drafts.get(AI_DRAFT_SLOT)).toEqual({ slot: AI_DRAFT_SLOT, text: "" });
    expect(await check.logs.count()).toBe(1);
    check.close();
  });
});

describe("persistInboxRun", () => {
  it("records a successful run and keeps the validated drafts in memory only", async () => {
    const fetchImpl = chatFetch(JSON.stringify(okBody()));
    const result = await persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl });

    expect(result.drafts.tasks[0]?.title).toBe("Отправить клиенту смету");
    expect(result.attempts).toBe(1);
    expect(result.repairs).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const draft = await readAiDraft();
    expect(draft?.last_run).toMatchObject({ outcome: "ok", error_code: null, finish_kind: "stop", attempts: 1, repairs: 0, usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } });
    expect(draft?.text).toBe(TEXT);
    const logs = await readAiLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ outcome: "ok", model: "gpt-4.1-mini", provider: "openai" });
  });

  it("keeps the text and logs a refusal without a second request", async () => {
    const fetchImpl = chatFetch("", "content_filter");
    await expect(persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl }))
      .rejects.toMatchObject({ code: "AI_REFUSED" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    expect((await readAiDraft())?.text).toBe(TEXT);
    const logs = await readAiLogs();
    expect(logs[0]).toMatchObject({ outcome: "refused", error_code: "AI_REFUSED", finish_kind: null, attempts: null, repairs: null, usage: null });
  });

  it("records a repaired truncation as ok with two attempts", async () => {
    const fetchImpl = sequencedFetch([
      { content: "{\"schema_version\":\"1\",\"tasks\":[", finish_reason: "length" },
      { content: JSON.stringify(okBody()), finish_reason: "stop" },
    ]);
    const result = await persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl });
    expect(result).toMatchObject({ attempts: 2, repairs: 1, repaired: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const logs = await readAiLogs();
    expect(logs[0]).toMatchObject({ outcome: "ok", attempts: 2, repairs: 1, error_code: null });
  });

  it("records a failed repair as terminal metadata", async () => {
    const fetchImpl = sequencedFetch([
      { content: "not json", finish_reason: "stop" },
      { content: "still not json", finish_reason: "stop" },
    ]);
    await expect(persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl }))
      .rejects.toMatchObject({ code: "AI_REPAIR_FAILED" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const logs = await readAiLogs();
    expect(logs[0]).toMatchObject({ outcome: "repair_failed", error_code: "AI_REPAIR_FAILED", attempts: 2, repairs: 1 });
  });

  it("records transport failures without inventing attempts or usage", async () => {
    const network = vi.fn<FetchLike>(async () => { throw new TypeError("Failed to fetch"); });
    await expect(persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl: network }))
      .rejects.toMatchObject({ code: "AI_NETWORK_ERROR" });
    const logs = await readAiLogs();
    expect(logs[0]).toMatchObject({ outcome: "error", error_code: "AI_NETWORK_ERROR", attempts: null, repairs: null, latency_ms: null, usage: null });
    expect((await readAiDraft())?.text).toBe(TEXT);
  });

  it("records a timeout as an error and keeps the text", async () => {
    const stalled = vi.fn<FetchLike>((_input, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    await expect(persistInboxRun({ settings: settings(), context: context(), inputText: TEXT, customInstructions: "", fetchImpl: stalled, timeoutMs: 5 }))
      .rejects.toMatchObject({ code: "AI_TIMEOUT" });
    expect((await readAiLogs())[0]).toMatchObject({ outcome: "error", error_code: "AI_TIMEOUT", attempts: null });
    expect((await readAiDraft())?.text).toBe(TEXT);
  });

  it("does not write a run for rejected input", async () => {
    const fetchImpl = chatFetch(JSON.stringify(okBody()));
    await expect(persistInboxRun({ settings: settings(), context: context(), inputText: "x".repeat(20_001), customInstructions: "", fetchImpl }))
      .rejects.toMatchObject({ code: "AI_INVALID_REQUEST" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await readAiLogs()).toHaveLength(0);
  });
});

describe("AI inbox run log retention", () => {
  it("keeps at most 50 newest rows", async () => {
    const fetchImpl = chatFetch(JSON.stringify(okBody()));
    for (let index = 0; index < AI_LOG_LIMIT + 5; index += 1) {
      await persistInboxRun({ settings: settings(), context: context(), inputText: `${TEXT} #${index}`, customInstructions: "", fetchImpl });
    }
    expect(await readAiLogs()).toHaveLength(AI_LOG_LIMIT);
    const db = new AiDraftsDatabase();
    expect(await db.logs.count()).toBe(AI_LOG_LIMIT);
    db.close();
    expect((await readAiDraft())?.text).toBe(`${TEXT} #${AI_LOG_LIMIT + 4}`);
  });
});
