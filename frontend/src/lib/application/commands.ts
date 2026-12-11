import type { WorkspaceDatabase } from "../db/database";
import { z } from "../schema";
import { completionSchema, createSchemas, editorSaveSchema, entitySchemas, habitLogSchema, habitUpdateSchema, inventoryPurchaseSchema, placementSchema, quickAddSchema, queueSchema, reorderTaskSchema, restoreSchema, scheduleRevisionSchema, syncMetaSchema, taskOccurrenceSchema, taskPatchGroups, taskSchema, updateSchemas, uuidSchema,
  type EntityBase, type EntityMap, type EntityType, type QueueEntry, type ScheduleRevision, type Task } from "../domain/contracts";
import { DomainError } from "../domain/errors";
import { newId } from "../domain/ids";
import { effectiveDeadline } from "../domain/task-dates";
import { assertUnreferenced, requireEntity, validateReferences, validateTaskTree } from "../domain/validation";
import { balancedKeys, comparePosition, keyBetween, samePlacement } from "../domain/position";
import { estimateSchema, occurrenceEstimateSchema } from "../domain/economy";
import { completionOnTime, habitAward, taskAward } from "../domain/task-award";
import { assignedStat, recommendedStats } from "../domain/stats";
import { defaultUiPreferences, uiPreferencesSchema } from "../domain/contracts";
import { assertRevisionBoundary, nextEffectiveFrom, revisionOf } from "../domain/schedule";
import { streakCount } from "../domain/habit-progress";
import { validateOccurrence } from "../domain/recurrence";
import { buildAiContext } from "../ai/prompt";
import { acceptAiDraftsSchema, orderedReviewDrafts, revalidateReview, type AcceptAiDraftsInput, type AcceptAiDraftsResult } from "../ai/review";
import type { VaultRepository } from "../vault/repository";
type Patch = Record<string, unknown>;

/**
 * Session-scoped Accept memo (§5.11 / ADR-032). Drafts are never persisted, so
 * a durable receipt would guard against a retry that cannot happen after reload;
 * this map only stops a double-click or an in-session repeat from creating a
 * second batch. A failed accept removes the entry so the user can retry after
 * fixing the edited tree. The workspace id is part of the key because the same
 * acceptance id must not leak across restored spaces in one tab.
 */
const acceptMemo = new Map<string, Promise<AcceptAiDraftsResult>>();

function groupedPatch(kind: EntityType, entity: EntityMap[EntityType], patch: Patch): Patch {
  const result = { ...patch };
  if (kind === "task") {
    const values = entity as unknown as Patch;
    for (const group of taskPatchGroups) {
      if (group.some((field) => Object.hasOwn(patch, field))) for (const field of group) result[field] = values[field];
    }
  } else if (kind === "project" && (Object.hasOwn(patch, "title") || Object.hasOwn(patch, "description"))) {
    const project = entity as EntityMap["project"];
    result.title = project.title; result.description = project.description;
  } else if (kind === "reward" && (Object.hasOwn(patch, "title") || Object.hasOwn(patch, "description"))) {
    const reward = entity as EntityMap["reward"];
    result.title = reward.title; result.description = reward.description;
  }
  return result;
}

function requireOccurrence(rule: { dtstart_local: string; tzid: string; rrule: string; schedule_revision_id: string }, occurrenceKey: string) {
  try { return validateOccurrence(rule, occurrenceKey); } catch { throw new DomainError("INVALID_OCCURRENCE"); }
}

export class LocalCommands {
  constructor(readonly db: WorkspaceDatabase, readonly deviceId: string, private readonly now: () => number = Date.now) {
    uuidSchema.parse(deviceId);
  }

  private transaction<T>(run: () => Promise<T>): Promise<T> {
    // All reference reads, tree writes, HLC and queue inserts share this transaction.
    return this.db.transaction("rw", this.db.tables, async () => {
      const meta = syncMetaSchema.parse(await this.db.sync_meta.get(this.db.workspaceId));
      if (meta.workspace_id !== this.db.workspaceId || meta.device_id !== this.deviceId) throw new DomainError("WORKSPACE_MISMATCH");
      return run();
    });
  }

  private async stamp(advancePhysical = false) {
    const meta = syncMetaSchema.parse(await this.db.sync_meta.get(this.db.workspaceId));
    if (meta.device_id !== this.deviceId) throw new DomainError("WORKSPACE_MISMATCH");
    const wall = Math.max(this.now() + meta.server_time_offset_ms, meta.hlc_wall_time_ms + (advancePhysical ? 1 : 0));
    const logical = wall === meta.hlc_wall_time_ms ? meta.hlc_logical_counter + 1 : 0;
    await this.db.sync_meta.put(syncMetaSchema.parse({ ...meta, hlc_wall_time_ms: wall, hlc_logical_counter: logical }));
    return { id: newId(), at: new Date(wall).toISOString(), lww: { wall_time_ms: wall, logical_counter: logical, device_id: this.deviceId } };
  }

