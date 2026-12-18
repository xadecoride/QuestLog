import { lazy, Suspense, useEffect, useState } from "react";
import type { LocalIdentity } from "@/lib/domain/contracts";
import type { WorkspaceDatabase } from "@/lib/db/database";
import { exportLocalBackup, restoreLocalBackup, selectLocalIdentity } from "@/lib/application/backup";
import { parseBackup, serializeBackup } from "@/lib/backup/client";
import { MAX_BACKUP_BYTES, type LocalBackup } from "@/lib/backup/format";
import { EditorDialog } from "./ui/editor-dialog";
import { Button } from "./ui/button";
import { legacyHttpSyncEnabled } from "@/config/features";

const AuthPanel = lazy(() => import("./auth-panel").then((m) => ({ default: m.AuthPanel })));
const SyncPanel = lazy(() => import("./sync-panel").then((m) => ({ default: m.SyncPanel })));
import type { SyncView } from "@/lib/sync/use-sync";

const VaultMigrationDialog = lazy(() => import("./vault-migration-dialog").then((module) => ({ default: module.VaultMigrationDialog })));

async function readStorage() {
  const [persisted, value] = await Promise.all([navigator.storage?.persisted?.(), navigator.storage?.estimate?.()]);
  return { persistence: persisted === undefined ? "API не поддерживается" : persisted ? "Защита предоставлена" : "Защита не предоставлена", estimate: value ? `Использовано ${((value.usage ?? 0) / 1024 / 1024).toFixed(1)} MiB из ${((value.quota ?? 0) / 1024 / 1024).toFixed(1)} MiB` : "" };
}

function activateUpdate(worker: ServiceWorker): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { window.clearTimeout(timeout); worker.removeEventListener("statechange", changed); };
    const changed = () => { if (worker.state === "activated") { cleanup(); resolve(); } else if (worker.state === "redundant") { cleanup(); reject(new Error("UPDATE_FAILED")); } };
    const timeout = window.setTimeout(() => { cleanup(); reject(new Error("UPDATE_FAILED")); }, 30_000);
    worker.addEventListener("statechange", changed); worker.postMessage("ACTIVATE_UPDATE"); changed();
  });
}

