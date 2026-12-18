import { describe, expect, it } from "vitest";
import { taskAward } from "../../domain/task-award";
import { vaultLevelSnapshot } from "../../rpg/client";
import { MemoryVaultFs } from "../fs";
import { parseVaultDocument } from "../frontmatter";
import {
  VaultEconomyStore, VAULT_CHARACTER_PATH, VAULT_COMPLETIONS_PATH, VAULT_ESTIMATES_PATH,
  VAULT_HABIT_LOGS_PATH, VAULT_HABIT_STREAKS_PATH, VAULT_LEDGER_PATH, VAULT_PENDING_COMMANDS_PATH,
  VAULT_PURCHASES_PATH, VAULT_SCHEDULE_REVISIONS_PATH,
} from "../economy-store";
import { VaultRepository } from "../repository";
import { readVaultManifest } from "../manifest";

const DEVICE = "0193a4c0-9999-7000-8000-111111111111";

async function setup() {
  const fs = new MemoryVaultFs();
  let tick = 0;
  const repo = await VaultRepository.open(fs, {
    deviceId: DEVICE,
    now: () => new Date(Date.UTC(2026, 11, 11, 10, 0, tick++)).toISOString(),
  });
  const store = new VaultEconomyStore(fs, repo, { deviceId: DEVICE });
  return { fs, repo, store };
}