  private async persist<K extends EntityType>(kind: K, entity: EntityMap[K], operation: QueueEntry["operation"], payload: Patch, extra: Patch = {}): Promise<EntityMap[K]> {
    const stamp = await this.stamp(operation === "entity.delete");
    const saved = entitySchemas[kind].parse({ ...entity, updated_at: stamp.at, updated_by_device_id: this.deviceId,
      ...(operation === "entity.delete" ? { deleted_at: stamp.at } : {}),
      ...(operation === "task.complete" ? { completed_at: stamp.at } : {}),
    }) as EntityMap[K];
    let completionPayload: Patch | null = null;
    if (operation === "task.complete") {
      const existing = await this.db.activity_completions.where("[subject_type+subject_key]").equals(["task", saved.id]).first();
      const priorEstimate = await this.db.completion_estimates.where("task_id").equals(saved.id).first();
      const authoritative = await this.db.authoritative_completions.where("subject_key").equals(saved.id).first();
      const completionId = priorEstimate?.id ?? authoritative?.id ?? newId();
      const rewardPolicy = existing && !priorEstimate ? "legacy_none" : "normal";
      completionPayload = { task_id: saved.id, occurrence_key: null, completed_at: stamp.at, economy_version: 1, completion_id: completionId, reward_policy: rewardPolicy };
      if (existing) {
        if (completionSchema.parse(existing).workspace_id !== this.db.workspaceId) throw new DomainError("WORKSPACE_MISMATCH");
      } else if (!authoritative) {
        const task = saved as Task;
        const byId = new Map((await this.db.tasks.toArray()).map((item) => [item.id, item]));
        const deadline = effectiveDeadline(task, byId), onTime = completionOnTime(stamp.at, deadline);
        const award = taskAward(task.difficulty, task.priority, task.reward_mode, "normal", onTime);
        const statId = assignedStat(task, new Map((await this.db.projects.toArray()).map((item) => [item.id, item])), new Map((await this.db.tags.toArray()).map((item) => [item.id, item])));
        if (statId) await requireEntity(this.db, "character_stat", statId);
        await this.db.activity_completions.add(completionSchema.parse({
          id: completionId, workspace_id: this.db.workspaceId, subject_type: "task", subject_key: task.id,
          completed_at: stamp.at, difficulty_snapshot: task.difficulty, priority_snapshot: task.priority,
          effective_deadline_snapshot: deadline, stat_id_snapshot: statId,
          formula_version: "rpg-v1", command_id: stamp.id, created_at: stamp.at, sync_version: "0",
        }));
        await this.db.completion_estimates.add(estimateSchema.parse({ id: completionId, workspace_id: this.db.workspaceId, task_id: task.id, command_id: stamp.id, completed_at: stamp.at, formula_version: "rpg-v1", stat_id: statId,
          calculation_snapshot: { reward_policy: "normal", reward_mode: task.reward_mode, on_time: onTime, difficulty: task.difficulty, priority: task.priority, effective_deadline: deadline, xp_awarded: award.xp, gold_awarded: award.gold } }));
      }
    }
    const queue = queueSchema.parse({
      id: stamp.id, workspace_id: this.db.workspaceId, device_id: this.deviceId, entity_type: kind, entity_id: saved.id,
      operation, payload: operation === "entity.create" ? { entity: saved, ...extra } : operation === "entity.delete" ? { deleted_at: stamp.at } : completionPayload ?? (operation === "task.reopen" || operation === "task.cancel" ? { ...payload, economy_version: 1 } : { ...payload, ...extra }), base_sync_version: entity.sync_version,
      lww_stamp: { ...stamp.lww, mutation_id: stamp.id }, state: "pending", attempts: 0, next_retry_at: null,
      created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", last_error_code: null,
    });
    if (operation === "entity.create") await this.db.entities(kind).add(saved);
    else await this.db.entities(kind).put(saved);
    await this.db.sync_queue.add(queue);
    return saved;
  }

  private async protectParent(task: Task): Promise<void> {
    if (task.parent_task_id === null) return;
    const parent = await requireEntity(this.db, "task", task.parent_task_id);
    if (parent.reward_mode === "none") return;
    await this.persist("task", { ...parent, reward_mode: "none" }, "entity.patch", { patch: { reward_mode: "none" } });
  }

  private async position<K extends Exclude<EntityType, "tag" | "habit">>(kind: K, entity: EntityMap[K], anchor: Task | null = null, side: "before" | "after" = "after"): Promise<string> {
    const siblings = (await this.db.entities(kind).toArray()).filter((item) => item.id !== entity.id && !item.deleted_at && (
      kind === "task" ? samePlacement(item as Task, entity as Task) : kind === "section" ? (item as EntityMap["section"]).project_id === (entity as EntityMap["section"]).project_id : true
    )).sort(comparePosition);
    let index = side === "before" ? 0 : siblings.length;
    if (anchor) {
      const found = siblings.findIndex((item) => item.id === anchor.id);
      if (found < 0 || JSON.stringify(siblings[found]) !== JSON.stringify(taskSchema.parse(anchor))) throw new DomainError("STALE_EDIT");
      index = found + (side === "after" ? 1 : 0);
    }
    const key = keyBetween(siblings[index - 1]?.sort_key ?? null, siblings[index]?.sort_key ?? null);
    if (key) return key;
    const keys = balancedKeys(siblings.length + 1);
    for (let i = 0; i < siblings.length; i++) {
      const item = siblings[i]!, sort_key = keys[i < index ? i : i + 1]!;
      await this.persist(kind, { ...item, sort_key }, "entity.patch", { patch: { sort_key } });
    }
    return keys[index]!;
  }

