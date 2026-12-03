import type { QueueEntry } from "./contracts";
import type { Character, CompletionEstimate, Ledger, OccurrenceEstimate } from "./economy";
import { addAwardTotal } from "./task-award";
import type { StoredReceipt } from "../sync/state";

function occurrenceSubject(entry: QueueEntry): string | null {
  if (entry.operation === "habit.complete") return `habit:${String(entry.payload.habit_id)}:${String(entry.payload.schedule_revision_id)}:${String(entry.payload.occurrence_key)}`;
  if (entry.operation === "task.complete" && entry.payload.economy_version === 2) {
    return `task-occurrence:${String(entry.payload.task_id)}:${String(entry.payload.schedule_revision_id)}:${String(entry.payload.occurrence_key)}`;
  }
  return null;
}

export function economyView(ledgers: Ledger[], characters: Character[], estimates: CompletionEstimate[], queue: QueueEntry[], receipts: StoredReceipt[], cursor: string, occurrenceEstimates: OccurrenceEstimate[] = []) {
  const awarded = new Set(ledgers.map((item) => item.award_key)), receiptById = new Map(receipts.map((item) => [item.id, item.receipt]));
  function unresolved(entry: QueueEntry) {
    if (entry.state === "blocked") return false;
    const receipt = receiptById.get(entry.id);
    if (receipt?.status === "rejected" || receipt && BigInt(receipt.committed_revision) <= BigInt(cursor) && ["applied", "merged", "duplicate"].includes(receipt.status)) return false;
    return true;
  }
  const pendingSubjects = new Set<string>(), pendingOccurrences = new Map<string, OccurrenceEstimate>();
  for (const entry of queue) {
    if (!unresolved(entry)) continue;
    const subject = occurrenceSubject(entry);
    if (subject) pendingSubjects.add(subject);
    else if (entry.operation === "task.complete" && entry.payload.economy_version === 1 && entry.payload.reward_policy === "normal") pendingSubjects.add(entry.entity_id);
  }
  let pendingXp = 0, pendingGold = 0;
  const pendingStatXp: Record<string, number> = {};
  for (const estimate of estimates) if (pendingSubjects.has(estimate.task_id) && !awarded.has(`task:${estimate.task_id}`)) {
    pendingXp = addAwardTotal(pendingXp, estimate.calculation_snapshot.xp_awarded);
    pendingGold = addAwardTotal(pendingGold, estimate.calculation_snapshot.gold_awarded);
    if (estimate.stat_id) pendingStatXp[estimate.stat_id] = addAwardTotal(pendingStatXp[estimate.stat_id] ?? 0, estimate.calculation_snapshot.xp_awarded);
  }
  for (const estimate of occurrenceEstimates) if (pendingSubjects.has(estimate.subject_key)) pendingOccurrences.set(estimate.subject_key, estimate);
  for (const [subject, estimate] of pendingOccurrences) {
    const key = estimate.owner_type === "habit" ? `${subject}:base` : subject;
    if (awarded.has(key) || awarded.has(subject)) continue;
    pendingXp = addAwardTotal(pendingXp, estimate.calculation_snapshot.xp_awarded);
    pendingGold = addAwardTotal(pendingGold, estimate.calculation_snapshot.gold_awarded);
    if (estimate.stat_id) pendingStatXp[estimate.stat_id] = addAwardTotal(pendingStatXp[estimate.stat_id] ?? 0, estimate.calculation_snapshot.xp_awarded);
  }
  // The visible balance credits a completion immediately: it is the confirmed
  // server projection plus every still-unresolved local estimate. `confirmed*`
  // stays authoritative (`confirmed gold = sum(ledger.gold_delta)`), while
  // `total*` is the optimistic number the user sees and may briefly exceed it.
  const confirmedXp = characters[0]?.xp_total ?? 0, confirmedGold = characters[0]?.gold_balance ?? 0;
  return { confirmedXp, confirmedGold, pendingXp, pendingGold, pendingStatXp, totalXp: addAwardTotal(confirmedXp, pendingXp), totalGold: addAwardTotal(confirmedGold, pendingGold) };
}
export type EconomyView = ReturnType<typeof economyView>;
