import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeWorkspace } from "../db/bootstrap";
import { LocalRegistry, WorkspaceDatabase } from "../db/database";
import { authoritativePurchaseSchema, inventoryPurchaseSchema, type LocalIdentity } from "../domain/contracts";
import type { Character } from "../domain/economy";
import { newId } from "../domain/ids";
import { purchaseView, validateShop } from "../domain/shop";
import { LocalCommands } from "./commands";
import { exportLocalBackup, readBackupTables, restoreLocalBackup } from "./backup";
import { validateRecurrenceGraph } from "../domain/recurrence-graph";import { validateBackup } from "../backup/format";
import type { AuthoritativePurchase, HabitLog, InventoryPurchase, Reward } from "../domain/contracts";

let db: WorkspaceDatabase;
let commands: LocalCommands;
let device: string;
let now: number;
beforeEach(async () => {
  db = new WorkspaceDatabase(`local:${newId()}`); device = newId(); now = Date.parse("2026-11-25T12:00:00Z");
  await initializeWorkspace(db, device); commands = new LocalCommands(db, device, () => now);
});
afterEach(async () => { await db.delete(); });

const base = () => ({ workspace_id: db.workspaceId, created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(), deleted_at: null, sync_version: "0", updated_by_device_id: device });

async function seedGold(gold: number) {
  const character: Character = { ...base(), id: newId(), display_name: "Character", xp_total: 0, gold_balance: gold };
  await db.characters.put(character);
}

async function seedPurchase(reward: Reward, overrides: Partial<AuthoritativePurchase> = {}): Promise<AuthoritativePurchase> {
  const purchase = authoritativePurchaseSchema.parse({
    ...base(), id: newId(), reward_id: reward.id, reward_title_snapshot: reward.title, reward_kind_snapshot: reward.kind,
    unit_price_gold: reward.price_gold, quantity: 1, total_price_gold: reward.price_gold, remaining_quantity: 1,
    status: "completed", purchased_at: new Date(now).toISOString(), redeemed_at: null, command_id: newId(), ...overrides,
  });
  await db.authoritative_purchases.add(purchase);
  return purchase;
}

const rule = { dtstart_local: "2026-11-20T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" };

