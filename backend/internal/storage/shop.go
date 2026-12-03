package storage

import (
	"time"

	"questlog/backend/internal/recurrence"
	"questlog/backend/internal/rpg"
	p "questlog/backend/internal/syncprotocol"
)

func payloadString(m p.Mutation, key string) string {
	value, _ := m.Payload[key].(string)
	return value
}

// prepareRewardEconomy handles reward.purchase. The price, title and kind always
// come from the authoritative reward row; the client only chooses quantity.
func prepareRewardEconomy(data dataset, m p.Mutation, ws, device, revision string, now time.Time) ([]affected, []p.Change, string, syncError, error) {
	if p.ValidatePayload(m, ws) != nil {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	if m.Operation != "reward.purchase" {
		return nil, nil, "rejected", "OPERATION_NOT_SUPPORTED", nil
	}
	reward, code := ref(data, "reward", m.EntityID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if reward["enabled"] != true {
		return nil, nil, "rejected", "REWARD_DISABLED", nil
	}
	base, err := p.Revision(m.Base)
	if err != nil {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	currentRevision, _ := p.Revision(p.String(reward, "sync_version"))
	if base > currentRevision {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	quantity := integerSnapshot(m.Payload["quantity"])
	unit := integerSnapshot(reward["price_gold"])
	if quantity < 1 || quantity > 100 || unit < 1 || unit > rpg.MaxTotal/quantity {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	total := unit * quantity
	purchaseID := payloadString(m, "purchase_id")
	if data["inventory_purchase"][purchaseID] != nil {
		return nil, nil, "rejected", "PURCHASE_ID_CONFLICT", nil
	}
	character, err := economyCharacter(data, now, ws)
	if err != nil {
		return nil, nil, "", "", err
	}
	balance := integerSnapshot(character["gold_balance"])
	if balance < total {
		return nil, nil, "rejected", "INSUFFICIENT_FUNDS", nil
	}
	character["gold_balance"] = balance - total
	character["updated_at"], character["updated_by_device_id"], character["sync_version"] = now.Format(time.RFC3339Nano), device, revision
	purchasedAt := now
	if raw := payloadString(m, "completed_at"); raw != "" {
		parsed, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			return nil, nil, "rejected", "INVALID_ENTITY", nil
		}
		if parsed.After(now) {
			parsed = now
		}
		purchasedAt = parsed
	}
	purchase := p.Entity{
		"id": purchaseID, "workspace_id": ws, "created_at": now.Format(time.RFC3339Nano), "updated_at": now.Format(time.RFC3339Nano),
		"deleted_at": nil, "sync_version": revision, "updated_by_device_id": device,
		"reward_id": m.EntityID, "reward_title_snapshot": reward["title"], "reward_kind_snapshot": reward["kind"],
		"unit_price_gold": unit, "quantity": quantity, "total_price_gold": total, "remaining_quantity": quantity,
		"status": "completed", "purchased_at": purchasedAt.UTC().Format(time.RFC3339Nano), "redeemed_at": nil, "command_id": m.ID,
	}
	ledgerID, err := serverUUID(now)
	if err != nil {
		return nil, nil, "", "", err
	}
	ledger := p.Entity{
		"id": ledgerID, "workspace_id": ws, "award_key": "purchase:" + m.ID, "event_type": "purchase", "source_id": purchaseID,
		"xp_delta": int64(0), "gold_delta": -total, "stat_id": nil, "stat_xp_delta": int64(0), "formula_version": "rpg-v1",
		"calculation_snapshot": map[string]any{"kind": "purchase", "unit_price_gold": unit, "quantity": quantity, "total_price_gold": total, "remaining_quantity": quantity},
		"created_at":           now.Format(time.RFC3339Nano), "sync_version": revision,
	}
	data["inventory_purchase"][purchaseID] = purchase
	changes := []affected{{"inventory_purchase", purchaseID, nil}}
	rewards := []p.Change{
		{Kind: "economy_ledger", ID: ledgerID, Payload: ledger},
		{Kind: "character", ID: p.String(character, "id"), Payload: character},
	}
	return changes, rewards, "applied", "", nil
}

// preparePurchaseEconomy handles purchase.redeem. Redemption never touches the
// ledger or the confirmed balance and only applies to real-world rewards.
func preparePurchaseEconomy(data dataset, m p.Mutation, ws, device, revision string, now time.Time) ([]affected, []p.Change, string, syncError, error) {
	if p.ValidatePayload(m, ws) != nil {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	if m.Operation != "purchase.redeem" {
		return nil, nil, "rejected", "OPERATION_NOT_SUPPORTED", nil
	}
	purchase, code := ref(data, "inventory_purchase", m.EntityID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	base, err := p.Revision(m.Base)
	if err != nil {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	currentRevision, _ := p.Revision(p.String(purchase, "sync_version"))
	if base > currentRevision {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	if purchase["reward_kind_snapshot"] != "real_world" || purchase["status"] != "completed" {
		return nil, nil, "rejected", "INVALID_STATE", nil
	}
	if purchase["redeemed_at"] != nil {
		// Idempotent repeat: keep the row and record a no-op revision so Pull never
		// receives an empty transaction.
		return []affected{{"inventory_purchase", m.EntityID, nil}}, nil, "applied", "", nil
	}
	redeemed, err := time.Parse(time.RFC3339Nano, payloadString(m, "redeemed_at"))
	if err != nil {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	next := p.Clone(purchase)
	next["redeemed_at"] = redeemed.UTC().Format(time.RFC3339Nano)
	data["inventory_purchase"][m.EntityID] = next
	return []affected{{"inventory_purchase", m.EntityID, nil}}, nil, "applied", "", nil
}

// prepareHabitFreeze consumes exactly one completed shield purchase for an
// expired occurrence. It creates an immutable frozen log without history, XP or
// gold, and preserves the chronological streak without increasing it.
func prepareHabitFreeze(data dataset, m p.Mutation, ws, device, revision string, now time.Time) ([]affected, []p.Change, string, syncError, error) {
	if p.ValidatePayload(m, ws) != nil {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	if m.Operation != "habit.freeze" {
		return nil, nil, "rejected", "OPERATION_NOT_SUPPORTED", nil
	}
	habit, code := ref(data, "habit", m.EntityID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if habit["archived_at"] != nil {
		return nil, nil, "rejected", "ARCHIVED_HABIT", nil
	}
	base, err := p.Revision(m.Base)
	if err != nil {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	currentRevision, _ := p.Revision(p.String(habit, "sync_version"))
	if base > currentRevision {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	if code = validateReferences(data, "habit", habit, true); code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	revisionID := payloadString(m, "schedule_revision_id")
	key := payloadString(m, "occurrence_key")
	rule, revisionEntity, code := ownerRevision(data, "habit", m.EntityID, revisionID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if key < p.String(revisionEntity, "effective_from") {
		return nil, nil, "rejected", "INVALID_OCCURRENCE", nil
	}
	occurrence, err := recurrence.ValidateOccurrence(rule, key)
	if err != nil || !revisionCovers(data, "habit", m.EntityID, revisionID, key) {
		return nil, nil, "rejected", "INVALID_OCCURRENCE", nil
	}
	occurrenceAt, _ := time.Parse(time.RFC3339Nano, occurrence.ScheduledAt)
	if occurrenceAt.After(now) {
		return nil, nil, "rejected", "FUTURE_OCCURRENCE", nil
	}
	subject := habitSubject(m.EntityID, revisionID, key)
	logID := payloadString(m, "log_id")
	if habitStreakLogExists(data, m.EntityID, revisionID, key) || data["habit_log"][logID] != nil || historyBySubject(data, subject) != nil {
		return nil, nil, "rejected", "LOG_EXISTS", nil
	}
	shieldID := payloadString(m, "shield_purchase_id")
	purchase, code := ref(data, "inventory_purchase", shieldID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if purchase["reward_kind_snapshot"] != "shield" || purchase["status"] != "completed" {
		return nil, nil, "rejected", "INVALID_STATE", nil
	}
	remaining := integerSnapshot(purchase["remaining_quantity"])
	if remaining < 1 {
		return nil, nil, "rejected", "NO_SHIELD", nil
	}
	logEntity := p.Entity{
		"id": logID, "workspace_id": ws, "created_at": now.Format(time.RFC3339Nano), "updated_at": now.Format(time.RFC3339Nano),
		"deleted_at": nil, "sync_version": revision, "updated_by_device_id": device,
		"habit_id": m.EntityID, "schedule_revision_id": revisionID, "occurrence_key": key,
		"scheduled_local_at": key, "status": "frozen", "completed_at": nil, "shield_purchase_id": shieldID,
	}
	next := p.Clone(purchase)
	next["remaining_quantity"] = remaining - 1
	data["habit_log"][logID] = logEntity
	data["inventory_purchase"][shieldID] = next
	changes := []affected{{"habit_log", logID, nil}, {"inventory_purchase", shieldID, nil}}
	return changes, nil, "applied", "", nil
}
