import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceDatabase } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { newId } from "../domain/ids";
import { balancedKeys, comparePosition, keyBetween } from "../domain/position";
import { LocalCommands } from "./commands";

let db: WorkspaceDatabase, commands: LocalCommands;
beforeEach(async () => { db = new WorkspaceDatabase(`local:${newId()}`); const device = newId(); await initializeWorkspace(db, device); commands = new LocalCommands(db, device); });
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); });
describe("fractional positions", () => {
  it("orders ASCII, handles legacy/prefix bounds and repeated insertions", () => {
    expect(comparePosition({ sort_key: "Z", id: "1" }, { sort_key: "_", id: "0" })).toBeLessThan(0);
    expect(comparePosition({ sort_key: "Z", id: "2" }, { sort_key: "Z", id: "1" })).toBeGreaterThan(0);
    for (const [lower, upper] of [[null, null], ["019af000-0000-7000-8000-000000000001", null], ["a", "b"], [null, "--a"], ["a-", "a0"]] as const) {
      const key = keyBetween(lower, upper)!; expect(key).not.toBeNull(); if (lower) expect(key > lower).toBe(true); if (upper) expect(key < upper).toBe(true);
    }
    expect(keyBetween("a", "a-")).toBeNull(); expect(keyBetween("a", "a")).toBeNull();
    let lower: string | null = null;
    for (let i = 0; i < 200; i++) { const key: string = keyBetween(lower, "z")!; expect(key > (lower ?? "")).toBe(true); expect(key < "z").toBe(true); lower = key; }
    const keys = balancedKeys(10_000); expect(new Set(keys).size).toBe(10_000); expect([...keys].sort()).toEqual(keys);
  });
  it("appends creates and reorders with atomic rebalance of ties", async () => {
    const a = await commands.createTask({ title: "A", sort_key: "a" }), b = await commands.createTask({ title: "B", sort_key: "a" });
    const c = await commands.createTask({ title: "C" }); expect(c.sort_key > "a").toBe(true);
    await expect(commands.reorderTask(c.id, { expected: c, placement: a, anchor: b, side: "before" })).rejects.toThrow();
    const placement = { project_id: null, section_id: null, parent_task_id: null };
    await commands.reorderTask(c.id, { expected: c, placement, anchor: [a, b].sort(comparePosition)[1], side: "before" });
    const ordered = (await db.tasks.toArray()).sort(comparePosition); expect(ordered[1]!.id).toBe(c.id); expect(new Set(ordered.map((t) => t.sort_key)).size).toBe(3);
    expect((await db.sync_queue.toArray()).slice(-3).every((q) => q.operation === "entity.patch")).toBe(true);
  });
  it("rejects stale source/anchor and rolls back reorder failures", async () => {
    const a = await commands.createTask({ title: "A" }), b = await commands.createTask({ title: "B" });
    const input = { expected: a, placement: { project_id: null, section_id: null, parent_task_id: null }, anchor: b, side: "after" };
    await commands.updateTask(b.id, { title: "New" }); const before = await Promise.all(db.tables.map((t) => t.toArray()));
    await expect(commands.reorderTask(a.id, input)).rejects.toThrow("STALE_EDIT"); expect(await Promise.all(db.tables.map((t) => t.toArray()))).toEqual(before);
    await commands.updateTask(a.id, { title: "Also new" }); await expect(commands.reorderTask(a.id, input)).rejects.toThrow("STALE_EDIT");
  });
  it("rolls back rebalance/outbox/HLC on failure and never patches tombstones", async () => {
    const a = await commands.createTask({ title: "A", sort_key: "a" }), b = await commands.createTask({ title: "B", sort_key: "a" }), c = await commands.createTask({ title: "C" });
    const deleted = await commands.createTask({ title: "Deleted", sort_key: "a" }); await commands.deleteTask(deleted.id);
    const placement = { project_id: null, section_id: null, parent_task_id: null }, input = { expected: c, placement, anchor: [a, b].sort(comparePosition)[1], side: "before" };
    const before = await Promise.all(db.tables.map((t) => t.toArray()));
    const add = db.sync_queue.add.bind(db.sync_queue); let calls = 0;
    vi.spyOn(db.sync_queue, "add").mockImplementation((...args) => { if (++calls === 2) throw new Error("Injected quota"); return add(...args); });
    await expect(commands.reorderTask(c.id, input)).rejects.toThrow("Injected quota"); expect(await Promise.all(db.tables.map((t) => t.toArray()))).toEqual(before);
    vi.restoreAllMocks(); await commands.reorderTask(c.id, input); expect(await db.tasks.get(deleted.id)).toEqual(before[db.tables.findIndex((t) => t.name === "tasks")]!.find((t) => t.id === deleted.id));
  });
  it("moves subtree with ordering, rejects archived/cycle targets and concurrent stale reorder", async () => {
    const project = await commands.create("project", { title: "Destination" }), section = await commands.create("section", { title: "Section", project_id: project.id });
    const parent = await commands.createTask({ title: "Parent" }); const child = await commands.createTask({ title: "Child", parent_task_id: parent.id });
    const expected = (await db.tasks.get(parent.id))!, placement = { project_id: project.id, section_id: section.id, parent_task_id: null };
    const anchor = await commands.createTask({ title: "Anchor", ...placement });
    await commands.reorderTask(parent.id, { expected, placement, anchor, side: "before" });
    expect((await db.tasks.get(child.id))?.project_id).toBe(project.id); expect((await db.tasks.get(child.id))?.section_id).toBe(section.id);
    const current = (await db.tasks.get(parent.id))!;
    await expect(commands.reorderTask(parent.id, { expected: current, placement: { ...placement, parent_task_id: child.id }, anchor: null, side: "after" })).rejects.toThrow("CYCLE");
    const results = await Promise.allSettled([commands.reorderTask(parent.id, { expected: current, placement, anchor, side: "after" }), commands.reorderTask(parent.id, { expected: current, placement, anchor, side: "after" })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await commands.update("project", project.id, { archived_at: new Date().toISOString() });
    await expect(commands.reorderTask(parent.id, { expected: (await db.tasks.get(parent.id))!, placement, anchor: null, side: "before" })).rejects.toThrow("INVALID_REFERENCE");
  });
});
