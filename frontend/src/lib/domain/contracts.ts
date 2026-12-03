import { z } from "../schema";
import { parseRecurrence } from "./recurrence";

export const uuidSchema = z.uuid({ version: "v7" });
export const workspaceIdSchema = z.string().regex(/^(local:[0-9a-f-]{36}|[0-9a-f]{64})$/).refine(
  (value) => !value.startsWith("local:") || uuidSchema.safeParse(value.slice(6)).success,
  "Invalid local workspace ID",
);
export const revisionSchema = z.string().regex(/^(0|[1-9][0-9]*)$/);
export const timestampSchema = z.iso.datetime();
export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Invalid calendar date");
export const timezoneSchema = z.string().min(1).max(100).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/).refine((value) => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
  catch { return false; }
}, "Invalid IANA timezone");
export const prioritySchema = z.enum(["low", "medium", "high", "critical"]);
export const difficultySchema = z.enum(["trivial", "easy", "medium", "hard", "epic"]);
export const statusSchema = z.enum(["open", "completed", "cancelled"]);
export const rewardModeSchema = z.enum(["normal", "none"]);
const titleSchema = z.string().trim().min(1).max(300);
const descriptionSchema = z.string().max(20_000);
const sortKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const colorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const tagIdsSchema = z.array(uuidSchema).max(50).refine((ids) => new Set(ids).size === ids.length, "Duplicate tags");
export const localDateTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
export const recurrenceRuleSchema = z.strictObject({ dtstart_local: localDateTimeSchema, tzid: timezoneSchema, rrule: z.string().min(1).max(512) }).superRefine((rule, ctx) => {
  try { parseRecurrence(rule); } catch { ctx.addIssue({ code: "custom", message: "Invalid recurrence" }); }
});
export const recurrenceSchema = recurrenceRuleSchema.extend({ schedule_revision_id: uuidSchema });
export const scheduleRevisionSchema = z.strictObject({
  id: uuidSchema, workspace_id: workspaceIdSchema, owner_type: z.enum(["task", "habit"]), owner_id: uuidSchema,
  dtstart_local: localDateTimeSchema, tzid: timezoneSchema, rrule: z.string().min(1).max(512),
  effective_from: localDateTimeSchema, created_at: timestampSchema, sync_version: revisionSchema,
}).superRefine((revision, ctx) => {
  try {
    parseRecurrence(revision);
    if (revision.effective_from < revision.dtstart_local) ctx.addIssue({ code: "custom", message: "Invalid effective boundary" });
  } catch { ctx.addIssue({ code: "custom", message: "Invalid recurrence" }); }
});

export type ScheduleRevision = z.infer<typeof scheduleRevisionSchema>;
export const entityBaseSchema = z.strictObject({
  id: uuidSchema,
  workspace_id: workspaceIdSchema,
  created_at: timestampSchema,
  updated_at: timestampSchema,
  deleted_at: timestampSchema.nullable(),
  sync_version: revisionSchema,
  updated_by_device_id: uuidSchema,
});
export type EntityBase = z.infer<typeof entityBaseSchema>;

export const placementSchema = z.strictObject({
  project_id: uuidSchema.nullable(),
  section_id: uuidSchema.nullable(),
  parent_task_id: uuidSchema.nullable(),
});
export type Placement = z.infer<typeof placementSchema>;

