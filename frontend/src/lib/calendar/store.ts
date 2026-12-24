import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { VaultFs } from "../vault/fs";
import { MemoryVaultFs } from "../vault/fs";
import { vaultSlug } from "../vault/slug";
import { newId } from "../domain/ids";
import { DomainError } from "../domain/errors";
import { calendarEventSchema, calendarSettingsSchema, defaultCalendarSettings, parseIcs, serializeIcs, type CalendarEvent, type CalendarSettings } from "./ics";

export const CALENDAR_DIR = "calendar";
export const CALENDAR_SETTINGS_PATH = ".questlog/calendar.md";
export const CALENDAR_LOCAL_STORAGE_KEY = "questlog:calendar-local";
const CALENDAR_LOCAL_MAX_BYTES = 2 * 1024 * 1024;

const KEY_ORDER: Array<keyof CalendarEvent> = [
  "ql_schema", "type", "id", "uid", "title", "start_local", "end_local",
  "all_day", "timezone", "location", "rrule", "source", "created_at", "updated_at",
];

function invalid(): DomainError {
  return new DomainError("VAULT_INVALID_FRONTMATTER");
}

export function calendarPath(event: Pick<CalendarEvent, "id" | "title">): string {
  return `${CALENDAR_DIR}/${vaultSlug(event.title)}--${event.id.slice(0, 8)}.md`;
}

export function serializeCalendarEvent(event: CalendarEvent): string {
  const parsed = calendarEventSchema.parse(event);
  const frontmatter: Record<string, unknown> = {};
  for (const key of KEY_ORDER) {
    const value = parsed[key];
    if (value !== undefined) frontmatter[key] = value;
  }
  return `---\n${stringifyYaml(frontmatter).trimEnd()}\n---\n${parsed.description}`;
}

export function parseCalendarDocument(text: string): CalendarEvent {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) throw invalid();
  let data: unknown;
  try { data = parseYaml(match[1]!); } catch { throw invalid(); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid();
  const result = calendarEventSchema.safeParse({ ...data, description: match[2]! });
  if (!result.success) throw invalid();
  return result.data;
}

export function serializeCalendarSettings(settings: CalendarSettings): string {
  const parsed = calendarSettingsSchema.parse(settings);
  return `---\n${stringifyYaml({
    ql_schema: parsed.ql_schema, type: parsed.type, timezone: parsed.timezone,
    week_start: parsed.week_start, default_duration_minutes: parsed.default_duration_minutes, view: parsed.view,
  }).trimEnd()}\n---\nНастройки календаря QuestLog. Изменяйте поля вручную или в приложении.\n`;
}

