package rpg

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestSharedTaskAwards(t *testing.T) {
	// Explicit tags retain the public snake-case fixture, shared with TypeScript.
	var data struct {
		Priorities []string `json:"priorities"`
		Awards     []struct {
			Difficulty string  `json:"difficulty"`
			XP         []int64 `json:"xp"`
			OnTimeXP   []int64 `json:"on_time_xp"`
			Gold       []int64 `json:"gold"`
		} `json:"awards"`
		Deadlines []struct {
			Completed string    `json:"completed_at"`
			Deadline  *Deadline `json:"deadline"`
			OnTime    bool      `json:"on_time"`
		} `json:"deadlines"`
	}
	raw, err := os.ReadFile("../../../fixtures/task-awards-rpg-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	for _, a := range data.Awards {
		for i, p := range data.Priorities {
			for _, onTime := range []bool{false, true} {
				x, g, err := TaskAward(a.Difficulty, p, "normal", "normal", onTime)
				expected := a.XP[i]
				if onTime {
					expected = a.OnTimeXP[i]
				}
				if err != nil || x != expected || g != a.Gold[i] {
					t.Fatal(a.Difficulty, p, onTime, x, g, err)
				}
				for _, args := range [][2]string{{"none", "normal"}, {"normal", "legacy_none"}} {
					x, g, err = TaskAward(a.Difficulty, p, args[0], args[1], onTime)
					if err != nil || x != 0 || g != 0 {
						t.Fatal("zero award", x, g, err)
					}
				}
			}
		}
	}
	for _, d := range data.Deadlines {
		completed, err := time.Parse(time.RFC3339Nano, d.Completed)
		if err != nil {
			t.Fatal(err)
		}
		onTime, err := OnTime(completed, d.Deadline)
		if err != nil || onTime != d.OnTime {
			t.Fatal(d, err)
		}
	}
	if value, err := Add(MaxTotal-1, 1); err != nil || value != MaxTotal {
		t.Fatal(value, err)
	}
	for _, values := range [][2]int64{{MaxTotal, 1}, {-1, 0}, {0, -1}, {MaxTotal + 1, 0}} {
		if _, err := Add(values[0], values[1]); err == nil {
			t.Fatal("invalid total accepted", values)
		}
	}
	if _, _, err := TaskAward("unknown", "high", "normal", "normal", false); err == nil {
		t.Fatal("invalid enum accepted")
	}
}

func TestApplyAndSumSignedDeltas(t *testing.T) {
	if value, err := Apply(10, -4); err != nil || value != 6 {
		t.Fatal(value, err)
	}
	if value, err := Apply(MaxTotal, -1); err != nil || value != MaxTotal-1 {
		t.Fatal(value, err)
	}
	for _, values := range [][2]int64{{3, -4}, {0, -1}, {-1, 0}, {MaxTotal, 1}} {
		if _, err := Apply(values[0], values[1]); err == nil {
			t.Fatal("apply accepted negative balance", values)
		}
	}
	// Sum is order-independent and may be transiently negative while replaying a
	// purchase that is read before the completion funding it.
	total, err := Sum(0, -5)
	if err != nil || total != -5 {
		t.Fatal(total, err)
	}
	total, err = Sum(total, 11)
	if err != nil || total != 6 {
		t.Fatal(total, err)
	}
	total, err = Sum(6, -6)
	if err != nil || total != 0 {
		t.Fatal(total, err)
	}
	for _, values := range [][2]int64{{-MaxTotal, -1}, {MaxTotal, 1}, {-MaxTotal - 1, 0}, {0, MaxTotal + 1}} {
		if _, err := Sum(values[0], values[1]); err == nil {
			t.Fatal("sum overflow accepted", values)
		}
	}
}