export function DataDialog({ db, identity, sync, busy, changed, offline, vaultName, onClose, onRestoreFocus }: {
  db: WorkspaceDatabase; identity: LocalIdentity; busy: boolean; changed: boolean; vaultName?: string;
  sync: SyncView;
  offline: { ready: boolean; waiting?: ServiceWorker; error: boolean; updateError: boolean }; onClose: () => void; onRestoreFocus: () => void;
}) {
  const [working, setWorking] = useState(false), [message, setMessage] = useState(""), [error, setError] = useState("");
  const [copy, setCopy] = useState<LocalBackup | null>(null), [restored, setRestored] = useState(false);
  const [persistence, setPersistence] = useState("Проверка…"), [estimate, setEstimate] = useState(""), [reloadConfirm, setReloadConfirm] = useState(false);
  const [rootDirty, setRootDirty] = useState(false), [rootBusy, setRootBusy] = useState(false), [syncBusy, setSyncBusy] = useState(false);
  const [vaultMigrationOpen, setVaultMigrationOpen] = useState(false);
  const blocked = busy || working || rootBusy || syncBusy || sync.running;
  async function storage() {
    try {
      const state = await readStorage(); setPersistence(state.persistence); setEstimate(state.estimate);
    } catch { setPersistence("Не удалось проверить хранилище"); }
  }
  useEffect(() => { let disposed = false; void readStorage().then((state) => { if (!disposed) { setPersistence(state.persistence); setEstimate(state.estimate); } }).catch(() => { if (!disposed) setPersistence("Не удалось проверить хранилище"); }); return () => { disposed = true; }; }, []);
  async function act(action: () => Promise<void>) {
    if (blocked) return;
    setWorking(true); setError(""); setMessage("");
    try { await action(); } catch (failure) { const code = failure instanceof Error ? failure.message : ""; setError(code === "BACKUP_CONFLICT" ? "В пространстве копии уже есть отличающиеся данные. Ничего не перезаписано." : code === "WORKSPACE_CHANGED" ? "Активное пространство изменено другой вкладкой. Перезагрузите страницу перед повтором." : "Операция не выполнена. Проверьте формат, лимит 25 MiB, доступ к хранилищу и повторите. Данные не очищались."); }
    finally { setWorking(false); }
  }
  return <EditorDialog title="Данные и офлайн" description="Локальное хранилище, резервная копия и версия приложения" dirty={rootDirty || !!copy && !restored} busy={blocked} onClose={onClose} onRestoreFocus={onRestoreFocus}>
    {vaultName ? <p role="status" className="border px-2 py-1.5 text-[11px] text-muted-foreground">Активен Vault Mode: папка <span className="font-mono">{vaultName}</span>. Задачи, привычки и RPG-статус читаются и пишутся в файлы этой папки; раздел «Локальный Vault» и JSON-копия ниже относятся к прежней браузерной базе.</p> : null}
    {legacyHttpSyncEnabled ? <>
      <Suspense fallback={null}><AuthPanel localWorkspaceId={identity.workspace_id} blocked={busy || working || syncBusy || sync.running} changed={changed} onDirty={setRootDirty} onBusy={setRootBusy} /></Suspense>
      <Suspense fallback={null}><SyncPanel db={db} identity={identity} sync={sync} blocked={busy || working || rootBusy || rootDirty} changed={changed} onBusy={setSyncBusy} /></Suspense>
    </> : null}
    <section className="space-y-3 border-b pb-4"><h2 className="text-sm">Локальный Vault (Markdown)</h2><p className="text-xs text-muted-foreground">Одноразовый перенос задач, истории и подтверждённой экономики в пустую папку с файлами <span className="font-mono">.md</span>. Исходная база только читается и остаётся на месте; ключ AI и очередь старой синхронизации не копируются.</p><Button variant="outline" disabled={blocked} onClick={() => setVaultMigrationOpen(true)}>Перенести в Vault…</Button></section>
    <section className="space-y-3 border-b pb-4"><h2 className="text-sm">Резервная копия</h2><p className="text-xs text-muted-foreground">Файл содержит задачи, историю и всю очередь изменений. Он не зашифрован: текст может содержать секреты. Храните копию приватно. Скачивание нужно завершить в браузере.</p>
      <Button variant="outline" disabled={blocked} onClick={() => void act(async () => {
        const json = await serializeBackup(await exportLocalBackup(db, identity)); const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
        const link = document.createElement("a"); link.href = url; link.download = `questlog-${new Date().toISOString().slice(0, 10)}.json`; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setMessage("Файл подготовлен. Убедитесь, что он сохранен вне браузера.");
      })}>Скачать JSON-копию</Button>
      <label className="block text-xs">Выбрать JSON-копию<input type="file" accept="application/json,.json" disabled={blocked || rootDirty || changed || restored} className="mt-2 block max-w-full text-xs file:mr-2 file:min-h-11 file:rounded-sm file:border file:bg-secondary file:px-3 file:text-foreground" onChange={(event) => {
        const file = event.target.files?.[0]; event.target.value = ""; setCopy(null);
        if (file) void act(async () => { if (file.size > MAX_BACKUP_BYTES) throw new Error("BACKUP_LIMIT"); setCopy(await parseBackup(await file.text())); });
      }} /></label>
      {copy ? <div className="space-y-2 border-t pt-3"><p className="text-xs">Копия от {copy.created_at.slice(0, 10)}: {copy.tables.tasks.length} задач, {copy.tables.activity_completions.length} завершений, {copy.tables.sync_queue.length} записей очереди.</p><p className="text-xs text-muted-foreground">Восстановить пространство копии и выбрать его активным? Непустые отличающиеся данные не заменяются. Текущее пространство не удаляется. Это не объединение и не синхронизация устройств.</p><Button disabled={blocked || rootDirty || changed || restored} onClick={() => void act(async () => { await restoreLocalBackup(copy, identity); setRestored(true); setMessage("Копия восстановлена. Перезагрузите страницу, чтобы открыть выбранное пространство."); })}>Подтвердить восстановление</Button>{restored ? <Button variant="outline" disabled={blocked || rootDirty} onClick={() => void act(async () => { await selectLocalIdentity(copy.identity, identity); setRestored(false); setCopy(null); setMessage("Исходное пространство снова выбрано. Восстановленная копия не удалена."); })}>Вернуть исходное пространство</Button> : null}</div> : null}
    </section>
    <section className="space-y-2 border-b py-4"><h2 className="text-sm">Хранилище браузера</h2><p className="text-xs" role="status">{persistence}</p><p className="font-mono text-[10px] text-muted-foreground">{estimate}</p><p className="text-xs text-muted-foreground">Защита от автоматической очистки зависит от браузера. Даже предоставленная защита не заменяет резервную копию.</p><Button variant="outline" disabled={blocked || !navigator.storage?.persist} onClick={() => void act(async () => { try { const granted = await navigator.storage.persist(); await storage(); setPersistence(granted ? "Защита предоставлена" : "Браузер отказал в защите; CRUD доступен"); } catch { setPersistence("Ошибка запроса защиты; повторите. CRUD доступен"); } })}>Запросить защиту хранения</Button><Button variant="ghost" disabled={blocked} onClick={() => void act(storage)}>Обновить оценку хранения</Button></section>
    <section className="space-y-2 py-4"><h2 className="text-sm">Офлайн-приложение</h2><p className="text-xs">{offline.error ? "Не удалось подготовить офлайн-версию. Попробуйте перезагрузить при доступной сети." : offline.ready ? "Оболочка сохранена для офлайн-перезагрузки." : "Офлайн-оболочка еще не готова (в dev она отключена)."}</p><p className="text-xs text-muted-foreground">API и задачи не кешируются в оболочке. Старые версии сохранены для открытых вкладок. Установка PWA и фоновые возможности зависят от браузера.</p>
      {offline.updateError ? <p role="alert" className="text-xs text-red-300">Обновление не установлено. Прежняя офлайн-версия сохранена. Повторите при доступной сети.</p> : null}
      {offline.waiting ? <Button variant="outline" disabled={blocked} onClick={() => void act(async () => { await activateUpdate(offline.waiting!); setMessage("Обновление активировано. Перезагрузка остается вашим решением."); })}>Установить обновление</Button> : null}
      <Button variant="outline" disabled={blocked || !!offline.waiting} onClick={() => setReloadConfirm(true)}>Перезагрузить приложение</Button>
      {reloadConfirm ? <div role="alert" className="space-y-2 border-t pt-2"><p className="text-xs">Несохраненные черновики редактора, быстрого ввода, AI и несохраненный корневой ключ исчезнут. Сохраненные данные, ключ и старое пространство останутся.</p><Button variant="secondary" disabled={blocked || !!offline.waiting} onClick={() => window.location.reload()}>Перезагрузить, потеряв черновики</Button><Button variant="ghost" disabled={blocked} onClick={() => setReloadConfirm(false)}>Остаться</Button></div> : null}
    </section>
    {message ? <p role="status" className="text-xs">{message}</p> : null}{error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
    {vaultMigrationOpen ? <Suspense fallback={<p role="status" className="text-xs">Загрузка мастера переноса…</p>}><VaultMigrationDialog db={db} busy={blocked} onClose={() => setVaultMigrationOpen(false)} onRestoreFocus={() => setVaultMigrationOpen(false)} /></Suspense> : null}
  </EditorDialog>;
}
