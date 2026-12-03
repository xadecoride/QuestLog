import type { HabitLog, ScheduleRevision } from "./contracts";
import { occurrences } from "./recurrence";

const windowMs = 62 * 86_400_000;

// Pending (not confirmed) streak estimate. Generation is bounded to the last
// 62 local days, matching the documented view window; missing an expired
// occurrence resets the count. The server recomputes the full chronological
// streak and its confirmed award remains authoritative.
export function streakCount(input: {
  revision: ScheduleRevision;
  revisions: ScheduleRevision[];
  activeFrom: string;
  occurrenceKey: string;
  nowMs: number;
  logs: HabitLog[];
}): number {
  const { revision, occurrenceKey } = input;
  const scheduled = new Map<string, string>();
  const end = `${occurrenceKey.slice(0, 10)}T23:59:59Z`;
  const floor = new Date(Date.parse(`${input.activeFrom}T00:00:00Z`) > Date.parse(end) - windowMs
    ? Date.parse(`${input.activeFrom}T00:00:00Z`) : Date.parse(end) - windowMs).toISOString().slice(0, 10);
  for (const candidate of input.revisions) {
    if (candidate.owner_type !== revision.owner_type || candidate.owner_id !== revision.owner_id) continue;
    let generated;
    try { generated = occurrences(candidate, { start: `${floor}T00:00:00Z`, end, limit: 400 }); }
    catch { continue; }
    for (const occurrence of generated) {
      if (occurrence.occurrence_key >= candidate.effective_from && occurrence.occurrence_key.slice(0, 10) >= input.activeFrom) scheduled.set(occurrence.occurrence_key, occurrence.scheduled_at);
    }
  }
  const keys = [...scheduled.keys()].sort();
  const logs = new Map(input.logs.map((log) => [log.occurrence_key, log]));
  let count = 0;
  for (const key of keys) {
    if (key > occurrenceKey) break;
    const log = logs.get(key);
    if (log?.status === "frozen") continue;
    if (log?.status === "completed" || key === occurrenceKey) count += 1;
    else if (key < occurrenceKey && Date.parse(scheduled.get(key) ?? "0") <= input.nowMs) count = 0;
  }
  return Math.max(1, count);
}
