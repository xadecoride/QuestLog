package storage

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync"
	"testing"

	p "questlog/backend/internal/syncprotocol"
)

func TestSQL002To003PreservesEntitiesFrozenReceiptsAndHeads(t *testing.T) {
	ctx := context.Background()
	for _, conflict := range []bool{false, true} {
		t.Run(map[bool]string{false: "upgrade", true: "rollback"}[conflict], func(t *testing.T) {
			db, err := OpenSQLite(ctx, filepath.Join(t.TempDir(), "old.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			mustExec(t, db, "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT")
			for i := 0; i < 2; i++ {
				raw, _ := migrationFiles.ReadFile(migrationNames[i])
				mustExec(t, db, string(raw))
				mustExec(t, db, "INSERT INTO schema_migrations VALUES(?,?,'original')", i+1, migrationChecksum(raw))
			}
			s, id, r := syncFixture(t)
			m := r.Mutations[0]
			pushOne(t, s, id, m)
			old := statusMutation(m, 500, "task.complete", "1", "normal")
			delete(old.Payload, "economy_version")
			delete(old.Payload, "completion_id")
			delete(old.Payload, "reward_policy")
			pushOne(t, s, id, old)
			copyFixtureTables(t, s.DB, db, []string{"workspaces", "tasks", "devices", "sync_heads", "sync_changes", "mutation_receipts", "entity_field_stamps"})
			s.DB = db
			before, err := loadEntityKinds(ctx, db, id.WorkspaceID, []string{"project", "section", "tag", "task"})
			if err != nil {
				t.Fatal(err)
			}
			beforeJSON, _ := json.Marshal(before)
			var receipt string
			db.QueryRow("SELECT result_json FROM mutation_receipts WHERE mutation_id=?", old.ID).Scan(&receipt)
			if conflict {
				mustExec(t, db, "CREATE TABLE economy_ledger(private_text TEXT)")
				mustExec(t, db, "INSERT INTO economy_ledger VALUES('preserve')")
			}
			err = Migrate(ctx, db)
			if conflict {
				if err == nil {
					t.Fatal("colliding table overwritten")
				}
				var count int
				db.QueryRow("SELECT count(*) FROM schema_migrations").Scan(&count)
				if count != 2 {
					t.Fatal("partial migration", count)
				}
				var text string
				db.QueryRow("SELECT private_text FROM economy_ledger").Scan(&text)
				if text != "preserve" {
					t.Fatal(text)
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				if err = Migrate(ctx, db); err != nil {
					t.Fatal(err)
				}
				for _, table := range []string{"activity_completions", "economy_ledger", "characters"} {
					var count int
					if err = db.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
						t.Fatal(table, count, err)
					}
				}
				if retry := pushOne(t, s, id, old); retry.Code == nil || *retry.Code != "OPERATION_NOT_SUPPORTED" {
					t.Fatal(retry)
				}
			}
			after, readErr := loadEntityKinds(ctx, db, id.WorkspaceID, []string{"project", "section", "tag", "task"})
			if readErr != nil {
				t.Fatal(readErr)
			}
			afterJSON, _ := json.Marshal(after)
			if string(beforeJSON) != string(afterJSON) {
				t.Fatal("entities changed")
			}
			var stored string
			db.QueryRow("SELECT result_json FROM mutation_receipts WHERE mutation_id=?", old.ID).Scan(&stored)
			if stored != receipt {
				t.Fatal("legacy receipt changed")
			}
			cursor, _ := s.Cursor(ctx, id.WorkspaceID)
			if cursor != "1" {
				t.Fatal(cursor)
			}
		})
	}
}

func TestEconomyInheritedDeadlineGroupZeroAndLegacyCompletedRow(t *testing.T) {
	s, id, r := syncFixture(t)
	root := r.Mutations[0]
	root.Payload["entity"].(map[string]any)["due_date"] = "2026-11-25"
	pushOne(t, s, id, root)
	child := root
	child.ID = mutationID(600)
	child.EntityID = mutationID(601)
	child.Stamp.Mutation = child.ID
	e := p.Clone(p.Entity(root.Payload["entity"].(map[string]any)))
	e["id"] = child.EntityID
	e["parent_task_id"] = root.EntityID
	e["due_date"] = nil
	e["priority"] = "high"
	child.Payload = map[string]any{"entity": map[string]any(e)}
	pushOne(t, s, id, child)
	pushOne(t, s, id, statusMutation(root, 602, "task.complete", "2", "normal"))
	pushOne(t, s, id, statusMutation(child, 603, "task.complete", "2", "normal"))
	x, g, err := LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || x != 35 || g != 11 {
		t.Fatal(x, g, err)
	}
	var zero int
	s.DB.QueryRow("SELECT count(*) FROM economy_ledger WHERE xp_delta=0 AND gold_delta=0").Scan(&zero)
	if zero != 1 {
		t.Fatal("group key missing", zero)
	}
	// Pre-ledger completed rows are not back-paid even for a new normal request.
	legacy := child
	legacy.ID = mutationID(604)
	legacy.EntityID = mutationID(605)
	legacy.Stamp.Mutation = legacy.ID
	le := p.Clone(e)
	le["id"] = legacy.EntityID
	le["parent_task_id"] = nil
	legacy.Payload = map[string]any{"entity": map[string]any(le)}
	pushOne(t, s, id, legacy)
	mustExec(t, s.DB, "UPDATE tasks SET status='completed',completed_at='2026-11-25T11:00:00Z' WHERE id=?", legacy.EntityID)
	pushOne(t, s, id, statusMutation(legacy, 606, "task.complete", "1", "normal"))
	var policy string
	s.DB.QueryRow("SELECT json_extract(calculation_snapshot,'$.reward_policy') FROM economy_ledger WHERE award_key=?", "task:"+legacy.EntityID).Scan(&policy)
	if policy != "legacy_none" {
		t.Fatal(policy)
	}
	x, g, err = LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || x != 35 || g != 11 {
		t.Fatal("retroactive", x, g, err)
	}
	// Complete/cancel on a tombstone is rejected, while existing ledger remains.
	del := editMutation(legacy, 607, "5", nil)
	del.Operation = "entity.delete"
	del.Payload = map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	pushOne(t, s, id, del)
	if result := pushOne(t, s, id, statusMutation(legacy, 608, "task.complete", "1", "normal")); result.Code == nil {
		t.Fatal(result)
	}
}

func statusMutation(original p.Mutation, n int, operation, base, policy string) p.Mutation {
	m := editMutation(original, n, base, nil)
	m.Operation = operation
	m.Payload = map[string]any{"task_id": m.EntityID, "economy_version": 1}
	if operation == "task.complete" {
		m.Payload["occurrence_key"] = nil
		m.Payload["completed_at"] = "2026-11-25T12:00:00Z"
		m.Payload["completion_id"] = mutationID(n + 1000)
		m.Payload["reward_policy"] = policy
	}
	return m
}
func TestEconomyFirstCompletionAtomicAndExactlyOnce(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	pushOne(t, s, id, m)
	complete := statusMutation(m, 501, "task.complete", "1", "normal")
	first := pushOne(t, s, id, complete)
	if first.Code != nil || first.Revision != "2" {
		t.Fatal(first)
	}
	if retry := pushOne(t, s, id, complete); retry.Status != "duplicate" || retry.Revision != "2" {
		t.Fatal(retry)
	}
	var wg sync.WaitGroup
	for n := 502; n < 510; n++ {
		command := statusMutation(m, n, "task.complete", "1", "normal")
		command.Stamp.Device = mutationID(n + 2000)
		wg.Go(func() {
			r := pushOne(t, s, id, command)
			if r.Code != nil {
				t.Error(r)
			}
		})
	}
	wg.Wait()
	for _, table := range []string{"activity_completions", "economy_ledger", "characters"} {
		var count int
		s.DB.QueryRow("SELECT count(*) FROM " + table).Scan(&count)
		if count != 1 {
			t.Fatal(table, count)
		}
	}
	xp, gold, err := LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || xp != 32 || gold != 11 {
		t.Fatal(xp, gold, err)
	}
	for i, operation := range []string{"task.reopen", "task.complete", "task.cancel", "task.reopen", "task.complete"} {
		command := statusMutation(m, 510+i, operation, "1", "normal")
		r := pushOne(t, s, id, command)
		if r.Code != nil {
			t.Fatal(r)
		}
	}
	var history string
	s.DB.QueryRow("SELECT command_id FROM activity_completions").Scan(&history)
	if history != complete.ID {
		t.Fatal("history changed")
	}
	x, g, err := LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || x != xp || g != gold {
		t.Fatal("repeat award", x, g, err)
	}
	page, err := s.Pull(context.Background(), id, request.Device, 1, 1)
	if err != nil || len(page.Transactions) != 1 || len(page.Transactions[0].Changes) != 4 {
		t.Fatal(page, err)
	}
	for _, change := range page.Transactions[0].Changes {
		if !p.ValidChange(change, id.WorkspaceID, "2") {
			t.Fatal("invalid extended wire", change)
		}
	}
	snapshot, err := s.Snapshot(context.Background(), id, request.Device)
	if err != nil || len(snapshot.Changes) != 4 {
		t.Fatal(snapshot, err)
	}
	changed := complete
	changed.Payload = p.Clone(p.Entity(complete.Payload))
	changed.Payload["reward_policy"] = "legacy_none"
	if r := pushOne(t, s, id, changed); r.Code == nil || *r.Code != "MUTATION_ID_CONFLICT" {
		t.Fatal(r)
	}
}
func TestEconomyInjectedFailuresRollBackEveryEffect(t *testing.T) {
	for _, table := range []string{"activity_completions", "economy_ledger", "characters", "sync_changes", "mutation_receipts"} {
		t.Run(table, func(t *testing.T) {
			s, id, request := syncFixture(t)
			m := request.Mutations[0]
			pushOne(t, s, id, m)
			mustExec(t, s.DB, "CREATE TRIGGER injected BEFORE INSERT ON "+table+" BEGIN SELECT RAISE(ABORT,'injected'); END")
			command := statusMutation(m, 501, "task.complete", "1", "normal")
			if _, err := s.Push(context.Background(), id, p.Push{Version: 1, Device: request.Device, Mutations: []p.Mutation{command}}); err == nil {
				t.Fatal("injected failure ignored")
			}
			var status string
			s.DB.QueryRow("SELECT status FROM tasks").Scan(&status)
			if status != "open" {
				t.Fatal("partial task", status)
			}
			cursor, _ := s.Cursor(context.Background(), id.WorkspaceID)
			if cursor != "1" {
				t.Fatal("consumed revision", cursor)
			}
			for _, name := range []string{"activity_completions", "economy_ledger", "characters"} {
				var count int
				s.DB.QueryRow("SELECT count(*) FROM " + name).Scan(&count)
				if count != 0 {
					t.Fatal("partial economy", name)
				}
			}
			mustExec(t, s.DB, "DROP TRIGGER injected")
			if r := pushOne(t, s, id, command); r.Code != nil || r.Revision != "2" {
				t.Fatal("recovery", r)
			}
		})
	}
}
func TestEconomyLegacyImmutableAndSafeSnapshotRestore(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	pushOne(t, s, id, m)
	old := statusMutation(m, 501, "task.complete", "1", "normal")
	delete(old.Payload, "economy_version")
	delete(old.Payload, "completion_id")
	delete(old.Payload, "reward_policy")
	for range 2 {
		if r := pushOne(t, s, id, old); r.Code == nil || *r.Code != "OPERATION_NOT_SUPPORTED" {
			t.Fatal(r)
		}
	}
	legacy := statusMutation(m, 502, "task.complete", "1", "legacy_none")
	if r := pushOne(t, s, id, legacy); r.Code != nil {
		t.Fatal(r)
	}
	x, g, err := LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || x != 0 || g != 0 {
		t.Fatal("retroactive award", x, g, err)
	}
	for _, table := range []string{"activity_completions", "economy_ledger"} {
		for _, query := range []string{"UPDATE " + table + " SET created_at='changed'", "DELETE FROM " + table} {
			if _, err := s.DB.Exec(query); err == nil {
				t.Fatal("immutable table changed", query)
			}
		}
	}
	var path string
	s.DB.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&path)
	backup := filepath.Join(t.TempDir(), "economy.db")
	if err := SnapshotFile(context.Background(), path, backup); err != nil {
		t.Fatal(err)
	}
	restored, err := OpenSQLite(context.Background(), backup)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	copy := s
	copy.DB = restored
	if r := pushOne(t, copy, id, legacy); r.Status != "duplicate" || r.Revision != "2" {
		t.Fatal("restored retry", r)
	}
	for _, table := range []string{"activity_completions", "economy_ledger", "characters"} {
		var count int
		restored.QueryRow("SELECT count(*) FROM " + table).Scan(&count)
		if count != 1 {
			t.Fatal(table, count)
		}
	}
}
func TestEconomyServerSnapshotDeadlineAndStatusValidation(t *testing.T) {
	s, id, request := syncFixture(t)
	m := request.Mutations[0]
	entity := m.Payload["entity"].(map[string]any)
	entity["priority"] = "high"
	entity["due_date"] = "2026-11-25"
	entity["timezone"] = "Europe/Moscow"
	pushOne(t, s, id, m)
	command := statusMutation(m, 501, "task.complete", "1", "normal")
	command.Payload["completed_at"] = "2099-01-01T00:00:00Z"
	if r := pushOne(t, s, id, command); r.Code != nil {
		t.Fatal(r)
	}
	var snapshot string
	s.DB.QueryRow("SELECT calculation_snapshot FROM economy_ledger").Scan(&snapshot)
	var values map[string]any
	json.Unmarshal([]byte(snapshot), &values)
	if values["xp_awarded"] != float64(35) || values["gold_awarded"] != float64(11) || values["on_time"] != true {
		t.Fatal(values)
	}
	var completed string
	s.DB.QueryRow("SELECT completed_at FROM activity_completions").Scan(&completed)
	if completed != "2026-11-25T12:00:00Z" {
		t.Fatal("future completion", completed)
	}
	if r := pushOne(t, s, id, statusMutation(m, 502, "task.reopen", "999", "normal")); r.Code == nil || *r.Code != "INVALID_BASE_VERSION" {
		t.Fatal(r)
	}
	if r := pushOne(t, s, id, statusMutation(m, 503, "task.cancel", "1", "normal")); r.Code != nil {
		t.Fatal(r)
	}
	if r := pushOne(t, s, id, statusMutation(m, 504, "task.complete", "1", "normal")); r.Code == nil || *r.Code != "INVALID_STATE" {
		t.Fatal(r)
	}
	if r := pushOne(t, s, id, statusMutation(m, 505, "task.reopen", "1", "normal")); r.Code != nil {
		t.Fatal(r)
	}
	patch := editMutation(m, 506, "4", map[string]any{"difficulty": "epic", "priority": "critical"})
	pushOne(t, s, id, patch)
	if r := pushOne(t, s, id, statusMutation(m, 507, "task.complete", "1", "normal")); r.Code != nil {
		t.Fatal(r)
	}
	x, g, err := LedgerTotals(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || x != 35 || g != 11 {
		t.Fatal("snapshot repriced", x, g, err)
	}
	// Strict HTTP boundary does not accept economy CRUD, client snapshots, or sums.
	bad := statusMutation(m, 508, "task.complete", "1", "normal")
	bad.Payload["xp_delta"] = 999
	if p.ValidatePayload(bad, id.WorkspaceID) == nil {
		t.Fatal("client sum accepted")
	}
	bad.Kind = "character"
	raw, _ := json.Marshal(p.Push{Version: 1, Device: request.Device, Mutations: []p.Mutation{bad}})
	if _, err := p.ParsePush(raw); err == nil {
		t.Fatal("economy CRUD accepted")
	}
	// Stored corruption is rejected rather than used for another award.
	mustExec(t, s.DB, "UPDATE characters SET xp_total=999")
	if _, err := s.Snapshot(context.Background(), id, request.Device); err == nil {
		t.Fatal("corrupt projection returned")
	}
	if _, err := s.Push(context.Background(), id, p.Push{Version: 1, Device: request.Device, Mutations: []p.Mutation{statusMutation(m, 509, "task.complete", "1", "normal")}}); err == nil {
		t.Fatal("corrupt projection used")
	}
}
