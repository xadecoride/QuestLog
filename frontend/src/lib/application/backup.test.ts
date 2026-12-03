import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalRegistry, WorkspaceDatabase } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { newId } from "../domain/ids";
import type { LocalIdentity } from "../domain/contracts";
import { canonicalTables, MAX_BACKUP_BYTES, MAX_BACKUP_RECORDS, validateBackup } from "../backup/format";
import { exportLocalBackup, readBackupTables, restoreLocalBackup } from "./backup";
import { LocalCommands } from "./commands";

let db: WorkspaceDatabase, registry: LocalRegistry, identity: LocalIdentity, commands: LocalCommands;
beforeEach(async () => {
  identity = { slot: "active", workspace_id: `local:${newId()}`, device_id: newId(), created_at: new Date().toISOString() };
  registry = new LocalRegistry(); await registry.workspaces.put(identity);
  db = new WorkspaceDatabase(identity.workspace_id); await initializeWorkspace(db, identity.device_id); commands = new LocalCommands(db, identity.device_id);
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); await registry.delete(); });
it("exact round trip preserves IDs/history/tombstones/sending/HLC, repeat is idempotent", async () => {
  const parent = await commands.createTask({ title: "Parent" }); const child = await commands.createTask({ title: "Child", parent_task_id: parent.id });
  await commands.completeTask(child.id); await commands.reopenTask(child.id); await commands.deleteTask(child.id);
  await db.sync_queue.toCollection().first().then((q) => db.sync_queue.update(q!.id, { state: "sending", attempts: 1 }));
  const backup = validateBackup(await exportLocalBackup(db, identity)), original = canonicalTables(backup.tables);
  await db.delete(); db = new WorkspaceDatabase(identity.workspace_id); commands = new LocalCommands(db, identity.device_id);
  await restoreLocalBackup(backup, identity); expect(canonicalTables(await readBackupTables(db))).toBe(original);
  await restoreLocalBackup(backup, identity); expect(canonicalTables(await readBackupTables(db))).toBe(original);
  await commands.updateTask(parent.id, { title: "Concurrent" }); const before = await readBackupTables(db);
  await expect(restoreLocalBackup(backup, identity)).rejects.toThrow("BACKUP_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
});
it("rejects malformed/unknown fields, FK/duplicate/history and unsupported server data", async () => {
  const task = await commands.createTask({ title: "A" }); const backup = await exportLocalBackup(db, identity);
  expect(() => validateBackup({ ...backup, api_key: "not accepted" })).toThrow();
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, tasks: [task, task] } })).toThrow("BACKUP_DUPLICATE");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, tasks: [{ ...task, tag_ids: [newId()] }] } })).toThrow("INVALID_REFERENCE");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, sync_meta: [{ ...backup.tables.sync_meta[0], last_pull_cursor: "1" }] } })).toThrow("BACKUP_UNSUPPORTED");
});
it("CAS fails without deleting restored or active data", async () => {
  const task = await commands.createTask({ title: "Saved" }); const backup = await exportLocalBackup(db, identity);
  await registry.workspaces.put({ ...identity, workspace_id: `local:${newId()}` });
  await expect(restoreLocalBackup(backup, identity)).rejects.toThrow("WORKSPACE_CHANGED"); expect(await db.tasks.get(task.id)).toEqual(task);
});
it("rejects damaged/nonpristine empty target meta without replacing it", async () => {
  const backup = await exportLocalBackup(db, identity);
  const original = backup.tables.sync_meta[0]!;
  for (const patch of [{ device_id: newId() }, { hlc_logical_counter: 2 }, { last_pull_cursor: "8" }, { server_time_offset_ms: 1 }, { schema_version: 7 }]) {
    await db.sync_meta.put({ ...original, ...patch } as typeof original); const before = await readBackupTables(db);
    await expect(restoreLocalBackup(backup, identity)).rejects.toThrow("BACKUP_CONFLICT"); expect(await readBackupTables(db)).toEqual(before);
  }
});
it("checks bytes/records, foreign device/base revision and missing completion command", async () => {
  const task = await commands.createTask({ title: "A" }); await commands.completeTask(task.id); const backup = await exportLocalBackup(db, identity);
  expect(() => validateBackup({ tables: { tasks: Array.from({ length: MAX_BACKUP_RECORDS + 1 }, () => ({})) } })).toThrow("BACKUP_LIMIT");
  expect(() => validateBackup({ padding: "x".repeat(MAX_BACKUP_BYTES) })).toThrow("BACKUP_LIMIT");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, tasks: backup.tables.tasks.map((t) => ({ ...t, updated_by_device_id: newId() })) } })).toThrow("WORKSPACE_MISMATCH");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, sync_queue: backup.tables.sync_queue.map((q) => ({ ...q, base_sync_version: "1" })) } })).toThrow("BACKUP_UNSUPPORTED");
  expect(() => validateBackup({ ...backup, tables: { ...backup.tables, activity_completions: backup.tables.activity_completions.map((c) => ({ ...c, command_id: newId() })) } })).toThrow("INVALID_REFERENCE");
});
it("rolls back every restored table when storage insertion fails, leaving registry unchanged", async () => {
  const task = await commands.createTask({ title: "Backup" }); await commands.completeTask(task.id);
  const backup = await exportLocalBackup(db, identity);
  await db.delete(); db = new WorkspaceDatabase(identity.workspace_id); await db.open();
  const before = await readBackupTables(db), add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) {
    if (this.name === "sync_queue") throw new DOMException("Injected quota", "QuotaExceededError");
    return add.apply(this, args);
  });
  await expect(restoreLocalBackup(backup, identity)).rejects.toThrow("Injected quota");
  expect(await readBackupTables(db)).toEqual(before); expect(await registry.workspaces.get("active")).toEqual(identity);
  vi.restoreAllMocks(); await restoreLocalBackup(backup, identity); expect(await readBackupTables(db)).toEqual(backup.tables);
});