describe("3.3 shop rewards and purchases", () => {
  it("creates, edits, disables and restores a reward with metadata only", async () => {
    const reward = await commands.createReward({ title: "Кофе", price_gold: 30, kind: "real_world", description: "Чашка" });
    expect(reward).toMatchObject({ title: "Кофе", price_gold: 30, kind: "real_world", enabled: true, deleted_at: null });
    const updated = await commands.updateReward(reward.id, { price_gold: 50, enabled: false });
    expect(updated).toMatchObject({ price_gold: 50, enabled: false });
    const disabled = await commands.updateReward(reward.id, { enabled: true });
    expect(disabled.enabled).toBe(true);
    await expect(commands.updateReward(reward.id, { title: "" })).rejects.toBeTruthy();
    const deleted = await commands.deleteReward(reward.id);
    expect(deleted.deleted_at).not.toBeNull();
    const restored = await commands.restoreReward(reward.id, { expected_deleted_at: deleted.deleted_at, tombstone_sync_version: deleted.sync_version });
    expect(restored.deleted_at).toBeNull();
  });

  it("spends only confirmed gold and creates a pending projection with a frozen command", async () => {
    const reward = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    await expect(commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 1 })).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    await seedGold(150);
    const purchaseId = newId();
    const purchase = await commands.purchaseReward(reward.id, { purchase_id: purchaseId, quantity: 1 });
    expect(purchase).toMatchObject({ id: purchaseId, reward_id: reward.id, reward_title_snapshot: "Щит", unit_price_gold: 100, total_price_gold: 100, remaining_quantity: 1, status: "pending", redeemed_at: null });
    expect(await db.characters.toArray()).toMatchObject([{ gold_balance: 150 }]);
    const queue = (await db.sync_queue.toArray()).find((entry) => entry.operation === "reward.purchase")!;
    expect(queue).toMatchObject({ entity_type: "reward", entity_id: reward.id, base_sync_version: reward.sync_version });
    expect(queue.payload).toMatchObject({ reward_id: reward.id, purchase_id: purchaseId, quantity: 1, economy_version: 1 });
    expect(purchase.command_id).toBe(queue.id);
    await expect(commands.purchaseReward(reward.id, { purchase_id: purchaseId, quantity: 1 })).rejects.toMatchObject({ code: "DUPLICATE_ID" });
    await expect(commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 101 })).rejects.toBeTruthy();
  });

  it("refuses to buy a disabled reward and keeps the price snapshot after edits", async () => {
    const reward = await commands.createReward({ title: "Фильм", price_gold: 40 });
    await seedGold(100);
    await commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 2 });
    const [purchase] = await db.inventory_purchases.toArray();
    expect(purchase).toMatchObject({ unit_price_gold: 40, total_price_gold: 80, quantity: 2, remaining_quantity: 2 });
    await commands.updateReward(reward.id, { price_gold: 90, enabled: false });
    expect((await db.inventory_purchases.toArray())[0]).toMatchObject({ unit_price_gold: 40, total_price_gold: 80 });
    await expect(commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 1 })).rejects.toMatchObject({ code: "REWARD_DISABLED" });
  });

  it("blocks deleting a reward that any purchase references", async () => {
    const reward = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    await seedGold(100);
    await commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 1 });
    await expect(commands.deleteReward(reward.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
    await expect(commands.updateReward(reward.id, { enabled: false })).resolves.toMatchObject({ enabled: false });
  });

  it("freezes only an expired occurrence with a confirmed shield unit and reserves pending freezes", async () => {
    const habit = await commands.createHabit({ title: "Зарядка", difficulty: "easy", active_from: "2026-11-20", recurrence: rule });
    const shield = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    const purchase = await seedPurchase(shield, { remaining_quantity: 1 });
    const key = "2026-11-20T08:00:00";
    const log = await commands.freezeHabitOccurrence(habit.id, key, purchase.id);
    expect(log).toMatchObject({ habit_id: habit.id, status: "frozen", completed_at: null, shield_purchase_id: purchase.id, occurrence_key: key });
    expect(await db.activity_completions.count()).toBe(0);
    expect(await db.occurrence_estimates.count()).toBe(0);
    const queue = (await db.sync_queue.toArray()).find((entry) => entry.operation === "habit.freeze")!;
    expect(queue.payload).toMatchObject({ habit_id: habit.id, log_id: log.id, schedule_revision_id: habit.recurrence.schedule_revision_id, shield_purchase_id: purchase.id, economy_version: 1 });
    // The single confirmed unit is now reserved by the pending freeze.
    await expect(commands.freezeHabitOccurrence(habit.id, "2026-11-21T08:00:00", purchase.id)).rejects.toMatchObject({ code: "NO_SHIELD" });
    await expect(commands.freezeHabitOccurrence(habit.id, key, purchase.id)).rejects.toMatchObject({ code: "OCCURRENCE_EXISTS" });
    await expect(commands.freezeHabitOccurrence(habit.id, "2026-11-27T08:00:00", purchase.id)).rejects.toMatchObject({ code: "FUTURE_OCCURRENCE" });
  });

  it("keeps a frozen log without a completion valid in the recurrence graph", async () => {
    const habit = await commands.createHabit({ title: "Зарядка", difficulty: "easy", active_from: "2026-11-20", recurrence: rule });
    const shield = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    const purchase = await seedPurchase(shield);
    await commands.freezeHabitOccurrence(habit.id, "2026-11-20T08:00:00", purchase.id);
    // A frozen occurrence has no activity_completion by design; the read graph
    // must still accept it while requiring owner/revision integrity.
    await expect(validateRecurrenceGraph(db, "read")).resolves.toBeUndefined();
  });

  it("rejects a pending purchase, a rejected purchase and a completed real-world reward as shield sources", async () => {
    const habit = await commands.createHabit({ title: "Бег", difficulty: "easy", active_from: "2026-11-20", recurrence: rule });
    const shield = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    await seedGold(100);
    const pending = await commands.purchaseReward(shield.id, { purchase_id: newId(), quantity: 1 });
    await expect(commands.freezeHabitOccurrence(habit.id, "2026-11-20T08:00:00", pending.id)).rejects.toMatchObject({ code: "NO_SHIELD" });
    const rejected = await seedPurchase(shield, { status: "rejected", remaining_quantity: 0 });
    await expect(commands.freezeHabitOccurrence(habit.id, "2026-11-20T08:00:00", rejected.id)).rejects.toMatchObject({ code: "NO_SHIELD" });
    const realWorld = await commands.createReward({ title: "Кофе", price_gold: 30 });
    const coffee = await seedPurchase(realWorld);
    await expect(commands.freezeHabitOccurrence(habit.id, "2026-11-20T08:00:00", coffee.id)).rejects.toMatchObject({ code: "NO_SHIELD" });
  });

  it("freezes a missed occurrence while keeping the confirmed streak untouched", async () => {    const habit = await commands.createHabit({ title: "Дневник", difficulty: "medium", active_from: "2026-11-20", recurrence: rule });
    now = Date.parse("2026-11-23T09:00:00Z");
    await commands.completeHabitOccurrence(habit.id, "2026-11-21T08:00:00");
    const shield = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    const purchase = await seedPurchase(shield);
    const log = await commands.freezeHabitOccurrence(habit.id, "2026-11-22T08:00:00", purchase.id);
    expect(log.status).toBe("frozen");
    expect((await db.occurrence_estimates.toArray()).length).toBe(1);
    const later = await commands.completeHabitOccurrence(habit.id, "2026-11-23T08:00:00");
    expect(later.status).toBe("completed");
    const estimate = (await db.occurrence_estimates.toArray()).find((entry) => entry.occurrence_key === "2026-11-23T08:00:00")!;
    // The frozen day preserves the streak without adding to it: the confirmed
    // occurrences on the 21st and 23rd continue the series (2). A missed day
    // instead would have reset the pending estimate to 1.
    expect(estimate.calculation_snapshot).toMatchObject({ kind: "habit_base", streak_count: 2 });
  });

  it("redeems a completed real-world purchase once and never a shield", async () => {
    const coffee = await commands.createReward({ title: "Кофе", price_gold: 30 });
    const purchase = await seedPurchase(coffee);
    await commands.redeemPurchase(purchase.id, "2026-11-25T12:30:00Z");
    const queue = (await db.sync_queue.toArray()).filter((entry) => entry.operation === "purchase.redeem");
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ entity_type: "inventory_purchase", entity_id: purchase.id, base_sync_version: purchase.sync_version });
    expect(queue[0]!.payload).toMatchObject({ purchase_id: purchase.id, redeemed_at: "2026-11-25T12:30:00Z", economy_version: 1 });
    await commands.redeemPurchase(purchase.id);
    expect((await db.sync_queue.toArray()).filter((entry) => entry.operation === "purchase.redeem")).toHaveLength(1);
    const shield = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    const shieldPurchase = await seedPurchase(shield);
    await expect(commands.redeemPurchase(shieldPurchase.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});

