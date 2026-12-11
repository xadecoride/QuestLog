import { z } from "../schema";
import { authoritativePurchaseSchema, completionSchema, deadlineSnapshotSchema, difficultySchema, entityBaseSchema, habitStreakSchema, prioritySchema, rewardModeSchema, revisionSchema, timestampSchema, uuidSchema, workspaceIdSchema, type HabitStreak, type InventoryPurchase } from "./contracts";
import { addAwardTotal, completionOnTime, habitAward, taskAward } from "./task-award";
import type { ActivityCompletion, QueueEntry } from "./contracts";
export { authoritativePurchaseSchema };

const maxSafe = Number.MAX_SAFE_INTEGER;
const amountSchema = z.number().int().nonnegative().safe();
const signedAmountSchema = z.number().int().min(-maxSafe).max(maxSafe);
export const calculationSchema = z.strictObject({
  reward_policy: z.enum(["normal", "legacy_none"]), reward_mode: rewardModeSchema, on_time: z.boolean(),
  difficulty: difficultySchema, priority: prioritySchema, effective_deadline: deadlineSnapshotSchema.nullable(),
  xp_awarded: amountSchema, gold_awarded: amountSchema,
}).superRefine((snapshot, ctx) => {
  const award = taskAward(snapshot.difficulty, snapshot.priority, snapshot.reward_mode, snapshot.reward_policy, snapshot.on_time);
  if (snapshot.on_time && !snapshot.effective_deadline || award.xp !== snapshot.xp_awarded || award.gold !== snapshot.gold_awarded) ctx.addIssue({ code: "custom", message: "Invalid award calculation" });
});
export const habitCalculationSchema = z.strictObject({
  kind: z.literal("habit_base"), difficulty: difficultySchema, streak_count: z.number().int().positive().safe(),
  streak_multiplier_percent: z.number().int().min(100).max(150), base_gold: amountSchema,
  xp_awarded: amountSchema, gold_awarded: amountSchema,
}).superRefine((snapshot, ctx) => {
  const award = habitAward(snapshot.difficulty, snapshot.streak_count);
  if (award.xp !== snapshot.xp_awarded || award.gold !== snapshot.gold_awarded || award.percent !== snapshot.streak_multiplier_percent || award.baseGold !== snapshot.base_gold) ctx.addIssue({ code: "custom", message: "Invalid habit calculation" });
});
export const streakAdjustmentCalculationSchema = z.strictObject({
  kind: z.literal("habit_streak_adjustment"), difficulty: difficultySchema,
  streak_count: z.number().int().positive().safe(), streak_multiplier_percent: z.number().int().min(100).max(150),
  previous_gold: amountSchema, desired_gold: amountSchema, gold_delta: z.number().int().positive().safe(), calculation_revision: revisionSchema,
}).superRefine((snapshot, ctx) => {
  const award = habitAward(snapshot.difficulty, snapshot.streak_count);
  if (award.percent !== snapshot.streak_multiplier_percent || award.gold !== snapshot.desired_gold || snapshot.previous_gold >= snapshot.desired_gold || snapshot.gold_delta !== snapshot.desired_gold - snapshot.previous_gold || snapshot.calculation_revision === "0") ctx.addIssue({ code: "custom", message: "Invalid streak adjustment" });
});
export const anyCalculationSchema = z.union([calculationSchema, habitCalculationSchema, streakAdjustmentCalculationSchema]);
export const purchaseCalculationSchema = z.strictObject({
  kind: z.literal("purchase"), unit_price_gold: z.number().int().min(1).safe(), quantity: z.number().int().min(1).max(100).safe(),
  total_price_gold: z.number().int().min(1).safe(), remaining_quantity: z.number().int().nonnegative().safe(),
}).superRefine((snapshot, ctx) => {
  // The ledger keeps the quantity at purchase time even after a shield unit is
  // consumed by habit.freeze.
  if (snapshot.total_price_gold !== snapshot.unit_price_gold * snapshot.quantity || snapshot.remaining_quantity !== snapshot.quantity) ctx.addIssue({ code: "custom", message: "Invalid purchase calculation" });
});
export const ledgerCalculationSchema = z.union([anyCalculationSchema, purchaseCalculationSchema]);
export const characterSchema = z.strictObject({ ...entityBaseSchema.shape, deleted_at: z.null(), display_name: z.string().max(300), xp_total: amountSchema, gold_balance: amountSchema });
export const ledgerSchema = z.strictObject({
  id: uuidSchema, workspace_id: workspaceIdSchema, award_key: z.string().min(1).max(300),
  event_type: z.enum(["completion", "streak_adjustment", "purchase"]), source_id: uuidSchema, xp_delta: amountSchema, gold_delta: signedAmountSchema,
  stat_id: uuidSchema.nullable(), stat_xp_delta: amountSchema, formula_version: z.literal("rpg-v1"), calculation_snapshot: ledgerCalculationSchema,
  created_at: timestampSchema, sync_version: revisionSchema,
}).superRefine((ledger, ctx) => {
  const snapshot = ledger.calculation_snapshot;
  if ("kind" in snapshot) {
    if (snapshot.kind === "purchase") {
      if (ledger.event_type !== "purchase" || ledger.xp_delta !== 0 || ledger.gold_delta !== -snapshot.total_price_gold || ledger.stat_id !== null || ledger.stat_xp_delta !== 0) ctx.addIssue({ code: "custom", message: "Invalid purchase ledger" });
      return;
    }
    if (snapshot.kind === "habit_streak_adjustment") {
      if (ledger.event_type !== "streak_adjustment" || ledger.xp_delta !== 0 || ledger.stat_id !== null || ledger.stat_xp_delta !== 0 || ledger.gold_delta !== snapshot.gold_delta) ctx.addIssue({ code: "custom", message: "Invalid adjustment ledger" });
      return;
    }
    if (ledger.event_type !== "completion" || ledger.xp_delta !== snapshot.xp_awarded || ledger.gold_delta !== snapshot.gold_awarded || ledger.stat_xp_delta !== (ledger.stat_id ? ledger.xp_delta : 0)) ctx.addIssue({ code: "custom", message: "Invalid ledger deltas" });
    return;
  }
  if (ledger.event_type !== "completion" || ledger.xp_delta !== snapshot.xp_awarded || ledger.gold_delta !== snapshot.gold_awarded || ledger.stat_xp_delta !== (ledger.stat_id ? ledger.xp_delta : 0)) ctx.addIssue({ code: "custom", message: "Invalid ledger deltas" });
  if (snapshot.reward_policy === "legacy_none" && ledger.stat_id !== null) ctx.addIssue({ code: "custom", message: "Invalid legacy stat" });
});
export const estimateSchema = z.strictObject({
  id: uuidSchema, workspace_id: workspaceIdSchema, task_id: uuidSchema, command_id: uuidSchema,
  completed_at: timestampSchema, formula_version: z.literal("rpg-v1"), calculation_snapshot: calculationSchema,
  stat_id: uuidSchema.nullable().optional(),
}).superRefine((estimate, ctx) => {
  if (estimate.calculation_snapshot.reward_policy !== "normal" || completionOnTime(estimate.completed_at, estimate.calculation_snapshot.effective_deadline) !== estimate.calculation_snapshot.on_time) ctx.addIssue({ code: "custom", message: "Invalid estimate" });
});
export const occurrenceEstimateSchema = z.strictObject({
  id: uuidSchema, workspace_id: workspaceIdSchema, owner_type: z.enum(["task", "habit"]), owner_id: uuidSchema,
  schedule_revision_id: uuidSchema, occurrence_key: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  subject_key: z.string().min(1), command_id: uuidSchema, completed_at: timestampSchema,
  formula_version: z.literal("rpg-v1"), calculation_snapshot: z.union([calculationSchema, habitCalculationSchema]), stat_id: uuidSchema.nullable().optional(),
}).superRefine((estimate, ctx) => {
  const expected = estimate.owner_type === "task" ? `task-occurrence:${estimate.owner_id}:${estimate.schedule_revision_id}:${estimate.occurrence_key}` : `habit:${estimate.owner_id}:${estimate.schedule_revision_id}:${estimate.occurrence_key}`;
  const calculation = estimate.calculation_snapshot;
  if (estimate.subject_key !== expected || estimate.owner_type === "task" && ("kind" in calculation || calculation.reward_policy !== "normal" || completionOnTime(estimate.completed_at, calculation.effective_deadline) !== calculation.on_time) || estimate.owner_type === "habit" && (!("kind" in calculation) || calculation.kind !== "habit_base")) ctx.addIssue({ code: "custom", message: "Invalid occurrence estimate" });
});
export const readSchemas = { activity_completion: completionSchema, economy_ledger: ledgerSchema, character: characterSchema, inventory_purchase: authoritativePurchaseSchema };
export type Ledger = z.infer<typeof ledgerSchema>;
export type Character = z.infer<typeof characterSchema>;
export type CompletionEstimate = z.infer<typeof estimateSchema>;
export type OccurrenceEstimate = z.infer<typeof occurrenceEstimateSchema>;

