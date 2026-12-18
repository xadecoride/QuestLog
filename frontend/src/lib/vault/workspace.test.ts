import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../domain/ids";
import { bootstrapLocalWorkspace } from "../db/bootstrap";
import type { WorkspaceDatabase } from "../db/database";
import { MemoryVaultFs } from "./fs";
import { openVaultSession, setActiveVaultSession, type VaultWorkspaceSession } from "./workspace";
import { VAULT_ESTIMATES_PATH, VAULT_LEDGER_PATH, VAULT_PENDING_COMMANDS_PATH } from "./economy-store";

const opened: WorkspaceDatabase[] = [];
const sessions: VaultWorkspaceSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    setActiveVaultSession(null);
    session.dispose();
  }
  for (const db of opened.splice(0)) {
    db.close();
    await db.delete();
  }
});

async function setup() {
  const { db, identity } = await bootstrapLocalWorkspace();
  opened.push(db);
  const fs = new MemoryVaultFs();
  let tick = 0;
  const session = await openVaultSession({ fs, name: "TestVault" }, db, identity.device_id, {
    now: () => new Date(Date.UTC(2026, 11, 18, 12, 0, tick++)).toISOString(),
  });
  sessions.push(session);
  return { db, identity, fs, session, commands: session.commands };
}

describe("Vault Mode UI session", () => {
  it("creates entities as Markdown files and exposes them in the read model", async () => {
    const { fs, session, commands } = await setup();
    const project = await commands.create("project", { title: "Работа" });
    const task = await commands.quickAdd({ task: { title: "Сделать смету", project_id: project.id, timezone: "Europe/Moscow" }, tag_titles: ["Клиент"] });
    expect(session.getState().error).toBeNull();
    const data = session.getState().data!;
    expect(data.tasks.map((item) => item.title)).toContain("Сделать смету");
    expect(data.projects.map((item) => item.title)).toContain("Работа");
    expect(data.tags.map((item) => item.title)).toContain("Клиент");
    expect(task.id).toMatch(/^[0-9a-f-]{36}$/);
    const files = await fs.listFiles("tasks");
    expect(files).toHaveLength(1);
    expect(await fs.readText(files[0]!.path)).toContain("Сделать смету");
    expect(await dbCount(session)).toBe("0");
  });

  it("completes a task with an optimistic estimate that becomes confirmed after the Git batch", async () => {
    const { fs, session, commands } = await setup();
    const task = await commands.createTask({ title: "Обычная", difficulty: "medium", priority: "medium", timezone: "Europe/Moscow" });
    await commands.completeTask(task.id);
    let data = session.getState().data!;
    expect(data.tasks.find((item) => item.id === task.id)?.status).toBe("completed");
    expect(data.economy.confirmedXp).toBe(0);
    expect(data.economy.pendingXp).toBeGreaterThan(0);
    expect(data.history.some((entry) => entry.subject_key === task.id && entry.sync_version === "0")).toBe(true);
    expect(await fs.exists(VAULT_ESTIMATES_PATH)).toBe(true);
    expect(await fs.exists(VAULT_PENDING_COMMANDS_PATH)).toBe(true);
    expect(await fs.exists(VAULT_LEDGER_PATH)).toBe(false);

    await session.prepareGitCommit();
    data = session.getState().data!;
    expect(data.economy.pendingXp).toBe(0);
    expect(data.economy.confirmedXp).toBeGreaterThan(0);
    expect(data.economy.confirmedGold).toBeGreaterThan(0);
    expect(data.history.find((entry) => entry.subject_key === task.id)?.sync_version).not.toBe("0");
    expect(await fs.exists(VAULT_LEDGER_PATH)).toBe(true);
    expect((await fs.readText(VAULT_PENDING_COMMANDS_PATH)).trim()).toBe("");

    // Reopen before any new reward: the confirmed subject is never paid twice.
    await commands.reopenTask(task.id);
    await commands.completeTask(task.id);
    const second = session.getState().data!;
    expect(second.economy.pendingXp).toBe(0);
    expect(second.economy.confirmedXp).toBe(data.economy.confirmedXp);
  });

  it("stages shop purchases only after confirmed gold, then confirms the ledger", async () => {
    const { session, commands } = await setup();
    const task = await commands.createTask({ title: "Эпик", difficulty: "epic", priority: "critical", timezone: "Europe/Moscow" });
    const reward = await commands.createReward({ title: "Награда", price_gold: 10, kind: "real_world" });
    await commands.completeTask(task.id);
    await session.prepareGitCommit();
    const before = session.getState().data!;
    const purchase = await commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 1 });
    expect(purchase.status).toBe("pending");
    const pending = session.getState().data!;
    expect(pending.localPurchases).toHaveLength(1);
    expect(pending.economy.confirmedGold).toBe(before.economy.confirmedGold);
    await session.prepareGitCommit();
    const after = session.getState().data!;
    expect(after.authoritativePurchases).toHaveLength(1);
    expect(after.economy.confirmedGold).toBe(before.economy.confirmedGold - 10);
  });

  it("creates a habit and records a completed occurrence in the economy ledger", async () => {
    const { session, commands } = await setup();
    const habit = await commands.createHabit({
      title: "Зарядка", difficulty: "easy",
      recurrence: { dtstart_local: "2026-12-10T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" },
      active_from: "2026-12-10",
    });
    await commands.completeHabitOccurrence(habit.id, "2026-12-10T08:00:00");
    let data = session.getState().data!;
    expect(data.habitLogs.some((log) => log.habit_id === habit.id && log.status === "completed")).toBe(true);
    expect(data.economy.pendingXp).toBeGreaterThan(0);
    await session.prepareGitCommit();
    data = session.getState().data!;
    expect(data.economy.confirmedXp).toBeGreaterThan(0);
    expect(data.authoritativeHabitLogs.some((log) => log.habit_id === habit.id)).toBe(true);
  });

  it("persists device-local UI preferences through the existing Dexie table", async () => {
    const { session, commands } = await setup();
    expect(session.getState().data!.preferences.show_rpg).toBe(true);
    await commands.setUiPreferences({ show_rpg: false });
    expect(session.getState().data!.preferences.show_rpg).toBe(false);
  });

  it("reopens the same vault from disk with tasks, history and confirmed economy intact", async () => {
    const { db, identity, fs, session, commands } = await setup();
    const task = await commands.createTask({ title: "Переживает перезапуск", difficulty: "medium", priority: "medium", timezone: "Europe/Moscow" });
    await commands.completeTask(task.id);
    await session.prepareGitCommit();
    session.dispose();
    sessions.length = 0;
    let tick = 100;
    const reopened = await openVaultSession({ fs, name: "TestVault" }, db, identity.device_id, {
      now: () => new Date(Date.UTC(2026, 11, 18, 13, 0, tick++)).toISOString(),
    });
    sessions.push(reopened);
    const data = reopened.getState().data!;
    expect(reopened.getState().error).toBeNull();
    expect(data.tasks.find((item) => item.id === task.id)?.title).toBe("Переживает перезапуск");
    expect(data.tasks.find((item) => item.id === task.id)?.status).toBe("completed");
    expect(data.economy.confirmedXp).toBe(32);
    expect(data.economy.pendingXp).toBe(0);
    expect(data.authoritativeHistory.some((entry) => entry.subject_key === task.id)).toBe(true);
  });
});

async function dbCount(session: VaultWorkspaceSession): Promise<string> {
  return String(await session.db.tasks.count());
}
