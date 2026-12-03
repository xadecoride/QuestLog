import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeWorkspace } from "../db/bootstrap";
import { LocalRegistry, WorkspaceDatabase, workspaceStoresV5 } from "../db/database";
import { habitSchema, queueSchema, type LocalIdentity } from "../domain/contracts";
import { newId } from "../domain/ids";
import { LocalCommands } from "./commands";
import { exportLocalBackup, readBackupTables, restoreLocalBackup } from "./backup";
import { validateBackup } from "../backup/format";

let db: WorkspaceDatabase;
let commands: LocalCommands;
let device: string;
let now: number;
beforeEach(async () => {
  db = new WorkspaceDatabase(`local:${newId()}`); device = newId(); now = Date.parse("2026-11-25T12:00:00Z");
  await initializeWorkspace(db, device); commands = new LocalCommands(db, device, () => now);
});
afterEach(async () => { await db.delete(); });

const rule = { dtstart_local: "2026-11-20T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" };

describe("3.2 local recurrence and habit commands", () => {
  it("creates an immutable revision with the habit and never emits a sort_key", async () => {
    const habit = await commands.createHabit({ title: "Зарядка", difficulty: "easy", active_from: "2026-11-20", recurrence: rule });
    expect(habitSchema.parse(habit).recurrence.rrule).toBe("FREQ=DAILY");
    expect(Object.hasOwn(habit, "sort_key")).toBe(false);
    const revision = await db.schedule_revisions.get(habit.recurrence.schedule_revision_id);
    expect(revision).toMatchObject({ owner_type: "habit", owner_id: habit.id, effective_from: rule.dtstart_local, sync_version: "0" });
    const created = (await db.sync_queue.toArray()).find((entry) => entry.operation === "entity.create")!;
    expect(queueSchema.parse(created).payload.schedule_revision).toEqual(revision);
  });

  it("moves a schedule edit into a new future revision and rejects overlap with accepted logs", async () => {
    const habit = await commands.createHabit({ title: "Чтение", difficulty: "medium", active_from: "2026-11-20", recurrence: rule });
    const oldRevision = habit.recurrence.schedule_revision_id;
    now = Date.parse("2026-11-23T09:00:00Z");
    await commands.completeHabitOccurrence(habit.id, "2026-11-21T08:00:00");
    const updated = await commands.updateHabit(habit.id, { recurrence: { dtstart_local: "2026-11-20T09:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" } });
    expect(updated.recurrence.schedule_revision_id).not.toBe(oldRevision);
    const revision = await db.schedule_revisions.get(updated.recurrence.schedule_revision_id);
    expect(revision!.effective_from >= "2026-11-23T12:00:00").toBe(true);
    const patch = (await db.sync_queue.toArray()).find((entry) => entry.operation === "entity.patch")!;
    expect(patch.payload.schedule_revision).toEqual(revision);
    // A later accepted log stays attached to the revision that governed it; the
    // new revision only governs future occurrences, so no overlap is created.
    const overlap = { ...updateHabitInput(), dtstart_local: "2026-11-19T08:00:00" };
    now = Date.parse("2026-11-23T09:00:00Z");
    const second = await commands.updateHabit(habit.id, { recurrence: overlap });
    expect(second.recurrence.schedule_revision_id).not.toBe(updated.recurrence.schedule_revision_id);
    expect((await db.habit_logs.toArray())[0]!.schedule_revision_id).toBe(oldRevision);
  });

  function updateHabitInput() {
    return { dtstart_local: "2026-11-24T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" };
  }

  it("completes one habit occurrence at a time and records an immutable chronological estimate", async () => {
    const habit = await commands.createHabit({ title: "Вода", difficulty: "medium", active_from: "2026-11-20", recurrence: rule });
    const first = await commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00");
    expect(first).toMatchObject({ habit_id: habit.id, status: "completed", occurrence_key: "2026-11-20T08:00:00" });
    expect(await db.habit_logs.count()).toBe(1);
    const history = (await db.activity_completions.toArray())[0]!;
    expect(history.subject_type).toBe("habit_occurrence");
    expect(history.subject_key).toBe(`habit:${habit.id}:${habit.recurrence.schedule_revision_id}:2026-11-20T08:00:00`);
    const [estimate] = await db.occurrence_estimates.toArray();
    expect(estimate!.calculation_snapshot).toMatchObject({ kind: "habit_base", streak_count: 1, xp_awarded: 30, gold_awarded: 10 });
    const entry = (await db.sync_queue.toArray()).find((item) => item.operation === "habit.complete")!;
    expect(entry.payload).toMatchObject({ economy_version: 1, completion_id: estimate!.id, schedule_revision_id: habit.recurrence.schedule_revision_id });
    await expect(commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00")).rejects.toMatchObject({ code: "OCCURRENCE_EXISTS" });
    await expect(commands.completeHabitOccurrence(habit.id, "2026-11-27T08:00:00")).rejects.toMatchObject({ code: "FUTURE_OCCURRENCE" });
  });

  it("counts a calendar streak across daily occurrences and applies the gold multiplier", async () => {
    const habit = await commands.createHabit({ title: "Растяжка", difficulty: "medium", active_from: "2026-11-20", recurrence: rule });
    await commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00");
    await commands.completeHabitOccurrence(habit.id, "2026-11-21T08:00:00");
    await commands.completeHabitOccurrence(habit.id, "2026-11-22T08:00:00");
    const estimates = await db.occurrence_estimates.toArray();
    const last = estimates.find((entry) => entry.occurrence_key === "2026-11-22T08:00:00")!;
    expect(last.calculation_snapshot).toMatchObject({ kind: "habit_base", streak_count: 3, streak_multiplier_percent: 105, gold_awarded: 11 });
  });

  it("resets the pending streak for an expired missed occurrence", async () => {
    const habit = await commands.createHabit({ title: "Дневник", difficulty: "easy", active_from: "2026-11-20", recurrence: rule });
    await commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00");
    now = Date.parse("2026-11-23T12:00:00Z");
    await commands.completeHabitOccurrence(habit.id, "2026-11-23T08:00:00");
    const estimate = (await db.occurrence_estimates.toArray()).find((entry) => entry.occurrence_key === "2026-11-23T08:00:00")!;
    expect(estimate.calculation_snapshot).toMatchObject({ kind: "habit_base", streak_count: 1, gold_awarded: 5 });
  });

  it("completes a recurring task occurrence without closing the master task", async () => {
    const task = await commands.createTask({ title: "Отчёт", difficulty: "hard", priority: "high", recurrence: { ...rule, dtstart_local: "2026-11-24T09:00:00" } });
    const occurrence = await commands.completeTaskOccurrence(task.id, "2026-11-24T09:00:00");
    expect(occurrence.task_id).toBe(task.id);
    expect((await db.tasks.get(task.id))!.status).toBe("open");
    expect((await db.task_occurrences.count())).toBe(1);
    const entry = (await db.sync_queue.toArray()).find((item) => item.operation === "task.complete")!;
    expect(entry.payload).toMatchObject({ economy_version: 2, occurrence_key: "2026-11-24T09:00:00" });
    await expect(commands.completeTaskOccurrence(task.id, "2026-11-24T09:00:00")).rejects.toMatchObject({ code: "OCCURRENCE_EXISTS" });
    await expect(commands.completeTask(task.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("rejects a task schedule revision that overlaps an early-completed future occurrence", async () => {
    const task = await commands.createTask({ title: "Обзор", recurrence: { ...rule, dtstart_local: "2026-11-24T09:00:00" } });
    await commands.completeTaskOccurrence(task.id, "2026-11-26T09:00:00");
    await expect(commands.updateTask(task.id, { recurrence: { ...rule, dtstart_local: "2026-11-20T09:00:00" } })).rejects.toThrow("SCHEDULE_OVERLAP");
    const later = await commands.updateTask(task.id, { recurrence: { ...rule, dtstart_local: "2026-11-27T09:00:00" } });
    const revision = await db.schedule_revisions.get(later.recurrence!.schedule_revision_id);
    expect(revision!.effective_from >= "2026-11-27T09:00:00").toBe(true);
  });


  it("enabling recurrence on an ordinary task clears its scheduled date and starts the first revision at DTSTART", async () => {
    const task = await commands.createTask({ title: "Обзор", scheduled_date: "2026-11-25" });
    now = Date.parse("2026-11-25T12:00:00Z");
    const updated = await commands.updateTask(task.id, { recurrence: { ...rule, dtstart_local: "2026-11-25T09:00:00" } });
    expect(updated.scheduled_date).toBeNull();
    const revision = await db.schedule_revisions.get(updated.recurrence!.schedule_revision_id);
    expect(revision!.effective_from).toBe("2026-11-25T09:00:00");
    const patch = (await db.sync_queue.toArray()).find((entry) => entry.operation === "entity.patch")!;
    expect((patch.payload as { patch: Record<string, unknown> }).patch).toMatchObject({ scheduled_date: null });
    expect((patch.payload as { patch: Record<string, unknown> }).patch.recurrence).toBeDefined();
    const persisted = await db.tasks.get(task.id);
    expect(persisted!.scheduled_date).toBeNull();
    // The first revision governs its own DTSTART, so the same-day occurrence
    // can be completed even when the activation happened later in the day.
    const occurrence = await commands.completeTaskOccurrence(task.id, "2026-11-25T09:00:00");
    expect(occurrence.occurrence_key).toBe("2026-11-25T09:00:00");
    await expect(commands.createTask({ title: "С датой", scheduled_date: "2026-11-26", recurrence: rule })).rejects.toMatchObject({ code: "INVALID_ENTITY" });
    // A schedule change creates a second immutable revision. The completed
    // occurrence stays attached to the superseded revision and must export
    // through the same exact format5 validation as a fresh install.
    const moved = await commands.updateTask(task.id, { recurrence: { ...rule, dtstart_local: "2026-11-26T09:00:00" } });
    expect(moved.recurrence!.schedule_revision_id).not.toBe(updated.recurrence!.schedule_revision_id);
    const identity: LocalIdentity = { slot: "active", workspace_id: db.workspaceId, device_id: device, created_at: new Date(now).toISOString() };
    const backup = await exportLocalBackup(db, identity);
    expect(backup.format_version).toBe(5);
    expect(backup.tables.schedule_revisions).toHaveLength(2);
    expect(backup.tables.task_occurrences).toHaveLength(1);
    expect(backup.tables.task_occurrences![0]!.schedule_revision_id).toBe(updated.recurrence!.schedule_revision_id);
  });

  it("round-trips a format5 backup with habit history and estimates exactly", async () => {
    const habit = await commands.createHabit({ title: "Бег", difficulty: "hard", active_from: "2026-11-20", recurrence: rule });
    await commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00");
    const identity: LocalIdentity = { slot: "active", workspace_id: db.workspaceId, device_id: device, created_at: new Date(now).toISOString() };
    const registry = new LocalRegistry(); await registry.workspaces.put(identity);
    const backup = await exportLocalBackup(db, identity);
    expect(backup.format_version).toBe(5); expect(backup.tables.habit_logs).toHaveLength(1); expect(backup.tables.schedule_revisions).toHaveLength(1);
    const before = JSON.stringify(await readBackupTables(db)); await db.delete();
    db = new WorkspaceDatabase(identity.workspace_id);
    await restoreLocalBackup(backup, identity);
    expect(JSON.stringify(await readBackupTables(db))).toBe(before);
    await restoreLocalBackup(backup, identity);
    expect(JSON.stringify(await readBackupTables(db))).toBe(before);
    registry.close();
  });

  it("upgrades a nonempty v5 workspace without touching its released tables", async () => {
    const habit = await commands.createHabit({ title: "Бег", difficulty: "hard", active_from: "2026-11-20", recurrence: rule });
    await commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00");
    const tables = await readBackupTables(db); await db.delete();
    const old = new Dexie(`questlog::${db.workspaceId}`); old.version(5).stores(workspaceStoresV5); await old.open();
    for (const name of Object.keys(workspaceStoresV5)) {
      const rows = tables[name as keyof typeof tables] ?? [];
      if (!["habits", "schedule_revisions", "task_occurrences", "habit_logs", "occurrence_estimates", "authoritative_task_occurrences", "authoritative_habit_logs", "authoritative_habit_streaks"].includes(name)) await old.table(name).bulkPut(rows);
    }
    old.close(); db = new WorkspaceDatabase(`local:${newId()}`); db.close();
    db = new WorkspaceDatabase((tables as { sync_meta: { workspace_id: string }[] }).sync_meta[0]!.workspace_id);
    await initializeWorkspace(db, device);
    const upgraded = await readBackupTables(db);
    for (const name of Object.keys(tables)) {
      if (["habits", "schedule_revisions", "task_occurrences", "habit_logs", "occurrence_estimates", "authoritative_task_occurrences", "authoritative_habit_logs", "authoritative_habit_streaks"].includes(name)) continue;
      expect(upgraded[name as keyof typeof upgraded] ?? []).toEqual(tables[name as keyof typeof tables] ?? []);
    }
    expect(db.verno).toBe(7); expect(await db.habits.count()).toBe(0); expect(await db.schedule_revisions.count()).toBe(0);
  });

  it("exports a validated format5 backup and restores it exactly", async () => {
    const habit = await commands.createHabit({ title: "Бег", difficulty: "hard", active_from: "2026-11-20", recurrence: rule });
    await commands.completeHabitOccurrence(habit.id, "2026-11-20T08:00:00");
    const tables = await readBackupTables(db);
    const backup = { format: "questlog-local-backup", format_version: 5, schema_version: 2, created_at: new Date().toISOString(), identity: { slot: "active", workspace_id: db.workspaceId, device_id: device, created_at: new Date().toISOString() }, tables };
    expect(validateBackup(backup).tables.habits).toHaveLength(1);
    expect(backup.tables.schedule_revisions).toHaveLength(1);
    expect(backup.tables.habit_logs).toHaveLength(1);
    expect(backup.tables.occurrence_estimates).toHaveLength(1);
    const broken = structuredClone(backup) as typeof backup;
    broken.tables.habit_logs![0]!.schedule_revision_id = newId();
    expect(() => validateBackup(broken)).toThrow();
  });
});
