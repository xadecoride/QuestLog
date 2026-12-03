import { useState } from "react";
import type { RecurrenceRule } from "@/lib/domain/recurrence";
import { buildRule, defaultRule, ruleParts, validRule, weekdayLabels, weekdayOrder, type RecurrenceParts, type Weekday } from "@/lib/domain/recurrence-ui";
import { Checkbox } from "./ui/checkbox";
import { InputField, SelectField } from "./ui/field";
import { cn } from "@/lib/utils";

type Props = {
  value: RecurrenceRule | null;
  onChange: (value: RecurrenceRule | null) => void;
  timezone: string;
  nowMs: number;
  disabled?: boolean;
  allowDisable?: boolean;
};

function weekdayOfDate(date: string): Weekday {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekdayOrder[(day + 6) % 7]!;
}

/**
 * The timezone prop may carry an unvalidated in-memory Review edit (e.g. a
 * half-typed IANA name). The default rule below is only display scaffolding;
 * Accept revalidates the real rule and rejects an invalid zone transactionally.
 */
function safeTimeZone(value: string): string {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return value; }
  catch { return "UTC"; }
}

export function RecurrenceFields({ value, onChange, timezone, nowMs, disabled, allowDisable = true }: Props) {
  const [error, setError] = useState("");
  const parts: RecurrenceParts = value ? ruleParts(value) : ruleParts(defaultRule(safeTimeZone(timezone), nowMs));
  function update(patch: Partial<RecurrenceParts>) {
    const next = buildRule({ ...parts, ...patch });
    try { validRule(next); setError(""); } catch { setError("Расписание не входит в допустимый набор: ежедневно или еженедельно, интервал 1–52, будние дни, часовой пояс IANA."); }
    onChange(next);
  }
  return <fieldset disabled={disabled} className="space-y-3">
    <legend className="text-[11px] text-muted-foreground">Повторение</legend>
    {allowDisable ? <label className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={!!value} disabled={disabled} onCheckedChange={(checked) => onChange(checked ? defaultRule(timezone, nowMs) : null)} />Повторяющаяся задача</label> : null}
    {value ? <>
      <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
        <SelectField label="Частота" value={parts.frequency} onChange={(frequency) => update({ frequency: frequency as "DAILY" | "WEEKLY", days: frequency === "WEEKLY" && !parts.days.length ? [weekdayOfDate(parts.date)] : parts.days })} options={[{ value: "DAILY", label: "Ежедневно" }, { value: "WEEKLY", label: "Еженедельно" }]} disabled={disabled} />
        <InputField type="number" min={1} max={52} label="Интервал (1–52)" value={parts.interval} onChange={(event) => update({ interval: Math.min(52, Math.max(1, Number(event.target.value) || 1)) })} disabled={disabled} />
        <InputField type="date" label="Первый день (DTSTART)" value={parts.date} onChange={(event) => update({ date: event.target.value })} disabled={disabled || !parts.date} required />
        <InputField type="time" label="Время" value={parts.time} onChange={(event) => update({ time: event.target.value })} disabled={disabled} required />
        <InputField label="Часовой пояс повторения" value={parts.tzid} onChange={(event) => update({ tzid: event.target.value })} placeholder="Europe/Moscow" disabled={disabled} required />
      </div>
      {parts.frequency === "WEEKLY" ? <div className="space-y-1.5"><span className="block text-[11px] text-muted-foreground">Дни недели</span><div className="flex flex-wrap gap-1" role="group" aria-label="Дни недели">{weekdayOrder.map((day) => <button key={day} type="button" aria-pressed={parts.days.includes(day)} disabled={disabled} onClick={() => update({ days: parts.days.includes(day) ? parts.days.filter((item) => item !== day) : [...parts.days, day] })} className={cn("h-8 min-w-10 rounded-sm border px-2 font-mono text-[11px] max-sm:h-11", parts.days.includes(day) ? "border-primary/60 bg-muted text-foreground" : "text-muted-foreground hover:bg-muted")}>{weekdayLabels[day]}</button>)}</div></div> : null}
      {error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
      <p className="text-[11px] text-muted-foreground">Смена расписания создает новую неизменяемую версию с текущего момента. Прошлые отметки и награды не переписываются.</p>
    </> : null}
  </fieldset>;
}
