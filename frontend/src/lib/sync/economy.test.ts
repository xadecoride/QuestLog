import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalRegistry, WorkspaceDatabase, workspaceStoresV3 } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { createWorkspaceReader } from "../db/read-workspace";
import { LocalCommands } from "../application/commands";
import { exportLocalBackup, readBackupTables, restoreLocalBackup } from "../application/backup";
import { validateBackup } from "../backup/format";
import { newId } from "../domain/ids";
import type { LocalIdentity, Task } from "../domain/contracts";
import type { EntityMap } from "../domain/contracts";
import { applyPull, freezeBatch, saveReceipts } from "./client";

let db: WorkspaceDatabase, commands: LocalCommands, identity: LocalIdentity;
const server = "a".repeat(64), now = "2026-11-25T12:00:00Z";
async function readWorkspaceData(database: WorkspaceDatabase) { const result = await createWorkspaceReader(database)(); if (result.error) throw result.error; return result.data!; }
beforeEach(async () => {
  identity = { slot: "active", workspace_id: `local:${newId()}`, device_id: newId(), created_at: now };
  db = new WorkspaceDatabase(identity.workspace_id); await initializeWorkspace(db, identity.device_id);
  const registry = new LocalRegistry(); await registry.workspaces.put(identity); registry.close();
  commands = new LocalCommands(db, identity.device_id);
  await db.sync_control.put({ slot: "active", enabled: true, server_workspace_id: server, last_error_code: null, last_run_at: null });
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); await Dexie.delete("questlog::local-registry"); });
function taskChange(task: Task, revision: string) { return { entity_type: "task", entity_id: task.id, payload: { ...task, workspace_id: server, sync_version: revision } }; }
function statChange(stat: EntityMap["character_stat"], revision: string) { return { entity_type: "character_stat", entity_id: stat.id, payload: { ...stat, workspace_id: server, sync_version: revision } }; }
function page(revision: string, changes: unknown[]) { return { workspace_id: server, protocol_version: 1, server_time: now, transactions: [{ revision, changes }], next_cursor: revision, has_more: false }; }
async function ack(revision: string, status = "applied") {
  const sent = await freezeBatch(db, identity.device_id, server);
  await saveReceipts(db, sent, { workspace_id: server, protocol_version: 1, server_time: now, results: sent.map((m) => ({ mutation_id: m.mutation_id, status, committed_revision: revision, error_code: null })) });
  return sent;
}
async function create() {
  const task = await commands.createTask({ title: "Lifetime task", difficulty: "medium", priority: "high" });
  await ack("1"); await applyPull(db, page("1", [taskChange(task, "1")])); return task;
}
async function economicChanges(task: Task, remote = false) {
  const estimate = (await db.completion_estimates.toArray())[0]!;
  const history = { ...(await db.activity_completions.toArray())[0]!, id: remote ? newId() : estimate.id, command_id: remote ? newId() : estimate.command_id, workspace_id: server, sync_version: "2" };
  const ledger = { id: newId(), workspace_id: server, award_key: `task:${task.id}`, event_type: "completion", source_id: history.id, xp_delta: 33, gold_delta: 11, stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1", calculation_snapshot: estimate.calculation_snapshot, created_at: history.created_at, sync_version: "2" };
  const character = { id: newId(), workspace_id: server, created_at: history.created_at, updated_at: history.created_at, deleted_at: null, updated_by_device_id: identity.device_id, sync_version: "2", display_name: "", xp_total: 33, gold_balance: 11 };
  return [taskChange({ ...task, status: "completed", completed_at: history.completed_at }, "2"), { entity_type: "activity_completion", entity_id: history.id, payload: history }, { entity_type: "economy_ledger", entity_id: ledger.id, payload: ledger }, { entity_type: "character", entity_id: character.id, payload: character }];
}
it("first local completion is atomic and unique; reopen/recomplete retains one estimate and ID", async () => {
  const task = await create(); await Promise.all([commands.completeTask(task.id), commands.completeTask(task.id)]);
  const history = await db.activity_completions.toArray(), estimates = await db.completion_estimates.toArray();
  expect(history).toHaveLength(1); expect(estimates).toHaveLength(1); expect(estimates[0]!.id).toBe(history[0]!.id);
  expect((await readWorkspaceData(db)).economy).toEqual({ confirmedXp: 0, confirmedGold: 0, pendingXp: 33, pendingGold: 11, pendingStatXp: {}, totalXp: 33, totalGold: 11 });
  await commands.reopenTask(task.id); await commands.completeTask(task.id);
  expect(await db.activity_completions.toArray()).toEqual(history); expect(await db.completion_estimates.toArray()).toEqual(estimates);
  expect((await db.sync_queue.toArray()).filter((q) => q.operation === "task.complete").every((q) => q.payload.completion_id === history[0]!.id && q.payload.economy_version === 1)).toBe(true);
});
it("receipt alone is not confirmed; atomic ledger from any winning device suppresses pending without deleting local history", async () => {
  const task = await create(); await commands.completeTask(task.id); const local = await db.activity_completions.toArray();
  await ack("2", "duplicate"); expect((await readWorkspaceData(db)).economy.pendingXp).toBe(33);
  await applyPull(db, page("2", await economicChanges(task, true)));
  const data = await readWorkspaceData(db); expect(data.economy).toEqual({ confirmedXp: 33, confirmedGold: 11, pendingXp: 0, pendingGold: 0, pendingStatXp: {}, totalXp: 33, totalGold: 11 });
  expect(data.history).toEqual(local); expect(data.authoritativeHistory[0]!.id).not.toBe(local[0]!.id); expect(await db.sync_queue.count()).toBe(2);
});
it("rejected estimate is retained but excluded; explicit new completion can make it pending again", async () => {
  const task = await create(); await commands.completeTask(task.id); const sent = await freezeBatch(db, identity.device_id, server);
  await saveReceipts(db, sent, { workspace_id: server, protocol_version: 1, server_time: now, results: sent.map((m) => ({ mutation_id: m.mutation_id, status: "rejected", committed_revision: "0", error_code: "INVALID_STATE" })) });
  expect((await readWorkspaceData(db)).economy.pendingXp).toBe(0); expect(await db.completion_estimates.count()).toBe(1);
  await commands.reopenTask(task.id); await commands.completeTask(task.id); expect((await readWorkspaceData(db)).economy.pendingXp).toBe(33);
});
it("immutable mutation, missing ledger, invalid totals and injected quota all roll back cursor/shadow/economy", async () => {
  const task = await create(); await commands.completeTask(task.id); await ack("2"); const changes = await economicChanges(task);
  const before = await readBackupTables(db), bad = structuredClone(changes); (bad[3]!.payload as { xp_total: number }).xp_total = 34;
  await expect(applyPull(db, page("2", bad))).rejects.toThrow("SYNC_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
  const original = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) { if (this.name === "economy_ledger") throw new DOMException("injected", "QuotaExceededError"); return original.apply(this, args); });
  await expect(applyPull(db, page("2", changes))).rejects.toThrow(); expect(await readBackupTables(db)).toEqual(before); vi.restoreAllMocks();
  await applyPull(db, page("2", changes)); const stored = await readBackupTables(db);
  const snapshot = { workspace_id: server, protocol_version: 1, server_time: now, watermark: "2", changes };
  await expect(applyPull(db, { ...snapshot, changes: changes.filter((c) => c.entity_type !== "economy_ledger") }, true)).rejects.toThrow("SYNC_CONFLICT");
  const altered = structuredClone(changes); (altered[1]!.payload as { command_id: string }).command_id = newId();
  await expect(applyPull(db, { ...snapshot, changes: altered }, true)).rejects.toThrow("SYNC_CONFLICT"); expect(await readBackupTables(db)).toEqual(stored);
  await applyPull(db, snapshot, true); expect(await db.economy_ledger.count()).toBe(1);
});
it("versioned status waits for previous create/patch/status batch and delayed statuses; old unsupported records are preserved", async () => {
  const task = await commands.createTask({ title: "Ordered" }); await commands.completeTask(task.id); await commands.reopenTask(task.id);
  const first = await ack("1"); expect(first.map((m) => m.operation)).toEqual(["entity.create"]);
  await applyPull(db, page("1", [taskChange(task, "1")]));
  const status = await freezeBatch(db, identity.device_id, server); expect(status.map((m) => m.operation)).toEqual(["task.complete"]);
  const q = (await db.sync_queue.get(status[0]!.mutation_id))!; await db.sync_queue.put({ ...q, state: "retry", next_retry_at: "2099-01-01T00:00:00Z" });
  expect(await freezeBatch(db, identity.device_id, server)).toEqual([]);
});
it("legacy frozen payload/history survive v3 to v4; explicit completion gets legacy_none and supersedes old overlay", async () => {
  const task = await create(); await commands.completeTask(task.id); const legacy = (await db.sync_queue.toArray()).find((q) => q.operation === "task.complete")!;
  await db.sync_queue.put({ ...legacy, payload: { task_id: task.id, occurrence_key: null, completed_at: legacy.payload.completed_at } }); await db.completion_estimates.clear();
  const sent = await freezeBatch(db, identity.device_id, server); await saveReceipts(db, sent, { workspace_id: server, protocol_version: 1, server_time: now, results: [{ mutation_id: legacy.id, status: "rejected", committed_revision: "0", error_code: "OPERATION_NOT_SUPPORTED" }] });
  const tables = await readBackupTables(db); await db.delete();
  const old = new Dexie(db.name); old.version(3).stores(workspaceStoresV3); await old.open();
  for (const name of Object.keys(workspaceStoresV3)) await old.table(name).bulkPut(tables[name as keyof typeof tables]!); old.close();
  db = new WorkspaceDatabase(identity.workspace_id); await db.open(); commands = new LocalCommands(db, identity.device_id);
  expect(db.verno).toBe(7); expect(await db.sync_requests.toArray()).toEqual(tables.sync_requests); expect(await db.activity_completions.toArray()).toEqual(tables.activity_completions);
  expect(await db.completion_estimates.count()).toBe(0); await commands.reopenTask(task.id); await ack("2"); await applyPull(db, page("2", [taskChange(task, "2")]));
  expect((await db.tasks.get(task.id))!.status).toBe("open"); expect((await db.sync_queue.get(legacy.id))!.state).toBe("blocked");
  await commands.completeTask(task.id); const newer = await freezeBatch(db, identity.device_id, server); expect(newer[0]!.payload).toMatchObject({ economy_version: 1, reward_policy: "legacy_none" });
  expect((await readWorkspaceData(db)).economy.pendingXp).toBe(0);
});
it("local and confirmed format3 backups are exact, unconverted and reject broken estimates/ledger", async () => {
  const task = await create(); await commands.completeTask(task.id); const estimate = await db.completion_estimates.toArray();
  const pending = await exportLocalBackup(db, identity); expect(pending.format_version).toBe(3);
  await ack("2"); await applyPull(db, page("2", await economicChanges(task)));
  const backup = await exportLocalBackup(db, identity), tables = await readBackupTables(db); await db.delete();
  await restoreLocalBackup(backup, identity); db = new WorkspaceDatabase(identity.workspace_id); expect(await readBackupTables(db)).toEqual(tables); expect(await db.completion_estimates.toArray()).toEqual(estimate);
  const broken = structuredClone(backup); broken.tables.completion_estimates![0]!.command_id = newId(); expect(() => validateBackup(broken)).toThrow();
  const corrupt = structuredClone(backup); corrupt.tables.characters![0]!.gold_balance = 0; expect(() => validateBackup(corrupt)).toThrow("SYNC_CONFLICT");
});
it("local-final is not simulated: unbound format3 backup contains only pending estimates", async () => {
  await db.sync_control.clear(); const task = await commands.createTask({ title: "Offline only" }); await commands.completeTask(task.id);
  const backup = await exportLocalBackup(db, identity); expect(backup.format_version).toBe(3); expect(backup.tables.characters).toEqual([]); expect(backup.tables.economy_ledger).toEqual([]);
  expect((await readWorkspaceData(db)).economy).toEqual({ confirmedXp: 0, confirmedGold: 0, pendingXp: 32, pendingGold: 11, pendingStatXp: {}, totalXp: 32, totalGold: 11 });
});
it("estimate insertion failure rolls back local status/history/outbox/HLC", async () => {
  const task = await create(), before = await readBackupTables(db); const original = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) { if (this.name === "completion_estimates") throw new DOMException("injected", "QuotaExceededError"); return original.apply(this, args); });
  await expect(commands.completeTask(task.id)).rejects.toThrow(); expect(await readBackupTables(db)).toEqual(before);
});
it("economic full-resync keeps edits and semantic status submitted while snapshot is in flight", async () => {
  const task = await create(); await commands.completeTask(task.id); const changes = await economicChanges(task, true);
  await commands.updateTask(task.id, { title: "Draft during snapshot" }); await commands.reopenTask(task.id);
  const queue = await db.sync_queue.toArray(), history = await db.activity_completions.toArray();
  await applyPull(db, { workspace_id: server, protocol_version: 1, server_time: now, watermark: "2", changes }, true);
  expect(await db.tasks.get(task.id)).toMatchObject({ title: "Draft during snapshot", status: "open", sync_version: "2" });
  expect(await db.sync_queue.toArray()).toEqual(queue); expect(await db.activity_completions.toArray()).toEqual(history);
  expect((await readWorkspaceData(db)).economy).toEqual({ confirmedXp: 33, confirmedGold: 11, pendingXp: 0, pendingGold: 0, pendingStatXp: {}, totalXp: 33, totalGold: 11 });
});
it("known history and ledger snapshots reject otherwise valid but inconsistent metadata", async () => {
  const task = await create(); await commands.completeTask(task.id); const changes = await economicChanges(task);
  (changes[1]!.payload as { priority_snapshot: string }).priority_snapshot = "critical";
  const before = await readBackupTables(db); await expect(applyPull(db, page("2", changes))).rejects.toThrow("SYNC_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
});
it("reactive reads reject broken estimate linkage without repair or deleting the last valid snapshot", async () => {
  const task = await create(); await commands.completeTask(task.id); const reader = createWorkspaceReader(db);
  const valid = await reader(); expect(valid.error).toBeNull(); expect(valid.data!.economy.pendingXp).toBe(33);
  const estimate = (await db.completion_estimates.toArray())[0]!;
  await db.completion_estimates.put({ ...estimate, command_id: newId() });
  const corrupted = await readBackupTables(db), result = await reader();
  expect(result.error).not.toBeNull(); expect(result.data).toEqual(valid.data); expect(await readBackupTables(db)).toEqual(corrupted);
});
it("authoritative stat projection is validated against ledger; corrupt or missing stat rolls back the pull", async () => {
  const stat = await commands.create("character_stat", { title: "INT", key: "int" });
  await ack("1"); await applyPull(db, page("1", [statChange(stat, "1")]));
  const task = await commands.createTask({ title: "Assigned", stat_id: stat.id });
  await ack("2"); await applyPull(db, page("2", [taskChange(task, "2")]));
  await commands.completeTask(task.id);
  const estimate = (await db.completion_estimates.toArray())[0]!;
  const xp = estimate.calculation_snapshot.xp_awarded, gold = estimate.calculation_snapshot.gold_awarded;
  const history = { ...(await db.activity_completions.toArray())[0]!, workspace_id: server, sync_version: "3" };
  const ledger = { id: newId(), workspace_id: server, award_key: `task:${task.id}`, event_type: "completion", source_id: history.id, xp_delta: xp, gold_delta: gold, stat_id: stat.id, stat_xp_delta: xp, formula_version: "rpg-v1", calculation_snapshot: estimate.calculation_snapshot, created_at: history.created_at, sync_version: "3" };
  const character = { id: newId(), workspace_id: server, created_at: history.created_at, updated_at: history.created_at, deleted_at: null, updated_by_device_id: identity.device_id, sync_version: "3", display_name: "", xp_total: xp, gold_balance: gold };
  const projection = { ...stat, workspace_id: server, sync_version: "3", xp_total: xp, updated_at: now };
  const changes = [taskChange({ ...task, status: "completed", completed_at: history.completed_at }, "3"),
    { entity_type: "activity_completion", entity_id: history.id, payload: history },
    { entity_type: "economy_ledger", entity_id: ledger.id, payload: ledger },
    { entity_type: "character", entity_id: character.id, payload: character },
    statChange(projection, "3")];
  const before = await readBackupTables(db);
  const broken = structuredClone(changes); (broken[4]!.payload as { xp_total: number }).xp_total = 0;
  await expect(applyPull(db, page("3", broken))).rejects.toThrow("SYNC_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
  const dropped = structuredClone(changes).filter((c) => c.entity_type !== "character_stat");
  await expect(applyPull(db, page("3", dropped))).rejects.toThrow("SYNC_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
  const orphan = structuredClone(changes); (orphan[0]!.payload as { stat_id: string }).stat_id = newId();
  await expect(applyPull(db, page("3", orphan))).rejects.toThrow("INVALID_REFERENCE"); expect(await readBackupTables(db)).toEqual(before);
  await applyPull(db, page("3", changes));
  expect((await readWorkspaceData(db)).economy).toEqual({ confirmedXp: xp, confirmedGold: gold, pendingXp: 0, pendingGold: 0, pendingStatXp: {}, totalXp: xp, totalGold: gold });
  expect((await db.character_stats.get(stat.id))?.xp_total).toBe(xp);
  expect((await db.character_stats.get(stat.id))?.title).toBe("INT");
});
it("rejects stat shadow key collisions and keeps local overlay edits from masking a corrupt shadow", async () => {
  const stat = await commands.create("character_stat", { title: "INT", key: "int" });
  await ack("1"); await applyPull(db, page("1", [statChange(stat, "1")]));
  const task = await commands.createTask({ title: "Assigned", stat_id: stat.id });
  await ack("2"); await applyPull(db, page("2", [taskChange(task, "2")]));
  await commands.update("character_stat", stat.id, { title: "Знания" });
  const renamed = { ...stat, title: "Знания", workspace_id: server, sync_version: "3" };
  await applyPull(db, page("3", [statChange(renamed, "3")]));
  expect((await db.character_stats.get(stat.id))?.title).toBe("Знания");
  await commands.completeTask(task.id);
  const estimate = (await db.completion_estimates.toArray())[0]!;
  const xp = estimate.calculation_snapshot.xp_awarded, gold = estimate.calculation_snapshot.gold_awarded;
  const history = { ...(await db.activity_completions.toArray())[0]!, workspace_id: server, sync_version: "4" };
  const ledger = { id: newId(), workspace_id: server, award_key: `task:${task.id}`, event_type: "completion", source_id: history.id, xp_delta: xp, gold_delta: gold, stat_id: stat.id, stat_xp_delta: xp, formula_version: "rpg-v1", calculation_snapshot: estimate.calculation_snapshot, created_at: history.created_at, sync_version: "4" };
  const character = { id: newId(), workspace_id: server, created_at: history.created_at, updated_at: history.created_at, deleted_at: null, updated_by_device_id: identity.device_id, sync_version: "4", display_name: "", xp_total: xp, gold_balance: gold };
  const corruptProjection = { ...renamed, workspace_id: server, sync_version: "4", xp_total: 99 };
  const changes = [taskChange({ ...task, status: "completed", completed_at: history.completed_at }, "4"),
    { entity_type: "activity_completion", entity_id: history.id, payload: history },
    { entity_type: "economy_ledger", entity_id: ledger.id, payload: ledger },
    { entity_type: "character", entity_id: character.id, payload: character },
    statChange(corruptProjection, "4")];
  const beforeSnapshot = await readBackupTables(db);
  await expect(applyPull(db, { workspace_id: server, protocol_version: 1, server_time: now, watermark: "4", changes }, true)).rejects.toThrow("SYNC_CONFLICT");
  expect(await readBackupTables(db)).toEqual(beforeSnapshot);
  const conflict = { ...renamed, key: "wrk", workspace_id: server, sync_version: "4" };
  const before = await readBackupTables(db);
  await expect(applyPull(db, page("4", [statChange(conflict, "4")]))).rejects.toThrow("SYNC_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
  expect((await db.character_stats.get(stat.id))?.title).toBe("Знания");
});
it("pending stat create survives a full snapshot that omits stats and stays pending", async () => {
  const stat = await commands.create("character_stat", { title: "INT", key: "int" });
  const task = await commands.createTask({ title: "Task", stat_id: stat.id });
  await commands.completeTask(task.id);
  const beforeQueue = await db.sync_queue.toArray(), beforeHistory = await db.activity_completions.toArray(), beforeEstimates = await db.completion_estimates.toArray(), beforeStat = await db.character_stats.toArray();
  await applyPull(db, { workspace_id: server, protocol_version: 1, server_time: now, watermark: "2", changes: [] }, true);
  expect(await db.sync_queue.toArray()).toEqual(beforeQueue);
  expect(await db.activity_completions.toArray()).toEqual(beforeHistory);
  expect(await db.completion_estimates.toArray()).toEqual(beforeEstimates);
  expect(await db.character_stats.toArray()).toEqual(beforeStat);
  expect((await readWorkspaceData(db)).economy.pendingStatXp[stat.id]).toBe(32);
});
