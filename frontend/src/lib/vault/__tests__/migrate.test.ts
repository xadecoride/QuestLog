import Dexie from "dexie";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceDatabase } from "../../db/database";
import type { ActivityCompletion, AuthoritativePurchase, HabitLog, InventoryPurchase, ScheduleRevision } from "../../domain/contracts";
import type { Character, Ledger } from "../../domain/economy";
import { completionOnTime, habitAward, taskAward } from "../../domain/task-award";
import { MemoryVaultFs } from "../fs";
import { parseVaultDocument } from "../frontmatter";
import { migrateDexieWorkspaceToVault, migrateJsonBackupToVault } from "../migrate";
import { VaultEconomyStore } from "../economy-store";
import { VaultRepository } from "../repository";

const WS = "local:0193a4f2-7c41-7b20-9a10-4f21c088e999";
const DEVICE = "0193a4c0-9999-7000-8000-111111111111";
const TS = "2026-12-11T10:00:00.000Z";
const TASK1 = "0193a4f2-7c41-7b20-9a10-4f21c088e101";
const TASK2 = "0193a4f2-7c41-7b20-9a10-4f21c088e102";
const HABIT = "0193a4f2-7c41-7b20-9a10-4f21c088e401";
const REV = "0193a4f2-7c41-7b20-9a10-4f21c088e402";
const STAT = "0193a4d0-0001-7000-8000-000000000010";
const CHAR = "0193a4d0-0002-7000-8000-000000000011";
const SHIELD_REWARD = "0193a4f2-7c41-7b20-9a10-4f21c088e501";
const REAL_REWARD = "0193a4f2-7c41-7b20-9a10-4f21c088e502";

function base(id: string, sync = "0") {
  return {
    id, workspace_id: WS, created_at: TS, updated_at: TS, deleted_at: null,
    sync_version: sync, updated_by_device_id: DEVICE,
  };
}

const stat = {
  ...base(STAT, "1"), key: "intellect", title: "Интеллект", icon: "brain", color: "#FF5500", sort_key: "a0",
  xp_total: taskAward("medium", "medium", "normal", "normal", false).xp,
};

const openedDbs: WorkspaceDatabase[] = [];
function openDb(): WorkspaceDatabase {
  const db = new WorkspaceDatabase(WS);
  openedDbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of openedDbs.splice(0)) db.close();
  await Dexie.delete(`questlog::${WS}`);
});
const task1 = {
  ...base(TASK1, "1"), project_id: null, section_id: null, parent_task_id: null,
  title: "Обычная задача", description_md: "текст\n", status: "completed", priority: "medium", difficulty: "medium",
  tag_ids: [], stat_id: STAT, sort_key: "a0", scheduled_date: null, due_date: null, due_at: null,
  timezone: "Europe/Moscow", completed_at: "2026-12-10T10:00:00.000Z", recurrence: null, reward_mode: "normal" as const,
};
const task2 = {
  ...base(TASK2, "2"), project_id: null, section_id: null, parent_task_id: null,
  title: "Эпик", description_md: "", status: "completed", priority: "critical", difficulty: "epic",
  tag_ids: [], stat_id: null, sort_key: "a1", scheduled_date: null, due_date: "2026-12-20", due_at: null,
  timezone: "Europe/Moscow", completed_at: "2026-12-11T09:00:00.000Z", recurrence: null, reward_mode: "normal" as const,
};
const deletedTask = {
  ...base("0193a4f2-7c41-7b20-9a10-4f21c088e103", "0"), project_id: null, section_id: null, parent_task_id: null,
  title: "Удалённая", description_md: "", status: "open", priority: "medium", difficulty: "easy",
  tag_ids: [], stat_id: null, sort_key: "a2", scheduled_date: null, due_date: null, due_at: null,
  timezone: "Europe/Moscow", completed_at: null, recurrence: null, reward_mode: "normal" as const,
  deleted_at: TS,
};
const habit = {
  ...base(HABIT, "1"), project_id: null, title: "Зарядка", description_md: "", tag_ids: [], stat_id: null,
  difficulty: "easy",
  recurrence: { dtstart_local: "2026-12-09T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY", schedule_revision_id: REV },
  active_from: "2026-12-09", archived_at: null, shield_enabled: true,
};
const revision: ScheduleRevision = {
  id: REV, workspace_id: WS, owner_type: "habit", owner_id: HABIT,
  dtstart_local: "2026-12-09T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY",
  effective_from: "2026-12-09T08:00:00", created_at: TS, sync_version: "1",
};