describe("VaultEconomyStore two-phase confirmation", () => {
  it("stages a completion as pending, commits it to the ledger and confirms by local git oid", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Обычная", difficulty: "medium", priority: "medium" });
    const award = taskAward("medium", "medium", "normal", "normal", false);

    await store.stageTaskCompletion(task.id);
    expect(await fs.exists(VAULT_LEDGER_PATH)).toBe(false);
    expect(await fs.exists(VAULT_PENDING_COMMANDS_PATH)).toBe(true);
    expect(await fs.exists(VAULT_ESTIMATES_PATH)).toBe(true);
    let view = await store.economyView();
    expect(view.confirmedGold).toBe(0);
    expect(view.pendingGold).toBe(award.gold);
    expect(view.totalXp).toBe(award.xp);

    const result = await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "abc1234" });
    expect(result.appliedCommands).toBe(1);
    const manifest = await readVaultManifest(fs);
    expect(manifest?.confirmed_head_oid).toBe("abc1234");
    view = await store.economyView();
    expect(view.confirmedGold).toBe(award.gold);
    expect(view.confirmedXp).toBe(award.xp);
    expect(view.pendingGold).toBe(0);

    const completions = (await fs.readText(VAULT_COMPLETIONS_PATH)).trim().split("\n").filter(Boolean);
    expect(completions).toHaveLength(1);
    const character = parseVaultDocument(await fs.readText(VAULT_CHARACTER_PATH));
    expect(character.frontmatter.type).toBe("character");
    if (character.frontmatter.type === "character") {
      expect(character.frontmatter.gold_balance).toBe(award.gold);
      expect(character.frontmatter.xp_total).toBe(award.xp);
    }
    // Staging is cleared after commit.
    expect((await fs.readText(VAULT_PENDING_COMMANDS_PATH)).trim()).toBe("");
  });

  it("reopen then complete never pays twice", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Перезакрываемая", difficulty: "easy", priority: "medium" });
    await store.stageTaskCompletion(task.id);
    await expect(store.stageTaskCompletion(task.id)).rejects.toMatchObject({ code: "OCCURRENCE_EXISTS" });
    // Reopen before commit drops the pending rows entirely.
    expect(await store.stageReopenTask(task.id)).toBe(true);
    expect(await store.economyView().then((v) => v.pendingGold)).toBe(0);
    await store.stageTaskCompletion(task.id);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aa111111" });
    // After confirmation the subject is taken forever.
    await store.stageReopenTask(task.id);
    await expect(store.stageTaskCompletion(task.id)).rejects.toMatchObject({ code: "OCCURRENCE_EXISTS" });
    const ledgerLines = (await fs.readText(VAULT_LEDGER_PATH)).trim().split("\n").filter(Boolean);
    expect(ledgerLines).toHaveLength(1);
  });

  it("cannot buy with pending gold (INSUFFICIENT_FUNDS), can after confirmation", async () => {
    const { repo, store } = await setup();
    const task = await repo.create("task", { title: "Эпик", difficulty: "epic", priority: "critical" });
    const reward = await repo.create("reward", { title: "Награда", price_gold: 40, kind: "real_world" });
    await store.stageTaskCompletion(task.id); // pending gold = 46, confirmed = 0
    await expect(store.stagePurchase(reward.id, 1)).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aa222222" });
    await store.stagePurchase(reward.id, 1);
    const result = await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aa333333" });
    expect(result.appliedCommands).toBe(1);
    const view = await store.economyView();
    expect(view.confirmedGold).toBe(46 - 40);
  });

  it("remote_synced without push leaves rows committed-unpushed and unconfirmed", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Удалённая", difficulty: "easy", priority: "medium" });
    const reward = await repo.create("reward", { title: "Дорогая", price_gold: 100, kind: "real_world" });
    await store.stageTaskCompletion(task.id);
    const award = taskAward("easy", "medium", "normal", "normal", false);
    const result = await store.commitEconomyBatch({ authorityMode: "remote_synced", committedOid: "local-head" });
    expect(result.confirmedThroughSyncVersion).toBe(0);
    const view = await store.economyView(result.confirmedThroughSyncVersion);
    expect(view.confirmedGold).toBe(0);
    expect(view.pendingGold).toBe(award.gold);
    expect(view.committedUnpushed).toBe(true);
    await expect(store.stagePurchase(reward.id, 1)).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    const manifest = await readVaultManifest(fs);
    expect(manifest?.confirmed_head_oid).toBeNull();
    // After the push frontier advances, the same rows become confirmed.
    const confirmed = await store.economyView(1);
    expect(confirmed.confirmedGold).toBe(award.gold);
    expect(confirmed.committedUnpushed).toBe(false);
  });

  it("habit freeze spends exactly one confirmed shield and grants no currency", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Заработок", difficulty: "epic", priority: "critical" });
    await store.stageTaskCompletion(task.id);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0001" });
    const shield = await repo.create("reward", { title: "Щит", price_gold: 40, kind: "shield" });
    await store.stagePurchase(shield.id, 1);
    const purchased = await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0002" });
    expect(purchased.appliedCommands).toBe(1);
    const before = await store.economyView();
    expect(before.shieldRemainingConfirmed).toBe(1);

    const habit = await repo.create("habit", {
      title: "Пробежка",
      recurrence: { dtstart_local: "2026-12-10T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" },
      active_from: "2026-12-10",
    });
    const purchaseId = JSON.parse((await fs.readText(VAULT_PURCHASES_PATH)).trim()).id as string;
    await store.stageHabitFreeze(habit.id, "2026-12-10T08:00:00", purchaseId);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0003" });
    const after = await store.economyView();
    expect(after.shieldRemainingConfirmed).toBe(0);
    expect(after.confirmedGold).toBe(before.confirmedGold);
    expect(after.confirmedXp).toBe(before.confirmedXp);
    const logs = JSON.parse(`[${(await fs.readText(VAULT_HABIT_LOGS_PATH)).trim().replace(/\n/g, ",")}]`) as Array<{ status: string }>;
    expect(logs).toEqual([expect.objectContaining({ status: "frozen" })]);
    await expect(store.stageHabitFreeze(habit.id, "2026-12-11T08:00:00", purchaseId))
      .rejects.toMatchObject({ code: "NO_SHIELD" });
  });

  it("redeem marks a real_world purchase once and does not move gold", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Заработок", difficulty: "epic", priority: "critical" });
    await store.stageTaskCompletion(task.id);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0001" });
    const reward = await repo.create("reward", { title: "Серия", price_gold: 10, kind: "real_world" });
    await store.stagePurchase(reward.id, 1);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0002" });
    const purchaseId = JSON.parse((await fs.readText(VAULT_PURCHASES_PATH)).trim()).id as string;
    const before = await store.economyView();
    await store.stageRedeem(purchaseId);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0003" });
    const after = await store.economyView();
    expect(after.confirmedGold).toBe(before.confirmedGold);
    const purchase = JSON.parse((await fs.readText(VAULT_PURCHASES_PATH)).trim()) as { redeemed_at: string | null };
    expect(purchase.redeemed_at).not.toBeNull();
    await expect(store.stageRedeem(purchaseId)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("manual gold edit in character.md is rebuilt from the ledger (no fake gold)", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Честная", difficulty: "easy", priority: "medium" });
    await store.stageTaskCompletion(task.id);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0001" });
    const award = taskAward("easy", "medium", "normal", "normal", false);
    const forged = (await fs.readText(VAULT_CHARACTER_PATH)).replace(`gold_balance: ${award.gold}`, "gold_balance: 9999");
    await fs.writeTextAtomic(VAULT_CHARACTER_PATH, forged);
    const { character, rebuilt } = await store.verifyProjection();
    expect(rebuilt).toBe(true);
    expect(character?.gold_balance).toBe(award.gold);
    const healed = parseVaultDocument(await fs.readText(VAULT_CHARACTER_PATH));
    expect(healed.frontmatter.type === "character" ? healed.frontmatter.gold_balance : null).toBe(award.gold);
    const view = await store.economyView();
    expect(view.confirmedGold).toBe(award.gold);
  });

  it("corrupt ledger line fails with VAULT_ECONOMY_MISMATCH and does not zero anything", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Честная", difficulty: "easy", priority: "medium" });
    await store.stageTaskCompletion(task.id);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0001" });
    await fs.appendJsonlLine(VAULT_LEDGER_PATH, { broken: true });
    // appendJsonlLine writes valid JSON; break the line physically instead.
    const text = await fs.readText(VAULT_LEDGER_PATH);
    await fs.writeTextAtomic(VAULT_LEDGER_PATH, `${text}{not json\n`);
    await expect(store.loadLedger()).rejects.toMatchObject({ code: "VAULT_ECONOMY_MISMATCH" });
    await expect(store.verifyProjection()).rejects.toMatchObject({ code: "VAULT_ECONOMY_MISMATCH" });
  });

  it("vault levels split confirmed vs optimistic totals", async () => {
    const snapshot = vaultLevelSnapshot(100, 160, { stat1: 100 }, { stat1: 60 });
    expect(snapshot.confirmed.level).toBe(2);
    expect(snapshot.total.level).toBeGreaterThanOrEqual(2);
    expect(snapshot.stats.stat1?.confirmed.total).toBe(100);
    expect(snapshot.stats.stat1?.total.total).toBe(160);
  });

  it("persists schedule revisions and computes a multi-day habit streak", async () => {
    const fs = new MemoryVaultFs();
    const repo = await VaultRepository.open(fs, { deviceId: DEVICE, now: () => "2026-12-11T10:00:00.000Z" });
    const store = new VaultEconomyStore(fs, repo, { deviceId: DEVICE, now: () => "2026-12-15T10:00:00.000Z" });
    const habit = await repo.create("habit", {
      title: "Медитация", difficulty: "medium",
      recurrence: { dtstart_local: "2026-12-10T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" },
      active_from: "2026-12-10",
    });
    const revisions = (await fs.readText(VAULT_SCHEDULE_REVISIONS_PATH)).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({
      id: habit.recurrence.schedule_revision_id, owner_type: "habit", owner_id: habit.id,
      effective_from: "2026-12-10T08:00:00",
    });

    const days = ["2026-12-10", "2026-12-11", "2026-12-12"];
    for (const [index, day] of days.entries()) {
      await store.stageHabitCompletion(habit.id, `${day}T08:00:00`);
      await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: `abc0000${index}` });
    }
    const ledger = (await fs.readText(VAULT_LEDGER_PATH)).trim().split("\n").map((line) => JSON.parse(line) as { gold_delta: number; xp_delta: number; event_type: string });
    expect(ledger.map((row) => row.gold_delta)).toEqual([10, 10, 11]);
    expect(ledger.filter((row) => row.event_type === "streak_adjustment")).toHaveLength(0);
    const streaks = (await fs.readText(VAULT_HABIT_STREAKS_PATH)).trim().split("\n").map((line) => JSON.parse(line) as { successful_count: number; paid_gold: number; calculation_revision: string; occurrence_key: string });
    expect(streaks.map((row) => row.successful_count)).toEqual([1, 2, 3]);
    expect(streaks.map((row) => row.paid_gold)).toEqual([10, 10, 11]);
    expect(streaks.find((row) => row.occurrence_key === "2026-12-12T08:00:00")?.calculation_revision).toBe("3");
    expect((await store.economyView()).confirmedGold).toBe(31);
  });

  it("adds a positive late-sync streak adjustment when an earlier habit day is committed after later days", async () => {
    const fs = new MemoryVaultFs();
    const repo = await VaultRepository.open(fs, { deviceId: DEVICE, now: () => "2026-12-11T10:00:00.000Z" });
    const store = new VaultEconomyStore(fs, repo, { deviceId: DEVICE, now: () => "2026-12-15T10:00:00.000Z" });
    const habit = await repo.create("habit", {
      title: "Чтение", difficulty: "medium",
      recurrence: { dtstart_local: "2026-12-10T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" },
      active_from: "2026-12-10",
    });
    for (const [index, day] of ["2026-12-12", "2026-12-11", "2026-12-10"].entries()) {
      await store.stageHabitCompletion(habit.id, `${day}T08:00:00`);
      await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: `def0000${index}` });
    }
    const ledger = (await fs.readText(VAULT_LEDGER_PATH)).trim().split("\n").map((line) => JSON.parse(line) as { gold_delta: number; event_type: string; source_id: string; award_key: string });
    expect(ledger.map((row) => row.gold_delta)).toEqual([10, 10, 10, 1]);
    expect(ledger.filter((row) => row.event_type === "streak_adjustment")).toHaveLength(1);
    expect(ledger.at(-1)?.award_key).toContain(":streak:");
    const streaks = (await fs.readText(VAULT_HABIT_STREAKS_PATH)).trim().split("\n").map((line) => JSON.parse(line) as { successful_count: number; paid_gold: number; occurrence_key: string });
    expect(streaks.find((row) => row.occurrence_key === "2026-12-12T08:00:00")).toMatchObject({ successful_count: 3, paid_gold: 11 });
    expect((await store.economyView()).confirmedGold).toBe(31);
  });

  it("rejects completing a habit occurrence in the future", async () => {
    const fs = new MemoryVaultFs();
    const repo = await VaultRepository.open(fs, { deviceId: DEVICE, now: () => "2026-12-11T10:00:00.000Z" });
    const store = new VaultEconomyStore(fs, repo, { deviceId: DEVICE, now: () => "2026-12-12T10:00:00.000Z" });
    const habit = await repo.create("habit", {
      title: "Будущая", difficulty: "easy",
      recurrence: { dtstart_local: "2026-12-14T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" },
      active_from: "2026-12-10",
    });
    await expect(store.stageHabitCompletion(habit.id, "2026-12-14T08:00:00")).rejects.toMatchObject({ code: "FUTURE_OCCURRENCE" });
  });

  it("duplicate ledger award keys fail with VAULT_ECONOMY_MISMATCH instead of inflating balances", async () => {
    const { fs, repo, store } = await setup();
    const task = await repo.create("task", { title: "Честная", difficulty: "easy", priority: "medium" });
    await store.stageTaskCompletion(task.id);
    await store.commitEconomyBatch({ authorityMode: "local_git", committedOid: "aaaa0001" });
    const original = await fs.readText(VAULT_LEDGER_PATH);
    await fs.writeTextAtomic(VAULT_LEDGER_PATH, `${original.trim()}\n${original}`);
    await expect(store.loadLedger()).rejects.toMatchObject({ code: "VAULT_ECONOMY_MISMATCH" });
    await expect(store.verifyProjection()).rejects.toMatchObject({ code: "VAULT_ECONOMY_MISMATCH" });
  });
});
