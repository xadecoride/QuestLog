import { localDateTimeSchema, timezoneSchema, uuidSchema } from "../domain/contracts";
import { newId } from "../domain/ids";
import { parseRecurrence } from "../domain/recurrence";
import { z } from "../schema";

// Local ICS (RFC 5545 subset) import/export for ADR-036. No network, no OAuth.
// Bounded to 2 MiB / 5000 VEVENTs; unsupported RRULE/EXDATE/RDATE never fail
// the whole import silently: they downgrade to a single occurrence + warning.

export const ICS_MAX_BYTES = 2 * 1024 * 1024;
export const ICS_MAX_EVENTS = 5000;

export const calendarEventSchema = z.strictObject({
  ql_schema: z.literal(1),
  type: z.literal("calendar_event"),
  id: uuidSchema,
  uid: z.string().trim().min(1).max(300),
  title: z.string().trim().min(1).max(300),
  start_local: localDateTimeSchema,
  end_local: localDateTimeSchema.nullable(),
  all_day: z.boolean(),
  timezone: timezoneSchema,
  description: z.string().max(20_000),
  location: z.string().max(300),
  rrule: z.string().max(512).nullable(),
  source: z.enum(["local", "ics"]),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});

export type CalendarEvent = z.infer<typeof calendarEventSchema>;

export const calendarSettingsSchema = z.strictObject({
  ql_schema: z.literal(1),
  type: z.literal("calendar_settings"),
  timezone: timezoneSchema,
  week_start: z.enum(["mo", "su"]),
  default_duration_minutes: z.number().int().min(15).max(480),
  view: z.enum(["month", "week", "day"]),
});

export type CalendarSettings = z.infer<typeof calendarSettingsSchema>;

export const defaultCalendarSettings = (timezone = "UTC"): CalendarSettings => ({
  ql_schema: 1,
  type: "calendar_settings",
  timezone,
  week_start: "mo",
  default_duration_minutes: 60,
  view: "month",
});

export type IcsImportResult = { events: CalendarEvent[]; warnings: string[] };

function unfold(text: string): string[] {
  const raw = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length) {
      lines[lines.length - 1] += line.slice(1);
    } else lines.push(line);
  }
  return lines;
}

function unescapeIcs(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, c: string) => (c.toLowerCase() === "n" ? "\n" : c));
}

function escapeIcs(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

/** Convert a UTC instant to wall-clock local seconds in an IANA timezone. */
function utcToLocal(iso: string, tzid: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid instant");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzid, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

function parseIcsDate(value: string, params: Record<string, string>, timezone: string): { local: string; allDay: boolean } {
  const trimmed = value.trim();
  if (/^\d{8}$/.test(trimmed)) {
    return { local: `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}T00:00:00`, allDay: true };
  }
  if (/^\d{8}T\d{6}Z$/.test(trimmed)) {
    const iso = `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}T${trimmed.slice(9, 11)}:${trimmed.slice(11, 13)}:${trimmed.slice(13, 15)}Z`;
    return { local: utcToLocal(iso, params.TZID ?? timezone), allDay: false };
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(trimmed);
  if (match) return { local: `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`, allDay: false };
  throw new Error("Unsupported ICS date");
}

function splitProperty(line: string): { name: string; params: Record<string, string>; value: string } {
  let colon = -1, inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === ":" && !inQuotes) { colon = i; break; }
  }
  if (colon < 0) throw new Error("Malformed ICS property");
  const head = line.slice(0, colon), value = line.slice(colon + 1);
  const parts = head.split(";");
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: parts[0]!.toUpperCase(), params, value };
}

function fold(line: string): string {
  // Chunk by code points with generous margin so UTF-8 octets stay <= 75.
  const chunks: string[] = [];
  let current = "", bytes = 0;
  for (const ch of line) {
    const size = new TextEncoder().encode(ch).length;
    if (bytes + size > 70) { chunks.push(current); current = " " + ch; bytes = 1 + size; }
    else { current += ch; bytes += size; }
  }
  if (current) chunks.push(current);
  return chunks.join("\r\n");
}

