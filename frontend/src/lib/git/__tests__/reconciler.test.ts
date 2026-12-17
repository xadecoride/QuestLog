import { describe, expect, it } from "vitest";
import { uuidSchema, type ActivityCompletion, type AuthoritativePurchase, type EntityMap, type HabitLog, type ScheduleRevision } from "../../domain/contracts";

type Habit = EntityMap["habit"];
import type { Ledger } from "../../domain/economy";
import { entityToVaultDocument, serializeVaultDocument, type VaultDomainEntity } from "../../vault/frontmatter";
import { mergeMarkdownEntityThreeWay, parseConflictMarkers } from "../md-merge";
import { reconcileLedgers, type LedgerReconcileSide } from "../reconciler";

const WS = "local:0193a4f2-7c41-7b20-9a10-4f21c088e999";
const TASK = "0193a4f2-7c41-7b20-9a10-4f21c088e101";
const HABIT = "0193a4f2-7c41-7b20-9a10-4f21c088e401";
const REV = "0193a4f2-7c41-7b20-9a10-4f21c088e402";
const TS = "2026-12-11T10:00:00.000Z";

function completion(id: string, subject: string, createdAt: string, sync: string): ActivityCompletion {
  return {
    id, workspace_id: WS, subject_type: "task", subject_key: subject, completed_at: createdAt,
    difficulty_snapshot: "medium", priority_snapshot: "medium", effective_deadline_snapshot: null,
    stat_id_snapshot: null, formula_version: "rpg-v1", command_id: id, created_at: createdAt, sync_version: sync,
  };
}

function ledgerRow(id: string, awardKey: string, sourceId: string, gold: number, sync: string, createdAt = TS, eventType: Ledger["event_type"] = "completion"): Ledger {
  return {
    id, workspace_id: WS, award_key: awardKey, event_type: eventType, source_id: sourceId,
    xp_delta: 30, gold_delta: gold, stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
    calculation_snapshot: {
      reward_policy: "normal", reward_mode: "normal", on_time: false, difficulty: "medium",
      priority: "medium", effective_deadline: null, xp_awarded: 30, gold_awarded: gold,
    } as Ledger["calculation_snapshot"],
    created_at: createdAt, sync_version: sync,
  };
}

function side(partial: Partial<LedgerReconcileSide>): LedgerReconcileSide {
  return {
    ledger: [], completions: [], purchases: [], habitLogs: [], scheduleRevisions: [], habitStreaks: [],
    ...partial,
  };
}

