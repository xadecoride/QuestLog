import { z } from "../schema";
import { timezoneSchema, uuidSchema, type EntityMap, type Task } from "../domain/contracts";
import { DomainError } from "../domain/errors";
import { completionOnTime, habitAward, taskAward } from "../domain/task-award";
import {
  AI_INBOX_MAX_DEPTH, aiInboxResponseSchema, validateInboxResponse,
  type AiInboxHabitDraft, type AiInboxResponse, type AiInboxTaskDraft,
} from "./inbox";
import type { AiContext } from "./prompt";

/**
 * Editable Review projection over a validated inbox answer (CLAUDE.md §5.11 /
 * ADR-032). The model is an ordinary `AiInboxResponse` kept **only in memory**:
 * it is never written to Dexie, the outbox, the device-local draft DB or the
 * task backup before the user accepts it. Nothing here creates tasks, awards or
 * estimates; Accept revalidates the edited model against a fresh context.
 */
export type ReviewModel = AiInboxResponse;
export type ReviewTreeRow = { draft: AiInboxTaskDraft; depth: number; hasChildren: boolean };
export type ReviewForecast = { xp: number; gold: number };

const TASK_EDIT_KEYS = [
  "title", "description", "project_id", "section_id", "parent_draft_id", "tag_ids",
  "priority", "difficulty", "scheduled_date", "due_date", "due_at", "timezone", "recurrence",
] as const;
const HABIT_EDIT_KEYS = ["title", "description", "project_id", "tag_ids", "difficulty", "recurrence"] as const;

export type ReviewTaskPatch = Partial<Pick<AiInboxTaskDraft, (typeof TASK_EDIT_KEYS)[number]>>;
export type ReviewHabitPatch = Partial<Pick<AiInboxHabitDraft, (typeof HABIT_EDIT_KEYS)[number]>>;

/** Deep, schema-checked copy: Review never mutates the parsed provider answer. */
export function buildReviewModel(response: AiInboxResponse): ReviewModel {
  return deepCopy(aiInboxResponseSchema.parse(response));
}

function deepCopy(response: AiInboxResponse): AiInboxResponse {
  return {
    schema_version: response.schema_version,
    tasks: response.tasks.map((task) => ({ ...task, tag_ids: [...task.tag_ids] })),
    habits: response.habits.map((habit) => ({ ...habit, tag_ids: [...habit.tag_ids] })),
    warnings: [...response.warnings],
  };
}

/** Parent-first order with indentation depth; used for rendering and Accept. */
export function reviewTaskRows(model: ReviewModel): ReviewTreeRow[] {
  const ids = new Set(model.tasks.map((task) => task.draft_id));
  const children = new Map<string | null, AiInboxTaskDraft[]>();
  for (const task of model.tasks) {
    const parent = task.parent_draft_id !== null && ids.has(task.parent_draft_id) ? task.parent_draft_id : null;
    const bucket = children.get(parent);
    if (bucket) bucket.push(task); else children.set(parent, [task]);
  }
  const rows: ReviewTreeRow[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const draft of children.get(parent) ?? []) {
      const kids = children.get(draft.draft_id) ?? [];
      rows.push({ draft, depth, hasChildren: kids.length > 0 });
      visit(draft.draft_id, depth + 1);
    }
  };
  visit(null, 1);
  return rows;
}

/** Accept order: every parent is created before its children. */
export function orderedReviewDrafts(model: ReviewModel): AiInboxTaskDraft[] {
  return reviewTaskRows(model).map((row) => row.draft);
}

function taskMap(model: ReviewModel): Map<string, AiInboxTaskDraft> {
  return new Map(model.tasks.map((task) => [task.draft_id, task]));
}

function parentIdOf(model: ReviewModel, draftId: string): string | null {
  const task = model.tasks.find((item) => item.draft_id === draftId);
  if (!task || task.parent_draft_id === null) return null;
  return taskMap(model).has(task.parent_draft_id) ? task.parent_draft_id : null;
}

export function reviewTaskDepth(model: ReviewModel, draftId: string): number {
  let depth = 1;
  const seen = new Set<string>([draftId]);
  let parent = parentIdOf(model, draftId);
  while (parent !== null) {
    if (seen.has(parent)) break;
    seen.add(parent);
    depth += 1;
    parent = parentIdOf(model, parent);
  }
  return depth;
}

