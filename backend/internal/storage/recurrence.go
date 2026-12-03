package storage

import (
	"sort"
	"time"

	"questlog/backend/internal/recurrence"
	"questlog/backend/internal/rpg"
	p "questlog/backend/internal/syncprotocol"
)

// revisionFromPayload returns the immutable revision carried by a create or
// schedule patch envelope. Protocol validation already cross-checked it against
// the owner recurrence rule.
func revisionFromPayload(payload map[string]any) (p.Entity, bool) {
	raw, ok := payload["schedule_revision"].(map[string]any)
	if !ok {
		return nil, false
	}
	return p.Entity(raw), true
}

func latestEffectiveFrom(data dataset, ownerType, ownerID string) string {
	best := ""
	for _, revision := range data["schedule_revision"] {
		if revision["owner_type"] == ownerType && revision["owner_id"] == ownerID {
			if value := p.String(revision, "effective_from"); value > best {
				best = value
			}
		}
	}
	return best
}

func nextEffectiveFrom(data dataset, ownerType, ownerID, after string) string {
	best := ""
	for _, revision := range data["schedule_revision"] {
		if revision["owner_type"] == ownerType && revision["owner_id"] == ownerID {
			if value := p.String(revision, "effective_from"); value > after && (best == "" || value < best) {
				best = value
			}
		}
	}
	return best
}

// scheduleOverlap refuses a new revision that would rewrite accepted history:
// any completion at or after effective_from belongs to the older schedule.
func scheduleOverlap(data dataset, ownerType, ownerID, effectiveFrom string) bool {
	kind, field := "habit_log", "habit_id"
	if ownerType == "task" {
		kind, field = "task_occurrence", "task_id"
	}
	for _, record := range data[kind] {
		if record[field] == ownerID && p.String(record, "scheduled_local_at") >= effectiveFrom {
			return true
		}
	}
	return false
}

func ownerRevision(data dataset, ownerType, ownerID, revisionID string) (recurrence.Rule, p.Entity, syncError) {
	revision := data["schedule_revision"][revisionID]
	if revision == nil || revision["owner_type"] != ownerType || revision["owner_id"] != ownerID {
		return recurrence.Rule{}, nil, "MISSING_DEPENDENCY"
	}
	return recurrence.Rule{DTStartLocal: p.String(revision, "dtstart_local"), TZID: p.String(revision, "tzid"), RRULE: p.String(revision, "rrule")}, revision, ""
}

func revisionCovers(data dataset, ownerType, ownerID, revisionID, key string) bool {
	revision := data["schedule_revision"][revisionID]
	if revision == nil {
		return false
	}
	effectiveFrom := p.String(revision, "effective_from")
	if key < effectiveFrom {
		return false
	}
	next := nextEffectiveFrom(data, ownerType, ownerID, effectiveFrom)
	return next == "" || key < next
}

type scheduledOccurrence struct {
	key string
	at  time.Time
}

func generateOccurrences(rule recurrence.Rule, start, end time.Time) ([]recurrence.Occurrence, error) {
	if end.Before(start) {
		return nil, nil
	}
	out := []recurrence.Occurrence{}
	cursor := start
	for !cursor.After(end) {
		chunkEnd := cursor.Add(61*24*time.Hour - time.Second)
		if chunkEnd.After(end) {
			chunkEnd = end
		}
		values, err := recurrence.Between(rule, recurrence.Window{Start: cursor, End: chunkEnd, Limit: recurrence.MaxLimit})
		if err != nil {
			return nil, err
		}
		out = append(out, values...)
		if len(out) > 10000 {
			return nil, recurrence.ErrWindow
		}
		cursor = chunkEnd.Add(time.Second)
	}
	return out, nil
}

