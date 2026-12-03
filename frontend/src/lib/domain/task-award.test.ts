import { describe, expect, it } from "vitest";
import fixture from "../../../../fixtures/task-awards-rpg-v1.json";
import type { Task } from "./contracts";
import { addAwardTotal, completionOnTime, taskAward } from "./task-award";

describe("shared rpg-v1 ordinary task fixtures", () => {
  it("checks all 40 awards and zero group/legacy policies with integer half-up rounding", () => {
    for (const row of fixture.awards) for (const [index, priority] of fixture.priorities.entries()) for (const onTime of [false, true]) {
      const args = [row.difficulty as Task["difficulty"], priority as Task["priority"]] as const;
      expect(taskAward(...args, "normal", "normal", onTime)).toEqual({ xp: (onTime ? row.on_time_xp : row.xp)[index], gold: row.gold[index] });
      expect(taskAward(...args, "none", "normal", onTime)).toEqual({ xp: 0, gold: 0 });
      expect(taskAward(...args, "normal", "legacy_none", onTime)).toEqual({ xp: 0, gold: 0 });
    }
  });
  it("compares precise, date-only, timezone-midnight and DST deadlines", () => {
    for (const row of fixture.deadlines) expect(completionOnTime(row.completed_at, row.deadline)).toBe(row.on_time);
  });
  it("rejects overflow and invalid totals without floating point sums", () => {
    expect(addAwardTotal(Number.MAX_SAFE_INTEGER - 1, 1)).toBe(Number.MAX_SAFE_INTEGER);
    for (const [total, delta] of [[Number.MAX_SAFE_INTEGER, 1], [-1, 0], [0, -1], [1.5, 1]] as const) expect(() => addAwardTotal(total, delta)).toThrow("ECONOMY_OVERFLOW");
  });
});
