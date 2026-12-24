import type { HeatmapData } from "@/lib/analytics/heatmap";
import type { WeeklyReview } from "@/lib/analytics/weekly-review";

const LEVEL_CLASS = [
  "bg-[#16161a] border-[#2a2a30]",
  "bg-[#ff550033] border-[#ff550044]",
  "bg-[#ff550066] border-[#ff550077]",
  "bg-[#ff5500aa] border-[#ff5500bb]",
  "bg-[#ff5500] border-[#ff7a33]",
];

export function AnalyticsView({ heatmap, weekly, showRpg }: { heatmap: HeatmapData; weekly: WeeklyReview; showRpg: boolean }) {
  return <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6" tabIndex={0} aria-label="Графики активности">
    <div className="ql-glass mb-4 flex flex-wrap gap-4 rounded-sm border p-3 font-mono text-xs">
      <span>Завершений: <strong>{heatmap.total}</strong></span>
      <span>Активных дней: <strong>{heatmap.activeDays}</strong></span>
      <span>Текущая серия: <strong>{heatmap.currentStreak}</strong></span>
      <span>Лучшая серия: <strong>{heatmap.bestStreak}</strong></span>
    </div>
    <section aria-label="Тепловая карта завершений" className="mb-5">
      <div className="mb-2 flex items-center justify-between"><h2 className="text-xs font-medium">Активность · 26 недель</h2><span className="font-mono text-[10px] text-muted-foreground">меньше → больше</span></div>
      <div className="overflow-x-auto pb-2" tabIndex={0}>
        <div className="inline-grid grid-flow-col grid-rows-7 gap-1" role="img" aria-label={`Тепловая карта: ${heatmap.total} завершений за ${heatmap.weeks.length} недель, текущая серия ${heatmap.currentStreak} дней`}>
          {heatmap.weeks.map((week, wi) => <div key={wi} className="flex flex-col gap-1">{week.map((day) => <span key={day.day} title={`${day.day}: ${day.count}`} className={`size-3.5 rounded-sm border sm:size-4 ${LEVEL_CLASS[day.intensity]}`} />)}</div>)}
        </div>
      </div>
    </section>
    <section aria-label="Привычки" className="mb-5">
      <h2 className="mb-2 text-xs font-medium">По привычкам</h2>
      {heatmap.perHabit.length ? <ul className="divide-y rounded-sm border">{heatmap.perHabit.map((habit) => <li key={habit.habitId} className="flex items-center gap-3 px-3 py-2 text-xs"><span className="min-w-0 flex-1 truncate">{habit.title}</span><span className="font-mono text-[11px] text-muted-foreground">{habit.completedDays} дней</span><span className="font-mono text-[11px] text-primary">серия {habit.currentStreak}</span></li>)}</ul>
        : <p className="border-b px-2 py-3 text-[11px] text-muted-foreground">Отметок привычек пока нет. Отметьте выполнение в «Привычках» — график обновится автоматически.</p>}
    </section>
    <section aria-label="Недельный обзор" className="rounded-sm border p-3">
      <h2 className="mb-2 text-xs font-medium">Недельный обзор · {weekly.weekStart} — {weekly.weekEnd}</h2>
      <p className="text-[11px] text-muted-foreground">Завершено задач: {weekly.completions} · отметок привычек: {weekly.habitsCompleted} · заморожено щитом: {weekly.habitsFrozen} · открытых задач: {weekly.openCount}{showRpg ? " · XP/Gold читаются только из подтверждённого ledger" : ""}</p>
      {weekly.topDays.length ? <ul className="mt-2 flex flex-wrap gap-2 font-mono text-[10px]">{weekly.topDays.map((d) => <li key={d.day} className="rounded-sm border px-2 py-1">{d.day}: {d.count}</li>)}</ul> : null}
    </section>
  </div>;
}
