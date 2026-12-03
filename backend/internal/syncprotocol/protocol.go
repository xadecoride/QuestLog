// Package syncprotocol owns the bounded, strict v1 wire contract. It has no SQL
// or credential storage; the storage layer independently validates entities.
package syncprotocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"questlog/backend/internal/recurrence"
	"questlog/backend/internal/rpg"
)

const MaxPushBytes = 1 << 20
const MaxPullBytes = 8 << 20
const MaxSnapshotBytes = 25 << 20

var ErrInvalid = errors.New("INVALID_REQUEST")
var uuid = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var decimal = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)
var signedDecimal = regexp.MustCompile(`^(-?)(0|[1-9][0-9]*)$`)
var workspace = regexp.MustCompile(`^[0-9a-f]{64}$`)
var sortKey = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
var color = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
var zone = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$`)
var statKey = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)

type Entity map[string]any
type Stamp struct {
	Wall     int64  `json:"wall_time_ms"`
	Logical  int64  `json:"logical_counter"`
	Device   string `json:"device_id"`
	Mutation string `json:"mutation_id"`
}
type Mutation struct {
	ID        string         `json:"mutation_id"`
	Operation string         `json:"operation"`
	Kind      string         `json:"entity_type"`
	EntityID  string         `json:"entity_id"`
	Base      string         `json:"base_sync_version"`
	UpdatedAt string         `json:"updated_at"`
	Stamp     Stamp          `json:"lww_stamp"`
	Payload   map[string]any `json:"payload"`
}
type Push struct {
	Version   int        `json:"protocol_version"`
	Device    string     `json:"device_id"`
	Mutations []Mutation `json:"mutations"`
}
type Receipt struct {
	ID       string  `json:"mutation_id"`
	Status   string  `json:"status"`
	Revision string  `json:"committed_revision"`
	Code     *string `json:"error_code"`
}
type Change struct {
	Kind    string `json:"entity_type"`
	ID      string `json:"entity_id"`
	Payload Entity `json:"payload"`
}
type Transaction struct {
	Revision string   `json:"revision"`
	Changes  []Change `json:"changes"`
}
type PushResponse struct {
	Workspace  string    `json:"workspace_id"`
	Version    int       `json:"protocol_version"`
	ServerTime string    `json:"server_time"`
	Results    []Receipt `json:"results"`
}
type PullResponse struct {
	Workspace    string        `json:"workspace_id"`
	Version      int           `json:"protocol_version"`
	ServerTime   string        `json:"server_time"`
	Transactions []Transaction `json:"transactions"`
	Next         string        `json:"next_cursor"`
	More         bool          `json:"has_more"`
}
type Snapshot struct {
	Workspace  string   `json:"workspace_id"`
	Version    int      `json:"protocol_version"`
	ServerTime string   `json:"server_time"`
	Watermark  string   `json:"watermark"`
	Changes    []Change `json:"changes"`
}

func UUID(value string) bool { return uuid.MatchString(value) }
func ValidReceipt(r Receipt) bool {
	revision, err := Revision(r.Revision)
	if err != nil || !UUID(r.ID) {
		return false
	}
	switch r.Status {
	case "applied", "merged", "duplicate":
		return revision > 0 && r.Code == nil
	case "rejected", "blocked_dependency":
		return revision == 0 && r.Code != nil && regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`).MatchString(*r.Code)
	default:
		return false
	}
}
func ValidChange(c Change, ws, revision string) bool {
	return UUID(c.ID) && ValidateEntity(c.Kind, c.Payload) == nil && String(c.Payload, "id") == c.ID && String(c.Payload, "workspace_id") == ws && String(c.Payload, "sync_version") == revision && revision != "0"
}
func Revision(value string) (int64, error) {
	if !decimal.MatchString(value) {
		return 0, ErrInvalid
	}
	return strconv.ParseInt(value, 10, 64)
}
func String(e Entity, key string) string { value, _ := e[key].(string); return value }
func Clone(e Entity) Entity {
	out := Entity{}
	for k, v := range e {
		out[k] = v
	}
	return out
}
func NullString(e Entity, key string) bool { return e[key] == nil || isString(e[key]) }
func isString(v any) bool                  { _, ok := v.(string); return ok }
func fields(e map[string]any, expected []string, optional bool) bool {
	allowed := map[string]bool{}
	for _, key := range expected {
		allowed[key] = true
		if !optional {
			if _, ok := e[key]; !ok {
				return false
			}
		}
	}
	for key := range e {
		if !allowed[key] {
			return false
		}
	}
	return true
}
func names(s string) []string { return strings.Fields(s) }

