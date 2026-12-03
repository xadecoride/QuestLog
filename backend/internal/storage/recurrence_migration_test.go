package storage

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func frozenSQL004(t *testing.T) (*sql.DB, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "frozen004.db")
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	mustExec(t, db, "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT")
	for i := 0; i < 4; i++ {
		raw, err := migrationFiles.ReadFile(migrationNames[i])
		if err != nil {
			t.Fatal(err)
		}
		mustExec(t, db, string(raw))
		mustExec(t, db, "INSERT INTO schema_migrations VALUES(?,?,'frozen004')", i+1, migrationChecksum(raw))
	}
	return db, path
}

func seedSQL004Fixture(t *testing.T, db *sql.DB) string {
	t.Helper()
	ws := strings.Repeat("a", 64)
	mustExec(t, db, "INSERT INTO workspaces VALUES(?,zeroblob(32),'original')", ws)
	mustExec(t, db, "INSERT INTO character_stats(workspace_id,id,created_at,updated_at,updated_by_device_id,key,title,icon,color,xp_total,sort_key) VALUES(?,'stat','original','original','device','intellect','Интеллект','','#FF5500',30,'V')", ws)
	mustExec(t, db, "INSERT INTO projects(workspace_id,id,created_at,updated_at,updated_by_device_id,title,description,color,icon,sort_key,default_stat_id,sync_version) VALUES(?,'project','original','original','device','Проект','original','#FF5500','','V','stat',41)", ws)
	mustExec(t, db, "INSERT INTO sections(workspace_id,id,created_at,updated_at,updated_by_device_id,project_id,title,sort_key) VALUES(?,'section','original','original','device','project','Раздел','V')", ws)
	mustExec(t, db, "INSERT INTO tags(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color,default_stat_id) VALUES(?,'tag','original','original','device','Тег','#FF5500','stat')", ws)
	insertTask(t, db, ws, "parent", "project", "section", nil)
	insertTask(t, db, ws, "child", "project", "section", "parent")
	mustExec(t, db, "UPDATE tasks SET sync_version=41,stat_id='stat' WHERE workspace_id=?", ws)
	mustExec(t, db, "INSERT INTO task_tags VALUES(?,'child','tag')", ws)
	mustExec(t, db, `INSERT INTO activity_completions VALUES(?,'history','task','child','2026-11-25T10:00:00Z','medium','high','{"due_date": null}','stat','rpg-v1','command','original',41)`, ws)
	mustExec(t, db, `INSERT INTO economy_ledger VALUES(?,'ledger','task:child','completion','history',32,11,'stat',32,'rpg-v1','{"xp_awarded":32, "note":"保持"}','original',41)`, ws)
	mustExec(t, db, "INSERT INTO characters VALUES(?,'character','original','original',NULL,41,'device','Герой',32,11)", ws)
	mustExec(t, db, "INSERT INTO devices VALUES(?,'device','original','original',40)", ws)
	mustExec(t, db, "INSERT INTO sync_heads VALUES(?,41,3)", ws)
	mustExec(t, db, "INSERT INTO sync_changes VALUES(?,41,'{\"original\":true}','original')", ws)
	mustExec(t, db, "INSERT INTO mutation_receipts VALUES(?,'mutation',?,'{\"status\":\"applied\"}',41,'original')", ws, strings.Repeat("b", 64))
	mustExec(t, db, "INSERT INTO entity_field_stamps VALUES(?,'task','child','text',41,123,2,'device','mutation')", ws)
	return ws
}

var sql004FixtureTables = []string{
	"workspaces", "projects", "sections", "tags", "tasks", "task_tags", "character_stats",
	"activity_completions", "economy_ledger", "characters", "devices", "sync_heads",
	"sync_changes", "mutation_receipts", "entity_field_stamps",
}