function completion(id: string, subjectType: ActivityCompletion["subject_type"], subjectKey: string, completedAt: string, difficulty: ActivityCompletion["difficulty_snapshot"], priority: ActivityCompletion["priority_snapshot"], deadline: ActivityCompletion["effective_deadline_snapshot"], statId: string | null, sync: string): ActivityCompletion {
  return {
    id, workspace_id: WS, subject_type: subjectType, subject_key: subjectKey, completed_at: completedAt,
    difficulty_snapshot: difficulty, priority_snapshot: priority, effective_deadline_snapshot: deadline,
    stat_id_snapshot: statId, formula_version: "rpg-v1",
    command_id: `0193a4f2-7c41-7b20-9a10-4f21c088e5${id.slice(-2)}`,
    created_at: completedAt, sync_version: sync,
  } as ActivityCompletion;
}

function taskLedger(id: string, comp: ActivityCompletion, sync: string): Ledger {
  const deadline = comp.effective_deadline_snapshot;
  const onTime = completionOnTime(comp.completed_at, deadline);
  const award = taskAward(comp.difficulty_snapshot, comp.priority_snapshot, "normal", "normal", onTime);
  return {
    id, workspace_id: WS, award_key: `task:${comp.subject_key}`, event_type: "completion", source_id: comp.id,
    xp_delta: award.xp, gold_delta: award.gold, stat_id: comp.stat_id_snapshot,
    stat_xp_delta: comp.stat_id_snapshot ? award.xp : 0, formula_version: "rpg-v1",
    calculation_snapshot: {
      reward_policy: "normal", reward_mode: "normal", on_time: onTime,
      difficulty: comp.difficulty_snapshot, priority: comp.priority_snapshot,
      effective_deadline: deadline, xp_awarded: award.xp, gold_awarded: award.gold,
    },
    created_at: comp.completed_at, sync_version: sync,
  } as Ledger;
}

const HABIT_DAYS = ["2026-12-09", "2026-12-10", "2026-12-11"];
function habitCompletionsAndLedgers(): { completions: ActivityCompletion[]; ledgers: Ledger[]; logs: HabitLog[] } {
  const completions: ActivityCompletion[] = [];
  const ledgers: Ledger[] = [];
  const logs: HabitLog[] = [];
  HABIT_DAYS.forEach((day, index) => {
    const key = `${day}T08:00:00`;
    const subject = `habit:${HABIT}:${REV}:${key}`;
    const completedAt = `${day}T09:00:00.000Z`;
    const sync = String(index + 3);
    const compId = `0193a4f2-7c41-7b20-9a10-4f21c088e6${10 + index}`;
    const comp = completion(compId, "habit_occurrence", subject, completedAt, "easy", "medium", null, null, sync);
    completions.push(comp);
    const award = habitAward("easy", index + 1);
    ledgers.push({
      id: `0193a4f2-7c41-7b20-9a10-4f21c088e7${10 + index}`, workspace_id: WS, award_key: `${subject}:base`,
      event_type: "completion", source_id: compId, xp_delta: award.xp, gold_delta: award.gold,
      stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
      calculation_snapshot: {
        kind: "habit_base", difficulty: "easy", streak_count: index + 1,
        streak_multiplier_percent: award.percent, base_gold: award.baseGold,
        xp_awarded: award.xp, gold_awarded: award.gold,
      },
      created_at: completedAt, sync_version: sync,
    } as Ledger);
    logs.push({
      ...base(`0193a4f2-7c41-7b20-9a10-4f21c088e8${10 + index}`, sync),
      habit_id: HABIT, schedule_revision_id: REV, occurrence_key: key, scheduled_local_at: key,
      status: "completed", completed_at: completedAt, shield_purchase_id: null,
    } as HabitLog);
  });
  return { completions, ledgers, logs };
}

const comp1 = completion("0193a4f2-7c41-7b20-9a10-4f21c088e601", "task", TASK1, "2026-12-10T10:00:00.000Z", "medium", "medium", null, STAT, "1");
const comp2 = completion(
  "0193a4f2-7c41-7b20-9a10-4f21c088e602", "task", TASK2, "2026-12-11T09:00:00.000Z", "epic", "critical",
  { due_date: "2026-12-20", due_at: null, timezone: "Europe/Moscow" }, null, "2",
);
const habitParts = habitCompletionsAndLedgers();
const allCompletions = [comp1, comp2, ...habitParts.completions];
const allLedgers: Ledger[] = [taskLedger("0193a4f2-7c41-7b20-9a10-4f21c088e701", comp1, "1"), taskLedger("0193a4f2-7c41-7b20-9a10-4f21c088e702", comp2, "2"), ...habitParts.ledgers];

