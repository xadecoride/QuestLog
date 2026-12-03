package storage

import (
	"context"
	"testing"

	p "questlog/backend/internal/syncprotocol"
)

func rewardMutation(root p.Mutation, n int, kind string, price int64) p.Mutation {
	return createKind(root, n, "reward", map[string]any{
		"title": "Награда", "description": "", "price_gold": price, "kind": kind, "icon": "", "sort_key": "V", "enabled": true,
	})
}

func purchaseMutation(root p.Mutation, n int, rewardID string, quantity int64, purchaseID string) p.Mutation {
	m := editMutation(root, n, "1", nil)
	m.Operation, m.Kind, m.EntityID = "reward.purchase", "reward", rewardID
	m.Payload = map[string]any{
		"reward_id": rewardID, "purchase_id": purchaseID, "quantity": quantity,
		"economy_version": int64(1), "completed_at": "2026-11-25T12:00:00Z",
	}
	return m
}

func freezeMutation(root p.Mutation, n int, habitID, revisionID, key, logID, shieldID string) p.Mutation {
	m := editMutation(root, n, "1", nil)
	m.Operation, m.Kind, m.EntityID = "habit.freeze", "habit", habitID
	m.Payload = map[string]any{
		"habit_id": habitID, "log_id": logID, "occurrence_key": key, "schedule_revision_id": revisionID,
		"scheduled_local_at": key, "shield_purchase_id": shieldID, "economy_version": int64(1),
	}
	return m
}

func redeemMutation(root p.Mutation, n int, purchaseID string) p.Mutation {
	m := editMutation(root, n, "1", nil)
	m.Operation, m.Kind, m.EntityID = "purchase.redeem", "inventory_purchase", purchaseID
	m.Payload = map[string]any{"purchase_id": purchaseID, "redeemed_at": "2026-11-25T12:00:00Z", "economy_version": int64(1)}
	return m
}

