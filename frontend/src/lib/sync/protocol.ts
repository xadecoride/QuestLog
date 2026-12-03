import { z } from "../schema";
import { entitySchemas, habitLogSchema, habitStreakSchema, lwwStampSchema, queueEntityTypeSchema, queueSchema, revisionSchema, scheduleRevisionSchema, taskOccurrenceSchema, timestampSchema, uuidSchema, type QueueEntry } from "../domain/contracts";
import { readSchemas } from "../domain/economy";
export const allReadSchemas = { ...entitySchemas, ...readSchemas, schedule_revision: scheduleRevisionSchema, task_occurrence: taskOccurrenceSchema, habit_log: habitLogSchema, habit_streak: habitStreakSchema };
export type ReadEntityType = keyof typeof allReadSchemas;
const readEntityTypeSchema = z.enum(["task", "project", "section", "tag", "character_stat", "habit", "reward", "inventory_purchase", "activity_completion", "economy_ledger", "character", "schedule_revision", "task_occurrence", "habit_log", "habit_streak"]);

export const MAX_PUSH_BYTES = 1024 * 1024;
export const MAX_PULL_BYTES = 8 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;
export const serverWorkspaceSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const serverRevisionSchema = revisionSchema.refine((value) => BigInt(value) <= 9223372036854775807n);
export const mutationSchema = z.strictObject({
  mutation_id: uuidSchema, operation: queueSchema.shape.operation, entity_type: queueEntityTypeSchema,
  entity_id: uuidSchema, base_sync_version: serverRevisionSchema, updated_at: timestampSchema,
  lww_stamp: lwwStampSchema, payload: z.record(z.string(), z.unknown()),
}).superRefine((mutation, ctx) => {
  const workspace = mutation.operation === "entity.create" ? (mutation.payload.entity as { workspace_id?: unknown } | undefined)?.workspace_id : "0".repeat(64);
  // queueSchema is strict: construct exactly the local envelope rather than retaining wire keys.
  const queue = { operation: mutation.operation, entity_type: mutation.entity_type, entity_id: mutation.entity_id,
    base_sync_version: mutation.base_sync_version, updated_at: mutation.updated_at, lww_stamp: mutation.lww_stamp, payload: mutation.payload,
    id: mutation.mutation_id, workspace_id: workspace, device_id: mutation.lww_stamp.device_id,
    state: "pending", attempts: 0, next_retry_at: null, created_at: mutation.updated_at, deleted_at: null, sync_version: "0", last_error_code: null };
  const parsed = queueSchema.safeParse(queue);
  if (!parsed.success || mutation.mutation_id !== mutation.lww_stamp.mutation_id || !serverWorkspaceSchema.safeParse(workspace).success) {
    ctx.addIssue({ code: "custom", message: "Invalid mutation envelope" });
  }
  if (mutation.operation === "entity.create") {
    const entity = mutation.payload.entity as { deleted_at?: unknown; sync_version?: unknown; status?: unknown; updated_by_device_id?: unknown };
    if (!entity || entity.deleted_at !== null || entity.sync_version !== "0" || entity.updated_by_device_id !== mutation.lww_stamp.device_id || mutation.entity_type === "task" && entity.status !== "open") ctx.addIssue({ code: "custom", message: "Invalid create" });
  }
  if (mutation.operation === "entity.patch" && mutation.entity_type === "project") {
    const patch = mutation.payload.patch as Record<string, unknown> | undefined;
    if (patch && Object.hasOwn(patch, "title") !== Object.hasOwn(patch, "description")) ctx.addIssue({ code: "custom", message: "Incomplete text group" });
  }
  if (parsed.success && canonicalJson(parsed.data.payload) !== canonicalJson(mutation.payload)) ctx.addIssue({ code: "custom", message: "Noncanonical entity fields" });
  if (new TextEncoder().encode(JSON.stringify(mutation)).length > 65536) ctx.addIssue({ code: "custom", message: "Mutation too large" });
});
export type Mutation = z.infer<typeof mutationSchema>;
export const pushSchema = z.strictObject({ protocol_version: z.literal(1), device_id: uuidSchema, mutations: z.array(mutationSchema).min(1).max(100) }).superRefine((request, ctx) => {
  if (new Set(request.mutations.map((m) => m.mutation_id)).size !== request.mutations.length || request.mutations.some((m) => m.lww_stamp.device_id !== request.device_id)) ctx.addIssue({ code: "custom", message: "Mutation identity mismatch" });
});
export const receiptSchema = z.strictObject({
  mutation_id: uuidSchema, status: z.enum(["applied", "merged", "duplicate", "rejected", "blocked_dependency"]),
  committed_revision: serverRevisionSchema, error_code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
}).superRefine((receipt, ctx) => {
  const success = ["applied", "merged", "duplicate"].includes(receipt.status);
  if (success ? receipt.error_code !== null || receipt.committed_revision === "0" : receipt.error_code === null || receipt.committed_revision !== "0") ctx.addIssue({ code: "custom", message: "Invalid receipt" });
});
const responseFields = { workspace_id: serverWorkspaceSchema, protocol_version: z.literal(1), server_time: timestampSchema };
export const pushResponseSchema = z.strictObject({ ...responseFields, results: z.array(receiptSchema).max(100) });
export const changeSchema = z.strictObject({ entity_type: readEntityTypeSchema, entity_id: uuidSchema, payload: z.unknown() }).superRefine((change, ctx) => {
  const parsed = allReadSchemas[change.entity_type].safeParse(change.payload);
  if (!parsed.success || parsed.data.id !== change.entity_id || !serverWorkspaceSchema.safeParse(parsed.data.workspace_id).success || !serverRevisionSchema.safeParse(parsed.data.sync_version).success || parsed.data.sync_version === "0") ctx.addIssue({ code: "custom", message: "Invalid change" });
});
export const transactionSchema = z.strictObject({ revision: serverRevisionSchema.refine((v) => v !== "0"), changes: z.array(changeSchema).min(1).max(50_000) });
export const pullResponseSchema = z.strictObject({ ...responseFields, transactions: z.array(transactionSchema).max(100), next_cursor: serverRevisionSchema, has_more: z.boolean() });
export const snapshotResponseSchema = z.strictObject({ ...responseFields, watermark: serverRevisionSchema, changes: z.array(changeSchema).max(50_000) });