const taskFields = {
  ...placementSchema.shape,
  title: titleSchema,
  description_md: descriptionSchema,
  status: statusSchema,
  priority: prioritySchema,
  difficulty: difficultySchema,
  tag_ids: tagIdsSchema,
  stat_id: uuidSchema.nullable(),
  sort_key: sortKeySchema,
  scheduled_date: dateSchema.nullable(),
  due_date: dateSchema.nullable(),
  due_at: z.iso.datetime({ offset: true }).nullable(),
  timezone: timezoneSchema,
  completed_at: timestampSchema.nullable(),
  recurrence: recurrenceSchema.nullable(),
  reward_mode: rewardModeSchema,
};
export const taskSchema = z.strictObject({ ...entityBaseSchema.shape, ...taskFields }).superRefine((task, ctx) => {
  if (task.due_date !== null && task.due_at !== null) ctx.addIssue({ code: "custom", path: ["due_at"], message: "Only one deadline is allowed" });
  if ((task.status === "completed") !== (task.completed_at !== null)) ctx.addIssue({ code: "custom", path: ["completed_at"], message: "Completion timestamp must match status" });
});
export const projectSchema = z.strictObject({
  ...entityBaseSchema.shape, title: titleSchema, description: descriptionSchema,
  color: colorSchema, icon: z.string().max(100), sort_key: sortKeySchema,
  default_stat_id: uuidSchema.nullable(), archived_at: timestampSchema.nullable(),
});
export const sectionSchema = z.strictObject({
  ...entityBaseSchema.shape, project_id: uuidSchema, title: titleSchema, sort_key: sortKeySchema,
});
export const tagSchema = z.strictObject({
  ...entityBaseSchema.shape, title: titleSchema, color: colorSchema, default_stat_id: uuidSchema.nullable(),
});
export const statKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const statMetadata = { title: titleSchema, icon: z.string().max(100), color: colorSchema, sort_key: sortKeySchema };
export const characterStatSchema = z.strictObject({ ...entityBaseSchema.shape, ...statMetadata, key: statKeySchema, xp_total: z.number().int().nonnegative().safe() });
export const uiPreferencesSchema = z.strictObject({ slot: z.literal("active"), show_rpg: z.boolean(), completion_feedback: z.boolean() });
export const defaultUiPreferences = { slot: "active", show_rpg: true, completion_feedback: true } as const;
export const habitSchema = z.strictObject({
  ...entityBaseSchema.shape, project_id: uuidSchema.nullable(), title: titleSchema, description_md: descriptionSchema,
  tag_ids: tagIdsSchema, stat_id: uuidSchema.nullable(), difficulty: difficultySchema, recurrence: recurrenceSchema,
  active_from: dateSchema, archived_at: timestampSchema.nullable(), shield_enabled: z.boolean(),
});
export const rewardKindSchema = z.enum(["real_world", "shield"]);
const goldPriceSchema = z.number().int().min(1).safe();
export const rewardSchema = z.strictObject({
  ...entityBaseSchema.shape, title: titleSchema, description: z.string().max(2000), price_gold: goldPriceSchema,
  kind: rewardKindSchema, icon: z.string().max(64), sort_key: sortKeySchema, enabled: z.boolean(),
});
export const purchaseStatusSchema = z.enum(["pending", "completed", "rejected"]);
const purchaseFields = {
  reward_id: uuidSchema, reward_title_snapshot: titleSchema, reward_kind_snapshot: rewardKindSchema,
  unit_price_gold: goldPriceSchema, quantity: z.number().int().min(1).max(100).safe(),
  total_price_gold: goldPriceSchema, remaining_quantity: z.number().int().nonnegative().safe(),
  status: purchaseStatusSchema, purchased_at: timestampSchema, redeemed_at: timestampSchema.nullable(),
  command_id: uuidSchema,
};
function purchaseRefine(purchase: { total_price_gold: number; unit_price_gold: number; quantity: number; remaining_quantity: number; deleted_at: string | null }, ctx: z.RefinementCtx) {
  if (purchase.deleted_at !== null || purchase.total_price_gold !== purchase.unit_price_gold * purchase.quantity || purchase.remaining_quantity > purchase.quantity) {
    ctx.addIssue({ code: "custom", message: "Invalid purchase snapshot" });
  }
}
const purchaseBase = z.strictObject({ ...entityBaseSchema.shape, ...purchaseFields });
// Local rows may be pending; only a completed/rejected row can be authoritative.
export const inventoryPurchaseSchema = purchaseBase.superRefine(purchaseRefine);
export const authoritativePurchaseSchema = purchaseBase.extend({ status: z.enum(["completed", "rejected"]) }).superRefine(purchaseRefine);
export type Reward = z.infer<typeof rewardSchema>;
export type InventoryPurchase = z.infer<typeof inventoryPurchaseSchema>;
export type AuthoritativePurchase = z.infer<typeof authoritativePurchaseSchema>;
export const entitySchemas = { task: taskSchema, project: projectSchema, section: sectionSchema, tag: tagSchema, character_stat: characterStatSchema, habit: habitSchema, reward: rewardSchema };
export type EntityMap = { [K in keyof typeof entitySchemas]: z.infer<(typeof entitySchemas)[K]> };
export type EntityType = keyof EntityMap;
export type Task = EntityMap["task"];

