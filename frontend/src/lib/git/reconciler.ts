import type { ActivityCompletion, AuthoritativePurchase, EntityMap, HabitLog, HabitStreak, ScheduleRevision } from "../domain/contracts";

type Habit = EntityMap["habit"];
import type { Ledger } from "../domain/economy";
import { habitAward } from "../domain/task-award";
import { streakCount } from "../domain/habit-progress";

// Deterministic ledger reconciliation (atom 6.1.02, §4.4 step 2-5). Pure
// function over two ledger states: union by primary keys, first-by-
// (created_at,id) wins for completions (subject_key) and awards
// (award_key), concurrent purchases replayed in (created_at,id) order with
// overdrafts rejected, and positive-only streak adjustments recomputed
// chronologically. The result always satisfies gold_balance >= 0 at every
// prefix of the replay (when the inputs were each internally valid).

export interface LedgerReconcileSide {
  ledger: Ledger[];
  completions: ActivityCompletion[];
  purchases: AuthoritativePurchase[];
  habitLogs: HabitLog[];
  scheduleRevisions: ScheduleRevision[];
  habitStreaks: HabitStreak[];
}

export interface LedgerReconcileResult {
  ledger: Ledger[];
  completions: ActivityCompletion[];
  purchases: AuthoritativePurchase[];
  habitLogs: HabitLog[];
  scheduleRevisions: ScheduleRevision[];
  habitStreaks: HabitStreak[];
  suppressedDuplicateAwardKeys: string[];
  rejectedOverdraftPurchaseIds: string[];
  streakAdjustments: Ledger[];
  goldBalance: number;
  xpTotal: number;
}

function byCreatedThenId<T extends { created_at: string; id: string }>(a: T, b: T): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const ZERO_TEN = (value: number): string => {
  const text = String(Math.max(0, Math.trunc(value)));
  return text.length >= 10 ? text.slice(-10) : text.padStart(10, "0");
};
// Deterministic UUIDv7-shaped id for synthetic ledger rows (last group = 12 hex).
function syntheticId(prefix: "4e", revision: number): string {
  return `0193a4f2-7c41-7b20-9a10-${prefix}${ZERO_TEN(revision)}`;
}

function unionBy<T extends { id: string }>(ours: T[], theirs: T[]): T[] {
  const byId = new Map<string, T>();
  for (const row of theirs) byId.set(row.id, row);
  for (const row of ours) byId.set(row.id, row);
  return [...byId.values()];
}