export function wireMutation(entry: QueueEntry, serverWorkspace: string): Mutation {
  queueSchema.parse(entry); serverWorkspaceSchema.parse(serverWorkspace);
  // The local alias workspace is replaced by the derived server workspace in
  // every embedded entity and immutable schedule revision of a create/patch.
  let payload = entry.payload;
  if (entry.operation === "entity.create" || entry.operation === "entity.patch") {
    payload = { ...entry.payload };
    if (entry.operation === "entity.create") payload.entity = { ...(entry.payload.entity as object), workspace_id: serverWorkspace };
    if (payload.schedule_revision) payload.schedule_revision = { ...(payload.schedule_revision as object), workspace_id: serverWorkspace };
  }
  const mutation = { mutation_id: entry.id, operation: entry.operation, entity_type: entry.entity_type,
    entity_id: entry.entity_id, base_sync_version: entry.base_sync_version, updated_at: entry.created_at,
    lww_stamp: entry.lww_stamp, payload };
  if (new TextEncoder().encode(JSON.stringify(mutation)).length > 65536) throw new Error("MUTATION_TOO_LARGE");
  return mutationSchema.parse(mutation);
}
export function localChange(kind: ReadEntityType, payload: unknown, serverWorkspace: string, localWorkspace: string) {
  const entity = allReadSchemas[kind].parse(payload);
  if (entity.workspace_id !== serverWorkspace) throw new Error("WORKSPACE_MISMATCH");
  return allReadSchemas[kind].parse({ ...entity, workspace_id: localWorkspace });
}
export function canonicalJson(value: unknown): string {
  const sorted = (input: unknown): unknown => Array.isArray(input) ? input.map(sorted) : input && typeof input === "object"
    ? Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, sorted(entry)])) : input;
  return JSON.stringify(sorted(value));
}