/** Draft ids of the task and everything below it (BFS, cycle-safe). */
export function reviewSubtreeIds(model: ReviewModel, draftId: string): Set<string> {
  const result = new Set<string>([draftId]);
  const queue = [draftId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const task of model.tasks) {
      if (task.parent_draft_id === current && !result.has(task.draft_id)) {
        result.add(task.draft_id);
        queue.push(task.draft_id);
      }
    }
  }
  return result;
}

function subtreeMaxDepth(model: ReviewModel, draftId: string): number {
  const ids = reviewSubtreeIds(model, draftId);
  let depth = 1;
  for (const id of ids) depth = Math.max(depth, reviewTaskDepthWithin(model, id, ids));
  return depth;
}

function reviewTaskDepthWithin(model: ReviewModel, draftId: string, subtree: Set<string>): number {
  let depth = 1;
  let parent = parentIdOf(model, draftId);
  while (parent !== null && subtree.has(parent)) {
    depth += 1;
    parent = parentIdOf(model, parent);
  }
  return depth;
}

/**
 * Re-parents a task draft. It rejects self/cycle/cross-project/depth>3 instead
 * of silently "fixing" the tree; the UI keeps the previous parent on error.
 */
export function setReviewParent(model: ReviewModel, draftId: string, parentId: string | null): ReviewModel {
  const task = model.tasks.find((item) => item.draft_id === draftId);
  if (!task) throw new DomainError("AI_INBOX_INVALID");
  if (parentId === null) return updateTask(model, draftId, { parent_draft_id: null });
  const parent = model.tasks.find((item) => item.draft_id === parentId);
  if (!parent || parentId === draftId || reviewSubtreeIds(model, draftId).has(parentId)) throw new DomainError("AI_INBOX_INVALID");
  if (parent.project_id !== task.project_id) throw new DomainError("AI_INBOX_INVALID");
  const anchoredDepth = reviewTaskDepth(model, parentId) + subtreeMaxDepth(model, draftId);
  if (anchoredDepth > AI_INBOX_MAX_DEPTH) throw new DomainError("AI_INBOX_INVALID");
  return updateTask(model, draftId, { parent_draft_id: parentId });
}

function updateTask(model: ReviewModel, draftId: string, patch: ReviewTaskPatch): ReviewModel {
  const next = model.tasks.map((task) => task.draft_id === draftId ? applyTaskPatch(task, patch) : task);
  return { ...model, tasks: next };
}

function applyTaskPatch(task: AiInboxTaskDraft, patch: ReviewTaskPatch): AiInboxTaskDraft {
  const next: AiInboxTaskDraft = { ...task, tag_ids: [...task.tag_ids] };
  const record = next as unknown as Record<string, unknown>;
  for (const key of TASK_EDIT_KEYS) if (Object.hasOwn(patch, key)) record[key] = (patch as Record<string, unknown>)[key];
  // Deadline exclusivity: the field the user just edited wins, never both.
  if (Object.hasOwn(patch, "due_date") && next.due_date !== null) next.due_at = null;
  if (Object.hasOwn(patch, "due_at") && next.due_at !== null) next.due_date = null;
  if (next.due_date !== null && next.due_at !== null) throw new DomainError("AI_INBOX_INVALID");
  // §3.17: a recurring task stores its schedule in the rule, not in a day.
  if (next.recurrence !== null) {
    if (Object.hasOwn(patch, "scheduled_date") && next.scheduled_date !== null) throw new DomainError("AI_INBOX_INVALID");
    next.scheduled_date = null;
  }
  return next;
}

function applyHabitPatch(habit: AiInboxHabitDraft, patch: ReviewHabitPatch): AiInboxHabitDraft {
  const next: AiInboxHabitDraft = { ...habit, tag_ids: [...habit.tag_ids] };
  const record = next as unknown as Record<string, unknown>;
  for (const key of HABIT_EDIT_KEYS) if (Object.hasOwn(patch, key)) record[key] = (patch as Record<string, unknown>)[key];
  if (next.recurrence === null) throw new DomainError("AI_INBOX_INVALID");
  return next;
}

/**
 * Inline edit of a task draft. `sections` is the current context section list:
 * changing the project drops a section that no longer belongs to it.
 */
