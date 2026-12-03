import { useMemo, useState, type ReactNode } from "react";
import { Coins, Shield } from "lucide-react";
import type { LocalCommands } from "@/lib/application/commands";
import type { ActivityCompletion, EntityMap, HabitLog, InventoryPurchase, ScheduleRevision } from "@/lib/domain/contracts";
import { newId } from "@/lib/domain/ids";
import { comparePosition } from "@/lib/domain/position";
import { occurrencesOnLocalDay } from "@/lib/domain/recurrence-ui";
import { localDay } from "@/lib/domain/task-dates";
import { errorMessage } from "@/lib/ui-errors";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";

type CommonProps = { commands: LocalCommands; busy: boolean; run: <T>(command: () => Promise<T>) => Promise<T>; onClose: () => void; onRestoreFocus: () => void; storageIssue?: ReactNode };

type ShopProps = CommonProps & {
  rewards: EntityMap["reward"][];
  purchases: InventoryPurchase[];
  habits: EntityMap["habit"][];
  revisions: ScheduleRevision[];
  habitLogs: HabitLog[];
  authoritativeHabitLogs: HabitLog[];
  history: ActivityCompletion[];
  confirmedGold: number;
  pendingGold: number;
  projects: EntityMap["project"][];
  now: number;
};

type Draft = { title: string; price: string; kind: EntityMap["reward"]["kind"]; description: string; icon: string; enabled: boolean };

const kindLabels: Record<EntityMap["reward"]["kind"], string> = { real_world: "Награда", shield: "Щит" };
const statusLabels: Record<InventoryPurchase["status"], string> = { pending: "Ожидает", completed: "Подтверждено", rejected: "Отклонено" };

function draftOf(reward: EntityMap["reward"]): Draft {
  return { title: reward.title, price: String(reward.price_gold), kind: reward.kind, description: reward.description, icon: reward.icon, enabled: reward.enabled };
}