func shopPurchaseCount(t *testing.T, s SyncStore, ws string) int {
	t.Helper()
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM inventory_purchases WHERE workspace_id=?", ws).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestShopPurchaseFreezeAndRedeem(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	mustApply(t, pushOne(t, s, id, root))
	ctx := context.Background()

	shield := rewardMutation(root, 40000, "shield", 5)
	shieldReward := shield.EntityID
	mustApply(t, pushOne(t, s, id, shield))
	// medium/medium, no deadline: round(30*1.05) = 32 XP, round(10*1.05) = 11 G.
	mustApply(t, pushOne(t, s, id, statusMutation(root, 40010, "task.complete", "1", "normal")))

	purchaseID := mutationID(40020)
	buy := purchaseMutation(root, 40020, shieldReward, 1, purchaseID)
	first := pushOne(t, s, id, buy)
	mustApply(t, first)
	if retry := pushOne(t, s, id, buy); retry.Status != "duplicate" || retry.Revision != first.Revision {
		t.Fatal("purchase retry changed", retry)
	}
	if shopPurchaseCount(t, s, id.WorkspaceID) != 1 {
		t.Fatal("duplicate purchase row")
	}
	// A different command reusing the same client purchase id may not spend again.
	if r := pushOne(t, s, id, purchaseMutation(root, 40021, shieldReward, 1, purchaseID)); r.Code == nil || *r.Code != "PURCHASE_ID_CONFLICT" {
		t.Fatal("duplicate purchase id accepted", r)
	}
	// 11 - 5 = 6 confirmed gold; quantity 2 costs 10.
	if r := pushOne(t, s, id, purchaseMutation(root, 40022, shieldReward, 2, mutationID(40023))); r.Code == nil || *r.Code != "INSUFFICIENT_FUNDS" {
		t.Fatal("insufficient funds accepted", r)
	}
	var gold int64
	if err := s.DB.QueryRow("SELECT gold_balance FROM characters WHERE workspace_id=?", id.WorkspaceID).Scan(&gold); err != nil || gold != 6 {
		t.Fatal("balance after purchase", gold, err)
	}
	var title, kind string
	var unit, quantity, remaining int64
	if err := s.DB.QueryRow("SELECT reward_title_snapshot,reward_kind_snapshot,unit_price_gold,quantity,remaining_quantity FROM inventory_purchases WHERE workspace_id=? AND id=?", id.WorkspaceID, purchaseID).Scan(&title, &kind, &unit, &quantity, &remaining); err != nil || title != "Награда" || kind != "shield" || unit != 5 || quantity != 1 || remaining != 1 {
		t.Fatal("purchase snapshot", title, kind, unit, quantity, remaining, err)
	}

	// Freezing an expired habit occurrence consumes that shield unit only.
	habitID, revisionID := mutationID(40030), mutationID(40031)
	rule := map[string]any{"dtstart_local": "2026-11-20T07:30:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": revisionID}
	create := habitMutation(root, 40030, "0")
	create.Operation, create.EntityID = "entity.create", habitID
	create.Payload = map[string]any{
		"entity":            habitEntity(id.WorkspaceID, root.Stamp.Device, habitID, "Зарядка", rule),
		"schedule_revision": scheduleRevision(id.WorkspaceID, "habit", habitID, revisionID, "UTC", "FREQ=DAILY", "2026-11-20T07:30:00"),
	}
	mustApply(t, pushOne(t, s, id, create))
	key := "2026-11-20T07:30:00"
	freeze := freezeMutation(root, 40040, habitID, revisionID, key, mutationID(40041), purchaseID)
	mustApply(t, pushOne(t, s, id, freeze))
	var status string
	var shieldRef any
	var completed any
	if err := s.DB.QueryRow("SELECT status,shield_purchase_id,completed_at FROM habit_logs WHERE workspace_id=? AND id=?", id.WorkspaceID, mutationID(40041)).Scan(&status, &shieldRef, &completed); err != nil || status != "frozen" || shieldRef != purchaseID || completed != nil {
		t.Fatal("frozen log", status, shieldRef, completed, err)
	}
	if err := s.DB.QueryRow("SELECT remaining_quantity FROM inventory_purchases WHERE workspace_id=? AND id=?", id.WorkspaceID, purchaseID).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatal("shield not consumed", remaining, err)
	}
	if shopPurchaseCount(t, s, id.WorkspaceID) != 1 || ledgerCount(t, s, id.WorkspaceID) != 2 {
		t.Fatal("freeze created purchase or award")
	}
	// No shield units remain, and a shield purchase cannot be redeemed.
	if r := pushOne(t, s, id, freezeMutation(root, 40050, habitID, revisionID, "2026-11-21T07:30:00", mutationID(40051), purchaseID)); r.Code == nil || *r.Code != "NO_SHIELD" {
		t.Fatal("empty shield reused", r)
	}
	if r := pushOne(t, s, id, redeemMutation(root, 40060, purchaseID)); r.Code == nil || *r.Code != "INVALID_STATE" {
		t.Fatal("shield redeemed", r)
	}

	// A real-world reward can be redeemed exactly once; repeats are no-ops.
	real := rewardMutation(root, 40070, "real_world", 1)
	realReward := real.EntityID
	mustApply(t, pushOne(t, s, id, real))
	realPurchase := mutationID(40080)
	mustApply(t, pushOne(t, s, id, purchaseMutation(root, 40080, realReward, 1, realPurchase)))
	if r := pushOne(t, s, id, redeemMutation(root, 40090, realPurchase)); r.Code != nil {
		t.Fatal(r)
	}
	before := ledgerCount(t, s, id.WorkspaceID)
	if r := pushOne(t, s, id, redeemMutation(root, 40091, realPurchase)); r.Code != nil || ledgerCount(t, s, id.WorkspaceID) != before {
		t.Fatal("repeat redeem charged ledger", r)
	}
	var redeemed string
	if err := s.DB.QueryRow("SELECT redeemed_at FROM inventory_purchases WHERE workspace_id=? AND id=?", id.WorkspaceID, realPurchase).Scan(&redeemed); err != nil || redeemed == "" {
		t.Fatal("redeemed_at", redeemed, err)
	}
	// The character projection is exactly the signed ledger sum.
	xp, gold, err := LedgerTotals(ctx, s.DB, id.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	var characterGold int64
	s.DB.QueryRow("SELECT gold_balance FROM characters WHERE workspace_id=?", id.WorkspaceID).Scan(&characterGold)
	if xp != 32 || gold != 5 || characterGold != gold || gold < 0 {
		t.Fatal("ledger totals", xp, gold, characterGold)
	}

	// A reward with purchases cannot be deleted; disabling is the supported path.
	del := editMutation(root, 40100, "2", nil)
	del.Operation, del.Kind, del.EntityID = "entity.delete", "reward", shieldReward
	del.Payload = map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	if r := pushOne(t, s, id, del); r.Code == nil || *r.Code != "HAS_REFERENCES" {
		t.Fatal("purchased reward deleted", r)
	}
	disable := editMutation(root, 40110, "2", map[string]any{"enabled": false})
	disable.Kind, disable.EntityID = "reward", shieldReward
	mustApply(t, pushOne(t, s, id, disable))
	if r := pushOne(t, s, id, purchaseMutation(root, 40120, shieldReward, 1, mutationID(40121))); r.Code == nil || *r.Code != "REWARD_DISABLED" {
		t.Fatal("disabled reward purchased", r)
	}
}

