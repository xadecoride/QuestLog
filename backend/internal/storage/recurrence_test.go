package storage

import (
	"context"
	"testing"

	p "questlog/backend/internal/syncprotocol"
)

func habitMutation(root p.Mutation, n int, base string) p.Mutation {
	m := editMutation(root, n, base, nil)
	m.Kind = "habit"
	return m
}

func scheduleRevision(workspace, ownerType, ownerID, id, timezone, rrule string, effective string) map[string]any {
	return map[string]any{
		"id": id, "workspace_id": workspace, "owner_type": ownerType, "owner_id": ownerID,
		"dtstart_local": effective, "tzid": timezone, "rrule": rrule,
		"effective_from": effective, "created_at": "2026-11-19T12:00:00Z", "sync_version": "0",
	}
}

func habitEntity(workspace, device, id, title string, rule map[string]any) map[string]any {
	return map[string]any{
		"id": id, "workspace_id": workspace, "created_at": "2026-11-19T12:00:00Z", "updated_at": "2026-11-19T12:00:00Z",
		"deleted_at": nil, "sync_version": "0", "updated_by_device_id": device,
		"project_id": nil, "title": title, "description_md": "", "tag_ids": []any{}, "stat_id": nil,
		"difficulty": "medium", "recurrence": rule, "active_from": "2026-11-20", "archived_at": nil, "shield_enabled": false,
	}
}

func habitComplete(root p.Mutation, n int, base, habit, revision, key, logID, completionID string) p.Mutation {
	m := habitMutation(root, n, base)
	m.Operation = "habit.complete"
	m.EntityID = habit
	m.Payload = map[string]any{
		"habit_id": habit, "log_id": logID, "occurrence_key": key, "schedule_revision_id": revision,
		"scheduled_local_at": key, "completed_at": key + "Z", "economy_version": int64(1), "completion_id": completionID,
	}
	return m
}

func ledgerCount(t *testing.T, s SyncStore, workspace string) int {
	t.Helper()
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM economy_ledger WHERE workspace_id=?", workspace).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestHabitCompletionChronologicalStreakAndLateAdjustment(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	habitID, revisionID := mutationID(30000), mutationID(30001)
	rule := map[string]any{"dtstart_local": "2026-11-20T07:30:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": revisionID}
	create := habitMutation(root, 30000, "0")
	create.Operation, create.EntityID = "entity.create", habitID
	create.Payload = map[string]any{
		"entity":            habitEntity(id.WorkspaceID, root.Stamp.Device, habitID, "Зарядка", rule),
		"schedule_revision": scheduleRevision(id.WorkspaceID, "habit", habitID, revisionID, "UTC", "FREQ=DAILY", "2026-11-20T07:30:00"),
	}
	mustApply(t, pushOne(t, s, id, create))

	// Day 20: first completion; day 22 skips 21, so both are streak 1 and pay base gold.
	mustApply(t, pushOne(t, s, id, habitComplete(root, 30010, "1", habitID, revisionID, "2026-11-20T07:30:00", mutationID(30011), mutationID(30012))))
	mustApply(t, pushOne(t, s, id, habitComplete(root, 30020, "1", habitID, revisionID, "2026-11-22T07:30:00", mutationID(30021), mutationID(30022))))
	var xp, gold int64
	if err := s.DB.QueryRow("SELECT xp_total,gold_balance FROM characters WHERE workspace_id=?", id.WorkspaceID).Scan(&xp, &gold); err != nil {
		t.Fatal(err)
	}
	if xp != 60 || gold != 20 {
		t.Fatalf("base awards %d/%d", xp, gold)
	}
	var count int
	s.DB.QueryRow("SELECT successful_count FROM habit_streaks WHERE workspace_id=? AND occurrence_key=?", id.WorkspaceID, "2026-11-22T07:30:00").Scan(&count)
	if count != 1 {
		t.Fatalf("gap streak %d", count)
	}

	// Late completion of day 21 fills the gap: day 22 bonus becomes unpaid +1 G only.
	before := ledgerCount(t, s, id.WorkspaceID)
	late := habitComplete(root, 30030, "1", habitID, revisionID, "2026-11-21T07:30:00", mutationID(30031), mutationID(30032))
	mustApply(t, pushOne(t, s, id, late))
	if after := ledgerCount(t, s, id.WorkspaceID); after != before+2 {
		t.Fatalf("expected base + one adjustment, got %d -> %d", before, after)
	}
	if err := s.DB.QueryRow("SELECT xp_total,gold_balance FROM characters WHERE workspace_id=?", id.WorkspaceID).Scan(&xp, &gold); err != nil {
		t.Fatal(err)
	}
	if xp != 90 || gold != 31 {
		t.Fatalf("late adjustment totals %d/%d", xp, gold)
	}
	s.DB.QueryRow("SELECT successful_count,paid_gold FROM habit_streaks WHERE workspace_id=? AND occurrence_key=?", id.WorkspaceID, "2026-11-22T07:30:00").Scan(&count, &gold)
	if count != 3 || gold != 11 {
		t.Fatalf("late projection %d/%d", count, gold)
	}
	var delta int64
	if err := s.DB.QueryRow("SELECT gold_delta FROM economy_ledger WHERE workspace_id=? AND award_key LIKE '%:streak:%'", id.WorkspaceID).Scan(&delta); err != nil {
		t.Fatal(err)
	}
	if delta != 1 {
		t.Fatalf("adjustment %d", delta)
	}

	// A different command for the same subject never pays twice.
	before = ledgerCount(t, s, id.WorkspaceID)
	repeat := habitComplete(root, 30040, "1", habitID, revisionID, "2026-11-21T07:30:00", mutationID(30041), mutationID(30042))
	pushOne(t, s, id, repeat)
	if after := ledgerCount(t, s, id.WorkspaceID); after != before {
		t.Fatal("duplicate subject paid twice")
	}

	// Future and non-scheduled occurrences are rejected.
	future := habitComplete(root, 30050, "1", habitID, revisionID, "2026-11-26T07:30:00", mutationID(30051), mutationID(30052))
	if r := pushOne(t, s, id, future); r.Code == nil || *r.Code != "FUTURE_OCCURRENCE" {
		t.Fatal(r)
	}
	invalid := habitComplete(root, 30060, "1", habitID, revisionID, "2026-11-20T08:30:00", mutationID(30061), mutationID(30062))
	if r := pushOne(t, s, id, invalid); r.Code == nil || *r.Code != "INVALID_OCCURRENCE" {
		t.Fatal(r)
	}

	// A schedule change may not rewrite accepted history at a later local time.
	newRevision := mutationID(30070)
	patch := habitMutation(root, 30070, "1")
	patch.Operation = "entity.patch"
	patch.EntityID = habitID
	changedRule := map[string]any{"dtstart_local": "2026-11-21T07:30:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": newRevision}
	patch.Payload = map[string]any{
		"patch":             map[string]any{"recurrence": changedRule},
		"schedule_revision": scheduleRevision(id.WorkspaceID, "habit", habitID, newRevision, "UTC", "FREQ=DAILY", "2026-11-21T07:30:00"),
	}
	if r := pushOne(t, s, id, patch); r.Code == nil || *r.Code != "SCHEDULE_OVERLAP" {
		t.Fatal("history rewritten", r)
	}
}