function RewardRow({ reward, draft, onChange, commands, busy, run, confirmedGold, referenced, purchases, onDirty, onError }: {
  reward: EntityMap["reward"]; draft: Draft; onChange: (next: Draft) => void; commands: LocalCommands; busy: boolean;
  run: <T>(command: () => Promise<T>) => Promise<T>; confirmedGold: number; referenced: boolean; purchases: InventoryPurchase[];
  onDirty: (dirty: boolean) => void; onError: (message: string) => void;
}) {
  const original = draftOf(reward);
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  const [confirmDelete, setConfirmDelete] = useState(false), [quantity, setQuantity] = useState("1"), [feedback, setFeedback] = useState("");
  const amount = Number(quantity);
  const total = Number.isSafeInteger(amount) && amount >= 1 && amount <= 100 ? reward.price_gold * amount : NaN;
  const canBuy = !reward.deleted_at && reward.enabled && !busy && !dirty && Number.isSafeInteger(total) && confirmedGold >= total;
  async function act(command: () => Promise<unknown>, message?: string) {
    try { onError(""); await run(command); if (message) setFeedback(message); } catch (failure) { setFeedback(errorMessage(failure)); }
  }
  function save() {
    const price = Number(draft.price);
    onDirty(false);
    void act(() => commands.updateReward(reward.id, { title: draft.title.trim(), price_gold: price, kind: draft.kind, description: draft.description, icon: draft.icon, enabled: draft.enabled }), "Изменения награды сохранены.");
  }
  const summary = <>
    <span className="min-w-0 flex-1 truncate text-[13px]">{reward.title}</span>
    <span className="font-mono text-[10px] text-muted-foreground">{kindLabels[reward.kind]}</span>
    <span className="font-mono text-[11px] tabular-nums text-primary">{reward.price_gold} G</span>
    {reward.deleted_at ? <span className="text-[10px] text-red-300">удалена</span> : !reward.enabled ? <span className="text-[10px] text-muted-foreground">выключена</span> : null}
  </>;
  return <details className="group border-t first:border-t-0">
    <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 px-1 text-xs hover:bg-muted max-sm:min-h-11">{summary}</summary>
    <div className="space-y-3 px-1 pb-4 pt-1">
      {reward.deleted_at ? <p className="text-[11px] text-muted-foreground">Награда удалена. Покупки и история сохранены; верните ее, чтобы использовать снова.</p> : null}
      <fieldset disabled={busy || !!reward.deleted_at} className="space-y-3">
        <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
          <InputField label="Название" value={draft.title} onChange={(event) => { onChange({ ...draft, title: event.target.value }); onDirty(true); }} maxLength={300} required />
          <InputField label="Цена, G" type="number" min={1} step={1} value={draft.price} onChange={(event) => { onChange({ ...draft, price: event.target.value }); onDirty(true); }} required />
          <SelectField label="Тип" value={draft.kind} onChange={(value) => { onChange({ ...draft, kind: value as Draft["kind"] }); onDirty(true); }} options={Object.entries(kindLabels).map(([value, label]) => ({ value, label }))} />
          <InputField label="Иконка" value={draft.icon} onChange={(event) => { onChange({ ...draft, icon: event.target.value }); onDirty(true); }} maxLength={64} />
        </div>
        <TextField label="Описание" value={draft.description} onChange={(event) => { onChange({ ...draft, description: event.target.value }); onDirty(true); }} maxLength={2000} rows={2} />
        <label className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={draft.enabled} onCheckedChange={(checked) => { onChange({ ...draft, enabled: !!checked }); onDirty(true); }} />Доступна в магазине</label>
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy || !!reward.deleted_at || !dirty} onClick={save}>Сохранить награду</Button>
        {reward.deleted_at ? <Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy} onClick={() => void act(() => commands.restoreReward(reward.id, { expected_deleted_at: reward.deleted_at, tombstone_sync_version: reward.sync_version }), "Награда восстановлена.")}>Вернуть</Button>
          : referenced ? <><Button variant="ghost" size="sm" className="max-sm:h-11" disabled={busy || dirty} onClick={() => void act(() => commands.updateReward(reward.id, { enabled: false }), "Награда отключена; история покупок сохранена.")}>Отключить</Button><span className="text-[10px] text-muted-foreground">Есть покупки — удаление недоступно.</span></>
          : confirmDelete ? <><span className="text-[11px] text-muted-foreground">Удалить награду?</span><Button variant="secondary" size="sm" className="max-sm:h-11" disabled={busy || dirty} onClick={() => void act(() => commands.deleteReward(reward.id), "Награда удалена.")}>Подтвердить</Button><Button variant="ghost" size="sm" className="max-sm:h-11" onClick={() => setConfirmDelete(false)}>Отмена</Button></>
          : <Button variant="ghost" size="sm" className="max-sm:h-11" disabled={busy || dirty} onClick={() => setConfirmDelete(true)}>Удалить</Button>}
      </div>
      {!reward.deleted_at ? <div className="flex flex-wrap items-end gap-2 border-t pt-3">
        <label className="block space-y-1.5"><span className="block text-[11px] text-muted-foreground">Количество</span><input type="number" min={1} max={100} step={1} value={quantity} onChange={(event) => setQuantity(event.target.value)} className="h-9 w-24 rounded-sm border bg-background px-2 font-mono text-[12px] outline-none focus-visible:border-primary max-sm:h-11" /></label>
        <Button size="sm" className="h-9 max-sm:h-11" disabled={!canBuy} onClick={() => { const purchaseId = newId(); void act(() => commands.purchaseReward(reward.id, { purchase_id: purchaseId, quantity: amount }), "Покупка создана и ожидает подтверждения сервера. Золото спишется только после подтверждения."); }}>Купить</Button>
        <span className="pb-2 font-mono text-[10px] text-muted-foreground" aria-live="polite">{Number.isSafeInteger(total) ? `${total} G` : "—"} · подтверждено {confirmedGold} G</span>
      </div> : null}
      {feedback ? <p role="status" className="text-[11px] text-muted-foreground">{feedback}</p> : null}
      {purchases.some((purchase) => purchase.reward_id === reward.id) ? <p className="text-[10px] text-muted-foreground">Покупок по этой награде: {purchases.filter((purchase) => purchase.reward_id === reward.id).length}.</p> : null}
    </div>
  </details>;
}

