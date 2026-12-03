import { useState } from "react";
import type { LocalCommands } from "@/lib/application/commands";
import type { EntityMap } from "@/lib/domain/contracts";
import type { RecurrenceRule } from "@/lib/domain/recurrence";
import { defaultRule } from "@/lib/domain/recurrence-ui";
import { localDay } from "@/lib/domain/task-dates";
import { difficultyLabels } from "@/lib/ui-workspace";
import { errorMessage } from "@/lib/ui-errors";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";
import { RecurrenceFields } from "./recurrence-fields";

type Habit = EntityMap["habit"];
type Props = {
  habit: Habit | null; projects: EntityMap["project"][]; tags: EntityMap["tag"][]; stats: EntityMap["character_stat"][];
  commands: LocalCommands; busy: boolean; run: <T>(command: () => Promise<T>) => Promise<T>; now: number;
  onClose: () => void; onRestoreFocus: () => void; onCreated: (habit: Habit) => void;
};

type Draft = {
  title: string; description_md: string; project_id: string | null; difficulty: Habit["difficulty"];
  stat_id: string | null; tag_ids: string[]; active_from: string; recurrence: RecurrenceRule;
};

function draftOf(habit: Habit): Draft {
  return { title: habit.title, description_md: habit.description_md, project_id: habit.project_id, difficulty: habit.difficulty,
    stat_id: habit.stat_id, tag_ids: habit.tag_ids, active_from: habit.active_from,
    recurrence: { dtstart_local: habit.recurrence.dtstart_local, tzid: habit.recurrence.tzid, rrule: habit.recurrence.rrule } };
}

export function HabitEditor({ habit, projects, tags, stats, commands, busy, run, now, onClose, onRestoreFocus, onCreated }: Props) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const initial: Draft = habit ? draftOf(habit) : {
    title: "", description_md: "", project_id: null, difficulty: "medium", stat_id: null, tag_ids: [],
    active_from: localDay(now, timezone), recurrence: defaultRule(timezone, now),
  };
  const [expected] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  const readOnly = !!habit?.deleted_at || !!habit?.archived_at || !!projects.find((project) => project.id === habit?.project_id)?.archived_at;
  const dirty = JSON.stringify(draft) !== JSON.stringify(expected);
  function patch(fields: Partial<Draft>) { setDraft((current) => ({ ...current, ...fields })); }
  async function act(action: () => Promise<unknown>, close = false) {
    try { setError(""); await run(action); if (close) onClose(); } catch (failure) { setError(errorMessage(failure)); }
  }
  function save() {
    if (busy || readOnly || !dirty || !draft.title.trim()) return;
    const changed = Object.fromEntries((Object.keys(draft) as Array<keyof Draft>).filter((key) => JSON.stringify(draft[key]) !== JSON.stringify(expected[key])).map((key) => [key, draft[key]]));
    void act(async () => {
      if (habit) await commands.updateHabit(habit.id, changed);
      else {
        const created = await commands.createHabit({ ...draft, title: draft.title.trim() });
        onCreated(created);
      }
      onClose();
    });
  }
  const activeProjects = projects.filter((project) => !project.archived_at && !project.deleted_at);
  const projectOptions = [{ value: "none", label: "Без проекта" }, ...activeProjects.map((project) => ({ value: project.id, label: project.title }))];
  return <EditorDialog title={habit ? "Привычка" : "Новая привычка"} description="Одна отметка на occurrence. Расписание и прошлые отметки не перезаписываются." dirty={dirty} busy={busy} onClose={onClose} onRestoreFocus={onRestoreFocus}>
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(); }}>
      {error ? <p role="alert" className="border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
      {habit?.archived_at ? <p className="text-xs text-muted-foreground">Привычка в архиве. История и отметки сохранены; для правок верните ее из архива.</p> : null}
      <fieldset disabled={busy || readOnly} className="space-y-4">
        <InputField label="Название привычки" value={draft.title} onChange={(event) => patch({ title: event.target.value })} maxLength={300} required />
        <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
          <SelectField label="Сложность" value={draft.difficulty} onChange={(value) => patch({ difficulty: value as Habit["difficulty"] })} options={Object.entries(difficultyLabels).map(([value, label]) => ({ value, label }))} />
          <SelectField label="Характеристика" value={draft.stat_id ?? "auto"} onChange={(value) => patch({ stat_id: value === "auto" ? null : value })} options={[{ value: "auto", label: "Авто (проект/тег/только XP)" }, ...stats.filter((stat) => !stat.deleted_at).map((stat) => ({ value: stat.id, label: `${stat.title} (${stat.key})` }))]} />
          <SelectField label="Проект" value={draft.project_id ?? "none"} onChange={(value) => patch({ project_id: value === "none" ? null : value })} options={projectOptions} disabled={busy || readOnly} />
          <InputField type="date" label="Активна с" value={draft.active_from} onChange={(event) => patch({ active_from: event.target.value })} required />
        </div>
        <TextField label="Описание Markdown" value={draft.description_md} onChange={(event) => patch({ description_md: event.target.value })} maxLength={20000} rows={3} />
        <RecurrenceFields value={draft.recurrence} onChange={(value) => value && patch({ recurrence: value })} timezone={draft.recurrence.tzid || timezone} nowMs={now} disabled={busy || readOnly} allowDisable={false} />
        <fieldset className="space-y-2"><legend className="text-[11px] text-muted-foreground">Теги</legend><div className="flex flex-wrap gap-3">{tags.filter((tag) => !tag.deleted_at).map((tag) => <label key={tag.id} className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={draft.tag_ids.includes(tag.id)} onCheckedChange={(checked) => patch({ tag_ids: checked ? [...draft.tag_ids, tag.id] : draft.tag_ids.filter((id) => id !== tag.id) })} />{tag.title}</label>)}{!tags.length ? <span className="text-xs text-muted-foreground">Создайте теги через «Теги».</span> : null}</div></fieldset>
      </fieldset>
      <div className="flex flex-wrap justify-end gap-2 border-t pt-3"><Button variant="outline" disabled={busy} onClick={onClose}>{dirty ? "Отменить изменения" : "Закрыть"}</Button>{!readOnly ? <Button type="submit" disabled={busy || !dirty || !draft.title.trim()} className="max-sm:h-11">{busy ? "Сохранение…" : habit ? "Сохранить привычку" : "Создать привычку"}</Button> : null}</div>
    </form>
    {habit ? <div className="mt-4 border-t pt-3">{habit.archived_at
      ? <Button variant="outline" disabled={busy || dirty} onClick={() => void act(() => commands.setHabitArchived(habit.id, false), true)}>Вернуть из архива</Button>
      : <Button variant="ghost" disabled={busy || dirty} onClick={() => void act(() => commands.setHabitArchived(habit.id, true), true)}>Архивировать привычку</Button>}</div> : null}
  </EditorDialog>;
}
