package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func frozenSQL003(t *testing.T) (*sql.DB, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "frozen003.db")
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	mustExec(t, db, "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT")
	for i := 0; i < 3; i++ {
		raw, err := migrationFiles.ReadFile(migrationNames[i])
		if err != nil {
			t.Fatal(err)
		}
		mustExec(t, db, string(raw))
		mustExec(t, db, "INSERT INTO schema_migrations VALUES(?,?,'frozen')", i+1, migrationChecksum(raw))
	}
	return db, path
}

func sqlRowsJSON(t *testing.T, db *sql.DB, query string) string {
	t.Helper()
	rows, err := db.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		t.Fatal(err)
	}
	result := [][]any{}
	for rows.Next() {
		row := make([]any, len(columns))
		pointers := make([]any, len(columns))
		for i := range row {
			pointers[i] = &row[i]
		}
		if err = rows.Scan(pointers...); err != nil {
			t.Fatal(err)
		}
		result = append(result, row)
	}
	if err = rows.Err(); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// Fill released schemas without running current commands against unmigrated DBs.
// Explicit columns preserve old null-stat records, receipt bytes, and revisions.
func copyFixtureTables(t *testing.T, source, target *sql.DB, tables []string) {
	t.Helper()
	for _, table := range tables {
		rows, err := source.Query("SELECT * FROM " + table + " ORDER BY 1,2")
		if err != nil {
			t.Fatal(err)
		}
		columns, err := rows.Columns()
		if err != nil {
			rows.Close()
			t.Fatal(err)
		}
		marks := make([]string, len(columns))
		for i := range marks {
			marks[i] = "?"
		}
		for rows.Next() {
			values, ptrs := make([]any, len(columns)), make([]any, len(columns))
			for i := range values {
				ptrs[i] = &values[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			mustExec(t, target, "INSERT INTO "+table+"("+strings.Join(columns, ",")+") VALUES("+strings.Join(marks, ",")+")", values...)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
}

func assertForeignKeysOn(t *testing.T, db *sql.DB) {
	t.Helper()
	var enabled int
	if err := db.QueryRow("PRAGMA foreign_keys").Scan(&enabled); err != nil || enabled != 1 {
		t.Fatal("unsafe connection returned", enabled, err)
	}
}

func TestSQL003To004PreservesFullNonemptyEconomyAndSync(t *testing.T) {
	ctx := context.Background()
	db, path := frozenSQL003(t)
	s, id, r := syncFixture(t)
	ws := id.WorkspaceID
	m := r.Mutations[0]
	pushOne(t, s, id, m)
	complete := statusMutation(m, 800, "task.complete", "1", "normal")
	pushOne(t, s, id, complete)
	legacy := statusMutation(m, 801, "task.complete", "2", "normal")
	delete(legacy.Payload, "economy_version")
	delete(legacy.Payload, "completion_id")
	delete(legacy.Payload, "reward_policy")
	pushOne(t, s, id, legacy)
	copyFixtureTables(t, s.DB, db, []string{"workspaces", "tasks", "activity_completions", "economy_ledger", "characters", "devices", "sync_heads", "sync_changes", "mutation_receipts", "entity_field_stamps"})
	s.DB = db
	project, section, tag, parent, child := mutationID(810), mutationID(811), mutationID(812), mutationID(813), mutationID(814)
	mustExec(t, db, "INSERT INTO projects(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color,icon,sort_key,archived_at,sync_version) VALUES(?,?,'original','original',?,'Архив','#FF5500','','V','original',2)", ws, project, r.Device)
	mustExec(t, db, "INSERT INTO sections(workspace_id,id,created_at,updated_at,updated_by_device_id,project_id,title,sort_key) VALUES(?,?,'original','original',?,?,'Раздел','V')", ws, section, r.Device, project)
	mustExec(t, db, "INSERT INTO tags(workspace_id,id,created_at,updated_at,deleted_at,updated_by_device_id,title,color) VALUES(?,?,'original','original','original',?,'Тег','#FF5500')", ws, tag, r.Device)
	insertTask(t, db, ws, parent, project, section, nil)
	insertTask(t, db, ws, child, project, section, parent)
	mustExec(t, db, "INSERT INTO task_tags VALUES(?,?,?)", ws, child, tag)
	tables := []string{"workspaces", "projects", "sections", "tags", "tasks", "task_tags", "activity_completions", "economy_ledger", "characters", "devices", "sync_heads", "sync_changes", "mutation_receipts", "entity_field_stamps"}
	before := map[string]string{}
	for _, table := range tables {
		before[table] = sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2")
	}
	checksums := sqlRowsJSON(t, db, "SELECT * FROM schema_migrations WHERE version<=3 ORDER BY version")
	if err := Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	assertForeignKeysOn(t, db)
	for _, table := range tables {
		if after := sqlRowsJSON(t, db, "SELECT * FROM "+table+" ORDER BY 1,2"); after != before[table] {
			t.Fatal("rows changed", table, before[table], after)
		}
	}
	if after := sqlRowsJSON(t, db, "SELECT * FROM schema_migrations WHERE version<=3 ORDER BY version"); after != checksums {
		t.Fatal("released migration rewritten")
	}
	if sqlRowsJSON(t, db, "SELECT * FROM character_stats") != "[]" {
		t.Fatal("stats seeded by migration")
	}
	if err := Migrate(ctx, db); err != nil {
		t.Fatal("repeat migration", err)
	}
	for _, query := range []string{"UPDATE activity_completions SET completed_at='changed'", "DELETE FROM activity_completions", "UPDATE economy_ledger SET xp_delta=0", "DELETE FROM economy_ledger"} {
		if _, err := db.Exec(query); err == nil {
			t.Fatal("immutable trigger lost", query)
		}
	}
	if _, err := db.Exec("DELETE FROM projects"); err == nil {
		t.Fatal("inbound sections/tasks FK lost")
	}
	if _, err := db.Exec("DELETE FROM tags"); err == nil {
		t.Fatal("inbound task_tags FK lost")
	}
	if retry := pushOne(t, s, id, complete); retry.Status != "duplicate" || retry.Revision != "2" {
		t.Fatal("frozen completion receipt changed", retry)
	}
	if retry := pushOne(t, s, id, legacy); retry.Code == nil || *retry.Code != "OPERATION_NOT_SUPPORTED" {
		t.Fatal("legacy receipt changed", retry)
	}
	db.Close()
	reopened, err := OpenSQLite(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if err := Migrate(ctx, reopened); err != nil {
		t.Fatal(err)
	}
	assertForeignKeysOn(t, reopened)
}

func TestSQL004CollisionRollbackRestoresRowsTriggersAndFKMode(t *testing.T) {
	for _, name := range []string{"character_stats", "_questlog_v4_projects", "_questlog_v4_tags", "_questlog_v4_tasks", "_questlog_v4_completions", "_questlog_v4_ledger"} {
		t.Run(name, func(t *testing.T) {
			db, _ := frozenSQL003(t)
			ws := strings.Repeat("a", 64)
			mustExec(t, db, "INSERT INTO workspaces VALUES(?,zeroblob(32),'original')", ws)
			insertTask(t, db, ws, "original", nil, nil, nil)
			mustExec(t, db, "CREATE TABLE "+name+"(private_text TEXT)")
			mustExec(t, db, "INSERT INTO "+name+" VALUES('preserve')")
			schema := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name")
			rows := sqlRowsJSON(t, db, "SELECT * FROM tasks")
			if err := Migrate(context.Background(), db); err == nil {
				t.Fatal("unknown table overwritten")
			}
			assertForeignKeysOn(t, db)
			if after := sqlRowsJSON(t, db, "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"); after != schema {
				t.Fatal("partial schema committed")
			}
			if after := sqlRowsJSON(t, db, "SELECT * FROM tasks"); after != rows {
				t.Fatal("task changed")
			}
			if sqlRowsJSON(t, db, "SELECT * FROM "+name) != `[["preserve"]]` {
				t.Fatal("unknown work lost")
			}
			if _, err := db.Exec("UPDATE tasks SET stat_id='unknown'"); err == nil {
				t.Fatal("old null-stat CHECK lost after rollback")
			}
		})
	}
}

func TestSQL004ForeignKeyCorruptionFailsWithoutRepair(t *testing.T) {
	db, _ := frozenSQL003(t)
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

func TestSQL004StatCompositeFKBoundsAndLedgerDelta(t *testing.T) {
	db, _ := testDB(t)
	a, b := strings.Repeat("a", 64), strings.Repeat("b", 64)
	for _, ws := range []string{a, b} {
		mustExec(t, db, "INSERT INTO workspaces VALUES(?,zeroblob(32),'now')", ws)
	}
	insert := "INSERT INTO character_stats(workspace_id,id,created_at,updated_at,updated_by_device_id,key,title,icon,color,sort_key) VALUES(?,?,'now','now','device',?,'stat','','#FF5500','V')"
	mustExec(t, db, insert, a, "s", "intellect")
	for _, key := range []string{"intellect", "", "1bad", "BAD", "bad-key", strings.Repeat("a", 33)} {
		if _, err := db.Exec(insert, a, "other", key); err == nil {
			t.Fatal("invalid/duplicate stat key accepted", key)
		}
	}
	insertTask(t, db, a, "ta", nil, nil, nil)
	insertTask(t, db, b, "tb", nil, nil, nil)
	mustExec(t, db, "UPDATE tasks SET stat_id='s' WHERE workspace_id=?", a)
	if _, err := db.Exec("UPDATE tasks SET stat_id='s' WHERE workspace_id=?", b); err == nil {
		t.Fatal("cross-workspace stat reference accepted")
	}
	if _, err := db.Exec("DELETE FROM character_stats"); err == nil {
		t.Fatal("stat with task reference deleted")
	}
	for _, value := range []int64{-1, 9007199254740992} {
		if _, err := db.Exec("UPDATE character_stats SET xp_total=?", value); err == nil {
			t.Fatal("stat XP bound lost", value)
		}
	}
	mustExec(t, db, `INSERT INTO activity_completions VALUES(?,'h','task','ta','now','medium','medium','null','s','rpg-v1','c','now',1)`, a)
	ledger := `INSERT INTO economy_ledger VALUES(?,'l','task:ta','completion','h',30,10,?,?,'rpg-v1','{}','now',1)`
	for _, args := range [][]any{{a, nil, 30}, {a, "s", 0}, {b, "s", 30}} {
		if _, err := db.Exec(ledger, args...); err == nil {
			t.Fatal("stat ledger invariant accepted", args)
		}
	}
	mustExec(t, db, ledger, a, "s", 30)
	assertForeignKeysOn(t, db)
}

func TestSQL004PreservesUnknownIndexesAndTriggers(t *testing.T) {
	for _, ddl := range []string{
		"CREATE INDEX user_task_title ON tasks(title)",
		"CREATE INDEX sqliteXautoindexZ ON tasks(title)",
		"CREATE TRIGGER user_task_trigger AFTER INSERT ON tasks BEGIN SELECT 1; END",
	} {
		t.Run(ddl, func(t *testing.T) {
			db, _ := frozenSQL003(t)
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
}

func TestMigrationBeginFailureAndDriftRestoreFKMode(t *testing.T) {
	ctx := context.Background()
	db, path := frozenSQL003(t)
	other, err := OpenSQLite(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	mustExec(t, other, "BEGIN IMMEDIATE")
	mustExec(t, db, "PRAGMA busy_timeout=30")
	if err := Migrate(ctx, db); err == nil {
		t.Fatal("migration bypassed writer lock")
	}
	assertForeignKeysOn(t, db)
	mustExec(t, other, "ROLLBACK")
	mustExec(t, db, "UPDATE schema_migrations SET checksum='unknown' WHERE version=3")
	if err := Migrate(ctx, db); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatal("migration drift accepted", err)
	}
	assertForeignKeysOn(t, db)
	var count int
	if err := db.QueryRow("SELECT count(*) FROM schema_migrations").Scan(&count); err != nil || count != 3 {
		t.Fatal("partial migration committed", count, err)
	}
}