const shieldReward = {
  ...base(SHIELD_REWARD, "1"), title: "Щит", description: "", price_gold: 50, kind: "shield" as const,
  icon: "shield", sort_key: "a0", enabled: true,
};
const realReward = {
  ...base(REAL_REWARD, "1"), title: "Серия", description: "", price_gold: 30, kind: "real_world" as const,
  icon: "tv", sort_key: "a1", enabled: true,
};
const PURCHASE_CMD = "0193a4f2-7c41-7b20-9a10-4f21c088e901";
const shieldPurchase: AuthoritativePurchase = {
  ...base("0193a4f2-7c41-7b20-9a10-4f21c088e902", "6"), reward_id: SHIELD_REWARD,
  reward_title_snapshot: "Щит", reward_kind_snapshot: "shield", unit_price_gold: 50,
  quantity: 1, total_price_gold: 50, remaining_quantity: 1, status: "completed",
  purchased_at: "2026-12-11T10:30:00.000Z", redeemed_at: null, command_id: PURCHASE_CMD,
} as AuthoritativePurchase;
const purchaseLedger: Ledger = {
  id: "0193a4f2-7c41-7b20-9a10-4f21c088e703", workspace_id: WS, award_key: `purchase:${PURCHASE_CMD}`,
  event_type: "purchase", source_id: shieldPurchase.id, xp_delta: 0, gold_delta: -50,
  stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
  calculation_snapshot: { kind: "purchase", unit_price_gold: 50, quantity: 1, total_price_gold: 50, remaining_quantity: 1 },
  created_at: "2026-12-11T10:30:00.000Z", sync_version: "6",
} as Ledger;
allLedgers.push(purchaseLedger);

const totalGold = allLedgers.reduce((sum, row) => sum + row.gold_delta, 0);
const totalXp = allLedgers.reduce((sum, row) => sum + row.xp_delta, 0);
const character: Character = {
  ...base(CHAR, "6"), deleted_at: null, display_name: "Герой", xp_total: totalXp, gold_balance: totalGold,
} as Character;

const streaks = habitParts.completions.map((comp, index) => ({
  id: `0193a4f2-7c41-7b20-9a10-4f21c088e9${10 + index}`, workspace_id: WS, habit_id: HABIT,
  schedule_revision_id: REV, occurrence_key: comp.subject_key.split(":").slice(3).join(":"),
  subject_key: comp.subject_key, successful_count: index + 1,
  paid_gold: habitAward("easy", index + 1).gold, calculation_revision: comp.sync_version,
  updated_at: comp.completed_at, sync_version: comp.sync_version,
}));

const pendingPurchase: InventoryPurchase = {
  ...base("0193a4f2-7c41-7b20-9a10-4f21c088e903", "0"), reward_id: REAL_REWARD,
  reward_title_snapshot: "Серия", reward_kind_snapshot: "real_world", unit_price_gold: 30,
  quantity: 1, total_price_gold: 30, remaining_quantity: 1, status: "pending",
  purchased_at: "2026-12-11T11:00:00.000Z", redeemed_at: null,
  command_id: "0193a4f2-7c41-7b20-9a10-4f21c088e904",
} as InventoryPurchase;

