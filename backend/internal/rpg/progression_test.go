package rpg

import (
	"encoding/json"
	"os"
	"testing"
)

func TestSharedLevelProgression(t *testing.T) {
	var fixture struct {
		Curves []struct {
			Kind  ProgressionKind `json:"kind"`
			Costs []struct {
				Level    int64 `json:"level"`
				Required int64 `json:"required"`
			} `json:"costs"`
			Progressions []LevelProgress `json:"progressions"`
		} `json:"curves"`
	}
	raw, err := os.ReadFile("../../../fixtures/levels-rpg-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	var calculator ProgressionCalculator
	for _, curve := range fixture.Curves {
		for _, row := range curve.Costs {
			got, err := LevelCost(curve.Kind, row.Level)
			if err != nil || got != row.Required {
				t.Fatal(curve.Kind, row, got, err)
			}
		}
		for _, row := range curve.Progressions {
			got, err := calculator.Calculate(curve.Kind, row.Total)
			if err != nil || got != row {
				t.Fatal(curve.Kind, row, got, err)
			}
		}
		for i := len(curve.Progressions) - 1; i >= 0; i-- {
			row := curve.Progressions[i]
			got, err := calculator.Calculate(curve.Kind, row.Total)
			if err != nil || got != row {
				t.Fatal("cached reverse lookup", curve.Kind, row, got, err)
			}
			if row.Threshold > 0 {
				before, err := calculator.Calculate(curve.Kind, row.Threshold-1)
				if err != nil || before.Level != row.Level-1 {
					t.Fatal("boundary", row, before, err)
				}
			}
		}
	}
}

func TestInvalidLevelProgression(t *testing.T) {
	var calculator ProgressionCalculator
	for _, total := range []int64{-1, MaxTotal + 1} {
		if _, err := calculator.Calculate(GlobalProgression, total); err == nil {
			t.Fatal("invalid total accepted", total)
		}
	}
	for _, level := range []int64{-1, 0, MaxTotal + 1} {
		if _, err := LevelCost(StatProgression, level); err == nil {
			t.Fatal("invalid level accepted", level)
		}
	}
	if _, err := calculator.Calculate("unknown", 0); err == nil {
		t.Fatal("invalid kind accepted")
	}
	if _, err := LevelCost("unknown", 1); err == nil {
		t.Fatal("invalid cost kind accepted")
	}
	if _, err := LevelCost(GlobalProgression, 1<<32); err == nil {
		t.Fatal("global cost overflow accepted")
	}
	if _, err := LevelCost(StatProgression, MaxTotal); err == nil {
		t.Fatal("stat cost overflow accepted")
	}
}
