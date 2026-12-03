import type { BackupTables, LocalBackup } from "./format";

function process<T>(action: "parse" | "serialize" | "validate" | "compare", value: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const timeout = window.setTimeout(() => { worker.terminate(); reject(new Error("BACKUP_TIMEOUT")); }, 30_000);
    const close = () => { window.clearTimeout(timeout); worker.terminate(); };
    worker.onmessage = (event: MessageEvent<{ ok: boolean; value: T; code: string }>) => { close(); if (event.data.ok) resolve(event.data.value); else reject(new Error(event.data.code)); };
    worker.onerror = () => { close(); reject(new Error("BACKUP_WORKER_ERROR")); };
    worker.postMessage({ action, value });
  });
}
export const parseBackup = (text: string) => process<LocalBackup>("parse", text);
export const serializeBackup = (backup: unknown) => process<string>("serialize", backup);
export const validateBackupCopy = (backup: unknown) => process<LocalBackup>("validate", backup);
export const equalBackupTables = (a: BackupTables, b: BackupTables) => process<boolean>("compare", [a, b]);
