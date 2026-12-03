import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalRegistry, WorkspaceDatabase } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { newId } from "../domain/ids";
import type { LocalIdentity } from "../domain/contracts";
import { LocalCommands } from "./commands";
import { createWorkspaceReader } from "../db/read-workspace";
import { exportLocalBackup, readBackupTables, restoreLocalBackup } from "./backup";
import { validateBackup } from "../backup/format";

let db: WorkspaceDatabase, commands: LocalCommands, identity: LocalIdentity;
const now = "2026-11-25T12:00:00Z";
async function readWorkspaceData() {
  const result = await createWorkspaceReader(db)();
  if (result.error) throw result.error;
  return result.data!;
}
beforeEach(async () => {
  identity = { slot: "active", workspace_id: `local:${newId()}`, device_id: newId(), created_at: now };
  db = new WorkspaceDatabase(identity.workspace_id);
  await initializeWorkspace(db, identity.device_id);
  const registry = new LocalRegistry();
  await registry.workspaces.put(identity);
  registry.close();
  commands = new LocalCommands(db, identity.device_id);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete();
  await LocalRegistry.delete("questlog::local-registry");
});

it("creates the five recommended stats on explicit action and dedupes by key under lock", async () => {
  const created = await commands.createRecommendedStats();
  expect(created.map((stat) => stat.key)).toEqual(["int", "str", "wrk", "home", "social"]);
  expect(created.every((stat) => stat.xp_total === 0 && stat.deleted_at === null)).toBe(true);
  expect((await db.sync_queue.toArray()).filter((q) => q.entity_type === "character_stat" && q.operation === "entity.create")).toHaveLength(5);
  const again = await commands.createRecommendedStats();
  expect(again.map((stat) => stat.id)).toEqual(created.map((stat) => stat.id));
  expect(await db.sync_queue.count()).toBe(5);
});

