import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalRegistry, WorkspaceDatabase } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { newId } from "../domain/ids";
import { LocalCommands } from "../application/commands";
import { saveRoot } from "../auth/credentials";
import { deriveRoot } from "../auth/crypto";
import { bindSync, freezeBatch, runSync } from "./client";
import { SyncTransport } from "./transport";
import type { LocalIdentity } from "../domain/contracts";

vi.mock("../auth/bootstrap", () => ({ bootstrapRoot: vi.fn(async () => undefined), permitsAuthOrigin: () => true }));
let db: WorkspaceDatabase, identity: LocalIdentity, commands: LocalCommands, server: string;
const root = "A".repeat(43), now = new Date().toISOString();
beforeEach(async () => {
  identity = { slot: "active", workspace_id: `local:${newId()}`, device_id: newId(), created_at: now };
  db = new WorkspaceDatabase(identity.workspace_id); await initializeWorkspace(db, identity.device_id); commands = new LocalCommands(db, identity.device_id);
  const registry = new LocalRegistry(); await registry.workspaces.put(identity); registry.close();
  await saveRoot(identity.workspace_id, root); server = (await deriveRoot(root)).workspaceId;
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, _options: unknown, callback: (lock: object | null) => unknown) => callback({}) } });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await db.delete(); await Dexie.delete("questlog::local-registry"); await Dexie.delete("questlog::credentials"); });
it("explicit binding only writes control; lock denial and absent API perform no network", async () => {
  await commands.createTask({ title: "Local" });
  const before = await db.sync_queue.toArray(), meta = await db.sync_meta.toArray();
  await bindSync(db, identity, server); expect(await db.sync_queue.toArray()).toEqual(before); expect(await db.sync_meta.toArray()).toEqual(meta);
  const push = vi.spyOn(SyncTransport.prototype, "push"), pull = vi.spyOn(SyncTransport.prototype, "pull");
  vi.stubGlobal("navigator", { locks: { request: async (_n: string, _o: unknown, cb: (lock: null) => unknown) => cb(null) } });
  await expect(runSync(db, identity)).rejects.toThrow("SYNC_BUSY");
  vi.stubGlobal("navigator", {}); await expect(runSync(db, identity)).rejects.toThrow("LOCKS_UNSUPPORTED");
  expect(push).not.toHaveBeenCalled(); expect(pull).not.toHaveBeenCalled();
});
it("crash sending is recovered only under runner lock, frozen ID/payload reused after network failure", async () => {
  await bindSync(db, identity, server); await commands.createTask({ title: "Frozen" }); const frozen = await freezeBatch(db, identity.device_id, server);
  vi.spyOn(SyncTransport.prototype, "pull").mockResolvedValue({ workspace_id: server, protocol_version: 1, server_time: now, transactions: [], next_cursor: "0", has_more: false });
  const push = vi.spyOn(SyncTransport.prototype, "push").mockRejectedValue(new Error("NETWORK_ERROR"));
  await expect(runSync(db, identity)).rejects.toThrow("NETWORK_ERROR"); expect(push.mock.calls[0]![1]).toEqual(frozen);
  const entry = (await db.sync_queue.toArray())[0]!; expect(entry).toMatchObject({ id: frozen[0]!.mutation_id, attempts: 2, state: "retry", last_error_code: "NETWORK_RETRY" }); expect(Date.parse(entry.next_retry_at!)).toBeGreaterThan(Date.now());
  expect(await db.sync_receipts.count()).toBe(0); expect((await db.sync_requests.toArray())[0]!.mutation).toEqual(frozen[0]);
});
it("expired cursor fetches full snapshot then pulls after watermark without losing local queue", async () => {
  await bindSync(db, identity, server); await commands.createTask({ title: "Pending" }); const queue = await db.sync_queue.toArray();
  const pull = vi.spyOn(SyncTransport.prototype, "pull").mockRejectedValueOnce(new Error("FULL_RESYNC_REQUIRED")).mockResolvedValue({ workspace_id: server, protocol_version: 1, server_time: now, transactions: [], next_cursor: "7", has_more: false });
  const snapshot = vi.spyOn(SyncTransport.prototype, "snapshot").mockResolvedValue({ workspace_id: server, protocol_version: 1, server_time: now, watermark: "7", changes: [] });
  vi.spyOn(SyncTransport.prototype, "push").mockRejectedValue(new Error("NETWORK_ERROR"));
  await expect(runSync(db, identity)).rejects.toThrow("NETWORK_ERROR"); expect(snapshot).toHaveBeenCalledOnce(); expect(pull.mock.calls[1]![1]).toBe("7");
  expect((await db.sync_queue.toArray())[0]!.payload).toEqual(queue[0]!.payload); expect((await db.tasks.toArray())[0]!.title).toBe("Pending"); expect((await db.sync_meta.toArray())[0]!.last_pull_cursor).toBe("7");
});
it("cancel after successful server response never drops frozen queue or acknowledges it", async () => {
  await bindSync(db, identity, server); await commands.createTask({ title: "Cancel" }); const abort = new AbortController();
  vi.spyOn(SyncTransport.prototype, "pull").mockResolvedValue({ workspace_id: server, protocol_version: 1, server_time: now, transactions: [], next_cursor: "0", has_more: false });
  vi.spyOn(SyncTransport.prototype, "push").mockImplementation(async (_device, mutations) => { abort.abort(); return { workspace_id: server, protocol_version: 1, server_time: now, results: mutations.map((m) => ({ mutation_id: m.mutation_id, status: "applied", committed_revision: "1", error_code: null })) }; });
  await expect(runSync(db, identity, abort.signal)).rejects.toThrow("CANCELLED"); expect(await db.sync_receipts.count()).toBe(0); expect(await db.sync_requests.count()).toBe(1); expect((await db.sync_queue.toArray())[0]!.state).toBe("retry");
});
it("oversized mutation is blocked durably without starving unrelated entities", async () => {
  await bindSync(db, identity, server); const task = await commands.createTask({ title: "Large", description_md: "界".repeat(20_000) });
  await commands.updateTask(task.id, { description_md: "界".repeat(20_000) + "" });
  // JSON escapes take six UTF8 bytes each while the entity string is within the 20k contract.
  await commands.updateTask(task.id, { description_md: "\u0001".repeat(20_000) });
  const other = await commands.createTask({ title: "Other" }); const sent = await freezeBatch(db, identity.device_id, server);
  expect(sent.some((m) => m.entity_id === other.id)).toBe(true); expect((await db.sync_queue.toArray()).filter((q) => q.state === "blocked").map((q) => q.last_error_code)).toContain("MUTATION_TOO_LARGE");
});
