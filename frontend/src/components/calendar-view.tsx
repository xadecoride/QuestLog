import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { CalendarPlus, Download, Plus, Sparkles, Upload, X } from "lucide-react";
import { Button } from "./ui/button";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";
import { errorMessage } from "@/lib/ui-errors";
import { DomainError } from "@/lib/domain/errors";
import { localDay } from "@/lib/domain/task-dates";
import type { CalendarEvent, CalendarSettings } from "@/lib/calendar/ics";
import type { CalendarStore } from "@/lib/calendar/store";
import { dayPlan, entriesForDay, monthGrid } from "@/lib/calendar/view";
import { requestCalendarPlan, type CalendarPlan } from "@/lib/ai/calendar-plan";
import type { AiSettings } from "@/lib/ai/settings";
import type { Task } from "@/lib/domain/contracts";

type Props = {
  store: CalendarStore | null;
  settings: CalendarSettings;
  onSettingsChange: (settings: CalendarSettings) => Promise<void>;
  tasks: Task[];
  busy: boolean;
  onError: (message: string) => void;
  onCreateTaskFromEvent: (title: string, day: string) => void;
  onApplyPlan: (plan: CalendarPlan) => Promise<void>;
  aiSettings: AiSettings | null;
  onRestoreFocus: () => void;
};

function shiftDay(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
}