function lines(text: string): Array<Record<string, unknown>> {
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("migrateDexieWorkspaceToVault", () => {
  it("migrates entities, economy and pending state; source db unchanged", async () => {
    const db = openDb();
    await db.tasks.bulkAdd([task1, task2, deletedTask] as never[]);
    await db.habits.add(habit as never);
    await db.schedule_revisions.add(revision as never);
    await db.character_stats.add(stat as never);
    await db.characters.add(character as never);
    await db.rewards.bulkAdd([shieldReward, realReward] as never[]);
    await db.authoritative_completions.bulkAdd(allCompletions as never[]);
    await db.activity_completions.bulkAdd(allCompletions.map((c, i) => ({ ...c, id: `0193a4f2-7c41-7b20-9a10-4f21c088e61${i}`, sync_version: "0" })) as never[]);
    await db.economy_ledger.bulkAdd(allLedgers as never[]);
    await db.authoritative_purchases.add(shieldPurchase as never);
    await db.inventory_purchases.add(pendingPurchase as never);
    await db.authoritative_habit_logs.bulkAdd(habitParts.logs as never);
    await db.habit_logs.bulkAdd(habitParts.logs.map((l, i) => ({ ...l, id: `0193a4f2-7c41-7b20-9a10-4f21c088e81${i}`, sync_version: "0" })) as never[]);
    await db.authoritative_habit_streaks.bulkAdd(streaks as never);
    const before = JSON.stringify(await db.tasks.toArray());

    const target = new MemoryVaultFs();
    const report = await migrateDexieWorkspaceToVault(db, target);

    expect(report.economyVerified).toBe(true);
    expect(report.confirmedGoldBalance).toBe(totalGold);
    expect(report.confirmedXpTotal).toBe(totalXp);
    expect(report.shieldRemaining).toBe(1);
    expect(report.counts.tasks).toBe(3);
    expect(report.counts.habitLogs).toBe(3);
    expect(report.counts.completions).toBe(5);
    expect(report.counts.pendingPurchases).toBe(1);
    expect(report.tombstones).toHaveLength(1);
    expect(report.tombstones[0]).toContain(".questlog/trash/tasks/");

    expect(JSON.stringify(await db.tasks.toArray())).toBe(before);

    const ledgerText = await target.readText(".questlog/ledger/ledger.jsonl");
    expect(lines(ledgerText)).toHaveLength(allLedgers.length);
    expect(lines(ledgerText).reduce<number>((sum, row) => sum + (row.gold_delta as number), 0)).toBe(totalGold);
    const purchasesText = await target.readText(".questlog/ledger/purchases.jsonl");
    expect(lines(purchasesText)).toHaveLength(1);
    const staging = await target.readText(".questlog/staging/pending-commands.jsonl");
    expect(lines(staging)).toHaveLength(1);
    const characterDoc = parseVaultDocument(await target.readText(".questlog/character.md"));
    expect(characterDoc.frontmatter.type).toBe("character");
    const manifest = JSON.parse(await target.readText(".questlog/vault.json")) as { vault_id: string };
    expect(manifest.vault_id).toBe(WS.slice(6));

    // Idempotent re-run into the same vault is allowed...
    const again = await migrateDexieWorkspaceToVault(db, target);
    expect(again.confirmedGoldBalance).toBe(totalGold);
    db.close();
  });

  it("rejects a non-empty foreign target without writing", async () => {
    const db = openDb();
    await db.tasks.add(task1 as never);
    const target = new MemoryVaultFs();
    await target.writeTextAtomic("notes/foreign.md", "чужие заметки\n");
    await expect(migrateDexieWorkspaceToVault(db, target)).rejects.toMatchObject({ code: "VAULT_TARGET_NOT_EMPTY" });
    expect(await target.readText("notes/foreign.md")).toBe("чужие заметки\n");
    expect(await target.exists(".questlog/vault.json")).toBe(false);
    db.close();
  });

  it("writes staging pending commands the Vault economy store can parse", async () => {
    const db = openDb();
    const openTask = { ...task1, id: "0193a4f2-7c41-7b20-9a10-4f21c088e104", title: "Открытая", status: "open" as const, completed_at: null, stat_id: null };
    await db.tasks.add(openTask as never);
    await db.tasks.add(task1 as never);
    await db.rewards.add(realReward as never);
    await db.inventory_purchases.add(pendingPurchase as never);
    const award = taskAward("medium", "medium", "normal", "normal", false);
    const estimate = {
      id: "0193a4f2-7c41-7b20-9a10-4f21c088e650", workspace_id: WS, task_id: openTask.id,
      command_id: "0193a4f2-7c41-7b20-9a10-4f21c088e651", completed_at: TS, formula_version: "rpg-v1" as const,
      stat_id: null,
      calculation_snapshot: {
        reward_policy: "normal" as const, reward_mode: "normal" as const, on_time: false, difficulty: "medium" as const,
        priority: "medium" as const, effective_deadline: null, xp_awarded: award.xp, gold_awarded: award.gold,
      },
    };
    await db.completion_estimates.add(estimate as never);
    const target = new MemoryVaultFs();
    const report = await migrateDexieWorkspaceToVault(db, target);
    expect(report.counts.pendingEstimates).toBe(1);
    expect(report.counts.pendingPurchases).toBe(1);
    const repo = await VaultRepository.open(target, { deviceId: DEVICE });
    const store = new VaultEconomyStore(target, repo, { deviceId: DEVICE });
    const staging = await store.loadStaging();
    expect(staging.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "task.complete", command_id: estimate.command_id, estimate_id: estimate.id, task_id: openTask.id }),
      expect.objectContaining({ kind: "reward.purchase", command_id: pendingPurchase.command_id, purchase_id: pendingPurchase.id, reward_id: REAL_REWARD }),
    ]));
    expect(staging.estimates).toHaveLength(1);
    db.close();
  });
});

