package storage

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"questlog/backend/internal/auth"
)

func testDB(t *testing.T) (*sql.DB, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err := Migrate(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	return db, path
}

func mustExec(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

func TestMigrationPreservesDataAndRejectsDrift(t *testing.T) {
	db, _ := testDB(t)
	id := strings.Repeat("a", 64)
	mustExec(t, db, "INSERT INTO workspaces VALUES (?, zeroblob(32), 'original')", id)
	if err := Migrate(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	var created string
	if err := db.QueryRow("SELECT created_at FROM workspaces").Scan(&created); err != nil || created != "original" {
		t.Fatal("migration changed existing data")
	}
	mustExec(t, db, "UPDATE schema_migrations SET checksum = 'bad'")
	if err := Migrate(context.Background(), db); err == nil {
		t.Fatal("checksum mismatch accepted")
	}
	mustExec(t, db, "UPDATE schema_migrations SET version = 99 WHERE version=(SELECT max(version) FROM schema_migrations)")
	if err := Migrate(context.Background(), db); err == nil {
		t.Fatal("future schema accepted")
	}
}

func TestMigrationRollbackAndConcurrentOpen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	db, err := OpenSQLite(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	mustExec(t, db, "CREATE TABLE projects (user_data TEXT)")
	if err := Migrate(context.Background(), db); err == nil {
		t.Fatal("unknown schema overwritten")
	}
	var count int
	db.QueryRow("SELECT count(*) FROM sqlite_master WHERE name IN ('schema_migrations','workspaces')").Scan(&count)
	if count != 0 {
		t.Fatal("partial migration committed")
	}
	db2, concurrentPath := testDB(t)
	other, err := OpenSQLite(context.Background(), concurrentPath)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	var wg sync.WaitGroup
	for i := range 5 {
		wg.Go(func() {
			handle := db2
			if i%2 == 0 {
				handle = other
			}
			if err := Migrate(context.Background(), handle); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
}

func TestSnapshotRejectsForeignKeysAndMigrationDrift(t *testing.T) {
	for _, corruption := range []string{"checksum", "foreign-key"} {
		t.Run(corruption, func(t *testing.T) {
			db, path := testDB(t)
			if corruption == "checksum" {
				mustExec(t, db, "UPDATE schema_migrations SET checksum='bad'")
			} else {
				mustExec(t, db, "PRAGMA foreign_keys=OFF")
				mustExec(t, db, "INSERT INTO projects(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color,icon,sort_key) VALUES (?,'p','now','now','d','p','#FF5500','','V')", strings.Repeat("a", 64))
				mustExec(t, db, "PRAGMA foreign_keys=ON")
			}
			output := filepath.Join(t.TempDir(), "output.db")
			if err := SnapshotFile(context.Background(), path, output); err == nil {
				t.Fatal("invalid snapshot accepted")
			}
			if _, err := os.Stat(output); !os.IsNotExist(err) {
				t.Fatal("invalid output created")
			}
		})
	}
}

func insertTask(t *testing.T, db *sql.DB, ws, id string, project, section, parent any) {
	t.Helper()
	mustExec(t, db, `INSERT INTO tasks(workspace_id,id,created_at,updated_at,updated_by_device_id,project_id,section_id,parent_task_id,title,status,priority,difficulty,sort_key,timezone,reward_mode)
	VALUES(?,?,'now','now','device',?,?,?,'task','open','medium','medium','V','UTC','none')`, ws, id, project, section, parent)
}

func TestWorkspaceIsolatedReferences(t *testing.T) {
	// Freeze the released 001 constraints, including its row-level triggers.
	// SQL002 subtree moves are validated by the semantic command layer below.
	db, err := OpenSQLite(context.Background(), filepath.Join(t.TempDir(), "v1.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	initial, _ := migrationFiles.ReadFile(migrationNames[0])
	mustExec(t, db, string(initial))
	a, b := strings.Repeat("a", 64), strings.Repeat("b", 64)
	for _, ws := range []string{a, b} {
		mustExec(t, db, "INSERT INTO workspaces VALUES (?,zeroblob(32),'now')", ws)
	}
	mustExec(t, db, "INSERT INTO projects(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color,icon,sort_key) VALUES (?,'p','now','now','device','title','#FF5500','','V')", a)
	mustExec(t, db, "INSERT INTO sections(workspace_id,id,created_at,updated_at,updated_by_device_id,project_id,title,sort_key) VALUES (?,'s','now','now','device','p','title','V')", a)
	insertTask(t, db, a, "parent", "p", "s", nil)
	insertTask(t, db, a, "child", "p", "s", "parent")
	insertTask(t, db, b, "inbox", nil, nil, nil)
	for _, query := range []string{
		"UPDATE tasks SET project_id = 'p' WHERE workspace_id = '" + b + "'",
		"UPDATE tasks SET parent_task_id = 'parent' WHERE workspace_id = '" + b + "'",
		"UPDATE tasks SET section_id = 's' WHERE workspace_id = '" + b + "'",
		"UPDATE tasks SET project_id = NULL, section_id = NULL WHERE id = 'parent'",
		"UPDATE tasks SET project_id = NULL, section_id = NULL WHERE id = 'child'",
		"UPDATE tasks SET due_date='2026-11-25', due_at='2026-11-25T00:00:00Z'",
		"UPDATE tasks SET status = 'completed'",
		"DELETE FROM projects", "DELETE FROM tasks WHERE id = 'parent'",
	} {
		if _, err := db.Exec(query); err == nil {
			t.Fatalf("invalid reference/invariant accepted: %s", query)
		}
	}
	mustExec(t, db, "INSERT INTO tags(workspace_id,id,created_at,updated_at,updated_by_device_id,title,color) VALUES (?,'tag','now','now','device','tag','#FF5500')", a)
	mustExec(t, db, "INSERT INTO task_tags VALUES (?,'child','tag')", a)
	for _, args := range [][]any{{a, "child", "tag"}, {b, "inbox", "tag"}} {
		if _, err := db.Exec("INSERT INTO task_tags VALUES (?,?,?)", args...); err == nil {
			t.Fatal("duplicate/cross-workspace tag accepted")
		}
	}
}

func TestBootstrapConcurrentAndVerifierMismatch(t *testing.T) {
	db, _ := testDB(t)
	store := WorkspaceStore{DB: db}
	id := auth.Identity{WorkspaceID: strings.Repeat("a", 64)}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if err := store.Bootstrap(context.Background(), id); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	var count int
	db.QueryRow("SELECT count(*) FROM workspaces").Scan(&count)
	if count != 1 {
		t.Fatal("bootstrap duplicated workspace")
	}
	var created string
	db.QueryRow("SELECT created_at FROM workspaces").Scan(&created)
	if err := store.Bootstrap(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	var after string
	db.QueryRow("SELECT created_at FROM workspaces").Scan(&after)
	if created != after {
		t.Fatal("created_at rewritten")
	}
	id.Verifier[0] = 1
	if err := store.Bootstrap(context.Background(), id); err != ErrUnauthorized {
		t.Fatal("verifier mismatch accepted")
	}
}

func TestSnapshotIncludesWALAndNeverOverwrites(t *testing.T) {
	db, path := testDB(t)
	ws := strings.Repeat("a", 64)
	mustExec(t, db, "PRAGMA wal_autocheckpoint=0")
	mustExec(t, db, "INSERT INTO workspaces VALUES (?,zeroblob(32),'wal')", ws)
	if info, err := os.Stat(path + "-wal"); err != nil || info.Size() == 0 {
		t.Fatal("fixture must have committed WAL")
	}
	backup := filepath.Join(t.TempDir(), "backup.db")
	ctx := context.Background()
	if err := SnapshotFile(ctx, path, backup); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(backup)
	if info.Mode().Perm() != 0o600 {
		t.Fatal("snapshot permissions too broad")
	}
	restored := filepath.Join(t.TempDir(), "restored.db")
	if err := SnapshotFile(ctx, backup, restored); err != nil {
		t.Fatal(err)
	}
	check, err := OpenSQLite(ctx, restored)
	if err != nil {
		t.Fatal(err)
	}
	defer check.Close()
	var created string
	if err := check.QueryRow("SELECT created_at FROM workspaces").Scan(&created); err != nil || created != "wal" {
		t.Fatal("committed WAL absent from snapshot")
	}
	before, _ := os.ReadFile(backup)
	if err := SnapshotFile(ctx, path, backup); err == nil {
		t.Fatal("overwrite accepted")
	}
	after, _ := os.ReadFile(backup)
	if string(before) != string(after) {
		t.Fatal("existing backup changed")
	}
	if err := SnapshotFile(ctx, path, path); err == nil {
		t.Fatal("in-place restore accepted")
	}
	bad := filepath.Join(t.TempDir(), "bad.db")
	os.WriteFile(bad, []byte("not sqlite"), 0o600)
	missing := filepath.Join(t.TempDir(), "missing.db")
	if err := SnapshotFile(ctx, bad, missing); err == nil {
		t.Fatal("corrupt snapshot accepted")
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatal("invalid output left behind")
	}
}