func TestSQL004To005PreservesNonemptyRowsAndReleasedChecksums(t *testing.T) {
	ctx := context.Background()
	db, path := frozenSQL004(t)
	seedSQL004Fixture(t, db)
	before := map[string]string{}
	for _, table := range sql004FixtureTables {
		before[table] = sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2")
	}
	checksums := sqlRowsJSON(t, db, "SELECT * FROM schema_migrations WHERE version<=4 ORDER BY version")
	if err := Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	assertForeignKeysOn(t, db)
	for _, table := range sql004FixtureTables {
		if after := sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2"); after != before[table] {
			t.Fatal("rows changed", table, before[table], after)
		}
	}
	if after := sqlRowsJSON(t, db, "SELECT * FROM schema_migrations WHERE version<=4 ORDER BY version"); after != checksums {
		t.Fatal("released migration rewritten")
	}
	for _, table := range []string{"habits", "habit_tags", "schedule_revisions", "task_occurrences", "habit_logs", "habit_streaks"} {
		if rows := sqlRowsJSON(t, db, "SELECT * FROM "+table); rows != "[]" {
			t.Fatal("migration seeded", table, rows)
		}
	}
	for _, query := range []string{
		"UPDATE activity_completions SET completed_at='changed'", "DELETE FROM activity_completions",
		"UPDATE economy_ledger SET xp_delta=0", "DELETE FROM economy_ledger",
	} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("immutable trigger lost", query)
		}
	}
	if err := Migrate(ctx, db); err != nil {
		t.Fatal("repeat migration", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenSQLite(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if err := Migrate(ctx, reopened); err != nil {
		t.Fatal("reopen migration", err)
	}
	assertForeignKeysOn(t, reopened)
}

func TestSQL005CollisionRollbackPreservesSchemaRowsAndFKMode(t *testing.T) {
	for _, name := range []string{
		"habits", "habit_tags", "schedule_revisions", "task_occurrences", "habit_logs", "habit_streaks",
		"_questlog_v5_tasks", "_questlog_v5_completions", "_questlog_v5_ledger",
	} {
		t.Run(name, func(t *testing.T) {
			db, _ := frozenSQL004(t)
			seedSQL004Fixture(t, db)
			mustExec(t, db, "CREATE TABLE "+name+"(private_text TEXT)")
			mustExec(t, db, "INSERT INTO "+name+" VALUES('preserve')")
			schema := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name")
			rows := map[string]string{}
			for _, table := range []string{"tasks", "activity_completions", "economy_ledger"} {
				rows[table] = sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2")
			}
			if err := Migrate(context.Background(), db); err == nil {
				t.Fatal("unknown table overwritten")
			}
			assertForeignKeysOn(t, db)
			if after := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"); after != schema {
				t.Fatal("partial schema committed")
			}
			for table, before := range rows {
				if after := sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2"); after != before {
					t.Fatal("rows changed", table)
				}
			}
			if got := sqlRowsJSON(t, db, "SELECT * FROM "+name); got != `[["preserve"]]` {
				t.Fatal("unknown work lost", got)
			}
			if _, err := db.Exec("UPDATE tasks SET recurrence='{}'"); err == nil {
				t.Fatal("old recurrence CHECK lost after rollback")
			}
			var count int
			if err := db.QueryRow("SELECT count(*) FROM schema_migrations").Scan(&count); err != nil || count != 4 {
				t.Fatal("partial migration committed", count, err)
			}
		})
	}
}

