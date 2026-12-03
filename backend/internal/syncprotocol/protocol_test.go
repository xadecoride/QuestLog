package syncprotocol

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func fixture(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("../../../fixtures/sync-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}
func TestPublicWireAndStrictness(t *testing.T) {
	raw := fixture(t)
	push, err := ParsePush(raw)
	if err != nil {
		t.Fatal(err)
	}
	if ValidatePayload(push.Mutations[0], strings.Repeat("a", 64)) != nil {
		t.Fatal("public wire fixture rejected")
	}
	hash, err := CanonicalHash(push.Mutations[0])
	if err != nil || hash != "a406a0ed4e2399c660f76796ee5aeef73b3b06366b9b4d6c20571eec9bf03f28" {
		t.Fatal(hash, err)
	}
	for _, invalid := range []string{
		strings.Replace(string(raw), `"protocol_version": 1`, `"protocol_version": 1, "protocol_version": 1`, 1),
		strings.Replace(string(raw), `"protocol_version": 1`, `"protocol_version": 1.0`, 1),
		strings.Replace(string(raw), `"logical_counter": 0,`, "", 1),
		strings.Replace(string(raw), `"logical_counter": 0`, `"logical_counter": 1e1`, 1),
		strings.Replace(string(raw), `"base_sync_version": "0"`, `"base_sync_version": "00"`, 1),
		strings.Replace(string(raw), `"base_sync_version": "0"`, `"base_sync_version": "9223372036854775808"`, 1),
		strings.Replace(string(raw), `"base_sync_version": "0"`, `"base_sync_version": 0`, 1),
		string(raw) + "null",
	} {
		if _, err := ParsePush([]byte(invalid)); err == nil {
			t.Fatalf("invalid wire accepted: %s", invalid)
		}
	}
}
func TestPayloadFieldsAndGroups(t *testing.T) {
	push, _ := ParsePush(fixture(t))
	m := push.Mutations[0]
	entity := m.Payload["entity"].(map[string]any)
	for _, patch := range []map[string]any{{"status": "completed"}, {"title": "only one field"}, {"priority": "high"}, {"tag_ids": []any{"invalid"}}, {"due_date": "2026-02-30", "due_at": nil, "scheduled_date": nil, "timezone": "UTC"}, {"xp_total": 123}} {
		m.Operation = "entity.patch"
		m.Payload = map[string]any{"patch": patch}
		if ValidatePayload(m, strings.Repeat("a", 64)) == nil {
			t.Fatal("invalid patch accepted", patch)
		}
	}
	e := Clone(Entity(entity))
	e["extra"] = true
	if ValidateEntity("task", e) == nil {
		t.Fatal("unknown entity field accepted")
	}
	e = Clone(Entity(entity))
	e["title"] = strings.Repeat("😀", 151)
	if ValidateEntity("task", e) == nil {
		t.Fatal("UTF16 title limit differed")
	}
	e = Clone(Entity(entity))
	e["due_date"] = "2026-11-25"
	e["due_at"] = "2026-11-25T12:00:00Z"
	if ValidateEntity("task", e) == nil {
		t.Fatal("two deadlines accepted")
	}
	var decoded any
	if Decode([]byte(`{"x":{"duplicate":1,"duplicate":2}}`), &decoded) == nil {
		t.Fatal("nested duplicate keys accepted")
	}
	raw, _ := json.Marshal(push.Mutations[0])
	var reordered Mutation
	if Decode(raw, &reordered) != nil {
		t.Fatal("round trip")
	}
}

func TestCanonicalJSONStringsMatchJavaScript(t *testing.T) {
	value := map[string]any{"z": "<>&\u2028\u2029", "a": "кириллица\n\u0001"}
	expected := "{\"a\":\"кириллица\\n\\u0001\",\"z\":\"<>&\u2028\u2029\"}"
	if string(canonicalJSON(value)) != expected {
		t.Fatal("canonical string encoding differs")
	}
}
