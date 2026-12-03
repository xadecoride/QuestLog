import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeWorkspace } from "./bootstrap";
import { WorkspaceDatabase } from "./database";
import { createWorkspaceReader } from "./read-workspace";
import { LocalCommands } from "../application/commands";
import { newId } from "../domain/ids";

let db: WorkspaceDatabase, commands: LocalCommands;
beforeEach(async () => { db = new WorkspaceDatabase(`local:${newId()}`); const device = newId(); await initializeWorkspace(db, device); commands = new LocalCommands(db, device); });
afterEach(async () => { await db.delete(); });
describe("reactive snapshot validation and read-error preservation", () => {
  it("retains only the last checked snapshot during corrupt reads, never repairs records/outbox", async () => {
    const task = await commands.createTask({ title: "Kept" });
    const read = createWorkspaceReader(db);
    const before = await read();
    const queue = await db.sync_queue.toArray();
    await db.tasks.update(task.id, { timezone: "Invalid/Zone" });
    const error = await read();
    expect(error.error).toBeTruthy(); expect(error.data).toBe(before.data);
    expect((await db.tasks.get(task.id))?.timezone).toBe("Invalid/Zone");
    expect(await db.sync_queue.toArray()).toEqual(queue);
    await db.tasks.put(task); // Repair the injected fixture only, not application recovery.
    expect(await read()).toEqual(before);
  });
  it("fails closed on foreign workspace with no successful snapshot", async () => {
    const task = await commands.createTask({ title: "Foreign" });
    await db.tasks.update(task.id, { workspace_id: `local:${newId()}` });
    const result = await createWorkspaceReader(db)();
    expect(result.error).toMatchObject({ code: "WORKSPACE_MISMATCH" }); expect(result.data).toBeNull();
  });
});