function PurchaseList({ purchases, commands, busy, run }: { purchases: InventoryPurchase[]; commands: LocalCommands; busy: boolean; run: <T>(command: () => Promise<T>) => Promise<T> }) {
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [queued, setQueued] = useState<Set<string>>(new Set());
  if (!purchases.length) return <p className="text-xs text-muted-foreground">Покупок пока нет. Подтвержденное золото можно потратить на награду или щит.</p>;
  return <ul aria-label="История покупок" className="divide-y border-y">{purchases.map((purchase) => {
    const pending = purchase.status === "pending" || queued.has(purchase.id);
    const canRedeem = purchase.status === "completed" && purchase.reward_kind_snapshot === "real_world" && purchase.redeemed_at === null && !queued.has(purchase.id);
    return <li key={purchase.id} className="space-y-1.5 py-2">
      <div className="flex flex-wrap items-baseline gap-2 text-xs"><span className="min-w-0 flex-1 truncate">{purchase.reward_title_snapshot}</span><span className="font-mono text-[10px] text-muted-foreground">{purchase.quantity} × {purchase.unit_price_gold} G</span><span className="font-mono text-[11px] tabular-nums text-primary">{purchase.total_price_gold} G</span><span className={`font-mono text-[10px] ${purchase.status === "rejected" ? "text-red-300" : pending ? "text-muted-foreground" : "text-foreground"}`}>{statusLabels[purchase.status]}{purchase.status === "pending" ? " ≈" : purchase.status === "completed" ? " ✓" : ""}</span></div>
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground"><time dateTime={purchase.purchased_at}>{purchase.purchased_at.slice(0, 10)}</time><span>· {kindLabels[purchase.reward_kind_snapshot]}</span>{purchase.reward_kind_snapshot === "shield" && purchase.status === "completed" ? <span>· осталось {purchase.remaining_quantity} из {purchase.quantity}</span> : null}{purchase.redeemed_at ? <span>· использована {purchase.redeemed_at.slice(0, 10)}</span> : null}{pending ? <span>· золото не списано до подтверждения</span> : null}</div>
      {canRedeem ? <Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy} onClick={() => { setQueued((current) => new Set(current).add(purchase.id)); setFeedback((current) => ({ ...current, [purchase.id]: "Отметка отправлена; подтверждение появится после синхронизации." })); void run(() => commands.redeemPurchase(purchase.id)).catch((failure) => { setQueued((current) => { const next = new Set(current); next.delete(purchase.id); return next; }); setFeedback((current) => ({ ...current, [purchase.id]: errorMessage(failure) })); }); }}>Отметить использованной</Button> : null}
      {feedback[purchase.id] ? <p role="status" className="text-[10px] text-muted-foreground">{feedback[purchase.id]}</p> : null}
    </li>;
  })}</ul>;
}

type Missed = { habit: EntityMap["habit"]; key: string; scheduledAt: string };

function missedOccurrences(habits: EntityMap["habit"][], revisions: ScheduleRevision[], logs: HabitLog[], projects: EntityMap["project"][], now: number): Missed[] {
  const activeProjects = new Set(projects.filter((project) => !project.deleted_at && !project.archived_at).map((project) => project.id));
  const logged = new Set(logs.map((log) => `${log.habit_id}:${log.schedule_revision_id}:${log.occurrence_key}`));
  const result: Missed[] = [];
  for (const habit of habits) {
    if (habit.deleted_at || habit.archived_at || (habit.project_id && !activeProjects.has(habit.project_id))) continue;
    const revision = revisions.find((item) => item.id === habit.recurrence.schedule_revision_id);
    if (!revision) continue;
    for (let back = 0; back < 7; back++) {
      const day = localDay(now - back * 86_400_000, habit.recurrence.tzid);
      for (const occurrence of occurrencesOnLocalDay(habit.recurrence, day)) {
        if (Date.parse(occurrence.scheduled_at) >= now) continue;
        if (occurrence.occurrence_key < revision.effective_from || occurrence.occurrence_key.slice(0, 10) < habit.active_from) continue;
        if (logged.has(`${habit.id}:${habit.recurrence.schedule_revision_id}:${occurrence.occurrence_key}`)) continue;
        result.push({ habit, key: occurrence.occurrence_key, scheduledAt: occurrence.scheduled_at });
      }
    }
  }
  return result.sort((a, b) => b.key.localeCompare(a.key)).slice(0, 12);
}

