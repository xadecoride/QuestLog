import { liveQuery } from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeWorkspace } from "../db/bootstrap";
import { WorkspaceDatabase } from "../db/database";
import { newId } from "../domain/ids";
import { LocalCommands } from "./commands";

let db: WorkspaceDatabase;
let commands: LocalCommands;
let device: string;
let now: number;
beforeEach(async () => {
  db = new WorkspaceDatabase(`local:${newId()}`);
  device = newId(); now = Date.parse("2026-11-25T12:00:00.000Z");
  await initializeWorkspace(db, device);
  commands = new LocalCommands(db, device, () => now);
});
afterEach(async () => { await db.delete(); });

async function snapshot() {
  return { tasks: await db.tasks.toArray(), projects: await db.projects.toArray(), sections: await db.sections.toArray(),
    tags: await db.tags.toArray(), queue: await db.sync_queue.toArray(), meta: await db.sync_meta.toArray() };
}
async function expectRejectedUnchanged(run: () => Promise<unknown>, code?: string) {
  const before = await snapshot();
  if (code) await expect(run()).rejects.toMatchObject({ code });
  else await expect(run()).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
}

describe("atomic local entity commands", () => {
  it("creates a task and pending command with strict metadata in one transaction", async () => {
    const task = await commands.createTask({ title: "  Написать тесты  " });
    expect(task).toMatchObject({ title: "Написать тесты", status: "open", completed_at: null, sync_version: "0", project_id: null });
    expect(await db.tasks.get(task.id)).toEqual(task);
    const [entry] = await db.sync_queue.toArray();
    expect(entry).toMatchObject({ entity_type: "task", entity_id: task.id, operation: "entity.create", state: "pending", attempts: 0, payload: { entity: task } });
    expect(entry?.id).toBe(entry?.lww_stamp.mutation_id);
    expect(await db.entity_shadows.count()).toBe(0);
  });

  it("creates and edits project/section/tag contracts without demo fixtures", async () => {
    const project = await commands.create("project", { title: "Work" });
    const section = await commands.create("section", { title: "Next", project_id: project.id });
    const tag = await commands.create("tag", { title: "Focus" });
    const task = await commands.createTask({ title: "Task", project_id: project.id, section_id: section.id, tag_ids: [tag.id] });
    await commands.update("section", section.id, { title: "Now" });
    await commands.update("tag", tag.id, { color: "#FF5500" });
    await commands.update("project", project.id, { title: "Работа" });
    expect(task.tag_ids).toEqual([tag.id]);
    expect(await db.sync_queue.count()).toBe(7);
  });

  it("emits complete LWW field groups and preserves a large base revision", async () => {
    const task = await commands.createTask({ title: "Task", description_md: "Details" });
    await db.tasks.update(task.id, { sync_version: "900719925474099312345" });
    await commands.updateTask(task.id, { title: "New title" });
    const entry = (await db.sync_queue.toArray()).find((item) => item.operation === "entity.patch");
    expect(entry?.payload).toEqual({ patch: { title: "New title", description_md: "Details" } });
    expect(entry?.base_sync_version).toBe("900719925474099312345");
    const next = await commands.updateTask(task.id, { due_date: "2026-11-26", timezone: "Europe/Moscow" });
    expect(next.due_at).toBeNull();
    await expectRejectedUnchanged(() => commands.updateTask(task.id, { due_at: "2026-11-26T12:00:00Z" }));
    await commands.updateTask(task.id, { due_date: null, due_at: "2026-11-26T12:00:00Z" });
  });

  it("does not accept status, economy, IDs or incomplete placement patches", async () => {
    const task = await commands.createTask({ title: "Task" });
    for (const input of [{ status: "completed" }, { gold_balance: 10 }, { deleted_at: null }, { project_id: null }, { id: newId() }, {}]) {
      await expectRejectedUnchanged(() => commands.updateTask(task.id, input));
    }
    await expectRejectedUnchanged(() => commands.moveTask(task.id, { project_id: null }));
    await expectRejectedUnchanged(() => commands.createTask({ title: "Task", status: "completed" }));
  });

  it("rolls back entity, queue and HLC on a real queue insert failure", async () => {
    const fail = () => { throw new DOMException("Storage quota exceeded", "QuotaExceededError"); };
    db.sync_queue.hook("creating", fail);
    await expectRejectedUnchanged(() => commands.createTask({ title: "Must not survive" }));
    db.sync_queue.hook("creating").unsubscribe(fail);
    expect(await db.tasks.count()).toBe(0);
    await commands.createTask({ title: "Retry manually" });
    expect(await db.tasks.count()).toBe(1);
  });

  it("rolls back an existing entity edit and HLC when queue insertion fails", async () => {
    const task = await commands.createTask({ title: "Original" });
    const fail = () => { throw new Error("Injected queue failure"); };
    db.sync_queue.hook("creating", fail);
    await expectRejectedUnchanged(() => commands.updateTask(task.id, { title: "Lost edit" }));
    db.sync_queue.hook("creating").unsubscribe(fail);
  });

  it("persists task, pending outbox and HLC on close/reopen", async () => {
    const task = await commands.createTask({ title: "Persistent through reopen" });
    const before = await snapshot();
    const id = db.workspaceId;
    db.close(); db = new WorkspaceDatabase(id);
    await initializeWorkspace(db, device);
    expect(await snapshot()).toEqual(before);
    expect((await db.tasks.get(task.id))?.title).toBe(task.title);
  });

  it("serializes two database handles and remains monotonic with a backwards clock", async () => {
    const other = new WorkspaceDatabase(db.workspaceId);
    try {
      await initializeWorkspace(other, device);
      const second = new LocalCommands(other, device, () => now - 10_000);
      await Promise.all([commands.createTask({ title: "One" }), second.createTask({ title: "Two" })]);
      now -= 20_000;
      await commands.createTask({ title: "Three" });
      const entries = (await db.sync_queue.toArray()).sort((a, b) => a.lww_stamp.logical_counter - b.lww_stamp.logical_counter);
      expect(entries.map((entry) => entry.lww_stamp.logical_counter)).toEqual([0, 1, 2]);
      expect(new Set(entries.map((entry) => entry.lww_stamp.wall_time_ms)).size).toBe(1);
    } finally { other.close(); }
  });

  it("reactive queries observe committed tasks without a second state store", async () => {
    await new Promise<void>((resolve, reject) => {
      const subscription = liveQuery(() => db.tasks.toArray()).subscribe({
        next: (tasks) => { if (tasks.length === 1) { subscription.unsubscribe(); resolve(); } }, error: reject,
      });
      void commands.createTask({ title: "Observable" }).catch((error: unknown) => { subscription.unsubscribe(); reject(error); });
    });
  });
});