const taskEditable = {
  title: titleSchema, description_md: descriptionSchema, priority: prioritySchema,
  difficulty: difficultySchema, tag_ids: tagIdsSchema, stat_id: uuidSchema.nullable(),
  sort_key: sortKeySchema, scheduled_date: dateSchema.nullable(), due_date: dateSchema.nullable(),
  due_at: z.iso.datetime({ offset: true }).nullable(), timezone: timezoneSchema,
  recurrence: recurrenceSchema.nullable(), reward_mode: rewardModeSchema,
};
export const createSchemas = {
  task: z.strictObject({
    ...placementSchema.shape,
    ...taskEditable,
  }).partial().required({ title: true }).extend({
    project_id: uuidSchema.nullable().default(null), section_id: uuidSchema.nullable().default(null),
    parent_task_id: uuidSchema.nullable().default(null), description_md: descriptionSchema.default(""),
    priority: prioritySchema.default("medium"), difficulty: difficultySchema.default("medium"),
    tag_ids: tagIdsSchema.default([]), stat_id: uuidSchema.nullable().default(null),
    scheduled_date: dateSchema.nullable().default(null), due_date: dateSchema.nullable().default(null),
    due_at: z.iso.datetime({ offset: true }).nullable().default(null), timezone: timezoneSchema.default("UTC"),
    recurrence: recurrenceRuleSchema.nullable().default(null), reward_mode: rewardModeSchema.default("normal"),
  }),
  project: z.strictObject({
    title: titleSchema, description: descriptionSchema.default(""), color: colorSchema.default("#A1A1AA"),
    icon: z.string().max(100).default(""), sort_key: sortKeySchema.optional(),
    default_stat_id: uuidSchema.nullable().default(null), archived_at: timestampSchema.nullable().default(null),
  }),
  section: z.strictObject({ project_id: uuidSchema, title: titleSchema, sort_key: sortKeySchema.optional() }),
  tag: z.strictObject({ title: titleSchema, color: colorSchema.default("#A1A1AA"), default_stat_id: uuidSchema.nullable().default(null) }),
  character_stat: z.strictObject({ title: titleSchema, key: statKeySchema, icon: statMetadata.icon.default(""), color: colorSchema.default("#A1A1AA"), sort_key: sortKeySchema.optional() }),
  habit: z.strictObject({
    project_id: uuidSchema.nullable().default(null), title: titleSchema, description_md: descriptionSchema.default(""),
    tag_ids: tagIdsSchema.default([]), stat_id: uuidSchema.nullable().default(null), difficulty: difficultySchema.default("medium"),
    recurrence: recurrenceRuleSchema, active_from: dateSchema, archived_at: timestampSchema.nullable().default(null), shield_enabled: z.boolean().default(false),
  }),
  reward: z.strictObject({
    title: titleSchema, description: z.string().max(2000).default(""), price_gold: goldPriceSchema,
    kind: rewardKindSchema.default("real_world"), icon: z.string().max(64).default(""), sort_key: sortKeySchema.optional(),
    enabled: z.boolean().default(true),
  }),
};
export const updateSchemas = {
  task: z.strictObject({ ...taskEditable, recurrence: recurrenceRuleSchema }).partial(),
  project: projectSchema.omit(baseKeys()).partial(),
  section: z.strictObject({ title: titleSchema, sort_key: sortKeySchema }).partial(),
  tag: tagSchema.omit(baseKeys()).partial(),
  character_stat: z.strictObject(statMetadata).partial(),
  habit: habitSchema.omit(baseKeys()).partial(),
  reward: rewardSchema.omit(baseKeys()).partial(),
};
// Public habit edits accept a recurrence rule; the command attaches a fresh
// immutable revision id before it reaches the queue envelope.
export const habitUpdateSchema = habitSchema.omit(baseKeys()).partial().extend({ recurrence: recurrenceRuleSchema.optional() });
export const taskPatchGroups = [
  ["title", "description_md"], ["scheduled_date", "due_date", "due_at", "timezone"],
  ["project_id", "section_id", "parent_task_id"], ["priority", "difficulty"], ["tag_ids"], ["sort_key"], ["stat_id"],
] as const;
function baseKeys() {
  return { id: true, workspace_id: true, created_at: true, updated_at: true, deleted_at: true, sync_version: true, updated_by_device_id: true } as const;
}

