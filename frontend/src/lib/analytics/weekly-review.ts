import type { ActivityCompletion, EntityMap } from "../domain/contracts";
import type { HabitLogLike } from "./heatmap";

export type WeeklyReview = {
  weekStart: string;
  weekEnd: string;
  completions: number;
  habitsCompleted: number;
  habitsFrozen: number;
  xp: number;
  gold: number;
  topDays: Array<{ day: string; count: number }>;
  openCount: number;
};

function addDays(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}

/** Read-only weekly digest from immutable completion history and habit logs.
 *  Does not touch ledger, projections or XP/Gold balances. */
export function buildWeeklyReview(input: {
  completions: ActivityCompletion[];
  habitLogs: HabitLogLike[];
  tasks: EntityMap["task"][];
  today: string;
}): WeeklyReview {
  const shift = (new Date(`${input.today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const weekStart = addDays(input.today, -shift);
  const weekEnd = addDays(weekStart, 6);
  const inWeek = (day: string) => day >= weekStart && day <= weekEnd;
  const completions = input.completions.filter((entry) => inWeek(entry.completed_at.slice(0, 10)));
  const logs = input.habitLogs.filter((log) => inWeek((log.completed_at ?? log.scheduled_local_at).slice(0, 10)));
  const byDay = new Map<string, number>();
  for (const entry of completions) byDay.set(entry.completed_at.slice(0, 10), (byDay.get(entry.completed_at.slice(0, 10)) ?? 0) + 1);
  for (const log of logs) if (log.status === "completed") {
    const day = (log.completed_at ?? log.scheduled_local_at).slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }
  return {
    weekStart, weekEnd,
    completions: completions.length,
    habitsCompleted: logs.filter((log) => log.status === "completed").length,
    habitsFrozen: logs.filter((log) => log.status === "frozen").length,
    xp: 0, gold: 0, // XP/Gold come from ledger only; this view stays read-only.
    topDays: [...byDay.entries()].map(([day, count]) => ({ day, count })).sort((a, b) => b.count - a.count || a.day.localeCompare(b.day)).slice(0, 5),
    openCount: input.tasks.filter((task) => !task.deleted_at && task.status === "open").length,
  };
}