  async create<K extends EntityType>(kind: K, input: unknown): Promise<EntityMap[K]> {
    const id = newId();
    const parsed = createSchemas[kind].parse(input) as Record<string, unknown>;
    const recurrence = (kind === "task" || kind === "habit") && parsed.recurrence
      ? { ...(parsed.recurrence as { dtstart_local: string; tzid: string; rrule: string }), schedule_revision_id: newId() }
      : null;
    const data = Object.fromEntries(Object.entries({ ...parsed, ...(recurrence ? { recurrence } : {}) }).filter(([, value]) => value !== undefined));
    if (kind === "task" && recurrence && (data.scheduled_date ?? null) !== null) throw new DomainError("INVALID_ENTITY");
    return this.transaction(async () => {
      const at = new Date(this.now()).toISOString();
      const base: EntityBase = { id, workspace_id: this.db.workspaceId, created_at: at, updated_at: at,
        deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId };
      const entity = entitySchemas[kind].parse({ ...base, ...(kind !== "tag" && kind !== "habit" ? { sort_key: id } : {}), ...data,
        ...(kind === "task" ? { status: "open", completed_at: null } : {}),
        ...(kind === "character_stat" ? { xp_total: 0 } : {}),
      } as unknown) as EntityMap[K];
      await validateReferences(this.db, kind, entity);
      if (kind !== "tag" && kind !== "habit" && !Object.hasOwn(data, "sort_key")) (entity as EntityMap["task" | "section" | "project" | "character_stat" | "reward"]).sort_key = await this.position(kind, entity as EntityMap["task" | "section" | "project" | "character_stat" | "reward"]);
      if (kind === "task") await this.protectParent(entity as Task);
      let extra: Patch = {};
      if (recurrence) {
        const revision = scheduleRevisionSchema.parse(revisionOf(kind as "task" | "habit", id, this.db.workspaceId, recurrence, recurrence.dtstart_local, recurrence.schedule_revision_id, at));
        await this.db.schedule_revisions.add(revision);
        extra = { schedule_revision: revision };
      }
      const saved = await this.persist(kind, entity, "entity.create", {}, extra);
      if (kind === "task") validateTaskTree(await this.db.tasks.toArray());
      return saved;
    });
  }

  async update<K extends EntityType>(kind: K, id: string, input: unknown): Promise<EntityMap[K]> {
    uuidSchema.parse(id);
    const parsed = updateSchemas[kind].parse(input);
    const patch: Patch = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
    if (!Object.keys(patch).length) throw new DomainError("INVALID_PATCH");
    return this.transaction(async () => {
      const current = await requireEntity(this.db, kind, id);
      // Schedule edits must pass through updateTask so a revision is written.
      if (kind === "task" && Object.hasOwn(patch, "recurrence")) throw new DomainError("INVALID_PATCH");
      const next = entitySchemas[kind].parse({ ...current, ...patch }) as EntityMap[K];
      await validateReferences(this.db, kind, next);
      if (kind === "task") {
        const tasks = await this.db.tasks.toArray();
        validateTaskTree(tasks.map((task) => task.id === id ? next as Task : task));
      }
      if (Object.entries(patch).every(([key, value]) => JSON.stringify((current as unknown as Patch)[key]) === JSON.stringify(value))) return current;
      return this.persist(kind, next, "entity.patch", { patch: groupedPatch(kind, next, patch) });
    });
  }

  async moveTask(id: string, input: unknown): Promise<Task> {
    uuidSchema.parse(id);
    const placement = placementSchema.parse(input);
    return this.transaction(async () => {
      const current = await requireEntity(this.db, "task", id);
      const tasks = await this.db.tasks.toArray();
      const descendants = new Set([id]);
      // Bounded by task count; detects the target-parent cycle in validateTaskTree.
      for (let changed = true; changed;) {
        changed = false;
        for (const task of tasks) if (task.parent_task_id && descendants.has(task.parent_task_id) && !descendants.has(task.id)) {
          descendants.add(task.id); changed = true;
        }
      }
      if (placement.parent_task_id && descendants.has(placement.parent_task_id)) throw new DomainError("CYCLE");
      if (tasks.some((task) => descendants.has(task.id) && task.deleted_at !== null)) throw new DomainError("HAS_REFERENCES");
      const next = { ...current, ...placement };
      await validateReferences(this.db, "task", next);
      await this.protectParent(next);
      let saved = current;
      for (const task of tasks.filter((item) => descendants.has(item.id))) {
        const patch = task.id === id ? placement : { project_id: placement.project_id, section_id: placement.section_id, parent_task_id: task.parent_task_id };
        const updated = { ...task, ...patch };
        if (Object.keys(patch).every((key) => task[key as keyof Task] === updated[key as keyof Task])) continue;
        const result = await this.persist("task", updated, "entity.patch", { patch });
        if (task.id === id) saved = result;
      }
      validateTaskTree(await this.db.tasks.toArray());
      return saved;
    });
  }

  async delete<K extends EntityType>(kind: K, id: string): Promise<EntityMap[K]> {
    uuidSchema.parse(id);
    return this.transaction(async () => {
      const current = await requireEntity(this.db, kind, id, true);
      if (current.deleted_at !== null) return current;
      if (kind === "task" || kind === "section") await validateReferences(this.db, kind, current);
      await assertUnreferenced(this.db, kind, id);
      const deletedAt = new Date(this.now()).toISOString();
      return this.persist(kind, { ...current, deleted_at: deletedAt }, "entity.delete", { deleted_at: deletedAt });
    });
  }

  async reorderTask(id: string, input: unknown): Promise<Task> {
    uuidSchema.parse(id);
    const data = reorderTaskSchema.parse(input);
    return this.transaction(async () => {
      const current = await requireEntity(this.db, "task", id);
      if (current.id !== data.expected.id || JSON.stringify(current) !== JSON.stringify(data.expected)) throw new DomainError("STALE_EDIT");
      if (data.anchor?.id === id) throw new DomainError("INVALID_REFERENCE");
      if (data.anchor && (!samePlacement(data.anchor, data.placement) || data.anchor.deleted_at)) throw new DomainError("INVALID_REFERENCE");
      // Resolve the destination before moving; no writes escape this transaction.
      await validateReferences(this.db, "task", { ...current, ...data.placement });
      const sort_key = await this.position("task", { ...current, ...data.placement }, data.anchor, data.side);
      if (!samePlacement(current, data.placement)) await this.moveTask(id, data.placement);
      return this.updateTask(id, { sort_key });
    });
  }

