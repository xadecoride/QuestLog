import type { ActivityCompletion, EntityMap, Task } from "./domain/contracts";
import { isOverdue, localDay } from "./domain/task-dates";

export type WorkspaceView = "today" | "inbox" | "log" | "project" | "plans" | "trash" | "habits" | "calendar" | "analytics" | "review" | "focus";
export type ComposerMode = "task" | "ai";
export const priorityLabels = { low: "Низкий", medium: "Обычный", high: "Высокий", critical: "Boss / Critical" };
export const difficultyLabels = { trivial: "Простейшая", easy: "Легкая", medium: "Средняя", hard: "Сложная", epic: "Эпическая" };
export const statusLabels = { open: "Открыта", completed: "Выполнена", cancelled: "Отменена" };
export { comparePosition } from "./domain/position";
import { comparePosition } from "./domain/position";

export function visibleTasks(tasks: Task[], projects: EntityMap["project"][], view: WorkspaceView, projectId: string | null, openOnly: boolean, now: number): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const activeProjects = new Set(projects.filter((project) => !project.deleted_at && !project.archived_at).map((project) => project.id));
  return tasks.filter((task) => {
    if (view === "trash") return task.deleted_at !== null;
    if (task.deleted_at || view === "log") return false;
    if (view === "project") return task.project_id === projectId && (!openOnly || task.status === "open");
    if (view === "habits" || view === "calendar" || view === "analytics" || view === "review" || view === "focus") return false;
    if (task.status !== "open" || (task.project_id && !activeProjects.has(task.project_id))) return false;
    if (view === "inbox") return task.project_id === null;
    if (view === "plans") return !task.recurrence;
    // Recurring tasks are schedule masters; their day rows are rendered from
    // bounded occurrences, so the master must not appear twice in Today.
    if (task.recurrence) return false;
    return task.scheduled_date === localDay(now, task.timezone) || isOverdue(task, byId, now);
  }).sort(comparePosition);
}

// Missing/filtered parents promote children to visible roots; never hide the child.
export function flattenTree(tasks: Task[]): Array<{ task: Task; depth: number }> {
  const ids = new Set(tasks.map((task) => task.id));
  const children = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const parent = task.parent_task_id && ids.has(task.parent_task_id) ? task.parent_task_id : null;
    const bucket = children.get(parent); if (bucket) bucket.push(task); else children.set(parent, [task]);
  }
  const rows: Array<{ task: Task; depth: number }> = [], visited = new Set<string>();
  function walk(parent: string | null, depth: number) {
    for (const task of (children.get(parent) ?? []).sort(comparePosition)) {
      if (visited.has(task.id)) continue;
      visited.add(task.id); rows.push({ task, depth }); walk(task.id, depth + 1);
    }
  }
  walk(null, 0);
  for (const task of tasks) if (!visited.has(task.id)) rows.push({ task, depth: 0 });
  return rows;
}

export function sortedHistory(entries: ActivityCompletion[]) {
  return [...entries].sort((a, b) => b.completed_at.localeCompare(a.completed_at) || b.id.localeCompare(a.id));
}

export function isEditingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"], [role="tablist"], [role="dialog"], [role="checkbox"], [data-keyboard-scope="native"]');
}
