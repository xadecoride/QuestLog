import { LocalCommands } from "../application/commands";
import type { WorkspaceDatabase } from "../db/database";
import { z } from "../schema";
import {
  createSchemas, editorSaveSchema, habitLogSchema, habitUpdateSchema,
  inventoryPurchaseSchema, placementSchema, quickAddSchema, reorderTaskSchema, restoreSchema, taskOccurrenceSchema,
  taskSchema, updateSchemas, uuidSchema,
  type AuthoritativePurchase, type EntityMap, type EntityType, type HabitLog, type InventoryPurchase, type ScheduleRevision, type Task, type TaskOccurrence,
} from "../domain/contracts";
import { DomainError } from "../domain/errors";
import { newId } from "../domain/ids";
import { balancedKeys, comparePosition, keyBetween, samePlacement } from "../domain/position";
import { recommendedStats } from "../domain/stats";
import { nextEffectiveFrom } from "../domain/schedule";
import { assertRevisionBoundary } from "../domain/schedule";
import { validateTaskTree } from "../domain/validation";
import { validateOccurrence } from "../domain/recurrence";
import { buildAiContext } from "../ai/prompt";
import { acceptAiDraftsSchema, orderedReviewDrafts, revalidateReview, type AcceptAiDraftsInput, type AcceptAiDraftsResult } from "../ai/review";
import type { VaultRepository } from "./repository";
import { VaultEconomyStore } from "./economy-store";

type Patch = Record<string, unknown>;
type SortableKind = "task" | "project" | "section" | "reward" | "character_stat";

export interface VaultCommandHooks {
  /** Persist staging/ledger changes and rebuild the reactive read model. */
  onChange: () => Promise<void>;
}

const acceptMemo = new Map<string, Promise<AcceptAiDraftsResult>>();

