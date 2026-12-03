package storage

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"questlog/backend/internal/recurrence"
	"questlog/backend/internal/rpg"
	p "questlog/backend/internal/syncprotocol"
)

var economyTables = map[string]string{"activity_completion": "activity_completions", "economy_ledger": "economy_ledger", "character": "characters"}

// LedgerTotals is read-only: rebuild never silently repairs the projection.
func LedgerTotals(ctx context.Context, q queryer, ws string) (int64, int64, error) {
	totals, err := RebuildLedgerProjection(ctx, q, ws)
	return totals.XP, totals.Gold, err
}

func loadEconomy(ctx context.Context, q queryer, ws string, entities dataset) (dataset, error) {
	data := dataset{}
	for _, kind := range []string{"activity_completion", "economy_ledger", "character"} {
		data[kind] = map[string]p.Entity{}
		fields := p.EntityFields(kind)
		rows, err := q.QueryContext(ctx, "SELECT "+strings.Join(fields, ",")+" FROM "+economyTables[kind]+" WHERE workspace_id=? ORDER BY id", ws)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			values := make([]any, len(fields))
			ptrs := make([]any, len(fields))
			for i := range values {
				ptrs[i] = &values[i]
			}
			if err = rows.Scan(ptrs...); err != nil {
				rows.Close()
				return nil, err
			}
			e := p.Entity{}
			for i, key := range fields {
				value := values[i]
				if key == "sync_version" {
					value = strconv.FormatInt(value.(int64), 10)
				}
				if key == "effective_deadline_snapshot" || key == "calculation_snapshot" {
					var decoded any
					if err = p.Decode([]byte(value.(string)), &decoded); err != nil {
						rows.Close()
						return nil, err
					}
					value = decoded
				}
				e[key] = value
			}
			if p.ValidateEntity(kind, e) != nil {
				rows.Close()
				return nil, errors.New("invalid stored economy")
			}
			data[kind][p.String(e, "id")] = e
			if len(data[kind]) > 50000 {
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
	ledgersByHistory := map[string][]p.Entity{}
	for _, ledger := range data["economy_ledger"] {
		source := p.String(ledger, "source_id")
		if p.String(ledger, "event_type") == "purchase" {
			purchase := entities["inventory_purchase"][source]
			if purchase == nil {
				return nil, errors.New("invalid stored purchase link")
			}
			if err := validateStoredPurchase(ledger, purchase); err != nil {
				return nil, err
			}
			continue
		}
		if p.String(ledger, "event_type") != "completion" && p.String(ledger, "event_type") != "streak_adjustment" {
			return nil, errors.New("invalid stored award link")
		}
		if data["activity_completion"][source] == nil {
			return nil, errors.New("invalid stored award link")
		}
		ledgersByHistory[source] = append(ledgersByHistory[source], ledger)
	}
	for id, history := range data["activity_completion"] {
		ledgers := ledgersByHistory[id]
		if len(ledgers) == 0 {
			return nil, errors.New("incomplete stored economy")
		}
		if err := validateStoredAwards(entities, data, history, ledgers); err != nil {
			return nil, err
		}
	}
	for _, purchase := range entities["inventory_purchase"] {
		paid := 0
		for _, ledger := range data["economy_ledger"] {
			if p.String(ledger, "source_id") == p.String(purchase, "id") && p.String(ledger, "event_type") == "purchase" {
				paid++
			}
		}
		if paid != 1 {
			return nil, errors.New("incomplete stored purchase")
		}
	}
	totals, err := RebuildLedgerProjection(ctx, q, ws)
	if err != nil {
		return nil, err
	}
	if len(data["character"]) != 1 && len(data["economy_ledger"]) != 0 {
		return nil, errors.New("missing stored projection")
	}
	for _, character := range data["character"] {
		if character["xp_total"] != totals.XP || character["gold_balance"] != totals.Gold {
			return nil, errors.New("invalid stored projection")
		}
	}
	if err := validateStatProjections(entities, data, totals); err != nil {
		return nil, err
	}
	return data, nil
}

// validateStoredAwards replays the immutable history/ledger linkage. Ordinary
// tasks keep exactly one lifetime base award; occurrences may add positive-only
// habit streak adjustments against the same history row.
func validateStoredAwards(entities, data dataset, history p.Entity, ledgers []p.Entity) error {
	subject := p.String(history, "subject_key")
	switch history["subject_type"] {
	case "task":
		if len(ledgers) != 1 || p.String(ledgers[0], "award_key") != "task:"+subject || entities["task"][subject] == nil {
			return errors.New("invalid stored award link")
		}
		return validateTaskAwardSnapshot(history, ledgers[0])
	case "task_occurrence":
		if len(ledgers) != 1 || p.String(ledgers[0], "award_key") != subject {
			return errors.New("invalid stored award link")
		}
		taskID, revisionID, key, ok := parseOccurrenceSubject(subject, "task-occurrence:")
		if !ok || entities["task"][taskID] == nil || findTaskOccurrence(entities, taskID, revisionID, key) == nil {
			return errors.New("invalid stored occurrence link")
		}
		return validateTaskAwardSnapshot(history, ledgers[0])
	case "habit_occurrence":
		return validateHabitAwards(entities, data, history, ledgers)
	}
	return errors.New("invalid stored award subject")
}

// validateStoredPurchase replays the immutable spend snapshot. The ledger keeps
// the quantity at purchase time even after a shield unit is consumed.
func validateStoredPurchase(ledger, purchase p.Entity) error {
	snapshot, ok := ledger["calculation_snapshot"].(map[string]any)
	if !ok {
		return errors.New("invalid stored purchase snapshot")
	}
	unit, quantity := integerSnapshot(purchase["unit_price_gold"]), integerSnapshot(purchase["quantity"])
	total, remaining := integerSnapshot(purchase["total_price_gold"]), integerSnapshot(purchase["remaining_quantity"])
	if p.String(purchase, "status") != "completed" || unit < 1 || quantity < 1 || total != unit*quantity || remaining < 0 || remaining > quantity {
		return errors.New("invalid stored purchase")
	}
	if snapshot["kind"] != "purchase" || integerSnapshot(snapshot["unit_price_gold"]) != unit ||
		integerSnapshot(snapshot["quantity"]) != quantity || integerSnapshot(snapshot["total_price_gold"]) != total ||
		integerSnapshot(snapshot["remaining_quantity"]) != quantity ||
		integerSnapshot(ledger["gold_delta"]) != -total || integerSnapshot(ledger["xp_delta"]) != 0 ||
		ledger["stat_id"] != nil || integerSnapshot(ledger["stat_xp_delta"]) != 0 ||
		p.String(ledger, "award_key") != "purchase:"+p.String(purchase, "command_id") {
		return errors.New("invalid stored purchase snapshot")
	}
	return nil
}

func parseOccurrenceSubject(subject, prefix string) (string, string, string, bool) {
	if !strings.HasPrefix(subject, prefix) {
		return "", "", "", false
	}
	parts := strings.SplitN(strings.TrimPrefix(subject, prefix), ":", 3)
	if len(parts) != 3 || !p.UUID(parts[0]) || !p.UUID(parts[1]) {
		return "", "", "", false
	}
	return parts[0], parts[1], parts[2], true
}

func findTaskOccurrence(data dataset, taskID, revisionID, key string) p.Entity {
	for _, occurrence := range data["task_occurrence"] {
		if occurrence["task_id"] == taskID && occurrence["schedule_revision_id"] == revisionID && occurrence["occurrence_key"] == key {
			return occurrence
		}
	}
	return nil
}

func findHabitLog(data dataset, habitID, revisionID, key string) p.Entity {
	for _, log := range data["habit_log"] {
		if log["habit_id"] == habitID && log["schedule_revision_id"] == revisionID && log["occurrence_key"] == key {
			return log
		}
	}
	return nil
}

func validateTaskAwardSnapshot(history, ledger p.Entity) error {
	if ledger["stat_id"] != history["stat_id_snapshot"] {
		return errors.New("invalid stored award link")
	}
	calculation := ledger["calculation_snapshot"].(map[string]any)
	deadlineRaw, _ := json.Marshal(calculation["effective_deadline"])
	historyDeadline, _ := json.Marshal(history["effective_deadline_snapshot"])
	var deadline *rpg.Deadline
	if err := json.Unmarshal(deadlineRaw, &deadline); err != nil {
		return err
	}
	completed, _ := time.Parse(time.RFC3339Nano, p.String(history, "completed_at"))
	onTime, err := rpg.OnTime(completed, deadline)
	if err != nil || onTime != calculation["on_time"] || string(deadlineRaw) != string(historyDeadline) || calculation["difficulty"] != history["difficulty_snapshot"] || calculation["priority"] != history["priority_snapshot"] || ledger["sync_version"] != history["sync_version"] || ledger["created_at"] != history["created_at"] {
		return errors.New("invalid stored award snapshot")
	}
	return nil
}

func validateHabitAwards(entities, data dataset, history p.Entity, ledgers []p.Entity) error {
	subject := p.String(history, "subject_key")
	habitID, revisionID, key, ok := parseOccurrenceSubject(subject, "habit:")
	if !ok || entities["habit"][habitID] == nil || findHabitLog(entities, habitID, revisionID, key) == nil {
		return errors.New("invalid stored habit link")
	}
	var base p.Entity
	paid := int64(0)
	maxStreak := int64(0)
	for _, ledger := range ledgers {
		awardKey := p.String(ledger, "award_key")
		snapshot := ledger["calculation_snapshot"].(map[string]any)
		switch {
		case awardKey == subject+":base":
			if base != nil || snapshot["kind"] != "habit_base" {
				return errors.New("invalid stored habit base")
			}
			base = ledger
			if ledger["stat_id"] != history["stat_id_snapshot"] {
				return errors.New("invalid stored award link")
			}
			streak := integerSnapshot(snapshot["streak_count"])
			xp, gold, percent, err := rpg.HabitAward(p.String(history, "difficulty_snapshot"), int(streak))
			if err != nil || streak < 1 || integerSnapshot(snapshot["streak_multiplier_percent"]) != percent || integerSnapshot(snapshot["xp_awarded"]) != xp || integerSnapshot(snapshot["gold_awarded"]) != gold || integerSnapshot(ledger["xp_delta"]) != xp || integerSnapshot(ledger["gold_delta"]) != gold || integerSnapshot(ledger["stat_xp_delta"]) != xp && ledger["stat_id"] != nil || ledger["sync_version"] != history["sync_version"] || ledger["created_at"] != history["created_at"] {
				return errors.New("invalid stored habit award")
			}
			if streak > maxStreak {
				maxStreak = streak
			}
		case strings.HasPrefix(awardKey, subject+":streak:"):
			revisionKey := strings.TrimPrefix(awardKey, subject+":streak:")
			streak := integerSnapshot(snapshot["streak_count"])
			previous, desired := integerSnapshot(snapshot["previous_gold"]), integerSnapshot(snapshot["desired_gold"])
			delta := integerSnapshot(snapshot["gold_delta"])
			_, replay, percent, err := rpg.HabitAward(p.String(history, "difficulty_snapshot"), int(streak))
			if err != nil || streak < 1 || snapshot["calculation_revision"] != revisionKey || integerSnapshot(snapshot["streak_multiplier_percent"]) != percent || desired != replay || previous >= desired || delta != desired-previous || integerSnapshot(ledger["gold_delta"]) != delta || integerSnapshot(ledger["xp_delta"]) != 0 || integerSnapshot(ledger["stat_xp_delta"]) != 0 || ledger["stat_id"] != nil {
				return errors.New("invalid stored streak adjustment")
			}
			if streak > maxStreak {
				maxStreak = streak
			}
		default:
			return errors.New("invalid stored habit award key")
		}
		if paid, ok = addGold(paid, integerSnapshot(ledger["gold_delta"])); !ok {
			return errors.New("invalid stored habit totals")
		}
	}
	if base == nil {
		return errors.New("missing stored habit base")
	}
	if row := habitStreakRow(entities, habitID, revisionID, key); row != nil {
		if row["paid_gold"] != paid || row["subject_key"] != subject || integerSnapshot(row["successful_count"]) != maxStreak {
			return errors.New("invalid stored streak projection")
		}
	}
	return nil
}

func integerSnapshot(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case int:
		return int64(n)
	case float64:
		return int64(n)
	case json.Number:
		value, err := n.Int64()
		if err == nil {
			return value
		}
	}
	return -1
}

func addGold(a, b int64) (int64, bool) {
	sum, err := rpg.Add(a, b)
	return sum, err == nil
}

func serverUUID(now time.Time) (string, error) {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	ms := uint64(now.UnixMilli())
	for i := 5; i >= 0; i-- {
		bytes[i] = byte(ms)
		ms >>= 8
	}
	bytes[6] = bytes[6]&15 | 0x70
	bytes[8] = bytes[8]&63 | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", bytes[0:4], bytes[4:6], bytes[6:8], bytes[8:10], bytes[10:16]), nil
}

func taskDeadline(data dataset, task p.Entity) *rpg.Deadline {
	for current := task; current != nil; current = data["task"][p.String(current, "parent_task_id")] {
		if current["due_date"] != nil || current["due_at"] != nil {
			d := &rpg.Deadline{Timezone: p.String(current, "timezone")}
			if s := p.String(current, "due_date"); s != "" {
				d.Date = &s
			}
			if s := p.String(current, "due_at"); s != "" {
				d.At = &s
			}
			return d
		}
	}
	return nil
}

// prepareTaskEconomy only reads and builds candidates. SQL effects occur later
// alongside the task, revision, complete change set, and exact receipt.
func prepareTaskEconomy(data dataset, m p.Mutation, ws, device, revision string, now time.Time) ([]affected, []p.Change, string, syncError, error) {
	if p.ValidatePayload(m, ws) != nil {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	if p.EconomyVersionValue(m) == 2 {
		return prepareTaskOccurrence(data, m, ws, device, revision, now)
	}
	if !p.EconomyVersion(m) {
		return nil, nil, "rejected", "OPERATION_NOT_SUPPORTED", nil
	}
	task, code := ref(data, "task", m.EntityID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	// A recurring master has no ordinary completion state; occurrences are
	// completed with economy_version=2 and cancelled explicitly to stop future ones.
	if task["recurrence"] != nil && m.Operation != "task.cancel" {
		return nil, nil, "rejected", "OPERATION_NOT_SUPPORTED", nil
	}
	base, err := p.Revision(m.Base)
	if err != nil {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	currentRevision, _ := p.Revision(p.String(task, "sync_version"))
	if base > currentRevision {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	if code = validateReferences(data, "task", task, true); code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if code = validateTree(data); code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	changes := []affected{{"task", m.EntityID, nil}}
	if m.Operation != "task.complete" {
		status := "open"
		if m.Operation == "task.cancel" {
			status = "cancelled"
		}
		task["status"], task["completed_at"] = status, nil
		return changes, nil, "applied", "", nil
	}
	if task["status"] == "cancelled" {
		return nil, nil, "rejected", "INVALID_STATE", nil
	}
	completed, _ := time.Parse(time.RFC3339Nano, m.Payload["completed_at"].(string))
	if completed.After(now) {
		completed = now
	}
	policy := m.Payload["reward_policy"].(string)
	if task["status"] == "completed" {
		// An already-completed pre-ledger row cannot acquire a retroactive award.
		policy = "legacy_none"
	} else {
		task["completed_at"] = completed.UTC().Format(time.RFC3339Nano)
	}
	task["status"] = "completed"
	for _, history := range data["activity_completion"] {
		if history["subject_key"] == m.EntityID {
			return changes, nil, "applied", "", nil
		}
	}
	completionID := m.Payload["completion_id"].(string)
	if data["activity_completion"][completionID] != nil {
		return nil, nil, "rejected", "COMPLETION_ID_CONFLICT", nil
	}
	deadline := taskDeadline(data, task)
	onTime, err := rpg.OnTime(completed, deadline)
	if err != nil {
		return nil, nil, "", "", err
	}
	xp, gold, err := rpg.TaskAward(p.String(task, "difficulty"), p.String(task, "priority"), p.String(task, "reward_mode"), policy, onTime)
	if err != nil {
		return nil, nil, "", "", err
	}
	var character p.Entity
	for _, e := range data["character"] {
		character = p.Clone(e)
	}
	if character == nil {
		id, err := serverUUID(now)
		if err != nil {
			return nil, nil, "", "", err
		}
		character = p.Entity{"id": id, "workspace_id": ws, "created_at": now.Format(time.RFC3339Nano), "deleted_at": nil, "display_name": "", "xp_total": int64(0), "gold_balance": int64(0)}
	}
	xpTotal, err := rpg.Add(character["xp_total"].(int64), xp)
	if err != nil {
		return nil, nil, "rejected", "ECONOMY_OVERFLOW", nil
	}
	goldTotal, err := rpg.Add(character["gold_balance"].(int64), gold)
	if err != nil {
		return nil, nil, "rejected", "ECONOMY_OVERFLOW", nil
	}
	character["xp_total"], character["gold_balance"] = xpTotal, goldTotal
	character["updated_at"], character["updated_by_device_id"], character["sync_version"] = now.Format(time.RFC3339Nano), device, revision
	var deadlineValue any
	if deadline != nil {
		raw, _ := json.Marshal(deadline)
		if err = p.Decode(raw, &deadlineValue); err != nil {
			return nil, nil, "", "", err
		}
	}
	statChange, code, err := prepareStatAward(data, task, policy, device, revision, now, xp)
	if err != nil || code != "" {
		return nil, nil, dependencyStatus(code), code, err
	}
	var statID any
	statXP := int64(0)
	if statChange != nil {
		statID, statXP = statChange.ID, xp
	}
	history := p.Entity{"id": completionID, "workspace_id": ws, "subject_type": "task", "subject_key": m.EntityID, "completed_at": completed.UTC().Format(time.RFC3339Nano), "difficulty_snapshot": task["difficulty"], "priority_snapshot": task["priority"], "effective_deadline_snapshot": deadlineValue, "stat_id_snapshot": statID, "formula_version": "rpg-v1", "command_id": m.ID, "created_at": now.Format(time.RFC3339Nano), "sync_version": revision}
	ledgerID, err := serverUUID(now)
	if err != nil {
		return nil, nil, "", "", err
	}
	ledger := p.Entity{"id": ledgerID, "workspace_id": ws, "award_key": "task:" + m.EntityID, "event_type": "completion", "source_id": completionID, "xp_delta": xp, "gold_delta": gold, "stat_id": statID, "stat_xp_delta": statXP, "formula_version": "rpg-v1", "calculation_snapshot": map[string]any{"reward_policy": policy, "reward_mode": task["reward_mode"], "on_time": onTime, "difficulty": task["difficulty"], "priority": task["priority"], "effective_deadline": deadlineValue, "xp_awarded": xp, "gold_awarded": gold}, "created_at": now.Format(time.RFC3339Nano), "sync_version": revision}
	awards := []p.Change{{Kind: "activity_completion", ID: completionID, Payload: history}, {Kind: "economy_ledger", ID: ledgerID, Payload: ledger}, {Kind: "character", ID: p.String(character, "id"), Payload: character}}
	if statChange != nil {
		awards = append(awards, *statChange)
	}
	return changes, awards, "applied", "", nil
}

// prepareTaskOccurrence completes one immutable occurrence of a recurring task.
// The master stays open; a new occurrence row, first-completion history, ledger
// and projections are committed together in the same revision.
func prepareTaskOccurrence(data dataset, m p.Mutation, ws, device, revision string, now time.Time) ([]affected, []p.Change, string, syncError, error) {
	task, code := ref(data, "task", m.EntityID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if task["recurrence"] == nil {
		return nil, nil, "rejected", "INVALID_STATE", nil
	}
	if task["status"] == "cancelled" {
		return nil, nil, "rejected", "INVALID_STATE", nil
	}
	base, err := p.Revision(m.Base)
	if err != nil {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	currentRevision, _ := p.Revision(p.String(task, "sync_version"))
	if base > currentRevision {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	if code = validateReferences(data, "task", task, true); code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if code = validateTree(data); code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	revisionID, _ := m.Payload["schedule_revision_id"].(string)
	key, _ := m.Payload["occurrence_key"].(string)
	rule, revisionEntity, code := ownerRevision(data, "task", m.EntityID, revisionID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if key < p.String(revisionEntity, "effective_from") {
		return nil, nil, "rejected", "INVALID_OCCURRENCE", nil
	}
	if _, err := recurrence.ValidateOccurrence(rule, key); err != nil || !revisionCovers(data, "task", m.EntityID, revisionID, key) {
		return nil, nil, "rejected", "INVALID_OCCURRENCE", nil
	}
	subject := "task-occurrence:" + m.EntityID + ":" + revisionID + ":" + key
	if historyBySubject(data, subject) != nil {
		return []affected{{"task", m.EntityID, nil}}, nil, "applied", "", nil
	}
	occurrenceID, _ := m.Payload["occurrence_id"].(string)
	completionID, _ := m.Payload["completion_id"].(string)
	if data["task_occurrence"][occurrenceID] != nil {
		return nil, nil, "rejected", "OCCURRENCE_ID_CONFLICT", nil
	}
	if data["activity_completion"][completionID] != nil {
		return nil, nil, "rejected", "COMPLETION_ID_CONFLICT", nil
	}
	completed, _ := time.Parse(time.RFC3339Nano, m.Payload["completed_at"].(string))
	if completed.After(now) {
		completed = now
	}
	deadline := taskDeadline(data, task)
	onTime, err := rpg.OnTime(completed, deadline)
	if err != nil {
		return nil, nil, "", "", err
	}
	policy := "normal"
	xp, gold, err := rpg.TaskAward(p.String(task, "difficulty"), p.String(task, "priority"), p.String(task, "reward_mode"), policy, onTime)
	if err != nil {
		return nil, nil, "", "", err
	}
	statChange, code, err := prepareStatAward(data, task, policy, device, revision, now, xp)
	if err != nil || code != "" {
		return nil, nil, dependencyStatus(code), code, err
	}
	var statID any
	statXP := int64(0)
	if statChange != nil {
		statID, statXP = statChange.ID, xp
	}
	character, err := economyCharacter(data, now, ws)
	if err != nil {
		return nil, nil, "", "", err
	}
	xpTotal, err := rpg.Add(character["xp_total"].(int64), xp)
	if err != nil {
		return nil, nil, "rejected", "ECONOMY_OVERFLOW", nil
	}
	goldTotal, err := rpg.Add(character["gold_balance"].(int64), gold)
	if err != nil {
		return nil, nil, "rejected", "ECONOMY_OVERFLOW", nil
	}
	character["xp_total"], character["gold_balance"] = xpTotal, goldTotal
	character["updated_at"], character["updated_by_device_id"], character["sync_version"] = now.Format(time.RFC3339Nano), device, revision
	var deadlineValue any
	if deadline != nil {
		raw, _ := json.Marshal(deadline)
		if err = p.Decode(raw, &deadlineValue); err != nil {
			return nil, nil, "", "", err
		}
	}
	occurrenceEntity := p.Entity{
		"id": occurrenceID, "workspace_id": ws, "created_at": now.Format(time.RFC3339Nano), "updated_at": now.Format(time.RFC3339Nano),
		"deleted_at": nil, "sync_version": revision, "updated_by_device_id": device,
		"task_id": m.EntityID, "schedule_revision_id": revisionID, "occurrence_key": key,
		"scheduled_local_at": key, "completed_at": completed.UTC().Format(time.RFC3339Nano),
	}
	history := p.Entity{
		"id": completionID, "workspace_id": ws, "subject_type": "task_occurrence", "subject_key": subject,
		"completed_at": completed.UTC().Format(time.RFC3339Nano), "difficulty_snapshot": task["difficulty"],
		"priority_snapshot": task["priority"], "effective_deadline_snapshot": deadlineValue, "stat_id_snapshot": statID,
		"formula_version": "rpg-v1", "command_id": m.ID, "created_at": now.Format(time.RFC3339Nano), "sync_version": revision,
	}
	ledgerID, err := serverUUID(now)
	if err != nil {
		return nil, nil, "", "", err
	}
	ledger := p.Entity{
		"id": ledgerID, "workspace_id": ws, "award_key": subject, "event_type": "completion", "source_id": completionID,
		"xp_delta": xp, "gold_delta": gold, "stat_id": statID, "stat_xp_delta": statXP, "formula_version": "rpg-v1",
		"calculation_snapshot": map[string]any{"reward_policy": policy, "reward_mode": task["reward_mode"], "on_time": onTime, "difficulty": task["difficulty"], "priority": task["priority"], "effective_deadline": deadlineValue, "xp_awarded": xp, "gold_awarded": gold},
		"created_at":           now.Format(time.RFC3339Nano), "sync_version": revision,
	}
	awards := []p.Change{
		{Kind: "activity_completion", ID: completionID, Payload: history},
		{Kind: "economy_ledger", ID: ledgerID, Payload: ledger},
		{Kind: "character", ID: p.String(character, "id"), Payload: character},
	}
	if statChange != nil {
		awards = append(awards, *statChange)
	}
	data["task_occurrence"][occurrenceID] = occurrenceEntity
	changes := []affected{{"task_occurrence", occurrenceID, nil}}
	return changes, awards, "applied", "", nil
}

func writeEconomyEntity(ctx context.Context, c *sql.Conn, change p.Change) error {
	e := change.Payload
	if change.Kind == "character_stat" {
		return writeStatProjection(ctx, c, e)
	}
	if err := p.ValidateEntity(change.Kind, e); err != nil {
		return fmt.Errorf("invalid economy candidate %s %s: %w", change.Kind, change.ID, err)
	}
	fields := p.EntityFields(change.Kind)
	values := make([]any, len(fields))
	marks := make([]string, len(fields))
	updates := []string{}
	for i, key := range fields {
		values[i] = e[key]
		marks[i] = "?"
		if key == "sync_version" {
			values[i], _ = p.Revision(e[key].(string))
		}
		if key == "effective_deadline_snapshot" || key == "calculation_snapshot" {
			raw, err := json.Marshal(e[key])
			if err != nil {
				return err
			}
			values[i] = string(raw)
		}
		if key != "id" && key != "workspace_id" {
			updates = append(updates, key+"=excluded."+key)
		}
	}
	query := "INSERT INTO " + economyTables[change.Kind] + "(" + strings.Join(fields, ",") + ") VALUES(" + strings.Join(marks, ",") + ")"
	if change.Kind == "character" {
		query += " ON CONFLICT(workspace_id,id) DO UPDATE SET " + strings.Join(updates, ",")
	}
	_, err := c.ExecContext(ctx, query, values...)
	return err
}
