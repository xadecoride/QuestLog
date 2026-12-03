import { useState } from "react";
import type { WorkspaceDatabase } from "@/lib/db/database";
import type { LocalIdentity } from "@/lib/domain/contracts";
import { readRoot } from "@/lib/auth/credentials";
import { bindSync, pauseSync } from "@/lib/sync/client";
import type { SyncView } from "@/lib/sync/use-sync";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";

const messages: Record<string, string> = {
  ROOT_REQUIRED: "Сначала сохраните корневой ключ выше. Для другого устройства импортируйте тот же ключ.",
  ROOT_STORAGE_ERROR: "Ключ недоступен. Повторите чтение ключа выше; задачи не удалены.",
  LOCKS_UNSUPPORTED: "Браузер не поддерживает Web Locks. Синхронизация отключена: безопасного режима для нескольких вкладок нет.",
  SYNC_CONFLICT: "Конкурентные изменения нарушают связи или дерево. Pull откатан, локальные правки и очередь сохранены. Скачайте JSON-копию; автоматического удаления конфликтующих правок нет.",
  FULL_RESYNC_REQUIRED: "Нужен полный снимок сервера. Локальная очередь и история сохраняются.",
  UNAUTHORIZED: "Сервер отклонил ключ. Проверьте доступ выше; ключ и локальные данные сохранены.",
  RATE_LIMITED: "Сервер ограничил частоту запросов. Подождите минуту и повторите.",
  WORKSPACE_CHANGED: "Активное пространство изменилось. Синхронизация остановлена; откройте его явной перезагрузкой.",
  NETWORK_ERROR: "Сеть недоступна. Локальные изменения сохранены; повтор использует те же IDs.",
  TIMEOUT: "Сервер не ответил вовремя. Команды сохранены для безопасного повтора.",
  CANCELLED: "Отправка отменена. Сервер мог уже принять команду; повтор не создаст второй эффект.",
};
export function SyncPanel({ db, identity, sync, blocked, changed, onBusy }: {
  db: WorkspaceDatabase; identity: LocalIdentity; sync: SyncView; blocked: boolean; changed: boolean; onBusy: (value: boolean) => void;
}) {
  const [consent, setConsent] = useState(false), [working, setWorking] = useState(false), [error, setError] = useState("");
  async function act(action: () => Promise<void>) {
    if (blocked || working || changed) return;
    setWorking(true); onBusy(true); setError("");
    try { await action(); } catch (failure) { setError(failure instanceof Error ? failure.message : "SYNC_ERROR"); }
    finally { setWorking(false); onBusy(false); }
  }
  const control = sync.summary?.control, code = error || sync.error || control?.last_error_code;
  return <section className="space-y-3 border-b py-4" aria-label="Синхронизация"><h2 className="text-sm">Синхронизация</h2>
    <p className="text-xs" role="status">{sync.label}</p>
    <p className="text-xs text-muted-foreground">Проекты, разделы, задачи и теги передаются вашему серверу без E2EE. Новые завершения и история подтверждаются вместе с XP и Gold. Повторное завершение не дает новой награды; старая локальная история не оплачивается задним числом и ее заблокированные команды сохраняются.</p>
    {!control?.enabled ? <><label className="flex min-h-11 items-center gap-2 text-xs"><Checkbox checked={consent} onCheckedChange={(value) => setConsent(value === true)} aria-label="Я разрешаю передачу текста задач моему серверу без E2EE" /><span>Разрешить передачу текста моему серверу без E2EE</span></label><Button variant="outline" disabled={!consent || blocked || changed || working || sync.running || sync.storageError || !navigator.locks} onClick={() => void act(async () => {
      const root = await readRoot(identity.workspace_id); if (!root) throw new Error("ROOT_REQUIRED"); await bindSync(db, identity, root.workspace_id); await sync.synchronize();
    })}>{control ? "Возобновить синхронизацию" : "Включить синхронизацию"}</Button></> : <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={blocked || working || changed || sync.running} onClick={() => void sync.synchronize()}>Синхронизировать сейчас</Button><Button variant="ghost" disabled={blocked || working || changed} onClick={() => { sync.cancel(); void act(() => pauseSync(db)); }}>Поставить синхронизацию на паузу</Button>{sync.running ? <Button variant="ghost" onClick={sync.cancel}>Отменить отправку</Button> : null}</div>}
    {!navigator.locks ? <p role="alert" className="text-xs text-red-300">{messages.LOCKS_UNSUPPORTED}</p> : null}
    {control ? <p className="font-mono text-[10px] text-muted-foreground">Cursor {sync.summary?.meta.last_pull_cursor} · не подтверждено {sync.summary?.pending ?? 0} · заблокировано {sync.summary?.blocked.length ?? 0}</p> : null}
    <p className="text-[11px] text-muted-foreground">Пока эта панель открыта, автоматическая отправка приостановлена. Кнопка «Синхронизировать сейчас» запускает её явно. Закройте панель для синхронизации при запуске, возвращении в приложение и восстановлении сети.</p>
    {sync.summary?.blocked.length ? <><p className="text-xs">Заблокированные операции не удалены. Новые правки получают новые IDs; terminal-команды повторно не отправляются.</p><ul className="max-h-36 overflow-y-auto border-y text-[10px]">{sync.summary.blocked.slice(0, 100).map((entry) => <li key={entry.id} className="border-b px-1 py-2"><span className="font-mono">{entry.operation} · {entry.last_error_code}</span><span className="block break-all text-muted-foreground">{entry.entity_id}</span></li>)}</ul></> : null}
    {code ? <p role="alert" className="text-xs text-red-300">{messages[code] ?? `Синхронизация не завершена (${code}). Проверьте доступ и повторите. Локальные данные и очередь сохранены.`}</p> : null}
  </section>;
}
