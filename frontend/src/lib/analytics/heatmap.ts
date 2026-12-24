import type { ActivityCompletion, EntityMap } from "../domain/contracts";

export type HabitLogLike = {
  habit_id: string;
  scheduled_local_at: string;
  status: "completed" | "frozen";
  completed_at: string | null;
  shield_purchase_id?: string | null;
};

export type HeatDay = { day: string; count: number; intensity: 0 | 1 | 2 | 3 | 4 };
export type HabitStat = { habitId: string; title: string; completedDays: number; currentStreak: number; lastDay: string | null };

export type HeatmapData = {
  days: HeatDay[];
  weeks: HeatDay[][];
  total: number;
  activeDays: number;
  currentStreak: number;
  bestStreak: number;
  perHabit: HabitStat[];
};

function addDays(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}

function intensity(count: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count <= 3) return 2;
  if (count <= 6) return 3;
  return 4;
}

function streakOf(days: Set<string>, today: string): number {
  let streak = 0, cursor = today;
  if (!days.has(cursor)) cursor = addDays(today, -1);
  while (days.has(cursor)) { streak++; cursor = addDays(cursor, -1); }
  return streak;
}

/** Pure read-only derivation from immutable history and habit logs.
 *  No new persistence, no XP/Gold recalculation or awards. */
export function buildHeatmap(input: {
  completions: ActivityCompletion[];
  habitLogs: HabitLogLike[];
  habits: EntityMap["habit"][];
  today: string;
  weeks?: number;
  weekStart?: "mo" | "su";
}): HeatmapData {
  const weeks = Math.min(52, Math.max(8, input.weeks ?? 26));
  const totalDays = weeks * 7;
  const weekStart = input.weekStart ?? "mo";
  const shift = weekStart === "mo" ? (new Date(`${input.today}T00:00:00Z`).getUTCDay() + 6) % 7 : new Date(`${input.today}T00:00:00Z`).getUTCDay();
  const last = addDays(input.today, 6 - shift);
  const start = addDays(last, -(totalDays - 1));
  const counts = new Map<string, number>();
  const bump = (day: string) => {
    if (day >= start && day <= last) counts.set(day, (counts.get(day) ?? 0) + 1);
  };
  for (const entry of input.completions) bump(entry.completed_at.slice(0, 10));
  for (const log of input.habitLogs) if (log.status === "completed") bump(log.completed_at?.slice(0, 10) ?? log.scheduled_local_at.slice(0, 10));
  const days: HeatDay[] = Array.from({ length: totalDays }, (_, i) => {
    const day = addDays(start, i);
    const count = counts.get(day) ?? 0;
    return { day, count, intensity: intensity(count) };
  });
  const weeksGrid: HeatDay[][] = [];
  for (let i = 0; i < days.length; i += 7) weeksGrid.push(days.slice(i, i + 7));
  const active = new Set(days.filter((d) => d.count > 0).map((d) => d.day));
  let best = 0, run = 0;
  for (const day of days) {
    run = active.has(day.day) ? run + 1 : 0;
    if (run > best) best = run;
  }
  const byHabit = new Map<string, Set<string>>();
  for (const log of input.habitLogs) {
    if (log.status !== "completed") continue;
    const day = (log.completed_at ?? log.scheduled_local_at).slice(0, 10);
    const set = byHabit.get(log.habit_id) ?? new Set<string>();
    set.add(day);
    byHabit.set(log.habit_id, set);
  }
  const habitsById = new Map(input.habits.map((h) => [h.id, h]));
  const perHabit: HabitStat[] = [...byHabit.entries()].map(([habitId, set]) => ({
    habitId,
    title: habitsById.get(habitId)?.title ?? "Привычка недоступна",
    completedDays: set.size,
    currentStreak: streakOf(set, input.today),
    lastDay: [...set].sort().at(-1) ?? null,
  })).sort((a, b) => b.completedDays - a.completedDays || a.title.localeCompare(b.title));
  return {
    days, weeks: weeksGrid,
    total: days.reduce((sum, d) => sum + d.count, 0),
    activeDays: active.size,
    currentStreak: streakOf(active, input.today),
    bestStreak: best,
    perHabit,
  };
}
