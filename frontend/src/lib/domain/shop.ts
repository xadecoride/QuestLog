import type { AuthoritativePurchase, HabitLog, InventoryPurchase, Reward } from "./contracts";

// A local row is an unconfirmed purchase projection. The authoritative row with
// the same command id supersedes it once the server commits; status then comes
// from the server, never from the optimistic row.
export function purchaseView(local: InventoryPurchase[], authoritative: AuthoritativePurchase[]): InventoryPurchase[] {
  const merged = new Map<string, InventoryPurchase>(local.map((purchase) => [purchase.command_id, purchase]));
  for (const purchase of authoritative) merged.set(purchase.command_id, purchase);
  return [...merged.values()].sort((a, b) => a.purchased_at < b.purchased_at ? 1 : a.purchased_at > b.purchased_at ? -1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Confirmed shop invariants. Purchases and rewards are command projections, so
// the checked snapshot must prove price/kind linkage, unique command identity,
// shield budget accounting and frozen-log references. Corruption rolls back the
// whole pull instead of being repaired or discarded in place.
export function validateShop(rewards: Reward[], local: InventoryPurchase[], authoritative: AuthoritativePurchase[], frozenLogs: HabitLog[], pendingLogs: HabitLog[] = []): void {
  const rewardIds = new Set(rewards.map((reward) => reward.id));
  if (rewardIds.size !== rewards.length) throw new Error("SYNC_CONFLICT");
  const localIds = new Set(local.map((purchase) => purchase.id)), localCommands = new Set(local.map((purchase) => purchase.command_id));
  if (localIds.size !== local.length || localCommands.size !== local.length) throw new Error("SYNC_CONFLICT");
  const remoteIds = new Set(authoritative.map((purchase) => purchase.id)), remoteCommands = new Set(authoritative.map((purchase) => purchase.command_id));
  if (remoteIds.size !== authoritative.length || remoteCommands.size !== authoritative.length) throw new Error("SYNC_CONFLICT");
  const remoteById = new Map(authoritative.map((purchase) => [purchase.id, purchase]));
  for (const purchase of local) {
    if (purchase.status !== "pending" || !rewardIds.has(purchase.reward_id)) throw new Error("SYNC_CONFLICT");
    const twin = remoteById.get(purchase.id);
    if (twin && twin.command_id !== purchase.command_id) throw new Error("SYNC_CONFLICT");
  }
  const frozenCount = new Map<string, number>();
  for (const log of frozenLogs) {
    if (log.status !== "frozen") continue;
    const purchase = log.shield_purchase_id ? remoteById.get(log.shield_purchase_id) : undefined;
    if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "shield") throw new Error("SYNC_CONFLICT");
    frozenCount.set(purchase.id, (frozenCount.get(purchase.id) ?? 0) + 1);
  }
  // Local frozen rows are still awaiting a receipt; they may only point at a
  // completed shield purchase and never double count a confirmed twin.
  for (const log of pendingLogs) {
    if (log.status !== "frozen" || frozenLogs.some((confirmed) => confirmed.id === log.id)) continue;
    const purchase = log.shield_purchase_id ? remoteById.get(log.shield_purchase_id) : undefined;
    if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "shield") throw new Error("SYNC_CONFLICT");
  }
  for (const purchase of authoritative) {
    if (!rewardIds.has(purchase.reward_id)) throw new Error("SYNC_CONFLICT");
    if (purchase.status === "completed" && purchase.reward_kind_snapshot === "shield") {
      // Every consumed shield unit has exactly one accepted frozen log.
      if (purchase.quantity - purchase.remaining_quantity !== (frozenCount.get(purchase.id) ?? 0)) throw new Error("SYNC_CONFLICT");
    } else if (purchase.remaining_quantity !== purchase.quantity) throw new Error("SYNC_CONFLICT");
  }
}