export function parseIcs(text: string, fallbackTimezone = "UTC", makeId: () => string = newId): IcsImportResult {
  if (new TextEncoder().encode(text).length > ICS_MAX_BYTES) throw new Error("ICS_TOO_LARGE");
  const lines = unfold(text);
  const warnings: string[] = [];
  const events: CalendarEvent[] = [];
  let inside = false, current: Record<string, { value: string; params: Record<string, string> }> | null = null;
  const finish = () => {
    if (!current) return;
    try {
      const summary = current.SUMMARY?.value;
      const start = current.DTSTART;
      if (!summary || !start) { warnings.push("Событие без названия или начала пропущено."); return; }
      const timezone = (start.params.TZID && timezoneSchema.safeParse(start.params.TZID).success) ? start.params.TZID : fallbackTimezone;
      const parsedStart = parseIcsDate(start.value, start.params, timezone);
      const parsedEnd = current.DTEND ? parseIcsDate(current.DTEND.value, current.DTEND.params, timezone) : null;
      let rrule: string | null = null;
      if (current.RRULE) {
        const candidate = current.RRULE.value.replace(/^\s*RRULE:/i, "").trim();
        try {
          parseRecurrence({ dtstart_local: parsedStart.local, tzid: timezone, rrule: candidate });
          rrule = candidate;
        } catch {
          warnings.push(`Повторение «${candidate}» не входит в поддерживаемый subset: событие импортировано однократно.`);
        }
      }
      if (current.EXDATE || current.RDATE) warnings.push("EXDATE/RDATE не поддерживаются: исключения дат не применены.");
      const now = new Date().toISOString();
      const event = calendarEventSchema.parse({
        ql_schema: 1, type: "calendar_event", id: makeId(),
        uid: (current.UID?.value ?? `import-${events.length}`).trim().slice(0, 300),
        title: unescapeIcs(summary).trim().slice(0, 300),
        start_local: parsedStart.local,
        end_local: parsedEnd?.local ?? null,
        all_day: parsedStart.allDay,
        timezone,
        description: current.DESCRIPTION ? unescapeIcs(current.DESCRIPTION.value).slice(0, 20_000) : "",
        location: current.LOCATION ? unescapeIcs(current.LOCATION.value).slice(0, 300) : "",
        rrule,
        source: "ics",
        created_at: now, updated_at: now,
      });
      events.push(event);
    } catch {
      warnings.push("Не удалось разобрать VEVENT: событие пропущено.");
    }
    if (events.length > ICS_MAX_EVENTS) throw new Error("ICS_TOO_MANY_EVENTS");
  };
  for (const line of lines) {
    if (line === "BEGIN:VCALENDAR") { inside = true; continue; }
    if (line === "END:VCALENDAR") { finish(); break; }
    if (!inside) continue;
    if (line === "BEGIN:VEVENT") { current = {}; continue; }
    if (line === "END:VEVENT") { finish(); current = null; continue; }
    if (!current || !line.includes(":")) continue;
    try {
      const prop = splitProperty(line);
      current[prop.name] = { value: prop.value, params: prop.params };
    } catch { warnings.push("Пропущена некорректная строка ICS."); }
  }
  return { events, warnings };
}

export function serializeIcs(events: CalendarEvent[]): string {
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//QuestLog//Local Calendar//RU",
    "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
  ];
  for (const event of events) {
    const stamp = event.updated_at.replace(/[-:]/g, "").replace(/\.\d+/, "").replace(/Z?$/, "Z");
    lines.push("BEGIN:VEVENT", `UID:${escapeIcs(event.uid)}`, `DTSTAMP:${stamp}`);
    if (event.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${event.start_local.slice(0, 10).replace(/-/g, "")}`);
      const endDay = new Date(`${event.end_local ? event.end_local.slice(0, 10) : event.start_local.slice(0, 10)}T00:00:00Z`);
      if (!event.end_local) endDay.setUTCDate(endDay.getUTCDate() + 1);
      const ymd = endDay.toISOString().slice(0, 10).replace(/-/g, "");
      lines.push(`DTEND;VALUE=DATE:${ymd}`);
    } else {
      const compact = (s: string) => s.replace(/[-:]/g, "");
      lines.push(`DTSTART;TZID=${event.timezone}:${compact(event.start_local)}`);
      if (event.end_local) lines.push(`DTEND;TZID=${event.timezone}:${compact(event.end_local)}`);
    }
    lines.push(`SUMMARY:${escapeIcs(event.title)}`);
    if (event.description) lines.push(`DESCRIPTION:${escapeIcs(event.description)}`);
    if (event.location) lines.push(`LOCATION:${escapeIcs(event.location)}`);
    if (event.rrule) lines.push(`RRULE:${event.rrule}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
