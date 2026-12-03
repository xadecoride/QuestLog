package storage

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func frozenSQL005(t *testing.T) (*sql.DB, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "frozen005.db")
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	mustExec(t, db, "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT")
	for i := 0; i < 5; i++ {
		raw, err := migrationFiles.ReadFile(migrationNames[i])
		if err != nil {
			t.Fatal(err)
		}
		mustExec(t, db, string(raw))
		mustExec(t, db, "INSERT INTO schema_migrations VALUES(?,?,'frozen005')", i+1, migrationChecksum(raw))
	}
	return db, path
}

func seedSQL005Fixture(t *testing.T, db *sql.DB) string {
	t.Helper()
	ws := seedSQL004Fixture(t, db)
	mustExec(t, db, "INSERT INTO habits(workspace_id,id,created_at,updated_at,updated_by_device_id,project_id,title,stat_id,difficulty,recurrence,active_from,shield_enabled) VALUES(?,'habit','original','original','device','project','Привычка','stat','medium','{}','2026-11-20',0)", ws)
	mustExec(t, db, "INSERT INTO schedule_revisions VALUES(?,'habit-revision','habit','habit','2026-11-20T07:30:00','UTC','FREQ=DAILY','2026-11-20T07:30:00','original',41)", ws)
	mustExec(t, db, "INSERT INTO habit_logs VALUES(?,'habit-log','original','original',NULL,41,'device','habit','habit-revision','2026-11-20T07:30:00','2026-11-20T07:30:00','completed','2026-11-20T07:30:00Z',NULL)", ws)
	mustExec(t, db, "INSERT INTO habit_streaks VALUES(?,'habit-streak','habit','habit-revision','2026-11-20T07:30:00','habit:habit:habit-revision:2026-11-20T07:30:00',1,10,41,'original',41)", ws)
	return ws
}

var sql005FixtureTables = append(append([]string{}, sql004FixtureTables...),
	"habits", "habit_tags", "schedule_revisions", "task_occurrences", "habit_logs", "habit_streaks")

func TestSQL005To006PreservesNonemptyRowsAndReleasedChecksums(t *testing.T) {
	ctx := context.Background()
	db, _ := frozenSQL005(t)
	ws := seedSQL005Fixture(t, db)
	before := map[string]string{}
	for _, table := range sql005FixtureTables {
		before[table] = sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2")
	}
	checksums := sqlRowsJSON(t, db, "SELECT * FROM schema_migrations WHERE version<=5 ORDER BY version")
	if err := Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, db); err != nil {
		t.Fatal("repeat migration", err)
	}
	assertForeignKeysOn(t, db)
	for _, table := range sql005FixtureTables {
		if after := sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2"); after != before[table] {
			t.Fatal("row changed", table)
		}
	}
	if after := sqlRowsJSON(t, db, "SELECT * FROM schema_migrations WHERE version<=5 ORDER BY version"); after != checksums {
		t.Fatal("released checksums changed")
	}
	for _, table := range []string{"rewards", "inventory_purchases"} {
		var count int
		if err := db.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatal("migration seeded shop data", table, count, err)
		}
	}
	// Immutable triggers survive the rebuilds.
	for _, query := range []string{
		"UPDATE economy_ledger SET gold_delta=0",
		"DELETE FROM economy_ledger",
		"UPDATE habit_logs SET status='frozen'",
		"DELETE FROM habit_logs",
	} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("immutable trigger lost", query)
		}
	}
	// Frozen logs now consume exactly one completed shield purchase.
	mustExec(t, db, "INSERT INTO rewards(workspace_id,id,created_at,updated_at,updated_by_device_id,title,price_gold,kind,sort_key,enabled) VALUES(?,'shield','now','now','device','Щит',100,'shield','V',1)", ws)
	mustExec(t, db, "INSERT INTO inventory_purchases(workspace_id,id,created_at,updated_at,updated_by_device_id,reward_id,reward_title_snapshot,reward_kind_snapshot,unit_price_gold,quantity,total_price_gold,remaining_quantity,status,purchased_at,command_id,sync_version) VALUES(?,'purchase','now','now','device','shield','Щит','shield',100,1,100,1,'completed','now','cmd',1)", ws)
	mustExec(t, db, "INSERT INTO habit_logs VALUES(?,'frozen-log','now','now',NULL,1,'device','habit','habit-revision','2026-11-21T07:30:00','2026-11-21T07:30:00','frozen',NULL,'purchase')", ws)
	if _, err := db.Exec("INSERT INTO habit_logs VALUES(?,'bad-frozen','now','now',NULL,1,'device','habit','habit-revision','2026-11-22T07:30:00','2026-11-22T07:30:00','frozen',NULL,NULL)", ws); err == nil {
		t.Fatal("frozen log without shield accepted")
	}
	// Confirmed purchases are immutable except for one-way shield consumption.
	mustExec(t, db, "UPDATE inventory_purchases SET remaining_quantity=0,sync_version=2 WHERE workspace_id=? AND id='purchase'", ws)
	for _, query := range []string{
		"UPDATE inventory_purchases SET quantity=2 WHERE workspace_id='" + ws + "' AND id='purchase'",
		"UPDATE inventory_purchases SET remaining_quantity=1 WHERE workspace_id='" + ws + "' AND id='purchase'",
		"UPDATE inventory_purchases SET unit_price_gold=1 WHERE workspace_id='" + ws + "' AND id='purchase'",
		"DELETE FROM inventory_purchases WHERE workspace_id='" + ws + "'",
	} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("immutable purchase mutated", query)
		}
	}
}

func TestSQL006RejectsUnknownObjectsOnRebuildTables(t *testing.T) {
	ctx := context.Background()
	for _, object := range []string{
		"CREATE INDEX ledger_private ON economy_ledger(workspace_id)",
		"CREATE TRIGGER habit_logs_private AFTER INSERT ON habit_logs BEGIN SELECT 1; END",
	} {
		db, _ := frozenSQL005(t)
		seedSQL005Fixture(t, db)
		schema := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name")
		mustExec(t, db, object)
		if err := Migrate(ctx, db); err == nil || !strings.Contains(err.Error(), "unsupported object") {
			t.Fatalf("unknown object accepted: %v", err)
		}
		assertForeignKeysOn(t, db)
		var count int
		db.QueryRow("SELECT count(*) FROM schema_migrations").Scan(&count)
		if count != 5 {
			t.Fatal("partial migration", count)
		}
		// Remove the private object so the preserved schema comparison is exact.
		name := strings.Fields(object)[2]
		kind := strings.Fields(object)[1]
		mustExec(t, db, "DROP "+kind+" "+name)
		if after := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"); after != schema {
			t.Fatal("rollback changed schema")
		}
	}
}
