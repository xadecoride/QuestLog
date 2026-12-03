import { useCallback, useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import type { WorkspaceDatabase } from "../db/database";
import type { LocalIdentity } from "../domain/contracts";
import { retryDependencies, runSync, syncSummary } from "./client";

export function useSync(db: WorkspaceDatabase, identity: LocalIdentity, unavailable: boolean, automaticSuspended = false) {
  const summary = useLiveQuery(async () => {
    try { return { value: await syncSummary(db), error: false }; }
    catch { return { value: null, error: true }; }
  }, [db]);
  const [running, setRunning] = useState(false), [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const enabled = !!summary?.value?.control?.enabled;
  const synchronize = useCallback(async (manual = false) => {
    if (unavailable || active.current || !navigator.onLine) return;
    const controller = new AbortController(); active.current = controller; setRunning(true); setError("");
    try { if (manual) await retryDependencies(db); await runSync(db, identity, controller.signal); }
    catch (failure) {
      const code = failure instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.message) ? failure.message : "SYNC_ERROR";
      if (code !== "SYNC_BUSY" && code !== "SYNC_PAUSED") setError(code);
    } finally { if (active.current === controller) { active.current = null; setRunning(false); } }
  }, [db, identity, unavailable]);
  useEffect(() => {
    if (!enabled || unavailable || automaticSuspended) return;
    const foreground = () => { if (document.visibilityState === "visible") void synchronize(); };
    const online = () => void synchronize();
    // Schedule the first network cycle; cleanup cancels StrictMode's discarded subscription.
    const initial = window.setTimeout(online, 0);
    window.addEventListener("online", online); document.addEventListener("visibilitychange", foreground);
    const timer = window.setInterval(foreground, 15_000);
    return () => { window.clearTimeout(initial); window.clearInterval(timer); window.removeEventListener("online", online); document.removeEventListener("visibilitychange", foreground); active.current?.abort(); };
  }, [enabled, unavailable, automaticSuspended, synchronize]);
  const label = summary?.error ? "Ошибка sync-хранилища" : !summary?.value?.control ? "Только на устройстве" : running ? "Синхронизация…"
    : !enabled ? "Синхронизация на паузе" : error || summary.value.control.last_error_code ? "Синхронизация требует внимания"
    : summary.value.pending ? `Не подтверждено: ${summary.value.pending}` : summary.value.meta.last_successful_sync_at ? "Изменения подтверждены" : "Ожидает синхронизации";
  return { summary: summary?.value, storageError: summary?.error ?? false, running, error, label, synchronize: () => synchronize(true), cancel: () => active.current?.abort() };
}
export type SyncView = ReturnType<typeof useSync>;
