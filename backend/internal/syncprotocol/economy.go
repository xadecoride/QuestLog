package syncprotocol

import (
	"encoding/json"
	"strings"

	"questlog/backend/internal/rpg"
)

func integer(v any) int64 {
	switch n := v.(type) {
	case json.Number:
		i, err := n.Int64()
		if err == nil {
			return i
		}
	case int:
		return int64(n)
	case int64:
		return n
	}
	return -1
}
func EconomyVersion(m Mutation) bool { return integer(m.Payload["economy_version"]) == 1 }
func EconomyVersionValue(m Mutation) int64 {
	return integer(m.Payload["economy_version"])
}
func validAmount(v any) bool { n := integer(v); return n >= 0 && n <= rpg.MaxTotal }
func validDeadline(v any) bool {
	if v == nil {
		return true
	}
	e, ok := v.(map[string]any)
	return ok && fields(e, names("due_date due_at timezone"), false) && validField("due_date", e["due_date"]) && validField("due_at", e["due_at"]) && validField("timezone", e["timezone"]) && ((e["due_date"] == nil) != (e["due_at"] == nil))
}

// Recurrence subject keys embed the immutable revision and the canonical local
// occurrence key: "task-occurrence:<task>:<revision>:<key>" or
// "habit:<habit>:<revision>:<key>".
func validOccurrenceSubject(key, prefix string) bool {
	if !strings.HasPrefix(key, prefix) || len(key) > 256 {
		return false
	}
	parts := strings.SplitN(key[len(prefix):], ":", 3)
	if len(parts) != 3 || !UUID(parts[0]) || !UUID(parts[1]) || !localSecond(parts[2]) {
		return false
	}
	return true
}

func validCompletionAwardKey(key string) bool {
	if strings.HasPrefix(key, "task:") {
		return len(key) == 41 && UUID(key[5:])
	}
	if strings.HasSuffix(key, ":base") {
		return validOccurrenceSubject(strings.TrimSuffix(key, ":base"), "habit:")
	}
	return validOccurrenceSubject(key, "task-occurrence:")
}

func validAdjustmentAwardKey(key string) (string, bool) {
	index := strings.LastIndex(key, ":streak:")
	if index < 0 {
		return "", false
	}
	subject, revision := key[:index], key[index+len(":streak:"):]
	if !decimal.MatchString(revision) || revision == "0" || !validOccurrenceSubject(subject, "habit:") {
		return "", false
	}
	return subject, true
}

func validateEconomyEntity(kind string, e Entity) error {
	if !fields(e, EntityFields(kind), false) {
		return ErrInvalid
	}
	for _, key := range names("id workspace_id created_at sync_version") {
		if !validField(key, e[key]) {
			return ErrInvalid
		}
	}
	if kind == "character" {
		for _, key := range names("updated_at updated_by_device_id") {
			if !validField(key, e[key]) {
				return ErrInvalid
			}
		}
		if e["deleted_at"] != nil || !text(e["display_name"], 0, 300) || !validAmount(e["xp_total"]) || !validAmount(e["gold_balance"]) {
			return ErrInvalid
		}
		return nil
	}
	if e["formula_version"] != "rpg-v1" {
		return ErrInvalid
	}
	if kind == "activity_completion" {
		subjectType, subjectKey := e["subject_type"], String(e, "subject_key")
		switch subjectType {
		case "task":
			if !UUID(subjectKey) {
				return ErrInvalid
			}
		case "task_occurrence":
			if !validOccurrenceSubject(subjectKey, "task-occurrence:") {
				return ErrInvalid
			}
		case "habit_occurrence":
			if !validOccurrenceSubject(subjectKey, "habit:") || e["priority_snapshot"] != "medium" || e["effective_deadline_snapshot"] != nil {
				return ErrInvalid
			}
		default:
			return ErrInvalid
		}
		if !validField("id", e["subject_key"]) && subjectType == "task" {
			return ErrInvalid
		}
		if !validField("id", e["command_id"]) || e["completed_at"] == nil || !validField("completed_at", e["completed_at"]) || !validField("difficulty", e["difficulty_snapshot"]) || !validField("priority", e["priority_snapshot"]) || !validField("stat_id_snapshot", e["stat_id_snapshot"]) || !validDeadline(e["effective_deadline_snapshot"]) {
			return ErrInvalid
		}
		return nil
	}
	snapshot, ok := e["calculation_snapshot"].(map[string]any)
	if !ok {
		return ErrInvalid
	}
	switch e["event_type"] {
	case "completion":
		if snapshot["kind"] == "habit_base" {
			return validateHabitBaseLedger(e, snapshot)
		}
		if !fields(snapshot, names("reward_policy reward_mode on_time difficulty priority effective_deadline xp_awarded gold_awarded"), false) || !member(snapshot["reward_policy"], "normal legacy_none") || !validField("reward_mode", snapshot["reward_mode"]) || !validField("difficulty", snapshot["difficulty"]) || !validField("priority", snapshot["priority"]) || !validDeadline(snapshot["effective_deadline"]) {
			return ErrInvalid
		}
		onTime, ok := snapshot["on_time"].(bool)
		if !ok || (onTime && snapshot["effective_deadline"] == nil) {
			return ErrInvalid
		}
		xp, gold, err := rpg.TaskAward(snapshot["difficulty"].(string), snapshot["priority"].(string), snapshot["reward_mode"].(string), snapshot["reward_policy"].(string), onTime)
		statXP := int64(0)
		if e["stat_id"] != nil {
			statXP = xp
		}
		if err != nil || integer(e["xp_delta"]) != xp || integer(e["gold_delta"]) != gold || integer(snapshot["xp_awarded"]) != xp || integer(snapshot["gold_awarded"]) != gold || !validField("id", e["source_id"]) || !isString(e["award_key"]) || !validCompletionAwardKey(String(e, "award_key")) || !validField("stat_id", e["stat_id"]) || integer(e["stat_xp_delta"]) != statXP || snapshot["reward_policy"] == "legacy_none" && e["stat_id"] != nil {
			return ErrInvalid
		}
		return nil
	case "streak_adjustment":
		return validateAdjustmentLedger(e, snapshot)
	case "purchase":
		return validatePurchaseLedger(e, snapshot)
	}
	return ErrInvalid
}

