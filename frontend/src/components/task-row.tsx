import { useEffect, useRef, useState } from "react";
import { FileText, GripVertical } from "lucide-react";
import type { CSSProperties, ComponentProps } from "react";
import { Checkbox } from "./ui/checkbox";
import { Button } from "./ui/button";
import type { Task } from "@/lib/domain/contracts";
import { priorityLabels, statusLabels } from "@/lib/ui-workspace";
import { taskAward } from "@/lib/domain/task-award";
import { errorMessage } from "@/lib/ui-errors";

export type TaskRowProps = {
  task: Task; depth: number; tags: string[]; context: string; historyDate?: string;
  reward?: { xp: number; gold: number; confirmed: boolean; legacy: boolean };
  selected: boolean; editing: boolean; disabled: boolean; toggleDisabled?: boolean;
  hideReward?: boolean; feedbackEnabled?: boolean;
  register: (node: HTMLLIElement | null) => void;
  onFocus: (id: string) => void; onToggle: (id: string) => void; onDetails: (id: string) => void;
  onSave: (task: Task, title: string) => Promise<void>; onCancel: (id: string) => void;
  onMove?: (id: string) => void; draggable?: boolean; dragHandle?: ComponentProps<"button">; style?: CSSProperties;
};

function InlineTitle({ task, onSave, onCancel }: Pick<TaskRowProps, "task" | "onSave" | "onCancel">) {
  const [expected] = useState(task), [draft, setDraft] = useState(task.title), [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null), saving = useRef(false);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  async function save() {
    if (saving.current) return;
    saving.current = true;
    try { setError(""); await onSave(expected, draft.trim()); } catch (failure) { setError(errorMessage(failure)); input.current?.focus(); }
    finally { saving.current = false; }
  }
  return <div className="relative"><input ref={input} aria-label="Редактировать название задачи" aria-invalid={!!error} value={draft} maxLength={300} className="h-6 w-full rounded-sm border border-primary/60 bg-background px-1 text-[13px] outline-none max-sm:h-11" onClick={(event) => event.stopPropagation()} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); void save(); }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(task.id); }
  }} />{error ? <p role="alert" className="absolute left-0 top-full z-10 w-full min-w-48 border bg-popover p-2 text-xs text-red-300">{error}</p> : null}</div>;
}

export function TaskRow({ task, depth, tags, context, historyDate, reward, selected, editing, disabled, toggleDisabled, hideReward, feedbackEnabled, register, onFocus, onToggle, onDetails, onSave, onCancel, onMove, dragHandle, style }: TaskRowProps) {
  const completed = task.status === "completed";
  const award = reward ?? { ...taskAward(task.difficulty, task.priority, task.reward_mode, "normal", false), confirmed: false, legacy: false };
  return <li ref={register} style={style} tabIndex={selected ? 0 : -1} className="quest-row outline-none" data-selected={selected} data-completed={completed} data-hide-reward={hideReward || undefined} data-task-key={task.id} aria-label={`${task.title}, ${context}`} onClick={() => onFocus(task.id)} onFocus={(event) => { if (event.target === event.currentTarget) onFocus(task.id); }}>
    <Checkbox checked={completed} disabled={disabled || toggleDisabled} aria-label={`${task.recurrence ? "Повторяющаяся задача: отметка по occurrence" : completed || task.status === "cancelled" ? "Открыть снова" : "Выполнить"}: ${task.title}`} onClick={(event) => event.stopPropagation()} onCheckedChange={() => onToggle(task.id)} />
    <div className="quest-title-cell flex min-w-0 items-center gap-1" style={{ paddingLeft: depth * 14 }}>
      {depth > 0 ? <span className="shrink-0 text-muted-foreground" aria-hidden="true">↳</span> : null}
      <div className="min-w-0 flex-1">{editing ? <InlineTitle task={task} onSave={onSave} onCancel={onCancel} /> : <button type="button" className="quest-title block min-h-6 w-full truncate text-left text-[13px] max-sm:min-h-11" title={`${task.title}\n${context}`} onClick={(event) => { event.stopPropagation(); onDetails(task.id); }}>{task.title}</button>}</div>
      {historyDate ? <span className="shrink-0 font-mono text-[10px] text-muted-foreground" title={award.confirmed ? "Завершение подтверждено сервером" : "Локальная история, без серверного подтверждения"}>{award.confirmed ? "✓ " : ""}{task.deleted_at ? "Удалена" : statusLabels[task.status]}</span> : null}
      {onMove ? <Button {...dragHandle} type="button" data-keyboard-scope="native" size="icon" variant="ghost" className="size-6 max-sm:size-11" disabled={disabled || editing} aria-label={`Переместить: ${task.title}`} onClick={(event) => { event.stopPropagation(); onMove(task.id); }}><GripVertical className="!size-3 text-muted-foreground" /></Button> : null}
      <Button size="icon" variant="ghost" className="size-6 max-sm:size-11" aria-label={`Открыть детали: ${task.title}`} onClick={(event) => { event.stopPropagation(); onDetails(task.id); }}><FileText className="!size-3 text-muted-foreground" /></Button>
    </div>
    <div className="quest-tags flex min-w-0 items-center gap-1 overflow-hidden font-mono text-[10px] text-muted-foreground" title={context}>
      {historyDate ? <time className="shrink-0" dateTime={historyDate}>{historyDate.slice(0, 10)}</time> : null}
      {task.priority === "critical" || task.priority === "high" ? <span className="shrink-0">{priorityLabels[task.priority]}</span> : null}
      {tags.map((tag) => <span key={tag} className="shrink-0 rounded-sm border px-1 leading-4">#{tag}</span>)}
      {task.scheduled_date && !historyDate ? <span className="shrink-0">{task.scheduled_date}</span> : null}
      {!tags.length && !task.scheduled_date && !historyDate ? <span className="truncate">{context || "—"}</span> : null}
    </div>
    {hideReward ? null : <span key={completed && feedbackEnabled ? task.completed_at ?? "done" : "idle"} className={`quest-reward whitespace-nowrap text-right font-mono text-[10px] tabular-nums text-muted-foreground${completed && feedbackEnabled ? " quest-reward-pulse" : ""}`} title={award.confirmed ? "Начислено и подтверждено сервером. Повторное завершение не дает новой награды." : award.legacy ? "Старая история: награды задним числом не начисляются." : completed ? "Начислено при завершении, без отдельного подтверждения. Сумма локальная — сервер подтвердит её в фоне, при отклонении исчезнет." : "Награда начисляется сразу при завершении по rpg-v1."}>+{award.xp} XP <span className="text-zinc-600">·</span> <span className="text-primary/90">{award.gold} G</span>{award.confirmed ? <span title="Подтверждено сервером"> ✓</span> : null}</span>}
  </li>;
}
