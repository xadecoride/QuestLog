import { useEffect, useState } from "react";
import { Check, Pause, Play, RotateCcw, X } from "lucide-react";
import { Button } from "./ui/button";
import type { Task } from "@/lib/domain/contracts";

/** Focus mode (ADR-036): one task, gentle timer, no RPG penalties or locks. */
export function FocusView({ tasks, initialTaskId, onComplete, onExit, disabled }: {
  tasks: Task[]; initialTaskId: string | null; onComplete: (task: Task) => void; onExit: () => void; disabled?: boolean;
}) {
  const candidates = tasks.filter((task) => !task.deleted_at && task.status === "open" && !task.recurrence);
  const active = candidates.find((task) => task.id === initialTaskId) ?? candidates[0] ?? null;
  const [seconds, setSeconds] = useState(25 * 60);
  const [running, setRunning] = useState(false);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setSeconds((value) => {
      if (value <= 1) { setRunning(false); return 0; }
      return value - 1;
    }), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return <div className="flex min-h-0 flex-1 flex-col items-start px-6 py-8" aria-label="Режим фокуса">
    <div className="flex w-full items-center gap-2"><span className="font-mono text-[11px] text-primary">◆ Фокус</span><Button variant="ghost" className="ml-auto" aria-label="Выйти из режима фокуса" onClick={onExit}><X /></Button></div>
    {active ? <>
      <h1 className="mt-8 max-w-2xl text-[28px] font-medium leading-tight tracking-[-0.04em]">{active.title}</h1>
      <p className="mt-2 text-xs text-muted-foreground">Одна задача на экране. Таймер не наказывает за перерыв и не меняет награды.</p>
      <div className="mt-8 flex flex-wrap items-center gap-3">
        <span className="font-mono text-4xl tabular-nums">{String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</span>
        <Button variant="outline" aria-label={running ? "Пауза" : "Запустить таймер"} onClick={() => setRunning((value) => !value)}>{running ? <Pause className="!size-3.5" /> : <Play className="!size-3.5" />}</Button>
        <Button variant="ghost" aria-label="Сбросить таймер" onClick={() => { setRunning(false); setSeconds(25 * 60); }}><RotateCcw className="!size-3.5" /></Button>
        <Button disabled={disabled} onClick={() => onComplete(active)}><Check className="!size-3.5" />Завершить задачу</Button>
      </div>
    </> : <p className="mt-8 text-sm text-muted-foreground">Нет открытых задач для фокуса.</p>}
  </div>;
}