func TestShopFreezeRequiresExpiredOccurrenceAndActiveHabit(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	mustApply(t, pushOne(t, s, id, root))
	shield := rewardMutation(root, 41000, "shield", 1)
	mustApply(t, pushOne(t, s, id, shield))
	mustApply(t, pushOne(t, s, id, statusMutation(root, 41010, "task.complete", "1", "normal")))
	purchaseID := mutationID(41020)
	mustApply(t, pushOne(t, s, id, purchaseMutation(root, 41020, shield.EntityID, 1, purchaseID)))

	habitID, revisionID := mutationID(41030), mutationID(41031)
	rule := map[string]any{"dtstart_local": "2026-11-20T07:30:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": revisionID}
	create := habitMutation(root, 41030, "0")
	create.Operation, create.EntityID = "entity.create", habitID
	create.Payload = map[string]any{
		"entity":            habitEntity(id.WorkspaceID, root.Stamp.Device, habitID, "Зарядка", rule),
		"schedule_revision": scheduleRevision(id.WorkspaceID, "habit", habitID, revisionID, "UTC", "FREQ=DAILY", "2026-11-20T07:30:00"),
	}
	mustApply(t, pushOne(t, s, id, create))

	// Future and non-scheduled occurrences cannot be frozen.
	if r := pushOne(t, s, id, freezeMutation(root, 41040, habitID, revisionID, "2026-11-26T07:30:00", mutationID(41041), purchaseID)); r.Code == nil || *r.Code != "FUTURE_OCCURRENCE" {
		t.Fatal("future freeze", r)
	}
	if r := pushOne(t, s, id, freezeMutation(root, 41050, habitID, revisionID, "2026-11-20T08:30:00", mutationID(41051), purchaseID)); r.Code == nil || *r.Code != "INVALID_OCCURRENCE" {
		t.Fatal("non-scheduled freeze", r)
	}
	// Archiving hides the habit from freeze as well as completion.
	archive := habitMutation(root, 41060, "1")
	archive.Operation, archive.EntityID = "entity.patch", habitID
	archive.Payload = map[string]any{"patch": map[string]any{"archived_at": "2026-11-25T12:00:00Z"}}
	mustApply(t, pushOne(t, s, id, archive))
	if r := pushOne(t, s, id, freezeMutation(root, 41070, habitID, revisionID, "2026-11-20T07:30:00", mutationID(41071), purchaseID)); r.Code == nil || *r.Code != "ARCHIVED_HABIT" {
		t.Fatal("archived freeze", r)
	}
	// No partial effect from any rejected command.
	var logs int
	var remaining int64
	s.DB.QueryRow("SELECT count(*) FROM habit_logs WHERE workspace_id=?", id.WorkspaceID).Scan(&logs)
	s.DB.QueryRow("SELECT remaining_quantity FROM inventory_purchases WHERE workspace_id=? AND id=?", id.WorkspaceID, purchaseID).Scan(&remaining)
	if logs != 0 || remaining != 1 {
		t.Fatal("rejected freeze wrote data", logs, remaining)
	}
}

