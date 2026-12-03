export type ProgressionKind = "global" | "stat";
export type LevelProgress = { level: number; total: number; threshold: number; progress: number; required: number };

function kindParameters(kind: ProgressionKind) {
  if (kind === "global") return [100, 3, 2] as const;
  if (kind === "stat") return [60, 7, 5] as const;
  throw new Error("PROGRESSION_INVALID");
}

// Floating point only supplies a candidate. Integer half-boundary comparisons
// determine the result, including exact ties, independently of Math.pow errors.
export function levelCost(kind: ProgressionKind, level: number): number {
  if (!Number.isSafeInteger(level) || level < 1) throw new Error("PROGRESSION_INVALID");
  const [coefficient, numerator, denominator] = kindParameters(kind);
  const target = BigInt(2 * coefficient) ** BigInt(denominator) * BigInt(level) ** BigInt(numerator);
  const belowUpperBoundary = (value: number) => (2n * BigInt(value) + 1n) ** BigInt(denominator) > target;
  if (!belowUpperBoundary(Number.MAX_SAFE_INTEGER)) throw new Error("PROGRESSION_OVERFLOW");
  const candidate = Math.min(Number.MAX_SAFE_INTEGER, Math.round(coefficient * level ** (numerator / denominator)));
  if (belowUpperBoundary(candidate) && (candidate === 0 || !belowUpperBoundary(candidate - 1))) return candidate;
  let low = 0, high = Number.MAX_SAFE_INTEGER;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (belowUpperBoundary(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

// This cache belongs to a Worker, not React state or a persisted XP projection.
// Thresholds remain exact safe integers; the first unrepresentable threshold is
// not appended, so even MAX_SAFE_INTEGER is supported without a level cap.
export class ProgressionCalculator {
  private readonly thresholds: Record<ProgressionKind, number[]> = { global: [0], stat: [0] };
  calculate(kind: ProgressionKind, total: number): LevelProgress {
    kindParameters(kind);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error("PROGRESSION_INVALID");
    const thresholds = this.thresholds[kind];
    let threshold = thresholds[thresholds.length - 1]!;
    while (threshold <= total) {
      const cost = levelCost(kind, thresholds.length);
      if (cost > Number.MAX_SAFE_INTEGER - threshold) break;
      threshold += cost;
      thresholds.push(threshold);
    }
    let low = 0, high = thresholds.length - 1;
    while (low < high) {
      const middle = low + Math.ceil((high - low) / 2);
      if (thresholds[middle]! <= total) low = middle;
      else high = middle - 1;
    }
    threshold = thresholds[low]!;
    return { level: low + 1, total, threshold, progress: total - threshold, required: levelCost(kind, low + 1) };
  }
}