func TestRecurringTaskOccurrenceCompletionAndMasterGuard(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	taskID, revisionID := mutationID(31000), mutationID(31001)
	rule := map[string]any{"dtstart_local": "2026-11-24T09:00:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": revisionID}
	create := createKind(root, 31000, "task", map[string]any{
		"recurrence": rule, "scheduled_date": nil, "difficulty": "hard", "priority": "high",
	})
	create.EntityID = taskID
	create.Payload["entity"].(map[string]any)["id"] = taskID
	create.Payload["schedule_revision"] = scheduleRevision(id.WorkspaceID, "task", taskID, revisionID, "UTC", "FREQ=DAILY", "2026-11-24T09:00:00")
	mustApply(t, pushOne(t, s, id, create))

	// Ordinary completion of a recurring master is not its occurrence lifecycle.
	ordinary := habitMutation(root, 31010, "1")
	ordinary.Kind, ordinary.EntityID, ordinary.Operation = "task", taskID, "task.complete"
	ordinary.Payload = map[string]any{"task_id": taskID, "occurrence_key": nil, "completed_at": "2026-11-24T10:00:00Z", "economy_version": int64(1), "completion_id": mutationID(31011), "reward_policy": "normal"}
	if r := pushOne(t, s, id, ordinary); r.Code == nil || *r.Code != "OPERATION_NOT_SUPPORTED" {
		t.Fatal(r)
	}

	occurrence := mutationID(31020)
	complete := habitMutation(root, 31020, "1")
	complete.Kind, complete.EntityID, complete.Operation = "task", taskID, "task.complete"
	complete.Payload = map[string]any{
		"task_id": taskID, "occurrence_id": occurrence, "occurrence_key": "2026-11-24T09:00:00",
		"schedule_revision_id": revisionID, "scheduled_local_at": "2026-11-24T09:00:00",
		"completed_at": "2026-11-24T09:00:00Z", "economy_version": int64(2),
		"completion_id": mutationID(31021), "reward_policy": "normal",
	}
	mustApply(t, pushOne(t, s, id, complete))
	var status string
	s.DB.QueryRow("SELECT status FROM tasks WHERE workspace_id=? AND id=?", id.WorkspaceID, taskID).Scan(&status)
	if status != "open" {
		t.Fatalf("master status %s", status)
	}
	var subject string
	s.DB.QueryRow("SELECT subject_key FROM activity_completions WHERE workspace_id=?", id.WorkspaceID).Scan(&subject)
	if subject != "task-occurrence:"+taskID+":"+revisionID+":2026-11-24T09:00:00" {
		t.Fatalf("subject %s", subject)
	}
	var xp, gold int64
	if err := s.DB.QueryRow("SELECT xp_total,gold_balance FROM characters WHERE workspace_id=?", id.WorkspaceID).Scan(&xp, &gold); err != nil {
		t.Fatal(err)
	}
	// hard + high, on time: round(60*1.1)=66 XP, round(20*1.1)=22 G.
	if xp != 66 || gold != 22 {
		t.Fatalf("occurrence award %d/%d", xp, gold)
	}

	// Reopen of the recurring master is rejected, explicit cancel stops future ones.
	reopen := habitMutation(root, 31030, "1")
	reopen.Kind, reopen.EntityID, reopen.Operation = "task", taskID, "task.reopen"
	reopen.Payload = map[string]any{"task_id": taskID, "economy_version": int64(1)}
	if r := pushOne(t, s, id, reopen); r.Code == nil || *r.Code != "OPERATION_NOT_SUPPORTED" {
		t.Fatal(r)
	}
	cancel := habitMutation(root, 31040, "1")
	cancel.Kind, cancel.EntityID, cancel.Operation = "task", taskID, "task.cancel"
	cancel.Payload = map[string]any{"task_id": taskID, "economy_version": int64(1)}
	mustApply(t, pushOne(t, s, id, cancel))
	s.DB.QueryRow("SELECT status FROM tasks WHERE workspace_id=? AND id=?", id.WorkspaceID, taskID).Scan(&status)
	if status != "cancelled" {
		t.Fatalf("cancel status %s", status)
	}
	after := habitMutation(root, 31050, "1")
	after.Kind, after.EntityID, after.Operation = "task", taskID, "task.complete"
	after.Payload = map[string]any{
		"task_id": taskID, "occurrence_id": mutationID(31051), "occurrence_key": "2026-11-25T09:00:00",
		"schedule_revision_id": revisionID, "scheduled_local_at": "2026-11-25T09:00:00",
		"completed_at": "2026-11-25T09:00:00Z", "economy_version": int64(2),
		"completion_id": mutationID(31052), "reward_policy": "normal",
	}
	if r := pushOne(t, s, id, after); r.Code == nil || *r.Code != "INVALID_STATE" {
		t.Fatal(r)
	}
}