func TestSQL005RejectsUnknownRebuildObjects(t *testing.T) {
	for _, ddl := range []string{
		"CREATE INDEX user_task_title ON tasks(title)",
		"CREATE TRIGGER user_completion_trigger AFTER INSERT ON activity_completions BEGIN SELECT 1; END",
		"CREATE INDEX user_ledger_source ON economy_ledger(source_id)",
	} {
		t.Run(ddl, func(t *testing.T) {
			db, _ := frozenSQL004(t)
			mustExec(t, db, ddl)
			before := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name")
			if err := Migrate(context.Background(), db); err == nil || !strings.Contains(err.Error(), "unsupported object") {
				t.Fatal("unknown object discarded", err)
			}
			if after := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"); after != before {
				t.Fatal("unknown schema changed")
			}
			assertForeignKeysOn(t, db)
		})
	}

	// SQL004 must still reject an object that only SQL005 is allowed to rebuild.
	db, _ := frozenSQL003(t)
	mustExec(t, db, "CREATE INDEX ledger_stat ON economy_ledger(source_id)")
	if err := Migrate(context.Background(), db); err == nil || !strings.Contains(err.Error(), "unsupported object") {
		t.Fatal("SQL004 rebuild guard weakened", err)
	}
}

func TestSQL005ForeignKeyCorruptionFailsWithoutRepair(t *testing.T) {
	db, _ := frozenSQL004(t)
	mustExec(t, db, "PRAGMA foreign_keys=OFF")
	insertTask(t, db, strings.Repeat("a", 64), "orphan", nil, nil, nil)
	mustExec(t, db, "PRAGMA foreign_keys=ON")
	schema := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name")
	rows := sqlRowsJSON(t, db, "SELECT * FROM tasks")
	if err := Migrate(context.Background(), db); err == nil || !strings.Contains(err.Error(), "foreign key violation") {
		t.Fatal("corrupt data accepted", err)
	}
	assertForeignKeysOn(t, db)
	if after := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"); after != schema {
		t.Fatal("corrupt migration partially committed")
	}
	if after := sqlRowsJSON(t, db, "SELECT * FROM tasks"); after != rows {
		t.Fatal("data silently repaired")
	}
}

