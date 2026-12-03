import { useState } from "react";
import { Trash2 } from "lucide-react";
import type { LocalCommands } from "@/lib/application/commands";
import type { EntityMap } from "@/lib/domain/contracts";
import type { AiInboxResult } from "@/lib/ai/inbox";
import type { RecurrenceRule } from "@/lib/domain/recurrence";
import { newId } from "@/lib/domain/ids";
import {
  buildReviewModel, removeReviewDraft, reviewForecast, reviewSubtreeIds, reviewTaskRows,
  setReviewParent, updateReviewHabit, updateReviewTask,
  type AcceptAiDraftsResult, type ReviewModel,
} from "@/lib/ai/review";
import { difficultyLabels, priorityLabels } from "@/lib/ui-workspace";
import { errorMessage } from "@/lib/ui-errors";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";
import { RecurrenceFields } from "./recurrence-fields";

type Props = {
  result: AiInboxResult;
  projects: EntityMap["project"][];
  sections: EntityMap["section"][];
  tags: EntityMap["tag"][];
  commands: LocalCommands;
  busy: boolean;
  run: <T>(command: () => Promise<T>) => Promise<T>;
  showRpg: boolean;
  now: number;
  onClose: () => void;
  onRestoreFocus: () => void;
  onAccepted: (created: AcceptAiDraftsResult) => void;
};

const AI_REVIEW_NOTE = "Проверьте черновики до сохранения. Пока вы не нажали «Создать задачи», в списке задач ничего не появляется.";

/**
 * Review/Accept (CLAUDE.md §5.11 / ADR-032). The editable model lives only in
 * this component's state: it is never written to Dexie, the outbox or the
 * device-local draft DB. Accept calls the existing command pipeline in one
 * transaction; the parsed answer itself was validated by 4.1.07.
 */
