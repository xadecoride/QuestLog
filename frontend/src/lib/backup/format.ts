import { z } from "../schema";
import { authoritativePurchaseSchema, characterStatSchema, completionSchema, entitySchemas, entityShadowSchema, habitLogSchema, habitSchema, habitStreakSchema, inventoryPurchaseSchema, localIdentitySchema, projectSchema, queueSchema, revisionMatches, scheduleRevisionSchema, sectionSchema, syncMetaSchema, tagSchema, taskOccurrenceSchema, taskSchema, timestampSchema } from "../domain/contracts";
import { validateStats } from "../domain/stats";
import { validateTaskTree } from "../domain/validation";
import { controlSchema, requestSchema, storedReceiptSchema } from "../sync/state";
import { canonicalJson, serverRevisionSchema, wireMutation } from "../sync/protocol";
import { characterSchema, estimateSchema, ledgerSchema, occurrenceEstimateSchema, validateEconomy, validateEstimates, validateOccurrenceEstimates } from "../domain/economy";
import { validateShop } from "../domain/shop";

export const MAX_BACKUP_BYTES = 25 * 1024 * 1024;
export const MAX_BACKUP_RECORDS = 50_000;
export const backupTablesSchema = z.strictObject({
  projects: z.array(projectSchema), sections: z.array(sectionSchema), tasks: z.array(taskSchema), tags: z.array(tagSchema),
  activity_completions: z.array(completionSchema), sync_queue: z.array(queueSchema),
  entity_shadows: z.array(entityShadowSchema), sync_meta: z.array(syncMetaSchema).length(1),
  sync_control: z.array(controlSchema).max(1).optional(), sync_requests: z.array(requestSchema).optional(), sync_receipts: z.array(storedReceiptSchema).optional(),
  authoritative_completions: z.array(completionSchema).optional(), economy_ledger: z.array(ledgerSchema).optional(),
  characters: z.array(characterSchema).max(1).optional(), completion_estimates: z.array(estimateSchema).optional(),
  character_stats: z.array(characterStatSchema).optional(),
  habits: z.array(habitSchema).optional(), schedule_revisions: z.array(scheduleRevisionSchema).optional(),
  task_occurrences: z.array(taskOccurrenceSchema).optional(), habit_logs: z.array(habitLogSchema).optional(),
  occurrence_estimates: z.array(occurrenceEstimateSchema).optional(),
  authoritative_task_occurrences: z.array(taskOccurrenceSchema).optional(), authoritative_habit_logs: z.array(habitLogSchema).optional(),
  authoritative_habit_streaks: z.array(habitStreakSchema).optional(),
  rewards: z.array(entitySchemas.reward).optional(), inventory_purchases: z.array(inventoryPurchaseSchema).optional(),
  authoritative_purchases: z.array(authoritativePurchaseSchema).optional(),
});
export const backupSchema = z.strictObject({
  format: z.literal("questlog-local-backup"), format_version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6)]), schema_version: z.literal(2),
  created_at: timestampSchema, identity: localIdentitySchema, tables: backupTablesSchema,
});
export type LocalBackup = z.infer<typeof backupSchema>;
export type BackupTables = LocalBackup["tables"];
const recurrenceNames = ["habits", "schedule_revisions", "task_occurrences", "habit_logs", "occurrence_estimates", "authoritative_task_occurrences", "authoritative_habit_logs", "authoritative_habit_streaks"] as const;
const shopNames = ["rewards", "inventory_purchases", "authoritative_purchases"] as const;
const emptyKeys = ["authoritative_completions", "economy_ledger", "characters", "completion_estimates", "character_stats", ...recurrenceNames, ...shopNames];