export function validateEstimates(history: ActivityCompletion[], estimates: CompletionEstimate[], queue: QueueEntry[]) {
  const historyById = new Map(history.map((entry) => [entry.id, entry])), queueById = new Map(queue.map((entry) => [entry.id, entry]));
  if (new Set(estimates.map((e) => e.task_id)).size !== estimates.length || new Set(estimates.map((e) => e.id)).size !== estimates.length) throw new Error("INVALID_REFERENCE");
  for (const estimate of estimates) {
    const completion = historyById.get(estimate.id), command = queueById.get(estimate.command_id), calculation = estimate.calculation_snapshot;
    if (!completion || completion.subject_type !== "task" || completion.subject_key !== estimate.task_id || completion.command_id !== estimate.command_id || completion.completed_at !== estimate.completed_at || completion.workspace_id !== estimate.workspace_id || command?.operation !== "task.complete" || command.entity_id !== estimate.task_id || command.payload.completed_at !== estimate.completed_at || command.payload.completion_id !== estimate.id || command.payload.economy_version !== 1 || command.payload.reward_policy !== "normal" || completion.difficulty_snapshot !== calculation.difficulty || completion.priority_snapshot !== calculation.priority || JSON.stringify(completion.effective_deadline_snapshot) !== JSON.stringify(calculation.effective_deadline)) throw new Error("INVALID_REFERENCE");
    if (completion.stat_id_snapshot !== (estimate.stat_id ?? null)) throw new Error("INVALID_REFERENCE");
  }
}

