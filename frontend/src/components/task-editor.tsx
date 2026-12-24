import { useState, type ReactNode } from "react";
import type { LocalCommands } from "@/lib/application/commands";
import type { EntityMap, Task } from "@/lib/domain/contracts";
import type { RecurrenceRule } from "@/lib/domain/recurrence";
import { difficultyLabels, priorityLabels, statusLabels } from "@/lib/ui-workspace";
import { errorMessage } from "@/lib/ui-errors";
import { toggleMarkdownCheck } from "@/lib/markdown";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";
import { MarkdownPreview } from "./markdown-preview";
import { RecurrenceFields } from "./recurrence-fields";

type Props = {
  task: Task; tasks: Task[]; projects: EntityMap["project"][]; sections: EntityMap["section"][]; tags: EntityMap["tag"][]; stats: EntityMap["character_stat"][];
  commands: LocalCommands; busy: boolean; run: <T>(command: () => Promise<T>) => Promise<T>; now: number;
  onClose: () => void; onRestoreFocus: () => void; onCreated: (task: Task) => void;
  storageIssue?: ReactNode;
  onWikiLink?: (target: string) => void;
};

export function TaskEditor({ task, tasks, projects, sections, tags, stats, commands, busy, run, now, onClose, onRestoreFocus, onCreated, storageIssue, onWikiLink }: Props) {
  const [edit, setEdit] = useState<{ expected: Task; draft: Task } | null>(null);
  // Keep pristine fields reactive; freeze the baseline only when the user edits.
  const expected = edit?.expected ?? task;
  const draft = edit?.draft ?? task;
  const [error, setError] = useState("");
  const [childTitle, setChildTitle] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const project = projects.find((item) => item.id === task.project_id);
  const readOnly = !!task.deleted_at || !!project?.archived_at;
  const dirty = JSON.stringify(draft) !== JSON.stringify(expected);
  const patch = (fields: Partial<Omit<Task, "recurrence">> & { recurrence?: RecurrenceRule | null }) => setEdit((current) => {
    const expected = current?.expected ?? task;
    const draft = { ...(current?.draft ?? task), ...fields } as Task;
    return JSON.stringify(draft) === JSON.stringify(expected) ? null : { expected, draft };
  });
  const activeProjects = projects.filter((item) => !item.archived_at && !item.deleted_at);
  const projectOptions = [{ value: "none", label: "Без проекта" }, ...activeProjects.map((item) => ({ value: item.id, label: item.title }))];
  if (draft.project_id && !activeProjects.some((item) => item.id === draft.project_id)) projectOptions.push({ value: draft.project_id, label: `${project?.title ?? "Проект"} (архив)` });

  async function act(action: () => Promise<unknown>, close = false) {
    try { setError(""); await run(action); if (close) onClose(); } catch (failure) { setError(errorMessage(failure)); }
  }
  function save() {
    if (busy || readOnly || !dirty) return;
    const editable = ["title", "description_md", "priority", "difficulty", "scheduled_date", "due_date", "due_at", "timezone", "tag_ids", "stat_id", "recurrence"] as const;
    const changed = Object.fromEntries(editable.filter((key) => JSON.stringify(draft[key]) !== JSON.stringify(expected[key])).map((key) => [key, draft[key]]));
    const moved = ["project_id", "section_id", "parent_task_id"].some((key) => draft[key as keyof Task] !== expected[key as keyof Task]);
    void act(async () => { await commands.saveTask(task.id, { expected, patch: changed, ...(moved ? { placement: { project_id: draft.project_id, section_id: draft.section_id, parent_task_id: draft.parent_task_id } } : {}), status: draft.status }); setEdit(null); }, !childTitle);
  }
  return <EditorDialog title={task.deleted_at ? "Удаленная задача" : "Задача"} description="Изменения сохраняются на устройстве. Награды не начисляются." dirty={dirty || !!childTitle} busy={busy} onClose={onClose} onRestoreFocus={onRestoreFocus} storageIssue={storageIssue}>
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(); }}>
      {error ? <p role="alert" className="border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
      {readOnly ? <p className="text-xs text-muted-foreground">{task.deleted_at ? "Задача удалена. История сохранена." : "Проект в архиве. Для редактирования восстановите проект или переместите задачу."}</p> : null}
      <fieldset disabled={busy || readOnly} className="space-y-4">
        <InputField label="Название задачи" value={draft.title} onChange={(event) => patch({ title: event.target.value })} maxLength={300} required />
        <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
          <SelectField label="Статус" value={draft.status} onChange={(value) => patch({ status: value as Task["status"] })} options={((task.recurrence ? task.status === "cancelled" ? [["cancelled", statusLabels.cancelled]] : [["open", statusLabels.open], ["cancelled", statusLabels.cancelled]] : Object.entries(statusLabels)) as Array<[Task["status"], string]>).map(([value, label]) => ({ value, label }))} />
          <SelectField label="Приоритет" value={draft.priority} onChange={(value) => patch({ priority: value as Task["priority"] })} options={Object.entries(priorityLabels).map(([value, label]) => ({ value, label }))} />
          <SelectField label="Сложность" value={draft.difficulty} onChange={(value) => patch({ difficulty: value as Task["difficulty"] })} options={Object.entries(difficultyLabels).map(([value, label]) => ({ value, label }))} />
          <SelectField label="Характеристика" value={draft.stat_id ?? "auto"} onChange={(value) => patch({ stat_id: value === "auto" ? null : value })} options={[{ value: "auto", label: "Авто (проект/тег/только XP)" }, ...stats.filter((stat) => !stat.deleted_at).map((stat) => ({ value: stat.id, label: `${stat.title} (${stat.key})` }))]} />
          <SelectField label="Проект" value={draft.project_id ?? "none"} onChange={(value) => patch({ project_id: value === "none" ? null : value, section_id: null, parent_task_id: null })} options={projectOptions} />
          <SelectField label="Раздел" value={draft.section_id ?? "none"} onChange={(value) => patch({ section_id: value === "none" ? null : value })} options={[{ value: "none", label: "Без раздела" }, ...sections.filter((item) => item.project_id === draft.project_id && !item.deleted_at).map((item) => ({ value: item.id, label: item.title }))]} />
          <SelectField label="Родительская задача" value={draft.parent_task_id ?? "none"} onChange={(value) => patch({ parent_task_id: value === "none" ? null : value })} options={[{ value: "none", label: "Корневая задача" }, ...tasks.filter((item) => item.id !== task.id && item.project_id === draft.project_id && !item.deleted_at).map((item) => ({ value: item.id, label: item.title }))]} />
        </div>
        <TextField label="Описание Markdown" value={draft.description_md} onChange={(event) => patch({ description_md: event.target.value })} maxLength={20000} rows={5} />
        <p className="text-[11px] text-muted-foreground">Чек-лист: - [ ] пункт. HTML и изображения не выполняются. Пункты не дают XP.</p>
        {draft.description_md ? <div className="rounded-sm border p-3"><MarkdownPreview source={draft.description_md} disabled={busy} onToggle={(line) => patch({ description_md: toggleMarkdownCheck(draft.description_md, line) })} onWikiLink={onWikiLink} /></div> : null}
        <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
          <InputField type="date" label="Запланировано на" value={draft.scheduled_date ?? ""} onChange={(event) => patch({ scheduled_date: event.target.value || null })} />
          <InputField label="Часовой пояс IANA" value={draft.timezone} onChange={(event) => patch({ timezone: event.target.value })} placeholder="Europe/Moscow" required />
          <InputField type="date" label="Дедлайн без времени" value={draft.due_date ?? ""} onChange={(event) => patch({ due_date: event.target.value || null, due_at: null })} />
          <InputField label="Точный дедлайн ISO с offset" value={draft.due_at ?? ""} onChange={(event) => patch({ due_at: event.target.value || null, due_date: null })} placeholder="2026-11-30T18:00:00+03:00" />
        </div>
        <RecurrenceFields value={draft.recurrence} onChange={(value) => patch({ recurrence: value })} timezone={draft.recurrence?.tzid ?? draft.timezone} nowMs={now} disabled={busy || readOnly} allowDisable={!task.recurrence} />
        {task.recurrence ? <p className="text-[11px] text-muted-foreground">Повторяющаяся задача — расписание, а не обычная задача. Отметка выполняется отдельно для каждого occurrence; отмена задачи останавливает будущие повторения.</p> : null}
        <fieldset className="space-y-2"><legend className="text-[11px] text-muted-foreground">Теги</legend><div className="flex flex-wrap gap-3">{tags.filter((tag) => !tag.deleted_at).map((tag) => <label key={tag.id} className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={draft.tag_ids.includes(tag.id)} onCheckedChange={(checked) => patch({ tag_ids: checked ? [...draft.tag_ids, tag.id] : draft.tag_ids.filter((id) => id !== tag.id) })} />{tag.title}</label>)}{!tags.length ? <span className="text-xs text-muted-foreground">Создайте теги через «Теги» или быстрый ввод.</span> : null}</div></fieldset>
      </fieldset>
      <div className="flex flex-wrap justify-end gap-2 border-t pt-3"><Button variant="outline" disabled={busy} onClick={onClose}>{dirty || childTitle ? "Отменить изменения" : "Закрыть"}</Button>{!readOnly ? <Button type="submit" disabled={busy || !dirty} className="max-sm:h-11">{busy ? "Сохранение…" : "Сохранить задачу"}</Button> : null}</div>
    </form>
    {!readOnly ? <form className="mt-4 space-y-2 border-t pt-4" onSubmit={(event) => { event.preventDefault(); void act(async () => { const child = await commands.createTask({ title: childTitle, parent_task_id: task.id, project_id: task.project_id, section_id: task.section_id, timezone: task.timezone }); setChildTitle(""); onCreated(child); }); }}><InputField label="Название подзадачи" value={childTitle} onChange={(event) => setChildTitle(event.target.value)} maxLength={300} disabled={busy || dirty} /><Button variant="outline" type="submit" disabled={busy || dirty || !childTitle.trim()} className="max-sm:h-11">Добавить подзадачу</Button>{dirty ? <p className="text-[11px] text-muted-foreground">Сначала сохраните изменения задачи.</p> : null}</form> : null}
    <div className="mt-4 border-t pt-3">
      {task.deleted_at ? <Button variant="outline" disabled={busy} onClick={() => void act(() => commands.restoreTask(task.id, { expected_deleted_at: task.deleted_at, tombstone_sync_version: task.sync_version }), true)}>Восстановить задачу</Button>
        : project?.archived_at ? <Button variant="outline" disabled={busy} onClick={() => void act(() => commands.moveTask(task.id, { project_id: null, section_id: null, parent_task_id: null }), true)}>Переместить в Инбокс</Button>
        : confirmDelete ? <div className="space-y-2"><p className="text-xs">Удалить задачу? История и очередь сохранятся. Дочерние задачи нужно сначала перенести.</p><Button variant="secondary" disabled={busy || dirty || !!childTitle} onClick={() => void act(() => commands.deleteTask(task.id), true)}>Подтвердить удаление</Button><Button variant="ghost" onClick={() => setConfirmDelete(false)}>Оставить задачу</Button></div>
        : <Button variant="ghost" disabled={busy || dirty || !!childTitle} onClick={() => setConfirmDelete(true)}>Удалить задачу</Button>}
    </div>
  </EditorDialog>;
}
