import type { WorkspaceDatabase } from "../db/database";
import { completionSchema, habitLogSchema, habitStreakSchema, scheduleRevisionSchema, taskOccurrenceSchema } from "./contracts";
import { DomainError } from "./errors";

type Mode = "sync" | "read";

function fail(mode: Mode): never {
  // Pull corruption rolls the whole transaction back as SYNC_CONFLICT, while a
  // reactive read reports a broken reference without attempting a repair.
  if (mode === "read") throw new DomainError("INVALID_REFERENCE");
  throw new Error("SYNC_CONFLICT");
}

// Immutable revisions, owners, occurrences/logs and confirmed history must
// form one consistent graph before a pull or a read exposes it to the UI.
export async function validateRecurrenceGraph(db: WorkspaceDatabase, mode: Mode = "sync") {
  const revisions = new Map((await db.schedule_revisions.toArray()).map((row) => [row.id, scheduleRevisionSchema.parse(row)]));
  const localHistory = new Map((await db.activity_completions.toArray()).map((row) => [completionSchema.parse(row).subject_key, row]));
  const remoteHistory = new Map((await db.authoritative_completions.toArray()).map((row) => [completionSchema.parse(row).subject_key, row]));
  const tasks = new Map((await db.tasks.toArray()).map((row) => [row.id, row]));
  const habits = new Map((await db.habits.toArray()).map((row) => [row.id, row]));

  for (const revision of revisions.values()) {
    if (revision.workspace_id !== db.workspaceId) fail(mode);
    const owner = revision.owner_type === "task" ? tasks.get(revision.owner_id) : habits.get(revision.owner_id);
    if (!owner) fail(mode);
    if (revision.sync_version === "0") continue;
    const rule = owner.recurrence;
    if (!rule || rule.schedule_revision_id !== revision.id || rule.dtstart_local !== revision.dtstart_local || rule.tzid !== revision.tzid || rule.rrule !== revision.rrule) {
      // Only the owner's current revision must equal its rule; superseded
      // immutable revisions stay readable.
      const later = [...revisions.values()].some((candidate) => candidate.owner_type === revision.owner_type && candidate.owner_id === revision.owner_id
        && candidate.effective_from > revision.effective_from);
      if (!later) fail(mode);
    }
  }
  for (const owner of [...tasks.values(), ...habits.values()]) {
    if (owner.recurrence && !revisions.has(owner.recurrence.schedule_revision_id)) fail(mode);
  }

  function check(ownerType: "task" | "habit", ownerID: string, revisionID: string, subject: string, history: Map<string, unknown>, requiresHistory = true) {
    const revision = revisions.get(revisionID), owner = ownerType === "task" ? tasks.get(ownerID) : habits.get(ownerID);
    if (!revision || !owner || revision.owner_type !== ownerType || revision.owner_id !== ownerID) fail(mode);
    if (requiresHistory && !history.has(subject)) fail(mode);
  }

  for (const raw of await db.task_occurrences.toArray()) {
    const occurrence = taskOccurrenceSchema.parse(raw);
    if (occurrence.scheduled_local_at !== occurrence.occurrence_key && mode === "read") fail(mode);
    check("task", occurrence.task_id, occurrence.schedule_revision_id, `task-occurrence:${occurrence.task_id}:${occurrence.schedule_revision_id}:${occurrence.occurrence_key}`, localHistory);
  }
  for (const raw of await db.authoritative_task_occurrences.toArray()) {
    const occurrence = taskOccurrenceSchema.parse(raw);
    if (occurrence.scheduled_local_at !== occurrence.occurrence_key) fail(mode);
    check("task", occurrence.task_id, occurrence.schedule_revision_id, `task-occurrence:${occurrence.task_id}:${occurrence.schedule_revision_id}:${occurrence.occurrence_key}`, remoteHistory);
  }

  function logSubjects(rows: unknown[], history: Map<string, unknown>) {
    const subjects = new Map<string, string>();
    for (const raw of rows) {
      const log = habitLogSchema.parse(raw);
      if (log.scheduled_local_at !== log.occurrence_key) fail(mode);
      const subject = `habit:${log.habit_id}:${log.schedule_revision_id}:${log.occurrence_key}`;
      // A frozen occurrence intentionally has no completion/award; it still must
      // belong to a real owner and immutable revision. Completed logs keep the
      // stricter history requirement.
      const requiresHistory = log.status === "completed";
      if (!requiresHistory && (log.status !== "frozen" || !log.shield_purchase_id)) fail(mode);
      check("habit", log.habit_id, log.schedule_revision_id, subject, history, requiresHistory);
      subjects.set(subject, log.id);
    }
    return subjects;
  }
  logSubjects(await db.habit_logs.toArray(), localHistory);
  const remoteLogs = logSubjects(await db.authoritative_habit_logs.toArray(), remoteHistory);
  for (const raw of await db.authoritative_habit_streaks.toArray()) {
    const streak = habitStreakSchema.parse(raw);
    if (!remoteLogs.has(streak.subject_key) || streak.subject_key !== `habit:${streak.habit_id}:${streak.schedule_revision_id}:${streak.occurrence_key}`) fail(mode);
  }
}