// Decode rejects duplicate JSON keys (encoding/json alone silently accepts
// them), trailing values, fractional/exponent numbers, and excessive nesting.
func Decode(data []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if _, err := readValue(decoder, 0); err != nil {
		return ErrInvalid
	}
	if _, err := decoder.Token(); err != io.EOF {
		return ErrInvalid
	}
	strict := json.NewDecoder(bytes.NewReader(data))
	strict.UseNumber()
	strict.DisallowUnknownFields()
	if err := strict.Decode(target); err != nil {
		return ErrInvalid
	}
	return nil
}
func readValue(d *json.Decoder, depth int) (any, error) {
	if depth > 32 {
		return nil, ErrInvalid
	}
	token, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch value := token.(type) {
	case json.Delim:
		if value == '{' {
			out := map[string]any{}
			for d.More() {
				keyToken, err := d.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyToken.(string)
				if !ok {
					return nil, ErrInvalid
				}
				if _, ok := out[key]; ok {
					return nil, ErrInvalid
				}
				v, err := readValue(d, depth+1)
				if err != nil {
					return nil, err
				}
				out[key] = v
			}
			_, err := d.Token()
			return out, err
		}
		if value == '[' {
			out := []any{}
			for d.More() {
				v, err := readValue(d, depth+1)
				if err != nil {
					return nil, err
				}
				out = append(out, v)
			}
			_, err := d.Token()
			return out, err
		}
		return nil, ErrInvalid
	case json.Number:
		// Signed integers are valid wire values: purchase ledger rows carry a
		// negative gold_delta. Fractions and exponents stay rejected.
		if !signedDecimal.MatchString(string(value)) {
			return nil, ErrInvalid
		}
		n, err := value.Int64()
		if err != nil || n > 9007199254740991 || n < -9007199254740991 {
			return nil, ErrInvalid
		}
		return value, nil
	default:
		return token, nil
	}
}
func CanonicalHash(m Mutation) (string, error) {
	// Go json.Marshal sorts map keys and emits stable struct keys; canonicalize
	// the entire mutation through a map so TS sorted-key fixtures match too.
	raw, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	var obj map[string]any
	if err = Decode(raw, &obj); err != nil {
		return "", err
	}
	canonical := canonicalJSON(obj)
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]), nil
}

