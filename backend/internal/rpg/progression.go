package rpg

import (
	"errors"
	"math"
	"math/big"
)

type ProgressionKind string

const (
	GlobalProgression ProgressionKind = "global"
	StatProgression   ProgressionKind = "stat"
)

type LevelProgress struct {
	Level     int64 `json:"level"`
	Total     int64 `json:"total"`
	Threshold int64 `json:"threshold"`
	Progress  int64 `json:"progress"`
	Required  int64 `json:"required"`
}

// LevelCost uses floating point only as a candidate. Exact integer comparisons
// at half boundaries determine the result, with ties rounded upward.
func LevelCost(kind ProgressionKind, level int64) (int64, error) {
	var coefficient, numerator, denominator int64
	switch kind {
	case GlobalProgression:
		coefficient, numerator, denominator = 100, 3, 2
	case StatProgression:
		coefficient, numerator, denominator = 60, 7, 5
	default:
		return 0, errors.New("PROGRESSION_INVALID")
	}
	if level < 1 || level > MaxTotal {
		return 0, errors.New("PROGRESSION_INVALID")
	}
	target := new(big.Int).Exp(big.NewInt(2*coefficient), big.NewInt(denominator), nil)
	target.Mul(target, new(big.Int).Exp(big.NewInt(level), big.NewInt(numerator), nil))
	belowUpperBoundary := func(value int64) bool {
		boundary := new(big.Int).Exp(big.NewInt(2*value+1), big.NewInt(denominator), nil)
		return boundary.Cmp(target) > 0
	}
	if !belowUpperBoundary(MaxTotal) {
		return 0, errors.New("PROGRESSION_OVERFLOW")
	}
	candidate := int64(math.Min(float64(MaxTotal), math.Round(float64(coefficient)*math.Pow(float64(level), float64(numerator)/float64(denominator)))))
	if belowUpperBoundary(candidate) && (candidate == 0 || !belowUpperBoundary(candidate-1)) {
		return candidate, nil
	}
	low, high := int64(0), MaxTotal
	for low < high {
		middle := low + (high-low)/2
		if belowUpperBoundary(middle) {
			high = middle
		} else {
			low = middle + 1
		}
	}
	return low, nil
}

// ProgressionCalculator caches exact thresholds. It is caller-owned and must
// not be shared concurrently; it never writes ledger or balance projections.
type ProgressionCalculator struct {
	thresholds map[ProgressionKind][]int64
}

func (c *ProgressionCalculator) Calculate(kind ProgressionKind, total int64) (LevelProgress, error) {
	if total < 0 || total > MaxTotal || (kind != GlobalProgression && kind != StatProgression) {
		return LevelProgress{}, errors.New("PROGRESSION_INVALID")
	}
	if c.thresholds == nil {
		c.thresholds = map[ProgressionKind][]int64{GlobalProgression: {0}, StatProgression: {0}}
	}
	thresholds := c.thresholds[kind]
	threshold := thresholds[len(thresholds)-1]
	for threshold <= total {
		cost, err := LevelCost(kind, int64(len(thresholds)))
		if err != nil {
			return LevelProgress{}, err
		}
		if cost > MaxTotal-threshold {
			break
		}
		threshold += cost
		thresholds = append(thresholds, threshold)
	}
	c.thresholds[kind] = thresholds
	low, high := 0, len(thresholds)-1
	for low < high {
		middle := low + (high-low+1)/2
		if thresholds[middle] <= total {
			low = middle
		} else {
			high = middle - 1
		}
	}
	required, err := LevelCost(kind, int64(low+1))
	threshold = thresholds[low]
	return LevelProgress{Level: int64(low + 1), Total: total, Threshold: threshold, Progress: total - threshold, Required: required}, err
}