export function validateOccurrenceEstimates(history: ActivityCompletion[], estimates: OccurrenceEstimate[], queue: QueueEntry[]) {
  const historyById = new Map(history.map((entry) => [entry.id, entry])), queueById = new Map(queue.map((entry) => [entry.id, entry]));
  if (new Set(estimates.map((entry) => entry.subject_key)).size !== estimates.length || new Set(estimates.map((entry) => entry.id)).size !== estimates.length) throw new Error("INVALID_REFERENCE");
  for (const estimate of estimates) {
    const completion = historyById.get(estimate.id), command = queueById.get(estimate.command_id), calculation = estimate.calculation_snapshot;
    const subjectType = estimate.owner_type === "task" ? "task_occurrence" : "habit_occurrence";
    if (!completion || completion.subject_type !== subjectType || completion.subject_key !== estimate.subject_key || completion.command_id !== estimate.command_id || completion.completed_at !== estimate.completed_at || completion.workspace_id !== estimate.workspace_id || command?.entity_id !== estimate.owner_id || command.payload.completion_id !== estimate.id || command.payload.occurrence_key !== estimate.occurrence_key || command.payload.schedule_revision_id !== estimate.schedule_revision_id || command.payload.completed_at !== estimate.completed_at || command.payload.economy_version !== (estimate.owner_type === "task" ? 2 : 1) || command.operation !== (estimate.owner_type === "task" ? "task.complete" : "habit.complete")) throw new Error("INVALID_REFERENCE");
    if (completion.stat_id_snapshot !== (estimate.stat_id ?? null) || completion.difficulty_snapshot !== calculation.difficulty) throw new Error("INVALID_REFERENCE");
  }
}

export function baseAwardKey(completion: ActivityCompletion): string {
  if (completion.subject_type === "task") return `task:${completion.subject_key}`;
  if (completion.subject_type === "task_occurrence") return completion.subject_key;
  return `${completion.subject_key}:base`;
}

function signedTotal(total: number, delta: number): number {
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(delta) || Math.abs(total) > maxSafe || Math.abs(delta) > maxSafe || Math.abs(total + delta) > maxSafe) throw new Error("ECONOMY_OVERFLOW");
  return total + delta;
}

