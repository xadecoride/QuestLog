import { describe, expect, it } from "vitest";
import { MemoryVaultFs } from "../../vault/fs";
import { CalendarStore, parseCalendarDocument, serializeCalendarEvent } from "../store";
import { parseIcs, serializeIcs } from "../ics";
import { dayPlan, entriesForDay, monthGrid } from "../view";
import { newId } from "../../domain/ids";

const icsSample = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
  "BEGIN:VEVENT", "UID:evt-1@google.com", "DTSTART;TZID=Europe/Moscow:20261224T100000",
  "DTEND;TZID=Europe/Moscow:20261224T110000", "SUMMARY:Встреча\\, важная",
  "DESCRIPTION:Строка 1\\nСтрока 2", "LOCATION:Офис", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE",
  "END:VEVENT",
  "BEGIN:VEVENT", "UID:evt-2@google.com", "DTSTART;VALUE=DATE:20261225",
  "DTEND;VALUE=DATE:20261226", "SUMMARY:Праздник", "END:VEVENT",
  "BEGIN:VEVENT", "UID:evt-3@google.com", "DTSTART;TZID=Europe/Moscow:20261224T120000",
  "SUMMARY:Сложное повторение", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1", "EXDATE:20270101T120000Z",
  "END:VEVENT",
  "END:VCALENDAR", "",
].join("\r\n");

describe("ICS import/export (ADR-036)", () => {
  it("parses VEVENT subset, escapes text, all-day dates and downgrades unsupported RRULE with warnings", () => {
    const result = parseIcs(icsSample, "Europe/Moscow", newId);
    expect(result.events).toHaveLength(3);
    expect(result.events[0]).toMatchObject({ uid: "evt-1@google.com", title: "Встреча, важная", start_local: "2026-12-24T10:00:00", end_local: "2026-12-24T11:00:00", all_day: false, rrule: "FREQ=WEEKLY;BYDAY=MO,WE" });
    expect(result.events[0]!.description).toBe("Строка 1\nСтрока 2");
    expect(result.events[1]).toMatchObject({ title: "Праздник", all_day: true, start_local: "2026-12-25T00:00:00" });
    expect(result.events[2]!.rrule).toBeNull();
    expect(result.warnings.join(" ")).toContain("EXDATE/RDATE");
  });

  it("round-trips events through ICS and preserves UID/RRULE", () => {
    const parsed = parseIcs(icsSample, "Europe/Moscow", newId);
    const again = parseIcs(serializeIcs(parsed.events), "Europe/Moscow", newId);
    expect(again.events.map((e) => [e.uid, e.title, e.start_local, e.rrule])).toEqual(
      parsed.events.map((e) => [e.uid, e.title, e.start_local, e.rrule]),
    );
  });

  it("rejects oversized ICS without partial import", () => {
    expect(() => parseIcs("X".repeat(2 * 1024 * 1024 + 1))).toThrow("ICS_TOO_LARGE");
  });
});

describe("Markdown calendar store", () => {
  it("round-trips a calendar event in frontmatter + body", () => {
    const event = parseIcs(icsSample, "Europe/Moscow", newId).events[0]!;
    expect(parseCalendarDocument(serializeCalendarEvent(event))).toEqual(event);
  });

  it("stores, dedupes by UID, exports and deletes calendar events", async () => {
    const fs = new MemoryVaultFs();
    const store = new CalendarStore(fs, undefined, newId);
    const first = await store.importIcs(icsSample);
    const second = await store.importIcs(icsSample);
    expect(first.added).toBe(3);
    expect(second.added).toBe(0);
    const { events, diagnostics } = await store.readEvents();
    expect(events).toHaveLength(3);
    expect(diagnostics).toEqual([]);
    expect((await fs.listFiles("calendar"))).toHaveLength(3);
    expect(serializeIcs(events)).toContain("UID:evt-1@google.com");
    await store.deleteEvent(events[0]!.id);
    expect((await store.readEvents()).events).toHaveLength(2);
  });

  it("reads settings from .questlog/calendar.md and isolates corrupt calendar files", async () => {
    const fs = new MemoryVaultFs();
    const store = new CalendarStore(fs, undefined, newId);
    await store.writeSettings({ ...await store.readSettings(), week_start: "su", view: "week" });
    expect((await store.readSettings()).week_start).toBe("su");
    await fs.writeTextAtomic("calendar/broken--00000000.md", "not a calendar doc");
    const read = await store.readEvents();
    expect(read.diagnostics).toEqual(["calendar/broken--00000000.md"]);
  });
});

describe("Calendar views and day plan", () => {
  it("builds deterministic month grid and day entries", () => {
    expect(monthGrid(2026, 12, "mo")[0]).toBe("2026-11-30");
    const events = parseIcs(icsSample, "Europe/Moscow", newId).events;
    // DTSTART 2026-12-24 is Thursday, so WEEKLY;BYDAY=MO,WE starts on 12-28.
    expect(entriesForDay(events, "2026-12-24").map((e) => e.event.title)).toEqual(["Сложное повторение"]);
    expect(entriesForDay(events, "2026-12-25").map((e) => e.event.title)).toEqual(["Праздник"]);
    expect(entriesForDay(events, "2026-12-28").map((e) => e.event.title)).toEqual(["Встреча, важная"]);
  });

  it("merges events and tasks into a day plan without converting events into tasks", () => {
    const events = parseIcs(icsSample, "Europe/Moscow", newId).events;
    const task = {
      id: newId(), workspace_id: "local:x", created_at: "2026-12-24T00:00:00Z", updated_at: "2026-12-24T00:00:00Z",
      deleted_at: null, sync_version: "0", updated_by_device_id: newId(),
      title: "Подготовить встречу", description_md: "", status: "open" as const, priority: "medium" as const,
      difficulty: "easy" as const, tag_ids: [], project_id: null, section_id: null, parent_task_id: null,
      sort_key: "a", scheduled_date: "2026-12-24", due_date: null, due_at: null, timezone: "Europe/Moscow",
      completed_at: null, recurrence: null, reward_mode: "normal" as const, stat_id: null,
    };
    const plan = dayPlan([task], events, Date.parse("2026-12-24T09:00:00Z"));
    expect(plan.map((item) => [item.kind, item.title])).toContainEqual(["event", "Сложное повторение"]);
    expect(plan.map((item) => [item.kind, item.title])).toContainEqual(["task", "Подготовить встречу"]);
    expect(plan.find((item) => item.kind === "task")!.eventId).toBeUndefined();
  });
});
