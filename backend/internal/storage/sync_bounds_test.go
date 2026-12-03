package storage

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	p "questlog/backend/internal/syncprotocol"
)

func TestBoundedSnapshotTransactionAndPullEnvelope(t *testing.T) {
	s, id, r := syncFixture(t)
	root := r.Mutations[0]
	pushOne(t, s, id, root)
	project := root
	project.Kind = "project"
	project.ID = mutationID(50)
	project.EntityID = mutationID(51)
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
	if result := pushOne(t, s, id, project); result.Code != nil {
		t.Fatal(result)
	}
	// Isolated SQL fixture populates boundary-sized authoritative records without
	// thousands of network writes; this is not a production seeding path.
	ctx := context.Background()
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	conn.ExecContext(ctx, "BEGIN IMMEDIATE")
	entities := []p.Entity{}
	for n := 100; n < 1500; n++ {
		child := p.Clone(p.Entity(root.Payload["entity"].(map[string]any)))
		child["id"] = mutationID(n)
		child["parent_task_id"] = root.EntityID
		child["description_md"] = strings.Repeat("x", 20000)
		child["sync_version"] = "1"
		if err = writeEntity(ctx, conn, "task", child); err != nil {
			t.Fatal(err)
		}
		entities = append(entities, child)
	}
	if _, err = conn.ExecContext(ctx, "COMMIT"); err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if _, err = s.Snapshot(ctx, id, r.Device); err != ErrSnapshotSize {
		t.Fatal("snapshot limit", err)
	}
	move := editMutation(root, 52, "1", map[string]any{"project_id": project.EntityID, "section_id": nil, "parent_task_id": nil})
	result := pushOne(t, s, id, move)
	if result.Code == nil || *result.Code != "TRANSACTION_TOO_LARGE" || result.Revision != "0" {
		t.Fatal(result)
	}
	if again := pushOne(t, s, id, move); again.Code == nil || *again.Code != *result.Code {
		t.Fatal("rejected retry changed", again)
	}
	head, _ := s.Cursor(ctx, id.WorkspaceID)
	if head != "2" {
		t.Fatal("size rejection consumed revision", head)
	}
	var count int
	s.DB.QueryRow("SELECT count(*) FROM tasks WHERE project_id IS NOT NULL").Scan(&count)
	if count != 0 {
		t.Fatal("partial oversized move")
	}
	for _, revision := range []string{"3", "4"} {
		changes := []p.Change{}
		for _, entity := range entities[:220] {
			clone := p.Clone(entity)
			clone["sync_version"] = revision
			changes = append(changes, p.Change{Kind: "task", ID: p.String(clone, "id"), Payload: clone})
		}
		raw, _ := json.Marshal(changes)
		mustExec(t, s.DB, "INSERT INTO sync_changes VALUES(?,?,?,'fixture')", id.WorkspaceID, revision, string(raw))
	}
	mustExec(t, s.DB, "UPDATE sync_heads SET current_revision=4")
	page, err := s.Pull(ctx, id, r.Device, 2, 100)
	if err != nil || len(page.Transactions) != 1 || !page.More || page.Next != "3" {
		t.Fatal("transaction page split", len(page.Transactions), page.Next, err)
	}
	raw, _ := json.Marshal(page)
	if len(raw) > p.MaxPullBytes {
		t.Fatal("wire envelope exceeds limit", len(raw))
	}
	page, err = s.Pull(ctx, id, r.Device, 3, 100)
	if err != nil || len(page.Transactions) != 1 || page.More || page.Next != "4" {
		t.Fatal(page.Next, err)
	}
	mustExec(t, s.DB, "UPDATE sync_changes SET changes_json='[{\"entity_type\":\"task\",\"entity_id\":\"invalid\",\"payload\":{}}]' WHERE revision=4")
	if _, err = s.Pull(ctx, id, r.Device, 3, 100); err == nil {
		t.Fatal("corrupt change returned")
	}
	mustExec(t, s.DB, "UPDATE mutation_receipts SET result_json='{}' WHERE mutation_id=?", root.ID)
	if _, err = s.Push(ctx, id, r); err == nil {
		t.Fatal("corrupt receipt returned")
	}
}
