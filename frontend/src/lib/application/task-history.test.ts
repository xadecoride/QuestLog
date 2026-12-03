import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeWorkspace } from "../db/bootstrap";
import { WorkspaceDatabase, workspaceStoresV1 } from "../db/database";
import { completionSchema, queueSchema } from "../domain/contracts";
import { newId } from "../domain/ids";
import { LocalCommands } from "./commands";

let db: WorkspaceDatabase;
let commands: LocalCommands;
let device: string;
let now: number;
beforeEach(async () => {
  db = new WorkspaceDatabase(`local:${newId()}`); device = newId(); now = Date.parse("2026-11-25T12:00:00Z");
  await initializeWorkspace(db, device); commands = new LocalCommands(db, device, () => now);
});
afterEach(async () => { await db.delete(); });
async function snapshot() { return Promise.all(db.tables.map((table) => table.toArray())); }

describe("1.3 local status/history, without awards", () => {
  it("completes once under concurrency, uses HLC, and retains immutable history across reopen/edit/cancel/delete", async () => {
    const parent = await commands.createTask({ title: "Parent", due_date: "2026-11-26", timezone: "Europe/Moscow" });
    const task = await commands.createTask({ title: "Child", parent_task_id: parent.id, difficulty: "hard", priority: "high" });
    now -= 60_000;
    const [one, two] = await Promise.all([commands.completeTask(task.id), commands.completeTask(task.id)]);
    expect(one).toEqual(two);
    const [history] = await db.activity_completions.toArray();
    expect(completionSchema.parse(history)).toMatchObject({ subject_key: task.id, completed_at: one.completed_at,
      difficulty_snapshot: "hard", priority_snapshot: "high", effective_deadline_snapshot: { due_date: "2026-11-26", due_at: null, timezone: "Europe/Moscow" } });
    expect((await db.sync_queue.toArray()).filter((entry) => entry.operation === "task.complete")).toHaveLength(1);
    expect((await db.tasks.get(parent.id))?.status).toBe("open");
    await commands.reopenTask(task.id);
    await commands.updateTask(task.id, { difficulty: "easy" });
    await commands.completeTask(task.id);
    await commands.cancelTask(task.id);
    await expect(commands.completeTask(task.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await commands.deleteTask(task.id);
    expect(await db.activity_completions.toArray()).toEqual([history]);
    expect(await db.economy_ledger.count()).toBe(0);
    expect(await db.completion_estimates.count()).toBe(1);
    for (const entry of await db.sync_queue.toArray()) expect(queueSchema.safeParse(entry).success).toBe(true);
  });

  it("rolls back status/history/outbox/HLC for failures in either history or outbox", async () => {
    const task = await commands.createTask({ title: "Atomic" });
    for (const table of [db.activity_completions, db.sync_queue]) {
      const before = await snapshot();
      const fail = () => { throw new DOMException("Injected", "QuotaExceededError"); };
      table.hook("creating", fail);
      await expect(commands.completeTask(task.id)).rejects.toThrow();
      table.hook("creating").unsubscribe(fail);
      expect(await snapshot()).toEqual(before);
    }
  });

  it("keeps no-op status commands idempotent and rejects tombstone/archive/wrong device", async () => {
    const project = await commands.create("project", { title: "Archive" });
    const task = await commands.createTask({ title: "Task", project_id: project.id });
    const before = await snapshot();
    await commands.reopenTask(task.id);
    expect(await snapshot()).toEqual(before);
    await expect(new LocalCommands(db, newId()).reopenTask(task.id)).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
    await commands.update("project", project.id, { archived_at: new Date(now).toISOString() });
    await expect(commands.completeTask(task.id)).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
    const section = await commands.create("section", { title: "Blocked", project_id: (await commands.create("project", { title: "Sections" })).id });
    await commands.update("project", section.project_id, { archived_at: new Date(now).toISOString() });
    const archived = await snapshot();
    await expect(commands.deleteTask(task.id)).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
    await expect(commands.delete("section", section.id)).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
    expect(await snapshot()).toEqual(archived);
    await commands.moveTask(task.id, { project_id: null, section_id: null, parent_task_id: null });
    await commands.deleteTask(task.id);
    await expect(commands.reopenTask(task.id)).rejects.toMatchObject({ code: "DELETED" });
  });

  it("editor changes placement/fields/status atomically; stale snapshot or final failure changes nothing", async () => {
    const task = await commands.createTask({ title: "Original" });
    const project = await commands.create("project", { title: "Target" });
    const before = await snapshot();
    const fail = () => { throw new Error("History failed"); };
    db.activity_completions.hook("creating", fail);
    const input = { expected: task, patch: { title: "Changed", difficulty: "hard" }, placement: { project_id: project.id, section_id: null, parent_task_id: null }, status: "completed" };
    await expect(commands.saveTask(task.id, input)).rejects.toThrow("History failed");
    db.activity_completions.hook("creating").unsubscribe(fail);
    expect(await snapshot()).toEqual(before);
    const saved = await commands.saveTask(task.id, input);
    expect(saved).toMatchObject({ title: "Changed", project_id: project.id, status: "completed" });
    expect((await db.activity_completions.toArray())[0]?.difficulty_snapshot).toBe("hard");
    const committed = await snapshot();
    await expect(commands.saveTask(task.id, input)).rejects.toMatchObject({ code: "STALE_EDIT" });
    expect(await snapshot()).toEqual(committed);
  });

  it("creates explicit tags and task atomically, dedupes case, no silent truncation", async () => {
    await Promise.all([commands.quickAdd({ task: { title: "One" }, tag_titles: [" Focus ", "focus"] }), commands.quickAdd({ task: { title: "Two" }, tag_titles: ["FOCUS"] })]);
    expect(await db.tags.count()).toBe(1);
    expect((await db.tasks.toArray()).map((task) => task.tag_ids)).toEqual([(await db.tags.toArray()).map((tag) => tag.id), (await db.tags.toArray()).map((tag) => tag.id)]);
    const before = await snapshot();
    await expect(commands.quickAdd({ task: { title: "Invalid", due_date: "2026-11-30", due_at: "2026-11-30T12:00:00Z" }, tag_titles: ["Must roll back"] })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it("migrates actual v1 entities/outbox/shadows/meta without modifying payloads or IDs", async () => {
    const project = await commands.create("project", { title: "Released project" });
    const section = await commands.create("section", { title: "Released section", project_id: project.id });
    const tag = await commands.create("tag", { title: "Released tag" });
    const task = await commands.createTask({ title: "Released data", project_id: project.id, section_id: section.id, tag_ids: [tag.id] });
    const [entry] = await db.sync_queue.toArray();
    await db.sync_queue.update(entry!.id, { state: "sending", attempts: 2 });
    await db.entity_shadows.add({ entity_type: "task", entity_id: task.id, server_payload: task, sync_version: "98765432109876543210" });
    await db.sync_meta.update(db.workspaceId, { last_pull_cursor: "98765432109876543210", server_time_offset_ms: 42, last_successful_sync_at: new Date(now).toISOString() });
    const before = await snapshot();
    const records: Record<string, Record<string, unknown>[]> = Object.fromEntries(await Promise.all(Object.keys(workspaceStoresV1).map(async (name) => [name, await db.table(name).toArray()] as const)));
    const id = db.workspaceId;
    await db.delete(); // Isolated test only: recreate a genuine previous schema.
    const old = new Dexie(`questlog::${id}`);
    const frozenV1 = {
      projects: "&id, sort_key, archived_at, updated_at",
      sections: "&id, project_id, [project_id+sort_key], updated_at",
      tasks: "&id, project_id, section_id, parent_task_id, status, scheduled_date, due_date, due_at, [status+scheduled_date], [project_id+status], [parent_task_id+sort_key], *tag_ids, updated_at",
      tags: "&id, title, updated_at",
      sync_queue: "&id, entity_id, [state+created_at], next_retry_at",
      entity_shadows: "&[entity_type+entity_id]",
      sync_meta: "&workspace_id",
    };
    expect(workspaceStoresV1).toEqual(frozenV1);
    old.version(1).stores(frozenV1);
    await old.open();
    for (const [name, rows] of Object.entries(records)) await old.table(name).bulkAdd(name === "sync_meta" ? rows.map((row) => ({ ...row, schema_version: 1 })) : rows);
    old.close(); db = new WorkspaceDatabase(id);
    await initializeWorkspace(db, device);
    expect(await snapshot()).toEqual(before);
    expect(db.verno).toBe(7);
  });
});