func TestShopPullSnapshotAndStoredPurchaseValidation(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	mustApply(t, pushOne(t, s, id, root))
	shield := rewardMutation(root, 42000, "shield", 1)
	mustApply(t, pushOne(t, s, id, shield))
	mustApply(t, pushOne(t, s, id, statusMutation(root, 42010, "task.complete", "1", "normal")))
	purchaseID := mutationID(42020)
	mustApply(t, pushOne(t, s, id, purchaseMutation(root, 42020, shield.EntityID, 1, purchaseID)))
	ctx := context.Background()

	page, err := s.Pull(ctx, id, request.Device, 0, 100)
	if err != nil {
		t.Fatalf("pull device=%q err=%v", request.Device, err)
	}
	seen := map[string]bool{}
	var purchaseChange, ledgerChange *p.Change
	for i := range page.Transactions {
		for j := range page.Transactions[i].Changes {
			change := &page.Transactions[i].Changes[j]
			seen[change.Kind+":"+change.ID] = true
			switch change.Kind {
			case "inventory_purchase":
				purchaseChange = change
			case "economy_ledger":
				ledgerChange = change
			}
		}
	}
	if !seen["reward:"+shield.EntityID] || purchaseChange == nil || ledgerChange == nil {
		t.Fatal("pull omitted shop entities", seen)
	}
	if purchaseChange.Payload["command_id"] != purchaseMutation(root, 42020, shield.EntityID, 1, purchaseID).ID ||
		integerSnapshot(purchaseChange.Payload["total_price_gold"]) != 1 || purchaseChange.Payload["reward_kind_snapshot"] != "shield" {
		t.Fatal("purchase wire entity", purchaseChange.Payload)
	}
	if ledgerChange.Payload["event_type"] != "purchase" || integerSnapshot(ledgerChange.Payload["gold_delta"]) != -1 ||
		integerSnapshot(ledgerChange.Payload["xp_delta"]) != 0 || purchaseChange.Payload["id"] != ledgerChange.Payload["source_id"] {
		t.Fatal("purchase ledger wire entity", ledgerChange.Payload)
	}
	// A completion award may not carry negative gold; only purchase rows can.
	bad := p.Clone(ledgerChange.Payload)
	bad["event_type"] = "completion"
	if p.ValidateEntity("economy_ledger", bad) == nil {
		t.Fatal("negative completion award accepted")
	}
	bad = p.Clone(ledgerChange.Payload)
	bad["award_key"] = "task:" + mutationID(42999)
	if p.ValidateEntity("economy_ledger", bad) == nil {
		t.Fatal("non-purchase award key accepted")
	}

	snap, err := s.Snapshot(ctx, id, request.Device)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, change := range snap.Changes {
		kinds[change.Kind] = true
	}
	if !kinds["reward"] || !kinds["inventory_purchase"] || !kinds["economy_ledger"] {
		t.Fatal("snapshot omitted shop entities", kinds)
	}
	// Removing the immutable purchase ledger must fail the whole read, never
	// silently repair or drop the confirmed purchase.
	mustExec(t, s.DB, "DROP TRIGGER ledger_no_delete")
	mustExec(t, s.DB, "DROP TRIGGER ledger_no_update")
	mustExec(t, s.DB, "DELETE FROM economy_ledger WHERE workspace_id=? AND event_type='purchase'", id.WorkspaceID)
	if _, err := s.Snapshot(ctx, id, request.Device); err == nil {
		t.Fatal("purchase without ledger accepted")
	}
}

