package storage

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"sync"
	"testing"

	"questlog/backend/internal/rpg"
	p "questlog/backend/internal/syncprotocol"
)

func createKind(original p.Mutation, n int, kind string, overrides map[string]any) p.Mutation {
	m := editMutation(original, n, "0", nil)
	m.Operation, m.Kind, m.EntityID = "entity.create", kind, mutationID(n+10000)
	e := map[string]any{}
	for _, field := range p.EntityFields(kind) {
		e[field] = original.Payload["entity"].(map[string]any)[field]
	}
	e["id"] = m.EntityID
	if kind == "project" || kind == "tag" || kind == "character_stat" {
		e["color"] = "#FF5500"
	}
	if kind == "project" {
		e["description"], e["icon"] = "", ""
	}
	if kind == "character_stat" {
		e["key"], e["xp_total"], e["icon"] = fmt.Sprint("stat", n), 0, ""
	}
	for key, value := range overrides {
		e[key] = value
	}
	m.Payload = map[string]any{"entity": e}
	return m
}

func mustApply(t *testing.T, receipt p.Receipt) {
	t.Helper()
	if receipt.Code != nil || receipt.Status != "applied" {
		code := ""
		if receipt.Code != nil {
			code = *receipt.Code
		}
		t.Fatal("not applied", receipt.Status, code)
	}
}