describe("LedgerReconciler", () => {
  it("same task closed offline on two devices pays exactly once", () => {
    const oursComp = completion("0193a4f2-7c41-7b20-9a10-4f21c088e601", TASK, "2026-12-11T10:00:00.000Z", "5");
    const theirsComp = completion("0193a4f2-7c41-7b20-9a10-4f21c088e602", TASK, "2026-12-11T11:00:00.000Z", "3");
    const ours = side({
      completions: [oursComp],
      ledger: [ledgerRow("0193a4f2-7c41-7b20-9a10-4f21c088e701", `task:${TASK}`, oursComp.id, 11, "5")],
    });
    const theirs = side({
      completions: [theirsComp],
      ledger: [ledgerRow("0193a4f2-7c41-7b20-9a10-4f21c088e702", `task:${TASK}`, theirsComp.id, 11, "3", "2026-12-11T11:00:00.000Z")],
    });
    const result = reconcileLedgers(ours, theirs, []);
    expect(result.completions).toHaveLength(1);
    expect(result.completions[0]?.id).toBe(oursComp.id); // earlier (created_at,id) wins
    expect(result.ledger).toHaveLength(1);
    expect(result.suppressedDuplicateAwardKeys).toContain(`task:${TASK}`);
    expect(result.goldBalance).toBe(11);
    expect(result.xpTotal).toBe(30);
  });

  it("double-spend of one balance: first purchase confirmed, second rejected, balance never negative", () => {
    const earn = completion("0193a4f2-7c41-7b20-9a10-4f21c088e601", TASK, "2026-12-11T09:00:00.000Z", "1");
    const earnLedger = ledgerRow("0193a4f2-7c41-7b20-9a10-4f21c088e701", `task:${TASK}`, earn.id, 50, "1", "2026-12-11T09:00:00.000Z");
    const mkPurchase = (id: string, commandId: string, sync: string, createdAt: string): AuthoritativePurchase => ({
      id, workspace_id: WS, created_at: TS, updated_at: TS, deleted_at: null, sync_version: sync,
      updated_by_device_id: "0193a4c0-9999-7000-8000-111111111111",
      reward_id: "0193a4f2-7c41-7b20-9a10-4f21c088e501", reward_title_snapshot: "Награда",
      reward_kind_snapshot: "real_world", unit_price_gold: 40, quantity: 1, total_price_gold: 40,
      remaining_quantity: 1, status: "completed", purchased_at: createdAt, redeemed_at: null, command_id: commandId,
    });
    const p1 = mkPurchase("0193a4f2-7c41-7b20-9a10-4f21c088e801", "0193a4f2-7c41-7b20-9a10-4f21c088e901", "2", "2026-12-11T10:00:00.000Z");
    const p2 = mkPurchase("0193a4f2-7c41-7b20-9a10-4f21c088e802", "0193a4f2-7c41-7b20-9a10-4f21c088e902", "2", "2026-12-11T11:00:00.000Z");
    const purchaseLedger = (purchase: AuthoritativePurchase, id: string, createdAt: string): Ledger => ({
      id, workspace_id: WS, award_key: `purchase:${purchase.command_id}`, event_type: "purchase",
      source_id: purchase.id, xp_delta: 0, gold_delta: -40, stat_id: null, stat_xp_delta: 0,
      formula_version: "rpg-v1",
      calculation_snapshot: { kind: "purchase", unit_price_gold: 40, quantity: 1, total_price_gold: 40, remaining_quantity: 1 },
      created_at: createdAt, sync_version: "2",
    });
    const ours = side({
      completions: [earn], ledger: [earnLedger, purchaseLedger(p1, "0193a4f2-7c41-7b20-9a10-4f21c088e711", "2026-12-11T10:00:00.000Z")],
      purchases: [p1],
    });
    const theirs = side({
      completions: [earn], ledger: [earnLedger, purchaseLedger(p2, "0193a4f2-7c41-7b20-9a10-4f21c088e712", "2026-12-11T11:00:00.000Z")],
      purchases: [p2],
    });
    const result = reconcileLedgers(ours, theirs, []);
    expect(result.goldBalance).toBe(10);
    expect(result.goldBalance).toBeGreaterThanOrEqual(0);
    expect(result.rejectedOverdraftPurchaseIds).toEqual([p2.id]);
    expect(result.purchases.find((p) => p.id === p2.id)?.status).toBe("rejected");
    expect(result.purchases.find((p) => p.id === p1.id)?.status).toBe("completed");
    expect(result.ledger.some((row) => row.award_key === `purchase:${p2.command_id}`)).toBe(false);
  });

  it("late habit completion extends later streaks with a positive-only adjustment", () => {
    const habit: Habit = {
      id: HABIT, workspace_id: WS, created_at: TS, updated_at: TS, deleted_at: null, sync_version: "1",
      updated_by_device_id: "0193a4c0-9999-7000-8000-111111111111",
      project_id: null, title: "Зарядка", description_md: "", tag_ids: [], stat_id: null, difficulty: "easy",
      recurrence: { dtstart_local: "2026-12-09T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY", schedule_revision_id: REV },
      active_from: "2026-12-09", archived_at: null, shield_enabled: true,
    };
    const revision: ScheduleRevision = {
      id: REV, workspace_id: WS, owner_type: "habit", owner_id: HABIT,
      dtstart_local: "2026-12-09T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY",
      effective_from: "2026-12-09T08:00:00", created_at: TS, sync_version: "1",
    };
    const log = (id: string, day: string, sync: string): HabitLog => ({
      id, workspace_id: WS, created_at: `${day}T09:00:00.000Z`, updated_at: `${day}T09:00:00.000Z`, deleted_at: null,
      sync_version: sync, updated_by_device_id: "0193a4c0-9999-7000-8000-111111111111",
      habit_id: HABIT, schedule_revision_id: REV, occurrence_key: `${day}T08:00:00`,
      scheduled_local_at: `${day}T08:00:00`, status: "completed",
      completed_at: `${day}T09:00:00.000Z`, shield_purchase_id: null,
    });
    const comp = (id: string, day: string, sync: string): ActivityCompletion => ({
      id, workspace_id: WS, subject_type: "habit_occurrence",
      subject_key: `habit:${HABIT}:${REV}:${day}T08:00:00`, completed_at: `${day}T09:00:00.000Z`,
      difficulty_snapshot: "easy", priority_snapshot: "medium", effective_deadline_snapshot: null,
      stat_id_snapshot: null, formula_version: "rpg-v1", command_id: id, created_at: `${day}T09:00:00.000Z`, sync_version: sync,
    });
    const baseLedger = (id: string, c: ActivityCompletion, gold: number, sync: string): Ledger => ({
      id, workspace_id: WS, award_key: `${c.subject_key}:base`, event_type: "completion", source_id: c.id,
      xp_delta: 15, gold_delta: gold, stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
      calculation_snapshot: {
        kind: "habit_base", difficulty: "easy", streak_count: 1, streak_multiplier_percent: 100,
        base_gold: 5, xp_awarded: 15, gold_awarded: gold,
      },
      created_at: c.completed_at, sync_version: sync,
    });
    // Ours knows only day 2 (streak counted as 1 -> paid 5). Theirs has day 1,
    // which retroactively makes day 2 streak 2... with easy base 5 both pay 5,
    // so use day 3 on ours: without day1/day2 its paid streak was 1 (5G);
    // merged series 1,2,3 -> day3 streak 3 -> desired round(5*1.05)=5 — still 5.
    // To make adjustment observable use medium habit instead via second habit:
    const medHabit: Habit = { ...habit, difficulty: "medium" };
    const medBase = (id: string, c: ActivityCompletion, gold: number, sync: string, streak: number): Ledger => ({
      ...baseLedger(id, c, gold, sync),
      calculation_snapshot: {
        kind: "habit_base", difficulty: "medium", streak_count: streak,
        streak_multiplier_percent: streak >= 3 ? 105 : 100, base_gold: 10, xp_awarded: 30, gold_awarded: gold,
      },
    });
    const c1 = comp("0193a4f2-7c41-7b20-9a10-4f21c088e611", "2026-12-09", "2");
    const c2 = comp("0193a4f2-7c41-7b20-9a10-4f21c088e612", "2026-12-10", "3");
    const c3 = comp("0193a4f2-7c41-7b20-9a10-4f21c088e613", "2026-12-11", "4");
    const ours = side({
      completions: [c3],
      ledger: [medBase("0193a4f2-7c41-7b20-9a10-4f21c088e721", c3, 10, "4", 1)],
      habitLogs: [log("0193a4f2-7c41-7b20-9a10-4f21c088e813", "2026-12-11", "4")],
      scheduleRevisions: [revision],
    });
    const theirs = side({
      completions: [c1, c2],
      ledger: [
        medBase("0193a4f2-7c41-7b20-9a10-4f21c088e722", c1, 10, "2", 1),
        medBase("0193a4f2-7c41-7b20-9a10-4f21c088e723", c2, 10, "3", 2),
      ],
      habitLogs: [
        log("0193a4f2-7c41-7b20-9a10-4f21c088e811", "2026-12-09", "2"),
        log("0193a4f2-7c41-7b20-9a10-4f21c088e812", "2026-12-10", "3"),
      ],
      scheduleRevisions: [revision],
    });
    const result = reconcileLedgers(ours, theirs, [medHabit]);
    // Day3 recomputed streak = 3 -> desired gold round(10*1.05)=11, paid 10 -> +1 adjustment.
    expect(result.streakAdjustments).toHaveLength(1);
    expect(result.streakAdjustments[0]?.gold_delta).toBe(1);
    expect(result.streakAdjustments[0]?.award_key).toContain(":streak:");
    expect(uuidSchema.safeParse(result.streakAdjustments[0]?.id).success).toBe(true);
    expect(new Set(result.habitStreaks.map((row) => row.id)).size).toBe(result.habitStreaks.length);
    for (const row of result.habitStreaks) expect(uuidSchema.safeParse(row.id).success, row.id).toBe(true);
    const adjusted = result.habitStreaks.find((row) => row.occurrence_key === "2026-12-11T08:00:00");
    expect(adjusted?.successful_count).toBe(3);
    expect(adjusted?.calculation_revision).toBe(result.streakAdjustments[0]?.sync_version);
  });
});

