import {
  dateSchema, difficultySchema, localDateTimeSchema, prioritySchema,
  recurrenceSchema, rewardModeSchema, statKeySchema, statusSchema,
  timestampSchema, timezoneSchema, uuidSchema,
} from "../domain/contracts";
import { characterSchema } from "../domain/economy";
import { z } from "../schema";

// Strict frontmatter contracts (atom 5.2.01). One discriminated union by
// `type`; every object is strictObject so unknown keys are separated into
// `extra_frontmatter` by the parser BEFORE this union runs (see
// frontmatter.ts) and never silently dropped. `workspace_id` and
// `sync_version` are deliberately absent: workspace is derived from
// `.questlog/vault.json` and sync_version from the index/revision (see
// VAULT_ARCHITECTURE_AND_PLAN.md §2.2).

export const VAULT_ENTITY_TYPES = ["task", "project", "section", "tag", "habit", "reward", "stat", "character"] as const;
export type VaultEntityType = (typeof VAULT_ENTITY_TYPES)[number];

const baseFields = {
  ql_schema: z.literal(1),
  id: uuidSchema,
  created_at: timestampSchema,
  updated_at: timestampSchema,
  deleted_at: timestampSchema.nullable(),
  updated_by_device_id: uuidSchema,
};

const titleSchema = z.string().trim().min(1).max(300);
const colorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const sortKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const tagIdsSchema = z.array(uuidSchema).max(50).refine((ids) => new Set(ids).size === ids.length, "Duplicate tags");
const tagTitlesSchema = z.array(z.string().trim().min(1).max(300)).max(50);

export const vaultTaskFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("task"),
  title: titleSchema,
  status: statusSchema,
  priority: prioritySchema,
  difficulty: difficultySchema,
  project_id: uuidSchema.nullable(),
  section_id: uuidSchema.nullable(),
  parent_task_id: uuidSchema.nullable(),
  sort_key: sortKeySchema,
  scheduled_date: dateSchema.nullable(),
  due_date: dateSchema.nullable(),
  due_at: z.iso.datetime({ offset: true }).nullable(),
  timezone: timezoneSchema,
  completed_at: timestampSchema.nullable(),
  stat_id: uuidSchema.nullable(),
  reward_mode: rewardModeSchema,
  recurrence: recurrenceSchema.nullable(),
  tag_ids: tagIdsSchema,
  tags: tagTitlesSchema,
});

export const vaultProjectFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("project"),
  title: titleSchema,
  color: colorSchema,
  icon: z.string().max(100),
  sort_key: sortKeySchema,
  default_stat_id: uuidSchema.nullable(),
  archived_at: timestampSchema.nullable(),
});

export const vaultSectionFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("section"),
  project_id: uuidSchema,
  title: titleSchema,
  sort_key: sortKeySchema,
});

export const vaultTagFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("tag"),
  title: titleSchema,
  color: colorSchema,
  default_stat_id: uuidSchema.nullable(),
});

export const vaultHabitFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("habit"),
  project_id: uuidSchema.nullable(),
  title: titleSchema,
  tag_ids: tagIdsSchema,
  tags: tagTitlesSchema,
  stat_id: uuidSchema.nullable(),
  difficulty: difficultySchema,
  recurrence: recurrenceSchema,
  active_from: dateSchema,
  archived_at: timestampSchema.nullable(),
  shield_enabled: z.boolean(),
});

export const vaultRewardFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("reward"),
  title: titleSchema,
  price_gold: z.number().int().min(1).safe(),
  kind: z.enum(["real_world", "shield"]),
  icon: z.string().max(64),
  sort_key: sortKeySchema,
  enabled: z.boolean(),
});

export const vaultStatFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("stat"),
  key: statKeySchema,
  title: titleSchema,
  icon: z.string().max(100),
  color: colorSchema,
  sort_key: sortKeySchema,
  xp_total: z.number().int().nonnegative().safe(),
});