func TestSQL005RecurrenceHabitConstraintsAndImmutableRows(t *testing.T) {
	db, _ := testDB(t)
	a, b := strings.Repeat("a", 64), strings.Repeat("b", 64)
	for _, ws := range []string{a, b} {
		mustExec(t, db, "INSERT INTO workspaces VALUES(?,zeroblob(32),'now')", ws)
	}
	for _, fixture := range []struct{ ws, suffix string }{{a, "a"}, {b, "b"}} {
		mustExec(t, db, "INSERT INTO character_stats(workspace_id,id,created_at,updated_at,updated_by_device_id,key,title,icon,color,sort_key) VALUES(?,?,'now','now','device',?,'stat','','#FF5500','V')", fixture.ws, "stat"+fixture.suffix, "stat"+fixture.suffix)
		mustExec(t, db, "INSERT INTO projects(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color,icon,sort_key) VALUES(?,?,'now','now','device','project','#FF5500','','V')", fixture.ws, "project"+fixture.suffix)
		mustExec(t, db, "INSERT INTO tags(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color) VALUES(?,?,'now','now','device','tag','#FF5500')", fixture.ws, "tag"+fixture.suffix)
		insertTask(t, db, fixture.ws, "task"+fixture.suffix, nil, nil, nil)
	}
	mustExec(t, db, "UPDATE tasks SET recurrence='{}' WHERE workspace_id=?", a)
	for _, recurrence := range []string{"[]", "null", "not-json"} {
		if _, err := db.Exec("UPDATE tasks SET recurrence=? WHERE workspace_id=?", recurrence, a); err == nil {
			t.Fatal("invalid task recurrence accepted", recurrence)
		}
	}

	habit := "INSERT INTO habits(workspace_id,id,created_at,updated_at,updated_by_device_id,project_id,title,stat_id,difficulty,recurrence,active_from,shield_enabled) VALUES(?,?,'now','now','device',?,'habit',?,'medium',?,'2026-11-26',?)"
	mustExec(t, db, habit, a, "habit", "projecta", "stata", "{}", 0)
	mustExec(t, db, habit, b, "habit", "projectb", "statb", "{}", 1)
	for _, args := range [][]any{
		{b, "cross-project", "projecta", "statb", "{}", 0},
		{b, "cross-stat", "projectb", "stata", "{}", 0},
		{a, "null-recurrence", "projecta", "stata", nil, 0},
		{a, "array-recurrence", "projecta", "stata", "[]", 0},
		{a, "invalid-recurrence", "projecta", "stata", "bad", 0},
		{a, "invalid-shield", "projecta", "stata", "{}", 2},
	} {
		if _, err := db.Exec(habit, args...); err == nil {
			t.Fatal("invalid habit accepted", args)
		}
	}
	if _, err := db.Exec("UPDATE habits SET active_from='2026-1-26' WHERE workspace_id=?", a); err == nil {
		t.Fatal("non-canonical active_from accepted")
	}
	mustExec(t, db, "INSERT INTO habit_tags VALUES(?,'habit','taga')", a)
	for _, args := range [][]any{{a, "habit", "taga"}, {b, "habit", "taga"}} {
		if _, err := db.Exec("INSERT INTO habit_tags VALUES(?,?,?)", args...); err == nil {
			t.Fatal("duplicate/cross-workspace habit tag accepted", args)
		}
	}

	revision := "INSERT INTO schedule_revisions VALUES(?,?,'task',?,'2026-11-26T09:00:00','UTC','FREQ=DAILY','2026-11-26T09:00:00','now',1)"
	mustExec(t, db, revision, a, "revision", "taska")
	mustExec(t, db, revision, b, "revision", "taskb")
	mustExec(t, db, "INSERT INTO schedule_revisions VALUES(?,'habit-revision','habit','habit','2026-11-26T09:00:00','UTC','FREQ=DAILY','2026-11-26T09:00:00','now',1)", a)
	for _, query := range []string{
		"INSERT INTO schedule_revisions VALUES('" + a + "','bad-owner','other','taska','2026-11-26T09:00:00','UTC','FREQ=DAILY','2026-11-26T09:00:00','now',1)",
		"INSERT INTO schedule_revisions VALUES('" + a + "','bad-effective','task','taska','2026-11-26T09:00:00','UTC','FREQ=DAILY','2026-11-25T09:00:00','now',1)",
		"INSERT INTO schedule_revisions VALUES('" + a + "','bad-rule','task','taska','2026-11-26T09:00:00','UTC','FREQ=DAILY\n','2026-11-26T09:00:00','now',1)",
		"UPDATE schedule_revisions SET rrule='FREQ=WEEKLY'", "DELETE FROM schedule_revisions",
	} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("invalid/mutated schedule accepted", query)
		}
	}

	occurrence := "INSERT INTO task_occurrences(workspace_id,id,created_at,updated_at,updated_by_device_id,task_id,schedule_revision_id,occurrence_key,scheduled_local_at,completed_at,sync_version) VALUES(?,?,'now','now','device',?,'revision',?,?, 'now',1)"
	mustExec(t, db, occurrence, a, "occurrence", "taska", "2026-11-26T09:00:00", "2026-11-26T09:00:00")
	mustExec(t, db, occurrence, b, "occurrence", "taskb", "2026-11-26T09:00:00", "2026-11-26T09:00:00")
	for _, args := range [][]any{
		{a, "duplicate", "taska", "2026-11-26T09:00:00", "2026-11-26T09:00:00"},
		{b, "cross-task", "taska", "2026-11-27T09:00:00", "2026-11-27T09:00:00"},
		{a, "bad-key", "taska", "2026-11-27T09:00:00", "2026-11-27T10:00:00"},
	} {
		if _, err := db.Exec(occurrence, args...); err == nil {
			t.Fatal("invalid occurrence accepted", args)
		}
	}
	for _, query := range []string{"UPDATE task_occurrences SET completed_at='changed'", "DELETE FROM task_occurrences"} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("occurrence immutable trigger lost", query)
		}
	}

	log := "INSERT INTO habit_logs(workspace_id,id,created_at,updated_at,updated_by_device_id,habit_id,schedule_revision_id,occurrence_key,scheduled_local_at,status,completed_at,shield_purchase_id,sync_version) VALUES(?,?,'now','now','device','habit','habit-revision',?,?,?,?,?,1)"
	mustExec(t, db, "INSERT INTO rewards(workspace_id,id,created_at,updated_at,updated_by_device_id,title,price_gold,kind,sort_key,enabled) VALUES(?,'shield','now','now','device','Shield',100,'shield','V',1)", a)
	mustExec(t, db, "INSERT INTO inventory_purchases(workspace_id,id,created_at,updated_at,updated_by_device_id,reward_id,reward_title_snapshot,reward_kind_snapshot,unit_price_gold,quantity,total_price_gold,remaining_quantity,status,purchased_at,command_id,sync_version) VALUES(?,'purchase','now','now','device','shield','Shield','shield',100,1,100,1,'completed','now','cmd',1)", a)
	mustExec(t, db, log, a, "log", "2026-11-26T09:00:00", "2026-11-26T09:00:00", "completed", "now", nil)
	mustExec(t, db, log, a, "frozen", "2026-11-27T09:00:00", "2026-11-27T09:00:00", "frozen", nil, "purchase")
	for _, args := range [][]any{
		{a, "duplicate", "2026-11-26T09:00:00", "2026-11-26T09:00:00", "completed", "now", nil},
		{a, "bad-status", "2026-11-28T09:00:00", "2026-11-28T09:00:00", "missed", "now", nil},
		{a, "missing-completion", "2026-11-28T09:00:00", "2026-11-28T09:00:00", "completed", nil, nil},
		{a, "frozen-completion", "2026-11-28T09:00:00", "2026-11-28T09:00:00", "frozen", "now", "purchase"},
		{a, "frozen-missing-shield", "2026-11-29T09:00:00", "2026-11-29T09:00:00", "frozen", nil, nil},
		{a, "frozen-cross-shield", "2026-11-30T09:00:00", "2026-11-30T09:00:00", "frozen", nil, "unknown"},
	} {
		if _, err := db.Exec(log, args...); err == nil {
			t.Fatal("invalid habit log accepted", args)
		}
	}
	if _, err := db.Exec("UPDATE habit_logs SET shield_purchase_id='purchase' WHERE id='log'"); err == nil {
		t.Fatal("shield reference on completed log accepted")
	}
	for _, query := range []string{"UPDATE habit_logs SET completed_at='changed'", "DELETE FROM habit_logs"} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("habit log immutable trigger lost", query)
		}
	}

	streak := "INSERT INTO habit_streaks VALUES(?,?,'habit','habit-revision',?,?,1,10,1,'now',1)"
	mustExec(t, db, streak, a, "streak", "2026-11-26T09:00:00", "habit:habit:habit-revision:2026-11-26T09:00:00")
	for _, args := range [][]any{
		{a, "duplicate-occurrence", "2026-11-26T09:00:00", "other-subject"},
		{a, "duplicate-subject", "2026-11-27T09:00:00", "habit:habit:habit-revision:2026-11-26T09:00:00"},
	} {
		if _, err := db.Exec(streak, args...); err == nil {
			t.Fatal("duplicate streak projection accepted", args)
		}
	}
	if _, err := db.Exec("UPDATE habit_streaks SET paid_gold=-1"); err == nil {
		t.Fatal("negative paid gold accepted")
	}
	mustExec(t, db, "UPDATE habit_streaks SET successful_count=2")
	if _, err := db.Exec("DELETE FROM habits WHERE workspace_id=?", a); err == nil {
		t.Fatal("inbound habit log FK lost")
	}
	if _, err := db.Exec("DELETE FROM schedule_revisions WHERE workspace_id=?", a); err == nil {
		t.Fatal("inbound schedule occurrence FK lost")
	}
}