describe("3.3 shop projections", () => {
  const reward = (): Reward => entityReward();
  function entityReward(): Reward {
    return {
      ...base(), id: newId(), title: "Щит", description: "", price_gold: 100, kind: "shield", icon: "", sort_key: "a", enabled: true,
    };
  }
  function localPurchase(rewardId: string, commandId: string, id = newId()): InventoryPurchase {
    return inventoryPurchaseSchema.parse({ ...base(), id, reward_id: rewardId, reward_title_snapshot: "Щит", reward_kind_snapshot: "shield", unit_price_gold: 100, quantity: 1, total_price_gold: 100, remaining_quantity: 1, status: "pending", purchased_at: new Date(now).toISOString(), redeemed_at: null, command_id: commandId });
  }
  function remotePurchase(rewardId: string, commandId: string, overrides: Partial<AuthoritativePurchase> = {}): AuthoritativePurchase {
    return authoritativePurchaseSchema.parse({ ...base(), id: newId(), reward_id: rewardId, reward_title_snapshot: "Щит", reward_kind_snapshot: "shield", unit_price_gold: 100, quantity: 1, total_price_gold: 100, remaining_quantity: 1, status: "completed", purchased_at: new Date(now).toISOString(), redeemed_at: null, command_id: commandId, ...overrides });
  }
  function frozen(habitId: string, purchaseId: string): HabitLog {
    return {
      ...base(), id: newId(), habit_id: habitId, schedule_revision_id: newId(), occurrence_key: "2026-11-20T08:00:00", scheduled_local_at: "2026-11-20T08:00:00", status: "frozen", completed_at: null, shield_purchase_id: purchaseId,
    } as HabitLog;
  }

  it("lets the authoritative row win by command id", () => {
    const item = reward(), command = newId();
    const local = localPurchase(item.id, command);
    const remote = remotePurchase(item.id, command, { status: "rejected", remaining_quantity: 0 });
    const view = purchaseView([local], [remote]);
    expect(view).toHaveLength(1);
    expect(view[0]!.status).toBe("rejected");
  });

  it("validates shield accounting, frozen references and pending local rows", () => {
    const item = reward(), habit = newId(), localCommand = newId();
    const remote = remotePurchase(item.id, newId(), { remaining_quantity: 0, quantity: 1 });
    const logs = [frozen(habit, remote.id)];
    expect(() => validateShop([item], [], [remote], logs)).not.toThrow();
    expect(() => validateShop([item], [localPurchase(item.id, localCommand)], [remote], logs, [])).not.toThrow();
    // Remaining units must match accepted frozen logs exactly.
    expect(() => validateShop([item], [], [{ ...remote, remaining_quantity: 1 }], logs)).toThrow("SYNC_CONFLICT");
    // Frozen rows must reference a completed shield purchase.
    expect(() => validateShop([item], [], [{ ...remote, reward_kind_snapshot: "real_world" }], logs)).toThrow("SYNC_CONFLICT");
    // Local pending purchases always keep their pending status and reward.
    expect(() => validateShop([item], [{ ...localPurchase(item.id, localCommand), status: "completed" } as InventoryPurchase], [], [])).toThrow("SYNC_CONFLICT");
    expect(() => validateShop([item], [localPurchase(newId(), localCommand)], [], [])).toThrow("SYNC_CONFLICT");
  });
});