func TestShopFreezeLogExistsTombstoneAndCrossDeviceConflicts(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	mustApply(t, pushOne(t, s, id, root))
	shield := rewardMutation(root, 43000, "shield", 1)
	mustApply(t, pushOne(t, s, id, shield))
	mustApply(t, pushOne(t, s, id, statusMutation(root, 43010, "task.complete", "1", "normal")))
	purchaseID := mutationID(43020)
	mustApply(t, pushOne(t, s, id, purchaseMutation(root, 43020, shield.EntityID, 2, purchaseID)))

	// Two devices submitting the same client purchase id spend exactly once.
	other := purchaseMutation(root, 43021, shield.EntityID, 1, purchaseID)
	other.Stamp.Device = "019af001-0000-7000-8000-000000000002"
	if r := pushOne(t, s, id, other); r.Code == nil || *r.Code != "PURCHASE_ID_CONFLICT" {
		t.Fatal("cross-device duplicate purchase", r)
	}

	// A tombstoned reward cannot be bought even when the client still holds it.
	doomed := rewardMutation(root, 43030, "shield", 1)
	mustApply(t, pushOne(t, s, id, doomed))
	del := editMutation(root, 43040, "1", nil)
	del.Operation, del.Kind, del.EntityID = "entity.delete", "reward", doomed.EntityID
	del.Payload = map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	mustApply(t, pushOne(t, s, id, del))
	if r := pushOne(t, s, id, purchaseMutation(root, 43050, doomed.EntityID, 1, mutationID(43051))); r.Code == nil || *r.Code != "TOMBSTONE" {
		t.Fatal("tombstoned reward purchased", r)
	}

	habitID, revisionID := mutationID(43060), mutationID(43061)
	rule := map[string]any{"dtstart_local": "2026-11-18T07:30:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": revisionID}
	create := habitMutation(root, 43060, "0")
	create.Operation, create.EntityID = "entity.create", habitID
	create.Payload = map[string]any{
		"entity":            habitEntity(id.WorkspaceID, root.Stamp.Device, habitID, "Зарядка", rule),
		"schedule_revision": scheduleRevision(id.WorkspaceID, "habit", habitID, revisionID, "UTC", "FREQ=DAILY", "2026-11-18T07:30:00"),
	}
	mustApply(t, pushOne(t, s, id, create))
	key1, key2, key3, key4 := "2026-11-20T07:30:00", "2026-11-21T07:30:00", "2026-11-22T07:30:00", "2026-11-23T07:30:00"
	completedLog := mutationID(43070)
	mustApply(t, pushOne(t, s, id, habitComplete(root, 43070, "1", habitID, revisionID, key1, completedLog, mutationID(43071))))
	if r := pushOne(t, s, id, freezeMutation(root, 43080, habitID, revisionID, key1, mutationID(43081), purchaseID)); r.Code == nil || *r.Code != "LOG_EXISTS" {
		t.Fatal("completed occurrence frozen", r)
	}

	// First device freezes key2; a second device racing the same occurrence loses.
	freeze := freezeMutation(root, 43090, habitID, revisionID, key2, mutationID(43091), purchaseID)
	mustApply(t, pushOne(t, s, id, freeze))
	raced := freezeMutation(root, 43092, habitID, revisionID, key2, mutationID(43093), purchaseID)
	raced.Stamp.Device = "019af001-0000-7000-8000-000000000002"
	if r := pushOne(t, s, id, raced); r.Code == nil || *r.Code != "LOG_EXISTS" {
		t.Fatal("cross-device double freeze", r)
	}
	var remaining, logs int64
	if err := s.DB.QueryRow("SELECT remaining_quantity FROM inventory_purchases WHERE workspace_id=? AND id=?", id.WorkspaceID, purchaseID).Scan(&remaining); err != nil || remaining != 1 {
		t.Fatal("double shield consumed", remaining, err)
	}
	// Reusing a confirmed log id is rejected without spending a unit.
	if r := pushOne(t, s, id, freezeMutation(root, 43100, habitID, revisionID, key3, completedLog, purchaseID)); r.Code == nil || *r.Code != "LOG_EXISTS" {
		t.Fatal("log id reused", r)
	}
	mustApply(t, pushOne(t, s, id, freezeMutation(root, 43110, habitID, revisionID, key3, mutationID(43111), purchaseID)))
	if r := pushOne(t, s, id, freezeMutation(root, 43120, habitID, revisionID, key4, mutationID(43121), purchaseID)); r.Code == nil || *r.Code != "NO_SHIELD" {
		t.Fatal("shield overspent", r)
	}
	s.DB.QueryRow("SELECT count(*) FROM habit_logs WHERE workspace_id=?", id.WorkspaceID).Scan(&logs)
	if logs != 3 || shopPurchaseCount(t, s, id.WorkspaceID) != 1 {
		t.Fatal("unexpected shop rows", logs, shopPurchaseCount(t, s, id.WorkspaceID))
	}
	// Exactly one shield unit per frozen purchase row remains consumed.
	s.DB.QueryRow("SELECT remaining_quantity FROM inventory_purchases WHERE workspace_id=? AND id=?", id.WorkspaceID, purchaseID).Scan(&remaining)
	if remaining != 0 {
		t.Fatal("shield remaining", remaining)
	}
	xp, gold, err := LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || xp != 62 || gold != 19 {
		t.Fatal("ledger totals", xp, gold, err)
	}
}
