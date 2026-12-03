package storage

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"questlog/backend/internal/auth"
	p "questlog/backend/internal/syncprotocol"
	"strings"
	"sync"
	"testing"
	"time"
)

func syncFixture(t *testing.T) (SyncStore, auth.Identity, p.Push) {
	t.Helper()
	db, _ := testDB(t)
	identity := auth.Identity{WorkspaceID: strings.Repeat("a", 64)}
	if err := (WorkspaceStore{DB: db}).Bootstrap(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("../../../fixtures/sync-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	request, err := p.ParsePush(raw)
	if err != nil {
		t.Fatal(err)
	}
	return SyncStore{DB: db, Now: func() time.Time { return time.Date(2026, 11, 25, 12, 0, 0, 0, time.UTC) }}, identity, request
}
func mutationID(n int) string { return fmt.Sprintf("019af004-0000-7000-8000-%012x", n) }
func editMutation(original p.Mutation, n int, base string, patch map[string]any) p.Mutation {
	m := original
	m.ID = mutationID(n)
	m.Stamp.Mutation = m.ID
	m.Stamp.Wall += int64(n)
	m.Operation = "entity.patch"
	m.Base = base
	m.Payload = map[string]any{"patch": patch}
	return m
}
func pushOne(t *testing.T, store SyncStore, id auth.Identity, m p.Mutation) p.Receipt {
	t.Helper()
	r, err := store.Push(context.Background(), id, p.Push{Version: 1, Device: m.Stamp.Device, Mutations: []p.Mutation{m}})
	if err != nil {
		t.Fatal(err)
	}
	return r.Results[0]
}
func TestSyncExactlyOnceCommitAndPayloadConflict(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			r, err := s.Push(context.Background(), id, request)
			if err != nil {
				t.Error(err)
			} else if r.Results[0].Revision != "1" {
				t.Error(r)
			}
		})
	}
	wg.Wait()
	for _, table := range []string{"tasks", "sync_changes", "mutation_receipts"} {
		var count int
		s.DB.QueryRow("SELECT count(*) FROM " + table).Scan(&count)
		if count != 1 {
			t.Fatal(table, count)
		}
	}
	m.Payload = map[string]any{"entity": p.Clone(p.Entity(m.Payload["entity"].(map[string]any)))}
	m.Payload["entity"].(p.Entity)["title"] = "different"
	r := pushOne(t, s, id, m)
	if r.Code == nil || *r.Code != "MUTATION_ID_CONFLICT" {
		t.Fatal(r)
	}
	r = pushOne(t, s, id, request.Mutations[0])
	if r.Status != "duplicate" || r.Revision != "1" {
		t.Fatal("lost-response retry changed", r)
	}
	other := id
	other.WorkspaceID = strings.Repeat("b", 64)
	if _, err := s.Push(context.Background(), other, request); err != ErrUnauthorized {
		t.Fatal("sync created unbootstrapped workspace", err)
	}
}
func TestCausalGroupsClocksAndTombstone(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	pushOne(t, s, id, m)
	causal := editMutation(m, 1, "1", map[string]any{"title": "causal", "description_md": "saved"})
	causal.Stamp.Wall = 1
	r := pushOne(t, s, id, causal)
	if r.Status != "applied" {
		t.Fatal(r)
	}
	concurrent := editMutation(m, 2, "0", map[string]any{"priority": "high", "difficulty": "hard"})
	r = pushOne(t, s, id, concurrent)
	if r.Status != "applied" {
		t.Fatal(r)
	}
	old := editMutation(m, 3, "0", map[string]any{"priority": "low", "difficulty": "easy"})
	old.Stamp.Wall = 0
	r = pushOne(t, s, id, old)
	if r.Status != "merged" {
		t.Fatal(r)
	}
	future := editMutation(m, 4, "4", map[string]any{"title": "future", "description_md": ""})
	future.Stamp.Wall = 9007199254740991
	pushOne(t, s, id, future)
	snapshot, err := s.Snapshot(context.Background(), id, request.Device)
	if err != nil {
		t.Fatal(err)
	}
	task := snapshot.Changes[0].Payload
	if task["title"] != "future" || task["priority"] != "high" || task["updated_at"] != "2026-11-25T12:05:00Z" {
		t.Fatal(task)
	}
	del := editMutation(m, 5, "5", nil)
	del.Operation = "entity.delete"
	del.Payload = map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	r = pushOne(t, s, id, del)
	if r.Code != nil {
		t.Fatal(r)
	}
	stale := editMutation(m, 6, "6", map[string]any{"title": "resurrection", "description_md": ""})
	r = pushOne(t, s, id, stale)
	if r.Code == nil || *r.Code != "TOMBSTONE" {
		t.Fatal(r)
	}
	var deleted string
	s.DB.QueryRow("SELECT deleted_at FROM tasks").Scan(&deleted)
	restore := editMutation(m, 7, "6", nil)
	restore.Operation = "entity.restore"
	restore.Payload = map[string]any{"deleted_at": nil, "expected_deleted_at": deleted, "tombstone_sync_version": "5"}
	if r = pushOne(t, s, id, restore); r.Code == nil || *r.Code != "STALE_RESTORE" {
		t.Fatal(r)
	}
	restore.ID = mutationID(8)
	restore.Stamp.Mutation = restore.ID
	restore.Payload["tombstone_sync_version"] = "6"
	if r = pushOne(t, s, id, restore); r.Code != nil {
		t.Fatal(r)
	}
}
func TestPullPaginationSnapshotExpiredAndAcknowledgment(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	pushOne(t, s, id, m)
	for n := 1; n <= 4; n++ {
		r := pushOne(t, s, id, editMutation(m, n, fmt.Sprint(n), map[string]any{"title": fmt.Sprint(n), "description_md": ""}))
		if r.Revision != fmt.Sprint(n+1) {
			t.Fatal(r)
		}
	}
	page, err := s.Pull(context.Background(), id, request.Device, 0, 2)
	if err != nil || len(page.Transactions) != 2 || page.Next != "2" || !page.More {
		t.Fatal(page, err)
	}
	var ack int
	s.DB.QueryRow("SELECT last_ack_cursor FROM devices").Scan(&ack)
	if ack != 0 {
		t.Fatal("acked unconsumed page")
	}
	page, err = s.Pull(context.Background(), id, request.Device, 2, 100)
	if err != nil || page.Next != "5" || page.More {
		t.Fatal(page, err)
	}
	s.DB.QueryRow("SELECT last_ack_cursor FROM devices").Scan(&ack)
	if ack != 2 {
		t.Fatal(ack)
	}
	snap, err := s.Snapshot(context.Background(), id, request.Device)
	if err != nil || snap.Watermark != "5" || len(snap.Changes) != 1 {
		t.Fatal(snap, err)
	}
	if _, err = s.Pull(context.Background(), id, request.Device, 6, 100); err != ErrCursor {
		t.Fatal("ahead cursor", err)
	}
	mustExec(t, s.DB, "UPDATE sync_heads SET minimum_cursor=3")
	if _, err = s.Pull(context.Background(), id, request.Device, 2, 100); err != ErrFullResync {
		t.Fatal("expired cursor", err)
	}
}
func TestMissingDependenciesRejectedStatusAndRollback(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	r := pushOne(t, s, id, editMutation(m, 1, "0", map[string]any{"title": "missing", "description_md": ""}))
	if r.Status != "blocked_dependency" {
		t.Fatal(r)
	}
	var count int
	s.DB.QueryRow("SELECT count(*) FROM mutation_receipts").Scan(&count)
	if count != 0 {
		t.Fatal("dependency got terminal receipt")
	}
	pushOne(t, s, id, m)
	status := editMutation(m, 2, "1", nil)
	status.Operation = "task.complete"
	status.Payload = map[string]any{"task_id": m.EntityID, "occurrence_key": nil, "completed_at": "2026-11-25T12:00:00Z"}
	r = pushOne(t, s, id, status)
	if r.Code == nil || *r.Code != "OPERATION_NOT_SUPPORTED" {
		t.Fatal(r)
	}
	mustExec(t, s.DB, "CREATE TRIGGER fail_receipt BEFORE INSERT ON mutation_receipts BEGIN SELECT RAISE(ABORT,'injected'); END")
	failed := editMutation(m, 3, "1", map[string]any{"title": "must roll back", "description_md": ""})
	if _, err := s.Push(context.Background(), id, p.Push{Version: 1, Device: request.Device, Mutations: []p.Mutation{failed}}); err == nil {
		t.Fatal("injected rollback missing")
	}
	cursor, _ := s.Cursor(context.Background(), id.WorkspaceID)
	if cursor != "1" {
		t.Fatal("rollback consumed revision", cursor)
	}
	var title string
	s.DB.QueryRow("SELECT title FROM tasks").Scan(&title)
	if title == "must roll back" {
		t.Fatal("partial data committed")
	}
}
func TestHierarchyAtomicMoveAndValidation(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	// Seed via public commands, not raw SQL, so all rows have authoritative stamps.
	project := root
	project.Kind = "project"
	project.ID = mutationID(10)
	project.EntityID = mutationID(11)
	project.Stamp.Mutation = project.ID
	fields := p.EntityFields("project")
	e := map[string]any{}
	for _, key := range fields {
		e[key] = root.Payload["entity"].(map[string]any)[key]
	}
	e["id"] = project.EntityID
	e["description"] = ""
	e["color"] = "#FF5500"
	e["icon"] = ""
	e["default_stat_id"] = nil
	e["archived_at"] = nil
	project.Payload = map[string]any{"entity": e}
	if r := pushOne(t, s, id, project); r.Code != nil {
		t.Fatal(r)
	}
	pushOne(t, s, id, root)
	child := root
	child.ID = mutationID(12)
	child.EntityID = mutationID(13)
	child.Stamp.Mutation = child.ID
	ce := p.Clone(p.Entity(root.Payload["entity"].(map[string]any)))
	ce["id"] = child.EntityID
	ce["parent_task_id"] = root.EntityID
	child.Payload = map[string]any{"entity": map[string]any(ce)}
	if r := pushOne(t, s, id, child); r.Code != nil {
		t.Fatal(r)
	}
	move := editMutation(root, 14, "3", map[string]any{"project_id": project.EntityID, "section_id": nil, "parent_task_id": nil})
	if r := pushOne(t, s, id, move); r.Code != nil {
		t.Fatal(r)
	}
	var count int
	s.DB.QueryRow("SELECT count(*) FROM tasks WHERE project_id=?", project.EntityID).Scan(&count)
	if count != 2 {
		t.Fatal("partial subtree move", count)
	}
	var changes string
	s.DB.QueryRow("SELECT changes_json FROM sync_changes ORDER BY revision DESC LIMIT 1").Scan(&changes)
	var wire []p.Change
	json.Unmarshal([]byte(changes), &wire)
	if len(wire) != 2 {
		t.Fatal("move split", changes)
	}
	cycle := editMutation(root, 15, "4", map[string]any{"project_id": project.EntityID, "section_id": nil, "parent_task_id": child.EntityID})
	r := pushOne(t, s, id, cycle)
	if r.Code == nil || *r.Code != "CYCLE" {
		t.Fatal(r)
	}
	deleteParent := editMutation(root, 16, "4", nil)
	deleteParent.Operation = "entity.delete"
	deleteParent.Payload = map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	if r = pushOne(t, s, id, deleteParent); r.Code == nil || *r.Code != "HAS_REFERENCES" {
		t.Fatal(r)
	}
}

