import type { WorkspaceDatabase } from "../db/database";
import { LocalRegistry } from "../db/database";
import { readRoot } from "../auth/credentials";
import { bootstrapRoot } from "../auth/bootstrap";
import { completionSchema, entitySchemas, entityShadowSchema, entityTypeSchema, habitLogSchema, habitStreakSchema, localIdentitySchema, queueSchema, scheduleRevisionSchema, syncMetaSchema, taskOccurrenceSchema, type EntityMap, type EntityType, type LocalIdentity, type QueueEntry } from "../domain/contracts";
import { authoritativePurchaseSchema, characterSchema, ledgerSchema, validateEconomy } from "../domain/economy";
import { validateShop } from "../domain/shop";
import { validateTaskTree } from "../domain/validation";
import { validateStats } from "../domain/stats";
import { validateRecurrenceGraph } from "../domain/recurrence-graph";
import { controlSchema, requestSchema, storedReceiptSchema } from "./state";
import { canonicalJson, localChange, pullResponseSchema, pushResponseSchema, snapshotResponseSchema, wireMutation, MAX_PUSH_BYTES, type Mutation, type ReadEntityType } from "./protocol";
import { SyncTransport } from "./transport";

const kinds = ["character_stat", "project", "section", "tag", "task", "habit", "reward"] as const;
function order(a: QueueEntry, b: QueueEntry) { return a.lww_stamp.wall_time_ms - b.lww_stamp.wall_time_ms || a.lww_stamp.logical_counter - b.lww_stamp.logical_counter || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }
const accepted = (status: string) => ["applied", "merged", "duplicate"].includes(status);
export async function bindSync(db: WorkspaceDatabase, identity: LocalIdentity, serverWorkspace: string) {
  localIdentitySchema.parse(identity);
  if (identity.workspace_id !== db.workspaceId) throw new Error("WORKSPACE_MISMATCH");
  const root = await readRoot(identity.workspace_id); if (!root || root.workspace_id !== serverWorkspace) throw new Error("ROOT_REQUIRED");
  await db.transaction("rw", db.sync_control, db.sync_meta, async () => {
    const meta = syncMetaSchema.parse(await db.sync_meta.get(db.workspaceId)); if (meta.device_id !== identity.device_id) throw new Error("WORKSPACE_MISMATCH");
    const current = await db.sync_control.get("active"); if (current && controlSchema.parse(current).server_workspace_id !== serverWorkspace) throw new Error("ROOT_CONFLICT");
    await db.sync_control.put(controlSchema.parse({ slot: "active", server_workspace_id: serverWorkspace, enabled: true, last_error_code: null, last_run_at: null }));
  });
}
export async function pauseSync(db: WorkspaceDatabase) {
  await db.transaction("rw", db.sync_control, async () => { const current = controlSchema.parse(await db.sync_control.get("active")); await db.sync_control.put({ ...current, enabled: false }); });
}
export async function retryDependencies(db: WorkspaceDatabase) {
  await db.transaction("rw", db.sync_queue, db.sync_receipts, async () => {
    for (const entry of await db.sync_queue.toArray()) if (entry.state === "retry" && !await db.sync_receipts.get(entry.id)) {
      await db.sync_queue.put(queueSchema.parse({ ...entry, next_retry_at: null }));
    }
  });
}
export async function syncSummary(db: WorkspaceDatabase) {
  return db.transaction("r", db.sync_queue, db.sync_receipts, db.sync_control, db.sync_meta, async () => {
    const raw = await db.sync_control.get("active"), control = raw ? controlSchema.parse(raw) : null;
    const receipts = new Map((await db.sync_receipts.toArray()).map((raw) => { const r = storedReceiptSchema.parse(raw); return [r.id, r.receipt] as const; }));
    const meta = syncMetaSchema.parse(await db.sync_meta.get(db.workspaceId));
    const pending = (await db.sync_queue.toArray()).map((raw) => queueSchema.parse(raw)).filter((entry) => {
      const receipt = receipts.get(entry.id); return !receipt || !accepted(receipt.status) || BigInt(receipt.committed_revision) > BigInt(meta.last_pull_cursor);
    });
    return { control, pending: pending.length, blocked: pending.filter((entry) => entry.state === "blocked"), meta };
  });
}
export async function freezeBatch(db: WorkspaceDatabase, device: string, server: string, now = Date.now()): Promise<Mutation[]> {
  return db.transaction("rw", db.tables, async () => {
    const meta = syncMetaSchema.parse(await db.sync_meta.get(db.workspaceId)); if (meta.device_id !== device) throw new Error("WORKSPACE_MISMATCH");
    const control = controlSchema.parse(await db.sync_control.get("active")); if (!control.enabled || control.server_workspace_id !== server) throw new Error("SYNC_PAUSED");
    const receipts = new Set((await db.sync_receipts.toArray()).map((raw) => storedReceiptSchema.parse(raw)).map((r) => r.id));
    const entries = (await db.sync_queue.toArray()).map((raw) => queueSchema.parse(raw)).sort(order), batch: Mutation[] = []; let size = 256;
    const delayed = new Set<string>();
    const delayedStatuses = new Set<string>();
    const batchedSubjects = new Set<string>();
    for (const entry of entries) {
      if (entry.workspace_id !== db.workspaceId || entry.device_id !== device) throw new Error("WORKSPACE_MISMATCH");
      if (receipts.has(entry.id)) continue;
      const subject = `${entry.entity_type}:${entry.entity_id}`, statusOperation = entry.operation.startsWith("task.") || entry.operation === "habit.complete";
      const versionedStatus = statusOperation && (entry.payload.economy_version === 1 || entry.payload.economy_version === 2);
      if (entry.state === "blocked" || entry.next_retry_at && Date.parse(entry.next_retry_at) > now || delayed.has(subject) && (!statusOperation || versionedStatus) || versionedStatus && (delayedStatuses.has(subject) || batchedSubjects.has(subject))) {
        if (!statusOperation) delayed.add(subject);
        else if (versionedStatus && entry.state !== "blocked") delayedStatuses.add(subject);
        continue;
      }
      // Recovery is legal only because the caller owns the Web Lock across this entire cycle.
      const previous = await db.sync_requests.get(entry.id);
      let mutation: Mutation;
      try { mutation = previous ? requestSchema.parse(previous).mutation : wireMutation(entry, server); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "MUTATION_TOO_LARGE") throw error;
        await db.sync_queue.put({ ...entry, state: "blocked", last_error_code: "MUTATION_TOO_LARGE" }); delayed.add(subject); continue;
      }
      const bytes = new TextEncoder().encode(JSON.stringify(mutation)).length;
      if (bytes > 65536) { await db.sync_queue.put({ ...entry, state: "blocked", last_error_code: "MUTATION_TOO_LARGE" }); delayed.add(subject); continue; }
      if (size + bytes > MAX_PUSH_BYTES || batch.length === 100) break;
      if (!previous) await db.sync_requests.add(requestSchema.parse({ id: entry.id, mutation }));
      await db.sync_queue.put(queueSchema.parse({ ...entry, state: "sending", attempts: entry.attempts + 1, next_retry_at: null, last_error_code: null }));
      batch.push(mutation); size += bytes + 1;
      batchedSubjects.add(subject);
    }
    return batch;
  });
}
export async function saveReceipts(db: WorkspaceDatabase, sent: Mutation[], input: unknown) {
  const response = pushResponseSchema.parse(input);
  const ids = new Set(sent.map((m) => m.mutation_id)); if (response.results.length !== ids.size || new Set(response.results.map((r) => r.mutation_id)).size !== ids.size || response.results.some((r) => !ids.has(r.mutation_id))) throw new Error("INVALID_RESPONSE");
  await db.transaction("rw", db.sync_queue, db.sync_requests, db.sync_receipts, db.sync_control, async () => {
    const control = controlSchema.parse(await db.sync_control.get("active")); if (response.workspace_id !== control.server_workspace_id) throw new Error("WORKSPACE_MISMATCH");
    for (const receipt of response.results) {
      const entry = queueSchema.parse(await db.sync_queue.get(receipt.mutation_id)); const request = requestSchema.parse(await db.sync_requests.get(entry.id));
      if (canonicalJson(request.mutation) !== canonicalJson(sent.find((m) => m.mutation_id === entry.id))) throw new Error("INVALID_RESPONSE");
      const existing = await db.sync_receipts.get(entry.id);
      if (existing) {
        const old = storedReceiptSchema.parse(existing).receipt;
        if (old.committed_revision !== receipt.committed_revision || old.error_code !== receipt.error_code || accepted(old.status) !== accepted(receipt.status)) throw new Error("INVALID_RESPONSE");
        continue;
      }
      if (receipt.status !== "blocked_dependency") await db.sync_receipts.put(storedReceiptSchema.parse({ id: entry.id, receipt }));
      await db.sync_queue.put({ ...entry, state: accepted(receipt.status) ? "pending" : receipt.status === "blocked_dependency" ? "retry" : "blocked", last_error_code: receipt.error_code,
        next_retry_at: receipt.status === "blocked_dependency" ? new Date(Date.now() + 5000).toISOString() : null });
    }
  });
}
type Visible = { [K in EntityType]: Map<string, EntityMap[K]> };
function checkGraph(visible: Visible) {
  const tasks = [...visible.task.values()]; validateTaskTree(tasks);
  for (const section of visible.section.values()) if (!visible.project.has(section.project_id)) throw new Error("SYNC_CONFLICT");
  for (const habit of visible.habit.values()) {
    if (habit.project_id && !visible.project.has(habit.project_id) || habit.tag_ids.some((id) => !visible.tag.has(id))) throw new Error("SYNC_CONFLICT");
    if (!habit.deleted_at && (habit.project_id && visible.project.get(habit.project_id)?.deleted_at || habit.tag_ids.some((id) => visible.tag.get(id)?.deleted_at))) throw new Error("SYNC_CONFLICT");
  }
  for (const task of tasks) {
    if (task.project_id && !visible.project.has(task.project_id) || task.section_id && visible.section.get(task.section_id)?.project_id !== task.project_id || task.tag_ids.some((id) => !visible.tag.has(id))) throw new Error("SYNC_CONFLICT");
    if (!task.deleted_at && (task.project_id && visible.project.get(task.project_id)?.deleted_at || task.section_id && visible.section.get(task.section_id)?.deleted_at || task.parent_task_id && visible.task.get(task.parent_task_id)?.deleted_at || task.tag_ids.some((id) => visible.tag.get(id)?.deleted_at))) throw new Error("SYNC_CONFLICT");
  }
}
async function rebase(db: WorkspaceDatabase, cursor: string) {
  const visible: Visible = { character_stat: new Map(), project: new Map(), section: new Map(), tag: new Map(), task: new Map(), habit: new Map(), reward: new Map() };
  for (const raw of await db.entity_shadows.toArray()) { const s = entityShadowSchema.parse(raw); const entity = entitySchemas[s.entity_type].parse(s.server_payload);
    if (entity.workspace_id !== db.workspaceId) throw new Error("WORKSPACE_MISMATCH");
    (visible[s.entity_type] as Map<string, EntityMap[EntityType]>).set(entity.id, entity);
  }
  const receipts = new Map((await db.sync_receipts.toArray()).map((raw) => { const r = storedReceiptSchema.parse(raw); return [r.id, r.receipt] as const; }));
  const entries = (await db.sync_queue.toArray()).map((raw) => queueSchema.parse(raw)).sort(order);
  const confirmedFields = new Map<string, number>();
  const fieldKey = (entry: QueueEntry, field: string) => `${entry.entity_type}:${entry.entity_id}:${field}`;
  entries.forEach((entry, index) => {
    const receipt = receipts.get(entry.id);
    if (!receipt || !accepted(receipt.status) || BigInt(receipt.committed_revision) > BigInt(cursor)) return;
    const taskStatus = entry.operation === "task.reopen" || entry.operation === "task.cancel" || entry.operation === "task.complete" && entry.payload.occurrence_key === null;
    const fields = entry.operation === "entity.patch" ? Object.keys(entry.payload.patch as object)
      : entry.operation === "entity.delete" || entry.operation === "entity.restore" ? ["deleted_at"] : taskStatus ? ["status", "completed_at"] : [];
    for (const field of fields) confirmedFields.set(fieldKey(entry, field), index);
  });
  for (const [index, entry] of entries.entries()) {
    // Purchases and freeze/redeem are command projections with their own
    // authoritative tables; they never mutate an LWW entity in place.
    if (entry.entity_type === "inventory_purchase" || entry.operation === "reward.purchase" || entry.operation === "habit.freeze" || entry.operation === "purchase.redeem") continue;
    const receipt = receipts.get(entry.id); if (receipt && accepted(receipt.status) && BigInt(receipt.committed_revision) <= BigInt(cursor)) continue;
    const map = visible[entry.entity_type] as Map<string, EntityMap[EntityType]>, current = map.get(entry.entity_id);
    let next: unknown;
    if (entry.operation === "entity.create") { if (current) continue; next = entry.payload.entity; }
    else if (!current) continue; // The pending payload remains durable for explicit dependency review.
    else if (entry.operation === "entity.patch") next = { ...current, ...Object.fromEntries(Object.entries(entry.payload.patch as object).filter(([field]) => (confirmedFields.get(fieldKey(entry, field)) ?? -1) < index)) };
    else if (entry.operation === "entity.delete") { if ((confirmedFields.get(fieldKey(entry, "deleted_at")) ?? -1) > index) continue; next = { ...current, deleted_at: entry.payload.deleted_at }; }
    else if (entry.operation === "entity.restore") { if (current.deleted_at !== entry.payload.expected_deleted_at || current.sync_version !== entry.payload.tombstone_sync_version) continue; next = { ...current, deleted_at: null }; }
    else { if (entry.operation === "habit.complete" || entry.operation === "task.complete" && entry.payload.occurrence_key !== null) continue;
      if (current.deleted_at || (confirmedFields.get(fieldKey(entry, "status")) ?? -1) > index) continue; next = { ...current, status: entry.operation === "task.complete" ? "completed" : entry.operation === "task.cancel" ? "cancelled" : "open", completed_at: entry.operation === "task.complete" ? entry.payload.completed_at : null }; }
    const entity = entitySchemas[entry.entity_type].parse(next);
    // A server tombstone is not implicitly restored by an optimistic patch.
    if (current?.deleted_at && entry.operation === "entity.patch") entity.deleted_at = current.deleted_at;
    map.set(entity.id, entity);
  }
  // Unknown local records are never discarded by a network snapshot.
  for (const kind of kinds) for (const entity of await db.entities(kind).toArray()) {
    if (!visible[kind].has(entity.id)) (visible[kind] as Map<string, EntityMap[EntityType]>).set(entity.id, entitySchemas[kind].parse(entity));
  }
  try { checkGraph(visible); }
  catch { throw new Error("SYNC_CONFLICT"); }
  for (const kind of kinds) {
    await db.entities(kind).bulkPut([...visible[kind].values()]);
  }
}
export async function applyPull(db: WorkspaceDatabase, input: unknown, full = false) {
  const parsed = full ? snapshotResponseSchema.parse(input) : pullResponseSchema.parse(input);
  await db.transaction("rw", db.tables, async () => {
    const control = controlSchema.parse(await db.sync_control.get("active")), meta = syncMetaSchema.parse(await db.sync_meta.get(db.workspaceId));
    if (parsed.workspace_id !== control.server_workspace_id) throw new Error("WORKSPACE_MISMATCH");
    let cursor = meta.last_pull_cursor;
    async function storeChange(kind: ReadEntityType, payload: unknown) {
      const entity = localChange(kind, payload, parsed.workspace_id, db.workspaceId);
      if (entityTypeSchema.safeParse(kind).success) {
        if (kind === "character_stat") {
          const stat = entitySchemas.character_stat.parse(entity), prior = await db.character_stats.get(stat.id);
          const rawShadow = await db.entity_shadows.get([kind, stat.id]);
          const shadow = rawShadow ? entitySchemas.character_stat.parse(rawShadow.server_payload) : null;
          if (prior && prior.key !== stat.key || shadow && BigInt(stat.sync_version) < BigInt(shadow.sync_version)) throw new Error("SYNC_CONFLICT");
        }
        await db.entity_shadows.put(entityShadowSchema.parse({ entity_type: kind, entity_id: entity.id, server_payload: entity, sync_version: entity.sync_version }));
      } else if (kind === "character") {
        const character = characterSchema.parse(entity), old = await db.characters.get(character.id);
        if (old && BigInt(character.sync_version) < BigInt(old.sync_version)) throw new Error("INVALID_RESPONSE");
        await db.characters.put(character);
      } else if (kind === "activity_completion") {
        const history = completionSchema.parse(entity), old = await db.authoritative_completions.get(history.id);
        if (old && canonicalJson(old) !== canonicalJson(history)) throw new Error("SYNC_CONFLICT");
        if (!old) await db.authoritative_completions.add(history);
      } else if (kind === "schedule_revision") {
        const revision = scheduleRevisionSchema.parse(entity), old = await db.schedule_revisions.get(revision.id);
        // The client freezes a local revision with sync_version "0". The server
        // returns the same immutable row with its committed revision; only that
        // technical field may differ. Any rule/owner drift is a conflict.
        if (old && (old.workspace_id !== revision.workspace_id || old.owner_type !== revision.owner_type || old.owner_id !== revision.owner_id
          || old.dtstart_local !== revision.dtstart_local || old.tzid !== revision.tzid || old.rrule !== revision.rrule
          || old.effective_from !== revision.effective_from)) throw new Error("SYNC_CONFLICT");
        await db.schedule_revisions.put(revision);
      } else if (kind === "task_occurrence") {
        const occurrence = taskOccurrenceSchema.parse(entity), old = await db.authoritative_task_occurrences.get(occurrence.id);
        if (old && canonicalJson(old) !== canonicalJson(occurrence)) throw new Error("SYNC_CONFLICT");
        if (!old) await db.authoritative_task_occurrences.add(occurrence);
      } else if (kind === "habit_log") {
        const log = habitLogSchema.parse(entity), old = await db.authoritative_habit_logs.get(log.id);
        if (old && canonicalJson(old) !== canonicalJson(log)) throw new Error("SYNC_CONFLICT");
        if (!old) await db.authoritative_habit_logs.add(log);
      } else if (kind === "habit_streak") {
        const streak = habitStreakSchema.parse(entity), old = await db.authoritative_habit_streaks.get(streak.id);
        if (old && canonicalJson(old) !== canonicalJson(streak)) throw new Error("SYNC_CONFLICT");
        if (!old) await db.authoritative_habit_streaks.add(streak);
      } else if (kind === "inventory_purchase") {
        // Purchases are command projections, never LWW entities: an immutable
        // applied row keeps its identity/price, while freeze may only lower the
        // remaining shield count.
        const purchase = authoritativePurchaseSchema.parse(entity), old = await db.authoritative_purchases.get(purchase.id);
        if (old) {
          const immutable = ["workspace_id", "reward_id", "reward_title_snapshot", "reward_kind_snapshot", "unit_price_gold", "quantity", "total_price_gold", "status", "purchased_at", "command_id", "created_at"] as const;
          if (immutable.some((field) => canonicalJson(old[field]) !== canonicalJson(purchase[field])) || purchase.remaining_quantity > old.remaining_quantity
            || old.redeemed_at !== null && old.redeemed_at !== purchase.redeemed_at || BigInt(purchase.sync_version) < BigInt(old.sync_version)) throw new Error("SYNC_CONFLICT");
        }
        await db.authoritative_purchases.put(purchase);
      } else {
        const ledger = ledgerSchema.parse(entity), old = await db.economy_ledger.get(ledger.id);
        if (old && canonicalJson(old) !== canonicalJson(ledger)) throw new Error("SYNC_CONFLICT");
        if (!old) await db.economy_ledger.add(ledger);
      }
      return entity;
    }
    if ("watermark" in parsed) {
      if (BigInt(parsed.watermark) < BigInt(cursor)) throw new Error("INVALID_RESPONSE");
      if (new Set(parsed.changes.map((c) => `${c.entity_type}:${c.entity_id}`)).size !== parsed.changes.length) throw new Error("INVALID_RESPONSE");
      const incoming = new Set(parsed.changes.map((c) => `${c.entity_type}:${c.entity_id}`));
      for (const [kind, table] of [["activity_completion", db.authoritative_completions], ["economy_ledger", db.economy_ledger], ["character", db.characters], ["task_occurrence", db.authoritative_task_occurrences], ["habit_log", db.authoritative_habit_logs], ["habit_streak", db.authoritative_habit_streaks], ["inventory_purchase", db.authoritative_purchases]] as const) for (const row of await table.toArray()) if (!incoming.has(`${kind}:${row.id}`)) throw new Error("SYNC_CONFLICT");
      for (const revision of await db.schedule_revisions.toArray()) if (revision.sync_version !== "0" && !incoming.has(`schedule_revision:${revision.id}`)) throw new Error("SYNC_CONFLICT");
      await db.entity_shadows.clear(); cursor = parsed.watermark;
      for (const change of parsed.changes) { const entity = await storeChange(change.entity_type, change.payload);
        if (BigInt(entity.sync_version) > BigInt(cursor)) throw new Error("INVALID_RESPONSE");
      }
    } else {
      for (const transaction of parsed.transactions) {
        if (BigInt(transaction.revision) !== BigInt(cursor) + 1n) throw new Error("INVALID_RESPONSE");
        if (new Set(transaction.changes.map((c) => `${c.entity_type}:${c.entity_id}`)).size !== transaction.changes.length) throw new Error("INVALID_RESPONSE");
        for (const change of transaction.changes) { const entity = await storeChange(change.entity_type, change.payload);
          if (entity.sync_version !== transaction.revision) throw new Error("INVALID_RESPONSE");
        }
        cursor = transaction.revision;
      }
      if (cursor !== parsed.next_cursor || parsed.has_more && parsed.transactions.length === 0) throw new Error("INVALID_RESPONSE");
    }
    const remoteHistory = (await db.authoritative_completions.toArray()).map((e) => completionSchema.parse(e)), ledgers = (await db.economy_ledger.toArray()).map((e) => ledgerSchema.parse(e));
    const shadows = (await db.entity_shadows.toArray()).map((raw) => entityShadowSchema.parse(raw));
    const authoritative = <K extends EntityType>(kind: K) => shadows.filter((s) => s.entity_type === kind).map((s) => entitySchemas[kind].parse(s.server_payload) as EntityMap[K]);
    validateStats(authoritative("character_stat"), ledgers, { tasks: authoritative("task"), projects: authoritative("project"), tags: authoritative("tag"), habits: authoritative("habit"), history: remoteHistory, estimates: [] });
    await rebase(db, cursor);
    validateStats(await db.character_stats.toArray(), ledgers, { tasks: await db.tasks.toArray(), projects: await db.projects.toArray(), tags: await db.tags.toArray(), habits: await db.habits.toArray(), history: [...remoteHistory, ...await db.activity_completions.toArray()], estimates: await db.completion_estimates.toArray() });
    const taskIds = new Set((await db.tasks.toArray()).map((task) => task.id)), habitIds = new Set((await db.habits.toArray()).map((habit) => habit.id));
    const knownSubject = (entry: { subject_type: string; subject_key: string }) => entry.subject_type === "task" ? taskIds.has(entry.subject_key) : entry.subject_type === "task_occurrence" ? taskIds.has(entry.subject_key.split(":")[1]!) : habitIds.has(entry.subject_key.split(":")[1]!);
    if ((await db.authoritative_completions.toArray()).some((entry) => !knownSubject(entry))) throw new Error("SYNC_CONFLICT");
    validateEconomy((await db.authoritative_completions.toArray()).map((e) => completionSchema.parse(e)), (await db.economy_ledger.toArray()).map((e) => ledgerSchema.parse(e)), (await db.characters.toArray()).map((e) => characterSchema.parse(e)), cursor, (await db.authoritative_habit_streaks.toArray()).map((e) => habitStreakSchema.parse(e)), (await db.authoritative_purchases.toArray()).map((e) => authoritativePurchaseSchema.parse(e)));
    validateShop((await db.rewards.toArray()).map((e) => entitySchemas.reward.parse(e)), (await db.inventory_purchases.toArray()), (await db.authoritative_purchases.toArray()).map((e) => authoritativePurchaseSchema.parse(e)), (await db.authoritative_habit_logs.toArray()).map((e) => habitLogSchema.parse(e)));
    await validateRecurrenceGraph(db);
    const serverTime = Date.parse(parsed.server_time), wall = Math.max(meta.hlc_wall_time_ms, serverTime);
    await db.sync_meta.put({ ...meta, last_pull_cursor: cursor, server_time_offset_ms: serverTime - Date.now(), hlc_wall_time_ms: wall,
      hlc_logical_counter: wall === meta.hlc_wall_time_ms ? meta.hlc_logical_counter : 0, last_successful_sync_at: new Date().toISOString() });
  });
}
export async function runSync(db: WorkspaceDatabase, identity: LocalIdentity, signal?: AbortSignal) {
  if (!navigator.locks) throw new Error("LOCKS_UNSUPPORTED");
  return navigator.locks.request(`questlog-sync:${db.workspaceId}`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("SYNC_BUSY");
    const registry = new LocalRegistry();
    async function guard() { if (signal?.aborted) throw new Error("CANCELLED"); const active = localIdentitySchema.parse(await registry.workspaces.get("active")); if (JSON.stringify(active) !== JSON.stringify(identity)) throw new Error("WORKSPACE_CHANGED"); const c = controlSchema.parse(await db.sync_control.get("active")); if (!c.enabled) throw new Error("SYNC_PAUSED"); return c; }
    try {
      const control = await guard(), root = await readRoot(db.workspaceId);
      if (!root || root.workspace_id !== control.server_workspace_id) throw new Error("ROOT_REQUIRED");
      const transport = new SyncTransport(root.master, root.workspace_id, signal);
      await bootstrapRoot(root.master, signal);
      // Pull first protects against an existing remote workspace; requests already
      // frozen by an interrupted send are never rewritten by this pull/rebase.
      async function pull() { for (let page = 0; page < 500; page++) { await guard(); const meta = syncMetaSchema.parse(await db.sync_meta.get(db.workspaceId));
        try { const response = await transport.pull(identity.device_id, meta.last_pull_cursor); await guard(); await applyPull(db, response); if (!response.has_more) return; }
        catch (failure) { if (!(failure instanceof Error) || failure.message !== "FULL_RESYNC_REQUIRED") throw failure; const snapshot = await transport.snapshot(identity.device_id); await guard(); await applyPull(db, snapshot, true); }
      } throw new Error("SYNC_PAGE_LIMIT"); }
      await pull();
      for (let batchNumber = 0; batchNumber < 20; batchNumber++) { await guard(); const sent = await freezeBatch(db, identity.device_id, root.workspace_id); if (!sent.length) break;
        try { const response = await transport.push(identity.device_id, sent); await guard(); await saveReceipts(db, sent, response); }
        catch (failure) { await db.transaction("rw", db.sync_queue, async () => { for (const mutation of sent) { const entry = queueSchema.parse(await db.sync_queue.get(mutation.mutation_id));
          const delay = Math.min(60_000, 1000 * 2 ** Math.min(entry.attempts, 6)) * (0.75 + Math.random() * 0.5);
          await db.sync_queue.put({ ...entry, state: "retry", next_retry_at: new Date(Date.now() + delay).toISOString(), last_error_code: "NETWORK_RETRY" }); } }); throw failure; }
        await pull();
      }
      const current = await guard(); await db.sync_control.put({ ...current, last_error_code: null, last_run_at: new Date().toISOString() });
    } catch (failure) {
      const raw = await db.sync_control.get("active"); if (raw) { const code = failure instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.message) ? failure.message : "SYNC_ERROR"; await db.sync_control.put({ ...controlSchema.parse(raw), last_error_code: code }); }
      throw failure;
    } finally { registry.close(); }
  });
}