export function validateEconomy(history: ActivityCompletion[], ledgers: Ledger[], characters: Character[], cursor: string, streaks: HabitStreak[] = [], purchases: InventoryPurchase[] = []) {
  const completions = new Map(history.map((item) => [item.id, item]));
  const subjects = new Map(history.map((item) => [item.subject_key, item]));
  const purchasesById = new Map(purchases.map((item) => [item.id, item]));
  if (purchasesById.size !== purchases.length || completions.size !== history.length || subjects.size !== history.length || new Set(ledgers.map((item) => item.award_key)).size !== ledgers.length || characters.length > 1 || ledgers.length && characters.length !== 1) throw new Error("SYNC_CONFLICT");
  const baseBySource = new Map<string, Ledger>();
  const purchaseBySource = new Map<string, Ledger>();
  const paidBySubject = new Map<string, number>();
  let xp = 0, gold = 0;
  for (const ledger of ledgers) {
    const calculation = ledger.calculation_snapshot;
    if (ledger.event_type === "purchase") {
      // The spend credits no XP, cannot move the stat, and snapshots the price
      // at purchase time. Replays of a purchase stay stable after freeze.
      const purchase = purchasesById.get(ledger.source_id);
      if (!purchase || purchase.status !== "completed" || purchase.workspace_id !== ledger.workspace_id) throw new Error("SYNC_CONFLICT");
      if (!("kind" in calculation) || calculation.kind !== "purchase" || purchaseBySource.has(purchase.id)
        || ledger.award_key !== `purchase:${purchase.command_id}` || ledger.xp_delta !== 0 || ledger.gold_delta !== -purchase.total_price_gold
        || ledger.stat_id !== null || ledger.stat_xp_delta !== 0 || BigInt(ledger.sync_version) > BigInt(purchase.sync_version)
        || calculation.unit_price_gold !== purchase.unit_price_gold || calculation.quantity !== purchase.quantity
        || calculation.total_price_gold !== purchase.total_price_gold || calculation.remaining_quantity !== purchase.quantity) throw new Error("SYNC_CONFLICT");
      purchaseBySource.set(purchase.id, ledger);
      xp = signedTotal(xp, ledger.xp_delta); gold = signedTotal(gold, ledger.gold_delta);
      continue;
    }
    const completion = completions.get(ledger.source_id);
    if (!completion || ledger.workspace_id !== completion.workspace_id) throw new Error("SYNC_CONFLICT");
    if (ledger.event_type === "completion") {
      if (baseBySource.has(completion.id) || ledger.award_key !== baseAwardKey(completion) || ledger.sync_version !== completion.sync_version || ledger.created_at !== completion.created_at) throw new Error("SYNC_CONFLICT");
      baseBySource.set(completion.id, ledger);
      if (completion.subject_type === "habit_occurrence") {
        if (!("kind" in calculation) || calculation.kind !== "habit_base" || calculation.difficulty !== completion.difficulty_snapshot || completion.priority_snapshot !== "medium" || completion.effective_deadline_snapshot !== null) throw new Error("SYNC_CONFLICT");
      } else {
        if ("kind" in calculation || calculation.difficulty !== completion.difficulty_snapshot || calculation.priority !== completion.priority_snapshot || JSON.stringify(calculation.effective_deadline) !== JSON.stringify(completion.effective_deadline_snapshot) || calculation.on_time !== completionOnTime(completion.completed_at, calculation.effective_deadline)) throw new Error("SYNC_CONFLICT");
      }
      if (completion.stat_id_snapshot !== ledger.stat_id) throw new Error("SYNC_CONFLICT");
    } else {
      if (completion.subject_type !== "habit_occurrence" || !("kind" in calculation) || calculation.kind !== "habit_streak_adjustment" || ledger.award_key !== `${completion.subject_key}:streak:${calculation.calculation_revision}`) throw new Error("SYNC_CONFLICT");
    }
    paidBySubject.set(completion.subject_key, addAwardTotal(paidBySubject.get(completion.subject_key) ?? 0, ledger.gold_delta));
    xp = signedTotal(xp, ledger.xp_delta); gold = signedTotal(gold, ledger.gold_delta);
  }
  if (baseBySource.size !== history.length) throw new Error("SYNC_CONFLICT");
  for (const purchase of purchases) if (purchase.status === "completed" && !purchaseBySource.has(purchase.id)) throw new Error("SYNC_CONFLICT");
  // The confirmed balance can never end negative; only per-row deltas for a
  // purchase are signed.
  if (gold < 0) throw new Error("SYNC_CONFLICT");
  for (const streak of streaks) {
    habitStreakSchema.parse(streak);
    const completion = subjects.get(streak.subject_key);
    if (!completion || completion.subject_type !== "habit_occurrence" || streak.paid_gold !== (paidBySubject.get(streak.subject_key) ?? 0)) throw new Error("SYNC_CONFLICT");
  }
  if (characters.some((item) => item.xp_total !== xp || item.gold_balance !== gold)) throw new Error("SYNC_CONFLICT");
  for (const item of [...history, ...ledgers, ...characters, ...streaks, ...purchases]) if (item.sync_version === "0" || BigInt(item.sync_version) > BigInt(cursor)) throw new Error("INVALID_RESPONSE");
}

/**
 * Whether a ledger row is inside the confirmed frontier (atom 5.4.01).
 * `confirmedThrough` is a sync-version ordinal; rows above it are committed
 * but unpushed in `remote_synced` mode and count as pending in the view.
 */
export function isConfirmedLedgerRow(row: Ledger, confirmedThroughSyncVersion: number): boolean {
  return BigInt(row.sync_version) <= BigInt(confirmedThroughSyncVersion);
}
