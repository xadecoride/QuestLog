import type { Task } from "@/lib/domain/contracts";

/** Compact Android/PWA home-screen widget route (?widget=today). Read-mostly:
 *  shows 3 nearest open tasks and a direct toggle link back into the app. */
export function TodayWidget({ tasks, now, onOpen }: { tasks: Task[]; now: number; onOpen: () => void }) {
  const today = new Date(now).toISOString().slice(0, 10);
  const items = tasks
    .filter((task) => !task.deleted_at && task.status === "open" && !task.recurrence && (!task.scheduled_date || task.scheduled_date <= today))
    .slice(0, 3);
  return <main className="vault-safe-area flex h-[calc(100dvh*var(--ql-zoom-inv,1))] flex-col p-3">
    <div className="ql-glass rounded-sm border p-3">
      <div className="flex items-center gap-2"><span className="size-2 rotate-45 bg-primary" aria-hidden="true" /><span className="text-sm font-semibold">QuestLog · Сегодня</span></div>
      {items.length ? <ul className="mt-3 space-y-2">{items.map((task) => <li key={task.id} className="truncate text-[13px]">□ {task.title}</li>)}</ul>
        : <p className="mt-3 text-[11px] text-muted-foreground">Открытых задач на сегодня нет.</p>}
      <button type="button" onClick={onOpen} className="mt-3 min-h-11 w-full rounded-sm border border-primary/60 text-center text-xs text-primary">Открыть QuestLog</button>
    </div>
  </main>;
}
