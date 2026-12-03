import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeWorkspace } from "../db/bootstrap";
import { WorkspaceDatabase } from "../db/database";
import { queueSchema, type QueueEntry } from "../domain/contracts";
import { newId } from "../domain/ids";
import { LocalCommands } from "./commands";
import { LocalOutbox } from "./outbox";

let db: WorkspaceDatabase;
let outbox: LocalOutbox;
let device: string;
let now: number;
let entry: QueueEntry;
beforeEach(async () => {
  db = new WorkspaceDatabase(`local:${newId()}`); device = newId(); now = Date.parse("2026-11-25T12:00:00.000Z");
  await initializeWorkspace(db, device);
  await new LocalCommands(db, device, () => now).createTask({ title: "Pending task" });
  entry = (await db.sync_queue.toArray())[0]!;
  outbox = new LocalOutbox(db, device, () => now);
});
afterEach(async () => { await db.delete(); });

describe("durable retry state, without HTTP", () => {
  it("claims atomically once, retaining ID, payload and base version", async () => {
    const claims = await Promise.allSettled([outbox.claim(entry.id), outbox.claim(entry.id)]);
    expect(claims.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const stored = await db.sync_queue.get(entry.id);
    expect(stored).toMatchObject({ state: "sending", attempts: 1, id: entry.id, payload: entry.payload, base_sync_version: entry.base_sync_version });
    expect(await db.sync_queue.count()).toBe(1);
  });

  it("waits for next_retry_at, then retries with the same mutation ID", async () => {
    await outbox.claim(entry.id);
    await outbox.retry(entry.id, "NETWORK_UNAVAILABLE", new Date(now + 5_000).toISOString());
    expect(await outbox.ready()).toEqual([]);
    await expect(outbox.claim(entry.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    now += 5_000;
    expect((await outbox.ready())[0]?.id).toBe(entry.id);
    const claimed = await outbox.claim(entry.id);
    expect(claimed).toMatchObject({ id: entry.id, attempts: 2, payload: entry.payload, last_error_code: null });
  });

  it("blocks without discarding the command; only explicit unblock resumes it", async () => {
    await outbox.claim(entry.id);
    await outbox.block(entry.id, "INVALID_DEPENDENCY");
    expect(await outbox.ready()).toEqual([]);
    expect(await outbox.recoverSending()).toBe(0);
    await expect(outbox.claim(entry.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await outbox.unblock(entry.id);
    expect((await outbox.ready())[0]).toMatchObject({ id: entry.id, state: "retry", attempts: 1, payload: entry.payload });
  });

  it("recovers interrupted sending across close/reopen with unchanged identity/payload", async () => {
    await outbox.claim(entry.id);
    const id = db.workspaceId;
    db.close(); db = new WorkspaceDatabase(id);
    await initializeWorkspace(db, device);
    outbox = new LocalOutbox(db, device, () => now);
    expect(await outbox.ready()).toEqual([]);
    expect(await outbox.recoverSending()).toBe(1);
    expect((await outbox.ready())[0]).toMatchObject({ id: entry.id, state: "retry", attempts: 1, last_error_code: "INTERRUPTED", payload: entry.payload });
    expect(await outbox.recoverSending()).toBe(0);
  });

  it("rejects invalid transitions, untrusted error details and a wrong device", async () => {
    const before = await db.sync_queue.toArray();
    await expect(outbox.retry(entry.id, "NETWORK", new Date(now).toISOString())).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(outbox.block(entry.id, "BLOCKED")).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(outbox.unblock(entry.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(outbox.claim(newId())).rejects.toMatchObject({ code: "NOT_FOUND" });
    // No raw provider messages, secret-bearing URLs or input text in last_error_code.
    expect(() => outbox.retry(entry.id, "https://host/?api_key=secret", new Date(now).toISOString())).toThrow();
    await expect(new LocalOutbox(db, newId()).claim(entry.id)).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
    await expect(new LocalOutbox(db, newId()).ready()).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
    expect(await db.sync_queue.toArray()).toEqual(before);
  });

  it("rolls back a failed transition without creating/deleting a command", async () => {
    const fail = () => { throw new Error("Injected queue update failure"); };
    db.sync_queue.hook("updating", fail);
    await expect(outbox.claim(entry.id)).rejects.toThrow("Injected queue update failure");
    db.sync_queue.hook("updating").unsubscribe(fail);
    expect(await db.sync_queue.toArray()).toEqual([entry]);
  });

  it("validates envelopes and mutation identity, not arbitrary JSON payloads", () => {
    expect(queueSchema.safeParse({ ...entry, payload: { api_key: "not allowed" } }).success).toBe(false);
    expect(queueSchema.safeParse({ ...entry, lww_stamp: { ...entry.lww_stamp, mutation_id: newId() } }).success).toBe(false);
    expect(queueSchema.safeParse({ ...entry, operation: "entity.patch", payload: { patch: { gold_balance: 10 } } }).success).toBe(false);
    expect(queueSchema.safeParse({ ...entry, operation: "entity.patch", payload: { patch: { title: "Incomplete text group" } } }).success).toBe(false);
  });

  it("returns bounded chronological snapshots, excluding blocked/sending", async () => {
    await new LocalCommands(db, device, () => now).createTask({ title: "Second" });
    expect((await outbox.ready(1)).map((item) => item.id)).toEqual([entry.id]);
    await outbox.claim(entry.id);
    expect(await outbox.ready()).toHaveLength(1);
    await expect(outbox.ready(0)).rejects.toThrow(RangeError);
    await expect(outbox.ready(201)).rejects.toThrow(RangeError);
  });

  it("uses HLC logical order rather than random UUID order at the same physical time", async () => {
    await new LocalCommands(db, device, () => now).createTask({ title: "Second" });
    const entries = await db.sync_queue.toArray();
    const second = entries.find((item) => item.id !== entry.id)!;
    // Simulate separate UUID generators across tabs by exchanging their IDs.
    await db.transaction("rw", db.sync_queue, async () => {
      await db.sync_queue.clear(); // Isolated test database only, never application cleanup.
      await db.sync_queue.bulkAdd([
        { ...entry, id: second.id, lww_stamp: { ...entry.lww_stamp, mutation_id: second.id } },
        { ...second, id: entry.id, lww_stamp: { ...second.lww_stamp, mutation_id: entry.id } },
      ]);
    });
    expect((await outbox.ready()).map((item) => item.id)).toEqual([second.id, entry.id]);
  });
});
