import Dexie, { type Table } from "dexie";
import type { ActivityCompletion, AuthoritativePurchase, EntityMap, EntityShadow, EntityType, HabitLog, HabitStreak, InventoryPurchase, LocalIdentity, QueueEntry, Reward, SyncMeta, TaskOccurrence } from "../domain/contracts";
import type { scheduleRevisionSchema } from "../domain/contracts";
import { workspaceIdSchema, type uiPreferencesSchema } from "../domain/contracts";
import type { z } from "../schema";
import type { FrozenRequest, StoredReceipt, SyncControl } from "../sync/state";
import type { Character, CompletionEstimate, Ledger, OccurrenceEstimate } from "../domain/economy";

// Released v1: add a new version for future tables or indexes; never edit in place.
export const workspaceStoresV1 = {
  projects: "&id, sort_key, archived_at, updated_at",
  sections: "&id, project_id, [project_id+sort_key], updated_at",
  tasks: "&id, project_id, section_id, parent_task_id, status, scheduled_date, due_date, due_at, [status+scheduled_date], [project_id+status], [parent_task_id+sort_key], *tag_ids, updated_at",
  tags: "&id, title, updated_at",
  sync_queue: "&id, entity_id, [state+created_at], next_retry_at",
  entity_shadows: "&[entity_type+entity_id]",
  sync_meta: "&workspace_id",
} as const;
export const workspaceStoresV2 = { ...workspaceStoresV1, activity_completions: "&id, &[subject_type+subject_key], completed_at" } as const;
export const workspaceStoresV3 = { ...workspaceStoresV2, sync_control: "&slot", sync_requests: "&id", sync_receipts: "&id" } as const;
export const workspaceStoresV4 = { ...workspaceStoresV3, authoritative_completions: "&id, &subject_key, completed_at", economy_ledger: "&id, &award_key, source_id", characters: "&id", completion_estimates: "&id, &task_id, command_id" } as const;
export const workspaceStoresV5 = { ...workspaceStoresV4, character_stats: "&id, &key, sort_key, updated_at", ui_preferences: "&slot" } as const;
export const workspaceStoresV6 = {
  ...workspaceStoresV5,
  habits: "&id, project_id, archived_at, updated_at",
  schedule_revisions: "&id, [owner_type+owner_id], effective_from",
  task_occurrences: "&id, task_id, &[task_id+schedule_revision_id+occurrence_key]",
  habit_logs: "&id, habit_id, scheduled_local_at, &[habit_id+schedule_revision_id+occurrence_key]",
  occurrence_estimates: "&id, &subject_key, command_id",
  authoritative_task_occurrences: "&id, task_id, &[task_id+schedule_revision_id+occurrence_key]",
  authoritative_habit_logs: "&id, habit_id, scheduled_local_at, &[habit_id+schedule_revision_id+occurrence_key]",
  authoritative_habit_streaks: "&id, &subject_key, &[habit_id+schedule_revision_id+occurrence_key]",
} as const;
export const workspaceStoresV7 = {
  ...workspaceStoresV6,
  rewards: "&id, kind, enabled, sort_key, updated_at",
  inventory_purchases: "&id, &command_id, reward_id, status, purchased_at",
  authoritative_purchases: "&id, &command_id, reward_id, status, purchased_at",
} as const;
const tableNames = { task: "tasks", project: "projects", section: "sections", tag: "tags", character_stat: "character_stats", habit: "habits", reward: "rewards" } as const;

export class WorkspaceDatabase extends Dexie {
  readonly workspaceId: string;
  declare tasks: Table<EntityMap["task"], string>;
  declare projects: Table<EntityMap["project"], string>;
  declare sections: Table<EntityMap["section"], string>;
  declare tags: Table<EntityMap["tag"], string>;
  declare sync_queue: Table<QueueEntry, string>;
  declare entity_shadows: Table<EntityShadow, [EntityType, string]>;
  declare sync_meta: Table<SyncMeta, string>;
  declare activity_completions: Table<ActivityCompletion, string>;
  declare sync_control: Table<SyncControl, string>;
  declare sync_requests: Table<FrozenRequest, string>;
  declare sync_receipts: Table<StoredReceipt, string>;
  declare authoritative_completions: Table<ActivityCompletion, string>;
  declare economy_ledger: Table<Ledger, string>;
  declare characters: Table<Character, string>;
  declare completion_estimates: Table<CompletionEstimate, string>;
  declare character_stats: Table<EntityMap["character_stat"], string>;
  declare ui_preferences: Table<z.infer<typeof uiPreferencesSchema>, string>;
  declare habits: Table<EntityMap["habit"], string>;
  declare schedule_revisions: Table<z.infer<typeof scheduleRevisionSchema>, string>;
  declare task_occurrences: Table<TaskOccurrence, string>;
  declare habit_logs: Table<HabitLog, string>;
  declare occurrence_estimates: Table<OccurrenceEstimate, string>;
  declare authoritative_task_occurrences: Table<TaskOccurrence, string>;
  declare authoritative_habit_logs: Table<HabitLog, string>;
  declare authoritative_habit_streaks: Table<HabitStreak, string>;
  declare rewards: Table<Reward, string>;
  declare inventory_purchases: Table<InventoryPurchase, string>;
  declare authoritative_purchases: Table<AuthoritativePurchase, string>;

  constructor(workspaceId: string) {
    const validId = workspaceIdSchema.parse(workspaceId);
    super(`questlog::${validId}`);
    this.workspaceId = validId;
    this.version(1).stores(workspaceStoresV1);
    this.version(2).stores(workspaceStoresV2).upgrade(async (transaction) => {
      await transaction.table("sync_meta").toCollection().modify({ schema_version: 2 });
    });
    this.version(3).stores(workspaceStoresV3);
    this.version(4).stores(workspaceStoresV4);
    this.version(5).stores(workspaceStoresV5);
    this.version(6).stores(workspaceStoresV6);
    this.version(7).stores(workspaceStoresV7);
  }

  entities<K extends EntityType>(kind: K): Table<EntityMap[K], string> {
    return this.table(tableNames[kind]);
  }
}

export class LocalRegistry extends Dexie {
  declare workspaces: Table<LocalIdentity, string>;

  constructor() {
    super("questlog::local-registry");
    this.version(1).stores({ workspaces: "&slot" });
  }
}