export function AiReviewDialog({ result, projects, sections, tags, commands, busy, run, showRpg, now, onClose, onRestoreFocus, onAccepted }: Props) {
  const [model, setModel] = useState<ReviewModel>(() => buildReviewModel(result.drafts));
  const [origin] = useState(() => JSON.stringify(buildReviewModel(result.drafts)));
  const [acceptanceId] = useState(() => newId());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [accepting, setAccepting] = useState(false);
  const [accepted, setAccepted] = useState<AcceptAiDraftsResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; removed: number } | null>(null);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const locale = typeof navigator !== "undefined" && navigator.language ? navigator.language : "ru-RU";
  const nowIso = new Date(now).toISOString();
  const draftCount = model.tasks.length + model.habits.length;
  const dirty = !accepted && JSON.stringify(model) !== origin;

  function edit(next: () => ReviewModel) {
    try { setError(""); setNotice(""); setModel(next()); }
    catch (failure) { setError(errorMessage(failure)); }
  }

  function requestRemove(draftId: string) {
    const habit = model.habits.some((item) => item.draft_id === draftId);
    const removed = habit ? 1 : reviewSubtreeIds(model, draftId).size;
    if (removed > 1) { setConfirmDelete({ id: draftId, removed }); return; }
    applyRemove(draftId);
  }

  function applyRemove(draftId: string) {
    try {
      const removed = removeReviewDraft(model, draftId);
      setModel(removed.model);
      setConfirmDelete(null);
      setError("");
      setNotice(removed.removed > 1 ? `Удалено черновиков: ${removed.removed}.` : "Черновик удален из проверки.");
    } catch (failure) { setError(errorMessage(failure)); }
  }

  async function accept() {
    if (busy || accepting || draftCount === 0) return;
    setAccepting(true); setError(""); setNotice("");
    try {
      const created = await run(() => commands.acceptAiDrafts({ model, acceptance_id: acceptanceId, timezone, locale }));
      setAccepted(created);
      onAccepted(created);
    } catch (failure) {
      // The transaction rolled back: Review stays open with the edited tree.
      setError(errorMessage(failure));
    } finally { setAccepting(false); }
  }

  const activeProjects = projects.filter((project) => !project.deleted_at && !project.archived_at);
  const projectOptions = [{ value: "none", label: "Без проекта" }, ...activeProjects.map((project) => ({ value: project.id, label: project.title }))];
  const activeTags = tags.filter((tag) => !tag.deleted_at);
  const timezones = [timezone, ...model.tasks.map((task) => task.timezone), ...model.habits.map((habit) => habit.recurrence.tzid)];

  return <EditorDialog title="Проверка AI-черновиков" description={AI_REVIEW_NOTE} dirty={dirty} busy={busy || accepting} onClose={onClose} onRestoreFocus={onRestoreFocus}>
    <div className="space-y-4">
      {accepted ? <section aria-label="Черновики приняты" className="space-y-3">
        <p role="status" className="border border-primary/40 p-3 text-xs">Создано задач: {accepted.tasks.length}, привычек: {accepted.habits.length}. Записи сохранены на устройстве и поставлены в очередь синхронизации; награды не начислялись.</p>
        <p className="text-[11px] text-muted-foreground">Текст AI-инбокса остался на этом устройстве. Удалить его можно вручную в поле ввода.</p>
        <Button onClick={onClose} className="max-sm:h-11">Готово</Button>
      </section> : <>
        {error ? <p role="alert" className="border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
        {notice ? <p role="status" className="border p-2 text-xs text-muted-foreground">{notice}</p> : null}
        {model.warnings.length ? <section aria-label="Предупреждения модели" className="border p-3">
          <h2 className="mb-1 text-[11px] text-muted-foreground">Предупреждения модели</h2>
          <ul className="list-inside list-disc space-y-1 text-xs">{model.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul>
        </section> : null}

        <section aria-label="Задачи из AI-инбокса" className="space-y-3">
          <h2 className="font-mono text-[11px] text-muted-foreground">Задачи · {model.tasks.length}</h2>
          {reviewTaskRows(model).map((row, index) => {
            const draft = row.draft;
            const forecast = reviewForecast(model, draft.draft_id, nowIso);
            const subtree = reviewSubtreeIds(model, draft.draft_id);
            const projectSections = sections.filter((section) => !section.deleted_at && section.project_id === draft.project_id);
            const parentOptions = [{ value: "none", label: "Без родителя" }, ...model.tasks.filter((item) => item.draft_id !== draft.draft_id && item.project_id === draft.project_id && !subtree.has(item.draft_id)).map((item) => ({ value: item.draft_id, label: item.title }))];
            return <article key={draft.draft_id} aria-label={`Задача ${index + 1}`} className="space-y-3 rounded-sm border p-3" style={row.depth > 1 ? { marginLeft: `${(row.depth - 1) * 12}px` } : undefined}>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1"><InputField label={`Название задачи ${index + 1}`} value={draft.title} onChange={(event) => edit(() => updateReviewTask(model, draft.draft_id, { title: event.target.value }, sections))} maxLength={300} required /></div>
                <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label={`Удалить задачу ${index + 1}`} disabled={busy || accepting} onClick={() => requestRemove(draft.draft_id)}><Trash2 /></Button>
              </div>
              {confirmDelete?.id === draft.draft_id ? <p role="alert" className="border border-red-400/40 p-2 text-xs">Вместе с этой задачей будет удалено дочерних черновиков: {confirmDelete.removed - 1}.<Button type="button" size="sm" variant="secondary" className="ml-2" onClick={() => applyRemove(draft.draft_id)}>Удалить поддерево</Button><Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => setConfirmDelete(null)}>Отмена</Button></p> : null}
              <div className="grid grid-cols-2 gap-3 max-[420px]:grid-cols-1">
                <SelectField label={`Проект задачи ${index + 1}`} value={draft.project_id ?? "none"} disabled={busy || accepting} onChange={(value) => edit(() => updateReviewTask(model, draft.draft_id, { project_id: value === "none" ? null : value }, sections))} options={projectOptions} />
                <SelectField label={`Раздел задачи ${index + 1}`} value={draft.section_id ?? "none"} disabled={busy || accepting || !draft.project_id} onChange={(value) => edit(() => updateReviewTask(model, draft.draft_id, { section_id: value === "none" ? null : value }, sections))} options={[{ value: "none", label: "Без раздела" }, ...projectSections.map((section) => ({ value: section.id, label: section.title }))]} />
                <SelectField label={`Родитель задачи ${index + 1}`} value={draft.parent_draft_id ?? "none"} disabled={busy || accepting} onChange={(value) => edit(() => setReviewParent(model, draft.draft_id, value === "none" ? null : value))} options={parentOptions} />
                <SelectField label={`Приоритет задачи ${index + 1}`} value={draft.priority} disabled={busy || accepting} onChange={(value) => edit(() => updateReviewTask(model, draft.draft_id, { priority: value as typeof draft.priority }, sections))} options={Object.entries(priorityLabels).map(([value, label]) => ({ value, label }))} />
                <SelectField label={`Сложность задачи ${index + 1}`} value={draft.difficulty} disabled={busy || accepting} onChange={(value) => edit(() => updateReviewTask(model, draft.draft_id, { difficulty: value as typeof draft.difficulty }, sections))} options={Object.entries(difficultyLabels).map(([value, label]) => ({ value, label }))} />
                <InputField label={`Часовой пояс задачи ${index + 1}`} value={draft.timezone} onChange={(event) => edit(() => updateReviewTask(model, draft.draft_id, { timezone: event.target.value }, sections))} list="review-timezones" />
              </div>
              <div className="grid grid-cols-2 gap-3 max-[420px]:grid-cols-1">
                <InputField type="date" label={`План задачи ${index + 1}`} value={draft.scheduled_date ?? ""} disabled={busy || accepting || draft.recurrence !== null} onChange={(event) => edit(() => updateReviewTask(model, draft.draft_id, { scheduled_date: event.target.value || null }, sections))} />
                <InputField type="date" label={`Дедлайн задачи ${index + 1}`} value={draft.due_date ?? ""} disabled={busy || accepting} onChange={(event) => edit(() => updateReviewTask(model, draft.draft_id, { due_date: event.target.value || null }, sections))} />
                <InputField label={`Точный дедлайн задачи ${index + 1}`} value={draft.due_at ?? ""} placeholder="2026-11-25T18:00:00+03:00" disabled={busy || accepting} onChange={(event) => edit(() => updateReviewTask(model, draft.draft_id, { due_at: event.target.value || null }, sections))} />
              </div>
              <TextField label={`Описание задачи ${index + 1}`} value={draft.description} onChange={(event) => edit(() => updateReviewTask(model, draft.draft_id, { description: event.target.value }, sections))} maxLength={20000} rows={2} />
              {activeTags.length ? <fieldset className="space-y-2"><legend className="text-[11px] text-muted-foreground">Теги задачи {index + 1}</legend><div className="flex flex-wrap gap-3">{activeTags.map((tag) => <label key={tag.id} className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={draft.tag_ids.includes(tag.id)} disabled={busy || accepting} onCheckedChange={(checked) => edit(() => updateReviewTask(model, draft.draft_id, { tag_ids: checked ? [...draft.tag_ids, tag.id] : draft.tag_ids.filter((id) => id !== tag.id) }, sections))} />{tag.title}</label>)}</div></fieldset> : null}
              <RecurrenceFields value={draft.recurrence} onChange={(value) => edit(() => updateReviewTask(model, draft.draft_id, { recurrence: value as RecurrenceRule | null, scheduled_date: null }, sections))} timezone={draft.timezone || timezone} nowMs={now} disabled={busy || accepting} />
              {showRpg && forecast ? <p className="font-mono text-[10px] text-muted-foreground">Прогноз: +{forecast.xp} XP · {forecast.gold} G{row.hasChildren ? " · группа без отдельной награды" : ""}</p> : null}
            </article>;
          })}
          {!model.tasks.length ? <p className="text-xs text-muted-foreground">Задач в ответе нет.</p> : null}
        </section>

        <section aria-label="Привычки из AI-инбокса" className="space-y-3">
          <h2 className="font-mono text-[11px] text-muted-foreground">Привычки · {model.habits.length}</h2>
          {model.habits.map((draft, index) => {
            const forecast = reviewForecast(model, draft.draft_id, nowIso);
            return <article key={draft.draft_id} aria-label={`Привычка ${index + 1}`} className="space-y-3 rounded-sm border p-3">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1"><InputField label={`Название привычки ${index + 1}`} value={draft.title} onChange={(event) => edit(() => updateReviewHabit(model, draft.draft_id, { title: event.target.value }))} maxLength={300} required /></div>
                <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label={`Удалить привычку ${index + 1}`} disabled={busy || accepting} onClick={() => requestRemove(draft.draft_id)}><Trash2 /></Button>
              </div>
              <div className="grid grid-cols-2 gap-3 max-[420px]:grid-cols-1">
                <SelectField label={`Проект привычки ${index + 1}`} value={draft.project_id ?? "none"} disabled={busy || accepting} onChange={(value) => edit(() => updateReviewHabit(model, draft.draft_id, { project_id: value === "none" ? null : value }))} options={projectOptions} />
                <SelectField label={`Сложность привычки ${index + 1}`} value={draft.difficulty} disabled={busy || accepting} onChange={(value) => edit(() => updateReviewHabit(model, draft.draft_id, { difficulty: value as typeof draft.difficulty }))} options={Object.entries(difficultyLabels).map(([value, label]) => ({ value, label }))} />
              </div>
              <TextField label={`Описание привычки ${index + 1}`} value={draft.description} onChange={(event) => edit(() => updateReviewHabit(model, draft.draft_id, { description: event.target.value }))} maxLength={20000} rows={2} />
              {activeTags.length ? <fieldset className="space-y-2"><legend className="text-[11px] text-muted-foreground">Теги привычки {index + 1}</legend><div className="flex flex-wrap gap-3">{activeTags.map((tag) => <label key={tag.id} className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={draft.tag_ids.includes(tag.id)} disabled={busy || accepting} onCheckedChange={(checked) => edit(() => updateReviewHabit(model, draft.draft_id, { tag_ids: checked ? [...draft.tag_ids, tag.id] : draft.tag_ids.filter((id) => id !== tag.id) }))} />{tag.title}</label>)}</div></fieldset> : null}
              <RecurrenceFields value={draft.recurrence} onChange={(value) => value && edit(() => updateReviewHabit(model, draft.draft_id, { recurrence: value }))} timezone={draft.recurrence.tzid || timezone} nowMs={now} disabled={busy || accepting} allowDisable={false} />
              {showRpg && forecast ? <p className="font-mono text-[10px] text-muted-foreground">Прогноз: +{forecast.xp} XP · {forecast.gold} G · серия 1</p> : null}
            </article>;
          })}
          {!model.habits.length ? <p className="text-xs text-muted-foreground">Привычек в ответе нет.</p> : null}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <p className="text-[11px] text-muted-foreground">Черновиков: {draftCount}. Прогноз — не выплата; награда начисляется только после выполнения.</p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={busy || accepting} onClick={onClose} className="max-sm:h-11">{dirty ? "Отменить изменения" : "Закрыть"}</Button>
            <Button type="button" disabled={busy || accepting || draftCount === 0} onClick={() => void accept()} className="max-sm:h-11">{accepting ? "Создание…" : "Создать задачи"}</Button>
          </div>
        </div>
      </>}
    </div>
    <datalist id="review-timezones">{[...new Set(timezones)].map((zone) => <option key={zone} value={zone} />)}</datalist>
  </EditorDialog>;
}
