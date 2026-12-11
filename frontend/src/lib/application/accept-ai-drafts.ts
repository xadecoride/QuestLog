import type { EntityMap } from "../domain/contracts";
import { DomainError } from "../domain/errors";
import { buildAiContextFromVault } from "../ai/context";
import {
  acceptAiDraftsSchema, orderedReviewDrafts, revalidateReview,
  type AcceptAiDraftsInput, type AcceptAiDraftsResult,
} from "../ai/review";
import type { VaultRepository } from "../vault/repository";
import { z } from "../schema";
import { timestampSchema, uuidSchema } from "../domain/contracts";

// Vault-backed Accept (atom 6.2.01). Mirrors the Dexie `acceptAiDrafts`
// contract (§5.11) over VaultRepository: revalidate the edited model against
// a fresh vault context, then create tasks/habits in ONE VaultTransaction
// (parents -> children, protectParent applies), and record the durable
// `acceptance_id` marker inside the same journal. No prompts, models or
// settings are written; no XP/Gold/estimates are created. A repeated accept
// with the same acceptance_id (even after reopening the vault) returns the
// already-created rows instead of duplicating them.

export const VAULT_ACCEPTED_BATCHES_PATH = ".questlog/ledger/accepted-ai-batches.jsonl";

export const acceptedAiBatchSchema = z.strictObject({
  acceptance_id: uuidSchema,
  created_at: timestampSchema,
  task_ids: z.array(uuidSchema).max(50),
  habit_ids: z.array(uuidSchema).max(50),
});
export type AcceptedAiBatch = z.infer<typeof acceptedAiBatchSchema>;

export interface AcceptAiDraftsToVaultOptions {
  now?: Date | string;
}

async function readAcceptedBatches(repo: VaultRepository): Promise<AcceptedAiBatch[]> {
  let text: string;
  try {
    text = await repo.fs.readText(VAULT_ACCEPTED_BATCHES_PATH);
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") return [];
    throw error;
  }
  const batches: AcceptedAiBatch[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    batches.push(acceptedAiBatchSchema.parse(JSON.parse(line) as unknown));
  }
  return batches;
}

export async function acceptAiDraftsToVault(
  repo: VaultRepository,
  rawInput: AcceptAiDraftsInput,
  options: AcceptAiDraftsToVaultOptions = {},
): Promise<AcceptAiDraftsResult> {
  const input = acceptAiDraftsSchema.parse(rawInput);
  const now = options.now ?? new Date();

  const existing = (await readAcceptedBatches(repo)).find((batch) => batch.acceptance_id === input.acceptance_id);
  if (existing) {
    const collections = repo.collections();
    const tasks = existing.task_ids
      .map((id) => collections.task.find((task) => task.id === id))
      .filter((task): task is EntityMap["task"] => task !== undefined);
    const habits = existing.habit_ids
      .map((id) => collections.habit.find((habit) => habit.id === id))
      .filter((habit): habit is EntityMap["habit"] => habit !== undefined);
    if (tasks.length !== existing.task_ids.length || habits.length !== existing.habit_ids.length) {
      throw new DomainError("INVALID_REFERENCE");
    }
    return { tasks, habits, mapping: {} };
  }

  const context = buildAiContextFromVault(repo, { now, timezone: input.timezone, locale: input.locale });
  const response = revalidateReview(input.model, context);

  const mapping: Record<string, string> = {};
  const createdTasks: EntityMap["task"][] = [];
  const createdHabits: EntityMap["habit"][] = [];
  await repo.transaction(async (tx) => {
    for (const draft of orderedReviewDrafts(response)) {
      const created = tx.create("task", {
        title: draft.title,
        description_md: draft.description,
        project_id: draft.project_id,
        section_id: draft.section_id,
        parent_task_id: draft.parent_draft_id === null ? null : mapping[draft.parent_draft_id] ?? null,
        tag_ids: draft.tag_ids,
        priority: draft.priority,
        difficulty: draft.difficulty,
        scheduled_date: draft.scheduled_date,
        due_date: draft.due_date,
        due_at: draft.due_at,
        timezone: draft.timezone,
        recurrence: draft.recurrence,
      });
      mapping[draft.draft_id] = created.id;
      createdTasks.push(created);
    }
    for (const draft of response.habits) {
      const created = tx.create("habit", {
        title: draft.title,
        description_md: draft.description,
        project_id: draft.project_id,
        tag_ids: draft.tag_ids,
        difficulty: draft.difficulty,
        recurrence: draft.recurrence,
        active_from: draft.recurrence.dtstart_local.slice(0, 10),
      });
      mapping[draft.draft_id] = created.id;
      createdHabits.push(created);
    }
    tx.stageAppendJsonl(VAULT_ACCEPTED_BATCHES_PATH, {
      acceptance_id: input.acceptance_id,
      created_at: now instanceof Date ? now.toISOString() : now,
      task_ids: createdTasks.map((task) => task.id),
      habit_ids: createdHabits.map((habit) => habit.id),
    });
  });

  const collections = repo.collections();
  const tasks = createdTasks.map((task) => collections.task.find((item) => item.id === task.id) ?? task);
  const habits = createdHabits.map((habit) => collections.habit.find((item) => item.id === habit.id) ?? habit);
  return { tasks, habits, mapping };
}
