import { describe, expect, it, vi } from "vitest";
import fixture from "../../../../fixtures/levels-rpg-v1.json";
import { ProgressionCalculator, levelCost, type ProgressionKind } from "./progression";

describe("shared exact rpg-v1 level progression", () => {
  it("matches costs, boundaries and MAX_SAFE_INTEGER for both curves, with cached reverse lookups", () => {
    const calculator = new ProgressionCalculator();
    for (const curve of fixture.curves) {
      const kind = curve.kind as ProgressionKind;
      for (const row of curve.costs) expect(levelCost(kind, row.level)).toBe(row.required);
      for (const row of curve.progressions) expect(calculator.calculate(kind, row.total)).toEqual(row);
      for (const row of [...curve.progressions].reverse()) expect(calculator.calculate(kind, row.total)).toEqual(row);
      for (const row of curve.progressions.filter((row) => row.threshold > 0)) {
        expect(calculator.calculate(kind, row.threshold).level).toBe(row.level);
        expect(calculator.calculate(kind, row.threshold - 1).level).toBe(row.level - 1);
      }
    }
  }, 30_000);

  it("corrects inaccurate floating candidates with integer boundary comparisons", () => {
    // L=2 is not integral. Deliberately replace the approximation, not the exact oracle.
    const pow = vi.spyOn(Math, "round").mockReturnValue(0);
    try { expect(levelCost("global", 2)).toBe(283); expect(levelCost("stat", 2)).toBe(158); }
    finally { pow.mockRestore(); }
  });

  it("rejects invalid kinds, totals, levels and cost overflow", () => {
    const calculator = new ProgressionCalculator();
    for (const total of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => calculator.calculate("global", total)).toThrow("PROGRESSION_INVALID");
    for (const level of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => levelCost("stat", level)).toThrow("PROGRESSION_INVALID");
    expect(() => calculator.calculate("unknown" as ProgressionKind, 0)).toThrow("PROGRESSION_INVALID");
    expect(() => levelCost("global", 2 ** 32)).toThrow("PROGRESSION_OVERFLOW");
    expect(() => levelCost("stat", Number.MAX_SAFE_INTEGER)).toThrow("PROGRESSION_OVERFLOW");
  });
});
