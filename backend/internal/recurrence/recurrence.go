package recurrence

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	rrule "github.com/teambition/rrule-go"
)

const MaxLimit = 400

var (
	localPattern   = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$`)
	untilPattern   = regexp.MustCompile(`^\d{8}T\d{6}Z$`)
	asciiPattern   = regexp.MustCompile(`^[\x21-\x7e]+$`)
	integerPattern = regexp.MustCompile(`^\d+$`)
	ErrInvalid     = errors.New("INVALID_RECURRENCE")
	ErrWindow      = errors.New("SCHEDULE_WINDOW_TOO_LARGE")
)

type Rule struct {
	DTStartLocal string `json:"dtstart_local"`
	TZID         string `json:"tzid"`
	RRULE        string `json:"rrule"`
}

type Occurrence struct {
	OccurrenceKey  string `json:"occurrence_key"`
	ScheduledLocal string `json:"scheduled_local_at"`
	ScheduledAt    string `json:"scheduled_at"`
}

type Window struct {
	Start time.Time
	End   time.Time
	Limit int
}

type parsed struct {
	rule     Rule
	location *time.Location
	freq     rrule.Frequency
	interval int
	count    int
	until    time.Time
	byDay    []rrule.Weekday
}

func localTime(value string, loc *time.Location) (time.Time, error) {
	if !localPattern.MatchString(value) {
		return time.Time{}, ErrInvalid
	}
	t, err := time.ParseInLocation("2006-01-02T15:04:05", value, loc)
	if err != nil || t.Format("2006-01-02T15:04:05") != value {
		return time.Time{}, ErrInvalid
	}
	return t, nil
}

// existingLocal rejects DST gaps. time.Date and rrule-temporal both choose the
// earlier instant for an overlap, which gives the canonical scheduled instant.
func existingLocal(value string, loc *time.Location) bool {
	t, err := time.ParseInLocation("2006-01-02T15:04:05", value, loc)
	return err == nil && t.Format("2006-01-02T15:04:05") == value
}

func generationStart(p parsed) (time.Time, error) {
	// Keep DTSTART's calendar date and weekday. Only the temporary anchor's wall
	// time changes; generated dates are converted back to the original time.
	value := p.rule.DTStartLocal[:10] + "T12:00:00"
	if !existingLocal(value, p.location) {
		return time.Time{}, ErrInvalid
	}
	return localTime(value, p.location)
}

func Parse(rule Rule) (parsed, error) {
	p := parsed{rule: rule, interval: 1}
	if !localPattern.MatchString(rule.DTStartLocal) || len(rule.RRULE) > 512 || !asciiPattern.MatchString(rule.RRULE) {
		return p, ErrInvalid
	}
	if _, err := time.Parse("2006-01-02T15:04:05", rule.DTStartLocal); err != nil {
		return p, ErrInvalid
	}
	loc, err := time.LoadLocation(rule.TZID)
	if err != nil {
		return p, ErrInvalid
	}
	p.location = loc
	parts := strings.Split(rule.RRULE, ";")
	if len(parts) == 0 || !strings.HasPrefix(parts[0], "FREQ=") {
		return p, ErrInvalid
	}
	seen := map[string]bool{}
	byDayNames := []string{}
	for _, part := range parts {
		kv := strings.Split(part, "=")
		if len(kv) != 2 || kv[0] == "" || kv[1] == "" || seen[kv[0]] {
			return p, ErrInvalid
		}
		key, value := kv[0], kv[1]
		seen[key] = true
		switch key {
		case "FREQ":
			switch value {
			case "DAILY":
				p.freq = rrule.DAILY
			case "WEEKLY":
				p.freq = rrule.WEEKLY
			default:
				return p, ErrInvalid
			}
		case "INTERVAL":
			if !integerPattern.MatchString(value) {
				return p, ErrInvalid
			}
			p.interval, err = strconv.Atoi(value)
			if err != nil || p.interval < 1 || p.interval > 52 {
				return p, ErrInvalid
			}
		case "COUNT":
			if !integerPattern.MatchString(value) || !p.until.IsZero() {
				return p, ErrInvalid
			}
			p.count, err = strconv.Atoi(value)
			if err != nil || p.count < 1 || p.count > 10000 {
				return p, ErrInvalid
			}
		case "UNTIL":
			if !untilPattern.MatchString(value) || p.count != 0 {
				return p, ErrInvalid
			}
			p.until, err = time.Parse("20060102T150405Z", value)
			if err != nil {
				return p, ErrInvalid
			}
		case "WKST":
			if value != "MO" {
				return p, ErrInvalid
			}
		case "BYDAY":
			byDayNames = strings.Split(value, ",")
			if len(byDayNames) < 1 || len(byDayNames) > 7 {
				return p, ErrInvalid
			}
			unique := map[string]bool{}
			for _, day := range byDayNames {
				weekday, ok := map[string]rrule.Weekday{"MO": rrule.MO, "TU": rrule.TU, "WE": rrule.WE, "TH": rrule.TH, "FR": rrule.FR, "SA": rrule.SA, "SU": rrule.SU}[day]
				if !ok || unique[day] {
					return p, ErrInvalid
				}
				unique[day] = true
				p.byDay = append(p.byDay, weekday)
			}
		default:
			return p, ErrInvalid
		}
	}
	if !seen["FREQ"] || p.freq == rrule.DAILY && (seen["BYDAY"] || seen["WKST"]) {
		return p, ErrInvalid
	}
	return p, nil
}

func OccurrenceAt(rule Rule, local string) (Occurrence, error) {
	p, err := Parse(rule)
	if err != nil {
		return Occurrence{}, err
	}
	t, err := localTime(local, p.location)
	if err != nil || !existingLocal(local, p.location) {
		return Occurrence{}, ErrInvalid
	}
	return Occurrence{OccurrenceKey: local, ScheduledLocal: local, ScheduledAt: t.UTC().Format("2006-01-02T15:04:05.000Z")}, nil
}

func Between(rule Rule, window Window) ([]Occurrence, error) {
	p, err := Parse(rule)
	if err != nil {
		return nil, err
	}
	if window.Limit < 1 || window.Limit > MaxLimit || window.End.Before(window.Start) || window.End.Sub(window.Start) > 62*24*time.Hour+time.Hour {
		return nil, ErrWindow
	}
	start, err := generationStart(p)
	if err != nil {
		return nil, err
	}
	option := rrule.ROption{Freq: p.freq, Dtstart: start, Interval: p.interval, Wkst: rrule.MO, Byweekday: p.byDay}
	iterator, err := rrule.NewRRule(option)
	if err != nil {
		return nil, ErrInvalid
	}
	next := iterator.Iterator()
	result := []Occurrence{}
	validCount, candidates := 0, 0
	perPeriod := len(p.byDay)
	if perPeriod == 0 {
		perPeriod = 1
	}
	wall := p.rule.DTStartLocal[11:]
	upperBound := window.End.Add(24 * time.Hour)
	for {
		candidate, ok := next()
		if !ok || candidate.After(upperBound) {
			break
		}
		candidates++
		if (candidates-1)/perPeriod >= 10000 {
			return nil, ErrWindow
		}
		candidateLocal := candidate.In(p.location)
		key := candidateLocal.Format("2006-01-02") + "T" + wall
		local, localErr := localTime(key, p.location)
		if localErr != nil {
			// A nonexistent original wall time is omitted without spending COUNT.
			continue
		}
		if !p.until.IsZero() && local.After(p.until) {
			break
		}
		validCount++
		if p.count > 0 && validCount > p.count {
			break
		}
		if local.Before(window.Start) || local.After(window.End) {
			continue
		}
		result = append(result, Occurrence{OccurrenceKey: key, ScheduledLocal: key, ScheduledAt: local.UTC().Format("2006-01-02T15:04:05.000Z")})
		if len(result) > window.Limit {
			return nil, ErrWindow
		}
	}
	return result, nil
}

func ValidateOccurrence(rule Rule, key string) (Occurrence, error) {
	occurrence, err := OccurrenceAt(rule, key)
	if err != nil {
		return occurrence, err
	}
	at, err := time.Parse(time.RFC3339Nano, occurrence.ScheduledAt)
	if err != nil {
		return occurrence, ErrInvalid
	}
	values, err := Between(rule, Window{Start: at, End: at, Limit: 1})
	if err != nil || len(values) != 1 || values[0] != occurrence {
		return Occurrence{}, ErrInvalid
	}
	return occurrence, nil
}

func (r Rule) String() string {
	return fmt.Sprintf("%s[%s] %s", r.DTStartLocal, r.TZID, r.RRULE)
}
