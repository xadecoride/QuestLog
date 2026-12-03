import type { ActivityCompletion, Task } from "./contracts";

type Deadline = ActivityCompletion["effective_deadline_snapshot"];
export function completionOnTime(completedAt: string, deadline: Deadline): boolean {
  if (!deadline) return false;
  const completed = new Date(completedAt);
  if (!Number.isFinite(completed.getTime())) throw new Error("Invalid completion timestamp");
  if (deadline.due_at) return completed.getTime() <= new Date(deadline.due_at).getTime();
  // A malformed timezone can only come from an unvalidated in-memory Review
  // edit; it must never crash the forecast render. Accept revalidates the rule
  // (timezoneSchema) and rejects it transactionally, so a false "not on time"
  // here is only a display-side fallback.
  let parts: Intl.DateTimeFormatPart[];
  try { parts = new Intl.DateTimeFormat("en", { timeZone: deadline.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(completed); }
  catch { return false; }
  const part = (type: string) => parts.find((value) => value.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}` <= deadline.due_date!;
}
export function taskAward(difficulty: Task["difficulty"], priority: Task["priority"], mode: Task["reward_mode"], policy: "normal" | "legacy_none", onTime: boolean) {
  const base = ({ trivial: [5, 2], easy: [15, 5], medium: [30, 10], hard: [60, 20], epic: [120, 40] } as const)[difficulty];
  const p = { low: 100, medium: 105, high: 110, critical: 115 }[priority];
  if (!base || !p || !["normal", "none"].includes(mode) || !["normal", "legacy_none"].includes(policy)) throw new Error("Invalid award input");
  if (mode === "none" || policy === "legacy_none") return { xp: 0, gold: 0 };
  return { xp: Math.floor((base[0] * p * (onTime ? 105 : 100) + 5000) / 10000), gold: Math.floor((base[1] * p + 50) / 100) };
}
export function habitAward(difficulty: Task["difficulty"], successfulCount: number) {
  const base = ({ trivial: [5, 2], easy: [15, 5], medium: [30, 10], hard: [60, 20], epic: [120, 40] } as const)[difficulty];
  if (!base || !Number.isSafeInteger(successfulCount) || successfulCount < 1) throw new Error("Invalid habit award input");
  const percent = 100 + Math.min(50, 5 * Math.floor(successfulCount / 3));
  return { xp: base[0], gold: Math.floor((base[1] * percent + 50) / 100), percent, baseGold: base[1] };
}
export function addAwardTotal(total: number, delta: number): number {
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(delta) || total < 0 || delta < 0 || delta > Number.MAX_SAFE_INTEGER - total) throw new Error("ECONOMY_OVERFLOW");
  return total + delta;
}
