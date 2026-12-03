import { occurrences, parseRecurrence, type Occurrence, type RecurrenceRule } from "./recurrence";
import { localDay } from "./task-dates";

export const weekdayOrder = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type Weekday = (typeof weekdayOrder)[number];
export const weekdayLabels: Record<Weekday, string> = { MO: "Пн", TU: "Вт", WE: "Ср", TH: "Чт", FR: "Пт", SA: "Сб", SU: "Вс" };

export type RecurrenceParts = {
  frequency: "DAILY" | "WEEKLY";
  interval: number;
  days: Weekday[];
  date: string;
  time: string;
  tzid: string;
  count?: number;
  until?: string;
};

// UI state only; the command still validates the resulting rule against the
// strict daily/weekly subset before it is persisted.
export function ruleParts(rule: RecurrenceRule): RecurrenceParts {
  const fields = new Map<string, string>();
  for (const part of rule.rrule.split(";")) {
    const [key, value] = part.split("=");
    if (key && value) fields.set(key, value);
  }
  const frequency = fields.get("FREQ") === "WEEKLY" ? "WEEKLY" : "DAILY";
  const interval = Number(fields.get("INTERVAL") ?? "1");
  const days = (fields.get("BYDAY")?.split(",").filter((day): day is Weekday => (weekdayOrder as readonly string[]).includes(day)) ?? []);
  return {
    frequency, interval: Number.isSafeInteger(interval) && interval >= 1 && interval <= 52 ? interval : 1,
    days, date: rule.dtstart_local.slice(0, 10), time: rule.dtstart_local.slice(11, 16), tzid: rule.tzid,
    ...(fields.has("COUNT") ? { count: Number(fields.get("COUNT")) } : {}),
    ...(fields.has("UNTIL") ? { until: fields.get("UNTIL") } : {}),
  };
}

export function buildRule(parts: RecurrenceParts): RecurrenceRule {
  const days = parts.frequency === "WEEKLY" ? weekdayOrder.filter((day) => parts.days.includes(day)) : [];
  const tokens = [`FREQ=${parts.frequency}`];
  if (parts.interval > 1) tokens.push(`INTERVAL=${parts.interval}`);
  if (parts.frequency === "WEEKLY" && days.length) tokens.push(`BYDAY=${days.join(",")}`);
  if (parts.count !== undefined && parts.until === undefined) tokens.push(`COUNT=${parts.count}`);
  if (parts.until !== undefined && parts.count === undefined) tokens.push(`UNTIL=${parts.until}`);
  return { dtstart_local: `${parts.date}T${parts.time}:00`, tzid: parts.tzid, rrule: tokens.join(";") };
}

export function defaultRule(tzid: string, nowMs: number): RecurrenceRule {
  return { dtstart_local: `${localDay(nowMs, tzid)}T09:00:00`, tzid, rrule: "FREQ=DAILY" };
}

export function describeRecurrence(rule: RecurrenceRule): string {
  let parts: RecurrenceParts;
  try { parts = ruleParts(rule); } catch { return rule.rrule; }
  const time = parts.time;
  const every = parts.interval > 1 ? `каждые ${parts.interval} ` : "";
  if (parts.frequency === "DAILY") return `${parts.interval > 1 ? `Каждые ${parts.interval} дн.` : "Ежедневно"}, ${time}`;
  const days = weekdayOrder.filter((day) => parts.days.includes(day)).map((day) => weekdayLabels[day]).join(", ");
  return `Еженедельно ${every}${days || ""}, ${time}`.replace(/\s+,/, ",");
}

const dayMs = 86_400_000;

// Bounded to one local calendar day. The ±2 day UTC margin absorbs every IANA
// offset while the canonical occurrence key keeps the actual local date.
export function occurrencesOnLocalDay(rule: RecurrenceRule, day: string): Occurrence[] {
  const anchor = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(anchor)) return [];
  try {
    return occurrences(rule, { start: new Date(anchor - 2 * dayMs).toISOString(), end: new Date(anchor + 3 * dayMs).toISOString(), limit: 400 })
      .filter((occurrence) => occurrence.occurrence_key.slice(0, 10) === day);
  } catch { return []; }
}

export function todayOccurrence(rule: RecurrenceRule, nowMs: number): Occurrence | null {
  return occurrencesOnLocalDay(rule, localDay(nowMs, rule.tzid))[0] ?? null;
}

// Plans view window: today plus the next days, grouped by the canonical local
// date of each bounded occurrence.
export function upcomingOccurrences(rule: RecurrenceRule, nowMs: number, days = 7): Occurrence[] {
  const today = localDay(nowMs, rule.tzid), anchor = Date.parse(`${today}T00:00:00Z`);
  const end = new Date(anchor + days * dayMs).toISOString().slice(0, 10);
  if (!Number.isFinite(anchor)) return [];
  try {
    return occurrences(rule, { start: new Date(anchor - 2 * dayMs).toISOString(), end: new Date(anchor + (days + 2) * dayMs).toISOString(), limit: 400 })
      .filter((occurrence) => occurrence.occurrence_key.slice(0, 10) >= today && occurrence.occurrence_key.slice(0, 10) < end);
  } catch { return []; }
}

export function validRule(rule: RecurrenceRule): boolean {
  try { parseRecurrence(rule); return true; } catch { return false; }
}