export function updateReviewTask(model: ReviewModel, draftId: string, patch: ReviewTaskPatch, sections: AiContext["sections"] = []): ReviewModel {
  if (!model.tasks.some((task) => task.draft_id === draftId)) throw new DomainError("AI_INBOX_INVALID");
  let next = updateTask(model, draftId, patch);
  if (Object.hasOwn(patch, "project_id")) {
    const task = next.tasks.find((item) => item.draft_id === draftId)!;
    if (task.section_id !== null && !sections.some((section) => section.id === task.section_id && section.project_id === task.project_id)) {
      next = updateTask(next, draftId, { section_id: null });
    }
  }
  return next;
}

export function updateReviewHabit(model: ReviewModel, draftId: string, patch: ReviewHabitPatch): ReviewModel {
  if (!model.habits.some((habit) => habit.draft_id === draftId)) throw new DomainError("AI_INBOX_INVALID");
  return { ...model, habits: model.habits.map((habit) => habit.draft_id === draftId ? applyHabitPatch(habit, patch) : habit) };
}

/**
 * Removes a draft. Deleting a task removes its whole subtree deterministically,
 * so Review never renders or accepts an orphan child.
 */
export function removeReviewDraft(model: ReviewModel, draftId: string): { model: ReviewModel; removed: number } {
  if (model.habits.some((habit) => habit.draft_id === draftId)) {
    return { model: { ...model, habits: model.habits.filter((habit) => habit.draft_id !== draftId) }, removed: 1 };
  }
  if (!model.tasks.some((task) => task.draft_id === draftId)) throw new DomainError("AI_INBOX_INVALID");
  const ids = reviewSubtreeIds(model, draftId);
  return { model: { ...model, tasks: model.tasks.filter((task) => !ids.has(task.draft_id)) }, removed: ids.size };
}

/** Effective deadline for a draft: own dates first, then the nearest parent. */
export function reviewDeadline(model: ReviewModel, draftId: string): { due_date: string | null; due_at: string | null; timezone: string } | null {
  const byId = taskMap(model);
  let current = byId.get(draftId);
  const visited = new Set<string>();
  while (current && !visited.has(current.draft_id)) {
    visited.add(current.draft_id);
    if (current.due_date !== null || current.due_at !== null) {
      return { due_date: current.due_date, due_at: current.due_at, timezone: current.timezone };
    }
    current = current.parent_draft_id !== null ? byId.get(current.parent_draft_id) : undefined;
  }
  return null;
}

/**
 * Local rpg-v1 forecast, shown as a forecast only. A group parent with children
 * is `reward_mode=none` (0/0), a habit is forecast at streak 1. It never creates
 * an estimate, completion or ledger row and never promises a payout.
 */
export function reviewForecast(model: ReviewModel, draftId: string, nowIso: string): ReviewForecast | null {
  const task = model.tasks.find((item) => item.draft_id === draftId);
  if (task) {
    const hasChildren = model.tasks.some((item) => item.parent_draft_id === draftId);
    const deadline = reviewDeadline(model, draftId);
    const award = taskAward(task.difficulty, task.priority, hasChildren ? "none" : "normal", "normal", completionOnTime(nowIso, deadline));
    return { xp: award.xp, gold: award.gold };
  }
  const habit = model.habits.find((item) => item.draft_id === draftId);
  if (habit) {
    const award = habitAward(habit.difficulty, 1);
    return { xp: award.xp, gold: award.gold };
  }
  return null;
}

/** Wire shape for revalidation: the model is already an `AiInboxResponse`. */
export function reviewToResponse(model: ReviewModel): AiInboxResponse {
  return deepCopy(model);
}

/**
 * Revalidates the edited model against a freshly built context. The caller
 * (Accept) uses this inside the write transaction; any failure aborts without
 * writing a single entity, and no invalid reference is repaired here.
 */
export function revalidateReview(model: ReviewModel, context: AiContext): AiInboxResponse {
  return validateInboxResponse({ response: reviewToResponse(model), context });
}

/**
 * Accept input (§5.11): the edited in-memory model, the session-scoped
 * `acceptance_id`, and the calendar identity used to rebuild the context. No
 * file, prompt or provider payload is part of this contract.
 */
export const acceptAiDraftsSchema = z.strictObject({
  model: aiInboxResponseSchema,
  acceptance_id: uuidSchema,
  timezone: timezoneSchema,
  locale: z.string().trim().min(2).max(64),
});
export type AcceptAiDraftsInput = z.infer<typeof acceptAiDraftsSchema>;
export type AcceptAiDraftsResult = { tasks: Task[]; habits: EntityMap["habit"][]; mapping: Record<string, string> };
