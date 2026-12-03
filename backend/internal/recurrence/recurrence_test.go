package recurrence

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

type fixture struct {
	Cases []struct {
		Name string `json:"name"`
		Rule Rule `json:"rule"`
		Window struct {
			Start string `json:"start"`
			End string `json:"end"`
			Limit int `json:"limit"`
		} `json:"window"`
		Occurrences []Occurrence `json:"occurrences"`
	} `json:"cases"`
	Invalid []Rule `json:"invalid_rules"`
}

func readFixture(t *testing.T) fixture {
	t.Helper()
	raw, err := os.ReadFile("../../../fixtures/recurrence-rpg-v1.json")
	if err != nil { t.Fatal(err) }
	var data fixture
	if err = json.Unmarshal(raw, &data); err != nil { t.Fatal(err) }
	return data
}

func TestSharedRecurrence(t *testing.T) {
	data := readFixture(t)
	for _, tc := range data.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			start, err := time.Parse(time.RFC3339Nano, tc.Window.Start)
			if err != nil { t.Fatal(err) }
			end, err := time.Parse(time.RFC3339Nano, tc.Window.End)
			if err != nil { t.Fatal(err) }
			got, err := Between(tc.Rule, Window{Start: start, End: end, Limit: tc.Window.Limit})
			if err != nil { t.Fatal(err) }
			if len(got) != len(tc.Occurrences) { t.Fatalf("got %d occurrences: %#v", len(got), got) }
			for i := range got {
				if got[i] != tc.Occurrences[i] { t.Fatalf("occurrence %d: got %#v want %#v", i, got[i], tc.Occurrences[i]) }
				validated, err := ValidateOccurrence(tc.Rule, got[i].OccurrenceKey)
				if err != nil || validated != got[i] { t.Fatalf("validation: %#v %v", validated, err) }
			}
		})
	}
	for _, rule := range data.Invalid {
		if _, err := Parse(rule); err == nil { t.Fatalf("accepted invalid rule %s", rule.String()) }
	}
}

func TestBoundsAndGap(t *testing.T) {
	data := readFixture(t)
	base := data.Cases[0]
	start, _ := time.Parse(time.RFC3339Nano, base.Window.Start)
	end, _ := time.Parse(time.RFC3339Nano, base.Window.End)
	for _, limit := range []int{0, 401} {
		if _, err := Between(base.Rule, Window{Start: start, End: end, Limit: limit}); err != ErrWindow { t.Fatalf("limit %d: %v", limit, err) }
	}
	if _, err := Between(base.Rule, Window{Start: start, End: start.AddDate(0, 3, 0), Limit: 400}); err != ErrWindow { t.Fatal("wide window accepted", err) }
	if _, err := OccurrenceAt(data.Cases[4].Rule, "2026-03-08T02:30:00"); err != ErrInvalid { t.Fatal("gap accepted", err) }
	unbounded := base.Rule
	unbounded.RRULE = "FREQ=DAILY"
	if _, err := Between(unbounded, Window{Start: start, End: end, Limit: 1}); err != ErrWindow { t.Fatal("partial over-limit result accepted", err) }
}