  async restore<K extends EntityType>(kind: K, id: string, input: unknown): Promise<EntityMap[K]> {
    uuidSchema.parse(id);
    const expected = restoreSchema.parse(input);
    return this.transaction(async () => {
      const current = await requireEntity(this.db, kind, id, true);
      if (current.deleted_at !== expected.expected_deleted_at || current.sync_version !== expected.tombstone_sync_version) throw new DomainError("STALE_RESTORE");
      const next = { ...current, deleted_at: null };
      await validateReferences(this.db, kind, next);
      if (kind === "task") validateTaskTree(await this.db.tasks.toArray());
      return this.persist(kind, next, "entity.restore", { deleted_at: null, ...expected });
    });
  }

  createTask(input: unknown) { return this.create("task", input); }
  createHabit(input: unknown) { return this.create("habit", input); }

  private async revisionFor(ownerType: "task" | "habit", ownerId: string, recurrence: { schedule_revision_id: string }): Promise<ScheduleRevision> {
    const revision = await this.db.schedule_revisions.get(recurrence.schedule_revision_id);
    if (!revision || revision.owner_type !== ownerType || revision.owner_id !== ownerId || revision.workspace_id !== this.db.workspaceId) throw new DomainError("INVALID_REFERENCE");
    return scheduleRevisionSchema.parse(revision);
  }

