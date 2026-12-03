import { describe, expect, it } from "vitest";
import fixture from "../../../../fixtures/recurrence-rpg-v1.json";
import { occurrenceAt, occurrences, parseRecurrence, validateOccurrence } from "./recurrence";

describe("shared strict recurrence vectors", () => {
  for (const testCase of fixture.cases) {
    it(testCase.name, () => {
      expect(occurrences(testCase.rule, testCase.window)).toEqual(testCase.occurrences);
      for (const occurrence of testCase.occurrences) {
        expect(validateOccurrence(testCase.rule, occurrence.occurrence_key)).toEqual(occurrence);
        expect(occurrenceAt(testCase.rule, occurrence.occurrence_key)).toEqual(occurrence);
      }
    });
  }

  it("rejects every rule outside the shared subset", () => {
    for (const rule of fixture.invalid_rules) expect(() => parseRecurrence(rule)).toThrow("INVALID_RECURRENCE");
  });

  it("rejects a gap occurrence and enforces bounded generation", () => {
    expect(() => occurrenceAt(fixture.cases[4]!.rule, "2026-03-08T02:30:00")).toThrow("INVALID_RECURRENCE");
    expect(() => occurrences(fixture.cases[0]!.rule, { ...fixture.cases[0]!.window, limit: 0 })).toThrow("SCHEDULE_WINDOW_TOO_LARGE");
    expect(() => occurrences(fixture.cases[0]!.rule, { ...fixture.cases[0]!.window, limit: 401 })).toThrow("SCHEDULE_WINDOW_TOO_LARGE");
    expect(() => occurrences(fixture.cases[0]!.rule, { start: "2026-01-01T00:00:00.000Z", end: "2026-04-01T00:00:00.000Z", limit: 400 })).toThrow("SCHEDULE_WINDOW_TOO_LARGE");
    expect(() => occurrences({ ...fixture.cases[0]!.rule, rrule: "FREQ=DAILY" }, { ...fixture.cases[0]!.window, limit: 1 })).toThrow("SCHEDULE_WINDOW_TOO_LARGE");
  });
});