export const restoreSchema = z.strictObject({ expected_deleted_at: timestampSchema, tombstone_sync_version: revisionSchema });
export const editorSaveSchema = z.strictObject({
  expected: taskSchema, patch: updateSchemas.task, placement: placementSchema.optional(), status: statusSchema.optional(),
});
export const reorderTaskSchema = z.strictObject({
  expected: taskSchema, placement: placementSchema,
  anchor: taskSchema.nullable(), side: z.enum(["before", "after"]),
});
export const quickAddSchema = z.strictObject({ task: createSchemas.task, tag_titles: z.array(titleSchema).max(50) });
export const deadlineSnapshotSchema = z.strictObject({
  due_date: dateSchema.nullable(), due_at: z.iso.datetime({ offset: true }).nullable(), timezone: timezoneSchema,
}).refine((value) => (value.due_date !== null) !== (value.due_at !== null), "One deadline required");
const completionFields = {
  id: uuidSchema, workspace_id: workspaceIdSchema,
  completed_at: timestampSchema, difficulty_snapshot: difficultySchema, priority_snapshot: prioritySchema,
  effective_deadline_snapshot: deadlineSnapshotSchema.nullable(), stat_id_snapshot: uuidSchema.nullable(),
  formula_version: z.literal("rpg-v1"), command_id: uuidSchema, created_at: timestampSchema, sync_version: revisionSchema,
};
export const completionSchema = z.discriminatedUnion("subject_type", [
  z.strictObject({ ...completionFields, subject_type: z.literal("task"), subject_key: uuidSchema }),
  z.strictObject({ ...completionFields, subject_type: z.literal("task_occurrence"), subject_key: z.string().regex(/^task-occurrence:[0-9a-f-]{36}:[0-9a-f-]{36}:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/) }),
  z.strictObject({ ...completionFields, subject_type: z.literal("habit_occurrence"), subject_key: z.string().regex(/^habit:[0-9a-f-]{36}:[0-9a-f-]{36}:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/) }),
]);
export type ActivityCompletion = z.infer<typeof completionSchema>;
export const taskOccurrenceSchema = z.strictObject({
  ...entityBaseSchema.shape, task_id: uuidSchema, schedule_revision_id: uuidSchema,
  occurrence_key: localDateTimeSchema, scheduled_local_at: localDateTimeSchema, completed_at: timestampSchema,
}).refine((value) => value.occurrence_key === value.scheduled_local_at);
export const habitLogSchema = z.strictObject({
  ...entityBaseSchema.shape, habit_id: uuidSchema, schedule_revision_id: uuidSchema,
  occurrence_key: localDateTimeSchema, scheduled_local_at: localDateTimeSchema,
  status: z.enum(["completed", "frozen"]), completed_at: timestampSchema.nullable(), shield_purchase_id: uuidSchema.nullable(),
}).superRefine((value, ctx) => {
  // A completed log records attendance; a frozen log replaces it with one
  // confirmed shield unit and carries no completion timestamp. Exactly one of
  // the two shapes is valid.
  const completed = value.status === "completed";
  if (value.occurrence_key !== value.scheduled_local_at || completed !== (value.completed_at !== null) || completed === (value.shield_purchase_id !== null)) {
    ctx.addIssue({ code: "custom", message: "Invalid habit log shape" });
  }
});
export const habitStreakSchema = z.strictObject({
  id: uuidSchema, workspace_id: workspaceIdSchema, habit_id: uuidSchema, schedule_revision_id: uuidSchema,
  occurrence_key: localDateTimeSchema, subject_key: z.string().min(1), successful_count: z.number().int().nonnegative().safe(),
  paid_gold: z.number().int().nonnegative().safe(), calculation_revision: revisionSchema,
  updated_at: timestampSchema, sync_version: revisionSchema,
});
export type TaskOccurrence = z.infer<typeof taskOccurrenceSchema>;
export type HabitLog = z.infer<typeof habitLogSchema>;
export type HabitStreak = z.infer<typeof habitStreakSchema>;
export const lwwStampSchema = z.strictObject({
  wall_time_ms: z.number().int().nonnegative().safe(), logical_counter: z.number().int().nonnegative().safe(),
  device_id: uuidSchema, mutation_id: uuidSchema,
});
export type LwwStamp = z.infer<typeof lwwStampSchema>;
export const entityTypeSchema = z.enum(["task", "project", "section", "tag", "character_stat", "habit", "reward"]);
// Purchases are never shadowed or CRUD-patched; the only wire use is the
// versioned purchase.redeem semantic command.
export const queueEntityTypeSchema = z.enum([...entityTypeSchema.options, "inventory_purchase"]);
export const errorCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
type Recurrence = z.infer<typeof recurrenceSchema>;
export function revisionMatches(ownerType: "task" | "habit", ownerId: string, workspaceId: string, recurrence: Recurrence | null | undefined, revision: ScheduleRevision | undefined): boolean {
  if (!recurrence) return revision === undefined;
  return revision?.id === recurrence.schedule_revision_id && revision.owner_type === ownerType && revision.owner_id === ownerId && revision.workspace_id === workspaceId && revision.dtstart_local === recurrence.dtstart_local && revision.tzid === recurrence.tzid && revision.rrule === recurrence.rrule;
}
export const queueSchema = z.strictObject({
  id: uuidSchema, workspace_id: workspaceIdSchema, device_id: uuidSchema,
  entity_type: queueEntityTypeSchema, entity_id: uuidSchema,
  operation: z.enum(["entity.create", "entity.patch", "entity.delete", "entity.restore", "task.complete", "task.reopen", "task.cancel", "habit.complete", "habit.freeze", "reward.purchase", "purchase.redeem"]),
  payload: z.record(z.string(), z.unknown()), base_sync_version: revisionSchema,
  lww_stamp: lwwStampSchema, state: z.enum(["pending", "sending", "retry", "blocked"]),
  attempts: z.number().int().nonnegative().safe(), next_retry_at: timestampSchema.nullable(),
  created_at: timestampSchema, updated_at: timestampSchema, deleted_at: z.null(), sync_version: z.literal("0"),
  last_error_code: errorCodeSchema.nullable(),
}).superRefine((entry, ctx) => {
  let valid: boolean;
  if (entry.operation === "reward.purchase") {
    const parsed = z.strictObject({
      reward_id: uuidSchema, purchase_id: uuidSchema, quantity: z.number().int().min(1).max(100).safe(),
      economy_version: z.literal(1), completed_at: timestampSchema.optional(),
    }).safeParse(entry.payload);
    valid = entry.entity_type === "reward" && parsed.success && parsed.data.reward_id === entry.entity_id;
  } else if (entry.operation === "habit.freeze") {
    const parsed = z.strictObject({
      habit_id: uuidSchema, log_id: uuidSchema, occurrence_key: localDateTimeSchema, schedule_revision_id: uuidSchema,
      scheduled_local_at: localDateTimeSchema, shield_purchase_id: uuidSchema, economy_version: z.literal(1), completed_at: timestampSchema.optional(),
    }).refine((value) => value.occurrence_key === value.scheduled_local_at, "Occurrence key mismatch").safeParse(entry.payload);
    valid = entry.entity_type === "habit" && parsed.success && parsed.data.habit_id === entry.entity_id;
  } else if (entry.operation === "purchase.redeem") {
    const parsed = z.strictObject({ purchase_id: uuidSchema, redeemed_at: timestampSchema, economy_version: z.literal(1) }).safeParse(entry.payload);
    valid = entry.entity_type === "inventory_purchase" && parsed.success && parsed.data.purchase_id === entry.entity_id;
  } else if (entry.entity_type === "inventory_purchase") valid = false;
  else if (entry.operation === "entity.create") {
    const schema = entry.entity_type === "task" || entry.entity_type === "habit"
      ? z.strictObject({ entity: entitySchemas[entry.entity_type], schedule_revision: scheduleRevisionSchema.optional() })
      : z.strictObject({ entity: entitySchemas[entry.entity_type] });
    const parsed = schema.safeParse(entry.payload);
    valid = parsed.success && parsed.data.entity.id === entry.entity_id && parsed.data.entity.workspace_id === entry.workspace_id;
    if (valid && parsed.success) {
      const entity = parsed.data.entity as { recurrence?: Recurrence | null; workspace_id: string };
      const revision = "schedule_revision" in parsed.data ? parsed.data.schedule_revision : undefined;
      if (entry.entity_type === "task" || entry.entity_type === "habit") valid = revisionMatches(entry.entity_type, entry.entity_id, entry.workspace_id, entity.recurrence, revision);
      if (entry.entity_type === "character_stat") valid = (parsed.data.entity as EntityMap["character_stat"]).xp_total === 0;
    }
  } else if (entry.operation === "entity.patch") {
    const patchSchema = entry.entity_type === "task" ? z.strictObject({ ...taskEditable, ...placementSchema.shape }).partial() : updateSchemas[entry.entity_type];
    const parsed = (entry.entity_type === "habit" || entry.entity_type === "task"
      ? z.strictObject({ patch: patchSchema, schedule_revision: scheduleRevisionSchema.optional() })
      : z.strictObject({ patch: patchSchema })).safeParse(entry.payload);
    valid = parsed.success && Object.keys(parsed.data.patch).length > 0;
    if (valid && parsed.success && entry.entity_type === "task") {
      valid = taskPatchGroups.every((group) => !group.some((field) => Object.hasOwn(parsed.data.patch, field)) ||
        group.every((field) => Object.hasOwn(parsed.data.patch, field)));
      const patch = parsed.data.patch as { recurrence?: Recurrence };
      const revision = ("schedule_revision" in parsed.data ? parsed.data.schedule_revision : undefined) as ScheduleRevision | undefined;
      valid = valid && revisionMatches("task", entry.entity_id, entry.workspace_id, patch.recurrence, revision) &&
        (revision !== undefined) === Object.hasOwn(parsed.data.patch, "recurrence");
    }
    if (valid && parsed.success && entry.entity_type === "habit") {
      const patch = parsed.data.patch as { recurrence?: Recurrence };
      const revision = ("schedule_revision" in parsed.data ? parsed.data.schedule_revision : undefined) as ScheduleRevision | undefined;
      valid = revisionMatches("habit", entry.entity_id, entry.workspace_id, patch.recurrence, revision) &&
        (revision !== undefined) === Object.hasOwn(parsed.data.patch, "recurrence");
    }
  } else if (entry.operation === "entity.delete") valid = z.strictObject({ deleted_at: timestampSchema }).safeParse(entry.payload).success;
  else if (entry.operation === "entity.restore") valid = restoreSchema.extend({ deleted_at: z.null() }).safeParse(entry.payload).success;
  else if (entry.operation === "habit.complete") {
    const parsed = z.strictObject({
      habit_id: uuidSchema, log_id: uuidSchema, occurrence_key: localDateTimeSchema, schedule_revision_id: uuidSchema,
      scheduled_local_at: localDateTimeSchema, completed_at: timestampSchema, economy_version: z.literal(1), completion_id: uuidSchema,
    }).refine((value) => value.occurrence_key === value.scheduled_local_at, "Occurrence key mismatch").safeParse(entry.payload);
    valid = entry.entity_type === "habit" && parsed.success && parsed.data.habit_id === entry.entity_id;
  } else {
    const schema = entry.operation === "task.complete"
      ? z.union([
        z.strictObject({ task_id: uuidSchema, occurrence_key: z.null(), completed_at: timestampSchema }),
        z.strictObject({ task_id: uuidSchema, occurrence_key: z.null(), completed_at: timestampSchema, economy_version: z.literal(1), completion_id: uuidSchema, reward_policy: z.enum(["normal", "legacy_none"]) }),
        z.strictObject({
          task_id: uuidSchema, occurrence_id: uuidSchema, occurrence_key: localDateTimeSchema, schedule_revision_id: uuidSchema,
          scheduled_local_at: localDateTimeSchema, completed_at: timestampSchema, economy_version: z.literal(2),
          completion_id: uuidSchema, reward_policy: z.literal("normal"),
        }).refine((value) => value.occurrence_key === value.scheduled_local_at, "Occurrence key mismatch"),
      ])
      : z.union([z.strictObject({ task_id: uuidSchema }), z.strictObject({ task_id: uuidSchema, economy_version: z.literal(1) })]);
    const parsed = schema.safeParse(entry.payload);
    valid = entry.entity_type === "task" && parsed.success && parsed.data.task_id === entry.entity_id;
  }
  if (!valid) ctx.addIssue({ code: "custom", path: ["payload"], message: "Invalid mutation payload" });
  if (entry.id !== entry.lww_stamp.mutation_id || entry.device_id !== entry.lww_stamp.device_id) ctx.addIssue({ code: "custom", path: ["lww_stamp"], message: "Mutation identity mismatch" });
});
export type QueueEntry = z.infer<typeof queueSchema>;
export const syncMetaSchema = z.strictObject({
  workspace_id: workspaceIdSchema, device_id: uuidSchema, last_pull_cursor: revisionSchema,
  last_successful_sync_at: timestampSchema.nullable(), server_time_offset_ms: z.number().int().safe(),
  schema_version: z.literal(2), hlc_wall_time_ms: z.number().int().nonnegative().safe(),
  hlc_logical_counter: z.number().int().nonnegative().safe(),
});
export type SyncMeta = z.infer<typeof syncMetaSchema>;
export const entityShadowSchema = z.strictObject({
  entity_type: entityTypeSchema, entity_id: uuidSchema, server_payload: z.unknown(), sync_version: revisionSchema,
}).superRefine((shadow, ctx) => {
  const entity = entitySchemas[shadow.entity_type].safeParse(shadow.server_payload);
  if (!entity.success || entity.data.id !== shadow.entity_id || entity.data.sync_version !== shadow.sync_version) {
    ctx.addIssue({ code: "custom", path: ["server_payload"], message: "Invalid authoritative shadow" });
  }
});
export type EntityShadow = z.infer<typeof entityShadowSchema>;
export const localIdentitySchema = z.strictObject({
  slot: z.literal("active"), workspace_id: workspaceIdSchema.refine((id) => id.startsWith("local:")),
  device_id: uuidSchema, created_at: timestampSchema,
});
export type LocalIdentity = z.infer<typeof localIdentitySchema>;

// Custom calendar/FK/tree rules are semantic checks, not claims made by JSON Schema.
export function entityJsonSchema(kind: EntityType) {
  return z.toJSONSchema(entitySchemas[kind]);
}
