import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { LocalRegistry, WorkspaceDatabase, workspaceStoresV2 } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { LocalCommands } from "../application/commands";
import { exportLocalBackup, readBackupTables, restoreLocalBackup } from "../application/backup";
import { newId } from "../domain/ids";
import type { LocalIdentity, Task } from "../domain/contracts";
import { canonicalJson, mutationSchema, pushSchema, receiptSchema, wireMutation } from "./protocol";
import { applyPull, freezeBatch, saveReceipts, syncSummary } from "./client";
import { validateBackup } from "../backup/format";

let db: WorkspaceDatabase, commands: LocalCommands, identity: LocalIdentity;
const server = "a".repeat(64), now = "2026-11-25T12:00:00Z";
beforeEach(async () => {
  identity = { slot: "active", workspace_id: `local:${newId()}`, device_id: newId(), created_at: now };
  db = new WorkspaceDatabase(identity.workspace_id); await initializeWorkspace(db, identity.device_id);
  const registry = new LocalRegistry(); await registry.workspaces.put(identity); registry.close();
  commands = new LocalCommands(db, identity.device_id);
  await db.sync_control.put({ slot: "active", enabled: true, server_workspace_id: server, last_error_code: null, last_run_at: null });
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); await Dexie.delete("questlog::local-registry"); });
const response = (results: unknown[]) => ({ workspace_id: server, protocol_version: 1, server_time: now, results });
const changes = (task: Task, revision: string) => [{ entity_type: "task", entity_id: task.id, payload: { ...task, workspace_id: server, sync_version: revision } }];
const pull = (task: Task, revision: string) => ({ workspace_id: server, protocol_version: 1, server_time: now, transactions: [{ revision, changes: changes(task, revision) }], next_cursor: revision, has_more: false });
async function acknowledge(task: Task) {
  const sent = await freezeBatch(db, identity.device_id, server);
  await saveReceipts(db, sent, response(sent.map((m) => ({ mutation_id: m.mutation_id, status: "applied", committed_revision: "1", error_code: null }))));
  await applyPull(db, pull(task, "1"));
}
it("public Go/TS fixture and canonical SHA256 agree; strict receipt/identity/limits", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../../fixtures/sync-v1.json", import.meta.url), "utf8"));
  const request = pushSchema.parse(fixture);
  expect(createHash("sha256").update(canonicalJson(request.mutations[0])).digest("hex")).toBe("a406a0ed4e2399c660f76796ee5aeef73b3b06366b9b4d6c20571eec9bf03f28");
  expect(() => pushSchema.parse({ ...fixture, mutations: [fixture.mutations[0], fixture.mutations[0]] })).toThrow();
  expect(() => mutationSchema.parse({ ...request.mutations[0], base_sync_version: "9223372036854775808" })).toThrow();
  expect(() => mutationSchema.parse({ ...request.mutations[0], payload: {} })).toThrow();
  expect(() => receiptSchema.parse({ mutation_id: newId(), status: "duplicate", committed_revision: "0", error_code: null })).toThrow();
  expect(() => mutationSchema.parse({ ...request.mutations[0], payload: { entity: { ...fixture.mutations[0].payload.entity, status: "completed", completed_at: now } } })).toThrow();
});
it("frozen IDs/payload survive reload/retry and accepted outbox is retained, not overlaid", async () => {
  const task = await commands.createTask({ title: "Original" });
  const sent = await freezeBatch(db, identity.device_id, server);
  expect(sent[0]!.payload.entity).toMatchObject({ workspace_id: server });
  db.close(); db = new WorkspaceDatabase(identity.workspace_id);
  expect(await freezeBatch(db, identity.device_id, server)).toEqual(sent);
  await saveReceipts(db, sent, response([{ mutation_id: sent[0]!.mutation_id, status: "duplicate", committed_revision: "1", error_code: null }]));
  expect((await syncSummary(db)).pending).toBe(1);
  await applyPull(db, pull({ ...task, title: "Authoritative" }, "1"));
  expect((await db.tasks.get(task.id))?.title).toBe("Authoritative");
  expect(await db.sync_queue.count()).toBe(1); expect(await freezeBatch(db, identity.device_id, server)).toEqual([]);
  expect((await syncSummary(db)).pending).toBe(0);
});
it("concurrent local edits during pull and unsupported history/status are preserved", async () => {
  const task = await commands.createTask({ title: "A" }); await acknowledge(task);
  await commands.updateTask(task.id, { title: "Pending local title" }); await commands.completeTask(task.id);
  const legacy = (await db.sync_queue.toArray()).find((q) => q.operation === "task.complete")!;
  await db.sync_queue.put({ ...legacy, payload: { task_id: task.id, occurrence_key: null, completed_at: legacy.payload.completed_at } });
  await db.completion_estimates.clear();
  const before = await db.activity_completions.toArray();
  const sent = await freezeBatch(db, identity.device_id, server);
  const status = sent.find((m) => m.operation === "task.complete")!;
  await saveReceipts(db, [status], response([{ mutation_id: status.mutation_id, status: "rejected", committed_revision: "0", error_code: "OPERATION_NOT_SUPPORTED" }]));
  await applyPull(db, pull({ ...task, title: "Remote title", priority: "high" }, "2"));
  expect(await db.tasks.get(task.id)).toMatchObject({ title: "Pending local title", status: "completed", priority: "high", sync_version: "2" });
  expect(await db.activity_completions.toArray()).toEqual(before);
  expect((await syncSummary(db)).blocked).toHaveLength(1);
  expect((await freezeBatch(db, identity.device_id, server)).some((m) => m.mutation_id === status.mutation_id)).toBe(false);
});
it("cursor/shadow/entities rollback together on malformed page, graph conflict and storage failure", async () => {
  const task = await commands.createTask({ title: "Saved" }); await acknowledge(task);
  const before = await readBackupTables(db);
  await expect(applyPull(db, pull(task, "3"))).rejects.toThrow("INVALID_RESPONSE");
  expect(await readBackupTables(db)).toEqual(before);
  const parent = await commands.createTask({ title: "Parent" }); await commands.createTask({ title: "Child", parent_task_id: parent.id });
  const local = await readBackupTables(db);
  await expect(applyPull(db, pull({ ...parent, parent_task_id: task.id }, "2"))).rejects.toThrow("SYNC_CONFLICT");
  expect(await readBackupTables(db)).toEqual(local);
  const original = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
    if (this.name === "sync_meta") throw new DOMException("Injected quota", "QuotaExceededError");
    return original.apply(this, args);
  });
  await expect(applyPull(db, pull(task, "2"))).rejects.toThrow("Injected quota");
  expect(await readBackupTables(db)).toEqual(local);
});
it("server tombstone is stronger than pending patch; snapshot retains pending subjects/history/outbox", async () => {
  const task = await commands.createTask({ title: "Saved" }); await acknowledge(task);
  await commands.updateTask(task.id, { title: "Offline edit" }); await commands.completeTask(task.id);
  const history = await db.activity_completions.toArray(), queue = await db.sync_queue.toArray();
  await applyPull(db, { workspace_id: server, protocol_version: 1, server_time: now, watermark: "5", changes: changes({ ...task, deleted_at: now }, "5") }, true);
  expect(await db.tasks.get(task.id)).toMatchObject({ deleted_at: now, title: "Offline edit", status: "open" });
  expect(await db.activity_completions.toArray()).toEqual(history); expect(await db.sync_queue.toArray()).toEqual(queue);
  await expect(applyPull(db, { workspace_id: server, protocol_version: 1, server_time: now, watermark: "4", changes: [] }, true)).rejects.toThrow("INVALID_RESPONSE");
});
it("only exact receipts are accepted; terminal result cannot be overwritten", async () => {
  await commands.createTask({ title: "A" }); const sent = await freezeBatch(db, identity.device_id, server);
  await expect(saveReceipts(db, sent, response([{ mutation_id: newId(), status: "applied", committed_revision: "1", error_code: null }]))).rejects.toThrow("INVALID_RESPONSE");
  expect(await db.sync_receipts.count()).toBe(0);
  await saveReceipts(db, sent, response([{ mutation_id: sent[0]!.mutation_id, status: "rejected", committed_revision: "0", error_code: "INVALID_ENTITY" }]));
  const before = await readBackupTables(db);
  await expect(saveReceipts(db, sent, response([{ mutation_id: sent[0]!.mutation_id, status: "applied", committed_revision: "1", error_code: null }]))).rejects.toThrow("INVALID_RESPONSE");
  expect(await readBackupTables(db)).toEqual(before);
});
it("delayed predecessor prevents overtaking while other entity can progress", async () => {
  const task = await commands.createTask({ title: "A" }); await commands.updateTask(task.id, { title: "B" });
  const first = (await db.sync_queue.toArray()).find((q) => q.operation === "entity.create")!;
  await db.sync_queue.put({ ...first, state: "retry", next_retry_at: new Date(Date.now() + 60_000).toISOString() });
  const other = await commands.createTask({ title: "Other" });
  const sent = await freezeBatch(db, identity.device_id, server);
  expect(sent.map((m) => m.entity_id)).toEqual([other.id]);
});
it("bound backup v3 round trip retains frozen requests/receipts/status/history/estimates and rejects mismatches", async () => {
  const task = await commands.createTask({ title: "A" }); await acknowledge(task); await commands.completeTask(task.id); await freezeBatch(db, identity.device_id, server);
  const backup = await exportLocalBackup(db, identity); expect(backup.format_version).toBe(3);
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, entity_shadows: backup.tables.entity_shadows.map((s) => ({ ...s, server_payload: { ...(s.server_payload as object), sync_version: "2" } })) } })).toThrow();
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, sync_queue: backup.tables.sync_queue.map((q) => ({ ...q, state: "sending" })) } })).toThrow();
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, sync_requests: backup.tables.sync_requests!.map((r) => ({ ...r, mutation: { ...r.mutation, updated_at: now } })) } })).toThrow();
  const before = canonicalJson(backup.tables); await db.delete(); db = new WorkspaceDatabase(identity.workspace_id);
  await restoreLocalBackup(backup, identity); expect(canonicalJson(await readBackupTables(db))).toBe(before);
  await restoreLocalBackup(backup, identity); expect(canonicalJson(await readBackupTables(db))).toBe(before);
});
it("released v2 nonempty migration adds only empty technical tables", async () => {
  const task = await commands.createTask({ title: "Persist" }); await commands.completeTask(task.id);
  const tables = await readBackupTables(db); await db.delete();
  const old = new Dexie(`questlog::${identity.workspace_id}`); old.version(2).stores(workspaceStoresV2); await old.open();
  for (const name of Object.keys(workspaceStoresV2)) await old.table(name).bulkPut(tables[name as keyof typeof tables]!);
  old.close(); db = new WorkspaceDatabase(identity.workspace_id); await initializeWorkspace(db, identity.device_id);
  const upgraded = await readBackupTables(db);
  for (const name of Object.keys(workspaceStoresV2)) expect(upgraded[name as keyof typeof upgraded]).toEqual(tables[name as keyof typeof tables]);
  expect(db.verno).toBe(7); expect(await db.sync_control.count()).toBe(0); expect(await db.sync_requests.count()).toBe(0); expect(await db.sync_receipts.count()).toBe(0);
  expect(await db.completion_estimates.count()).toBe(0); expect(await db.economy_ledger.count()).toBe(0);
  const entry = (await db.sync_queue.toArray())[0]!; expect(wireMutation(entry, server).mutation_id).toBe(entry.id);
});
it("reconciles the frozen local schedule revision with its authoritative sync_version", async () => {
  const habit = await commands.createHabit({ title: "Утренняя зарядка", active_from: "2026-11-20", recurrence: { dtstart_local: "2026-11-20T07:30:00", tzid: "UTC", rrule: "FREQ=DAILY" } });
  const revision = (await db.schedule_revisions.toArray())[0]!;
  expect(revision.sync_version).toBe("0");
  const snapshot = (changes: unknown[], watermark: string) => ({ workspace_id: server, protocol_version: 1, server_time: now, watermark, changes });
  await applyPull(db, snapshot([
    { entity_type: "habit", entity_id: habit.id, payload: { ...habit, workspace_id: server, sync_version: "1" } },
    { entity_type: "schedule_revision", entity_id: revision.id, payload: { ...revision, workspace_id: server, sync_version: "1" } },
  ], "1"), true);
  expect((await db.schedule_revisions.get(revision.id))?.sync_version).toBe("1");
  expect((await db.habits.get(habit.id))?.sync_version).toBe("1");
});
it("rejects a divergent authoritative revision and a dangling occurrence atomically", async () => {
  const habit = await commands.createHabit({ title: "Чтение", active_from: "2026-11-20", recurrence: { dtstart_local: "2026-11-20T20:00:00", tzid: "UTC", rrule: "FREQ=DAILY" } });
  const revision = (await db.schedule_revisions.toArray())[0]!;
  const before = await readBackupTables(db);
  const snapshot = (changes: unknown[]) => ({ workspace_id: server, protocol_version: 1, server_time: now, watermark: "1", changes });
  const habitChange = { entity_type: "habit", entity_id: habit.id, payload: { ...habit, workspace_id: server, sync_version: "1" } };
  // A different rule under the same owner makes the latest revision inconsistent with the owner.
  const foreign = { ...revision, id: newId(), rrule: "FREQ=WEEKLY;BYDAY=MO", effective_from: "2026-12-01T20:00:00", dtstart_local: "2026-12-01T20:00:00", workspace_id: server, sync_version: "1" };
  await expect(applyPull(db, snapshot([habitChange, { entity_type: "schedule_revision", entity_id: foreign.id, payload: foreign }]), true)).rejects.toThrow("SYNC_CONFLICT");
  expect(await readBackupTables(db)).toEqual(before);
  const occurrenceId = newId();
  const occurrence = { entity_type: "task_occurrence", entity_id: occurrenceId, payload: { id: occurrenceId, workspace_id: server, created_at: now, updated_at: now, deleted_at: null,
    sync_version: "1", updated_by_device_id: identity.device_id, task_id: habit.id, schedule_revision_id: revision.id, occurrence_key: "2026-11-21T20:00:00",
    scheduled_local_at: "2026-11-21T20:00:00", completed_at: now } };
  await expect(applyPull(db, snapshot([habitChange, occurrence]), true)).rejects.toThrow("SYNC_CONFLICT");
  expect(await readBackupTables(db)).toEqual(before);
});