describe("references, tree and tombstones", () => {
  it("rejects missing/foreign workspace/deleted/archived project and wrong section references", async () => {
    await expectRejectedUnchanged(() => commands.createTask({ title: "Missing", project_id: newId() }), "NOT_FOUND");
    const project = await commands.create("project", { title: "Work" });
    const other = await commands.create("project", { title: "Home" });
    const section = await commands.create("section", { title: "Work next", project_id: project.id });
    await expectRejectedUnchanged(() => commands.createTask({ title: "Wrong section", project_id: other.id, section_id: section.id }), "INVALID_REFERENCE");
    await db.projects.update(other.id, { workspace_id: `local:${newId()}` });
    await expectRejectedUnchanged(() => commands.createTask({ title: "Foreign", project_id: other.id }), "WORKSPACE_MISMATCH");
    await commands.update("project", project.id, { archived_at: new Date(now).toISOString() });
    await expectRejectedUnchanged(() => commands.createTask({ title: "Archived", project_id: project.id }), "INVALID_REFERENCE");
    const deleted = await commands.create("project", { title: "Deleted" });
    await commands.delete("project", deleted.id);
    await expectRejectedUnchanged(() => commands.createTask({ title: "Deleted", project_id: deleted.id }), "DELETED");
  });

  it("rejects nonexistent and tombstoned tags", async () => {
    await expectRejectedUnchanged(() => commands.createTask({ title: "Missing tag", tag_ids: [newId()] }), "NOT_FOUND");
    const tag = await commands.create("tag", { title: "Tag" });
    await commands.delete("tag", tag.id);
    await expectRejectedUnchanged(() => commands.createTask({ title: "Deleted tag", tag_ids: [tag.id] }), "DELETED");
  });

  it("creates three levels, disables group reward atomically and rejects a fourth", async () => {
    const root = await commands.createTask({ title: "Root" });
    const child = await commands.createTask({ title: "Child", parent_task_id: root.id });
    const leaf = await commands.createTask({ title: "Leaf", parent_task_id: child.id });
    expect((await db.tasks.get(root.id))?.reward_mode).toBe("none");
    expect((await db.tasks.get(child.id))?.reward_mode).toBe("none");
    await expectRejectedUnchanged(() => commands.createTask({ title: "Too deep", parent_task_id: leaf.id }), "MAX_DEPTH");
    await expectRejectedUnchanged(() => commands.updateTask(root.id, { reward_mode: "normal" }), "INVALID_REFERENCE");
  });

  it("rolls back a parent reward patch together with a failed child creation", async () => {
    const root = await commands.createTask({ title: "Root" });
    const fail = () => { throw new Error("Injected task insert failure"); };
    db.tasks.hook("creating", fail);
    await expectRejectedUnchanged(() => commands.createTask({ title: "Child", parent_task_id: root.id }));
    db.tasks.hook("creating").unsubscribe(fail);
    expect((await db.tasks.get(root.id))?.reward_mode).toBe("normal");
  });

  it("moves a whole subtree and queues a full placement for each changed task", async () => {
    const project = await commands.create("project", { title: "Work" });
    const section = await commands.create("section", { title: "Next", project_id: project.id });
    const root = await commands.createTask({ title: "Root" });
    const child = await commands.createTask({ title: "Child", parent_task_id: root.id });
    const leaf = await commands.createTask({ title: "Leaf", parent_task_id: child.id });
    const count = await db.sync_queue.count();
    await commands.moveTask(root.id, { project_id: project.id, section_id: section.id, parent_task_id: null });
    expect(await db.sync_queue.count()).toBe(count + 3);
    for (const task of await db.tasks.toArray()) expect(task).toMatchObject({ project_id: project.id, section_id: section.id });
    expect((await db.tasks.get(leaf.id))?.parent_task_id).toBe(child.id);
    await expectRejectedUnchanged(() => commands.moveTask(root.id, { project_id: project.id, section_id: null, parent_task_id: leaf.id }), "CYCLE");
    const target = await commands.createTask({ title: "Target", project_id: project.id });
    await expectRejectedUnchanged(() => commands.moveTask(root.id, { project_id: project.id, section_id: null, parent_task_id: target.id }), "MAX_DEPTH");
    expect((await db.tasks.get(target.id))?.reward_mode).toBe("normal");
  });

  it("rolls back every subtree write when a later outbox insert fails", async () => {
    const root = await commands.createTask({ title: "Root" });
    await commands.createTask({ title: "Child", parent_task_id: root.id });
    const project = await commands.create("project", { title: "Project" });
    let inserts = 0;
    const fail = () => { if (++inserts === 2) throw new Error("Second queue insert failed"); };
    db.sync_queue.hook("creating", fail);
    await expectRejectedUnchanged(() => commands.moveTask(root.id, { project_id: project.id, section_id: null, parent_task_id: null }));
    db.sync_queue.hook("creating").unsubscribe(fail);
  });

  it("rejects parent project mismatch, including on move", async () => {
    const project = await commands.create("project", { title: "Work" });
    const parent = await commands.createTask({ title: "Parent", project_id: project.id });
    await expectRejectedUnchanged(() => commands.createTask({ title: "Child", parent_task_id: parent.id }), "INVALID_REFERENCE");
    const task = await commands.createTask({ title: "Task" });
    await expectRejectedUnchanged(() => commands.moveTask(task.id, { project_id: null, section_id: null, parent_task_id: parent.id }), "INVALID_REFERENCE");
  });

  it("soft-deletes and restores, with stale restore guards and no implicit resurrection", async () => {
    const task = await commands.createTask({ title: "Task" });
    const deleted = await commands.deleteTask(task.id);
    const count = await db.sync_queue.count();
    expect(deleted.deleted_at).toBe(deleted.updated_at);
    await commands.deleteTask(task.id);
    expect(await db.sync_queue.count()).toBe(count);
    await expectRejectedUnchanged(() => commands.updateTask(task.id, { title: "Resurrection" }), "DELETED");
    await expectRejectedUnchanged(() => commands.restoreTask(task.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "1" }), "STALE_RESTORE");
    const expected = { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "0" };
    expect((await commands.restoreTask(task.id, expected)).deleted_at).toBeNull();
    const again = await commands.deleteTask(task.id);
    expect(again.deleted_at).not.toBe(deleted.deleted_at);
    await expectRejectedUnchanged(() => commands.restoreTask(task.id, expected), "STALE_RESTORE");
  });

  it("revalidates references on restore", async () => {
    const project = await commands.create("project", { title: "Project" });
    const task = await commands.createTask({ title: "Task", project_id: project.id });
    const deleted = await commands.deleteTask(task.id);
    await commands.update("project", project.id, { archived_at: new Date(now).toISOString() });
    await expectRejectedUnchanged(() => commands.restoreTask(task.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "0" }), "INVALID_REFERENCE");
  });

  it("protects references including tombstoned children, without cascading or deleting queue", async () => {
    const project = await commands.create("project", { title: "Project" });
    const section = await commands.create("section", { title: "Section", project_id: project.id });
    const tag = await commands.create("tag", { title: "Tag" });
    const root = await commands.createTask({ title: "Root", project_id: project.id, section_id: section.id });
    const child = await commands.createTask({ title: "Child", project_id: project.id, parent_task_id: root.id, tag_ids: [tag.id] });
    await commands.deleteTask(child.id);
    for (const [kind, id] of [["task", root.id], ["tag", tag.id], ["section", section.id], ["project", project.id]] as const) {
      await expectRejectedUnchanged(() => commands.delete(kind, id), "HAS_REFERENCES");
    }
    await expectRejectedUnchanged(() => commands.moveTask(root.id, { project_id: null, section_id: null, parent_task_id: null }), "HAS_REFERENCES");
  });

  it("supports delete/restore for each unreferenced auxiliary entity", async () => {
    const project = await commands.create("project", { title: "Project" });
    const section = await commands.create("section", { title: "Section", project_id: project.id });
    const tag = await commands.create("tag", { title: "Tag" });
    for (const [kind, entity] of [["section", section], ["tag", tag]] as const) {
      const deleted = await commands.delete(kind, entity.id);
      const restored = await commands.restore(kind, entity.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "0" });
      expect(restored.deleted_at).toBeNull();
    }
    const unlinked = await commands.create("project", { title: "Unlinked" });
    const deleted = await commands.delete("project", unlinked.id);
    expect((await commands.restore("project", unlinked.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: "0" })).deleted_at).toBeNull();
  });

  it("checks device identity even for no-op updates/deletes", async () => {
    const task = await commands.createTask({ title: "Task" });
    const wrong = new LocalCommands(db, newId());
    await expectRejectedUnchanged(() => wrong.updateTask(task.id, { title: "Task" }), "WORKSPACE_MISMATCH");
    await commands.deleteTask(task.id);
    await expectRejectedUnchanged(() => wrong.deleteTask(task.id), "WORKSPACE_MISMATCH");
  });
});