describe("3.3 backup format 6", () => {
  it("round-trips rewards and a pending purchase exactly", async () => {
    const reward = await commands.createReward({ title: "Щит", price_gold: 100, kind: "shield" });
    await seedGold(100);
    await commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 1 });
    // A pending purchase needs no character projection; remove the seed so the
    // backup contains only what the local-only economy actually wrote.
    await db.characters.clear();
    const identity: LocalIdentity = { slot: "active", workspace_id: db.workspaceId, device_id: device, created_at: new Date(now).toISOString() };
    const registry = new LocalRegistry(); await registry.workspaces.put(identity);
    const backup = validateBackup(await exportLocalBackup(db, identity));
    expect(backup.format_version).toBe(6);
    expect(backup.tables.rewards).toHaveLength(1);
    expect(backup.tables.inventory_purchases).toHaveLength(1);
    const before = JSON.stringify(await readBackupTables(db));
    await db.delete(); db = new WorkspaceDatabase(identity.workspace_id);
    await restoreLocalBackup(backup, identity);
    expect(JSON.stringify(await readBackupTables(db))).toBe(before);
    await restoreLocalBackup(backup, identity);
    expect(JSON.stringify(await readBackupTables(db))).toBe(before);
    registry.close();
  });

  it("rejects format6 files whose purchase breaks snapshot/command linkage", async () => {
    const reward = await commands.createReward({ title: "Кофе", price_gold: 30 });
    await seedGold(30);
    await commands.purchaseReward(reward.id, { purchase_id: newId(), quantity: 1 });
    await db.characters.clear();
    const identity: LocalIdentity = { slot: "active", workspace_id: db.workspaceId, device_id: device, created_at: new Date(now).toISOString() };
    const backup = await exportLocalBackup(db, identity);
    const wrongTotal = structuredClone(backup) as typeof backup;
    wrongTotal.tables.inventory_purchases![0]!.total_price_gold = 31;
    expect(() => validateBackup(wrongTotal)).toThrow();
    const wrongReward = structuredClone(backup) as typeof backup;
    wrongReward.tables.inventory_purchases![0]!.reward_id = newId();
    expect(() => validateBackup(wrongReward)).toThrow("SYNC_CONFLICT");
    const wrongQuantity = structuredClone(backup) as typeof backup;
    wrongQuantity.tables.inventory_purchases![0]!.quantity = 2;
    expect(() => validateBackup(wrongQuantity)).toThrow();
    expect(validateBackup(backup).format_version).toBe(6);
  });

  it("keeps formats 1–5 exact and rejects shop rows in older files", async () => {
    // A real format-5 snapshot carries the recurrence group; without any shop
    // row the shop tables stay absent and the file remains a valid format 5.
    await commands.createHabit({ title: "Бег", difficulty: "easy", active_from: "2026-11-20", recurrence: rule });
    const tables = await readBackupTables(db);
    const identity = { slot: "active" as const, workspace_id: db.workspaceId, device_id: device, created_at: new Date(now).toISOString() };
    const legacy = { format: "questlog-local-backup", format_version: 5, schema_version: 2, created_at: new Date().toISOString(), identity, tables: { ...tables, rewards: undefined, inventory_purchases: undefined, authoritative_purchases: undefined } };
    expect(validateBackup(legacy).format_version).toBe(5);
    const reward = { ...base(), id: newId(), title: "Кофе", description: "", price_gold: 30, kind: "real_world" as const, icon: "", sort_key: "a", enabled: true };
    expect(() => validateBackup({ ...legacy, tables: { ...legacy.tables, rewards: [reward] } })).toThrow("BACKUP_UNSUPPORTED");
    expect(() => validateBackup({ ...legacy, format_version: 6 })).toThrow("BACKUP_UNSUPPORTED");
  });
});
