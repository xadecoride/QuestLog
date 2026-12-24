import type { ReactNode } from "react";
import { Checkbox } from "./ui/checkbox";
import { Button } from "./ui/button";
import { FileText } from "lucide-react";

export type OccurrenceRowProps = {
  title: string; meta: string; completed: boolean; disabled: boolean;
  reward?: { xp: number; gold: number; confirmed: boolean };
  hideReward?: boolean; feedbackEnabled?: boolean;
  tone?: "habit" | "task";
  onToggle: () => void; onOpen: () => void; extra?: ReactNode;
  register?: (node: HTMLLIElement | null) => void; selected?: boolean; onFocus?: () => void;
};

// Compact row for a scheduled occurrence (habit or recurring task). It is not
// a task entity: the checkbox records exactly one occurrence for its date.
export function OccurrenceRow({ title, meta, completed, disabled, reward, hideReward, feedbackEnabled, tone = "task", onToggle, onOpen, extra, register, selected, onFocus }: OccurrenceRowProps) {
  return <li ref={register} tabIndex={register ? selected ? 0 : -1 : undefined} className="quest-row outline-none" data-selected={selected} data-completed={completed} data-hide-reward={hideReward || undefined} data-occurrence={tone} aria-label={`${title}, ${meta}`} onFocus={(event) => { if (event.target === event.currentTarget) onFocus?.(); }}>
    <Checkbox checked={completed} disabled={disabled} aria-label={`${completed ? "Отметка уже сохранена" : "Отметить"}: ${title}`} onClick={(event) => event.stopPropagation()} onCheckedChange={() => onToggle()} />
    <div className="quest-title-cell flex min-w-0 items-center gap-1">
      <div className="min-w-0 flex-1"><button type="button" className="quest-title block min-h-6 w-full truncate text-left text-[14px] max-sm:min-h-11" title={`${title}\n${meta}`} onClick={(event) => { event.stopPropagation(); onOpen(); }}>{title}</button></div>
      {extra}
      <Button size="icon" variant="ghost" className="size-6 max-sm:size-11" aria-label={`Открыть: ${title}`} onClick={(event) => { event.stopPropagation(); onOpen(); }}><FileText className="!size-3 text-muted-foreground" /></Button>
    </div>
    <div className="quest-tags flex min-w-0 items-center gap-1 overflow-hidden font-mono text-[10px] text-muted-foreground" title={meta}><span className="truncate">{meta}</span></div>
    {hideReward || !reward ? null : <span key={completed && feedbackEnabled ? "done" : "idle"} className={`quest-reward whitespace-nowrap text-right font-mono text-[10px] tabular-nums text-muted-foreground${completed && feedbackEnabled ? " quest-reward-pulse" : ""}`} title={reward.confirmed ? "Начислено и подтверждено сервером для этой отметки." : completed ? "Начислено при отметке, без отдельного подтверждения. Сумма локальная — сервер подтвердит её в фоне." : "Награда начисляется сразу при отметке по rpg-v1."}>+{reward.xp} XP <span className="text-zinc-600">·</span> <span className="text-primary/90">{reward.gold} G</span>{reward.confirmed ? <span title="Подтверждено сервером"> ✓</span> : null}</span>}
  </li>;
}
