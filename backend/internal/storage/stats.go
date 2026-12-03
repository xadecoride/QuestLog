package storage

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"questlog/backend/internal/rpg"
	p "questlog/backend/internal/syncprotocol"
)

// LedgerProjection is a read-only rebuild. Missing stat keys mean zero XP;
// callers must still check every stored stat, including unassigned/tombstoned ones.
type LedgerProjection struct {
	XP, Gold int64
	StatXP   map[string]int64
}

func RebuildLedgerProjection(ctx context.Context, q queryer, ws string) (LedgerProjection, error) {
	totals := LedgerProjection{StatXP: map[string]int64{}}
	rows, err := q.QueryContext(ctx, "SELECT xp_delta,gold_delta,stat_id,stat_xp_delta FROM economy_ledger WHERE workspace_id=?", ws)
	if err != nil {
		return totals, err
	}
	defer rows.Close()
	for rows.Next() {
		var xp, gold, statXP int64
		var stat sql.NullString
		if err = rows.Scan(&xp, &gold, &stat, &statXP); err != nil {
			return totals, err
		}
		if stat.Valid && (!p.UUID(stat.String) || statXP != xp) || !stat.Valid && statXP != 0 {
			return totals, errors.New("invalid stored stat delta")
		}
		if totals.XP, err = rpg.Add(totals.XP, xp); err != nil {
			return totals, err
		}
		if totals.Gold, err = rpg.Sum(totals.Gold, gold); err != nil {
			return totals, err
		}
		if stat.Valid {
			if totals.StatXP[stat.String], err = rpg.Add(totals.StatXP[stat.String], statXP); err != nil {
				return totals, err
			}
		}
	}
	if totals.Gold < 0 {
		return totals, errors.New("ECONOMY_OVERFLOW")
	}
	return totals, rows.Err()
}

func hasStatReferences(data dataset, id string) bool {
	for _, entry := range []struct{ kind, field string }{
		{"task", "stat_id"}, {"habit", "stat_id"}, {"project", "default_stat_id"}, {"tag", "default_stat_id"},
		{"activity_completion", "stat_id_snapshot"}, {"economy_ledger", "stat_id"},
	} {
		for _, entity := range data[entry.kind] {
			if entity[entry.field] == id {
				return true
			}
		}
	}
	return false
}

func validateStatProjections(data dataset, economy dataset, totals LedgerProjection) error {
	for _, entry := range []struct{ kind, field string }{
		{"task", "stat_id"}, {"habit", "stat_id"}, {"project", "default_stat_id"}, {"tag", "default_stat_id"},
		{"activity_completion", "stat_id_snapshot"}, {"economy_ledger", "stat_id"},
	} {
		entities := data[entry.kind]
		if entry.kind == "activity_completion" || entry.kind == "economy_ledger" {
			entities = economy[entry.kind]
		}
		for _, entity := range entities {
			if id := p.String(entity, entry.field); id != "" {
				stat := data["character_stat"][id]
				if stat == nil || stat["deleted_at"] != nil || stat["workspace_id"] != entity["workspace_id"] {
					return errors.New("invalid stored stat reference")
				}
			}
		}
	}
	for id, stat := range data["character_stat"] {
		if stat["xp_total"] != totals.StatXP[id] {
			return errors.New("invalid stored stat projection")
		}
	}
	return nil
}

// Assignment depends on current authoritative refs, never client sums/estimates.
// UUID comparison is ASCII and independent of tag order, title, or locale.
func taskStat(data dataset, task p.Entity) string {
	if id := p.String(task, "stat_id"); id != "" {
		return id
	}
	if project := data["project"][p.String(task, "project_id")]; project != nil {
		if id := p.String(project, "default_stat_id"); id != "" {
			return id
		}
	}
	var bestTag, statID string
	for _, value := range task["tag_ids"].([]any) {
		tagID := value.(string)
		if id := p.String(data["tag"][tagID], "default_stat_id"); id != "" && (bestTag == "" || tagID < bestTag) {
			bestTag, statID = tagID, id
		}
	}
	return statID
}

func prepareStatAward(data dataset, task p.Entity, policy, device, revision string, now time.Time, xp int64) (*p.Change, syncError, error) {
	if policy == "legacy_none" {
		return nil, "", nil
	}
	id := taskStat(data, task)
	if id == "" {
		return nil, "", nil
	}
	stat, code := ref(data, "character_stat", id)
	if code != "" {
		return nil, code, nil
	}
	next := p.Clone(stat)
	total, err := rpg.Add(stat["xp_total"].(int64), xp)
	if err != nil {
		return nil, "ECONOMY_OVERFLOW", nil
	}
	next["xp_total"] = total
	next["updated_at"], next["updated_by_device_id"], next["sync_version"] = now.Format(time.RFC3339Nano), device, revision
	return &p.Change{Kind: "character_stat", ID: id, Payload: next}, "", nil
}

// No metadata UPSERT or field stamp participates in a ledger-derived XP update.
func writeStatProjection(ctx context.Context, c *sql.Conn, e p.Entity) error {
	revision, err := p.Revision(p.String(e, "sync_version"))
	if err != nil || p.ValidateEntity("character_stat", e) != nil {
		return errors.New("invalid stat candidate")
	}
	result, err := c.ExecContext(ctx, `UPDATE character_stats SET xp_total=?,updated_at=?,updated_by_device_id=?,sync_version=? WHERE workspace_id=? AND id=? AND deleted_at IS NULL`,
		e["xp_total"], e["updated_at"], e["updated_by_device_id"], revision, e["workspace_id"], e["id"])
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return errors.New("missing stat projection")
	}
	return nil
}
