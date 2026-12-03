import type { WorkspaceDatabase } from "../db/database";
import { entitySchemas, type EntityMap, type EntityType, type Task } from "./contracts";
import { DomainError } from "./errors";

export async function requireEntity<K extends EntityType>(db: WorkspaceDatabase, kind: K, id: string, allowDeleted = false): Promise<EntityMap[K]> {
  const entity = await db.entities(kind).get(id);
  if (!entity) throw new DomainError("NOT_FOUND");
  if (entity.workspace_id !== db.workspaceId) throw new DomainError("WORKSPACE_MISMATCH");
  if (!allowDeleted && entity.deleted_at !== null) throw new DomainError("DELETED");
  return entitySchemas[kind].parse(entity) as EntityMap[K];
}

export async function validateReferences(db: WorkspaceDatabase, kind: EntityType, entity: EntityMap[EntityType]): Promise<void> {
  if (entity.workspace_id !== db.workspaceId) throw new DomainError("WORKSPACE_MISMATCH");
  if (kind === "character_stat" && (await db.character_stats.where("key").equals((entity as EntityMap["character_stat"]).key).toArray()).some((stat) => stat.id !== entity.id)) throw new DomainError("STAT_KEY_CONFLICT");
  const statId = kind === "task" ? (entity as Task).stat_id : kind === "project" || kind === "tag" ? (entity as EntityMap["project"] | EntityMap["tag"]).default_stat_id : null;
  if (statId) await requireEntity(db, "character_stat", statId);
  if (kind === "task" || kind === "section") {
    const item = entity as EntityMap["task"] | EntityMap["section"];
    if (item.project_id !== null) {
      const project = await requireEntity(db, "project", item.project_id);
      if (project.archived_at !== null) throw new DomainError("INVALID_REFERENCE");
    }
  }
  if (kind !== "task") return;
  const task = entity as Task;
  if (task.section_id !== null) {
    const section = await requireEntity(db, "section", task.section_id);
    if (section.project_id !== task.project_id) throw new DomainError("INVALID_REFERENCE");
  }
  if (task.parent_task_id !== null) {
    const parent = await requireEntity(db, "task", task.parent_task_id);
    if (parent.project_id !== task.project_id) throw new DomainError("INVALID_REFERENCE");
  }
  await Promise.all(task.tag_ids.map((id) => requireEntity(db, "tag", id)));
}

// Includes tombstones: restoring a child must not reveal an invalid hidden tree.
export function validateTaskTree(tasks: Task[]): void {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    let current: Task | undefined = task;
    const visited = new Set<string>();
    let depth = 0;
    while (current) {
      if (visited.has(current.id)) throw new DomainError("CYCLE");
      visited.add(current.id);
      if (++depth > 3) throw new DomainError("MAX_DEPTH");
      if (current.parent_task_id === null) break;
      const parent: Task | undefined = byId.get(current.parent_task_id);
      if (!parent || parent.project_id !== current.project_id || parent.workspace_id !== current.workspace_id) throw new DomainError("INVALID_REFERENCE");
      if (parent.reward_mode !== "none") throw new DomainError("INVALID_REFERENCE");
      current = parent;
    }
  }
}

export async function assertUnreferenced(db: WorkspaceDatabase, kind: EntityType, id: string): Promise<void> {
  const tasks = await db.tasks.toArray();
  let referenced = false;
  if (kind === "task") referenced = tasks.some((task) => task.parent_task_id === id);
  if (kind === "tag") referenced = tasks.some((task) => task.tag_ids.includes(id));
  if (kind === "section") referenced = tasks.some((task) => task.section_id === id);
  if (kind === "project") referenced = tasks.some((task) => task.project_id === id) || await db.sections.where("project_id").equals(id).count() > 0;
  if (kind === "character_stat") {
    const [projects, tags, history, authoritative, ledgers, estimates] = await Promise.all([db.projects.toArray(), db.tags.toArray(), db.activity_completions.toArray(), db.authoritative_completions.toArray(), db.economy_ledger.toArray(), db.completion_estimates.toArray()]);
    referenced = tasks.some((task) => task.stat_id === id) || [...projects, ...tags].some((item) => item.default_stat_id === id) || [...history, ...authoritative].some((item) => item.stat_id_snapshot === id) || [...ledgers, ...estimates].some((item) => item.stat_id === id);
  }
  if (kind === "reward") {
    // Purchase history is permanent, so a reward with any purchase (including a
    // tombstoned or still-pending one) is disabled instead of deleted.
    const [local, authoritative] = await Promise.all([db.inventory_purchases.toArray(), db.authoritative_purchases.toArray()]);
    referenced = [...local, ...authoritative].some((purchase) => purchase.reward_id === id);
  }
  if (referenced) throw new DomainError("HAS_REFERENCES");
}