export function validateBackup(input: unknown): LocalBackup {
  if (input && typeof input === "object" && "tables" in input && input.tables && typeof input.tables === "object") {
    const count = Object.values(input.tables).reduce<number>((sum, rows: unknown) => sum + (Array.isArray(rows) ? rows.length : 0), 0);
    if (count > MAX_BACKUP_RECORDS) throw new Error("BACKUP_LIMIT");
  }
  if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_BACKUP_BYTES) throw new Error("BACKUP_LIMIT");
  const backup = backupSchema.parse(input), { tables, identity } = backup;
  if (Object.values(tables).reduce((count, rows) => count + (rows?.length ?? 0), 0) > MAX_BACKUP_RECORDS) throw new Error("BACKUP_LIMIT");
  const synchronized = backup.format_version === 2 || backup.format_version >= 3 && !!tables.sync_control?.length;
  const economicNames = ["authoritative_completions", "economy_ledger", "characters", "completion_estimates"] as const;
  if (backup.format_version >= 3 ? economicNames.some((key) => !tables[key]) : economicNames.some((key) => tables[key]?.length)) throw new Error("BACKUP_UNSUPPORTED");
  if (backup.format_version >= 4 ? !tables.character_stats : tables.character_stats?.length) throw new Error("BACKUP_UNSUPPORTED");
  // Format 5 is the only version allowed to carry recurrence/habit tables; older files stay exact.
  if (backup.format_version >= 5 ? recurrenceNames.some((key) => !tables[key]) : recurrenceNames.some((key) => tables[key]?.length)) throw new Error("BACKUP_UNSUPPORTED");
  // Format 6 adds the shop tables; older files stay exact only while they are empty.
  if (backup.format_version >= 6 ? shopNames.some((key) => !tables[key]) : shopNames.some((key) => tables[key]?.length)) throw new Error("BACKUP_UNSUPPORTED");
  if (!identity.workspace_id.startsWith("local:") || !synchronized && (tables.entity_shadows.length || tables.sync_control?.length || tables.sync_requests?.length || tables.sync_receipts?.length)) throw new Error("BACKUP_UNSUPPORTED");
  if (synchronized && (!tables.sync_control || !tables.sync_requests || !tables.sync_receipts || tables.sync_control.length !== 1)) throw new Error("BACKUP_UNSUPPORTED");
  for (const rows of Object.values(tables)) {
    if (!rows) continue;
    const ids = rows.map((row) => "id" in row ? row.id : "workspace_id" in row ? row.workspace_id : "slot" in row ? row.slot : `${row.entity_type}:${row.entity_id}`);
    if (new Set(ids).size !== ids.length) throw new Error("BACKUP_DUPLICATE");
    if (rows.some((row) => "workspace_id" in row && row.workspace_id !== identity.workspace_id)) throw new Error("WORKSPACE_MISMATCH");
    if (!synchronized && rows.some((row) => "sync_version" in row && row.sync_version !== "0")) throw new Error("BACKUP_UNSUPPORTED");
    if (!synchronized && rows.some((row) => "updated_by_device_id" in row && row.updated_by_device_id !== identity.device_id)) throw new Error("WORKSPACE_MISMATCH");
  }
  const meta = tables.sync_meta[0]!;
  if (meta.device_id !== identity.device_id || !synchronized && (meta.last_pull_cursor !== "0" || meta.last_successful_sync_at !== null || meta.server_time_offset_ms !== 0)) throw new Error("BACKUP_UNSUPPORTED");
  const projects = new Map(tables.projects.map((p) => [p.id, p])), sections = new Map(tables.sections.map((s) => [s.id, s]));
  const tasks = new Map(tables.tasks.map((t) => [t.id, t])), tags = new Map(tables.tags.map((t) => [t.id, t]));
  const habits = new Map((tables.habits ?? []).map((h) => [h.id, h])), revisions = new Map((tables.schedule_revisions ?? []).map((r) => [r.id, r]));
  for (const section of tables.sections) if (!projects.has(section.project_id) || projects.get(section.project_id)?.deleted_at) throw new Error("INVALID_REFERENCE");
  for (const task of tables.tasks) {
    if (task.project_id && !projects.has(task.project_id) || task.tag_ids.some((id) => !tags.has(id))) throw new Error("INVALID_REFERENCE");
    if (task.section_id && sections.get(task.section_id)?.project_id !== task.project_id) throw new Error("INVALID_REFERENCE");
    if (task.parent_task_id && tasks.get(task.parent_task_id)?.deleted_at) throw new Error("INVALID_REFERENCE");
    if (!task.deleted_at && (task.project_id && projects.get(task.project_id)?.deleted_at || task.section_id && sections.get(task.section_id)?.deleted_at || task.tag_ids.some((id) => tags.get(id)?.deleted_at))) throw new Error("INVALID_REFERENCE");
    if (task.recurrence && !revisionMatches("task", task.id, identity.workspace_id, task.recurrence, revisions.get(task.recurrence.schedule_revision_id))) throw new Error("INVALID_REFERENCE");
  }
  validateTaskTree(tables.tasks);
  for (const habit of habits.values()) {
    if (habit.project_id && (!projects.has(habit.project_id) || !habit.deleted_at && projects.get(habit.project_id)?.deleted_at) || habit.tag_ids.some((id) => !tags.has(id) || !habit.deleted_at && tags.get(id)?.deleted_at)) throw new Error("INVALID_REFERENCE");
    if (!revisionMatches("habit", habit.id, identity.workspace_id, habit.recurrence, revisions.get(habit.recurrence.schedule_revision_id))) throw new Error("INVALID_REFERENCE");
  }
  // Every immutable revision must belong to its owner. Superseded revisions
  // legitimately differ from the owner's current rule, so only the referenced
  // revision is compared against it above.
  const ownedRevision = (ownerType: "task" | "habit", ownerId: string, revision?: { workspace_id: string; owner_type: string; owner_id: string }) =>
    !!revision && revision.workspace_id === identity.workspace_id && revision.owner_type === ownerType && revision.owner_id === ownerId;
  for (const revision of revisions.values()) {
    const owner = revision.owner_type === "habit" ? habits.get(revision.owner_id) : tasks.get(revision.owner_id);
    if (!owner || !ownedRevision(revision.owner_type, revision.owner_id, revision)) throw new Error("INVALID_REFERENCE");
  }
  function checkSubject(entry: { subject_type: string; subject_key: string }) {
    const parts = entry.subject_key.split(":");
    if (entry.subject_type === "task") return tasks.has(entry.subject_key);
    if (entry.subject_type === "task_occurrence") return parts[0] === "task-occurrence" && tasks.has(parts[1]!) && ownedRevision("task", parts[1]!, revisions.get(parts[2]!));
    return parts[0] === "habit" && habits.has(parts[1]!) && ownedRevision("habit", parts[1]!, revisions.get(parts[2]!));
  }
  function commandSubject(entry: { subject_type: string; subject_key: string; command_id: string; completed_at: string; workspace_id: string }, commands: ReadonlyMap<string, { operation: string; entity_id: string; payload: Record<string, unknown> }>) {
    const command = commands.get(entry.command_id), ownerId = entry.subject_type === "task" ? entry.subject_key : entry.subject_key.split(":")[1];
    if (!command || command.entity_id !== ownerId || command.payload.completed_at !== entry.completed_at) return false;
    if (entry.subject_type === "habit_occurrence") return command.operation === "habit.complete" && command.payload.occurrence_key === entry.subject_key.split(":").slice(3).join(":");
    return command.operation === "task.complete";
  }
  const subjects = new Set<string>();
  const queueById = new Map(tables.sync_queue.map((entry) => [entry.id, entry]));
  for (const entry of tables.activity_completions) {
    if (!checkSubject(entry) || !commandSubject(entry, queueById) || subjects.has(entry.subject_key) || entry.created_at !== entry.completed_at) throw new Error("INVALID_REFERENCE");
    subjects.add(entry.subject_key);
  }
  const authoritative = tables.authoritative_completions ?? [], ledgers = tables.economy_ledger ?? [], characters = tables.characters ?? [];
  const streaks = tables.authoritative_habit_streaks ?? [];
  validateEconomy(authoritative, ledgers, characters, meta.last_pull_cursor, streaks, tables.authoritative_purchases ?? []);
  // Shop rows are command projections: prove reward linkage, unique command
  // identity and the shield budget against accepted frozen logs.
  const rewards = tables.rewards ?? [], purchases = tables.inventory_purchases ?? [];
  validateShop(rewards, purchases, tables.authoritative_purchases ?? [], [...(tables.habit_logs ?? []), ...(tables.authoritative_habit_logs ?? [])], tables.habit_logs ?? []);
  const rewardsById = new Map(rewards.map((reward) => [reward.id, reward])), commands = new Map(tables.sync_queue.map((entry) => [entry.id, entry]));
  for (const purchase of purchases) {
    const command = commands.get(purchase.command_id), payload = command?.payload as { reward_id?: string; purchase_id?: string; quantity?: number } | undefined;
    if (!rewardsById.has(purchase.reward_id) || command?.operation !== "reward.purchase" || payload?.reward_id !== purchase.reward_id
      || payload.purchase_id !== purchase.id || payload.quantity !== purchase.quantity) throw new Error("INVALID_REFERENCE");
  }
  for (const entry of authoritative) if (!checkSubject(entry)) throw new Error("INVALID_REFERENCE");
  validateEstimates(tables.activity_completions, tables.completion_estimates ?? [], tables.sync_queue);
  validateOccurrenceEstimates([...tables.activity_completions, ...authoritative], tables.occurrence_estimates ?? [], tables.sync_queue);
  validateStats(tables.character_stats ?? [], ledgers, { tasks: tables.tasks, projects: tables.projects, tags: tables.tags, habits: [...habits.values()], history: [...tables.activity_completions, ...authoritative], estimates: tables.completion_estimates ?? [] });
  function checkOccurrence(occurrence: { task_id?: string; habit_id?: string; schedule_revision_id: string; occurrence_key: string; workspace_id: string }) {
    const ownerId = occurrence.task_id ?? occurrence.habit_id!, ownerType = occurrence.task_id ? "task" : "habit";
    const owner = ownerType === "task" ? tasks.get(ownerId) : habits.get(ownerId);
    return !!owner && occurrence.workspace_id === identity.workspace_id && ownedRevision(ownerType, ownerId, revisions.get(occurrence.schedule_revision_id));
  }
  for (const occurrence of [...(tables.task_occurrences ?? []), ...(tables.authoritative_task_occurrences ?? [])]) if (!checkOccurrence(occurrence)) throw new Error("INVALID_REFERENCE");
  for (const log of [...(tables.habit_logs ?? []), ...(tables.authoritative_habit_logs ?? [])]) if (!checkOccurrence(log)) throw new Error("INVALID_REFERENCE");
  const remoteSubjects = new Set(authoritative.map((e) => e.subject_key));
  for (const task of tables.tasks) if (task.status === "completed" && !subjects.has(task.id) && !remoteSubjects.has(task.id)) throw new Error("INVALID_REFERENCE");
  const entityIds = { task: tasks, project: projects, section: sections, tag: tags, character_stat: new Map((tables.character_stats ?? []).map((stat) => [stat.id, stat])), habit: habits, reward: rewardsById };
  const remotePurchasesById = new Map((tables.authoritative_purchases ?? []).map((purchase) => [purchase.id, purchase]));
  for (const entry of tables.sync_queue) {
    if (!synchronized && (entry.base_sync_version !== "0" || entry.operation === "entity.restore" && entry.payload.tombstone_sync_version !== "0" || entry.operation === "entity.create" && (entry.payload.entity as { sync_version: string }).sync_version !== "0")) throw new Error("BACKUP_UNSUPPORTED");
    if ((entry.entity_type === "inventory_purchase" ? entry.operation !== "purchase.redeem" || !remotePurchasesById.has(entry.entity_id) : !entityIds[entry.entity_type].has(entry.entity_id))
      || entry.device_id !== identity.device_id || entry.lww_stamp.wall_time_ms > meta.hlc_wall_time_ms || entry.lww_stamp.wall_time_ms === meta.hlc_wall_time_ms && entry.lww_stamp.logical_counter > meta.hlc_logical_counter) throw new Error("INVALID_REFERENCE");
    if (entry.operation === "entity.create" || entry.operation === "entity.patch") {
      const revision = entry.payload.schedule_revision as { id: string } | undefined;
      if (revision && !revisions.has(revision.id)) throw new Error("INVALID_REFERENCE");
    }
  }
  if (synchronized) {
    const control = tables.sync_control![0]!, requests = new Map(tables.sync_requests!.map((r) => [r.id, r]));
    for (const request of requests.values()) {
      const entry = queueById.get(request.id);
      if (!entry || canonicalJson(wireMutation(entry, control.server_workspace_id)) !== canonicalJson(request.mutation)) throw new Error("INVALID_REFERENCE");
    }
    for (const receipt of tables.sync_receipts!) {
      if (!requests.has(receipt.id) || receipt.receipt.status === "blocked_dependency") throw new Error("INVALID_REFERENCE");
      const entry = queueById.get(receipt.id)!;
      if (receipt.receipt.status === "rejected" ? entry.state !== "blocked" || entry.last_error_code !== receipt.receipt.error_code : entry.state !== "pending" || entry.last_error_code !== null) throw new Error("INVALID_REFERENCE");
    }
    serverRevisionSchema.parse(meta.last_pull_cursor);
    for (const entities of [tables.projects, tables.sections, tables.tags, tables.tasks, tables.character_stats ?? [], tables.habits ?? [], tables.schedule_revisions ?? [], tables.rewards ?? [], tables.inventory_purchases ?? [], tables.authoritative_purchases ?? []]) for (const entity of entities) serverRevisionSchema.parse(entity.sync_version);
    for (const shadow of tables.entity_shadows) {
      const entity = entitySchemas[shadow.entity_type].parse(shadow.server_payload);
      serverRevisionSchema.parse(shadow.sync_version);
      if (entity.workspace_id !== identity.workspace_id || entity.id !== shadow.entity_id || entity.sync_version !== shadow.sync_version || shadow.sync_version === "0" || BigInt(shadow.sync_version) > BigInt(meta.last_pull_cursor) || !entityIds[shadow.entity_type].has(entity.id)) throw new Error("INVALID_REFERENCE");
    }
    const shadows = <K extends keyof typeof entitySchemas>(kind: K) => tables.entity_shadows.filter((s) => s.entity_type === kind).map((s) => entitySchemas[kind].parse(s.server_payload) as z.infer<(typeof entitySchemas)[K]>);
    validateStats(shadows("character_stat"), ledgers, { tasks: shadows("task"), projects: shadows("project"), tags: shadows("tag"), habits: shadows("habit"), history: authoritative, estimates: [] });
  }
  return backup;
}

// Order/JSON property order are irrelevant to an exact logical snapshot.
export function canonicalTables(tables: BackupTables): string {
  function stable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, stable(item)]));
    return value;
  }
  return JSON.stringify(stable(Object.fromEntries(Object.entries(tables).filter(([key, rows]) => rows !== undefined && (rows.length > 0 || !emptyKeys.includes(key))).map(([key, rows]) => [key, rows!.map((row) => JSON.stringify(stable(row))).sort()]))));
}
