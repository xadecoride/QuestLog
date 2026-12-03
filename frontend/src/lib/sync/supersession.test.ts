import { afterEach, expect, it } from "vitest";
import { WorkspaceDatabase } from "../db/database";
import { initializeWorkspace } from "../db/bootstrap";
import { newId } from "../domain/ids";
import { LocalCommands } from "../application/commands";
import { applyPull, freezeBatch, saveReceipts } from "./client";

let db: WorkspaceDatabase;
afterEach(async () => { await db?.delete(); });
it("new confirmed field patch supersedes old rejected overlay without deleting its receipt/outbox", async () => {
  const device = newId(), server = "a".repeat(64), now = new Date().toISOString();
  db = new WorkspaceDatabase(`local:${newId()}`); await initializeWorkspace(db, device);
  await db.sync_control.put({ slot: "active", server_workspace_id: server, enabled: true, last_run_at: null, last_error_code: null });
  const commands = new LocalCommands(db, device), task = await commands.createTask({ title: "Initial" });
  const respond = (results: unknown[]) => ({ workspace_id: server, protocol_version: 1, server_time: now, results });
  const pull = (revision: string, title: string) => ({ workspace_id: server, protocol_version: 1, server_time: now, transactions: [{ revision, changes: [{ entity_type: "task", entity_id: task.id, payload: { ...task, workspace_id: server, sync_version: revision, title } }] }], next_cursor: revision, has_more: false });
  let sent = await freezeBatch(db, device, server);
  await saveReceipts(db, sent, respond([{ mutation_id: sent[0]!.mutation_id, status: "applied", committed_revision: "1", error_code: null }])); await applyPull(db, pull("1", "Initial"));
  await commands.updateTask(task.id, { title: "Rejected" }); sent = await freezeBatch(db, device, server);
  const rejected = sent[0]!.mutation_id;
  await saveReceipts(db, sent, respond([{ mutation_id: rejected, status: "rejected", committed_revision: "0", error_code: "INVALID_ENTITY" }]));
  await commands.updateTask(task.id, { title: "Corrected" }); sent = await freezeBatch(db, device, server);
  await saveReceipts(db, sent, respond([{ mutation_id: sent[0]!.mutation_id, status: "applied", committed_revision: "2", error_code: null }])); await applyPull(db, pull("2", "Corrected"));
  expect((await db.tasks.get(task.id))?.title).toBe("Corrected");
  expect((await db.sync_queue.get(rejected))?.state).toBe("blocked"); expect((await db.sync_receipts.get(rejected))?.receipt.status).toBe("rejected");
});