// habitOccurrences materialises the bounded chronological occurrence list for
// the current habit revisions and active_from. It never generates thousands of
// missed rows: the result is only compared with the saved logs.
func habitOccurrences(data dataset, habit p.Entity, now time.Time) ([]scheduledOccurrence, error) {
	revisions := []p.Entity{}
	for _, revision := range data["schedule_revision"] {
		if revision["owner_type"] == "habit" && revision["owner_id"] == p.String(habit, "id") {
			revisions = append(revisions, revision)
		}
	}
	sort.Slice(revisions, func(i, j int) bool {
		return p.String(revisions[i], "effective_from") < p.String(revisions[j], "effective_from")
	})
	activeFrom := p.String(habit, "active_from")
	seen := map[string]bool{}
	out := []scheduledOccurrence{}
	for i, revision := range revisions {
		rule := recurrence.Rule{DTStartLocal: p.String(revision, "dtstart_local"), TZID: p.String(revision, "tzid"), RRULE: p.String(revision, "rrule")}
		location, err := time.LoadLocation(rule.TZID)
		if err != nil {
			return nil, recurrence.ErrInvalid
		}
		startLocal := p.String(revision, "effective_from")
		if startLocal < activeFrom {
			// active_from is a calendar date; reuse the wall time of the revision
			// anchor so the first active day still yields a full local timestamp.
			startLocal = activeFrom + startLocal[10:]
		}
		start, err := time.ParseInLocation("2006-01-02T15:04:05", startLocal, location)
		if err != nil {
			return nil, recurrence.ErrInvalid
		}
		end := now
		limitLocal := ""
		if i+1 < len(revisions) {
			limitLocal = p.String(revisions[i+1], "effective_from")
			if boundary, err := time.ParseInLocation("2006-01-02T15:04:05", limitLocal, location); err == nil && boundary.Before(end) {
				end = boundary.Add(-time.Second)
			}
		}
		values, err := generateOccurrences(rule, start, end)
		if err != nil {
			return nil, err
		}
		for _, value := range values {
			if value.OccurrenceKey < startLocal || limitLocal != "" && value.OccurrenceKey >= limitLocal || seen[value.OccurrenceKey] {
				continue
			}
			at, err := time.Parse(time.RFC3339Nano, value.ScheduledAt)
			if err != nil {
				return nil, recurrence.ErrInvalid
			}
			seen[value.OccurrenceKey] = true
			out = append(out, scheduledOccurrence{key: value.OccurrenceKey, at: at})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].key < out[j].key })
	return out, nil
}

// habitStreaks follows scheduled occurrences chronologically. A missing expired
// occurrence resets the count; a saved completed log increments it.
func habitStreaks(occurrences []scheduledOccurrence, logs map[string]p.Entity, now time.Time) map[string]int {
	streaks := map[string]int{}
	count := 0
	for _, occurrence := range occurrences {
		if log := logs[occurrence.key]; log != nil {
			if log["status"] == "completed" {
				count++
				streaks[occurrence.key] = count
			}
			continue
		}
		if occurrence.at.After(now) {
			break
		}
		count = 0
	}
	return streaks
}

func habitSubject(habitID, revisionID, key string) string {
	return "habit:" + habitID + ":" + revisionID + ":" + key
}

func habitStreakLogExists(data dataset, habitID, revisionID, key string) bool {
	for _, log := range data["habit_log"] {
		if log["habit_id"] == habitID && log["schedule_revision_id"] == revisionID && log["occurrence_key"] == key {
			return true
		}
	}
	return false
}

func historyBySubject(data dataset, subject string) p.Entity {
	for _, history := range data["activity_completion"] {
		if history["subject_key"] == subject {
			return history
		}
	}
	return nil
}

// economyCharacter returns an existing character projection or a lazily created
// zero character. It never persists the candidate itself.
func economyCharacter(data dataset, now time.Time, ws string) (p.Entity, error) {
	for _, character := range data["character"] {
		return p.Clone(character), nil
	}
	id, err := serverUUID(now)
	if err != nil {
		return nil, err
	}
	return p.Entity{"id": id, "workspace_id": ws, "created_at": now.Format(time.RFC3339Nano), "updated_at": now.Format(time.RFC3339Nano), "deleted_at": nil, "sync_version": "0", "updated_by_device_id": "", "display_name": "", "xp_total": int64(0), "gold_balance": int64(0)}, nil
}