func TestSQL005EconomySubjectTypesAndSourceUniqueness(t *testing.T) {
	db, _ := testDB(t)
	ws := strings.Repeat("a", 64)
	mustExec(t, db, "INSERT INTO workspaces VALUES(?,zeroblob(32),'now')", ws)
	insertTask(t, db, ws, "task", nil, nil, nil)
	activity := "INSERT INTO activity_completions VALUES(?,?,?,?,'now','medium','medium','null',NULL,'rpg-v1','command','now',1)"
	for _, fixture := range []struct{ id, kind, key string }{
		{"task-history", "task", "task"},
		{"occurrence-history", "task_occurrence", "task-occurrence:task:revision:2026-11-26T09:00:00"},
		{"habit-history", "habit_occurrence", "habit:habit:revision:2026-11-26T09:00:00"},
	} {
		mustExec(t, db, activity, ws, fixture.id, fixture.kind, fixture.key)
	}
	if _, err := db.Exec(activity, ws, "bad", "project", "task"); err == nil {
		t.Fatal("invalid activity subject accepted")
	}
	// Occurrence subjects are composite strings; the old task UUID FK is gone.
	mustExec(t, db, "DELETE FROM tasks")

	ledger := "INSERT INTO economy_ledger VALUES(?,?,?,? ,?,0,10,NULL,0,'rpg-v1','{}','now',1)"
	for _, id := range []string{"task-history", "occurrence-history", "habit-history"} {
		mustExec(t, db, ledger, ws, "base-"+id, "award-"+id, "completion", id)
	}
	if _, err := db.Exec(ledger, ws, "second-base", "second-award", "completion", "task-history"); err == nil {
		t.Fatal("second base completion for source accepted")
	}
	mustExec(t, db, ledger, ws, "adjustment-1", "adjustment-award-1", "streak_adjustment", "habit-history")
	mustExec(t, db, ledger, ws, "adjustment-2", "adjustment-award-2", "streak_adjustment", "habit-history")
	// Purchase/correction sources no longer point at activity_completions, so the
	// polymorphic source link is validated by the Go command layer instead of a
	// single SQL foreign key.
	for _, args := range [][]any{
		{ws, "bad-event", "bad-event-award", "unknown-event", "habit-history"},
		{ws, "duplicate-award", "award-task-history", "streak_adjustment", "habit-history"},
	} {
		if _, err := db.Exec(ledger, args...); err == nil {
			t.Fatal("invalid ledger row accepted", args)
		}
	}
	mustExec(t, db, ledger, ws, "purchase-ledger", "purchase:award", "purchase", "purchase-row")
	// Signed purchase gold is allowed, but a negative completion award is not.
	mustExec(t, db, "INSERT INTO economy_ledger VALUES(?,'purchase-signed','purchase-signed-award','purchase','purchase-row-2',0,-100,NULL,0,'rpg-v1','{}','now',1)", ws)
	if _, err := db.Exec("INSERT INTO economy_ledger VALUES(?,'bad-adjustment','bad-adjustment-award','streak_adjustment','habit-history',1,10,NULL,0,'rpg-v1','{}','now',1)", ws); err == nil {
		t.Fatal("XP on streak adjustment accepted")
	}
	for _, query := range []string{"UPDATE economy_ledger SET gold_delta=0", "DELETE FROM economy_ledger"} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("ledger immutable trigger lost", query)
		}
	}
	var bases, adjustments int
	if err := db.QueryRow("SELECT count(*) FROM economy_ledger WHERE event_type='completion'").Scan(&bases); err != nil || bases != 3 {
		t.Fatal("base rows changed", bases, err)
	}
	if err := db.QueryRow("SELECT count(*) FROM economy_ledger WHERE event_type='streak_adjustment'").Scan(&adjustments); err != nil || adjustments != 2 {
		t.Fatal("adjustments missing", adjustments, err)
	}
}