it("shows explicit key conflicts, protects key/xp_total and guards referenced deletion", async () => {
  const first = await commands.create("character_stat", { title: "Интеллект", key: "int" });
  await expect(commands.create("character_stat", { title: "Ещё", key: "int" })).rejects.toMatchObject({ code: "STAT_KEY_CONFLICT" });
  for (const patch of [{ key: "dex" }, { xp_total: 5 }]) await expect(commands.update("character_stat", first.id, patch)).rejects.toThrow();
  await commands.update("character_stat", first.id, { title: "Знания", icon: "book" });
  expect((await db.character_stats.get(first.id))?.title).toBe("Знания");
  const task = await commands.createTask({ title: "Task", stat_id: first.id });
  await expect(commands.delete("character_stat", first.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  const removed = await commands.deleteTask(task.id);
  // A tombstoned owner still blocks deletion until its reference is explicitly cleared.
  await expect(commands.delete("character_stat", first.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  const project = await commands.create("project", { title: "Work", default_stat_id: first.id });
  const tag = await commands.create("tag", { title: "Focus", default_stat_id: first.id });
  await expect(commands.delete("character_stat", first.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  await commands.update("project", project.id, { default_stat_id: null });
  await commands.update("tag", tag.id, { default_stat_id: null });
  await commands.restoreTask(task.id, { expected_deleted_at: removed.deleted_at, tombstone_sync_version: "0" });
  await commands.updateTask(task.id, { stat_id: null });
  const deleted = await commands.delete("character_stat", first.id);
  await expect(commands.create("character_stat", { title: "Другой", key: "int" })).rejects.toMatchObject({ code: "STAT_KEY_CONFLICT" });
  const restored = await commands.restore("character_stat", first.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "0" });
  expect(restored.deleted_at).toBeNull();
  const holder = await commands.createTask({ title: "Holder", stat_id: first.id });
  const holderRemoved = await commands.deleteTask(holder.id);
  await expect(commands.delete("character_stat", first.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  await commands.restoreTask(holder.id, { expected_deleted_at: holderRemoved.deleted_at, tombstone_sync_version: "0" });
  await commands.updateTask(holder.id, { stat_id: null });
  const again = await commands.delete("character_stat", first.id);
  expect(again.deleted_at).not.toBeNull();
});

it("keeps task/project/tag stat references validated including tombstoned owners", async () => {
  const stat = await commands.create("character_stat", { title: "Быт", key: "home" });
  await expect(commands.createTask({ title: "Missing", stat_id: newId() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const task = await commands.createTask({ title: "Task", stat_id: stat.id });
  const removedTask = await commands.deleteTask(task.id);
  await commands.restoreTask(task.id, { expected_deleted_at: removedTask.deleted_at, tombstone_sync_version: "0" });
  await commands.updateTask(task.id, { stat_id: null });
  const holder = await commands.createTask({ title: "Holder", stat_id: stat.id });
  const removedHolder = await commands.deleteTask(holder.id);
  await expect(commands.delete("character_stat", stat.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  await commands.restoreTask(holder.id, { expected_deleted_at: removedHolder.deleted_at, tombstone_sync_version: "0" });
  await commands.updateTask(holder.id, { stat_id: null });
  const deleted = await commands.delete("character_stat", stat.id);
  await expect(commands.createTask({ title: "Deleted stat", stat_id: stat.id })).rejects.toMatchObject({ code: "DELETED" });
  await commands.restore("character_stat", stat.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "0" });
  const project = await commands.create("project", { title: "P", default_stat_id: stat.id });
  const tag = await commands.create("tag", { title: "T", default_stat_id: stat.id });
  await expect(commands.delete("character_stat", stat.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  const removedProject = await commands.delete("project", project.id);
  await expect(commands.delete("character_stat", stat.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  await commands.restore("project", project.id, { expected_deleted_at: removedProject.deleted_at, tombstone_sync_version: "0" });
  await commands.update("project", project.id, { default_stat_id: null });
  const removedTag = await commands.delete("tag", tag.id);
  await expect(commands.delete("character_stat", stat.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
  await commands.restore("tag", tag.id, { expected_deleted_at: removedTag.deleted_at, tombstone_sync_version: "0" });
  await commands.update("tag", tag.id, { default_stat_id: null });
  const finalDelete = await commands.delete("character_stat", stat.id);
  expect(finalDelete.deleted_at).not.toBeNull();
});

it("uses explicit > project > tag(min uuid) > global and snapshots stat_id in local history/estimates", async () => {
  const explicit = await commands.create("character_stat", { title: "Явная", key: "a1" });
  const projectStat = await commands.create("character_stat", { title: "Проект", key: "a2" });
  const low = await commands.create("character_stat", { title: "Низкий", key: "a3" });
  const high = await commands.create("character_stat", { title: "Высокий", key: "a4" });
  const project = await commands.create("project", { title: "Work", default_stat_id: projectStat.id });
  const tagHigh = await commands.create("tag", { title: "B", default_stat_id: high.id });
  const tagLow = await commands.create("tag", { title: "A", default_stat_id: low.id });
  const byExplicit = await commands.createTask({ title: "Explicit", stat_id: explicit.id, project_id: project.id, tag_ids: [tagHigh.id, tagLow.id] });
  await commands.completeTask(byExplicit.id);
  const explicitEstimate = (await db.completion_estimates.toArray())[0]!;
  expect(explicitEstimate.stat_id).toBe(explicit.id);
  expect((await db.activity_completions.toArray())[0]!.stat_id_snapshot).toBe(explicit.id);
  const byProject = await commands.createTask({ title: "Project", project_id: project.id, tag_ids: [tagHigh.id] });
  await commands.completeTask(byProject.id);
  expect((await db.completion_estimates.toArray()).find((e) => e.task_id === byProject.id)?.stat_id).toBe(projectStat.id);
  const byTag = await commands.createTask({ title: "Tag", tag_ids: [tagLow.id, tagHigh.id] });
  await commands.completeTask(byTag.id);
  // Ties resolve to the tag with the smallest ASCII UUID (tagHigh was created first).
  expect((await db.completion_estimates.toArray()).find((e) => e.task_id === byTag.id)?.stat_id).toBe(high.id);
  const byGlobal = await commands.createTask({ title: "Global" });
  await commands.completeTask(byGlobal.id);
  expect((await db.completion_estimates.toArray()).find((e) => e.task_id === byGlobal.id)?.stat_id ?? null).toBeNull();
  const view = (await readWorkspaceData()).economy;
  expect(view.pendingStatXp[explicit.id]).toBe(32);
  expect(view.pendingStatXp[projectStat.id]).toBe(32);
  expect(view.pendingStatXp[high.id]).toBe(32);
  expect(view.pendingStatXp[low.id]).toBeUndefined();
});

it("stores device-local preferences without outbox and keeps them out of backups while restore preserves them", async () => {
  const prefs = await commands.setUiPreferences({ show_rpg: false });
  expect(prefs).toMatchObject({ slot: "active", show_rpg: false, completion_feedback: true });
  expect((await db.sync_queue.toArray()).filter((q) => q.entity_type === "character_stat" || q.operation.startsWith("task."))).toHaveLength(0);
  const task = await commands.createTask({ title: "Task" });
  const backup = await exportLocalBackup(db, identity);
  expect("ui_preferences" in backup.tables).toBe(false);
  // Restoring an identical snapshot keeps existing device-local preferences untouched.
  await restoreLocalBackup(backup, identity);
  expect((await db.ui_preferences.get("active"))?.show_rpg).toBe(false);
  expect(await db.tasks.get(task.id)).toMatchObject({ title: "Task" });
  await db.delete();
  db = new WorkspaceDatabase(identity.workspace_id);
  await restoreLocalBackup(backup, identity);
  expect(await db.ui_preferences.count()).toBe(0);
  expect(await db.tasks.get(task.id)).toMatchObject({ title: "Task" });
});

it("exports an exact format4 backup with stat metadata/projections and rejects broken stat data", async () => {
  const stat = await commands.create("character_stat", { title: "Интеллект", key: "int" });
  const task = await commands.createTask({ title: "Task", stat_id: stat.id });
  await commands.completeTask(task.id);
  const backup = await exportLocalBackup(db, identity);
  expect(backup.format_version).toBe(4);
  expect(backup.tables.character_stats).toHaveLength(1);
  expect(backup.tables.completion_estimates![0]!.stat_id).toBe(stat.id);
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, character_stats: [{ ...backup.tables.character_stats![0]!, xp_total: 999 }] } })).toThrow("SYNC_CONFLICT");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, character_stats: [{ ...backup.tables.character_stats![0]!, key: "int" }, { ...backup.tables.character_stats![0]!, id: newId(), key: "int", xp_total: 0 }] } })).toThrow("STAT_KEY_CONFLICT");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, tasks: [{ ...backup.tables.tasks[0]!, stat_id: newId() }] } })).toThrow("INVALID_REFERENCE");
  const tables = await readBackupTables(db);
  await db.delete();
  db = new WorkspaceDatabase(identity.workspace_id);
  await restoreLocalBackup(backup, identity);
  expect(await readBackupTables(db)).toEqual(tables);
  expect((await db.character_stats.get(stat.id))?.xp_total).toBe(0);
});

it("keeps old formats exact when stats are empty and rejects stats in pre-v4 formats", async () => {
  const task = await commands.createTask({ title: "Task" });
  await commands.completeTask(task.id);
  const legacy = await exportLocalBackup(db, identity);
  expect(legacy.format_version).toBe(3);
  expect(() => validateBackup({ ...legacy, format_version: 3, tables: { ...legacy.tables, character_stats: [{ id: newId(), workspace_id: identity.workspace_id, created_at: now, updated_at: now, deleted_at: null, sync_version: "0", updated_by_device_id: identity.device_id, key: "int", title: "INT", icon: "", color: "#A1A1AA", sort_key: "a", xp_total: 0 }] } })).toThrow("BACKUP_UNSUPPORTED");
  expect(validateBackup(legacy).format_version).toBe(3);
  const unbound = { ...legacy, format_version: 1, tables: { ...legacy.tables, sync_control: undefined, sync_requests: undefined, sync_receipts: undefined, authoritative_completions: undefined, economy_ledger: undefined, characters: undefined, completion_estimates: undefined } };
  expect(validateBackup(unbound).format_version).toBe(1);
});