func prepareHabitEconomy(data dataset, m p.Mutation, ws, device, revision string, now time.Time) ([]affected, []p.Change, string, syncError, error) {
	if p.ValidatePayload(m, ws) != nil {
		return nil, nil, "rejected", "INVALID_ENTITY", nil
	}
	habit, code := ref(data, "habit", m.EntityID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if m.Operation != "habit.complete" {
		return nil, nil, "rejected", "OPERATION_NOT_SUPPORTED", nil
	}
	if habit["archived_at"] != nil {
		return nil, nil, "rejected", "ARCHIVED_HABIT", nil
	}
	base, err := p.Revision(m.Base)
	if err != nil {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	currentRevision, _ := p.Revision(p.String(habit, "sync_version"))
	if base > currentRevision {
		return nil, nil, "rejected", "INVALID_BASE_VERSION", nil
	}
	if code = validateReferences(data, "habit", habit, true); code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	revisionID, _ := m.Payload["schedule_revision_id"].(string)
	key, _ := m.Payload["occurrence_key"].(string)
	rule, revisionEntity, code := ownerRevision(data, "habit", m.EntityID, revisionID)
	if code != "" {
		return nil, nil, dependencyStatus(code), code, nil
	}
	if key < p.String(revisionEntity, "effective_from") {
		return nil, nil, "rejected", "INVALID_OCCURRENCE", nil
	}
	occurrence, err := recurrence.ValidateOccurrence(rule, key)
	if err != nil || !revisionCovers(data, "habit", m.EntityID, revisionID, key) {
		return nil, nil, "rejected", "INVALID_OCCURRENCE", nil
	}
	occurrenceAt, _ := time.Parse(time.RFC3339Nano, occurrence.ScheduledAt)
	if occurrenceAt.After(now) {
		return nil, nil, "rejected", "FUTURE_OCCURRENCE", nil
	}
	subject := habitSubject(m.EntityID, revisionID, key)
	if historyBySubject(data, subject) != nil {
		return []affected{{"habit", m.EntityID, nil}}, nil, "applied", "", nil
	}
	logID, _ := m.Payload["log_id"].(string)
	completionID, _ := m.Payload["completion_id"].(string)
	if habitStreakLogExists(data, m.EntityID, revisionID, key) || data["habit_log"][logID] != nil {
		return nil, nil, "rejected", "LOG_EXISTS", nil
	}
	if data["activity_completion"][completionID] != nil {
		return nil, nil, "rejected", "COMPLETION_ID_CONFLICT", nil
	}
	completed, _ := time.Parse(time.RFC3339Nano, m.Payload["completed_at"].(string))
	if completed.After(now) {
		completed = now
	}
	logEntity := p.Entity{
		"id": logID, "workspace_id": ws, "created_at": now.Format(time.RFC3339Nano), "updated_at": now.Format(time.RFC3339Nano),
		"deleted_at": nil, "sync_version": revision, "updated_by_device_id": device,
		"habit_id": m.EntityID, "schedule_revision_id": revisionID, "occurrence_key": key,
		"scheduled_local_at": key, "status": "completed", "completed_at": completed.UTC().Format(time.RFC3339Nano),
		"shield_purchase_id": nil,
	}
	logs := map[string]p.Entity{}
	streakLogs := map[string]p.Entity{}
	for _, log := range data["habit_log"] {
		if log["habit_id"] != m.EntityID {
			continue
		}
		switch log["status"] {
		case "completed":
			logs[p.String(log, "occurrence_key")] = log
			streakLogs[p.String(log, "occurrence_key")] = log
		case "frozen":
			// A frozen occurrence preserves the run without increasing it and has
			// no history or award, so it only participates in streak calculation.
			streakLogs[p.String(log, "occurrence_key")] = log
		}
	}
	logs[key] = logEntity
	streakLogs[key] = logEntity
	occurrences, err := habitOccurrences(data, habit, now)
	if err != nil {
		return nil, nil, "rejected", "SCHEDULE_WINDOW_TOO_LARGE", nil
	}
	streaks := habitStreaks(occurrences, streakLogs, now)
	streak := streaks[key]
	if streak < 1 {
		streak = 1
	}
	xp, gold, percent, err := rpg.HabitAward(p.String(habit, "difficulty"), streak)
	if err != nil {
		return nil, nil, "", "", err
	}
	statChange, code, err := prepareStatAward(data, habit, "normal", device, revision, now, xp)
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
	baseGold, _, _, err := rpg.HabitAward(p.String(habit, "difficulty"), 1)
	if err != nil {
		return nil, nil, "", "", err
	}
	history := p.Entity{
		"id": completionID, "workspace_id": ws, "subject_type": "habit_occurrence", "subject_key": subject,
		"completed_at": completed.UTC().Format(time.RFC3339Nano), "difficulty_snapshot": habit["difficulty"],
		"priority_snapshot": "medium", "effective_deadline_snapshot": nil, "stat_id_snapshot": statID,
		"formula_version": "rpg-v1", "command_id": m.ID, "created_at": now.Format(time.RFC3339Nano), "sync_version": revision,
	}
	ledgerID, err := serverUUID(now)
	if err != nil {
		return nil, nil, "", "", err
	}
	ledger := p.Entity{
		"id": ledgerID, "workspace_id": ws, "award_key": subject + ":base", "event_type": "completion", "source_id": completionID,
		"xp_delta": xp, "gold_delta": gold, "stat_id": statID, "stat_xp_delta": statXP, "formula_version": "rpg-v1",
		"calculation_snapshot": map[string]any{"kind": "habit_base", "difficulty": habit["difficulty"], "streak_count": int64(streak), "streak_multiplier_percent": percent, "base_gold": baseGold, "xp_awarded": xp, "gold_awarded": gold},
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
	// Recompute chronological streaks over every saved log. The fresh log's base
	// ledger already paid its desired gold, so only later logs can gain a delta.
	histories := map[string]p.Entity{subject: history}
	for _, existing := range data["activity_completion"] {
		histories[p.String(existing, "subject_key")] = existing
	}
	paid := map[string]int64{subject: gold}
	for _, entry := range data["economy_ledger"] {
		existing := data["activity_completion"][p.String(entry, "source_id")]
		if existing == nil {
			continue
		}
		if value, ok := entry["gold_delta"].(int64); ok {
			paid[p.String(existing, "subject_key")] += value
		}
	}
	streakChanges, awards, code, err := prepareHabitStreakUpdates(data, habit, revision, now, logs, streaks, histories, paid, awards)
	if err != nil || code != "" {
		return nil, nil, dependencyStatus(code), code, err
	}
	// Late-sync streak adjustments are gold-only ledger events; fold them into
	// the character projection committed in this same transaction.
	adjustmentGold := int64(0)
	for _, award := range awards {
		if award.Kind == "economy_ledger" && award.Payload["event_type"] == "streak_adjustment" {
			adjustmentGold += award.Payload["gold_delta"].(int64)
		}
	}
	if adjustmentGold > 0 {
		total, addErr := rpg.Add(character["gold_balance"].(int64), adjustmentGold)
		if addErr != nil {
			return nil, nil, "rejected", "ECONOMY_OVERFLOW", nil
		}
		character["gold_balance"] = total
	}
	data["habit_log"][logID] = logEntity
	changes := []affected{{"habit_log", logID, nil}}
	changes = append(changes, streakChanges...)
	return changes, awards, "applied", "", nil
}

// prepareHabitStreakUpdates rewrites only the mutable streak projection and
// adds positive-only late-sync deltas. Base awards and history are immutable.
func prepareHabitStreakUpdates(data dataset, habit p.Entity, revision string, now time.Time, logs map[string]p.Entity, streaks map[string]int, histories map[string]p.Entity, paid map[string]int64, awards []p.Change) ([]affected, []p.Change, syncError, error) {
	keys := make([]string, 0, len(logs))
	for logKey := range logs {
		keys = append(keys, logKey)
	}
	sort.Strings(keys)
	changes := []affected{}
	for _, logKey := range keys {
		log := logs[logKey]
		logRevision := p.String(log, "schedule_revision_id")
		subject := habitSubject(p.String(habit, "id"), logRevision, logKey)
		history := histories[subject]
		if history == nil {
			return nil, awards, "INVALID_HISTORY", nil
		}
		streak := streaks[logKey]
		if streak < 1 {
			streak = 1
		}
		_, desired, _, err := rpg.HabitAward(p.String(history, "difficulty_snapshot"), streak)
		if err != nil {
			return nil, awards, "", err
		}
		paidGold := paid[subject]
		if desired > paidGold {
			delta := desired - paidGold
			ledgerID, err := serverUUID(now)
			if err != nil {
				return nil, awards, "", err
			}
			adjustment := p.Entity{
				"id": ledgerID, "workspace_id": p.String(history, "workspace_id"), "award_key": subject + ":streak:" + revision,
				"event_type": "streak_adjustment", "source_id": p.String(history, "id"), "xp_delta": int64(0), "gold_delta": delta,
				"stat_id": nil, "stat_xp_delta": int64(0), "formula_version": "rpg-v1",
				"calculation_snapshot": map[string]any{"kind": "habit_streak_adjustment", "difficulty": history["difficulty_snapshot"], "streak_count": int64(streak), "streak_multiplier_percent": rpg.HabitStreakMultiplierPercent(streak), "previous_gold": paidGold, "desired_gold": desired, "gold_delta": delta, "calculation_revision": revision},
				"created_at":           now.Format(time.RFC3339Nano), "sync_version": revision,
			}
			awards = append(awards, p.Change{Kind: "economy_ledger", ID: ledgerID, Payload: adjustment})
			paidGold = desired
			paid[subject] = paidGold
		}
		row := habitStreakRow(data, p.String(habit, "id"), logRevision, logKey)
		var next p.Entity
		if row == nil {
			id, err := serverUUID(now)
			if err != nil {
				return nil, awards, "", err
			}
			next = p.Entity{"id": id, "workspace_id": p.String(history, "workspace_id"), "habit_id": p.String(habit, "id"), "schedule_revision_id": logRevision, "occurrence_key": logKey, "subject_key": subject}
			changes = append(changes, affected{"habit_streak", id, nil})
		} else {
			next = p.Clone(row)
			changes = append(changes, affected{"habit_streak", p.String(row, "id"), nil})
		}
		next["successful_count"], next["paid_gold"], next["calculation_revision"] = int64(streak), paidGold, revision
		next["updated_at"], next["sync_version"] = now.Format(time.RFC3339Nano), revision
		data["habit_streak"][p.String(next, "id")] = next
	}
	return changes, awards, "", nil
}

func habitStreakRow(data dataset, habitID, revisionID, key string) p.Entity {
	for _, row := range data["habit_streak"] {
		if row["habit_id"] == habitID && row["schedule_revision_id"] == revisionID && row["occurrence_key"] == key {
			return row
		}
	}
	return nil
}