function FreezeList({ habits, revisions, habitLogs, authoritativeHabitLogs, purchases, projects, commands, busy, run, now }: {
  habits: EntityMap["habit"][]; revisions: ScheduleRevision[]; habitLogs: HabitLog[]; authoritativeHabitLogs: HabitLog[];
  purchases: InventoryPurchase[]; projects: EntityMap["project"][]; commands: LocalCommands; busy: boolean;
  run: <T>(command: () => Promise<T>) => Promise<T>; now: number;
}) {
  const [purchaseId, setPurchaseId] = useState(""), [feedback, setFeedback] = useState("");
  const confirmedIds = useMemo(() => new Set(authoritativeHabitLogs.map((log) => log.id)), [authoritativeHabitLogs]);
  const reserved = useMemo(() => {
    const counts = new Map<string, number>();
    for (const log of habitLogs) if (log.status === "frozen" && log.shield_purchase_id && !confirmedIds.has(log.id)) counts.set(log.shield_purchase_id, (counts.get(log.shield_purchase_id) ?? 0) + 1);
    return counts;
  }, [habitLogs, confirmedIds]);
  const shields = purchases.filter((purchase) => purchase.status === "completed" && purchase.reward_kind_snapshot === "shield" && purchase.remaining_quantity - (reserved.get(purchase.id) ?? 0) > 0);
  const missed = useMemo(() => missedOccurrences(habits, revisions, habitLogs, projects, now), [habits, revisions, habitLogs, projects, now]);
  const selected = shields.find((purchase) => purchase.id === purchaseId) ?? shields[0];
  function freeze(item: Missed) {
    if (!selected) { setFeedback("Нет подтвержденного щита с остатком."); return; }
    void run(() => commands.freezeHabitOccurrence(item.habit.id, item.key, selected.id)).then(() => setFeedback(`Отметка ${item.key.slice(0, 10)} заморожена. Щит расходуется после подтверждения; XP и золото не начисляются.`)).catch((failure) => setFeedback(errorMessage(failure)));
  }
  return <div className="space-y-2">
    <p className="text-[11px] text-muted-foreground">Щит замораживает одну истёкшую отметку привычки. Серия сохраняется, но не растет; XP и золото не начисляются. Расход щита подтверждает сервер.</p>
    {shields.length ? <SelectField label="Щит для расхода" value={selected?.id ?? ""} onChange={setPurchaseId} options={shields.map((purchase) => ({ value: purchase.id, label: `${purchase.reward_title_snapshot} · осталось ${purchase.remaining_quantity - (reserved.get(purchase.id) ?? 0)}` }))} /> : <p className="text-xs text-muted-foreground">Нет подтвержденного щита с остатком. Купите щит и дождитесь подтверждения.</p>}
    {missed.length ? <ul aria-label="Пропущенные отметки привычек" className="divide-y border-y">{missed.map((item) => <li key={`${item.habit.id}:${item.key}`} className="flex flex-wrap items-center gap-2 py-2 text-xs"><span className="min-w-0 flex-1 truncate">{item.habit.title}</span><time dateTime={item.scheduledAt} className="font-mono text-[10px] text-muted-foreground">{item.key.slice(0, 10)} {item.key.slice(11, 16)}</time><Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy || !selected} onClick={() => freeze(item)}>Заморозить</Button></li>)}</ul>
      : <p className="text-xs text-muted-foreground">За последние 7 дней нет пропущенных отметок по текущему расписанию.</p>}
    {feedback ? <p role="status" className="text-[11px] text-muted-foreground">{feedback}</p> : null}
  </div>;
}

