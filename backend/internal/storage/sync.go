package storage

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"questlog/backend/internal/auth"
	p "questlog/backend/internal/syncprotocol"
)

type SyncStore struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s SyncStore) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

type syncError string

func (e syncError) Error() string { return string(e) }

const ErrFullResync syncError = "FULL_RESYNC_REQUIRED"
const ErrCursor syncError = "INVALID_CURSOR"
const ErrSnapshotSize syncError = "SNAPSHOT_TOO_LARGE"

func (s SyncStore) Authenticate(ctx context.Context, identity auth.Identity) error {
	var verifier []byte
	err := s.DB.QueryRowContext(ctx, "SELECT auth_hash FROM workspaces WHERE workspace_id=?", identity.WorkspaceID).Scan(&verifier)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(verifier, identity.Verifier[:]) != 1 {
		return ErrUnauthorized
	}
	return nil
}
func (s SyncStore) Cursor(ctx context.Context, workspace string) (string, error) {
	var rev int64
	err := s.DB.QueryRowContext(ctx, "SELECT current_revision FROM sync_heads WHERE workspace_id=?", workspace).Scan(&rev)
	return strconv.FormatInt(rev, 10), err
}

var entityTables = map[string]string{
	"task": "tasks", "project": "projects", "section": "sections", "tag": "tags", "character_stat": "character_stats",
	"habit": "habits", "schedule_revision": "schedule_revisions", "task_occurrence": "task_occurrences",
	"habit_log": "habit_logs", "habit_streak": "habit_streaks", "reward": "rewards", "inventory_purchase": "inventory_purchases",
}

var entityKinds = []string{"character_stat", "project", "section", "tag", "task", "habit", "schedule_revision", "task_occurrence", "habit_log", "habit_streak", "reward", "inventory_purchase"}

type dataset map[string]map[string]p.Entity

func loadDataset(ctx context.Context, q queryer, ws string) (dataset, error) {
	return loadEntityKinds(ctx, q, ws, entityKinds)
}