func TestStatMetadataKeyConflictLWWDeleteRestoreAndNoSeeds(t *testing.T) {
	s, id, request := syncFixture(t)
	root := request.Mutations[0]
	data, err := loadDataset(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || len(data["character_stat"]) != 0 {
		t.Fatal("implicit defaults", data, err)
	}
	stat := createKind(root, 20000, "character_stat", map[string]any{"key": "int", "title": "Интеллект"})
	first := pushOne(t, s, id, stat)
	mustApply(t, first)
	if retry := pushOne(t, s, id, stat); retry.Status != "duplicate" || retry.Revision != first.Revision {
		t.Fatal(retry)
	}
	for i, patch := range []map[string]any{{"key": "new"}, {"xp_total": 100}, {"title": "new", "xp_total": 0}} {
		r := pushOne(t, s, id, editMutation(stat, 20100+i, "1", patch))
		if r.Code == nil || *r.Code != "INVALID_ENTITY" {
			t.Fatal("protected field editable", r)
		}
	}
	newer := editMutation(stat, 20110, "1", map[string]any{"title": "Знания"})
	newer.Stamp.Wall = 100
	mustApply(t, pushOne(t, s, id, newer))
	older := editMutation(stat, 20111, "1", map[string]any{"title": "Устаревшее"})
	older.Stamp.Wall = 0
	if r := pushOne(t, s, id, older); r.Status != "merged" {
		t.Fatal(r)
	}
	del := editMutation(stat, 20112, "3", nil)
	del.Operation, del.Payload = "entity.delete", map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	mustApply(t, pushOne(t, s, id, del))
	conflict := createKind(root, 20113, "character_stat", map[string]any{"key": "int"})
	for range 2 {
		r := pushOne(t, s, id, conflict)
		if r.Code == nil || *r.Code != "STAT_KEY_CONFLICT" || r.Revision != "0" {
			t.Fatal("tombstone freed key", r)
		}
	}
	var deleted string
	if err := s.DB.QueryRow("SELECT deleted_at FROM character_stats WHERE id=?", stat.EntityID).Scan(&deleted); err != nil {
		t.Fatal(err)
	}
	restore := editMutation(stat, 20114, "4", nil)
	restore.Operation, restore.Payload = "entity.restore", map[string]any{"deleted_at": nil, "expected_deleted_at": deleted, "tombstone_sync_version": "3"}
	if r := pushOne(t, s, id, restore); r.Code == nil || *r.Code != "STALE_RESTORE" {
		t.Fatal(r)
	}
	restore.ID, restore.Stamp.Mutation = mutationID(20115), mutationID(20115)
	restore.Payload["tombstone_sync_version"] = "4"
	mustApply(t, pushOne(t, s, id, restore))
	data, err = loadDataset(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || data["character_stat"][stat.EntityID]["title"] != "Знания" || data["character_stat"][stat.EntityID]["xp_total"] != int64(0) {
		t.Fatal(data, err)
	}
}

func TestStatConcurrentUniqueKeyNoHiddenMerge(t *testing.T) {
	s, id, request := syncFixture(t)
	var wg sync.WaitGroup
	results := make(chan p.Receipt, 2)
	for n := 20200; n < 20202; n++ {
		m := createKind(request.Mutations[0], n, "character_stat", map[string]any{"key": "int"})
		m.Stamp.Device = mutationID(n + 20000)
		m.Payload["entity"].(map[string]any)["updated_by_device_id"] = m.Stamp.Device
		wg.Go(func() { results <- pushOne(t, s, id, m) })
	}
	wg.Wait()
	close(results)
	applied, rejected := 0, 0
	for r := range results {
		if r.Code == nil {
			applied++
		} else if *r.Code == "STAT_KEY_CONFLICT" {
			rejected++
		} else {
			t.Fatal(r)
		}
	}
	if applied != 1 || rejected != 1 {
		t.Fatal("key race", applied, rejected)
	}
	cursor, err := s.Cursor(context.Background(), id.WorkspaceID)
	if err != nil || cursor != "1" {
		t.Fatal("rejection consumed revision", cursor, err)
	}
}

func TestStatReferencesMissingForeignAndTombstoneGuards(t *testing.T) {
	for _, kind := range []string{"task", "project", "tag"} {
		t.Run(kind, func(t *testing.T) {
			s, id, r := syncFixture(t)
			stat := createKind(r.Mutations[0], 20300, "character_stat", nil)
			field := "default_stat_id"
			if kind == "task" {
				field = "stat_id"
			}
			owner := createKind(r.Mutations[0], 20301, kind, map[string]any{field: stat.EntityID})
			if result := pushOne(t, s, id, owner); result.Status != "blocked_dependency" {
				t.Fatal(result)
			}
			// A foreign workspace has the same UUID; it must not satisfy the ref.
			foreign := id
			foreign.WorkspaceID = fmt.Sprintf("%064x", 11)
			if err := (WorkspaceStore{DB: s.DB}).Bootstrap(context.Background(), foreign); err != nil {
				t.Fatal(err)
			}
			other := stat
			other.Payload = map[string]any{"entity": map[string]any(p.Clone(p.Entity(stat.Payload["entity"].(map[string]any))))}
			other.Payload["entity"].(map[string]any)["workspace_id"] = foreign.WorkspaceID
			mustApply(t, pushOne(t, s, foreign, other))
			if result := pushOne(t, s, id, owner); result.Status != "blocked_dependency" {
				t.Fatal("cross-workspace ref", result)
			}
			mustApply(t, pushOne(t, s, id, stat))
			mustApply(t, pushOne(t, s, id, owner))
			del := editMutation(stat, 20302, "1", nil)
			del.Operation, del.Payload = "entity.delete", map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
			if result := pushOne(t, s, id, del); result.Code == nil || *result.Code != "HAS_REFERENCES" {
				t.Fatal(result)
			}
			ownerDel := editMutation(owner, 20303, "2", nil)
			ownerDel.Operation, ownerDel.Payload = "entity.delete", del.Payload
			mustApply(t, pushOne(t, s, id, ownerDel))
			del.ID, del.Stamp.Mutation = mutationID(20304), mutationID(20304)
			if result := pushOne(t, s, id, del); result.Code == nil || *result.Code != "HAS_REFERENCES" {
				t.Fatal("tombstone ref ignored", result)
			}
			free := createKind(r.Mutations[0], 20305, "character_stat", nil)
			mustApply(t, pushOne(t, s, id, free))
			freeDel := editMutation(free, 20306, "4", nil)
			freeDel.Operation, freeDel.Payload = "entity.delete", del.Payload
			mustApply(t, pushOne(t, s, id, freeDel))
			bad := createKind(r.Mutations[0], 20307, kind, map[string]any{field: free.EntityID})
			if result := pushOne(t, s, id, bad); result.Code == nil || *result.Code != "TOMBSTONE" {
				t.Fatal(result)
			}
		})
	}
}

func TestStatAssignmentPrecedenceTagsGlobalLegacyAndAtomicWire(t *testing.T) {
	for _, choice := range []string{"explicit", "project", "tag", "global", "legacy"} {
		t.Run(choice, func(t *testing.T) {
			s, id, r := syncFixture(t)
			original := r.Mutations[0]
			stats := []p.Mutation{createKind(original, 20400, "character_stat", nil), createKind(original, 20401, "character_stat", nil), createKind(original, 20402, "character_stat", nil)}
			for _, stat := range stats {
				mustApply(t, pushOne(t, s, id, stat))
			}
			project := createKind(original, 20403, "project", nil)
			if choice == "explicit" || choice == "project" || choice == "legacy" {
				project.Payload["entity"].(map[string]any)["default_stat_id"] = stats[1].EntityID
			}
			mustApply(t, pushOne(t, s, id, project))
			low := createKind(original, 20404, "tag", map[string]any{"title": "Я последний по названию"})
			high := createKind(original, 20405, "tag", map[string]any{"title": "А первый по названию"})
			if choice != "global" {
				low.Payload["entity"].(map[string]any)["default_stat_id"] = stats[2].EntityID
				high.Payload["entity"].(map[string]any)["default_stat_id"] = stats[0].EntityID
			}
			mustApply(t, pushOne(t, s, id, low))
			mustApply(t, pushOne(t, s, id, high))
			task := createKind(original, 20406, "task", map[string]any{"project_id": project.EntityID, "tag_ids": []any{high.EntityID, low.EntityID}, "priority": "high", "due_date": "2026-11-25"})
			if choice == "explicit" {
				task.Payload["entity"].(map[string]any)["stat_id"] = stats[0].EntityID
			}
			mustApply(t, pushOne(t, s, id, task))
			policy := "normal"
			if choice == "legacy" {
				policy = "legacy_none"
			}
			complete := statusMutation(task, 20407, "task.complete", "7", policy)
			result := pushOne(t, s, id, complete)
			mustApply(t, result)
			var want any
			switch choice {
			case "explicit":
				want = stats[0].EntityID
			case "project":
				want = stats[1].EntityID
			case "tag":
				want = stats[2].EntityID
			}
			data, err := loadDataset(context.Background(), s.DB, id.WorkspaceID)
			if err != nil {
				t.Fatal(err)
			}
			economy, err := loadEconomy(context.Background(), s.DB, id.WorkspaceID, data)
			if err != nil {
				t.Fatal(err)
			}
			history := economy["activity_completion"][complete.Payload["completion_id"].(string)]
			if history["stat_id_snapshot"] != want {
				t.Fatal("wrong assignment", history, want)
			}
			for _, ledger := range economy["economy_ledger"] {
				if ledger["stat_id"] != want {
					t.Fatal(ledger)
				}
			}
			totals, err := RebuildLedgerProjection(context.Background(), s.DB, id.WorkspaceID)
			wantXP, wantGold := int64(35), int64(11)
			if choice == "legacy" {
				wantXP, wantGold = 0, 0
			}
			if err != nil || totals.XP != wantXP || totals.Gold != wantGold {
				t.Fatal(totals, err)
			}
			for _, stat := range stats {
				xp := int64(0)
				if want == stat.EntityID {
					xp = wantXP
				}
				if data["character_stat"][stat.EntityID]["xp_total"] != xp || totals.StatXP[stat.EntityID] != xp {
					t.Fatal("stat total", stat.EntityID, data, totals)
				}
			}
			page, err := s.Pull(context.Background(), id, r.Device, 7, 1)
			changes := 4
			if want != nil {
				changes++
			}
			if err != nil || len(page.Transactions) != 1 || len(page.Transactions[0].Changes) != changes {
				t.Fatal(page, err)
			}
			for _, change := range page.Transactions[0].Changes {
				if !p.ValidChange(change, id.WorkspaceID, result.Revision) {
					t.Fatal(change)
				}
			}
		})
	}
}

func TestStatLifetimeAwardMetadataAfterProjectionAndReassignment(t *testing.T) {
	s, id, r := syncFixture(t)
	a, b := createKind(r.Mutations[0], 20500, "character_stat", nil), createKind(r.Mutations[0], 20501, "character_stat", nil)
	mustApply(t, pushOne(t, s, id, a))
	mustApply(t, pushOne(t, s, id, b))
	task := createKind(r.Mutations[0], 20502, "task", map[string]any{"stat_id": a.EntityID})
	mustApply(t, pushOne(t, s, id, task))
	complete := statusMutation(task, 20503, "task.complete", "3", "normal")
	first := pushOne(t, s, id, complete)
	mustApply(t, first)
	if r := pushOne(t, s, id, complete); r.Status != "duplicate" || r.Revision != first.Revision {
		t.Fatal(r)
	}
	var wg sync.WaitGroup
	for n := 20504; n < 20512; n++ {
		command := statusMutation(task, n, "task.complete", "3", "normal")
		command.Stamp.Device = mutationID(n + 20000)
		wg.Go(func() {
			if r := pushOne(t, s, id, command); r.Code != nil {
				t.Error(r)
			}
		})
	}
	wg.Wait()
	// Metadata causality is per group; a projection revision must not reset XP or freeze title edits.
	patch := editMutation(a, 20512, "1", map[string]any{"title": "Новое название"})
	patch.Stamp.Wall = 0
	mustApply(t, pushOne(t, s, id, patch))
	mustApply(t, pushOne(t, s, id, editMutation(task, 20513, "12", map[string]any{"stat_id": b.EntityID})))
	for i, operation := range []string{"task.reopen", "task.complete", "task.cancel", "task.reopen", "task.complete"} {
		mustApply(t, pushOne(t, s, id, statusMutation(task, 20514+i, operation, "3", "normal")))
	}
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM economy_ledger").Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	totals, err := RebuildLedgerProjection(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || totals.XP != 32 || totals.Gold != 11 || totals.StatXP[a.EntityID] != 32 || totals.StatXP[b.EntityID] != 0 {
		t.Fatal("reassigned past XP", totals, err)
	}
	data, err := loadDataset(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || data["character_stat"][a.EntityID]["xp_total"] != int64(32) || data["character_stat"][a.EntityID]["title"] != "Новое название" {
		t.Fatal(data, err)
	}
	mustApply(t, pushOne(t, s, id, editMutation(task, 20519, "19", map[string]any{"stat_id": nil})))
	del := editMutation(a, 20520, "13", nil)
	del.Operation, del.Payload = "entity.delete", map[string]any{"deleted_at": "2026-11-25T12:00:00Z"}
	if r := pushOne(t, s, id, del); r.Code == nil || *r.Code != "HAS_REFERENCES" {
		t.Fatal("history/ledger references lost", r)
	}
	// SQLite snapshot/new-path restore keeps stat XP and exact duplicate receipts.
	var source string
	if err := s.DB.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&source); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "stats.db")
	if err := SnapshotFile(context.Background(), source, path); err != nil {
		t.Fatal(err)
	}
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	copy := s
	copy.DB = db
	if retry := pushOne(t, copy, id, complete); retry.Status != "duplicate" || retry.Revision != first.Revision {
		t.Fatal(retry)
	}
	if _, err := copy.Snapshot(context.Background(), id, r.Device); err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentFirstStatAwardAcrossConnections(t *testing.T) {
	s, id, r := syncFixture(t)
	stat := createKind(r.Mutations[0], 21000, "character_stat", nil)
	mustApply(t, pushOne(t, s, id, stat))
	task := createKind(r.Mutations[0], 21001, "task", map[string]any{"stat_id": stat.EntityID, "priority": "high", "due_date": "2026-11-25"})
	mustApply(t, pushOne(t, s, id, task))
	var path string
	if err := s.DB.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&path); err != nil {
		t.Fatal(err)
	}
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	other := s
	other.DB = db
	commands := []p.Mutation{statusMutation(task, 21002, "task.complete", "2", "normal"), statusMutation(task, 21003, "task.complete", "2", "normal")}
	commands[1].Stamp.Device = mutationID(31003)
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make([]p.PushResponse, 2)
	errors := make([]error, 2)
	for i, store := range []SyncStore{s, other} {
		wg.Go(func() {
			<-start
			results[i], errors[i] = store.Push(context.Background(), id, p.Push{Version: 1, Device: commands[i].Stamp.Device, Mutations: []p.Mutation{commands[i]}})
		})
	}
	close(start)
	wg.Wait()
	for i := range results {
		if errors[i] != nil {
			t.Fatal(errors[i])
		}
		mustApply(t, results[i].Results[0])
		if retry := pushOne(t, s, id, commands[i]); retry.Status != "duplicate" || retry.Revision != results[i].Results[0].Revision {
			t.Fatal("lost ack retry", retry)
		}
	}
	totals, err := RebuildLedgerProjection(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || totals.XP != 35 || totals.Gold != 11 || totals.StatXP[stat.EntityID] != 35 {
		t.Fatal("two first awards", totals, err)
	}
	var command string
	if err := s.DB.QueryRow("SELECT command_id FROM activity_completions").Scan(&command); err != nil || command != commands[0].ID && command != commands[1].ID {
		t.Fatal(command, err)
	}
	if _, err := s.Snapshot(context.Background(), id, r.Device); err != nil {
		t.Fatal(err)
	}
}

func TestStatGroupZeroAndPreLedgerCompletedNoBackPay(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprint(legacy), func(t *testing.T) {
			s, id, r := syncFixture(t)
			stat := createKind(r.Mutations[0], 20600, "character_stat", nil)
			mustApply(t, pushOne(t, s, id, stat))
			parent := createKind(r.Mutations[0], 20601, "task", map[string]any{"stat_id": stat.EntityID})
			mustApply(t, pushOne(t, s, id, parent))
			if legacy {
				mustExec(t, s.DB, "UPDATE tasks SET status='completed',completed_at='2026-11-25T11:00:00Z' WHERE id=?", parent.EntityID)
			} else {
				child := createKind(r.Mutations[0], 20602, "task", map[string]any{"parent_task_id": parent.EntityID})
				mustApply(t, pushOne(t, s, id, child))
			}
			mustApply(t, pushOne(t, s, id, statusMutation(parent, 20603, "task.complete", "2", "normal")))
			data, err := loadDataset(context.Background(), s.DB, id.WorkspaceID)
			if err != nil {
				t.Fatal(err)
			}
			economy, err := loadEconomy(context.Background(), s.DB, id.WorkspaceID, data)
			if err != nil {
				t.Fatal(err)
			}
			for _, ledger := range economy["economy_ledger"] {
				var want any
				if !legacy {
					want = stat.EntityID
				}
				if ledger["xp_delta"] != int64(0) || ledger["stat_xp_delta"] != int64(0) || ledger["stat_id"] != want {
					t.Fatal("zero/legacy stat", ledger)
				}
			}
		})
	}
}

