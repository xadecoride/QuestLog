package storage

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	p "questlog/backend/internal/syncprotocol"
)

func TestSQL001To002PreservesNonemptyRowsAndChecksum(t *testing.T) {
	ctx := context.Background()
	db, err := OpenSQLite(ctx, filepath.Join(t.TempDir(), "old.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	raw, _ := migrationFiles.ReadFile(migrationNames[0])
	mustExec(t, db, string(raw))
	mustExec(t, db, "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT")
	checksum := migrationChecksum(raw)
	mustExec(t, db, "INSERT INTO schema_migrations VALUES(1,?,'original')", checksum)
	ws := strings.Repeat("a", 64)
	mustExec(t, db, "INSERT INTO workspaces VALUES(?,zeroblob(32),'original')", ws)
	fixture, _ := p.ParsePush(syncFixtureBytes(t))
	entity := fixture.Mutations[0].Payload["entity"].(map[string]any)
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = writeEntity(ctx, conn, "task", p.Entity(entity)); err != nil {
		t.Fatal(err)
	}
	conn.Close()
	before, err := loadEntityKinds(ctx, db, ws, []string{"project", "section", "tag", "task"})
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(before)
	if err = Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	after, err := loadEntityKinds(ctx, db, ws, []string{"project", "section", "tag", "task"})
	if err != nil {
		t.Fatal(err)
	}
	result, _ := json.Marshal(after)
	if string(result) != string(encoded) {
		t.Fatal("migration changed entity data")
	}
	var stored, applied string
	db.QueryRow("SELECT checksum,applied_at FROM schema_migrations WHERE version=1").Scan(&stored, &applied)
	if stored != checksum || applied != "original" {
		t.Fatal("001 rewritten")
	}
	for _, table := range []string{"devices", "sync_changes", "mutation_receipts", "entity_field_stamps"} {
		var count int
		if err = db.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatal(table, count, err)
		}
	}
	// A colliding unknown table rolls back SQL002, retaining old parent guards/data.
	other, err := OpenSQLite(ctx, filepath.Join(t.TempDir(), "conflict.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	mustExec(t, other, string(raw))
	mustExec(t, other, "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT")
	mustExec(t, other, "INSERT INTO schema_migrations VALUES(1,?,'original')", checksum)
	mustExec(t, other, "CREATE TABLE devices(private_text TEXT)")
	mustExec(t, other, "INSERT INTO devices VALUES('preserve')")
	if err = Migrate(ctx, other); err == nil {
		t.Fatal("unknown table overwritten")
	}
	var count int
	other.QueryRow("SELECT count(*) FROM schema_migrations").Scan(&count)
	if count != 1 {
		t.Fatal("partial migration")
	}
	other.QueryRow("SELECT private_text FROM devices").Scan(&stored)
	if stored != "preserve" {
		t.Fatal("unknown data lost")
	}
}

func syncFixtureBytes(t *testing.T) []byte {
	t.Helper()
	_, _, r := syncFixture(t)
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestHierarchyDepthArchiveAndAtomicRollback(t *testing.T) {
	s, id, r := syncFixture(t)
	root := r.Mutations[0]
	pushOne(t, s, id, root)
	child := root
	child.ID = mutationID(30)
	child.EntityID = mutationID(31)
	child.Stamp.Mutation = child.ID
	ce := p.Clone(p.Entity(root.Payload["entity"].(map[string]any)))
	ce["id"] = child.EntityID
	ce["parent_task_id"] = root.EntityID
	child.Payload = map[string]any{"entity": map[string]any(ce)}
	if receipt := pushOne(t, s, id, child); receipt.Code != nil {
		t.Fatal("child", receipt)
	}
	grand := child
	grand.ID = mutationID(32)
	grand.EntityID = mutationID(33)
	grand.Stamp.Mutation = grand.ID
	ge := p.Clone(ce)
	ge["id"] = grand.EntityID
	ge["parent_task_id"] = child.EntityID
	grand.Payload = map[string]any{"entity": map[string]any(ge)}
	if receipt := pushOne(t, s, id, grand); receipt.Code != nil {
		t.Fatal("grandchild", receipt)
	}
	tooDeep := grand
	tooDeep.ID = mutationID(34)
	tooDeep.EntityID = mutationID(35)
	tooDeep.Stamp.Mutation = tooDeep.ID
	de := p.Clone(ge)
	de["id"] = tooDeep.EntityID
	de["parent_task_id"] = grand.EntityID
	tooDeep.Payload = map[string]any{"entity": map[string]any(de)}
	if receipt := pushOne(t, s, id, tooDeep); receipt.Code == nil || *receipt.Code != "MAX_DEPTH" {
		t.Fatal(receipt)
	}
	project := root
	project.Kind = "project"
	project.ID = mutationID(36)
	project.EntityID = mutationID(37)
	project.Stamp.Mutation = project.ID
	e := map[string]any{}
	for _, key := range p.EntityFields("project") {
		e[key] = root.Payload["entity"].(map[string]any)[key]
	}
	e["id"] = project.EntityID
	e["description"] = ""
	e["color"] = "#FF5500"
	e["icon"] = ""
	e["default_stat_id"] = nil
	e["archived_at"] = nil
	project.Payload = map[string]any{"entity": e}
	if receipt := pushOne(t, s, id, project); receipt.Code != nil {
		t.Fatal("project", receipt)
	}
	move := editMutation(root, 38, "2", map[string]any{"project_id": project.EntityID, "section_id": nil, "parent_task_id": nil})
	mustExec(t, s.DB, "CREATE TRIGGER fail_move BEFORE UPDATE ON tasks WHEN NEW.id='"+grand.EntityID+"' BEGIN SELECT RAISE(ABORT,'injected'); END")
	before, _ := s.Cursor(context.Background(), id.WorkspaceID)
	if response, err := s.Push(context.Background(), id, p.Push{Version: 1, Device: r.Device, Mutations: []p.Mutation{move}}); err == nil {
		t.Fatal("move did not roll back", response)
	}
	after, _ := s.Cursor(context.Background(), id.WorkspaceID)
	if after != before {
		t.Fatal("rollback consumed revision")
	}
	var count int
	s.DB.QueryRow("SELECT count(*) FROM tasks WHERE project_id IS NOT NULL").Scan(&count)
	if count != 0 {
		t.Fatal("partial subtree move")
	}
	mustExec(t, s.DB, "DROP TRIGGER fail_move")
	if receipt := pushOne(t, s, id, move); receipt.Code != nil {
		t.Fatal(receipt)
	}
	archive := editMutation(project, 39, "4", map[string]any{"archived_at": "2026-11-25T12:00:00Z"})
	pushOne(t, s, id, archive)
	edit := editMutation(root, 40, "5", map[string]any{"title": "forbidden", "description_md": ""})
	if receipt := pushOne(t, s, id, edit); receipt.Code == nil || *receipt.Code != "ARCHIVED_PROJECT" {
		t.Fatal(receipt)
	}
	out := editMutation(root, 41, "5", map[string]any{"project_id": nil, "section_id": nil, "parent_task_id": nil})
	if receipt := pushOne(t, s, id, out); receipt.Code != nil {
		t.Fatal("explicit move out should work", receipt)
	}
}