func validPurchaseAwardKey(key string) bool {
	if !strings.HasPrefix(key, "purchase:") {
		return false
	}
	return UUID(key[len("purchase:"):])
}

// validatePurchaseLedger checks a confirmed spend against its immutable price
// snapshot. Remaining quantity may only decrease through shield consumption.
func validatePurchaseLedger(e Entity, snapshot map[string]any) error {
	if !fields(snapshot, names("kind unit_price_gold quantity total_price_gold remaining_quantity"), false) || snapshot["kind"] != "purchase" {
		return ErrInvalid
	}
	unit, quantity := integer(snapshot["unit_price_gold"]), integer(snapshot["quantity"])
	total, remaining := integer(snapshot["total_price_gold"]), integer(snapshot["remaining_quantity"])
	if unit < 1 || quantity < 1 || quantity > 100 || total != unit*quantity || total > rpg.MaxTotal || remaining != quantity {
		return ErrInvalid
	}
	if integer(e["xp_delta"]) != 0 || integer(e["gold_delta"]) != -total || e["stat_id"] != nil || integer(e["stat_xp_delta"]) != 0 ||
		!validField("id", e["source_id"]) || !validPurchaseAwardKey(String(e, "award_key")) {
		return ErrInvalid
	}
	return nil
}

func validateHabitBaseLedger(e Entity, snapshot map[string]any) error {
	if !fields(snapshot, names("kind difficulty streak_count streak_multiplier_percent base_gold xp_awarded gold_awarded"), false) || !validField("difficulty", snapshot["difficulty"]) || !integerValue(snapshot["streak_count"]) || integer(snapshot["streak_count"]) < 1 || !integerValue(snapshot["streak_multiplier_percent"]) || !validAmount(snapshot["base_gold"]) {
		return ErrInvalid
	}
	streak := int(integer(snapshot["streak_count"]))
	xp, gold, percent, err := rpg.HabitAward(snapshot["difficulty"].(string), streak)
	statXP := int64(0)
	if e["stat_id"] != nil {
		statXP = xp
	}
	if err != nil || integer(snapshot["streak_multiplier_percent"]) != percent || integer(snapshot["xp_awarded"]) != xp || integer(snapshot["gold_awarded"]) != gold || integer(e["xp_delta"]) != xp || integer(e["gold_delta"]) != gold || integer(e["stat_xp_delta"]) != statXP || !validField("id", e["source_id"]) || !isString(e["award_key"]) || !strings.HasSuffix(String(e, "award_key"), ":base") || !validCompletionAwardKey(String(e, "award_key")) {
		return ErrInvalid
	}
	return nil
}

func validateAdjustmentLedger(e Entity, snapshot map[string]any) error {
	if !fields(snapshot, names("kind difficulty streak_count streak_multiplier_percent previous_gold desired_gold gold_delta calculation_revision"), false) || !validField("difficulty", snapshot["difficulty"]) || !integerValue(snapshot["streak_count"]) || integer(snapshot["streak_count"]) < 1 || !validAmount(snapshot["previous_gold"]) || !validAmount(snapshot["desired_gold"]) || !integerValue(snapshot["gold_delta"]) {
		return ErrInvalid
	}
	calculation := snapshot["calculation_revision"]
	if !isString(calculation) || !decimal.MatchString(calculation.(string)) || calculation == "0" {
		return ErrInvalid
	}
	subject, ok := validAdjustmentAwardKey(String(e, "award_key"))
	if !ok || !strings.HasSuffix(String(e, "award_key"), ":streak:"+calculation.(string)) {
		return ErrInvalid
	}
	_ = subject
	streak := int(integer(snapshot["streak_count"]))
	_, desired, percent, err := rpg.HabitAward(snapshot["difficulty"].(string), streak)
	previous, delta := integer(snapshot["previous_gold"]), integer(snapshot["gold_delta"])
	if err != nil || integer(snapshot["streak_multiplier_percent"]) != percent || integer(snapshot["desired_gold"]) != desired || previous >= desired || delta != desired-previous || integer(e["gold_delta"]) != delta || integer(e["xp_delta"]) != 0 || integer(e["stat_xp_delta"]) != 0 || e["stat_id"] != nil || !validField("id", e["source_id"]) {
		return ErrInvalid
	}
	return nil
}
