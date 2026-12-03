import type { ActivityCompletion, EntityMap, Task } from "./contracts";
import type { CompletionEstimate, Ledger, OccurrenceEstimate } from "./economy";
import { addAwardTotal } from "./task-award";

export const recommendedStats = [
  { key: "int", title: "Интеллект", icon: "brain" },
  { key: "str", title: "Здоровье", icon: "activity" },
  { key: "wrk", title: "Ремесло/Карьера", icon: "wrench" },
  { key: "home", title: "Быт", icon: "house" },
  { key: "social", title: "Социальное", icon: "users" },
] as const;

// Select one stat; null means automatic assignment, not an inheritance opt-out.
export function assignedStat(task: Task, projects: ReadonlyMap<string, EntityMap["project"]>, tags: ReadonlyMap<string, EntityMap["tag"]>): string | null {
  if (task.stat_id) return task.stat_id;
  const projectStat = task.project_id ? projects.get(task.project_id)?.default_stat_id : null;
  if (projectStat) return projectStat;
  let first: string | null = null, stat: string | null = null;
  for (const id of task.tag_ids) {
    const value = tags.get(id)?.default_stat_id;
    if (value && (first === null || id < first)) { first = id; stat = value; }
  }
  return stat;
}

export function validateStats(stats: EntityMap["character_stat"][], ledgers: Ledger[], refs: {
  tasks: Task[]; projects: EntityMap["project"][]; tags: EntityMap["tag"][]; habits?: EntityMap["habit"][];
  history: ActivityCompletion[]; estimates: CompletionEstimate[]; occurrenceEstimates?: OccurrenceEstimate[];
}) {
  const byId = new Map(stats.map((stat) => [stat.id, stat])), totals = new Map<string, number>();
  if (byId.size !== stats.length || new Set(stats.map((stat) => stat.key)).size !== stats.length) throw new Error("STAT_KEY_CONFLICT");
  function check(id: string | null | undefined, workspace: string) {
    if (id && (!byId.has(id) || byId.get(id)!.deleted_at !== null || byId.get(id)!.workspace_id !== workspace)) throw new Error("INVALID_REFERENCE");
  }
  for (const ledger of ledgers) {
    check(ledger.stat_id, ledger.workspace_id);
    if (ledger.stat_id) totals.set(ledger.stat_id, addAwardTotal(totals.get(ledger.stat_id) ?? 0, ledger.stat_xp_delta));
  }
  for (const stat of stats) if (stat.xp_total !== (totals.get(stat.id) ?? 0)) throw new Error("SYNC_CONFLICT");
  for (const task of refs.tasks) check(task.stat_id, task.workspace_id);
  for (const item of [...refs.projects, ...refs.tags]) check(item.default_stat_id, item.workspace_id);
  for (const habit of refs.habits ?? []) check(habit.stat_id, habit.workspace_id);
  for (const item of refs.history) check(item.stat_id_snapshot, item.workspace_id);
  for (const item of refs.estimates) check(item.stat_id, item.workspace_id);
  for (const item of refs.occurrenceEstimates ?? []) check(item.stat_id, item.workspace_id);
}