function withoutUndefined(value: Patch): Patch {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

const purchaseInputSchema = z.strictObject({
  purchase_id: uuidSchema, quantity: z.number().int().min(1).max(100),
});

/**
 * Vault Mode command adapter (stage "UI → Vault").
 *
 * It subclasses LocalCommands so existing components keep the exact same
 * nominal type, but every mutation is implemented over VaultRepository
 * (Markdown files + transactional journal) and VaultEconomyStore
 * (`.questlog/staging` + append-only ledger). Entity edits never touch
 * IndexedDB; only device-local UI preferences remain in the Dexie
 * `ui_preferences` table, exactly as in the frozen backup contract.
 */
export class VaultUiCommands extends LocalCommands {
  constructor(
    db: WorkspaceDatabase,
    deviceId: string,
    private readonly repo: VaultRepository,
    private readonly store: VaultEconomyStore,
    private readonly hooks: VaultCommandHooks,
  ) {
    super(db, deviceId);
  }

  private get collections() {
    return this.repo.collections();
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private async changed(): Promise<void> {
    await this.hooks.onChange();
  }

  private requireTask(id: string, allowDeleted = false): Task {
    const task = this.collections.task.find((item) => item.id === id);
    if (!task) throw new DomainError("NOT_FOUND");
    if (!allowDeleted && task.deleted_at !== null) throw new DomainError("DELETED");
    return task;
  }

  private requireEntity<K extends EntityType>(kind: K, id: string, allowDeleted = false): EntityMap[K] {
    const list = this.collections[kind] as EntityMap[K][];
    const entity = list.find((item) => item.id === id);
    if (!entity) throw new DomainError("NOT_FOUND");
    if (!allowDeleted && (entity as { deleted_at: string | null }).deleted_at !== null) throw new DomainError("DELETED");
    return entity;
  }

  private siblingsFor(kind: SortableKind, candidate: Patch, excludeId?: string) {
    const list = this.collections[kind] as Array<{ id: string; sort_key: string; deleted_at: string | null } & Patch>;
    return list
      .filter((item) => item.id !== excludeId && item.deleted_at === null && (
        kind === "task" ? samePlacement(item as never, candidate as never)
          : kind === "section" ? item.project_id === candidate.project_id
            : true
      ))
      .sort(comparePosition);
  }

  private async nextSortKey(kind: SortableKind, candidate: Patch): Promise<string> {
    const siblings = this.siblingsFor(kind, candidate);
    const last = siblings[siblings.length - 1]?.sort_key ?? null;
    const key = keyBetween(last, null);
    if (key) return key;
    const keys = balancedKeys(siblings.length + 1);
    await this.repo.transaction(async (tx) => {
      for (let index = 0; index < siblings.length; index += 1) {
        const item = siblings[index]!;
        tx.upsert({
          ...(item as unknown as EntityMap[EntityType]),
          sort_key: keys[index < siblings.length ? index : index + 1]!,
          updated_at: this.nowIso(), updated_by_device_id: this.deviceId,
        } as never);
      }
    });
    return keys[keys.length - 1]!;
  }

  private async updateTaskEntity(task: Task, patch: Partial<Task>): Promise<Task> {
    const next = taskSchema.parse({ ...task, ...patch, updated_at: this.nowIso(), updated_by_device_id: this.deviceId });
    await this.repo.transaction(async (tx) => { tx.upsert(next); });
    return this.repo.task(task.id) ?? next;
  }

  private async setTaskStatus(id: string, status: Task["status"]): Promise<Task> {
    const task = this.requireTask(id);
    if (task.status === status) return task;
    if (task.recurrence && status !== "cancelled") throw new DomainError("INVALID_STATE");
    if (status === "completed" && task.status !== "open") throw new DomainError("INVALID_STATE");
    const updated = await this.updateTaskEntity(task, {
      status, completed_at: status === "completed" ? this.nowIso() : null,
    });
    return updated;
  }

  // ---- generic entity surface ------------------------------------------------

  async create<K extends EntityType>(kind: K, input: unknown): Promise<EntityMap[K]> {
    const raw = withoutUndefined({ ...(input as Patch) });
    if (kind === "character_stat") {
      const key = String(raw.key ?? "");
      if (this.collections.character_stat.some((stat) => stat.key === key)) throw new DomainError("STAT_KEY_CONFLICT");
    }
    if (kind === "task" || kind === "project" || kind === "section" || kind === "reward" || kind === "character_stat") {
      const parsed = (createSchemas[kind] as { parse(value: unknown): unknown }).parse(raw) as Patch;
      if (typeof raw.sort_key !== "string") raw.sort_key = await this.nextSortKey(kind, { ...parsed, ...raw });
    }
    const created = await this.repo.create(kind, raw);
    await this.changed();
    return created;
  }

  async update<K extends EntityType>(kind: K, id: string, input: unknown): Promise<EntityMap[K]> {
    uuidSchema.parse(id);
    const parsed = updateSchemas[kind].parse(input) as Patch;
    const patch = withoutUndefined(parsed);
    if (Object.keys(patch).length === 0) throw new DomainError("INVALID_PATCH");
    if (kind === "task" && Object.hasOwn(patch, "recurrence")) throw new DomainError("INVALID_PATCH");
    const updated = await this.repo.update(kind, id, patch);
    await this.changed();
    return updated;
  }

  async delete<K extends EntityType>(kind: K, id: string): Promise<EntityMap[K]> {
    const current = this.requireEntity(kind, id, true);
    if (current.deleted_at !== null) return current;
    await this.assertCanDelete(kind, id);
    await this.repo.delete(kind, id);
    await this.changed();
    return this.requireEntity(kind, id, true);
  }

  async restore<K extends EntityType>(kind: K, id: string, input: unknown): Promise<EntityMap[K]> {
    const expected = restoreSchema.parse(input);
    const current = this.requireEntity(kind, id, true);
    if (current.deleted_at !== expected.expected_deleted_at || current.sync_version !== expected.tombstone_sync_version) {
      throw new DomainError("STALE_RESTORE");
    }
    this.assertRestoreReferences(kind, current);
    await this.repo.restore(kind, id);
    await this.changed();
    return this.requireEntity(kind, id, true);
  }

  private async assertCanDelete(kind: EntityType, id: string): Promise<void> {
    if (kind === "character_stat") {
      const refs = [
        ...this.collections.task, ...this.collections.project, ...this.collections.tag, ...this.collections.habit,
      ].some((item) => (item as unknown as { stat_id?: string | null; default_stat_id?: string | null }).stat_id === id
        || (item as unknown as { default_stat_id?: string | null }).default_stat_id === id);
      if (refs) throw new DomainError("HAS_REFERENCES");
      const ledger = await this.store.loadLedger();
      const staging = await this.store.loadStaging();
      if (ledger.ledger.some((row) => row.stat_id === id) || ledger.completions.some((row) => row.stat_id_snapshot === id)
        || staging.estimates.some((row) => row.stat_id === id) || staging.occurrenceEstimates.some((row) => row.stat_id === id)) {
        throw new DomainError("HAS_REFERENCES");
      }
    }
    if (kind === "reward") {
      const ledger = await this.store.loadLedger();
      const staging = await this.store.loadStaging();
      if (ledger.purchases.some((row) => row.reward_id === id)
        || staging.commands.some((row) => row.kind === "reward.purchase" && row.reward_id === id)) {
        throw new DomainError("HAS_REFERENCES");
      }
    }
  }

  private assertRestoreReferences(kind: EntityType, entity: EntityMap[EntityType]): void {
    const alive = (list: Array<{ id: string; deleted_at: string | null }>, id: string | null) =>
      id === null || list.some((item) => item.id === id && item.deleted_at === null);
    const aliveProject = (id: string | null) => id === null || this.collections.project.some((item) => item.id === id && item.deleted_at === null && item.archived_at === null);
    if (kind === "task") {
      const task = entity as Task;
      if (!aliveProject(task.project_id)) throw new DomainError("INVALID_REFERENCE");
      if (task.section_id !== null) {
        const section = this.collections.section.find((item) => item.id === task.section_id && item.deleted_at === null);
        if (!section || section.project_id !== task.project_id) throw new DomainError("INVALID_REFERENCE");
      }
      if (task.parent_task_id !== null) {
        const parent = this.collections.task.find((item) => item.id === task.parent_task_id && item.deleted_at === null);
        if (!parent || parent.project_id !== task.project_id) throw new DomainError("INVALID_REFERENCE");
      }
      if (task.tag_ids.some((tagId) => !alive(this.collections.tag, tagId))) throw new DomainError("INVALID_REFERENCE");
      if (task.stat_id && !alive(this.collections.character_stat, task.stat_id)) throw new DomainError("INVALID_REFERENCE");
      validateTaskTree([
        ...this.collections.task.map((item) => item.id === task.id ? { ...item, deleted_at: null } : item),
      ]);
    }
    if (kind === "section") {
      const section = entity as EntityMap["section"];
      if (!aliveProject(section.project_id)) throw new DomainError("INVALID_REFERENCE");
    }
    if (kind === "habit") {
      const habit = entity as EntityMap["habit"];
      if (!aliveProject(habit.project_id)) throw new DomainError("INVALID_REFERENCE");
      if (habit.tag_ids.some((tagId) => !alive(this.collections.tag, tagId))) throw new DomainError("INVALID_REFERENCE");
      if (habit.stat_id && !alive(this.collections.character_stat, habit.stat_id)) throw new DomainError("INVALID_REFERENCE");
    }
    if (kind === "project" || kind === "tag") {
      const defaultStat = (entity as unknown as { default_stat_id: string | null }).default_stat_id;
      if (defaultStat && !alive(this.collections.character_stat, defaultStat)) throw new DomainError("INVALID_REFERENCE");
    }
  }

  // ---- task commands --------------------------------------------------------

  async moveTask(id: string, input: unknown): Promise<Task> {
    const placement = placementSchema.parse(input);
    const current = this.requireTask(id);
    if (placement.parent_task_id !== null) {
      const descendants = new Set([id]);
      for (let changed = true; changed;) {
        changed = false;
        for (const task of this.collections.task) {
          if (task.parent_task_id && descendants.has(task.parent_task_id) && !descendants.has(task.id)) {
            descendants.add(task.id); changed = true;
          }
        }
      }
      if (descendants.has(placement.parent_task_id)) throw new DomainError("CYCLE");
      if (this.collections.task.some((task) => descendants.has(task.id) && task.deleted_at !== null)) throw new DomainError("HAS_REFERENCES");
    }
    await this.repo.moveTask(id, placement);
    await this.changed();
    return this.repo.task(id) ?? current;
  }

  async reorderTask(id: string, input: unknown): Promise<Task> {
    const data = reorderTaskSchema.parse(input);
    const current = this.requireTask(id);
    if (current.id !== data.expected.id || JSON.stringify(current) !== JSON.stringify(data.expected)) throw new DomainError("STALE_EDIT");
    if (data.anchor?.id === id) throw new DomainError("INVALID_REFERENCE");
    if (data.anchor && (!samePlacement(data.anchor, data.placement) || data.anchor.deleted_at !== null)) throw new DomainError("INVALID_REFERENCE");
    const siblings = this.collections.task
      .filter((task) => task.id !== id && task.deleted_at === null && samePlacement(task, data.placement))
      .sort(comparePosition);
    let index = data.side === "before" ? 0 : siblings.length;
    if (data.anchor) {
      const found = siblings.findIndex((task) => task.id === data.anchor!.id);
      if (found < 0 || JSON.stringify(siblings[found]) !== JSON.stringify(taskSchema.parse(data.anchor))) throw new DomainError("STALE_EDIT");
      index = found + (data.side === "after" ? 1 : 0);
    }
    let sortKey = keyBetween(siblings[index - 1]?.sort_key ?? null, siblings[index]?.sort_key ?? null);
    if (sortKey === null) {
      const keys = balancedKeys(siblings.length + 1);
      const at = this.nowIso();
      await this.repo.transaction(async (tx) => {
        for (let i = 0; i < siblings.length; i += 1) {
          tx.upsert({ ...siblings[i]!, sort_key: keys[i < index ? i : i + 1]!, updated_at: at, updated_by_device_id: this.deviceId });
        }
      });
      sortKey = keys[index]!;
    }
    if (!samePlacement(current, data.placement)) await this.repo.moveTask(id, data.placement);
    const updated = await this.repo.update("task", id, { sort_key: sortKey });
    await this.changed();
    return updated;
  }

  createTask(input: unknown) { return this.create("task", input); }
  createHabit(input: unknown) { return this.create("habit", input); }

  async updateTask(id: string, input: unknown): Promise<Task> {
    uuidSchema.parse(id);
    const parsed = updateSchemas.task.parse(input) as Patch;
    const patch = withoutUndefined(parsed);
    if (Object.keys(patch).length === 0) throw new DomainError("INVALID_PATCH");
    if (patch.recurrence === null) throw new DomainError("INVALID_PATCH");
    const current = this.requireTask(id);
    const accepted = (await this.store.loadLedger()).completions;
    if (Object.hasOwn(patch, "recurrence") && current.recurrence) {
      const rule = patch.recurrence as { dtstart_local: string; tzid: string; rrule: string };
      if (JSON.stringify(rule) !== JSON.stringify({ dtstart_local: current.recurrence.dtstart_local, tzid: current.recurrence.tzid, rrule: current.recurrence.rrule })) {
        const effectiveFrom = nextEffectiveFrom(rule.dtstart_local, rule.tzid, Date.now());
        assertRevisionBoundary(
          accepted.filter((row) => row.subject_type === "task_occurrence" && row.subject_key.startsWith(`task-occurrence:${id}:`)).map((row) => {
            const parts = row.subject_key.split(":");
            return { scheduled_local_at: parts[3] ?? "" };
          }),
          effectiveFrom,
        );
      }
    } else if (Object.hasOwn(patch, "recurrence")) {
      const rule = patch.recurrence as { dtstart_local: string; tzid: string; rrule: string };
      assertRevisionBoundary(
        accepted.filter((row) => row.subject_type === "task_occurrence" && row.subject_key.startsWith(`task-occurrence:${id}:`)).map((row) => {
          const parts = row.subject_key.split(":");
          return { scheduled_local_at: parts[3] ?? "" };
        }),
        rule.dtstart_local,
      );
    }
    const updated = await this.repo.update("task", id, patch);
    await this.changed();
    return updated;
  }

  async updateHabit(id: string, input: unknown): Promise<EntityMap["habit"]> {
    uuidSchema.parse(id);
    const parsed = habitUpdateSchema.parse(input) as Patch;
    const patch = withoutUndefined(parsed);
    if (Object.keys(patch).length === 0) throw new DomainError("INVALID_PATCH");
    const current = this.requireEntity("habit", id);
    if (patch.recurrence) {
      const rule = patch.recurrence as { dtstart_local: string; tzid: string; rrule: string };
      if (JSON.stringify(rule) !== JSON.stringify({ dtstart_local: current.recurrence.dtstart_local, tzid: current.recurrence.tzid, rrule: current.recurrence.rrule })) {
        if (current.archived_at !== null) throw new DomainError("ARCHIVED");
        const effectiveFrom = nextEffectiveFrom(rule.dtstart_local, rule.tzid, Date.now());
        const ledger = await this.store.loadLedger();
        const staging = await this.store.loadStaging();
        assertRevisionBoundary([
          ...ledger.habitLogs.filter((log) => log.habit_id === id),
          ...staging.occurrenceEstimates.filter((item) => item.owner_type === "habit" && item.owner_id === id)
            .map((item) => ({ scheduled_local_at: item.occurrence_key })),
        ], effectiveFrom);
      } else {
        delete patch.recurrence;
      }
    }
    if (Object.keys(patch).length === 0) return current;
    const updated = await this.repo.update("habit", id, patch);
    await this.changed();
    return updated;
  }

  async setHabitArchived(id: string, archived: boolean): Promise<EntityMap["habit"]> {
    const habit = this.requireEntity("habit", id);
    const at = archived ? this.nowIso() : null;
    if (habit.archived_at === at) return habit;
    const updated = await this.repo.update("habit", id, { archived_at: at });
    await this.changed();
    return updated;
  }

  async completeTask(id: string): Promise<Task> {
    uuidSchema.parse(id);
    const task = this.requireTask(id);
    if (task.recurrence) throw new DomainError("INVALID_STATE");
    if (task.status === "completed") return task;
    if (task.status !== "open") throw new DomainError("INVALID_STATE");
    let staged = false;
    try {
      await this.store.stageTaskCompletion(id);
      staged = true;
    } catch (error) {
      if (!(error instanceof DomainError && error.code === "OCCURRENCE_EXISTS")) throw error;
      // A confirmed/legacy completion stays paid once; the status change still happens.
    }
    try {
      const updated = await this.setTaskStatus(id, "completed");
      await this.changed();
      return updated;
    } catch (error) {
      if (staged) await this.store.stageReopenTask(id).catch(() => undefined);
      throw error;
    }
  }

  async reopenTask(id: string): Promise<Task> {
    uuidSchema.parse(id);
    const task = this.requireTask(id);
    if (task.status === "open") return task;
    await this.store.stageReopenTask(id);
    const updated = await this.setTaskStatus(id, "open");
    await this.changed();
    return updated;
  }

  async cancelTask(id: string): Promise<Task> {
    uuidSchema.parse(id);
    const task = this.requireTask(id);
    if (task.status === "cancelled") return task;
    const updated = await this.setTaskStatus(id, "cancelled");
    await this.changed();
    return updated;
  }

  async saveTask(id: string, input: unknown): Promise<Task> {
    uuidSchema.parse(id);
    const data = editorSaveSchema.parse(input);
    const current = this.requireTask(id);
    if (JSON.stringify(taskSchema.parse(current)) !== JSON.stringify(data.expected)) throw new DomainError("STALE_EDIT");
    if (data.placement && !samePlacement(current, data.placement)) await this.moveTask(id, data.placement);
    if (Object.keys(data.patch).length) await this.updateTask(id, data.patch);
    let next = this.requireTask(id);
    if (data.status && data.status !== next.status) {
      if (data.status === "completed") next = await this.completeTask(id);
      else if (data.status === "open") next = await this.reopenTask(id);
      else next = await this.cancelTask(id);
    }
    return next;
  }

  async quickAdd(input: unknown): Promise<Task> {
    const data = quickAddSchema.parse(input);
    const tags = [...this.collections.tag];
    const ids = new Set(data.task.tag_ids);
    for (const title of data.tag_titles) {
      const found = tags.find((tag) => tag.deleted_at === null && tag.title.toLocaleLowerCase() === title.toLocaleLowerCase());
      const tag = found ?? await this.repo.create("tag", { title });
      if (!found) tags.push(tag);
      ids.add(tag.id);
    }
    const task = await this.createTask({ ...data.task, tag_ids: [...ids] });
    return task;
  }

  deleteTask(id: string) { return this.delete("task", id); }
  restoreTask(id: string, input: unknown) { return this.restore("task", id, input); }

  // ---- recurrence occurrences ------------------------------------------------

  private async revisionForOccurrence(ownerType: "task" | "habit", ownerId: string, revisionId: string): Promise<ScheduleRevision> {
    const ledger = await this.store.loadLedger();
    const revision = ledger.scheduleRevisions.find((row) => row.id === revisionId);
    if (!revision || revision.owner_type !== ownerType || revision.owner_id !== ownerId) throw new DomainError("INVALID_REFERENCE");
    return revision;
  }

  async completeTaskOccurrence(id: string, occurrenceKey: string): Promise<TaskOccurrence> {
    uuidSchema.parse(id);
    const task = this.requireTask(id);
    if (!task.recurrence) throw new DomainError("NOT_RECURRING");
    if (task.status === "cancelled") throw new DomainError("INVALID_STATE");
    validateOccurrence(task.recurrence, occurrenceKey);
    const revision = await this.revisionForOccurrence("task", id, task.recurrence.schedule_revision_id);
    if (occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
    const commandId = await this.store.stageTaskOccurrenceCompletion(id, occurrenceKey);
    await this.changed();
    const staging = await this.store.loadStaging();
    const command = staging.commands.find((row) => row.command_id === commandId);
    const occurrenceId = command && command.kind === "task_occurrence.complete" ? command.occurrence_id : newId();
    const now = this.nowIso();
    return taskOccurrenceSchema.parse({
      id: occurrenceId, workspace_id: this.repo.workspaceId, created_at: now, updated_at: now,
      deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId,
      task_id: id, schedule_revision_id: revision.id, occurrence_key: occurrenceKey,
      scheduled_local_at: occurrenceKey, completed_at: now,
    });
  }

  async completeHabitOccurrence(id: string, occurrenceKey: string): Promise<HabitLog> {
    uuidSchema.parse(id);
    const habit = this.requireEntity("habit", id);
    if (habit.archived_at !== null) throw new DomainError("ARCHIVED");
    if (occurrenceKey < habit.active_from) throw new DomainError("INVALID_OCCURRENCE");
    const occurrence = validateOccurrence(habit.recurrence, occurrenceKey);
    if (Date.parse(occurrence.scheduled_at) > Date.now()) throw new DomainError("FUTURE_OCCURRENCE");
    const revision = await this.revisionForOccurrence("habit", id, habit.recurrence.schedule_revision_id);
    if (occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
    const commandId = await this.store.stageHabitCompletion(id, occurrenceKey);
    await this.changed();
    const staging = await this.store.loadStaging();
    const command = staging.commands.find((row) => row.command_id === commandId);
    const now = this.nowIso();
    const logId = command && command.kind === "habit.complete" ? command.log_id : newId();
    return habitLogSchema.parse({
      id: logId, workspace_id: this.repo.workspaceId, created_at: now, updated_at: now,
      deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId,
      habit_id: id, schedule_revision_id: revision.id, occurrence_key: occurrenceKey,
      scheduled_local_at: occurrenceKey, status: "completed", completed_at: now, shield_purchase_id: null,
    });
  }

  // ---- shop / economy commands ---------------------------------------------

  async createReward(input: unknown) { return this.create("reward", input); }
  async updateReward(id: string, input: unknown) { return this.update("reward", id, input); }
  async deleteReward(id: string) { return this.delete("reward", id); }
  async restoreReward(id: string, input: unknown) { return this.restore("reward", id, input); }

  async purchaseReward(rewardId: string, input: unknown): Promise<InventoryPurchase> {
    uuidSchema.parse(rewardId);
    const data = purchaseInputSchema.parse(input);
    const reward = this.requireEntity("reward", rewardId);
    const commandId = await this.store.stagePurchase(rewardId, data.quantity);
    await this.changed();
    const staging = await this.store.loadStaging();
    const command = staging.commands.find((row) => row.command_id === commandId);
    if (!command || command.kind !== "reward.purchase") throw new DomainError("NOT_FOUND");
    const now = this.nowIso();
    const total = reward.price_gold * command.quantity;
    return inventoryPurchaseSchema.parse({
      id: command.purchase_id, workspace_id: this.repo.workspaceId, created_at: now, updated_at: now,
      deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId,
      reward_id: rewardId, reward_title_snapshot: reward.title, reward_kind_snapshot: reward.kind,
      unit_price_gold: reward.price_gold, quantity: command.quantity, total_price_gold: total,
      remaining_quantity: command.quantity, status: "pending", purchased_at: now, redeemed_at: null,
      command_id: command.command_id,
    });
  }

  async freezeHabitOccurrence(id: string, occurrenceKey: string, purchaseId: string): Promise<HabitLog> {
    uuidSchema.parse(id); uuidSchema.parse(purchaseId);
    const commandId = await this.store.stageHabitFreeze(id, occurrenceKey, purchaseId);
    await this.changed();
    const staging = await this.store.loadStaging();
    const command = staging.commands.find((row) => row.command_id === commandId);
    const habit = this.requireEntity("habit", id);
    const now = this.nowIso();
    const logId = command && command.kind === "habit.freeze" ? command.log_id : newId();
    const revisionId = command && command.kind === "habit.freeze" ? command.schedule_revision_id : habit.recurrence.schedule_revision_id;
    return habitLogSchema.parse({
      id: logId, workspace_id: this.repo.workspaceId, created_at: now, updated_at: now,
      deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId,
      habit_id: id, schedule_revision_id: revisionId, occurrence_key: occurrenceKey,
      scheduled_local_at: occurrenceKey, status: "frozen", completed_at: null, shield_purchase_id: purchaseId,
    });
  }

  async redeemPurchase(purchaseId: string): Promise<AuthoritativePurchase> {
    uuidSchema.parse(purchaseId);
    await this.store.stageRedeem(purchaseId);
    await this.changed();
    const ledger = await this.store.loadLedger();
    const purchase = ledger.purchases.find((row) => row.id === purchaseId);
    if (!purchase) throw new DomainError("NOT_FOUND");
    return purchase;
  }

  async createRecommendedStats(): Promise<EntityMap["character_stat"][]> {
    const result: EntityMap["character_stat"][] = [];
    for (const initial of recommendedStats) {
      const existing = this.collections.character_stat.find((stat) => stat.key === initial.key);
      result.push(existing ?? await this.create("character_stat", { title: initial.title, key: initial.key, icon: initial.icon }));
    }
    return result;
  }

  async setUiPreferences(input: unknown) {
    const updated = await super.setUiPreferences(input);
    await this.changed();
    return updated;
  }

  // ---- AI review accept -----------------------------------------------------

  async acceptAiDrafts(input: unknown): Promise<AcceptAiDraftsResult> {
    let data: AcceptAiDraftsInput;
    try { data = acceptAiDraftsSchema.parse(input); }
    catch { throw new DomainError("AI_INBOX_INVALID"); }
    const key = `${this.repo.workspaceId}:${data.acceptance_id}`;
    const memoized = acceptMemo.get(key);
    if (memoized) return memoized;
    const acceptance = (async () => {
      const projects = this.collections.project;
      const sections = this.collections.section;
      const tags = this.collections.tag;
      const context = buildAiContext({ now: new Date(), timezone: data.timezone, locale: data.locale, projects, sections, tags });
      const response = revalidateReview(data.model, context);
      const mapping: Record<string, string> = {};
      const tasks: Task[] = [];
      for (const draft of orderedReviewDrafts(response)) {
        const created = await this.createTask({
          title: draft.title, description_md: draft.description,
          project_id: draft.project_id, section_id: draft.section_id,
          parent_task_id: draft.parent_draft_id === null ? null : mapping[draft.parent_draft_id] ?? null,
          tag_ids: draft.tag_ids, priority: draft.priority, difficulty: draft.difficulty,
          scheduled_date: draft.scheduled_date, due_date: draft.due_date, due_at: draft.due_at,
          timezone: draft.timezone, recurrence: draft.recurrence,
        });
        mapping[draft.draft_id] = created.id;
        tasks.push(created);
      }
      const habits: EntityMap["habit"][] = [];
      for (const draft of response.habits) {
        const created = await this.createHabit({
          title: draft.title, description_md: draft.description, project_id: draft.project_id,
          tag_ids: draft.tag_ids, difficulty: draft.difficulty, recurrence: draft.recurrence,
          active_from: draft.recurrence.dtstart_local.slice(0, 10),
        });
        mapping[draft.draft_id] = created.id;
        habits.push(created);
      }
      const savedTasks = tasks.map((task) => this.repo.task(task.id) ?? task);
      await this.changed();
      return { tasks: savedTasks, habits, mapping };
    })();
    acceptMemo.set(key, acceptance);
    acceptance.catch(() => { if (acceptMemo.get(key) === acceptance) acceptMemo.delete(key); });
    return acceptance;
  }
}

export type { Patch };