func TestStatCompletionFailuresRollbackAllRowsAndRetry(t *testing.T) {
	for _, target := range []string{"character_stats", "activity_completions", "economy_ledger", "characters", "sync_changes", "mutation_receipts"} {
		t.Run(target, func(t *testing.T) {
			s, id, r := syncFixture(t)
			stat := createKind(r.Mutations[0], 20700, "character_stat", nil)
			mustApply(t, pushOne(t, s, id, stat))
			task := createKind(r.Mutations[0], 20701, "task", map[string]any{"stat_id": stat.EntityID})
			mustApply(t, pushOne(t, s, id, task))
			before := map[string]string{}
			tables := []string{"character_stats", "tasks", "activity_completions", "economy_ledger", "characters", "sync_heads", "sync_changes", "mutation_receipts", "entity_field_stamps", "devices"}
			for _, name := range tables {
				before[name] = sqlRowsJSON(t, s.DB, "SELECT * FROM "+name+" ORDER BY 1,2")
			}
			event := "INSERT"
			if target == "character_stats" {
				event = "UPDATE"
			}
			mustExec(t, s.DB, "CREATE TRIGGER injected_stat BEFORE "+event+" ON "+target+" BEGIN SELECT RAISE(ABORT,'injected'); END")
			command := statusMutation(task, 20702, "task.complete", "2", "normal")
			if _, err := s.Push(context.Background(), id, p.Push{Version: 1, Device: r.Device, Mutations: []p.Mutation{command}}); err == nil {
				t.Fatal("injection ignored")
			}
			for _, name := range tables {
				if after := sqlRowsJSON(t, s.DB, "SELECT * FROM "+name+" ORDER BY 1,2"); after != before[name] {
					t.Fatal("partial transaction", name)
				}
			}
			mustExec(t, s.DB, "DROP TRIGGER injected_stat")
			result := pushOne(t, s, id, command)
			mustApply(t, result)
			if result.Revision != "3" {
				t.Fatal(result)
			}
			if _, err := s.Snapshot(context.Background(), id, r.Device); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestStatCorruptionRejectedWithoutRepairOrCursorAdvance(t *testing.T) {
	for _, corruption := range []string{"xp", "snapshot", "orphan"} {
		t.Run(corruption, func(t *testing.T) {
			s, id, r := syncFixture(t)
			a, b := createKind(r.Mutations[0], 20800, "character_stat", nil), createKind(r.Mutations[0], 20801, "character_stat", nil)
			mustApply(t, pushOne(t, s, id, a))
			mustApply(t, pushOne(t, s, id, b))
			task := createKind(r.Mutations[0], 20802, "task", map[string]any{"stat_id": a.EntityID})
			mustApply(t, pushOne(t, s, id, task))
			mustApply(t, pushOne(t, s, id, statusMutation(task, 20803, "task.complete", "3", "normal")))
			switch corruption {
			case "xp":
				mustExec(t, s.DB, "UPDATE character_stats SET xp_total=999 WHERE id=?", a.EntityID)
			case "snapshot":
				mustExec(t, s.DB, "DROP TRIGGER completions_no_update")
				mustExec(t, s.DB, "UPDATE activity_completions SET stat_id_snapshot=?", b.EntityID)
			case "orphan":
				mustExec(t, s.DB, "PRAGMA foreign_keys=OFF")
				mustExec(t, s.DB, "DELETE FROM character_stats WHERE id=?", a.EntityID)
				mustExec(t, s.DB, "PRAGMA foreign_keys=ON")
			}
			before := sqlRowsJSON(t, s.DB, "SELECT * FROM character_stats ORDER BY id")
			if _, err := s.Snapshot(context.Background(), id, r.Device); err == nil {
				t.Fatal("corruption returned")
			}
			patch := editMutation(b, 20804, "2", map[string]any{"title": "Do not repair"})
			if _, err := s.Push(context.Background(), id, p.Push{Version: 1, Device: r.Device, Mutations: []p.Mutation{patch}}); err == nil {
				t.Fatal("corrupt data used")
			}
			if after := sqlRowsJSON(t, s.DB, "SELECT * FROM character_stats ORDER BY id"); after != before {
				t.Fatal("silent repair")
			}
			cursor, err := s.Cursor(context.Background(), id.WorkspaceID)
			if err != nil || cursor != "4" {
				t.Fatal(cursor, err)
			}
		})
	}
}

func TestStatProjectionCandidateOverflowAndMetadataDoesNotWriteXP(t *testing.T) {
	s, id, r := syncFixture(t)
	stat := createKind(r.Mutations[0], 20900, "character_stat", nil)
	mustApply(t, pushOne(t, s, id, stat))
	data, err := loadDataset(context.Background(), s.DB, id.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	data["character_stat"][stat.EntityID]["xp_total"] = rpg.MaxTotal
	task := p.Entity{"stat_id": stat.EntityID}
	if _, code, err := prepareStatAward(data, task, "normal", r.Device, "2", s.now(), 1); code != "ECONOMY_OVERFLOW" || err != nil {
		t.Fatal(code, err)
	}
	// Even an internal metadata UPSERT cannot change the protected XP/key columns.
	e := p.Clone(data["character_stat"][stat.EntityID])
	e["key"], e["xp_total"] = "wrong", int64(100)
	c, err := s.DB.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if err := writeEntity(context.Background(), c, "character_stat", e); err != nil {
		c.Close()
		t.Fatal(err)
	}
	c.Close()
	data, err = loadDataset(context.Background(), s.DB, id.WorkspaceID)
	if err != nil || data["character_stat"][stat.EntityID]["xp_total"] != int64(0) || data["character_stat"][stat.EntityID]["key"] != fmt.Sprint("stat", 20900) {
		t.Fatal(data, err)
	}
	// Canonical encoding still rejects fractional or unsafe numeric XP in create.
	bad := stat
	e["sync_version"] = "0"
	bad.Payload = map[string]any{"entity": map[string]any(e)}
	encoded, _ := json.Marshal(p.Push{Version: 1, Device: r.Device, Mutations: []p.Mutation{bad}})
	parsed, err := p.ParsePush(encoded)
	if err != nil || p.ValidatePayload(parsed.Mutations[0], id.WorkspaceID) == nil {
		t.Fatal("nonzero create XP accepted", err)
	}
}
