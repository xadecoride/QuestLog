package syncprotocol

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestPublicStatWireStrictnessAndProtectedXP(t *testing.T) {
	raw, err := os.ReadFile("../../../fixtures/stat-sync-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	push, err := ParsePush(raw)
	if err != nil {
		t.Fatal(err)
	}
	m, ws := push.Mutations[0], strings.Repeat("a", 64)
	if ValidatePayload(m, ws) != nil {
		t.Fatal("stat fixture rejected")
	}
	if hash, err := CanonicalHash(m); err != nil || hash != "96871c27d88eb14533a0bbd4485fda113fd2d7b9a30c13161893ffd68a51e441" {
		t.Fatal("stat wire hash", hash, err)
	}
	for _, key := range []string{"", "Int", "1int", "int-dex", "инт", strings.Repeat("a", 33)} {
		e := Clone(Entity(m.Payload["entity"].(map[string]any)))
		e["key"] = key
		if ValidateEntity("character_stat", e) == nil {
			t.Fatal("invalid key accepted", key)
		}
	}
	for _, xp := range []any{-1, 9007199254740992, 1.5, "0", nil} {
		e := Clone(Entity(m.Payload["entity"].(map[string]any)))
		e["xp_total"] = xp
		if ValidateEntity("character_stat", e) == nil {
			t.Fatal("invalid XP accepted", xp)
		}
	}
	e := Clone(Entity(m.Payload["entity"].(map[string]any)))
	e["xp_total"] = 9007199254740991
	if ValidateEntity("character_stat", e) != nil {
		t.Fatal("confirmed safe total rejected")
	}
	badCreate := m
	badCreate.Payload = map[string]any{"entity": map[string]any(e)}
	if ValidatePayload(badCreate, ws) == nil {
		t.Fatal("nonzero create accepted")
	}
	for _, patch := range []map[string]any{{"key": "dex"}, {"xp_total": 0}, {"title": "INT", "xp_total": 999}, {"gold_balance": 0}, {"deleted_at": nil}} {
		bad := m
		bad.Operation, bad.Payload = "entity.patch", map[string]any{"patch": patch}
		if ValidatePayload(bad, ws) == nil {
			t.Fatal("protected patch accepted", patch)
		}
	}
	good := m
	good.Operation, good.Payload = "entity.patch", map[string]any{"patch": map[string]any{"title": "Знания", "icon": "book", "sort_key": "W"}}
	if ValidatePayload(good, ws) != nil {
		t.Fatal("metadata patch rejected")
	}
	for _, invalid := range []string{
		strings.Replace(string(raw), `"xp_total": 0`, `"xp_total": 0.0`, 1),
		strings.Replace(string(raw), `"xp_total": 0`, `"xp_total": 9007199254740992`, 1),
		strings.Replace(string(raw), `"xp_total": 0`, `"xp_total": 0, "xp_total": 0`, 1),
		strings.Replace(string(raw), `"entity_type": "character_stat"`, `"entity_type": "character"`, 1),
	} {
		if _, err := ParsePush([]byte(invalid)); err == nil {
			t.Fatal("strict wire accepted", invalid)
		}
	}
}

func TestNullableStatFieldsAndEconomyDeltaSnapshots(t *testing.T) {
	push, err := ParsePush(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	root := Entity(push.Mutations[0].Payload["entity"].(map[string]any))
	stat := "019af003-0000-7000-8000-000000000901"
	for _, value := range []any{nil, stat} {
		e := Clone(root)
		e["stat_id"] = value
		if ValidateEntity("task", e) != nil {
			t.Fatal("nullable task stat", value)
		}
	}
	for _, value := range []any{"invalid", "019af003-0000-4000-8000-000000000901", 12, ""} {
		e := Clone(root)
		e["stat_id"] = value
		if ValidateEntity("task", e) == nil {
			t.Fatal("invalid task stat", value)
		}
	}
	history := Entity{"id": stat, "workspace_id": root["workspace_id"], "subject_type": "task", "subject_key": root["id"], "completed_at": root["created_at"], "difficulty_snapshot": "medium", "priority_snapshot": "high", "effective_deadline_snapshot": nil, "stat_id_snapshot": stat, "formula_version": "rpg-v1", "command_id": push.Mutations[0].ID, "created_at": root["created_at"], "sync_version": "2"}
	if ValidateEntity("activity_completion", history) != nil {
		t.Fatal("stat history rejected")
	}
	ledger := Entity{"id": stat, "workspace_id": root["workspace_id"], "award_key": "task:" + String(root, "id"), "event_type": "completion", "source_id": stat, "xp_delta": 33, "gold_delta": 11, "stat_id": stat, "stat_xp_delta": 33, "formula_version": "rpg-v1", "created_at": root["created_at"], "sync_version": "2", "calculation_snapshot": map[string]any{"reward_policy": "normal", "reward_mode": "normal", "on_time": false, "difficulty": "medium", "priority": "high", "effective_deadline": nil, "xp_awarded": 33, "gold_awarded": 11}}
	// Decode exercises json.Number boundaries, not only internally built int values.
	encoded, _ := json.Marshal(ledger)
	var decoded Entity
	if Decode(encoded, &decoded) != nil || ValidateEntity("economy_ledger", decoded) != nil {
		t.Fatal("stat ledger rejected")
	}
	for _, delta := range []any{0, 32, 34, nil, "33"} {
		e := Clone(ledger)
		e["stat_xp_delta"] = delta
		if ValidateEntity("economy_ledger", e) == nil {
			t.Fatal("mismatched stat delta accepted", delta)
		}
	}
	e := Clone(ledger)
	e["stat_id"] = nil
	if ValidateEntity("economy_ledger", e) == nil {
		t.Fatal("null stat nonzero delta accepted")
	}
	e["stat_xp_delta"] = 0
	if ValidateEntity("economy_ledger", e) != nil {
		t.Fatal("old null-stat ledger rejected")
	}
	snapshot := map[string]any{"reward_policy": "legacy_none", "reward_mode": "normal", "on_time": false, "difficulty": "medium", "priority": "high", "effective_deadline": nil, "xp_awarded": 0, "gold_awarded": 0}
	e = Clone(ledger)
	e["xp_delta"], e["gold_delta"], e["stat_xp_delta"], e["calculation_snapshot"] = 0, 0, 0, snapshot
	if ValidateEntity("economy_ledger", e) == nil {
		t.Fatal("legacy stat back-pay association accepted")
	}
}
