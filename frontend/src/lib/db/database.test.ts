import Dexie from "dexie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeWorkspace, bootstrapLocalWorkspace } from "./bootstrap";
import { LocalRegistry, WorkspaceDatabase, workspaceStoresV1, workspaceStoresV6, workspaceStoresV7 } from "./database";
import { newId } from "../domain/ids";

const opened: WorkspaceDatabase[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.delete();
  await Dexie.delete("questlog::local-registry");
});

describe("local bootstrap and released schema v1", () => {
  it("freezes the released v1 store declarations; future changes require v2+", () => {
    expect(workspaceStoresV1).toEqual({
      projects: "&id, sort_key, archived_at, updated_at",
      sections: "&id, project_id, [project_id+sort_key], updated_at",
      tasks: "&id, project_id, section_id, parent_task_id, status, scheduled_date, due_date, due_at, [status+scheduled_date], [project_id+status], [parent_task_id+sort_key], *tag_ids, updated_at",
      tags: "&id, title, updated_at",
      sync_queue: "&id, entity_id, [state+created_at], next_retry_at",
      entity_shadows: "&[entity_type+entity_id]",
      sync_meta: "&workspace_id",
    });
  });
  it("serializes concurrent bootstrap, persists identities and seeds no domain entities", async () => {
    const [one, two] = await Promise.all([bootstrapLocalWorkspace(), bootstrapLocalWorkspace()]);
    opened.push(one.db, two.db);
    expect(one.identity).toEqual(two.identity);
    expect(one.db.tables.map((table) => table.name).sort()).toEqual(Object.keys(workspaceStoresV7).sort());
    expect(await one.db.character_stats.count()).toBe(0);
    expect(await one.db.ui_preferences.count()).toBe(0);
    expect(await one.db.habits.count()).toBe(0);
    expect(await one.db.schedule_revisions.count()).toBe(0);
    expect(await one.db.task_occurrences.count()).toBe(0);
    expect(await one.db.habit_logs.count()).toBe(0);
    expect(await one.db.occurrence_estimates.count()).toBe(0);
    expect(await one.db.authoritative_task_occurrences.count()).toBe(0);
    expect(await one.db.authoritative_habit_logs.count()).toBe(0);
    expect(await one.db.authoritative_habit_streaks.count()).toBe(0);
    expect(await one.db.rewards.count()).toBe(0);
    expect(await one.db.inventory_purchases.count()).toBe(0);
    expect(await one.db.authoritative_purchases.count()).toBe(0);
    expect(await one.db.tasks.count()).toBe(0);
    expect(await one.db.projects.count()).toBe(0);
    expect(await one.db.sync_queue.count()).toBe(0);
    expect(await one.db.entity_shadows.count()).toBe(0);
    expect(await one.db.sync_meta.get(one.identity.workspace_id)).toMatchObject({ schema_version: 2, last_pull_cursor: "0", hlc_wall_time_ms: 0 });
    one.db.close(); two.db.close();
    const three = await bootstrapLocalWorkspace();
    opened.push(three.db);
    expect(three.identity).toEqual(one.identity);
  });

  it("upgrades released v1 to v2 without resetting cursor/HLC or v1 indexes", async () => {
    const id = `local:${newId()}`;
    const device = newId();
    const original = new Dexie(`questlog::${id}`);
    original.version(1).stores(workspaceStoresV1);
    await original.open();
    await original.table("sync_meta").add({ workspace_id: id, device_id: device, last_pull_cursor: "999999999999999999999",
      last_successful_sync_at: null, server_time_offset_ms: 0, schema_version: 1, hlc_wall_time_ms: 123, hlc_logical_counter: 2 });
    original.close();
    const db = new WorkspaceDatabase(id);
    opened.push(db);
    await initializeWorkspace(db, device);
    expect(db.verno).toBe(7);
    expect(await db.sync_requests.count()).toBe(0);
    expect(await db.sync_receipts.count()).toBe(0);
    expect(await db.sync_control.count()).toBe(0);
    expect((await db.sync_meta.get(id))?.schema_version).toBe(2);
    expect(await db.activity_completions.count()).toBe(0);
    expect((await db.sync_meta.get(id))?.last_pull_cursor).toBe("999999999999999999999");
    expect(db.tasks.schema.indexes.map((index) => index.name)).toContain("[status+scheduled_date]");
    expect(db.tasks.schema.indexes.find((index) => index.name === "tag_ids")?.multi).toBe(true);
    expect(db.entity_shadows.schema.primKey.compound).toBe(true);
  });

  it("upgrades a nonempty v6 workspace to v7 without touching released tables", async () => {
    const id = `local:${newId()}`, device = newId(), stamp = new Date().toISOString();
    const base = { workspace_id: id, created_at: stamp, updated_at: stamp, deleted_at: null, sync_version: "0", updated_by_device_id: device };
    const project = { ...base, id: newId(), title: "Работа", description: "", color: "#A1A1AA", icon: "", sort_key: "a", default_stat_id: null, archived_at: null };
    const tag = { ...base, id: newId(), title: "Дом", color: "#A1A1AA", default_stat_id: null };
    const old = new Dexie(`questlog::${id}`);
    old.version(6).stores(workspaceStoresV6); await old.open();
    await old.table("sync_meta").add({ workspace_id: id, device_id: device, last_pull_cursor: "0", last_successful_sync_at: null, server_time_offset_ms: 0, schema_version: 2, hlc_wall_time_ms: 5, hlc_logical_counter: 3 });
    await old.table("projects").add(project); await old.table("tags").add(tag);
    old.close();
    const db = new WorkspaceDatabase(id); opened.push(db);
    await initializeWorkspace(db, device);
    expect(db.verno).toBe(7);
    expect(await db.projects.get(project.id)).toEqual(project);
    expect(await db.tags.get(tag.id)).toEqual(tag);
    expect((await db.sync_meta.get(id))).toMatchObject({ schema_version: 2, hlc_wall_time_ms: 5, hlc_logical_counter: 3 });
    expect(await db.rewards.count()).toBe(0);
    expect(await db.inventory_purchases.count()).toBe(0);
    expect(await db.authoritative_purchases.count()).toBe(0);
  });

  it("does not overwrite mismatching metadata or registry corruption", async () => {
    const db = new WorkspaceDatabase(`local:${newId()}`);
    opened.push(db);
    await initializeWorkspace(db, newId());
    const before = await db.sync_meta.toArray();
    await expect(initializeWorkspace(db, newId())).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
    expect(await db.sync_meta.toArray()).toEqual(before);
    const registry = new LocalRegistry();
    await registry.workspaces.put({ slot: "active", workspace_id: "broken", device_id: newId(), created_at: new Date().toISOString() });
    registry.close();
    await expect(bootstrapLocalWorkspace()).rejects.toThrow();
    const reopened = new LocalRegistry();
    expect((await reopened.workspaces.get("active"))?.workspace_id).toBe("broken");
    reopened.close();
  });

  it("surfaces IndexedDB open failures without a fallback", async () => {
    vi.spyOn(WorkspaceDatabase.prototype, "open").mockRejectedValue(new Error("Storage denied"));
    await expect(bootstrapLocalWorkspace()).rejects.toThrow("Storage denied");
  });
});