export function CalendarView({ store, settings, onSettingsChange, tasks, busy, onError, onCreateTaskFromEvent, onApplyPlan, aiSettings, onRestoreFocus }: Props) {
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const [selectedDay, setSelectedDay] = useState(() => localDay(Date.now(), "UTC"));
  const [creating, setCreating] = useState(false);
  const [plan, setPlan] = useState<CalendarPlan | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    if (!store) return;
    try {
      const read = await store.readEvents();
      setEvents(read.events);
      setDiagnostics(read.diagnostics);
    } catch (error) { onError(errorMessage(error)); }
  }, [store, onError]);

  useEffect(() => {
    let cancelled = false;
    if (!store) return;
    void store.readEvents().then((read) => {
      if (!cancelled) { setEvents(read.events); setDiagnostics(read.diagnostics); }
    }).catch((error: unknown) => { if (!cancelled) onError(errorMessage(error)); });
    return () => { cancelled = true; };
  }, [store, onError]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const grid = useMemo(() => monthGrid(Number(selectedDay.slice(0, 4)), Number(selectedDay.slice(5, 7)) - 1 + 1, settings.week_start), [selectedDay, settings.week_start]);
  const dayEntries = useMemo(() => entriesForDay(events, selectedDay), [events, selectedDay]);
  const planItems = useMemo(() => dayPlan(tasks, events, Date.parse(`${selectedDay}T12:00:00Z`)), [tasks, events, selectedDay]);
  const weekDays = useMemo(() => {
    const shift = settings.week_start === "mo" ? (new Date(`${selectedDay}T00:00:00Z`).getUTCDay() + 6) % 7 : new Date(`${selectedDay}T00:00:00Z`).getUTCDay();
    const start = shiftDay(selectedDay, -shift);
    return Array.from({ length: 7 }, (_, i) => shiftDay(start, i));
  }, [selectedDay, settings.week_start]);

  async function createEvent(input: { title: string; start_local: string; end_local: string; all_day: boolean; location: string; description: string; rrule: string }) {
    if (!store) return;
    try {
      await store.createEvent({
        title: input.title,
        start_local: input.all_day ? `${input.start_local.slice(0, 10)}T00:00:00` : input.start_local,
        end_local: input.end_local ? (input.all_day ? `${input.end_local.slice(0, 10)}T00:00:00` : input.end_local) : null,
        all_day: input.all_day, timezone: settings.timezone, location: input.location,
        description: input.description, rrule: input.rrule.trim() || null, uid: "",
      });
      setCreating(false); setNotice("Событие сохранено в calendar/*.md"); await reload();
    } catch (error) { onError(errorMessage(error)); }
  }

  async function handleImport(file: File) {
    if (!store) return;
    try {
      const text = await file.text();
      const result = await store.importIcs(text);
      setNotice(`Импортировано событий: ${result.added}.${result.warnings.length ? ` Предупреждений: ${result.warnings.length}.` : ""}`);
      await reload();
    } catch (error) { onError(errorMessage(error) || "Не удалось прочитать ICS-файл."); }
  }

  async function handleExport() {
    if (!store) return;
    const text = await store.exportIcs();
    const url = URL.createObjectURL(new Blob([text], { type: "text/calendar;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = "questlog-calendar.ics"; anchor.click();
    URL.revokeObjectURL(url);
    setNotice("Календарь экспортирован в .ics");
  }

  async function handleAiPlan() {
    if (!aiSettings) { onError("Сначала сохраните AI-настройки и согласие в «AI и ключи»."); return; }
    setPlanBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await requestCalendarPlan({ settings: aiSettings, events, tasks, day: selectedDay, timezone: settings.timezone, signal: controller.signal });
      setPlan(result.plan);
    } catch (error) {
      if (!(error instanceof DomainError && error.code === "AI_CANCELLED")) onError(errorMessage(error));
    } finally { setPlanBusy(false); abortRef.current = null; }
  }

  return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" tabIndex={0} aria-label="Календарь">
    <div className="ql-glass flex flex-wrap items-center gap-2 border-b px-4 py-2">
      <div className="flex items-center gap-1 rounded-sm border p-0.5" role="group" aria-label="Масштаб календаря">
        {(["month", "week", "day"] as const).map((view) => (
          <button key={view} type="button" aria-pressed={settings.view === view} onClick={() => void onSettingsChange({ ...settings, view })} className="rounded-sm px-2 py-1 text-[11px] text-muted-foreground data-[active=true]:bg-muted data-[active=true]:text-foreground" data-active={settings.view === view}>{view === "month" ? "Месяц" : view === "week" ? "Неделя" : "День"}</button>
        ))}
      </div>
      <Button variant="ghost" aria-label="Предыдущий период" onClick={() => setSelectedDay(shiftDay(selectedDay, settings.view === "month" ? -30 : settings.view === "week" ? -7 : -1))}>←</Button>
      <span className="font-mono text-xs">{selectedDay.slice(0, 7)}</span>
      <Button variant="ghost" aria-label="Следующий период" onClick={() => setSelectedDay(shiftDay(selectedDay, settings.view === "month" ? 30 : settings.view === "week" ? 7 : 1))}>→</Button>
      <Button variant="ghost" onClick={() => setSelectedDay(localDay(Date.now(), "UTC"))}>Сегодня</Button>
      <span className="ml-auto flex flex-wrap items-center gap-1 max-sm:w-full">
        <Button variant="outline" disabled={!store || busy} onClick={() => setCreating(true)}><Plus className="!size-3.5" />Событие</Button>
        <Button variant="outline" disabled={!store || busy} onClick={planBusy ? () => abortRef.current?.abort() : () => void handleAiPlan()}><Sparkles className="!size-3.5" />{planBusy ? "Отменить план" : "План с ИИ"}</Button>
        <Button variant="ghost" aria-label="Импорт ICS" onClick={() => fileRef.current?.click()} disabled={!store}><Upload className="!size-3.5" /><span className="max-sm:hidden">Импорт .ics</span></Button>
        <input ref={fileRef} type="file" accept=".ics,text/calendar" className="sr-only" aria-label="Выбрать ICS-файл" onChange={(event) => { const file = event.target.files?.[0]; if (file) void handleImport(file); event.target.value = ""; }} />
        <Button variant="ghost" aria-label="Экспорт ICS" onClick={() => void handleExport()} disabled={!store}><Download className="!size-3.5" /><span className="max-sm:hidden">Экспорт .ics</span></Button>
      </span>
    </div>
    {notice ? <p role="status" className="border-b px-4 py-1.5 text-[11px] text-muted-foreground">{notice}</p> : null}
    {diagnostics.length ? <p role="alert" className="border-b px-4 py-1.5 text-[11px] text-red-300">Не удалось прочитать файлов календаря: {diagnostics.length}. Остальные события показаны.</p> : null}
    {!store ? <p className="border-b px-4 py-2 text-[11px] text-muted-foreground">Календарь хранится на этом устройстве. Откройте Vault, чтобы синхронизировать calendar/*.md через Git.</p> : null}
    <div className="min-h-0 flex-1 overflow-auto p-3 sm:p-4" tabIndex={0}>
      {settings.view === "month" ? <div className="grid grid-cols-7 gap-1" role="group" aria-label="Сетка месяца">
        {(settings.week_start === "mo" ? ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"] : ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"]).map((label) => <div key={label} className="px-1 pb-1 font-mono text-[10px] text-muted-foreground">{label}</div>)}
        {grid.map((day) => {
          const entries = entriesForDay(events, day);
          return <button key={day} type="button" data-day={day} aria-current={day === selectedDay ? "date" : undefined} onClick={() => setSelectedDay(day)} className={`flex min-h-[72px] flex-col gap-0.5 rounded-sm border p-1 text-left hover:bg-muted max-sm:min-h-[56px] ${day === selectedDay ? "border-primary" : "border-border"}`}>
            <span className="font-mono text-[10px] text-muted-foreground">{Number(day.slice(8))}</span>
            {entries.slice(0, 2).map((entry) => <span key={entry.key} className="truncate rounded-sm bg-primary/15 px-1 text-[10px] text-foreground" title={entry.event.title}>{entry.event.title}</span>)}
            {entries.length > 2 ? <span className="font-mono text-[9px] text-muted-foreground">+{entries.length - 2}</span> : null}
          </button>;
        })}
      </div> : settings.view === "week" ? <div className="grid grid-cols-1 gap-2 sm:grid-cols-7" aria-label="Неделя">
        {weekDays.map((day) => <div key={day} className="rounded-sm border p-2"><button type="button" onClick={() => setSelectedDay(day)} className={`font-mono text-[11px] ${day === selectedDay ? "text-primary" : "text-muted-foreground"}`}>{day}</button>{entriesForDay(events, day).map((entry) => <p key={entry.key} className="mt-1 truncate text-[11px]" title={entry.event.title}>{entry.all_day ? "· " : `${entry.start_local.slice(11, 16)} `}{entry.event.title}</p>)}</div>)}
      </div> : <div className="space-y-2" aria-label="День">{dayEntries.length ? dayEntries.map((entry) => <div key={entry.key} className="flex items-center gap-2 rounded-sm border p-2 text-xs"><span className="font-mono text-[11px] text-primary">{entry.all_day ? "весь день" : entry.start_local.slice(11, 16)}</span><span className="min-w-0 flex-1 truncate">{entry.event.title}</span><Button variant="ghost" aria-label={`Создать задачу из события: ${entry.event.title}`} onClick={() => onCreateTaskFromEvent(entry.event.title, entry.start_local.slice(0, 10))}><CalendarPlus className="!size-3.5" /></Button></div>) : <p className="border-b px-2 py-3 text-[11px] text-muted-foreground">На этот день событий нет.</p>}</div>}
      <section aria-label="План на день" className="mt-4 rounded-sm border bg-sidebar p-3">
        <h2 className="mb-2 text-xs font-medium">План на {selectedDay} · события и задачи</h2>
        {planItems.length ? <ul className="space-y-1">{planItems.map((item) => <li key={item.key} className="flex items-center gap-2 text-[11px]"><span className="w-14 shrink-0 font-mono text-primary">{item.time.length === 10 ? item.time.slice(5) : item.time}</span><span className={`shrink-0 rounded-sm px-1 text-[10px] ${item.kind === "event" ? "bg-primary/15 text-foreground" : "bg-muted text-muted-foreground"}`}>{item.kind === "event" ? "событие" : "задача"}</span><span className="min-w-0 flex-1 truncate">{item.title}</span>{item.conflict ? <span className="font-mono text-[10px] text-red-300">пересечение</span> : null}{item.kind === "event" ? <Button variant="ghost" aria-label={`Создать задачу из события: ${item.title}`} onClick={() => onCreateTaskFromEvent(item.title, selectedDay)}><CalendarPlus className="!size-3.5" /></Button> : null}</li>)}</ul> : <p className="text-[11px] text-muted-foreground">Пока нет событий и задач на этот день.</p>}
      </section>
      <section aria-label="Настройки календаря" className="mt-3 rounded-sm border p-3">
        <h2 className="mb-2 text-xs font-medium">Настройки (.questlog/calendar.md)</h2>
        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          <SelectField label="Начало недели" value={settings.week_start} onChange={(value) => void onSettingsChange({ ...settings, week_start: value === "su" ? "su" : "mo" })} options={[{ value: "mo", label: "Понедельник" }, { value: "su", label: "Воскресенье" }]} />
          <InputField label="Часовой пояс" value={settings.timezone} onChange={(event) => void onSettingsChange({ ...settings, timezone: event.target.value })} className="h-9 w-48 min-w-0 rounded-sm border bg-background px-2 text-[13px]" />
        </div>
      </section>
    </div>
    {creating ? <EditorDialog title="Новое событие календаря" description="Событие сохраняется в локальный Markdown-файл calendar/*.md и не создаёт задачу автоматически." busy={busy} onClose={() => setCreating(false)} onRestoreFocus={onRestoreFocus}>
      <EventForm initialDay={selectedDay} timezone={settings.timezone} defaultDuration={settings.default_duration_minutes} onSave={createEvent} onCancel={() => setCreating(false)} />
    </EditorDialog> : null}
    <Dialog.Root open={!!plan} onOpenChange={(open) => { if (!open) setPlan(null); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="palette-overlay fixed inset-0 z-50 bg-black/65" />
        <Dialog.Content className="ql-glass vault-safe-area editor-dialog fixed left-1/2 top-1/2 z-[60] flex max-h-[calc(90dvh*var(--ql-zoom-inv,1))] w-[min(620px,calc(100%-24px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-md border bg-popover outline-none max-sm:inset-0 max-sm:max-h-none max-sm:h-[calc(100dvh*var(--ql-zoom-inv,1))] max-sm:w-full max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none">
          <header className="flex items-center justify-between border-b px-4 py-3"><Dialog.Title className="text-base font-medium">План дня · проверка</Dialog.Title><Dialog.Close asChild><Button variant="ghost" size="icon" aria-label="Закрыть"><X /></Button></Dialog.Close></header>
          <Dialog.Description className="sr-only">Черновик плана от ИИ. Ничего не сохраняется до явного подтверждения.</Dialog.Description>
          <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
            {plan ? <><p className="mb-3 text-muted-foreground">{plan.summary || "Предложенный план на день."}</p>
              <h3 className="mb-1 font-medium">События ({plan.events.length})</h3>
              <ul className="mb-3 space-y-1">{plan.events.map((event, i) => <li key={i} className="rounded-sm border px-2 py-1">{event.all_day ? "весь день" : event.start_local.slice(11, 16)} · {event.title}</li>)}</ul>
              <h3 className="mb-1 font-medium">Перенос задач ({plan.task_dates.length})</h3>
              <ul className="space-y-1">{plan.task_dates.map((item, i) => <li key={i} className="font-mono text-[11px] text-muted-foreground">{item.task_id.slice(0, 8)} → {item.scheduled_date ?? "без даты"}</li>)}</ul>
            </> : null}
          </div>
          <footer className="flex justify-end gap-2 border-t p-3"><Button variant="ghost" onClick={() => setPlan(null)}>Отменить</Button><Button disabled={busy} onClick={async () => { if (!plan) return; try { await onApplyPlan(plan); setPlan(null); setNotice("План применён: события созданы, даты задач обновлены."); await reload(); } catch (error) { onError(errorMessage(error)); } }}>Применить план</Button></footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div>;
}

function EventForm({ initialDay, timezone, defaultDuration, onSave, onCancel }: {
  initialDay: string; timezone: string; defaultDuration: number;
  onSave: (value: { title: string; start_local: string; end_local: string; all_day: boolean; location: string; description: string; rrule: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(""), [start, setStart] = useState(`${initialDay}T09:00`), [end, setEnd] = useState(`${initialDay}T${String(9 + Math.floor(defaultDuration / 60)).padStart(2, "0")}:00`), [allDay, setAllDay] = useState(false), [location, setLocation] = useState(""), [description, setDescription] = useState(""), [rrule, setRrule] = useState("");
  return <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void onSave({ title, start_local: start.length === 10 ? `${start}T00:00:00` : `${start}:00`, end_local: end ? (end.length === 10 ? `${end}T00:00:00` : `${end}:00`) : "", all_day: allDay, location, description, rrule }); }}>
    <InputField label="Название" value={title} required maxLength={300} onChange={(e) => setTitle(e.target.value)} />
    <div className="grid gap-3 sm:grid-cols-2"><InputField label="Начало" type={allDay ? "date" : "datetime-local"} value={allDay ? start.slice(0, 10) : start.slice(0, 16)} onChange={(e) => setStart(e.target.value)} /><InputField label="Окончание" type={allDay ? "date" : "datetime-local"} value={allDay ? end.slice(0, 10) : end.slice(0, 16)} onChange={(e) => setEnd(e.target.value)} /></div>
    <div className="flex flex-wrap items-center gap-3 text-xs"><label className="flex items-center gap-2"><input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />Весь день</label><span className="font-mono text-[10px] text-muted-foreground">Часовой пояс: {timezone}</span></div>
    <InputField label="Место" value={location} maxLength={300} onChange={(e) => setLocation(e.target.value)} />
    <InputField label="Повторение (RRULE, необязательно)" value={rrule} placeholder="FREQ=WEEKLY;BYDAY=MO,WE" onChange={(e) => setRrule(e.target.value)} />
    <TextField label="Описание" value={description} onChange={(e) => setDescription(e.target.value)} />
    <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={onCancel}>Отмена</Button><Button type="submit" disabled={!title.trim()}>Сохранить событие</Button></div>
  </form>;
}
