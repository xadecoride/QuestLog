import type { Task } from "./contracts";

export function localDay(now: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const value = (key: string) => parts.find((part) => part.type === key)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export function effectiveDeadline(task: Task, byId: Map<string, Task>) {
  let current: Task | undefined = task;
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (current.due_date || current.due_at) return { due_date: current.due_date, due_at: current.due_at, timezone: current.timezone };
    current = current.parent_task_id ? byId.get(current.parent_task_id) : undefined;
  }
  return null;
}

export function isOverdue(task: Task, byId: Map<string, Task>, now: number): boolean {
  const deadline = effectiveDeadline(task, byId);
  return !!deadline && (deadline.due_at !== null ? Date.parse(deadline.due_at) < now : deadline.due_date! < localDay(now, deadline.timezone));
}
