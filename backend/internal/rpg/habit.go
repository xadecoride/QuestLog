package rpg

import "errors"

// HabitAward returns base XP, streak-multiplied Gold and the integer multiplier
// percent. Streak never multiplies XP, matching HabitXP/HabitGold in the spec.
func HabitAward(difficulty string, streak int) (int64, int64, int64, error) {
	base, ok := map[string][2]int64{"trivial": {5, 2}, "easy": {15, 5}, "medium": {30, 10}, "hard": {60, 20}, "epic": {120, 40}}[difficulty]
	if !ok || streak < 1 {
		return 0, 0, 0, errors.New("invalid habit award input")
	}
	percent := int64(100)
	if bonus := int64(5 * (streak / 3)); bonus > 0 {
		if bonus > 50 {
			bonus = 50
		}
		percent += bonus
	}
	return base[0], (base[1]*percent + 50) / 100, percent, nil
}

// HabitStreakMultiplierPercent exposes the same integer multiplier for late
// recalculation without recomputing XP.
func HabitStreakMultiplierPercent(streak int) int64 {
	if streak < 1 {
		streak = 1
	}
	bonus := int64(5 * (streak / 3))
	if bonus > 50 {
		bonus = 50
	}
	return 100 + bonus
}