export function ShopDialog({ rewards, purchases, habits, revisions, habitLogs, authoritativeHabitLogs, history, confirmedGold, pendingGold, projects, commands, busy, run, onClose, onRestoreFocus, storageIssue, now }: ShopProps) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => Object.fromEntries(rewards.map((reward) => [reward.id, draftOf(reward)])));
  const [dirty, setDirty] = useState<Set<string>>(() => new Set());
  const [newDraft, setNewDraft] = useState<Draft>({ title: "", price: "30", kind: "real_world", description: "", icon: "", enabled: true });
  const [error, setError] = useState(""), [feedback, setFeedback] = useState("");
  const newDirty = newDraft.title.trim().length > 0 || newDraft.description.length > 0 || newDraft.icon.length > 0 || newDraft.price !== "30" || newDraft.kind !== "real_world" || !newDraft.enabled;
  const referenced = useMemo(() => new Set(purchases.filter((purchase) => purchase.status !== "rejected").map((purchase) => purchase.reward_id)), [purchases]);
  const ordered = [...rewards].sort((a, b) => Number(!!a.deleted_at) - Number(!!b.deleted_at) || comparePosition(a, b));
  async function create() {
    try {
      setError("");
      const reward = await run(() => commands.createReward({ title: newDraft.title.trim(), price_gold: Number(newDraft.price), kind: newDraft.kind, description: newDraft.description, icon: newDraft.icon, enabled: newDraft.enabled }));
      setDrafts((current) => ({ ...current, [reward.id]: draftOf(reward) }));
      setNewDraft({ title: "", price: "30", kind: "real_world", description: "", icon: "", enabled: true });
      setFeedback("Награда создана локально. Ее цена и название сохранятся в будущих покупках.");
    } catch (failure) { setError(errorMessage(failure)); }
  }
  return <EditorDialog title="Магазин" description="Покупки и расход щитов подтверждает сервер. Локальная строка ожидания не списывает подтвержденное золото." dirty={dirty.size > 0 || newDirty} busy={busy} onClose={onClose} onRestoreFocus={onRestoreFocus} storageIssue={storageIssue}>
    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3 font-mono text-[11px]"><span className="flex items-center gap-1.5 text-primary"><Coins className="size-3" aria-hidden="true" />{confirmedGold} G доступно к покупке</span><span className="text-muted-foreground">{pendingGold ? `+${pendingGold} G ждёт сервер · покупки только за подтвержденное золото` : "Покупки только за подтвержденное золото"}</span></div>
    <section aria-label="Награды" className="pt-4">
      <div className="mb-2 flex items-center justify-between"><h2 className="text-[11px] text-muted-foreground">Награды и щиты</h2><span className="font-mono text-[10px] text-muted-foreground">{rewards.filter((reward) => !reward.deleted_at).length}</span></div>
      {ordered.length ? ordered.map((reward) => <RewardRow key={reward.id} reward={reward} draft={drafts[reward.id] ?? draftOf(reward)} onChange={(next) => setDrafts((current) => ({ ...current, [reward.id]: next }))} commands={commands} busy={busy} run={run} confirmedGold={confirmedGold} referenced={referenced.has(reward.id) || purchases.some((purchase) => purchase.reward_id === reward.id)} purchases={purchases} onDirty={(value) => setDirty((current) => { const next = new Set(current); if (value) next.add(reward.id); else next.delete(reward.id); return next; })} onError={setError} />) : <p className="border-y py-3 text-xs text-muted-foreground">В магазине пока нет наград. Создайте награду или щит ниже.</p>}
      <form className="mt-4 space-y-3 border-t pt-3" onSubmit={(event) => { event.preventDefault(); if (busy || !newDraft.title.trim()) return; void create(); }}>
        <h2 className="text-[11px] text-muted-foreground">Новая награда</h2>
        <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
          <InputField label="Название" value={newDraft.title} onChange={(event) => setNewDraft({ ...newDraft, title: event.target.value })} maxLength={300} required disabled={busy} />
          <InputField label="Цена, G" type="number" min={1} step={1} value={newDraft.price} onChange={(event) => setNewDraft({ ...newDraft, price: event.target.value })} required disabled={busy} />
          <SelectField label="Тип" value={newDraft.kind} onChange={(value) => setNewDraft({ ...newDraft, kind: value as Draft["kind"] })} options={Object.entries(kindLabels).map(([value, label]) => ({ value, label }))} disabled={busy} />
          <InputField label="Иконка" value={newDraft.icon} onChange={(event) => setNewDraft({ ...newDraft, icon: event.target.value })} maxLength={64} disabled={busy} />
        </div>
        <TextField label="Описание" value={newDraft.description} onChange={(event) => setNewDraft({ ...newDraft, description: event.target.value })} maxLength={2000} rows={2} disabled={busy} />
        <Button type="submit" variant="outline" className="max-sm:h-11" disabled={busy || !newDraft.title.trim()}>Создать награду</Button>
      </form>
      {error ? <p role="alert" className="mt-2 border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
      {feedback ? <p role="status" className="mt-2 text-[11px] text-muted-foreground">{feedback}</p> : null}
    </section>
    <section aria-label="История покупок" className="mt-5 border-t pt-3">
      <h2 className="mb-2 text-[11px] text-muted-foreground">Покупки</h2>
      <PurchaseList purchases={purchases} commands={commands} busy={busy} run={run} />
    </section>
    <section aria-label="Щиты и заморозка привычек" className="mt-5 border-t pt-3">
      <h2 className="mb-2 flex items-center gap-1.5 text-[11px] text-muted-foreground"><Shield className="size-3" aria-hidden="true" />Щиты</h2>
      <FreezeList habits={habits} revisions={revisions} habitLogs={habitLogs} authoritativeHabitLogs={authoritativeHabitLogs} purchases={purchases} projects={projects} commands={commands} busy={busy} run={run} now={now} />
    </section>
    <p className="mt-4 border-t pt-2 font-mono text-[10px] text-muted-foreground">Покупка: ожидание → подтверждение сервером. Отклоненная покупка сохраняется в истории и не возвращает щит автоматически. История {history.length} завершений не пересчитывается.</p>
  </EditorDialog>;
}
