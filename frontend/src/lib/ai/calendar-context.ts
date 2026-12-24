import { dateSchema, localDateTimeSchema, timezoneSchema } from "../domain/contracts";
import { z } from "../schema";
import type { CalendarEvent } from "../calendar/ics";
import { entriesForDay } from "../calendar/view";

export const AI_CALENDAR_CONTEXT_EVENTS_LIMIT = 100;
export const AI_CALENDAR_CONTEXT_DAYS = 7;

export const aiCalendarEventSchema = z.strictObject({
  title: z.string().trim().min(1).max(300),
  start_local: localDateTimeSchema,
  end_local: localDateTimeSchema.nullable(),
  all_day: z.boolean(),
  location: z.string().max(300),
});

export const aiCalendarContextSchema = z.strictObject({
  now: z.iso.datetime({ offset: true }),
  timezone: timezoneSchema,
  date: dateSchema,
  events: z.array(aiCalendarEventSchema).max(AI_CALENDAR_CONTEXT_EVENTS_LIMIT),
});

export type AiCalendarContext = z.infer<typeof aiCalendarContextSchema>;

/** Minimal read-only calendar slice: no ICS URLs, tokens, settings, task bodies,
 *  balances or keys. Bounded to 7 days and 100 entries; excess is rejected. */
export function buildAiCalendarContext(input: {
  events: CalendarEvent[];
  day: string;
  now?: string;
  timezone?: string;
  days?: number;
}): AiCalendarContext {
  const days = input.days ?? AI_CALENDAR_CONTEXT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > 14) throw new Error("AI_INVALID_REQUEST");
  const start = new Date(`${input.day}T00:00:00Z`);
  const events = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    for (const entry of entriesForDay(input.events, day)) {
      events.push({
        title: entry.event.title,
        start_local: entry.start_local,
        end_local: entry.end_local,
        all_day: entry.all_day,
        location: entry.event.location,
      });
      if (events.length > AI_CALENDAR_CONTEXT_EVENTS_LIMIT) throw new Error("AI_CONTEXT_TOO_LARGE");
    }
  }
  return aiCalendarContextSchema.parse({
    now: input.now ?? new Date().toISOString(),
    timezone: input.timezone ?? "UTC",
    date: input.day,
    events,
  });
}

export function renderCalendarFacts(context: AiCalendarContext): string {
  const lines = [`День: ${context.date}, часовой пояс: ${context.timezone}. События календаря (только чтение):`];
  for (const event of context.events) {
    lines.push(`- ${event.start_local.slice(0, 16)}${event.end_local ? `–${event.end_local.slice(11, 16)}` : ""}: ${event.title}${event.location ? ` (${event.location})` : ""}`);
  }
  if (!context.events.length) lines.push("Событий нет.");
  return lines.join("\n");
}
