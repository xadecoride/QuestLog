// Package rpg implements ordinary-task awards and confirmed XP progression.
package rpg

import (
	"errors"
	"time"
)

const MaxTotal int64 = 9007199254740991

type Deadline struct {
	Date     *string `json:"due_date"`
	At       *string `json:"due_at"`
	Timezone string  `json:"timezone"`
}

func OnTime(completed time.Time, deadline *Deadline) (bool, error) {
	if deadline == nil {
		return false, nil
	}
	if (deadline.Date == nil) == (deadline.At == nil) {
		return false, errors.New("invalid deadline")
	}
	if deadline.At != nil {
		due, err := time.Parse(time.RFC3339Nano, *deadline.At)
		return !completed.After(due), err
	}
	zone, err := time.LoadLocation(deadline.Timezone)
	if err != nil {
		return false, err
	}
	due, err := time.Parse("2006-01-02", *deadline.Date)
	if err != nil || due.Format("2006-01-02") != *deadline.Date {
		return false, errors.New("invalid date")
	}
	return completed.In(zone).Format("2006-01-02") <= *deadline.Date, nil
}

func TaskAward(difficulty, priority, mode, policy string, onTime bool) (int64, int64, error) {
	base, ok := map[string][2]int64{"trivial": {5, 2}, "easy": {15, 5}, "medium": {30, 10}, "hard": {60, 20}, "epic": {120, 40}}[difficulty]
	p, valid := map[string]int64{"low": 100, "medium": 105, "high": 110, "critical": 115}[priority]
	if !ok || !valid || (mode != "normal" && mode != "none") || (policy != "normal" && policy != "legacy_none") {
		return 0, 0, errors.New("invalid award input")
	}
	if mode == "none" || policy == "legacy_none" {
		return 0, 0, nil
	}
	d := int64(100)
	if onTime {
		d = 105
	}
	return (base[0]*p*d + 5000) / 10000, (base[1]*p + 50) / 100, nil
}

func Add(total, delta int64) (int64, error) {
	if total < 0 || delta < 0 || total > MaxTotal || delta > MaxTotal-total {
		return 0, errors.New("ECONOMY_OVERFLOW")
	}
	return total + delta, nil
}

// Apply adds a signed delta to a non-negative balance. Purchases subtract gold;
// the confirmed balance can never become negative and totals stay safe-integer.
func Apply(total, delta int64) (int64, error) {
	if total < 0 || total > MaxTotal || delta < -MaxTotal || delta > MaxTotal {
		return 0, errors.New("ECONOMY_OVERFLOW")
	}
	next := total + delta
	if next < 0 || next > MaxTotal {
		return 0, errors.New("ECONOMY_OVERFLOW")
	}
	return next, nil
}

// Sum accumulates signed deltas without requiring every intermediate value to be
// non-negative. Ledger replay is order-independent: a purchase row may be read
// before the completion that funded it, so only the final total is constrained.
func Sum(total, delta int64) (int64, error) {
	if total < -MaxTotal || total > MaxTotal || delta < -MaxTotal || delta > MaxTotal {
		return 0, errors.New("ECONOMY_OVERFLOW")
	}
	result := total + delta
	if result < -MaxTotal || result > MaxTotal {
		return 0, errors.New("ECONOMY_OVERFLOW")
	}
	return result, nil
}