export function parseCalendarSettings(text: string): CalendarSettings {
  const match = /^---\n([\s\S]*?)\n---/.exec(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
  if (!match) throw invalid();
  let data: unknown;
  try { data = parseYaml(match[1]!); } catch { throw invalid(); }
  const result = calendarSettingsSchema.safeParse(data);
  if (!result.success) throw invalid();
  return result.data;
}

export type CalendarReadResult = { events: CalendarEvent[]; diagnostics: string[] };

export class CalendarStore {
  constructor(
    private readonly fs: VaultFs,
    private readonly onWrite?: () => Promise<void>,
    private readonly makeId: () => string = newId,
  ) {}

  async readEvents(): Promise<CalendarReadResult> {
    const files = (await this.fs.listFiles(CALENDAR_DIR, { recursive: false })).filter((f) => f.path.endsWith(".md"));
    const events: CalendarEvent[] = [], diagnostics: string[] = [];
    for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
      try { events.push(parseCalendarDocument(await this.fs.readText(file.path))); }
      catch { diagnostics.push(file.path); }
    }
    return { events: events.sort((a, b) => a.start_local.localeCompare(b.start_local) || a.id.localeCompare(b.id)), diagnostics };
  }

  async readSettings(): Promise<CalendarSettings> {
    if (!(await this.fs.exists(CALENDAR_SETTINGS_PATH))) {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      return defaultCalendarSettings(calendarSettingsSchema.shape.timezone.safeParse(tz).success ? tz : "UTC");
    }
    return parseCalendarSettings(await this.fs.readText(CALENDAR_SETTINGS_PATH));
  }

  async writeSettings(settings: CalendarSettings): Promise<void> {
    await this.fs.writeTextAtomic(CALENDAR_SETTINGS_PATH, serializeCalendarSettings(settings));
    await this.onWrite?.();
  }

  async upsertEvent(event: CalendarEvent): Promise<string> {
    const parsed = calendarEventSchema.parse(event);
    const existing = await this.readEvents();
    const oldPath = existing.events.find((e) => e.id === parsed.id);
    const target = calendarPath(parsed);
    if (oldPath && calendarPath(oldPath) !== target) {
      await this.fs.deleteFile(calendarPath(oldPath));
    }
    await this.fs.writeTextAtomic(target, serializeCalendarEvent(parsed));
    await this.onWrite?.();
    return target;
  }

  async createEvent(input: Omit<CalendarEvent, "ql_schema" | "type" | "id" | "created_at" | "updated_at" | "source"> & { id?: string; source?: "local" | "ics" }): Promise<CalendarEvent> {
    const now = new Date().toISOString();
    const event = calendarEventSchema.parse({
      ql_schema: 1, type: "calendar_event", id: input.id ?? this.makeId(),
      source: input.source ?? "local", created_at: now, updated_at: now,
      uid: input.uid?.trim() || `questlog-${input.id ?? this.makeId()}`,
      title: input.title, start_local: input.start_local, end_local: input.end_local,
      all_day: input.all_day, timezone: input.timezone, description: input.description,
      location: input.location, rrule: input.rrule,
    });
    await this.upsertEvent(event);
    return event;
  }

  async deleteEvent(id: string): Promise<void> {
    const { events } = await this.readEvents();
    const found = events.find((e) => e.id === id);
    if (found) {
      await this.fs.deleteFile(calendarPath(found));
      await this.onWrite?.();
    }
  }

  async importIcs(text: string): Promise<{ added: number; warnings: string[] }> {
    const settings = await this.readSettings();
    const parsed = parseIcs(text, settings.timezone, this.makeId);
    const { events } = await this.readEvents();
    const uids = new Set(events.map((e) => e.uid));
    let added = 0;
    for (const event of parsed.events) {
      if (uids.has(event.uid)) continue;
      await this.fs.writeTextAtomic(calendarPath(event), serializeCalendarEvent(event));
      uids.add(event.uid);
      added++;
    }
    if (added) await this.onWrite?.();
    return { added, warnings: parsed.warnings };
  }

  async exportIcs(): Promise<string> {
    const { events } = await this.readEvents();
    return serializeIcs(events);
  }
}

/** Device-local calendar filesystem for the Dexie fallback mode (no Vault).
 *  Stored in localStorage only, bounded, never in task backup or sync. */
export async function openLocalCalendarStore(
  storage: Pick<Storage, "getItem" | "setItem"> | null = globalThis.localStorage ?? null,
): Promise<CalendarStore> {
  const fs = new MemoryVaultFs();
  if (storage) {
    try {
      const raw = storage.getItem(CALENDAR_LOCAL_STORAGE_KEY);
      if (raw && new TextEncoder().encode(raw).length <= CALENDAR_LOCAL_MAX_BYTES) {
        const files = JSON.parse(raw) as Record<string, string>;
        for (const [path, text] of Object.entries(files)) {
          await fs.simulateExternalWrite(path, text);
        }
      }
    } catch { /* damaged local cache: start empty without deleting other data */ }
  }
  return new CalendarStore(fs, async () => {
    if (!storage) return;
    const files = await fs.listFiles("", { recursive: true });
    const snapshot: Record<string, string> = {};
    for (const file of files) snapshot[file.path] = await fs.readText(file.path);
    const serialized = JSON.stringify(snapshot);
    if (new TextEncoder().encode(serialized).length <= CALENDAR_LOCAL_MAX_BYTES) {
      storage.setItem(CALENDAR_LOCAL_STORAGE_KEY, serialized);
    }
  });
}