export function reconcileLedgers(
  ours: LedgerReconcileSide,
  theirs: LedgerReconcileSide,
  habits: Habit[],
): LedgerReconcileResult {
  const scheduleRevisions = unionBy(ours.scheduleRevisions, theirs.scheduleRevisions).sort(byCreatedThenId);

  // Habit logs: union by id; occurrence conflicts keep the earlier row.
  const habitLogByOccurrence = new Map<string, HabitLog>();
  for (const row of [...ours.habitLogs, ...theirs.habitLogs].sort(byCreatedThenId)) {
    const key = `${row.habit_id}:${row.schedule_revision_id}:${row.occurrence_key}`;
    if (!habitLogByOccurrence.has(key)) habitLogByOccurrence.set(key, row);
  }
  const habitLogs = [...habitLogByOccurrence.values()].sort(byCreatedThenId);

  // Completions: unique by subject_key, earliest (created_at,id) wins.
  const completionBySubject = new Map<string, ActivityCompletion>();
  for (const row of [...ours.completions, ...theirs.completions].sort(byCreatedThenId)) {
    if (!completionBySubject.has(row.subject_key)) completionBySubject.set(row.subject_key, row);
  }
  const completions = [...completionBySubject.values()].sort(byCreatedThenId);
  const keptCompletionIds = new Set(completions.map((row) => row.id));

  // Ledger rows: unique by award_key, earliest wins; rows pointing at a
  // suppressed duplicate completion are dropped with it.
  const suppressedDuplicateAwardKeys: string[] = [];
  const ledgerByAward = new Map<string, Ledger>();
  for (const row of [...ours.ledger, ...theirs.ledger].sort(byCreatedThenId)) {
    if (ledgerByAward.has(row.award_key)) {
      suppressedDuplicateAwardKeys.push(row.award_key);
      continue;
    }
    if (row.event_type !== "purchase" && !keptCompletionIds.has(row.source_id)) {
      suppressedDuplicateAwardKeys.push(row.award_key);
      continue;
    }
    ledgerByAward.set(row.award_key, row);
  }

  // Purchases: union by id; command duplicates keep the earliest row.
  const purchaseByCommand = new Map<string, AuthoritativePurchase>();
  for (const row of [...ours.purchases, ...theirs.purchases].sort(byCreatedThenId)) {
    if (!purchaseByCommand.has(row.command_id)) purchaseByCommand.set(row.command_id, row);
  }
  const purchaseById = new Map<string, AuthoritativePurchase>();
  for (const row of purchaseByCommand.values()) purchaseById.set(row.id, row);

  // Replay in (created_at,id) order rejecting overdraft purchases.
  const replayRows = [...ledgerByAward.values()].sort(byCreatedThenId);
  const rejectedOverdraftPurchaseIds: string[] = [];
  const rejectedAwardKeys = new Set<string>();
  let balance = 0;
  for (const row of replayRows) {
    if (row.event_type === "purchase") {
      const purchase = purchaseById.get(row.source_id);
      if (!purchase || balance + row.gold_delta < 0) {
        rejectedAwardKeys.add(row.award_key);
        if (purchase) rejectedOverdraftPurchaseIds.push(purchase.id);
        continue;
      }
    }
    balance += row.gold_delta;
    if (balance < 0) {
      // A completion row can only add gold; treat negative prefix as a
      // rejected purchase row that slipped the check above.
      balance -= row.gold_delta;
      rejectedAwardKeys.add(row.award_key);
    }
  }
  const purchases: AuthoritativePurchase[] = [...purchaseById.values()].map((row) =>
    rejectedOverdraftPurchaseIds.includes(row.id)
      ? { ...row, status: "rejected" as const, remaining_quantity: 0 }
      : row,
  ).sort(byCreatedThenId);
  const ledgerKept = replayRows.filter((row) => !rejectedAwardKeys.has(row.award_key));

  // Streak recomputation over the merged chronological log series.
  const streakAdjustments: Ledger[] = [];
  const maxSync = Math.max(0, ...ours.ledger.map((r) => Number(r.sync_version)), ...theirs.ledger.map((r) => Number(r.sync_version)));
  let nextSync = maxSync;
  const paidBySubject = new Map<string, number>();
  for (const row of ledgerKept) {
    const completion = completions.find((c) => c.id === row.source_id);
    if (completion) paidBySubject.set(completion.subject_key, (paidBySubject.get(completion.subject_key) ?? 0) + row.gold_delta);
  }
  const habitById = new Map(habits.map((h) => [h.id, h]));
  const streakRows = new Map<string, HabitStreak>();
  for (const row of [...ours.habitStreaks, ...theirs.habitStreaks]) streakRows.set(row.subject_key, row);
  const completedLogs = habitLogs.filter((log) => log.status === "completed");
  for (const habit of habits) {
    const logs = completedLogs.filter((log) => log.habit_id === habit.id);
    if (logs.length === 0) continue;
    const revisions = scheduleRevisions.filter((r) => r.owner_id === habit.id);
    logs.sort((a, b) => (a.scheduled_local_at < b.scheduled_local_at ? -1 : 1));
    for (const log of logs) {
      const revision = revisions.find((r) => r.id === log.schedule_revision_id);
      if (!revision) continue;
      const subject = `habit:${habit.id}:${log.schedule_revision_id}:${log.occurrence_key}`;
      const completion = completionBySubject.get(subject);
      if (!completion) continue;
      const count = Math.max(1, streakCount({
        revision,
        revisions,
        activeFrom: habit.active_from,
        occurrenceKey: log.occurrence_key,
        nowMs: Date.parse(log.scheduled_local_at),
        logs: completedLogs.filter((l) => l.habit_id === habit.id),
      }));
      const desired = habitAward(habit.difficulty, count);
      const paid = paidBySubject.get(subject) ?? 0;
      let calculationRevision = log.sync_version;
      const existing = streakRows.get(subject);
      if (existing && BigInt(existing.calculation_revision) > BigInt(calculationRevision)) {
        calculationRevision = existing.calculation_revision;
      }
      if (desired.gold > paid) {
        nextSync += 1;
        const sync = String(nextSync);
        const awardKey = `${subject}:streak:${sync}`;
        if (!ledgerKept.some((r) => r.award_key === awardKey)) {
          streakAdjustments.push({
            id: syntheticId("4e", nextSync),
            workspace_id: completion.workspace_id, award_key: awardKey,
            event_type: "streak_adjustment", source_id: completion.id, xp_delta: 0,
            gold_delta: desired.gold - paid, stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
            calculation_snapshot: {
              kind: "habit_streak_adjustment", difficulty: habit.difficulty,
              streak_count: count, streak_multiplier_percent: desired.percent,
              previous_gold: paid, desired_gold: desired.gold, gold_delta: desired.gold - paid,
              calculation_revision: sync,
            },
            created_at: completion.completed_at, sync_version: sync,
          });
          paidBySubject.set(subject, paid + (desired.gold - paid));
          calculationRevision = sync;
        }
      }
      const paidNow = paidBySubject.get(subject) ?? 0;
      if (!existing || existing.successful_count !== count || existing.paid_gold !== paidNow
        || existing.calculation_revision !== calculationRevision) {
        streakRows.set(subject, {
          id: existing?.id ?? log.id,
          workspace_id: completion.workspace_id, habit_id: habit.id,
          schedule_revision_id: log.schedule_revision_id, occurrence_key: log.occurrence_key,
          subject_key: subject, successful_count: count, paid_gold: paidNow,
          calculation_revision: calculationRevision,
          updated_at: completion.completed_at, sync_version: existing?.sync_version ?? log.sync_version,
        });
      }
    }
  }
  void habitById;

  const ledger = [...ledgerKept, ...streakAdjustments].sort(byCreatedThenId);
  const goldBalance = ledger.reduce((sum, row) => sum + row.gold_delta, 0);
  const xpTotal = ledger.reduce((sum, row) => sum + row.xp_delta, 0);
  return {
    ledger,
    completions: completions.filter((c) => ledger.some((row) => row.source_id === c.id) || c.subject_type !== undefined),
    purchases,
    habitLogs,
    scheduleRevisions,
    habitStreaks: [...streakRows.values()].sort((a, b) => (a.subject_key < b.subject_key ? -1 : 1)),
    suppressedDuplicateAwardKeys: [...new Set(suppressedDuplicateAwardKeys)].sort(),
    rejectedOverdraftPurchaseIds: rejectedOverdraftPurchaseIds.sort(),
    streakAdjustments,
    goldBalance,
    xpTotal,
  };
}