describe("migrateJsonBackupToVault (format 6)", () => {
  function backupJson(): string {
    const tables: Record<string, unknown> = {
      projects: [], sections: [], tasks: [task1, task2, deletedTask], tags: [],
      activity_completions: [],
      sync_queue: [{
        id: pendingPurchase.command_id, workspace_id: WS, device_id: DEVICE,
        entity_type: "reward", entity_id: REAL_REWARD, operation: "reward.purchase",
        payload: { reward_id: REAL_REWARD, purchase_id: pendingPurchase.id, quantity: 1, economy_version: 1, completed_at: TS },
        base_sync_version: "1",
        lww_stamp: { wall_time_ms: 1797000000000, logical_counter: 0, device_id: DEVICE, mutation_id: pendingPurchase.command_id },
        state: "pending", attempts: 0, next_retry_at: null, created_at: TS, updated_at: TS,
        deleted_at: null, sync_version: "0", last_error_code: null,
      }],
      entity_shadows: [
        { entity_type: "task", entity_id: TASK1, server_payload: task1, sync_version: "1" },
        { entity_type: "task", entity_id: TASK2, server_payload: task2, sync_version: "2" },
        { entity_type: "character_stat", entity_id: STAT, server_payload: stat, sync_version: "1" },
        { entity_type: "habit", entity_id: HABIT, server_payload: habit, sync_version: "1" },
        { entity_type: "reward", entity_id: SHIELD_REWARD, server_payload: shieldReward, sync_version: "1" },
      ],
      sync_meta: [{
        workspace_id: WS, device_id: DEVICE, last_pull_cursor: "6",
        last_successful_sync_at: TS, server_time_offset_ms: 0, schema_version: 2,
        hlc_wall_time_ms: 1797000000000, hlc_logical_counter: 0,
      }],
      sync_control: [{ slot: "active", server_workspace_id: "a".repeat(64), enabled: true, last_error_code: null, last_run_at: null }],
      sync_requests: [], sync_receipts: [],
      authoritative_completions: allCompletions, economy_ledger: allLedgers,
      characters: [character], completion_estimates: [], character_stats: [stat],
      habits: [habit], schedule_revisions: [revision],
      task_occurrences: [], habit_logs: [], occurrence_estimates: [],
      authoritative_task_occurrences: [], authoritative_habit_logs: habitParts.logs,
      authoritative_habit_streaks: streaks,
      rewards: [shieldReward, realReward], inventory_purchases: [pendingPurchase],
      authoritative_purchases: [shieldPurchase],
    };
    return JSON.stringify({
      format: "questlog-local-backup", format_version: 6, schema_version: 2,
      created_at: TS,
      identity: { slot: "active", workspace_id: WS, device_id: DEVICE, created_at: TS },
      tables,
    });
  }

  it("migrates a format-6 backup with bit-exact economy totals", async () => {
    const target = new MemoryVaultFs();
    const report = await migrateJsonBackupToVault(backupJson(), target);
    expect(report.confirmedGoldBalance).toBe(totalGold);
    expect(report.confirmedXpTotal).toBe(totalXp);
    expect(report.shieldRemaining).toBe(1);
    expect(report.counts.habitStreaks).toBe(3);
    const streaksText = await target.readText(".questlog/ledger/habit-streaks.jsonl");
    expect(lines(streaksText).map((row) => row.successful_count)).toEqual([1, 2, 3]);
  });

  it("rejects a corrupted economy (gold mismatch before any write)", async () => {
    const broken = JSON.parse(backupJson()) as { tables: Record<string, Array<Record<string, unknown>>> };
    const characterRow = broken.tables.characters?.[0];
    if (characterRow) characterRow.gold_balance = (characterRow.gold_balance as number) + 5;
    const target = new MemoryVaultFs();
    await expect(migrateJsonBackupToVault(JSON.stringify(broken), target))
      .rejects.toMatchObject({ code: "VAULT_ECONOMY_MISMATCH" });
    expect(await target.exists(".questlog/vault.json")).toBe(false);
  });
});
