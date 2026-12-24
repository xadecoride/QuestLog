import { occurrences } from "../domain/recurrence";
import type { Task } from "../domain/contracts";
import { localDay } from "../domain/task-dates";
import type { CalendarEvent } from "./ics";

export type CalendarEntry = {
  key: string;
  event: CalendarEvent;
  start_local: string;
  end_local: string | null;
  all_day: boolean;
};

export type DayPlanItem = {
  key: string;
  kind: "event" | "task";
  title: string;
  time: string;
  meta: string;
  taskId?: string;
  eventId?: string;
  conflict?: boolean;
};

export function monthGrid(year: number, month: number, weekStart: "mo" | "su"): string[] {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = weekStart === "mo" ? (first.getUTCDay() + 6) % 7 : first.getUTCDay();
  const start = new Date(Date.UTC(year, month - 1, 1 - offset));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells = Math.ceil((offset + daysInMonth) / 7) * 7;
  return Array.from({ length: cells }, (_, i) => {
    const d = new Date(start.getTime() + i * 86_400_000);
    return d.toISOString().slice(0, 10);
  });
}

function addMinutes(local: string, minutes: number): string {
  const date = new Date(`${local}Z`);
  return new Date(date.getTime() + minutes * 60_000).toISOString().slice(0, 19);
}

/** Bounded expansion of calendar events (including the strict RRULE subset)
 *  for a local-day window of at most 62 days. */
export function entriesInWindow(events: CalendarEvent[], startDay: string, endDay: string, limit = 400): CalendarEntry[] {
  const result: CalendarEntry[] = [];
  for (const event of events) {
    if (event.start_local.slice(0, 10) > endDay) continue;
    if (event.rrule) {
      try {
        const hits = occurrences(
          { dtstart_local: event.start_local, tzid: event.timezone, rrule: event.rrule },
          { start: `${startDay}T00:00:00Z`, end: `${endDay}T23:59:59Z`, limit },
        );
        for (const hit of hits) {
          const day = hit.scheduled_local_at.slice(0, 10);
          const durationMs = event.end_local
            ? Date.parse(`${event.end_local}Z`) - Date.parse(`${event.start_local}Z`)
            : 0;
          result.push({
            key: `${event.id}:${hit.occurrence_key}`, event,
            start_local: hit.scheduled_local_at,
            end_local: durationMs > 0 ? addMinutes(hit.scheduled_local_at, Math.round(durationMs / 60_000)) : null,
            all_day: event.all_day,
          });
          void day;
        }
      } catch { /* malformed rule: single occurrence still shown below */ }
    } else {
      const day = event.start_local.slice(0, 10);
      const lastDay = event.end_local ? event.end_local.slice(0, 10) : day;
      if (lastDay >= startDay && day <= endDay) {
        result.push({ key: `${event.id}:single`, event, start_local: event.start_local, end_local: event.end_local, all_day: event.all_day });
      }
    }
  }
  return result.sort((a, b) => a.start_local.localeCompare(b.start_local) || a.event.title.localeCompare(b.event.title));
}

export function entriesForDay(events: CalendarEvent[], day: string): CalendarEntry[] {
  return entriesInWindow(events, day, day).filter((entry) => {
    const endDay = entry.end_local ? entry.end_local.slice(0, 10) : entry.start_local.slice(0, 10);
    return entry.start_local.slice(0, 10) <= day && endDay >= day;
  });
}

/** Day plan merges tasks scheduled for today / overdue with calendar events.
 *  Events stay read-only: no automatic task creation or mutation. */
export function dayPlan(tasks: Task[], events: CalendarEvent[], now: number): DayPlanItem[] {
  const day = localDay(now, "UTC");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const taskItems: DayPlanItem[] = tasks
    .filter((task) => !task.deleted_at && task.status === "open" && !task.recurrence
      && (task.scheduled_date === day || (task.due_date && task.due_date < day)))
    .map((task) => ({
      key: `task:${task.id}`, kind: "task", title: task.title,
      time: task.scheduled_date ?? task.due_date ?? "Без даты",
      meta: task.due_date && task.due_date < day ? "Просрочена" : "Запланирована",
      taskId: task.id,
    }));
  void byId;
  const eventItems: DayPlanItem[] = entriesForDay(events, day).map((entry) => ({
    key: `event:${entry.key}`, kind: "event", title: entry.event.title,
    time: entry.all_day ? "Весь день" : entry.start_local.slice(11, 16),
    meta: entry.event.location || "Событие календаря",
    eventId: entry.event.id,
  }));
  const all = [...eventItems, ...taskItems].sort((a, b) => a.time.localeCompare(b.time));
  const occupied = new Set(eventItems.map((item) => item.time));
  return all.map((item) => (item.kind === "task" && occupied.has(item.time) ? { ...item, conflict: true } : item));
}
