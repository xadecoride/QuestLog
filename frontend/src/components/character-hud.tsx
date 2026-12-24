import * as Progress from "@radix-ui/react-progress";
import { Info } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { useLevels } from "@/lib/rpg/use-levels";
import { addAwardTotal } from "@/lib/domain/task-award";
import type { EconomyView } from "@/lib/domain/economy-view";
import type { EntityMap } from "@/lib/domain/contracts";

type Props = {
  economy?: EconomyView;
  stats: EntityMap["character_stat"][];
  createDefaults: () => void;
  onOpen: () => void;
};

export function CharacterHud({ economy, stats, createDefaults, onOpen }: Props) {
  const active = stats.filter((stat) => !stat.deleted_at);
  const confirmedXp = economy?.confirmedXp ?? 0, confirmedGold = economy?.confirmedGold ?? 0;
  const pendingXp = economy?.pendingXp ?? 0, pendingGold = economy?.pendingGold ?? 0;
  // The HUD credits a completion immediately: level and wallet follow the
  // optimistic total (confirmed + awaiting server). Confirmed-only numbers stay
  // visible underneath so an abandoned/rejected command cannot look like a loss.
  const totalXp = economy?.totalXp ?? 0, totalGold = economy?.totalGold ?? 0;
  const pendingStat = economy?.pendingStatXp ?? {};
  const statTotals = active.map((stat) => ({ id: stat.id, total: addAwardTotal(stat.xp_total, pendingStat[stat.id] ?? 0) }));
  const { global, byId } = useLevels({ total: totalXp }, statTotals);
  const awaiting = pendingXp > 0 || pendingGold > 0;
  return (
    <section aria-label="Персонаж — уровень, опыт и характеристики" className="border-b bg-sidebar px-4 pb-4 pt-3">
      <div className="mb-3 flex items-center justify-between">
        <span className="flex items-center gap-2 text-[11px] text-muted-foreground"><span className="size-1.5 rotate-45 bg-primary" aria-hidden="true" />Персонаж</span>
        <Tooltip content="Награда начисляется сразу при завершении: уровень, XP и золото считаются по локальной сумме — уже подтвержденной сервером и ожидающей подтверждения. Если сервер отклонит команду, ожидающая часть исчезнет; подтвержденная сумма останется. XP характеристик — отдельная шкала, не валюта.">
          <button type="button" aria-label="О начислении опыта и золота" className="flex items-center gap-1 font-mono text-[9px] text-muted-foreground max-sm:min-h-11"><span>XP / G</span><Info className="size-2.5" /></button>
        </Tooltip>
      </div>
      <button type="button" onClick={onOpen} className="block w-full text-left" aria-label="Открыть персонажа и настройки RPG">
        <div className="mb-2 flex items-end justify-between gap-2 font-mono tabular-nums">
          <div className="flex items-baseline gap-2"><span className="text-[10px] text-muted-foreground">LVL</span><span className="text-2xl leading-none tracking-tight">{global ? String(global.level).padStart(2, "0") : "—"}</span></div>
          <span className="text-base text-primary" aria-label={`Золото: ${totalGold}`}>{totalGold} <span className="text-[10px]">G</span></span>
        </div>
        <Progress.Root aria-label="Опыт персонажа" value={global?.progress ?? 0} max={global?.required ?? 100} className="h-[3px] overflow-hidden bg-zinc-800">
          <Progress.Indicator className="h-full bg-primary" style={{ width: global ? `${Math.min(100, (global.progress / global.required) * 100)}%` : "0%" }} />
        </Progress.Root>
        <div className="mt-1.5 flex justify-between gap-2 font-mono text-[10px] text-muted-foreground"><span>XP</span><span aria-label={`Опыт: ${totalXp}`}>{totalXp} / {global?.required ?? "…"}</span></div>
      </button>
      <div className="mb-3 mt-1.5 flex flex-wrap justify-between gap-1 font-mono text-[9px] text-muted-foreground" aria-label={`Подтверждено сервером: ${confirmedXp} XP, ${confirmedGold} G`}>
        <span>✓ подтверждено</span>
        <span>{confirmedXp} XP · {confirmedGold} G{awaiting ? <span aria-label={`Ожидает подтверждения: ${pendingXp} XP, ${pendingGold} G`}> · ждёт {pendingXp} XP · {pendingGold} G</span> : null}</span>
      </div>
      {active.length ? (
        <div className="grid gap-1 font-mono text-[10px] tabular-nums">
          {active.map((stat) => {
            const level = byId.get(stat.id);
            const pending = pendingStat[stat.id] ?? 0;
            return (
              <div key={stat.id} className="flex items-center justify-between gap-2" title={`${stat.title}: ${stat.xp_total + pending} XP (подтверждено ${stat.xp_total}${pending ? `, ожидает ${pending}` : ""})`}>
                <span className="truncate text-muted-foreground" aria-hidden="true">{stat.key.toUpperCase()}</span>
                <span className="text-foreground">{level ? level.level : "—"}</span>
                {pending ? <span className="text-muted-foreground">+{pending}</span> : null}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-[10px] text-muted-foreground">Характеристики не созданы.</p>
          <Button variant="outline" className="h-auto min-h-7 w-full whitespace-normal px-2 py-1 text-[10px] leading-tight max-sm:min-h-11" onClick={createDefaults}>Создать рекомендуемые характеристики</Button>
        </div>
      )}
    </section>
  );
}