export const vaultCharacterFrontmatterSchema = z.strictObject({
  ...baseFields,
  type: z.literal("character"),
  deleted_at: z.null(),
  display_name: z.string().max(300),
  xp_total: z.number().int().nonnegative().safe(),
  gold_balance: z.number().int().nonnegative().safe(),
});

const vaultFrontmatterByType = z.discriminatedUnion("type", [
  vaultTaskFrontmatterSchema,
  vaultProjectFrontmatterSchema,
  vaultSectionFrontmatterSchema,
  vaultTagFrontmatterSchema,
  vaultHabitFrontmatterSchema,
  vaultRewardFrontmatterSchema,
  vaultStatFrontmatterSchema,
  vaultCharacterFrontmatterSchema,
]);

/**
 * Document-local invariants that a single frontmatter object can check.
 * Graph invariants (depth ≤3, cycles, FK existence) stay with the command
 * layer, which sees the whole workspace.
 */
export const vaultFrontmatterSchema = vaultFrontmatterByType.superRefine((frontmatter, ctx) => {
  if (frontmatter.type === "task") {
    if (frontmatter.due_date !== null && frontmatter.due_at !== null) {
      ctx.addIssue({ code: "custom", path: ["due_at"], message: "Only one deadline is allowed" });
    }
    if ((frontmatter.status === "completed") !== (frontmatter.completed_at !== null)) {
      ctx.addIssue({ code: "custom", path: ["completed_at"], message: "Completion timestamp must match status" });
    }
    if (frontmatter.recurrence !== null && frontmatter.scheduled_date !== null) {
      ctx.addIssue({ code: "custom", path: ["scheduled_date"], message: "Recurring task cannot have a planned date" });
    }
  }
});

export type VaultFrontmatter = z.infer<typeof vaultFrontmatterSchema>;
export type VaultTaskFrontmatter = z.infer<typeof vaultTaskFrontmatterSchema>;

/** Fixed serialization order per type (deterministic Git diffs). */
export const VAULT_FRONTMATTER_KEY_ORDER: Record<VaultEntityType, readonly string[]> = {
  task: ["ql_schema", "type", "id", "title", "status", "priority", "difficulty", "project_id", "section_id", "parent_task_id", "sort_key", "scheduled_date", "due_date", "due_at", "timezone", "completed_at", "stat_id", "reward_mode", "recurrence", "tag_ids", "tags", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  project: ["ql_schema", "type", "id", "title", "color", "icon", "sort_key", "default_stat_id", "archived_at", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  section: ["ql_schema", "type", "id", "project_id", "title", "sort_key", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  tag: ["ql_schema", "type", "id", "title", "color", "default_stat_id", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  habit: ["ql_schema", "type", "id", "project_id", "title", "tag_ids", "tags", "stat_id", "difficulty", "recurrence", "active_from", "archived_at", "shield_enabled", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  reward: ["ql_schema", "type", "id", "title", "price_gold", "kind", "icon", "sort_key", "enabled", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  stat: ["ql_schema", "type", "id", "key", "title", "icon", "color", "sort_key", "xp_total", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
  character: ["ql_schema", "type", "id", "display_name", "xp_total", "gold_balance", "created_at", "updated_at", "deleted_at", "updated_by_device_id"],
};

/** Per-type known keys plus the shared discriminators. */
export const KNOWN_FRONTMATTER_KEYS: Record<VaultEntityType, ReadonlySet<string>> = Object.fromEntries(
  VAULT_ENTITY_TYPES.map((type) => [type, new Set(VAULT_FRONTMATTER_KEY_ORDER[type])]),
) as unknown as Record<VaultEntityType, ReadonlySet<string>>;

/** Local recurrence datetime is re-exported for YAML scalar documentation. */
export { localDateTimeSchema };

/** Character domain schema is the single source of truth for character.md. */
export { characterSchema };