func loadEntityKinds(ctx context.Context, q queryer, ws string, kinds []string) (dataset, error) {
	data := dataset{}
	count := 0
	for _, kind := range kinds {
		data[kind] = map[string]p.Entity{}
		fields := p.EntityFields(kind)
		cols := []string{}
		for _, key := range fields {
			if key != "tag_ids" {
				cols = append(cols, key)
			}
		}
		rows, err := q.QueryContext(ctx, "SELECT "+strings.Join(cols, ",")+" FROM "+entityTables[kind]+" WHERE workspace_id=? ORDER BY id", ws)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			values := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range values {
				ptrs[i] = &values[i]
			}
			if err = rows.Scan(ptrs...); err != nil {
				rows.Close()
				return nil, err
			}
			entity := p.Entity{}
			for i, key := range cols {
				v := values[i]
				if key == "sync_version" || kind == "habit_streak" && key == "calculation_revision" {
					v = strconv.FormatInt(v.(int64), 10)
				}
				if key == "shield_enabled" || key == "enabled" {
					v = v.(int64) != 0
				}
				if key == "recurrence" && v != nil {
					var decoded any
					if err = p.Decode([]byte(v.(string)), &decoded); err != nil {
						rows.Close()
						return nil, err
					}
					v = decoded
				}
				entity[key] = v
			}
			if kind == "task" || kind == "habit" {
				entity["tag_ids"] = []any{}
			}
			data[kind][p.String(entity, "id")] = entity
			count++
			if count > 50000 {
				rows.Close()
				return nil, ErrSnapshotSize
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	if _, ok := data["task"]; ok {
		rows, err := q.QueryContext(ctx, "SELECT task_id,tag_id FROM task_tags WHERE workspace_id=? ORDER BY tag_id", ws)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var task, tag string
			if err := rows.Scan(&task, &tag); err != nil {
				rows.Close()
				return nil, err
			}
			e := data["task"][task]
			if e == nil {
				rows.Close()
				return nil, errors.New("invalid stored task link")
			}
			e["tag_ids"] = append(e["tag_ids"].([]any), tag)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	if _, ok := data["habit"]; ok {
		habitRows, err := q.QueryContext(ctx, "SELECT habit_id,tag_id FROM habit_tags WHERE workspace_id=? ORDER BY tag_id", ws)
		if err != nil {
			return nil, err
		}
		for habitRows.Next() {
			var habit, tag string
			if err := habitRows.Scan(&habit, &tag); err != nil {
				habitRows.Close()
				return nil, err
			}
			e := data["habit"][habit]
			if e == nil {
				habitRows.Close()
				return nil, errors.New("invalid stored habit link")
			}
			e["tag_ids"] = append(e["tag_ids"].([]any), tag)
		}
		err = habitRows.Err()
		habitRows.Close()
		if err != nil {
			return nil, err
		}
	}
	for kind, entities := range data {
		for _, e := range entities {
			if err := p.ValidateEntity(kind, e); err != nil {
				return nil, fmt.Errorf("invalid stored %s entity %s: %w", kind, p.String(e, "id"), err)
			}
		}
	}
	return data, nil
}
func cloneDataset(data dataset) dataset {
	out := dataset{}
	for kind, entities := range data {
		out[kind] = map[string]p.Entity{}
		for id, e := range entities {
			out[kind][id] = p.Clone(e)
		}
	}
	return out
}
func ref(data dataset, kind, id string) (p.Entity, syncError) {
	e := data[kind][id]
	if e == nil {
		return nil, "MISSING_DEPENDENCY"
	}
	if e["deleted_at"] != nil {
		return nil, "TOMBSTONE"
	}
	return e, ""
}
func validateTree(data dataset) syncError {
	for id, e := range data["task"] {
		seen := map[string]bool{id: true}
		current := e
		depth := 1
		for parent := p.String(current, "parent_task_id"); parent != ""; parent = p.String(current, "parent_task_id") {
			current = data["task"][parent]
			if current == nil {
				return "MISSING_DEPENDENCY"
			}
			if seen[parent] {
				return "CYCLE"
			}
			seen[parent] = true
			depth++
			if depth > 3 {
				return "MAX_DEPTH"
			}
			if current["project_id"] != e["project_id"] {
				return "INVALID_PLACEMENT"
			}
		}
	}
	return ""
}
func validateReferences(data dataset, kind string, e p.Entity, active bool) syncError {
	if p.ValidateEntity(kind, e) != nil {
		return "INVALID_ENTITY"
	}
	statField := "default_stat_id"
	if kind == "task" || kind == "habit" {
		statField = "stat_id"
	}
	if kind == "task" || kind == "project" || kind == "tag" || kind == "habit" {
		if stat := p.String(e, statField); stat != "" {
			if _, code := ref(data, "character_stat", stat); code != "" {
				return code
			}
		}
	}
	if kind == "task" || kind == "section" || kind == "habit" {
		if project := p.String(e, "project_id"); project != "" {
			pr, code := ref(data, "project", project)
			if code != "" {
				return code
			}
			if active && pr["archived_at"] != nil {
				return "ARCHIVED_PROJECT"
			}
		}
	}
	if kind == "task" {
		if section := p.String(e, "section_id"); section != "" {
			s, code := ref(data, "section", section)
			if code != "" {
				return code
			}
			if s["project_id"] != e["project_id"] {
				return "INVALID_PLACEMENT"
			}
		}
		if parent := p.String(e, "parent_task_id"); parent != "" {
			r, code := ref(data, "task", parent)
			if code != "" {
				return code
			}
			if r["project_id"] != e["project_id"] {
				return "INVALID_PLACEMENT"
			}
		}
		for _, tag := range e["tag_ids"].([]any) {
			if _, code := ref(data, "tag", tag.(string)); code != "" {
				return code
			}
		}
	}
	if kind == "habit" {
		for _, tag := range e["tag_ids"].([]any) {
			if _, code := ref(data, "tag", tag.(string)); code != "" {
				return code
			}
		}
		if rule, ok := e["recurrence"].(map[string]any); ok {
			revisionID := p.String(p.Entity(rule), "schedule_revision_id")
			revision := data["schedule_revision"][revisionID]
			if revision == nil || revision["owner_type"] != "habit" || revision["owner_id"] != p.String(e, "id") {
				return "MISSING_DEPENDENCY"
			}
		}
	}
	if kind == "task" {
		if rule, ok := e["recurrence"].(map[string]any); ok {
			revisionID := p.String(p.Entity(rule), "schedule_revision_id")
			revision := data["schedule_revision"][revisionID]
			if revision == nil || revision["owner_type"] != "task" || revision["owner_id"] != p.String(e, "id") {
				return "MISSING_DEPENDENCY"
			}
			if e["scheduled_date"] != nil {
				return "INVALID_ENTITY"
			}
		}
	}
	return ""
}
func hasReferences(data dataset, kind, id string) bool {
	if kind == "character_stat" {
		return hasStatReferences(data, id)
	}
	for _, task := range data["task"] {
		if kind == "task" && task["parent_task_id"] == id || kind == "section" && task["section_id"] == id || kind == "project" && task["project_id"] == id {
			return true
		}
		if kind == "tag" {
			for _, tag := range task["tag_ids"].([]any) {
				if tag == id {
					return true
				}
			}
		}
	}
	for _, habit := range data["habit"] {
		if kind == "project" && habit["project_id"] == id {
			return true
		}
		if kind == "tag" {
			for _, tag := range habit["tag_ids"].([]any) {
				if tag == id {
					return true
				}
			}
		}
	}
	if kind == "project" {
		for _, section := range data["section"] {
			if section["project_id"] == id {
				return true
			}
		}
	}
	if kind == "reward" {
		for _, purchase := range data["inventory_purchase"] {
			if purchase["reward_id"] == id {
				return true
			}
		}
	}
	return false
}

// versionEntity stamps only fields that exist in the entity contract. Immutable
// schedule revisions and streak projections have no updated_at/device fields.
func versionEntity(kind string, e p.Entity, revision, when, device string) p.Entity {
	e["sync_version"] = revision
	for _, field := range p.EntityFields(kind) {
		switch field {
		case "updated_at":
			e["updated_at"] = when
		case "updated_by_device_id":
			e["updated_by_device_id"] = device
		}
	}
	return e
}

func newer(a, b p.Stamp) bool {
	if a.Wall != b.Wall {
		return a.Wall > b.Wall
	}
	if a.Logical != b.Logical {
		return a.Logical > b.Logical
	}
	if a.Device != b.Device {
		return a.Device > b.Device
	}
	return a.Mutation > b.Mutation
}

type fieldStamp struct {
	Revision int64
	Stamp    p.Stamp
}

func readStamps(ctx context.Context, c *sql.Conn, ws, kind, id string) (map[string]fieldStamp, error) {
	rows, err := c.QueryContext(ctx, "SELECT field_group,revision,wall_time_ms,logical_counter,device_id,mutation_id FROM entity_field_stamps WHERE workspace_id=? AND entity_type=? AND entity_id=?", ws, kind, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]fieldStamp{}
	for rows.Next() {
		var key string
		var s fieldStamp
		if err := rows.Scan(&key, &s.Revision, &s.Stamp.Wall, &s.Stamp.Logical, &s.Stamp.Device, &s.Stamp.Mutation); err != nil {
			return nil, err
		}
		out[key] = s
	}
	return out, rows.Err()
}

type affected struct {
	kind, id string
	groups   []string
}

func applyMutation(data dataset, m p.Mutation, ws string, stamp p.Stamp, stamps map[string]fieldStamp) ([]affected, string, syncError) {
	original := cloneDataset(data)
	if p.ValidatePayload(m, ws) != nil {
		return nil, "rejected", "INVALID_ENTITY"
	}
	if strings.HasPrefix(m.Operation, "task.") {
		return nil, "rejected", "OPERATION_NOT_SUPPORTED"
	}
	current := data[m.Kind][m.EntityID]
	base, _ := p.Revision(m.Base)
	if current != nil {
		rev, _ := p.Revision(p.String(current, "sync_version"))
		if base > rev {
			return nil, "rejected", "INVALID_BASE_VERSION"
		}
	} else if base != 0 {
		return nil, "rejected", "INVALID_BASE_VERSION"
	}
	groups := []string{}
	status := "applied"
	next := p.Clone(current)
	scheduleChanges := []affected{}
	switch m.Operation {
	case "entity.create":
		if current != nil {
			return nil, "rejected", "ENTITY_EXISTS"
		}
		next = p.Clone(p.Entity(m.Payload["entity"].(map[string]any)))
		if revision, ok := revisionFromPayload(m.Payload); ok {
			rid := p.String(revision, "id")
			if data["schedule_revision"][rid] != nil {
				return nil, "rejected", "ENTITY_EXISTS"
			}
			data["schedule_revision"][rid] = revision
			scheduleChanges = append(scheduleChanges, affected{"schedule_revision", rid, nil})
		}
		if m.Kind == "character_stat" {
			for _, stat := range data["character_stat"] {
				if stat["key"] == next["key"] {
					return nil, "rejected", "STAT_KEY_CONFLICT"
				}
			}
		}
		for _, g := range p.Groups(m.Kind) {
			groups = append(groups, g[0])
		}
	case "entity.patch":
		if current == nil {
			return nil, "blocked_dependency", "MISSING_DEPENDENCY"
		}
		if current["deleted_at"] != nil {
			return nil, "rejected", "TOMBSTONE"
		}
		patch := m.Payload["patch"].(map[string]any)
		for _, g := range p.Groups(m.Kind) {
			if _, ok := patch[g[0]]; !ok {
				continue
			}
			prior := stamps[g[0]]
			if g[0] == "reward_mode" && patch["reward_mode"] == "normal" && current["reward_mode"] == "none" {
				return nil, "rejected", "REWARD_MODE_PROTECTED"
			}
			if base >= prior.Revision || newer(stamp, prior.Stamp) {
				if g[0] == "recurrence" {
					revision, ok := revisionFromPayload(m.Payload)
					if !ok {
						return nil, "rejected", "INVALID_ENTITY"
					}
					rid := p.String(revision, "id")
					if data["schedule_revision"][rid] != nil {
						return nil, "rejected", "ENTITY_EXISTS"
					}
					if previous := latestEffectiveFrom(data, m.Kind, m.EntityID); previous != "" && p.String(revision, "effective_from") <= previous {
						return nil, "rejected", "INVALID_SCHEDULE"
					}
					if scheduleOverlap(data, m.Kind, m.EntityID, p.String(revision, "effective_from")) {
						return nil, "rejected", "SCHEDULE_OVERLAP"
					}
					data["schedule_revision"][rid] = revision
					scheduleChanges = append(scheduleChanges, affected{"schedule_revision", rid, nil})
				}
				for _, key := range g {
					next[key] = patch[key]
				}
				groups = append(groups, g[0])
			} else {
				status = "merged"
			}
		}
	case "entity.delete":
		if current == nil {
			return nil, "blocked_dependency", "MISSING_DEPENDENCY"
		}
		if current["deleted_at"] != nil {
			status = "merged"
		} else {
			if hasReferences(data, m.Kind, m.EntityID) {
				return nil, "rejected", "HAS_REFERENCES"
			}
			next["deleted_at"] = time.UnixMilli(stamp.Wall).UTC().Format(time.RFC3339Nano)
			groups = append(groups, "tombstone")
		}
	case "entity.restore":
		if current == nil {
			return nil, "blocked_dependency", "MISSING_DEPENDENCY"
		}
		if current["deleted_at"] == nil || current["deleted_at"] != m.Payload["expected_deleted_at"] || p.String(current, "sync_version") != m.Payload["tombstone_sync_version"] {
			return nil, "rejected", "STALE_RESTORE"
		}
		next["deleted_at"] = nil
		groups = append(groups, "tombstone")
	default:
		return nil, "rejected", "OPERATION_NOT_SUPPORTED"
	}
	if current != nil && (m.Kind == "task" || m.Kind == "section") && current["deleted_at"] == nil {
		movingOut := m.Kind == "task" && next["project_id"] != current["project_id"]
		if code := validateReferences(data, m.Kind, current, !movingOut); code != "" {
			return nil, dependencyStatus(code), code
		}
	}
	data[m.Kind][m.EntityID] = next
	changes := []affected{{m.Kind, m.EntityID, groups}}
	changes = append(changes, scheduleChanges...)
	// Placement is a semantic move, not a sequence of invalid intermediate SQL rows.
	if m.Kind == "task" && current != nil && (next["project_id"] != current["project_id"] || next["section_id"] != current["section_id"]) {
		descendants := map[string]bool{m.EntityID: true}
		for changed := true; changed; {
			changed = false
			for id, e := range data["task"] {
				if descendants[p.String(e, "parent_task_id")] && !descendants[id] {
					descendants[id] = true
					changed = true
				}
			}
		}
		for id := range descendants {
			if id == m.EntityID {
				continue
			}
			e := data["task"][id]
			if e["deleted_at"] != nil {
				return nil, "rejected", "HAS_REFERENCES"
			}
			if code := validateReferences(original, "task", e, false); code != "" {
				return nil, dependencyStatus(code), code
			}
			e["project_id"] = next["project_id"]
			e["section_id"] = next["section_id"]
			changes = append(changes, affected{"task", id, []string{"project_id"}})
		}
	}
	if next["deleted_at"] == nil {
		if code := validateReferences(data, m.Kind, next, m.Kind != "project"); code != "" {
			return nil, dependencyStatus(code), code
		}
	}
	if code := validateTree(data); code != "" {
		return nil, dependencyStatus(code), code
	}
	if m.Kind == "task" {
		parent := p.String(next, "parent_task_id")
		if parent != "" {
			e := data["task"][parent]
			if e["reward_mode"] != "none" {
				e["reward_mode"] = "none"
				changes = append(changes, affected{"task", parent, []string{"reward_mode"}})
			}
		}
		for _, child := range data["task"] {
			if child["parent_task_id"] == m.EntityID {
				next["reward_mode"] = "none"
				groups = append(groups, "reward_mode")
				changes[0].groups = groups
				break
			}
		}
	}
	return changes, status, ""
}
func dependencyStatus(code syncError) string {
	if code == "MISSING_DEPENDENCY" {
		return "blocked_dependency"
	}
	return "rejected"
}
func writeEntity(ctx context.Context, c *sql.Conn, kind string, e p.Entity) error {
	keys := []string{}
	values := []any{}
	updates := []string{}
	marks := []string{}
	for _, key := range p.EntityFields(kind) {
		if key == "tag_ids" {
			continue
		}
		keys = append(keys, key)
		v := e[key]
		if key == "sync_version" {
			v, _ = p.Revision(v.(string))
		}
		if kind == "habit_streak" && key == "calculation_revision" {
			v, _ = p.Revision(v.(string))
		}
		if key == "recurrence" && v != nil {
			raw, err := json.Marshal(v)
			if err != nil {
				return err
			}
			v = string(raw)
		}
		values = append(values, v)
		marks = append(marks, "?")
		if key != "id" && key != "workspace_id" && !(kind == "character_stat" && (key == "xp_total" || key == "key")) {
			updates = append(updates, key+"=excluded."+key)
		}
	}
	_, err := c.ExecContext(ctx, "INSERT INTO "+entityTables[kind]+"("+strings.Join(keys, ",")+") VALUES ("+strings.Join(marks, ",")+") ON CONFLICT(workspace_id,id) DO UPDATE SET "+strings.Join(updates, ","), values...)
	if err != nil {
		return err
	}
	if kind == "task" {
		ws, id := p.String(e, "workspace_id"), p.String(e, "id")
		if _, err = c.ExecContext(ctx, "DELETE FROM task_tags WHERE workspace_id=? AND task_id=?", ws, id); err != nil {
			return err
		}
		for _, tag := range e["tag_ids"].([]any) {
			if _, err = c.ExecContext(ctx, "INSERT INTO task_tags VALUES(?,?,?)", ws, id, tag); err != nil {
				return err
			}
		}
	}
	if kind == "habit" {
		ws, id := p.String(e, "workspace_id"), p.String(e, "id")
		if _, err = c.ExecContext(ctx, "DELETE FROM habit_tags WHERE workspace_id=? AND habit_id=?", ws, id); err != nil {
			return err
		}
		for _, tag := range e["tag_ids"].([]any) {
			if _, err = c.ExecContext(ctx, "INSERT INTO habit_tags VALUES(?,?,?)", ws, id, tag); err != nil {
				return err
			}
		}
	}
	return nil
}
func (s SyncStore) Push(ctx context.Context, identity auth.Identity, request p.Push) (p.PushResponse, error) {
	response := p.PushResponse{Workspace: identity.WorkspaceID, Version: 1, ServerTime: s.now().Format(time.RFC3339Nano), Results: []p.Receipt{}}
	if err := s.Authenticate(ctx, identity); err != nil {
		return response, err
	}
	for _, mutation := range request.Mutations {
		receipt, err := s.commitMutation(ctx, identity.WorkspaceID, request.Device, mutation)
		if err != nil {
			return response, err
		}
		response.Results = append(response.Results, receipt)
	}
	return response, nil
}
func (s SyncStore) commitMutation(ctx context.Context, ws, device string, m p.Mutation) (p.Receipt, error) {
	result := p.Receipt{ID: m.ID, Status: "applied", Revision: "0"}
	hash, err := p.CanonicalHash(m)
	if err != nil {
		return result, err
	}
	c, err := s.DB.Conn(ctx)
	if err != nil {
		return result, err
	}
	defer c.Close()
	if _, err = c.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return result, err
	}
	defer c.ExecContext(context.Background(), "ROLLBACK")
	var oldHash, oldJSON string
	err = c.QueryRowContext(ctx, "SELECT request_hash,result_json FROM mutation_receipts WHERE workspace_id=? AND mutation_id=?", ws, m.ID).Scan(&oldHash, &oldJSON)
	if err == nil {
		if hash != oldHash {
			code := "MUTATION_ID_CONFLICT"
			return p.Receipt{ID: m.ID, Status: "rejected", Revision: "0", Code: &code}, nil
		}
		if err = json.Unmarshal([]byte(oldJSON), &result); err != nil {
			return result, err
		}
		if !p.ValidReceipt(result) || result.ID != m.ID {
			return result, errors.New("invalid stored receipt")
		}
		if result.Code == nil {
			result.Status = "duplicate"
		}
		return result, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return result, err
	}
	now := s.now()
	if _, err = c.ExecContext(ctx, "INSERT INTO sync_heads(workspace_id) VALUES(?) ON CONFLICT DO NOTHING", ws); err != nil {
		return result, err
	}
	var revision int64
	if err = c.QueryRowContext(ctx, "SELECT current_revision FROM sync_heads WHERE workspace_id=?", ws).Scan(&revision); err != nil {
		return result, err
	}
	if revision == math.MaxInt64 {
		return result, errors.New("revision exhausted")
	}
	data, err := loadDataset(ctx, c, ws)
	if err != nil {
		return result, err
	}
	economy, err := loadEconomy(ctx, c, ws, data)
	if err != nil {
		return result, err
	}
	for kind, entities := range economy {
		data[kind] = entities
	}
	data = cloneDataset(data)
	stamps, err := readStamps(ctx, c, ws, m.Kind, m.EntityID)
	if err != nil {
		return result, err
	}
	stamp := m.Stamp
	if stamp.Wall > now.Add(5*time.Minute).UnixMilli() {
		stamp.Wall = now.Add(5 * time.Minute).UnixMilli()
	}
	var changes []affected
	var economyChanges []p.Change
	var status string
	var code syncError
	if m.Operation == "habit.freeze" {
		changes, economyChanges, status, code, err = prepareHabitFreeze(data, m, ws, device, strconv.FormatInt(revision+1, 10), now)
		if err != nil {
			return result, err
		}
		stamp.Wall = now.UnixMilli()
	} else if strings.HasPrefix(m.Operation, "task.") {
		changes, economyChanges, status, code, err = prepareTaskEconomy(data, m, ws, device, strconv.FormatInt(revision+1, 10), now)
		if err != nil {
			return result, err
		}
		// Status timestamps follow server commit order, not client HLC/LWW.
		stamp.Wall = now.UnixMilli()
	} else if strings.HasPrefix(m.Operation, "habit.") {
		changes, economyChanges, status, code, err = prepareHabitEconomy(data, m, ws, device, strconv.FormatInt(revision+1, 10), now)
		if err != nil {
			return result, err
		}
		stamp.Wall = now.UnixMilli()
	} else if strings.HasPrefix(m.Operation, "reward.") {
		changes, economyChanges, status, code, err = prepareRewardEconomy(data, m, ws, device, strconv.FormatInt(revision+1, 10), now)
		if err != nil {
			return result, err
		}
		stamp.Wall = now.UnixMilli()
	} else if strings.HasPrefix(m.Operation, "purchase.") {
		changes, economyChanges, status, code, err = preparePurchaseEconomy(data, m, ws, device, strconv.FormatInt(revision+1, 10), now)
		if err != nil {
			return result, err
		}
		stamp.Wall = now.UnixMilli()
	} else {
		changes, status, code = applyMutation(data, m, ws, stamp, stamps)
	}
	if code == "" {
		candidate := append([]p.Change{}, economyChanges...)
		for _, change := range changes {
			e := versionEntity(change.kind, p.Clone(data[change.kind][change.id]), strconv.FormatInt(revision+1, 10), time.UnixMilli(stamp.Wall).UTC().Format(time.RFC3339Nano), device)
			candidate = append(candidate, p.Change{Kind: change.kind, ID: change.id, Payload: e})
		}
		raw, marshalErr := json.Marshal(candidate)
		if marshalErr != nil {
			return result, marshalErr
		}
		if len(raw) > p.MaxPullBytes-1024 {
			status, code = "rejected", "TRANSACTION_TOO_LARGE"
		}
	}
	result.Status = status
	if code != "" {
		safe := string(code)
		result.Code = &safe
	} else {
		revision++
		result.Revision = strconv.FormatInt(revision, 10)
		wire := []p.Change{}
		if _, err = c.ExecContext(ctx, "PRAGMA defer_foreign_keys=ON"); err != nil {
			return result, err
		}
		sort.Slice(changes, func(i, j int) bool {
			if changes[i].kind != changes[j].kind {
				return changes[i].kind < changes[j].kind
			}
			return changes[i].id < changes[j].id
		})
		for _, change := range changes {
			e := versionEntity(change.kind, data[change.kind][change.id], result.Revision, time.UnixMilli(stamp.Wall).UTC().Format(time.RFC3339Nano), device)
			if err = writeEntity(ctx, c, change.kind, e); err != nil {
				return result, err
			}
			wire = append(wire, p.Change{Kind: change.kind, ID: change.id, Payload: e})
			for _, group := range change.groups {
				if _, err = c.ExecContext(ctx, `INSERT INTO entity_field_stamps VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,entity_type,entity_id,field_group) DO UPDATE SET revision=excluded.revision,wall_time_ms=excluded.wall_time_ms,logical_counter=excluded.logical_counter,device_id=excluded.device_id,mutation_id=excluded.mutation_id`, ws, change.kind, change.id, group, revision, stamp.Wall, stamp.Logical, device, m.ID); err != nil {
					return result, err
				}
			}
		}
		for _, change := range economyChanges {
			if err = writeEconomyEntity(ctx, c, change); err != nil {
				return result, err
			}
			wire = append(wire, change)
		}
		raw, err := json.Marshal(wire)
		if err != nil {
			return result, err
		}
		if len(raw) > p.MaxPullBytes-1024 {
			return result, ErrSnapshotSize
		}
		if _, err = c.ExecContext(ctx, "UPDATE sync_heads SET current_revision=? WHERE workspace_id=?", revision, ws); err != nil {
			return result, err
		}
		if _, err = c.ExecContext(ctx, "INSERT INTO sync_changes VALUES(?,?,?,?)", ws, revision, string(raw), now.Format(time.RFC3339Nano)); err != nil {
			return result, err
		}
	}
	if result.Status != "blocked_dependency" {
		raw, err := json.Marshal(result)
		if err != nil {
			return result, err
		}
		r, _ := p.Revision(result.Revision)
		if _, err = c.ExecContext(ctx, "INSERT INTO mutation_receipts VALUES(?,?,?,?,?,?)", ws, m.ID, hash, string(raw), r, now.Format(time.RFC3339Nano)); err != nil {
			return result, err
		}
	}
	if _, err = c.ExecContext(ctx, "INSERT INTO devices(workspace_id,id,last_seen_at) VALUES(?,?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET last_seen_at=excluded.last_seen_at", ws, device, now.Format(time.RFC3339Nano)); err != nil {
		return result, err
	}
	_, err = c.ExecContext(ctx, "COMMIT")
	return result, err
}
func (s SyncStore) Pull(ctx context.Context, identity auth.Identity, device string, cursor int64, limit int) (p.PullResponse, error) {
	response := p.PullResponse{Workspace: identity.WorkspaceID, Version: 1, ServerTime: s.now().Format(time.RFC3339Nano), Transactions: []p.Transaction{}, Next: strconv.FormatInt(cursor, 10)}
	if err := s.Authenticate(ctx, identity); err != nil {
		return response, err
	}
	if !p.UUID(device) || cursor < 0 || limit < 1 || limit > 100 {
		return response, p.ErrInvalid
	}
	// A write transaction records only the caller's acknowledged cursor, while
	// page data and watermark are still a consistent database snapshot.
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return response, err
	}
	defer tx.Rollback()
	var head, minimum int64
	if err = tx.QueryRowContext(ctx, "SELECT current_revision,minimum_cursor FROM sync_heads WHERE workspace_id=?", identity.WorkspaceID).Scan(&head, &minimum); err != nil {
		return response, err
	}
	if cursor > head {
		return response, ErrCursor
	}
	if cursor < minimum {
		return response, ErrFullResync
	}
	rows, err := tx.QueryContext(ctx, "SELECT revision,changes_json FROM sync_changes WHERE workspace_id=? AND revision>? ORDER BY revision LIMIT ?", identity.WorkspaceID, cursor, limit)
	if err != nil {
		return response, err
	}
	total := 1024
	for rows.Next() {
		var revision int64
		var raw string
		if err = rows.Scan(&revision, &raw); err != nil {
			rows.Close()
			return response, err
		}
		var changes []p.Change
		if err = p.Decode([]byte(raw), &changes); err != nil {
			rows.Close()
			return response, err
		}
		r := strconv.FormatInt(revision, 10)
		if revision != cursor+int64(len(response.Transactions))+1 || len(changes) == 0 {
			rows.Close()
			return response, errors.New("invalid stored revision")
		}
		seen := map[string]bool{}
		for _, change := range changes {
			key := change.Kind + ":" + change.ID
			if seen[key] || !p.ValidChange(change, identity.WorkspaceID, r) {
				rows.Close()
				return response, errors.New("invalid stored change")
			}
			seen[key] = true
		}
		transaction := p.Transaction{Revision: r, Changes: changes}
		encoded, err := json.Marshal(transaction)
		if err != nil {
			rows.Close()
			return response, err
		}
		if total+len(encoded)+1 > p.MaxPullBytes {
			break
		}
		total += len(encoded) + 1
		response.Transactions = append(response.Transactions, transaction)
		response.Next = r
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return response, err
	}
	next, _ := p.Revision(response.Next)
	response.More = next < head
	if _, err = tx.ExecContext(ctx, "INSERT INTO devices(workspace_id,id,last_seen_at,last_ack_cursor) VALUES(?,?,?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET last_seen_at=excluded.last_seen_at,last_ack_cursor=max(last_ack_cursor,excluded.last_ack_cursor)", identity.WorkspaceID, device, response.ServerTime, cursor); err != nil {
		return response, err
	}
	return response, tx.Commit()
}
func (s SyncStore) Snapshot(ctx context.Context, identity auth.Identity, device string) (p.Snapshot, error) {
	response := p.Snapshot{Workspace: identity.WorkspaceID, Version: 1, ServerTime: s.now().Format(time.RFC3339Nano), Changes: []p.Change{}}
	if err := s.Authenticate(ctx, identity); err != nil {
		return response, err
	}
	if !p.UUID(device) {
		return response, p.ErrInvalid
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return response, err
	}
	defer tx.Rollback()
	var head int64
	if err = tx.QueryRowContext(ctx, "SELECT current_revision FROM sync_heads WHERE workspace_id=?", identity.WorkspaceID).Scan(&head); err != nil {
		return response, err
	}
	response.Watermark = strconv.FormatInt(head, 10)
	data, err := loadDataset(ctx, tx, identity.WorkspaceID)
	if err != nil {
		return response, err
	}
	economy, err := loadEconomy(ctx, tx, identity.WorkspaceID, data)
	if err != nil {
		return response, err
	}
	for kind, entities := range economy {
		data[kind] = entities
	}
	size := 1024
	for _, kind := range []string{"character_stat", "project", "section", "tag", "task", "habit", "schedule_revision", "task_occurrence", "habit_log", "habit_streak", "reward", "inventory_purchase", "activity_completion", "economy_ledger", "character"} {
		ids := []string{}
		for id := range data[kind] {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			e := data[kind][id]
			if p.String(e, "sync_version") == "0" {
				return response, fmt.Errorf("unversioned server entity")
			}
			change := p.Change{Kind: kind, ID: id, Payload: e}
			raw, err := json.Marshal(change)
			if err != nil {
				return response, err
			}
			size += len(raw) + 1
			if size > p.MaxSnapshotBytes {
				return response, ErrSnapshotSize
			}
			response.Changes = append(response.Changes, change)
			if len(response.Changes) > 50000 {
				return response, ErrSnapshotSize
			}
		}
	}
	return response, tx.Commit()
}