describe("parseConflictMarkers", () => {
  it("splits ours/theirs and ignores the diff3 base section; returns null without markers", () => {
    const conflict = "head\n<<<<<<< HEAD\nours line\n||||||| base\nbase line\n=======\ntheirs line\n>>>>>>> origin/main\ntail\n";
    expect(parseConflictMarkers(conflict)).toEqual({ ours: "head\nours line\ntail\n", theirs: "head\ntheirs line\ntail\n" });
    expect(parseConflictMarkers("plain text\n")).toBeNull();
    expect(parseConflictMarkers("<<<<<<< HEAD\nunterminated\n")).toBeNull();
  });
});

describe("mergeMarkdownEntityThreeWay", () => {
  const baseEntity: VaultDomainEntity = {
    id: TASK, workspace_id: WS, created_at: TS, updated_at: TS, deleted_at: null, sync_version: "0",
    updated_by_device_id: "0193a4c0-9999-7000-8000-111111111111",
    project_id: null, section_id: null, parent_task_id: null,
    title: "Базовая", description_md: "base body\n", status: "open", priority: "medium", difficulty: "easy",
    tag_ids: [], stat_id: null, sort_key: "a0", scheduled_date: null, due_date: null, due_at: null,
    timezone: "Europe/Moscow", completed_at: null, recurrence: null, reward_mode: "normal",
  } as VaultDomainEntity;

  const text = (patch: Record<string, unknown>) => {
    const entity = { ...baseEntity, ...patch } as VaultDomainEntity;
    return serializeVaultDocument(entityToVaultDocument(entity));
  };

  it("auto-merges disjoint field groups (title ours, due_date theirs)", () => {
    const result = mergeMarkdownEntityThreeWay(
      text({}),
      text({ title: "Моя правка", updated_at: "2026-12-11T11:00:00.000Z" }),
      text({ due_date: "2026-12-20", updated_at: "2026-12-11T12:00:00.000Z" }),
    );
    expect(result.status).toBe("merged");
    if (result.status === "merged") {
      expect(result.content).toContain("Моя правка");
      expect(result.content).toContain("2026-12-20");
      expect(result.mergedGroups.some((g) => g.includes("due_date"))).toBe(true);
    }
  });

  it("conflicts when both sides change the body differently", () => {
    const result = mergeMarkdownEntityThreeWay(
      text({}),
      text({ description_md: "мой текст\n" }),
      text({ description_md: "чужой текст\n" }),
    );
    expect(result.status).toBe("conflict");
    if (result.status === "conflict") {
      expect(result.groups).toContain("title+body");
    }
  });

  it("conflicts on same-group title edits but merges checklist-preserving body from one side", () => {
    const conflict = mergeMarkdownEntityThreeWay(text({}), text({ title: "A" }), text({ title: "B" }));
    expect(conflict.status).toBe("conflict");
    const merged = mergeMarkdownEntityThreeWay(
      text({}),
      text({ description_md: "- [x] готово\n" }),
      text({ priority: "high" }),
    );
    expect(merged.status).toBe("merged");
    if (merged.status === "merged") expect(merged.content).toContain("- [x] готово");
  });
});