  async updateHabit(id: string, input: unknown) {
    uuidSchema.parse(id);
    const parsed = habitUpdateSchema.parse(input);
    const patch = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined)) as Record<string, unknown>;
    if (!Object.keys(patch).length) throw new DomainError("INVALID_PATCH");
    return this.transaction(async () => {
      const current = await requireEntity(this.db, "habit", id);
      let extra: Patch = {};
      if (patch.recurrence) {
        const rule = patch.recurrence as { dtstart_local: string; tzid: string; rrule: string };
        if (JSON.stringify(rule) !== JSON.stringify({ dtstart_local: current.recurrence.dtstart_local, tzid: current.recurrence.tzid, rrule: current.recurrence.rrule })) {
          if (current.archived_at) throw new DomainError("ARCHIVED");
          const at = new Date(this.now()).toISOString(), effectiveFrom = nextEffectiveFrom(rule.dtstart_local, rule.tzid, this.now());
          const local = [...await this.db.habit_logs.toArray(), ...await this.db.authoritative_habit_logs.toArray()].filter((log) => log.habit_id === id);
          assertRevisionBoundary(local, effectiveFrom);
          const revision = scheduleRevisionSchema.parse(revisionOf("habit", id, this.db.workspaceId, { ...rule, schedule_revision_id: newId() }, effectiveFrom, newId(), at));
          await this.db.schedule_revisions.add(revision);
          patch.recurrence = { ...rule, schedule_revision_id: revision.id };
          extra = { schedule_revision: revision };
        } else delete patch.recurrence;
      }
      const next = entitySchemas.habit.parse({ ...current, ...patch });
      await validateReferences(this.db, "habit", next);
      return this.persist("habit", next, "entity.patch", { patch }, extra);
    });
  }

  async setHabitArchived(id: string, archived: boolean) {
    return this.transaction(async () => {
      const habit = await requireEntity(this.db, "habit", id);
      const at = archived ? new Date(this.now()).toISOString() : null;
      if (habit.archived_at === at) return habit;
      return this.persist("habit", { ...habit, archived_at: at }, "entity.patch", { patch: { archived_at: at } });
    });
  }

  private async assertOccurrenceFree(table: "task_occurrences" | "habit_logs" | "authoritative_task_occurrences" | "authoritative_habit_logs", ownerId: string, revisionId: string, key: string) {    const index = table === "task_occurrences" || table === "authoritative_task_occurrences" ? "[task_id+schedule_revision_id+occurrence_key]" : "[habit_id+schedule_revision_id+occurrence_key]";
    const entity = table === "task_occurrences" || table === "habit_logs" ? ownerId : ownerId;
    const found = await this.db.table(table).where(index).equals([entity, revisionId, key]).first();
    if (found) throw new DomainError("OCCURRENCE_EXISTS");
  }

  private async habitStat(habit: EntityMap["habit"]): Promise<string | null> {
    if (habit.stat_id) return habit.stat_id;
    const projectStat = habit.project_id ? (await this.db.projects.get(habit.project_id))?.default_stat_id : null;
    if (projectStat) return projectStat;
    let first: string | null = null, stat: string | null = null;
    const tags = await this.db.tags.bulkGet(habit.tag_ids);
    for (const tag of tags) if (tag?.default_stat_id && (first === null || tag.id < first)) { first = tag.id; stat = tag.default_stat_id; }
    return stat;
  }

  async completeHabitOccurrence(id: string, occurrenceKey: string, completedAt?: string) {
    uuidSchema.parse(id);
    return this.transaction(async () => {
      const habit = await requireEntity(this.db, "habit", id);
      if (habit.archived_at) throw new DomainError("ARCHIVED");
      if (habit.deleted_at) throw new DomainError("DELETED");
      if (occurrenceKey < habit.active_from) throw new DomainError("INVALID_OCCURRENCE");
      const occurrence = requireOccurrence(habit.recurrence, occurrenceKey);
      if (Date.parse(occurrence.scheduled_at) > this.now()) throw new DomainError("FUTURE_OCCURRENCE");
      const revision = await this.revisionFor("habit", id, habit.recurrence);
      if (occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
      await this.assertOccurrenceFree("habit_logs", id, revision.id, occurrenceKey);
      await this.assertOccurrenceFree("authoritative_habit_logs", id, revision.id, occurrenceKey);
      const stamp = await this.stamp();
      const logId = newId(), completionId = newId();
      const at = completedAt ?? stamp.at;
      const base = { workspace_id: this.db.workspaceId, created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId };
      const log = habitLogSchema.parse({ ...base, id: logId, habit_id: id, schedule_revision_id: revision.id, occurrence_key: occurrenceKey, scheduled_local_at: occurrenceKey, status: "completed", completed_at: at, shield_purchase_id: null });
      const statId = await this.habitStat(habit);
      if (statId) await requireEntity(this.db, "character_stat", statId);
      const revisions = (await this.db.schedule_revisions.where("[owner_type+owner_id]").equals(["habit", id]).toArray()).map((row) => scheduleRevisionSchema.parse(row));
      const logs = [...await this.db.habit_logs.where("habit_id").equals(id).toArray(), ...await this.db.authoritative_habit_logs.where("habit_id").equals(id).toArray()].map((row) => habitLogSchema.parse(row));
      const count = streakCount({ revision, revisions, activeFrom: habit.active_from, occurrenceKey, nowMs: this.now(), logs });
      const award = habitAward(habit.difficulty, count);
      const subject = `habit:${id}:${revision.id}:${occurrenceKey}`;
      await this.db.habit_logs.add(log);
      await this.db.activity_completions.add(completionSchema.parse({
        id: completionId, workspace_id: this.db.workspaceId, subject_type: "habit_occurrence", subject_key: subject,
        completed_at: at, difficulty_snapshot: habit.difficulty, priority_snapshot: "medium", effective_deadline_snapshot: null,
        stat_id_snapshot: statId, formula_version: "rpg-v1", command_id: stamp.id, created_at: stamp.at, sync_version: "0",
      }));
      await this.db.occurrence_estimates.add(occurrenceEstimateSchema.parse({
        id: completionId, workspace_id: this.db.workspaceId, owner_type: "habit", owner_id: id, schedule_revision_id: revision.id,
        occurrence_key: occurrenceKey, subject_key: subject, command_id: stamp.id, completed_at: at, formula_version: "rpg-v1", stat_id: statId,
        calculation_snapshot: { kind: "habit_base", difficulty: habit.difficulty, streak_count: count, streak_multiplier_percent: award.percent, base_gold: award.baseGold, xp_awarded: award.xp, gold_awarded: award.gold },
      }));
      await this.db.sync_queue.add(queueSchema.parse({
        id: stamp.id, workspace_id: this.db.workspaceId, device_id: this.deviceId, entity_type: "habit", entity_id: id,
        operation: "habit.complete", payload: { habit_id: id, log_id: logId, occurrence_key: occurrenceKey, schedule_revision_id: revision.id, scheduled_local_at: occurrenceKey, completed_at: at, economy_version: 1, completion_id: completionId },
        base_sync_version: habit.sync_version, lww_stamp: { ...stamp.lww, mutation_id: stamp.id }, state: "pending", attempts: 0, next_retry_at: null,
        created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", last_error_code: null,
      }));
      return log;
    });
  }

  async completeTaskOccurrence(id: string, occurrenceKey: string, completedAt?: string) {
    uuidSchema.parse(id);
    return this.transaction(async () => {
      const task = await requireEntity(this.db, "task", id);
      if (!task.recurrence) throw new DomainError("NOT_RECURRING");
      if (task.deleted_at || task.status === "cancelled") throw new DomainError("INVALID_STATE");
      requireOccurrence(task.recurrence, occurrenceKey);
      const revision = await this.revisionFor("task", id, task.recurrence);
      if (occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
      await this.assertOccurrenceFree("task_occurrences", id, revision.id, occurrenceKey);
      await this.assertOccurrenceFree("authoritative_task_occurrences", id, revision.id, occurrenceKey);
      const stamp = await this.stamp();
      const occurrenceId = newId(), completionId = newId();
      const at = completedAt ?? stamp.at;
      const base = { workspace_id: this.db.workspaceId, created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId };
      const record = taskOccurrenceSchema.parse({ ...base, id: occurrenceId, task_id: id, schedule_revision_id: revision.id, occurrence_key: occurrenceKey, scheduled_local_at: occurrenceKey, completed_at: at });
      const byId = new Map((await this.db.tasks.toArray()).map((item) => [item.id, item]));
      const deadline = effectiveDeadline(task, byId), onTime = completionOnTime(at, deadline);
      const award = taskAward(task.difficulty, task.priority, task.reward_mode, "normal", onTime);
      const statId = assignedStat(task, new Map((await this.db.projects.toArray()).map((item) => [item.id, item])), new Map((await this.db.tags.toArray()).map((item) => [item.id, item])));
      if (statId) await requireEntity(this.db, "character_stat", statId);
      const subject = `task-occurrence:${id}:${revision.id}:${occurrenceKey}`;
      await this.db.task_occurrences.add(record);
      await this.db.activity_completions.add(completionSchema.parse({
        id: completionId, workspace_id: this.db.workspaceId, subject_type: "task_occurrence", subject_key: subject,
        completed_at: at, difficulty_snapshot: task.difficulty, priority_snapshot: task.priority, effective_deadline_snapshot: deadline,
        stat_id_snapshot: statId, formula_version: "rpg-v1", command_id: stamp.id, created_at: stamp.at, sync_version: "0",
      }));
      await this.db.occurrence_estimates.add(occurrenceEstimateSchema.parse({
        id: completionId, workspace_id: this.db.workspaceId, owner_type: "task", owner_id: id, schedule_revision_id: revision.id,
        occurrence_key: occurrenceKey, subject_key: subject, command_id: stamp.id, completed_at: at, formula_version: "rpg-v1", stat_id: statId,
        calculation_snapshot: { reward_policy: "normal", reward_mode: task.reward_mode, on_time: onTime, difficulty: task.difficulty, priority: task.priority, effective_deadline: deadline, xp_awarded: award.xp, gold_awarded: award.gold },
      }));
      await this.db.sync_queue.add(queueSchema.parse({
        id: stamp.id, workspace_id: this.db.workspaceId, device_id: this.deviceId, entity_type: "task", entity_id: id,
        operation: "task.complete", payload: { task_id: id, occurrence_id: occurrenceId, occurrence_key: occurrenceKey, schedule_revision_id: revision.id, scheduled_local_at: occurrenceKey, completed_at: at, economy_version: 2, completion_id: completionId, reward_policy: "normal" },
        base_sync_version: task.sync_version, lww_stamp: { ...stamp.lww, mutation_id: stamp.id }, state: "pending", attempts: 0, next_retry_at: null,
        created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", last_error_code: null,
      }));
      return record;
    });
  }

  async createReward(input: unknown) { return this.create("reward", input); }
  async updateReward(id: string, input: unknown) { return this.update("reward", id, input); }
  async deleteReward(id: string) { return this.delete("reward", id); }
  async restoreReward(id: string, input: unknown) { return this.restore("reward", id, input); }

  // A purchase is a versioned command, never a CRUD row. The local row is an
  // unconfirmed projection; only the server can spend confirmed gold.
  async purchaseReward(rewardId: string, input: unknown) {
    uuidSchema.parse(rewardId);
    const data = z.strictObject({ purchase_id: uuidSchema, quantity: z.number().int().min(1).max(100).safe() }).parse(input);
    return this.transaction(async () => {
      const reward = await requireEntity(this.db, "reward", rewardId);
      if (!reward.enabled) throw new DomainError("REWARD_DISABLED");
      const total = reward.price_gold * data.quantity;
      if (!Number.isSafeInteger(total)) throw new DomainError("ECONOMY_OVERFLOW");
      const confirmed = (await this.db.characters.toArray())[0]?.gold_balance ?? 0;
      if (confirmed < total) throw new DomainError("INSUFFICIENT_FUNDS");
      if (await this.db.inventory_purchases.get(data.purchase_id) || await this.db.authoritative_purchases.get(data.purchase_id)) throw new DomainError("DUPLICATE_ID");
      const stamp = await this.stamp();
      const base = { workspace_id: this.db.workspaceId, created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId };
      const purchase = inventoryPurchaseSchema.parse({ ...base, id: data.purchase_id, reward_id: rewardId, reward_title_snapshot: reward.title,
        reward_kind_snapshot: reward.kind, unit_price_gold: reward.price_gold, quantity: data.quantity, total_price_gold: total,
        remaining_quantity: data.quantity, status: "pending", purchased_at: stamp.at, redeemed_at: null, command_id: stamp.id });
      await this.db.inventory_purchases.add(purchase);
      await this.db.sync_queue.add(queueSchema.parse({
        id: stamp.id, workspace_id: this.db.workspaceId, device_id: this.deviceId, entity_type: "reward", entity_id: rewardId,
        operation: "reward.purchase", payload: { reward_id: rewardId, purchase_id: purchase.id, quantity: data.quantity, economy_version: 1, completed_at: stamp.at },
        base_sync_version: reward.sync_version, lww_stamp: { ...stamp.lww, mutation_id: stamp.id }, state: "pending", attempts: 0, next_retry_at: null,
        created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", last_error_code: null,
      }));
      return purchase;
    });
  }

  // Freezing is allowed only for an expired occurrence and only spends a
  // confirmed shield unit; a pending purchase cannot be used.
  async freezeHabitOccurrence(id: string, occurrenceKey: string, purchaseId: string, completedAt?: string) {
    uuidSchema.parse(id); uuidSchema.parse(purchaseId);
    return this.transaction(async () => {
      const habit = await requireEntity(this.db, "habit", id);
      if (habit.archived_at) throw new DomainError("ARCHIVED");
      if (occurrenceKey < habit.active_from) throw new DomainError("INVALID_OCCURRENCE");
      const occurrence = requireOccurrence(habit.recurrence, occurrenceKey);
      if (Date.parse(occurrence.scheduled_at) > this.now()) throw new DomainError("FUTURE_OCCURRENCE");
      const revision = await this.revisionFor("habit", id, habit.recurrence);
      if (occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
      await this.assertOccurrenceFree("habit_logs", id, revision.id, occurrenceKey);
      await this.assertOccurrenceFree("authoritative_habit_logs", id, revision.id, occurrenceKey);
      const subject = `habit:${id}:${revision.id}:${occurrenceKey}`;
      const completed = [...await this.db.activity_completions.toArray(), ...await this.db.authoritative_completions.toArray()]
        .some((entry) => entry.subject_key === subject);
      if (completed) throw new DomainError("OCCURRENCE_EXISTS");
      const purchase = await this.db.authoritative_purchases.get(purchaseId);
      if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "shield" || purchase.remaining_quantity < 1) throw new DomainError("NO_SHIELD");
      // Pending freezes of the same purchase already reserve a local unit until
      // the server confirms them.
      const confirmedIds = new Set((await this.db.authoritative_habit_logs.toArray()).map((log) => log.id));
      const reserved = (await this.db.habit_logs.toArray()).filter((log) => log.status === "frozen" && log.shield_purchase_id === purchaseId && !confirmedIds.has(log.id)).length;
      if (purchase.remaining_quantity <= reserved) throw new DomainError("NO_SHIELD");
      const stamp = await this.stamp();
      const logId = newId(), at = completedAt ?? stamp.at;
      const base = { workspace_id: this.db.workspaceId, created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId };
      const log = habitLogSchema.parse({ ...base, id: logId, habit_id: id, schedule_revision_id: revision.id, occurrence_key: occurrenceKey,
        scheduled_local_at: occurrenceKey, status: "frozen", completed_at: null, shield_purchase_id: purchaseId });
      await this.db.habit_logs.add(log);
      await this.db.sync_queue.add(queueSchema.parse({
        id: stamp.id, workspace_id: this.db.workspaceId, device_id: this.deviceId, entity_type: "habit", entity_id: id,
        operation: "habit.freeze", payload: { habit_id: id, log_id: logId, occurrence_key: occurrenceKey, schedule_revision_id: revision.id,
          scheduled_local_at: occurrenceKey, shield_purchase_id: purchaseId, economy_version: 1, completed_at: at },
        base_sync_version: habit.sync_version, lww_stamp: { ...stamp.lww, mutation_id: stamp.id }, state: "pending", attempts: 0, next_retry_at: null,
        created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", last_error_code: null,
      }));
      return log;
    });
  }

  // Redeeming a real-world reward is a sequential command. Repeated calls on an
  // already redeemed or still queued purchase are no-ops without a new mutation.
  async redeemPurchase(purchaseId: string, redeemedAt?: string) {
    uuidSchema.parse(purchaseId);
    return this.transaction(async () => {
      const purchase = await this.db.authoritative_purchases.get(purchaseId);
      if (!purchase) throw new DomainError("NOT_FOUND");
      if (purchase.reward_kind_snapshot !== "real_world") throw new DomainError("INVALID_STATE");
      if (purchase.status !== "completed") throw new DomainError("INVALID_STATE");
      if (purchase.redeemed_at !== null) return purchase;
      const queued = (await this.db.sync_queue.toArray()).find((entry) => entry.operation === "purchase.redeem" && entry.entity_id === purchaseId && entry.state !== "blocked");
      if (queued) return purchase;
      const stamp = await this.stamp();
      await this.db.sync_queue.add(queueSchema.parse({
        id: stamp.id, workspace_id: this.db.workspaceId, device_id: this.deviceId, entity_type: "inventory_purchase", entity_id: purchaseId,
        operation: "purchase.redeem", payload: { purchase_id: purchaseId, redeemed_at: redeemedAt ?? stamp.at, economy_version: 1 },
        base_sync_version: purchase.sync_version, lww_stamp: { ...stamp.lww, mutation_id: stamp.id }, state: "pending", attempts: 0, next_retry_at: null,
        created_at: stamp.at, updated_at: stamp.at, deleted_at: null, sync_version: "0", last_error_code: null,
      }));
      return purchase;
    });
  }

  async createRecommendedStats() {    return this.transaction(async () => {
      const result: EntityMap["character_stat"][] = [];
      for (const initial of recommendedStats) {
        const existing = await this.db.character_stats.where("key").equals(initial.key).first();
        result.push(existing ? entitySchemas.character_stat.parse(existing) : await this.create("character_stat", initial));
      }
      return result;
    });
  }
  async setUiPreferences(input: unknown) {
    const patch = uiPreferencesSchema.omit({ slot: true }).partial().parse(input);
    return this.transaction(async () => {
      const current = uiPreferencesSchema.parse(await this.db.ui_preferences.get("active") ?? defaultUiPreferences);
      const next = uiPreferencesSchema.parse({ ...current, ...patch });
      await this.db.ui_preferences.put(next);
      return next;
    });
  }
  updateTask(id: string, input: unknown) { return this.updateTaskWithSchedule(id, input); }

  // A task schedule edit always carries a fresh immutable revision and may not
  // overlap an accepted occurrence. Ordinary metadata edits still use the same
  // field-group patch envelope.
  private async updateTaskWithSchedule(id: string, input: unknown): Promise<Task> {
    uuidSchema.parse(id);
    const parsed = updateSchemas.task.parse(input);
    const patch = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined)) as Record<string, unknown>;
    if (!Object.keys(patch).length) throw new DomainError("INVALID_PATCH");
    return this.transaction(async () => {
      const current = await requireEntity(this.db, "task", id);
      let extra: Patch = {};
      if (Object.hasOwn(patch, "recurrence")) {
        if (patch.recurrence === null) throw new DomainError("INVALID_PATCH");
        const rule = patch.recurrence as { dtstart_local: string; tzid: string; rrule: string };
        if (current.recurrence && JSON.stringify(rule) === JSON.stringify({ dtstart_local: current.recurrence.dtstart_local, tzid: current.recurrence.tzid, rrule: current.recurrence.rrule })) delete patch.recurrence;
        else {
          // Enabling recurrence on an ordinary task has no prior schedule
          // history, so the first revision can start at its DTSTART. A changed
          // schedule must start no earlier than now to protect accepted
          // occurrences from being rewritten.
          const at = new Date(this.now()).toISOString(), effectiveFrom = current.recurrence ? nextEffectiveFrom(rule.dtstart_local, rule.tzid, this.now()) : rule.dtstart_local;
          const accepted = [...await this.db.task_occurrences.toArray(), ...await this.db.authoritative_task_occurrences.toArray()].filter((record) => record.task_id === id);
          assertRevisionBoundary(accepted, effectiveFrom);
          const revision = scheduleRevisionSchema.parse(revisionOf("task", id, this.db.workspaceId, { ...rule, schedule_revision_id: newId() }, effectiveFrom, newId(), at));
          await this.db.schedule_revisions.add(revision);
          patch.recurrence = { ...rule, schedule_revision_id: revision.id };
          extra = { schedule_revision: revision };
        }
      }
      const next = entitySchemas.task.parse({ ...current, ...patch });
      // A recurring task is a schedule master; a per-day scheduled_date would
      // duplicate its occurrences and is rejected by the server contract.
      if (next.recurrence && next.scheduled_date !== null) { next.scheduled_date = null; patch.scheduled_date = null; }
      if (!Object.keys(patch).length) return current;
      await validateReferences(this.db, "task", next);
      validateTaskTree((await this.db.tasks.toArray()).map((task) => task.id === id ? next : task));
      return this.persist("task", next, "entity.patch", { patch: groupedPatch("task", next, patch) }, extra);
    });
  }
  deleteTask(id: string) { return this.delete("task", id); }
  restoreTask(id: string, input: unknown) { return this.restore("task", id, input); }

  private async changeStatus(id: string, status: Task["status"]): Promise<Task> {
    uuidSchema.parse(id);
    return this.transaction(async () => {
      const task = await requireEntity(this.db, "task", id);
      await validateReferences(this.db, "task", task);
      if (task.status === status) return task;
      // A recurring task is a schedule master; only cancelling the master stops
      // future occurrences. Occurrence completion uses the occurrence command.
      if (task.recurrence && status !== "cancelled") throw new DomainError("INVALID_STATE");
      if (status === "completed" && task.status !== "open") throw new DomainError("INVALID_STATE");
      const operation = status === "completed" ? "task.complete" : status === "open" ? "task.reopen" : "task.cancel";
      return this.persist("task", { ...task, status, completed_at: status === "completed" ? new Date(this.now()).toISOString() : null }, operation, { task_id: id });
    });
  }

  completeTask(id: string) { return this.changeStatus(id, "completed"); }
  reopenTask(id: string) { return this.changeStatus(id, "open"); }
  cancelTask(id: string) { return this.changeStatus(id, "cancelled"); }

  async saveTask(id: string, input: unknown): Promise<Task> {
    uuidSchema.parse(id);
    const data = editorSaveSchema.parse(input);
    return this.transaction(async () => {
      let task = await requireEntity(this.db, "task", id);
      if (JSON.stringify(taskSchema.parse(task)) !== JSON.stringify(data.expected)) throw new DomainError("STALE_EDIT");
      // Nested command transactions join the outer transaction, including rollback.
      if (data.placement) task = await this.moveTask(id, data.placement);
      if (Object.keys(data.patch).length) task = await this.updateTask(id, data.patch);
      if (data.status && data.status !== task.status) task = await this.changeStatus(id, data.status);
      return task;
    });
  }

  async quickAdd(input: unknown): Promise<Task> {
    const data = quickAddSchema.parse(input);
    return this.transaction(async () => {
      const tags = await this.db.tags.toArray();
      const ids = new Set(data.task.tag_ids);
      for (const title of data.tag_titles) {
        const found = tags.find((tag) => tag.deleted_at === null && tag.title.toLocaleLowerCase() === title.toLocaleLowerCase());
        const tag = found ?? await this.create("tag", { title });
        if (!found) tags.push(tag);
        ids.add(tag.id);
      }
      return this.createTask({ ...data.task, tag_ids: [...ids] });
    });
  }

  /**
   * Accepts the reviewed AI drafts in **one** transaction (§5.11 / ADR-032).
   * The model is revalidated against a context rebuilt inside this transaction,
   * so a project/tag/section archived or deleted after Review turns the accept
   * into `AI_INBOX_INVALID*` without writing a single entity. Tasks are created
   * parents→children (`protectParent` marks a parent `reward_mode=none`), habits
   * afterwards; nothing creates completions, estimates or ledger rows, and the
   * device-local draft text is left untouched by the caller.
   */
  async acceptAiDrafts(input: unknown): Promise<AcceptAiDraftsResult> {
    // A malformed Review model is rejected with the same safe code as a failed
    // revalidation: no entity, outbox row or revision is written either way.
    let data: AcceptAiDraftsInput;
    try { data = acceptAiDraftsSchema.parse(input); }
    catch { throw new DomainError("AI_INBOX_INVALID"); }
    const key = `${this.db.workspaceId}:${data.acceptance_id}`;
    const memoized = acceptMemo.get(key);
    if (memoized) return memoized;
    const acceptance = this.transaction(async () => {
      const [projects, sections, tags] = await Promise.all([
        this.db.projects.toArray(), this.db.sections.toArray(), this.db.tags.toArray(),
      ]);
      const context = buildAiContext({ now: new Date(this.now()), timezone: data.timezone, locale: data.locale, projects, sections, tags });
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
      // `protectParent` may have flipped an already-created parent to
      // `reward_mode=none`, so return the committed rows, not stale snapshots.
      const savedTasks = (await this.db.tasks.bulkGet(tasks.map((task) => task.id))) as Task[];
      return { tasks: savedTasks, habits, mapping };
    });
    acceptMemo.set(key, acceptance);
    // A failed accept stays retryable with the same id; only a committed one is memoized.
    acceptance.catch(() => { if (acceptMemo.get(key) === acceptance) acceptMemo.delete(key); });
    return acceptance;
  }
}

/**
 * Vault-backed entity commands (atom 5.2.02, additive). Mirrors the
 * create/update/delete/restore/move surface of `LocalCommands` for the seven
 * entity kinds over `VaultRepository` (journal transactions, trash/restore,
 * protectParent, ARCHIVED/HAS_REFERENCES/tree rules). `LocalCommands` itself
 * is untouched: the application keeps using Dexie until the storage switch
 * that follows migration (5.3) and the file economy (5.4).
 */
export function createVaultCommands(repo: VaultRepository) {
  return {
    create: <K extends EntityType>(kind: K, input: Record<string, unknown>) => repo.create(kind, input),
    update: <K extends EntityType>(kind: K, id: string, patch: Record<string, unknown>) => repo.update(kind, id, patch),
    delete: (kind: EntityType, id: string) => repo.delete(kind, id),
    restore: (kind: EntityType, id: string) => repo.restore(kind, id),
    moveTask: (id: string, placement: { project_id: string | null; section_id: string | null; parent_task_id: string | null }, sortKey?: string) =>
      repo.moveTask(id, placement, sortKey),
    transaction: (run: Parameters<VaultRepository["transaction"]>[0]) => repo.transaction(run),
  };
}
