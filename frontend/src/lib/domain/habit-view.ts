import type { EntityMap, HabitLog, HabitStreak, ScheduleRevision } from "./contracts";
import { streakCount } from "./habit-progress";
import type { Occurrence } from "./recurrence";
import { todayOccurrence } from "./recurrence-ui";

type Habit = EntityMap["habit"];

export function habitLogSubject(log: HabitLog): string {
  return `habit:${log.habit_id}:${log.schedule_revision_id}:${log.occurrence_key}`;
}

export function taskOccurrenceSubject(taskId: string, revisionId: string, key: string): string {
  return `task-occurrence:${taskId}:${revisionId}:${key}`;
}

export function habitForDay(habit: Habit, logs: HabitLog[], nowMs: number): { occurrence: Occurrence | null; completed: boolean } {
  const occurrence = todayOccurrence(habit.recurrence, nowMs);
  const completed = !!occurrence && logs.some((log) => log.habit_id === habit.id
    && log.schedule_revision_id === habit.recurrence.schedule_revision_id && log.occurrence_key === occurrence.occurrence_key);
  return { occurrence, completed };
}

// Confirmed streak comes from the server projection; before it arrives the
// bounded local estimate is shown as pending, never as a paid streak.
export function habitStreakView(input: {
  habit: Habit; revisions: ScheduleRevision[]; logs: HabitLog[]; streaks: HabitStreak[]; nowMs: number;
}): { count: number; confirmed: boolean } {
  const { habit, revisions, logs, streaks, nowMs } = input;
  const relevant = revisions.filter((revision) => revision.owner_type === "habit" && revision.owner_id === habit.id);
  const confirmed = streaks.filter((streak) => streak.habit_id === habit.id).sort((a, b) => a.occurrence_key.localeCompare(b.occurrence_key)).at(-1);
  const occurrence = todayOccurrence(habit.recurrence, nowMs);
  const local = occurrence && logs.find((log) => log.habit_id === habit.id
    && log.schedule_revision_id === habit.recurrence.schedule_revision_id && log.occurrence_key === occurrence.occurrence_key);
  if (local && occurrence && (!confirmed || confirmed.occurrence_key < occurrence.occurrence_key)) {
    const revision = relevant.find((item) => item.id === local.schedule_revision_id);
    if (revision) return {
      count: streakCount({ revision, revisions: relevant, activeFrom: habit.active_from, occurrenceKey: occurrence.occurrence_key, nowMs, logs }),
      confirmed: false,
    };
  }
  return { count: confirmed?.successful_count ?? 0, confirmed: !!confirmed };
}