func TestHabitArchiveRejectsCompletionAndReadUnion(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	habitID, revisionID := mutationID(32000), mutationID(32001)
	rule := map[string]any{"dtstart_local": "2026-11-20T07:30:00", "tzid": "UTC", "rrule": "FREQ=DAILY", "schedule_revision_id": revisionID}
	create := habitMutation(root, 32000, "0")
	create.Operation, create.EntityID = "entity.create", habitID
	create.Payload = map[string]any{
		"entity":            habitEntity(id.WorkspaceID, root.Stamp.Device, habitID, "Чтение", rule),
		"schedule_revision": scheduleRevision(id.WorkspaceID, "habit", habitID, revisionID, "UTC", "FREQ=DAILY", "2026-11-20T07:30:00"),
	}
	mustApply(t, pushOne(t, s, id, create))

	archive := habitMutation(root, 32010, "1")
	archive.Operation, archive.EntityID = "entity.patch", habitID
	archive.Payload = map[string]any{"patch": map[string]any{"archived_at": "2026-11-25T10:00:00Z"}}
	mustApply(t, pushOne(t, s, id, archive))
	complete := habitComplete(root, 32020, "2", habitID, revisionID, "2026-11-24T07:30:00", mutationID(32021), mutationID(32022))
	if r := pushOne(t, s, id, complete); r.Code == nil || *r.Code != "ARCHIVED_HABIT" {
		t.Fatal(r)
	}

	// The read union exposes immutable schedule revisions even without logs.
	data, err := loadDataset(context.Background(), s.DB, id.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if data["schedule_revision"][revisionID] == nil || data["habit"][habitID] == nil {
		t.Fatal("missing read union entities", data)
	}
	snapshot, err := s.Snapshot(context.Background(), id, root.Stamp.Device)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, change := range snapshot.Changes {
		seen[change.Kind] = true
	}
	if !seen["schedule_revision"] || !seen["habit"] {
		t.Fatal("snapshot missing recurrence union", seen)
	}
}
