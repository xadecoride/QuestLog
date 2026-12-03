import { RRuleTemporal } from "rrule-temporal";

export type RecurrenceRule = {
  dtstart_local: string;
  tzid: string;
  rrule: string;
};

export type Occurrence = {
  occurrence_key: string;
  scheduled_local_at: string;
  scheduled_at: string;
};

export type RecurrenceWindow = {
  start: string;
  end: string;
  limit: number;
};

const localPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;
const untilPattern = /^\d{8}T\d{6}Z$/;
const weekdays = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const allowedKeys = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "WKST", "BYDAY"]);
const maxViewWindowMs = 62 * 86_400_000 + 3_600_000;

function invalid(): never {
  throw new Error("INVALID_RECURRENCE");
}

function validCalendarLocal(value: string): boolean {
  const match = localPattern.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day) && date.getUTCHours() === Number(hour) &&
    date.getUTCMinutes() === Number(minute) && date.getUTCSeconds() === Number(second);
}

function zonedInput(value: string, tzid: string) {
  return { timeZoneId: tzid, toString: () => `${value}[${tzid}]` };
}

function existingLocal(value: string, tzid: string): boolean {
  const rule = new RRuleTemporal({ rruleString: "FREQ=DAILY;COUNT=1", dtstart: zonedInput(value, tzid), strict: true, cache: false });
  const first = rule.all()[0];
  return first?.toPlainDateTime().toString() === value;
}

function generationStart(rule: RecurrenceRule): string {
  // Daily/weekly calendar dates do not depend on the anchor wall time. A valid
  // noon anchor preserves DTSTART's date/weekday even when its wall time is in
  // a DST gap; the iterator's dates are converted back to the original time.
  const candidate = `${rule.dtstart_local.slice(0, 10)}T12:00:00`;
  if (!existingLocal(candidate, rule.tzid)) invalid();
  return candidate;
}

function withoutTerminator(rrule: string): string {
  return rrule.split(";").filter((part) => !part.startsWith("COUNT=") && !part.startsWith("UNTIL=")).join(";");
}

export function parseRecurrence(rule: RecurrenceRule): RecurrenceRule {
  if (!validCalendarLocal(rule.dtstart_local) || rule.rrule.length > 512 || !/^[\x21-\x7e]+$/.test(rule.rrule)) invalid();
  try {
    new Intl.DateTimeFormat("en", { timeZone: rule.tzid });
  } catch {
    invalid();
  }
  const parts = rule.rrule.split(";");
  if (parts.length === 0 || !parts[0]?.startsWith("FREQ=")) invalid();
  const seen = new Set<string>();
  let frequency = "";
  let byDay: string[] | undefined;
  let count: number | undefined;
  let until: string | undefined;
  for (const part of parts) {
    const [key, value, ...extra] = part.split("=");
    if (!key || !value || extra.length > 0 || seen.has(key) || !allowedKeys.has(key)) invalid();
    seen.add(key);
    switch (key) {
      case "FREQ":
        if (value !== "DAILY" && value !== "WEEKLY") invalid();
        frequency = value;
        break;
      case "INTERVAL": {
        const interval = Number(value);
        if (!/^\d+$/.test(value) || interval < 1 || interval > 52) invalid();
        break;
      }
      case "COUNT":
        if (!/^\d+$/.test(value)) invalid();
        count = Number(value);
        if (count < 1 || count > 10_000 || until !== undefined) invalid();
        break;
      case "UNTIL":
        if (!untilPattern.test(value) || count !== undefined) invalid();
        until = value;
        break;
      case "WKST":
        if (value !== "MO") invalid();
        break;
      case "BYDAY":
        byDay = value.split(",");
        if (byDay.length < 1 || byDay.length > 7 || new Set(byDay).size !== byDay.length || byDay.some((day) => !weekdays.has(day))) invalid();
        break;
    }
  }
  if (!frequency || frequency === "DAILY" && (seen.has("BYDAY") || seen.has("WKST"))) invalid();
  if (until) {
    const untilDate = new Date(`${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}T${until.slice(9, 11)}:${until.slice(11, 13)}:${until.slice(13, 15)}.000Z`);
    if (!Number.isFinite(untilDate.getTime()) || untilDate.toISOString().replace(/[-:]/g, "").replace(".000", "") !== until) invalid();
  }
  // Construct once at validation time as well as at generation time. This checks
  // the same strict RFC constraints and timezone database used by the iterator.
  try {
    new RRuleTemporal({
      rruleString: rule.rrule,
      dtstart: zonedInput(generationStart(rule), rule.tzid),
      strict: true,
      maxIterations: 10_000,
      maxCandidateEvaluations: 1_000_000,
      cache: false,
    });
  } catch {
    invalid();
  }
  return { ...rule };
}