// Contract object keys are ASCII. Strings follow JSON.stringify, not Go's
// HTML-safe encoder (which unnecessarily escapes <, &, U+2028 and U+2029).
func canonicalJSON(value any) []byte {
	var b bytes.Buffer
	var write func(any)
	quote := func(s string) {
		b.WriteByte('"')
		for _, r := range s {
			switch r {
			case '"', '\\':
				b.WriteByte('\\')
				b.WriteRune(r)
			case '\b':
				b.WriteString(`\b`)
			case '\f':
				b.WriteString(`\f`)
			case '\n':
				b.WriteString(`\n`)
			case '\r':
				b.WriteString(`\r`)
			case '\t':
				b.WriteString(`\t`)
			default:
				if r < 32 {
					b.WriteString(`\u00`)
					b.WriteByte("0123456789abcdef"[r>>4])
					b.WriteByte("0123456789abcdef"[r&15])
				} else {
					b.WriteRune(r)
				}
			}
		}
		b.WriteByte('"')
	}
	write = func(v any) {
		switch x := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(x))
			for key := range x {
				keys = append(keys, key)
			}
			sort.Strings(keys)
			b.WriteByte('{')
			for i, key := range keys {
				if i > 0 {
					b.WriteByte(',')
				}
				quote(key)
				b.WriteByte(':')
				write(x[key])
			}
			b.WriteByte('}')
		case []any:
			b.WriteByte('[')
			for i, item := range x {
				if i > 0 {
					b.WriteByte(',')
				}
				write(item)
			}
			b.WriteByte(']')
		case string:
			quote(x)
		case json.Number:
			b.WriteString(string(x))
		case bool:
			if x {
				b.WriteString("true")
			} else {
				b.WriteString("false")
			}
		case nil:
			b.WriteString("null")
		}
	}
	write(value)
	return b.Bytes()
}
func ParsePush(raw []byte) (Push, error) {
	var p Push
	if len(raw) > MaxPushBytes || Decode(raw, &p) != nil || p.Version != 1 || !UUID(p.Device) || len(p.Mutations) < 1 || len(p.Mutations) > 100 {
		return p, ErrInvalid
	}
	var object map[string]any
	if Decode(raw, &object) != nil || !fields(object, names("protocol_version device_id mutations"), false) {
		return p, ErrInvalid
	}
	for _, value := range object["mutations"].([]any) {
		m, ok := value.(map[string]any)
		if !ok || !fields(m, names("mutation_id operation entity_type entity_id base_sync_version updated_at lww_stamp payload"), false) {
			return p, ErrInvalid
		}
		stamp, ok := m["lww_stamp"].(map[string]any)
		if !ok || !fields(stamp, names("wall_time_ms logical_counter device_id mutation_id"), false) {
			return p, ErrInvalid
		}
	}
	seen := map[string]bool{}
	for _, m := range p.Mutations {
		bytes, _ := json.Marshal(m)
		if len(bytes) > 65536 || seen[m.ID] || !UUID(m.ID) || !UUID(m.EntityID) || m.Stamp.Mutation != m.ID || m.Stamp.Device != p.Device || m.Stamp.Wall < 0 || m.Stamp.Wall > 9007199254740991 || m.Stamp.Logical < 0 || m.Stamp.Logical > 9007199254740991 || !Timestamp(m.UpdatedAt, false) {
			return p, ErrInvalid
		}
		if _, err := Revision(m.Base); err != nil {
			return p, ErrInvalid
		}
		if !KnownKind(m.Kind) || m.Payload == nil {
			return p, ErrInvalid
		}
		seen[m.ID] = true
	}
	return p, nil
}
func KnownKind(kind string) bool {
	// Only mutable metadata entities may appear in Push entity CRUD. The read
	// union is intentionally wider (ValidateEntity/EntityFields below). Read-only
	// kinds still parse so their semantic command envelopes can reference them.
	return kind == "task" || kind == "project" || kind == "section" || kind == "tag" || kind == "character_stat" || kind == "habit" || kind == "reward" || kind == "inventory_purchase"
}
func Timestamp(value string, offset bool) bool {
	if !offset && !strings.HasSuffix(value, "Z") {
		return false
	}
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}
func Date(value string) bool {
	t, err := time.Parse("2006-01-02", value)
	return err == nil && t.Format("2006-01-02") == value
}
func localSecond(value string) bool {
	_, err := time.Parse("2006-01-02T15:04:05", value)
	return err == nil
}
func validTimezone(value string) bool {
	if len(value) > 100 || !zone.MatchString(value) {
		return false
	}
	_, err := time.LoadLocation(value)
	return err == nil
}
func asciiPrintable(value string) bool {
	for _, r := range value {
		if r < 33 || r > 126 {
			return false
		}
	}
	return value != ""
}
func member(v any, allowed string) bool {
	if !isString(v) {
		return false
	}
	for _, s := range names(allowed) {
		if s == v {
			return true
		}
	}
	return false
}
func text(v any, min, max int) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	n := len(utf16.Encode([]rune(s)))
	return n >= min && n <= max
}
func integerValue(v any) bool {
	switch n := v.(type) {
	case int64:
		return n >= 0
	case int:
		return n >= 0
	case json.Number:
		value, err := n.Int64()
		return err == nil && value >= 0
	}
	return false
}
func validRecurrence(dtstart, tzid, rrule any, revisionID any) bool {
	if !isString(dtstart) || !isString(tzid) || !isString(rrule) {
		return false
	}
	if revisionID != nil && (!isString(revisionID) || !UUID(revisionID.(string))) {
		return false
	}
	_, err := recurrence.Parse(recurrence.Rule{DTStartLocal: dtstart.(string), TZID: tzid.(string), RRULE: rrule.(string)})
	return err == nil
}
func validRuleObject(v any) bool {
	obj, ok := v.(map[string]any)
	if !ok || !fields(obj, names("dtstart_local tzid rrule schedule_revision_id"), false) {
		return false
	}
	return validRecurrence(obj["dtstart_local"], obj["tzid"], obj["rrule"], obj["schedule_revision_id"])
}
func validField(key string, v any) bool {
	switch key {
	case "title":
		return text(v, 1, 300) && strings.TrimSpace(v.(string)) == v
	case "description", "description_md":
		return text(v, 0, 20000)
	case "id", "updated_by_device_id":
		return isString(v) && UUID(v.(string))
	case "workspace_id":
		return isString(v) && workspace.MatchString(v.(string))
	case "sync_version":
		if !isString(v) {
			return false
		}
		_, err := Revision(v.(string))
		return err == nil
	case "project_id", "section_id", "parent_task_id", "default_stat_id", "stat_id", "stat_id_snapshot":
		return v == nil || isString(v) && UUID(v.(string))
	case "created_at", "updated_at":
		return isString(v) && Timestamp(v.(string), false)
	case "active_from":
		return isString(v) && Date(v.(string))
	case "dtstart_local", "effective_from", "occurrence_key", "scheduled_local_at":
		return isString(v) && localSecond(v.(string))
	case "deleted_at", "archived_at", "completed_at":
		return v == nil || isString(v) && Timestamp(v.(string), false)
	case "scheduled_date", "due_date":
		return v == nil || isString(v) && Date(v.(string))
	case "due_at":
		return v == nil || isString(v) && Timestamp(v.(string), true)
	case "timezone":
		if !isString(v) || len(v.(string)) > 100 || !zone.MatchString(v.(string)) {
			return false
		}
		_, err := time.LoadLocation(v.(string))
		return err == nil
	case "sort_key":
		return isString(v) && sortKey.MatchString(v.(string))
	case "color":
		return isString(v) && color.MatchString(v.(string))
	case "icon":
		return text(v, 0, 100)
	case "key":
		return isString(v) && statKey.MatchString(v.(string))
	case "xp_total":
		return validAmount(v)
	case "price_gold", "unit_price_gold", "total_price_gold", "quantity", "remaining_quantity":
		return validAmount(v)
	case "reward_id", "purchase_id", "command_id":
		return isString(v) && UUID(v.(string))
	case "reward_title_snapshot":
		return text(v, 1, 300)
	case "reward_kind_snapshot":
		return member(v, "real_world shield")
	case "kind":
		return member(v, "real_world shield")
	case "purchased_at":
		return isString(v) && Timestamp(v.(string), false)
	case "redeemed_at":
		return v == nil || isString(v) && Timestamp(v.(string), false)
	case "enabled":
		_, ok := v.(bool)
		return ok
	case "recurrence":
		return v == nil || validRuleObject(v)
	case "shield_enabled":
		_, ok := v.(bool)
		return ok
	case "owner_type":
		return member(v, "task habit")
	case "shield_purchase_id":
		return v == nil || isString(v) && UUID(v.(string))
	case "owner_id", "task_id", "habit_id", "schedule_revision_id", "completion_id", "log_id", "occurrence_id":
		return isString(v) && UUID(v.(string))
	case "tzid":
		return isString(v) && validTimezone(v.(string))
	case "rrule":
		return isString(v) && len(v.(string)) <= 512 && asciiPrintable(v.(string))
	case "subject_key":
		return isString(v) && len(v.(string)) <= 256
	case "successful_count":
		return integerValue(v)
	case "paid_gold", "gold_delta", "stat_xp_delta":
		return validAmount(v)
	case "calculation_revision":
		return isString(v) && decimal.MatchString(v.(string))
	case "event_type":
		return member(v, "completion streak_adjustment")
	case "status":
		if _, isInt := v.(int64); isInt {
			return false
		}
		return member(v, "open completed cancelled frozen rejected")
	case "priority":
		return member(v, "low medium high critical")
	case "difficulty":
		return member(v, "trivial easy medium hard epic")
	case "reward_mode":
		return member(v, "normal none")
	case "tag_ids":
		list, ok := v.([]any)
		if !ok || len(list) > 50 {
			return false
		}
		seen := map[string]bool{}
		for _, v := range list {
			if !isString(v) || !UUID(v.(string)) || seen[v.(string)] {
				return false
			}
			seen[v.(string)] = true
		}
		return true
	}
	return false
}
func EntityFields(kind string) []string {
	base := "id workspace_id created_at updated_at deleted_at sync_version updated_by_device_id "
	switch kind {
	case "task":
		return names(base + "project_id section_id parent_task_id title description_md status priority difficulty tag_ids stat_id sort_key scheduled_date due_date due_at timezone completed_at recurrence reward_mode")
	case "habit":
		return names(base + "project_id title description_md tag_ids stat_id difficulty recurrence active_from archived_at shield_enabled")
	case "schedule_revision":
		return names("id workspace_id owner_type owner_id dtstart_local tzid rrule effective_from created_at sync_version")
	case "task_occurrence":
		return names(base + "task_id schedule_revision_id occurrence_key scheduled_local_at completed_at")
	case "habit_log":
		return names(base + "habit_id schedule_revision_id occurrence_key scheduled_local_at status completed_at shield_purchase_id")
	case "habit_streak":
		return names("id workspace_id habit_id schedule_revision_id occurrence_key subject_key successful_count paid_gold calculation_revision updated_at sync_version")
	case "project":
		return names(base + "title description color icon sort_key default_stat_id archived_at")
	case "section":
		return names(base + "project_id title sort_key")
	case "tag":
		return names(base + "title color default_stat_id")
	case "character_stat":
		return names(base + "key title icon color xp_total sort_key")
	case "reward":
		return names(base + "title description price_gold kind icon sort_key enabled")
	case "inventory_purchase":
		return names(base + "reward_id reward_title_snapshot reward_kind_snapshot unit_price_gold quantity total_price_gold remaining_quantity status purchased_at redeemed_at command_id")
	case "character":
		return names(base + "display_name xp_total gold_balance")
	case "activity_completion":
		return names("id workspace_id subject_type subject_key completed_at difficulty_snapshot priority_snapshot effective_deadline_snapshot stat_id_snapshot formula_version command_id created_at sync_version")
	case "economy_ledger":
		return names("id workspace_id award_key event_type source_id xp_delta gold_delta stat_id stat_xp_delta formula_version calculation_snapshot created_at sync_version")
	}
	return nil
}
func ValidateEntity(kind string, e Entity) error {
	if kind == "character" || kind == "activity_completion" || kind == "economy_ledger" {
		return validateEconomyEntity(kind, e)
	}
	if !KnownKind(kind) && !ReadOnlyKind(kind) || !fields(e, EntityFields(kind), false) {
		return ErrInvalid
	}
	for key, v := range e {
		if !validField(key, v) {
			return ErrInvalid
		}
	}
	switch kind {
	case "section":
		if e["project_id"] == nil {
			return ErrInvalid
		}
	case "task":
		if (e["due_date"] != nil && e["due_at"] != nil) || ((e["status"] == "completed") != (e["completed_at"] != nil)) || (e["section_id"] != nil && e["project_id"] == nil) {
			return ErrInvalid
		}
	case "habit":
		if e["recurrence"] == nil || !validField("active_from", e["active_from"]) || !validField("shield_enabled", e["shield_enabled"]) {
			return ErrInvalid
		}
	case "schedule_revision":
		if !member(e["owner_type"], "task habit") || e["effective_from"].(string) < e["dtstart_local"].(string) || !validRecurrence(e["dtstart_local"], e["tzid"], e["rrule"], nil) {
			return ErrInvalid
		}
	case "task_occurrence":
		if e["scheduled_local_at"] != e["occurrence_key"] || e["completed_at"] == nil {
			return ErrInvalid
		}
	case "habit_log":
		status := e["status"]
		if e["scheduled_local_at"] != e["occurrence_key"] ||
			(status != "completed" && status != "frozen") ||
			(status == "completed") != (e["completed_at"] != nil) ||
			(status == "frozen") != (e["shield_purchase_id"] != nil) {
			return ErrInvalid
		}
	case "habit_streak":
		if !integerValue(e["successful_count"]) || !integerValue(e["paid_gold"]) || e["calculation_revision"] == "0" {
			return ErrInvalid
		}
	case "reward":
		if integer(e["price_gold"]) < 1 || !member(e["kind"], "real_world shield") || !text(e["description"], 0, 2000) || !text(e["icon"], 0, 64) {
			return ErrInvalid
		}
	case "inventory_purchase":
		unit, quantity := integer(e["unit_price_gold"]), integer(e["quantity"])
		total, remaining := integer(e["total_price_gold"]), integer(e["remaining_quantity"])
		if unit < 1 || quantity < 1 || quantity > 100 || total != unit*quantity || total > rpg.MaxTotal || remaining < 0 || remaining > quantity ||
			e["deleted_at"] != nil || !member(e["status"], "completed rejected") || !validField("purchased_at", e["purchased_at"]) || !validField("redeemed_at", e["redeemed_at"]) {
			return ErrInvalid
		}
	}
	return nil
}
func ReadOnlyKind(kind string) bool {
	return kind == "schedule_revision" || kind == "task_occurrence" || kind == "habit_log" || kind == "habit_streak" || kind == "inventory_purchase"
}
func Groups(kind string) [][]string {
	switch kind {
	case "task":
		return [][]string{{"title", "description_md"}, {"scheduled_date", "due_date", "due_at", "timezone"}, {"project_id", "section_id", "parent_task_id"}, {"priority", "difficulty"}, {"tag_ids"}, {"sort_key"}, {"reward_mode"}, {"stat_id"}, {"recurrence"}}
	case "habit":
		return [][]string{{"title", "description_md"}, {"project_id"}, {"tag_ids"}, {"difficulty", "shield_enabled"}, {"stat_id"}, {"recurrence"}, {"active_from"}, {"archived_at"}}
	case "project":
		return [][]string{{"title", "description"}, {"color"}, {"icon"}, {"sort_key"}, {"archived_at"}, {"default_stat_id"}}
	case "section":
		return [][]string{{"title"}, {"sort_key"}}
	case "tag":
		return [][]string{{"title"}, {"color"}, {"default_stat_id"}}
	case "character_stat":
		return [][]string{{"title"}, {"icon"}, {"color"}, {"sort_key"}}
	case "reward":
		return [][]string{{"title", "description"}, {"price_gold"}, {"kind"}, {"icon"}, {"sort_key"}, {"enabled"}}
	}
	return nil
}
func ValidatePayload(m Mutation, workspaceID string) error {
	if ReadOnlyKind(m.Kind) {
		switch m.Operation {
		case "entity.create", "entity.patch", "entity.delete", "entity.restore":
			return ErrInvalid
		}
	}
	switch m.Operation {
	case "entity.create":
		allowed := "entity"
		if m.Kind == "task" || m.Kind == "habit" {
			allowed += " schedule_revision"
		}
		if !fields(m.Payload, names(allowed), true) {
			return ErrInvalid
		}
		obj, ok := m.Payload["entity"].(map[string]any)
		if !ok {
			return ErrInvalid
		}
		e := Entity(obj)
		if ValidateEntity(m.Kind, e) != nil || String(e, "id") != m.EntityID || String(e, "workspace_id") != workspaceID || String(e, "updated_by_device_id") != m.Stamp.Device || String(e, "sync_version") != "0" || e["deleted_at"] != nil || m.Kind == "task" && e["status"] != "open" || m.Kind == "character_stat" && integer(e["xp_total"]) != 0 {
			return ErrInvalid
		}
		if m.Kind == "task" || m.Kind == "habit" {
			if !validateSchedulePayload(m.Payload, m.Kind, m.EntityID, workspaceID, e) {
				return ErrInvalid
			}
		}
	case "entity.patch":
		allowed := "patch"
		if m.Kind == "task" || m.Kind == "habit" {
			allowed += " schedule_revision"
		}
		if !fields(m.Payload, names(allowed), true) {
			return ErrInvalid
		}
		p, ok := m.Payload["patch"].(map[string]any)
		if !ok || len(p) == 0 {
			return ErrInvalid
		}
		allowedFields := []string{}
		for _, group := range Groups(m.Kind) {
			allowedFields = append(allowedFields, group...)
			count := 0
			for _, key := range group {
				if _, ok := p[key]; ok {
					count++
				}
			}
			if count != 0 && count != len(group) {
				return ErrInvalid
			}
		}
		if !fields(p, allowedFields, true) {
			return ErrInvalid
		}
		for key, v := range p {
			if !validField(key, v) {
				return ErrInvalid
			}
		}
		if m.Kind == "task" || m.Kind == "habit" {
			revision, hasRevision := m.Payload["schedule_revision"]
			if recurrence, hasRecurrence := p["recurrence"]; hasRecurrence {
				if _, ok := recurrence.(map[string]any); !ok || !hasRevision {
					return ErrInvalid
				}
				if !validateScheduleRevision(revision.(map[string]any), m.Kind, m.EntityID, workspaceID) {
					return ErrInvalid
				}
				obj := Entity(revision.(map[string]any))
				rule := recurrence.(map[string]any)
				if obj["dtstart_local"] != rule["dtstart_local"] || obj["tzid"] != rule["tzid"] || obj["rrule"] != rule["rrule"] || obj["id"] != rule["schedule_revision_id"] {
					return ErrInvalid
				}
			} else if hasRevision {
				return ErrInvalid
			}
		}
	case "entity.delete":
		if !fields(m.Payload, names("deleted_at"), false) || !validField("deleted_at", m.Payload["deleted_at"]) || m.Payload["deleted_at"] == nil {
			return ErrInvalid
		}
	case "entity.restore":
		if !fields(m.Payload, names("deleted_at expected_deleted_at tombstone_sync_version"), false) || m.Payload["deleted_at"] != nil || !validField("deleted_at", m.Payload["expected_deleted_at"]) || m.Payload["expected_deleted_at"] == nil || !validField("sync_version", m.Payload["tombstone_sync_version"]) {
			return ErrInvalid
		}
	case "task.complete":
		if m.Kind != "task" || m.Payload["task_id"] != m.EntityID {
			return ErrInvalid
		}
		if version, exists := m.Payload["economy_version"]; exists && integer(version) == 2 {
			if !fields(m.Payload, names("task_id occurrence_id occurrence_key schedule_revision_id scheduled_local_at completed_at economy_version completion_id reward_policy"), false) ||
				!validField("occurrence_id", m.Payload["occurrence_id"]) || !validField("completion_id", m.Payload["completion_id"]) ||
				!validField("schedule_revision_id", m.Payload["schedule_revision_id"]) || !validField("occurrence_key", m.Payload["occurrence_key"]) ||
				m.Payload["scheduled_local_at"] != m.Payload["occurrence_key"] || !validField("completed_at", m.Payload["completed_at"]) ||
				m.Payload["reward_policy"] != "normal" {
				return ErrInvalid
			}
			return nil
		}
		keys := "task_id occurrence_key completed_at"
		if version, exists := m.Payload["economy_version"]; exists {
			if integer(version) != 1 {
				return ErrInvalid
			}
			keys += " economy_version completion_id reward_policy"
			if !validField("id", m.Payload["completion_id"]) || !member(m.Payload["reward_policy"], "normal legacy_none") {
				return ErrInvalid
			}
		}
		if m.Payload["occurrence_key"] != nil || m.Payload["completed_at"] == nil || !validField("completed_at", m.Payload["completed_at"]) {
			return ErrInvalid
		}
		if !fields(m.Payload, names(keys), false) {
			return ErrInvalid
		}
	case "task.reopen", "task.cancel":
		if m.Kind != "task" || m.Payload["task_id"] != m.EntityID {
			return ErrInvalid
		}
		keys := "task_id"
		if version, exists := m.Payload["economy_version"]; exists {
			if integer(version) != 1 {
				return ErrInvalid
			}
			keys += " economy_version"
		}
		if !fields(m.Payload, names(keys), false) {
			return ErrInvalid
		}
	case "habit.complete":
		if m.Kind != "habit" || m.Payload["habit_id"] != m.EntityID ||
			!fields(m.Payload, names("habit_id log_id occurrence_key schedule_revision_id scheduled_local_at completed_at economy_version completion_id"), false) ||
			integer(m.Payload["economy_version"]) != 1 || m.Payload["scheduled_local_at"] != m.Payload["occurrence_key"] ||
			!validField("log_id", m.Payload["log_id"]) || !validField("completion_id", m.Payload["completion_id"]) ||
			!validField("schedule_revision_id", m.Payload["schedule_revision_id"]) || !validField("occurrence_key", m.Payload["occurrence_key"]) ||
			!validField("completed_at", m.Payload["completed_at"]) {
			return ErrInvalid
		}
	case "habit.freeze":
		if m.Kind != "habit" || m.Payload["habit_id"] != m.EntityID ||
			!fields(m.Payload, names("habit_id log_id occurrence_key schedule_revision_id scheduled_local_at shield_purchase_id economy_version completed_at"), true) ||
			integer(m.Payload["economy_version"]) != 1 || m.Payload["scheduled_local_at"] != m.Payload["occurrence_key"] ||
			!validField("log_id", m.Payload["log_id"]) || !validField("schedule_revision_id", m.Payload["schedule_revision_id"]) ||
			!validField("occurrence_key", m.Payload["occurrence_key"]) || !validField("shield_purchase_id", m.Payload["shield_purchase_id"]) || m.Payload["shield_purchase_id"] == nil {
			return ErrInvalid
		}
		if completed, exists := m.Payload["completed_at"]; exists && completed != nil && !validField("completed_at", completed) {
			return ErrInvalid
		}
	case "reward.purchase":
		if m.Kind != "reward" || m.Payload["reward_id"] != m.EntityID ||
			!fields(m.Payload, names("reward_id purchase_id quantity economy_version completed_at"), true) ||
			integer(m.Payload["economy_version"]) != 1 || !validField("purchase_id", m.Payload["purchase_id"]) ||
			integer(m.Payload["quantity"]) < 1 || integer(m.Payload["quantity"]) > 100 {
			return ErrInvalid
		}
		if completed, exists := m.Payload["completed_at"]; exists && completed != nil && !validField("completed_at", completed) {
			return ErrInvalid
		}
	case "purchase.redeem":
		if m.Kind != "inventory_purchase" || m.Payload["purchase_id"] != m.EntityID ||
			!fields(m.Payload, names("purchase_id redeemed_at economy_version"), false) ||
			integer(m.Payload["economy_version"]) != 1 || m.Payload["redeemed_at"] == nil || !validField("redeemed_at", m.Payload["redeemed_at"]) {
			return ErrInvalid
		}
	default:
		return ErrInvalid
	}
	return nil
}

func validateSchedulePayload(payload map[string]any, kind, entityID, workspaceID string, e Entity) bool {
	revision, hasRevision := payload["schedule_revision"]
	recurrence, hasRecurrence := e["recurrence"]
	if !hasRecurrence || recurrence == nil {
		return !hasRevision
	}
	if !hasRevision {
		return false
	}
	obj, ok := revision.(map[string]any)
	if !ok || !validateScheduleRevision(obj, kind, entityID, workspaceID) {
		return false
	}
	rule := recurrence.(map[string]any)
	return obj["dtstart_local"] == rule["dtstart_local"] && obj["tzid"] == rule["tzid"] &&
		obj["rrule"] == rule["rrule"] && obj["id"] == rule["schedule_revision_id"]
}

func validateScheduleRevision(obj map[string]any, kind, entityID, workspaceID string) bool {
	e := Entity(obj)
	if ValidateEntity("schedule_revision", e) != nil || String(e, "owner_type") != kind || String(e, "owner_id") != entityID ||
		String(e, "workspace_id") != workspaceID || String(e, "sync_version") != "0" {
		return false
	}
	return true
}