func TestTwoDeviceLWWAndCommitOrder(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	pushOne(t, s, id, m)
	first := editMutation(m, 60, "1", map[string]any{"title": "device A", "description_md": "A"})
	first.Stamp.Wall = 10000
	first.Stamp.Logical = 2
	if result := pushOne(t, s, id, first); result.Revision != "2" {
		t.Fatal(result)
	}
	second := editMutation(m, 61, "1", map[string]any{"title": "device B", "description_md": "B"})
	second.Stamp.Device = mutationID(99)
	second.Stamp.Wall = 10000
	second.Stamp.Logical = 3
	if result := pushOne(t, s, id, second); result.Revision != "3" {
		t.Fatal(result)
	}
	losing := editMutation(m, 62, "1", map[string]any{"title": "old device A", "description_md": "old"})
	losing.Stamp.Wall = 10000
	losing.Stamp.Logical = 2
	if result := pushOne(t, s, id, losing); result.Status != "merged" || result.Revision != "4" {
		t.Fatal(result)
	}
	snapshot, err := s.Snapshot(context.Background(), id, request.Device)
	if err != nil || snapshot.Changes[0].Payload["title"] != "device B" {
		t.Fatal(snapshot, err)
	}
	// Causal edit is allowed even when a device's physical clock is far behind.
	causal := editMutation(m, 63, "4", map[string]any{"title": "causal A", "description_md": "final"})
	causal.Stamp.Wall = 1
	if result := pushOne(t, s, id, causal); result.Revision != "5" {
		t.Fatal(result)
	}
	var count int
	s.DB.QueryRow("SELECT count(*) FROM devices").Scan(&count)
	if count != 2 {
		t.Fatal("device registration", count)
	}
	page, err := s.Pull(context.Background(), id, second.Stamp.Device, 0, 100)
	if err != nil || len(page.Transactions) != 5 {
		t.Fatal(len(page.Transactions), err)
	}
	for i, transaction := range page.Transactions {
		if transaction.Revision != fmt.Sprint(i+1) {
			t.Fatal("commit gap", transaction.Revision)
		}
	}
}