export function occurrenceAt(rule: RecurrenceRule, scheduledLocalAt: string): Occurrence {
  parseRecurrence(rule);
  if (!validCalendarLocal(scheduledLocalAt) || !existingLocal(scheduledLocalAt, rule.tzid)) invalid();
  const probe = new RRuleTemporal({ rruleString: "FREQ=DAILY;COUNT=1", dtstart: zonedInput(scheduledLocalAt, rule.tzid), strict: true, cache: false });
  const value = probe.all()[0];
  if (!value) invalid();
  return {
    occurrence_key: scheduledLocalAt,
    scheduled_local_at: scheduledLocalAt,
    scheduled_at: new Date(value.epochMilliseconds).toISOString(),
  };
}

export function occurrences(ruleInput: RecurrenceRule, window: RecurrenceWindow): Occurrence[] {
  const rule = parseRecurrence(ruleInput);
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  if (!Number.isSafeInteger(window.limit) || window.limit < 1 || window.limit > 400 ||
    !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs || endMs - startMs > maxViewWindowMs) {
    throw new Error("SCHEDULE_WINDOW_TOO_LARGE");
  }
  let candidates: ReturnType<RRuleTemporal["all"]>;
  try {
    const iterator = new RRuleTemporal({
      rruleString: withoutTerminator(rule.rrule),
      dtstart: zonedInput(generationStart(rule), rule.tzid),
      strict: true,
      maxIterations: 10_000,
      maxCandidateEvaluations: 1_000_000,
      cache: false,
    });
    candidates = iterator.between(new Date(startMs - 86_400_000), new Date(endMs + 86_400_000), true);
  } catch (error) {
    if (error instanceof Error && /iteration|candidate|window|range/i.test(error.message)) throw new Error("SCHEDULE_WINDOW_TOO_LARGE", { cause: error });
    throw error;
  }
  const countMatch = /(?:^|;)COUNT=(\d+)(?:;|$)/.exec(rule.rrule);
  const count = countMatch ? Number(countMatch[1]) : undefined;
  const untilMatch = /(?:^|;)UNTIL=(\d{8}T\d{6}Z)(?:;|$)/.exec(rule.rrule);
  const untilMs = untilMatch ? Date.parse(`${untilMatch[1]!.slice(0, 4)}-${untilMatch[1]!.slice(4, 6)}-${untilMatch[1]!.slice(6, 8)}T${untilMatch[1]!.slice(9, 11)}:${untilMatch[1]!.slice(11, 13)}:${untilMatch[1]!.slice(13, 15)}.000Z`) : undefined;
  const result: Occurrence[] = [];
  let validCount = 0;
  for (const candidate of candidates) {
    const local = `${candidate.toPlainDateTime().toString().slice(0, 10)}${rule.dtstart_local.slice(10)}`;
    if (!existingLocal(local, rule.tzid)) continue;
    const value = occurrenceAt(rule, local);
    const instantMs = Date.parse(value.scheduled_at);
    if (untilMs !== undefined && instantMs > untilMs) break;
    validCount += 1;
    if (count !== undefined && validCount > count) break;
    if (instantMs < startMs || instantMs > endMs) continue;
    result.push(value);
    if (result.length > window.limit) throw new Error("SCHEDULE_WINDOW_TOO_LARGE");
  }
  return result;
}

export function validateOccurrence(rule: RecurrenceRule, occurrenceKey: string): Occurrence {
  const occurrence = occurrenceAt(rule, occurrenceKey);
  const matches = occurrences(rule, { start: occurrence.scheduled_at, end: occurrence.scheduled_at, limit: 1 });
  if (matches.length !== 1 || matches[0]?.occurrence_key !== occurrenceKey) invalid();
  return occurrence;
}
