import { VaultError } from "../domain/errors";
import type { VaultFs } from "./fs";
import {
  BrowserFsaVaultFs, persistBrowserVaultHandle, pickVaultDirectoryHandle, restoreBrowserVaultFs,
} from "./fs-browser";
import { TauriNativeVaultFs, resolveTauriInvoke } from "./fs-tauri";

// Cross-platform vault folder picking (fix 2026-12-12): the browser File
// System Access picker does not exist in Tauri webviews (or Firefox), which
// previously made "create/open vault" silently fail with VAULT_NOT_OPEN.
// Order: browser FSA picker -> Tauri native dialog plugin -> give up with
// VAULT_NOT_OPEN. User cancellation resolves to `null` (silent no-op).

export interface PickedVaultFolder {
  fs: VaultFs;
  name: string;
  /** Absolute native folder path when picked through Tauri (needed by the Rust git2 bridge). */
  rootPath?: string;
}

export const VAULT_PICKED_EVENT = "questlog:vault-picked";

export function notifyVaultPicked(picked: PickedVaultFolder): void {
  globalThis.dispatchEvent?.(new CustomEvent(VAULT_PICKED_EVENT, { detail: picked }));
}

const TAURI_VAULT_PATH_KEY = "questlog:vaultPath";

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

async function pickViaTauriDialog(): Promise<PickedVaultFolder | null> {
  const invoke = resolveTauriInvoke();
  if (!invoke) return null;
  let dialog: typeof import("@tauri-apps/plugin-dialog");
  try {
    dialog = await import("@tauri-apps/plugin-dialog");
  } catch {
    return null;
  }
  const selected = await dialog.open({ directory: true, multiple: false });
  if (selected === null || selected === undefined) return null; // user cancelled
  const path = Array.isArray(selected) ? selected[0] : selected;
  if (typeof path !== "string" || path.length === 0) return null;
  try {
    globalThis.localStorage?.setItem(TAURI_VAULT_PATH_KEY, path);
  } catch { /* persistence is best-effort */ }
  return { fs: new TauriNativeVaultFs(path, { invoke }), name: baseName(path), rootPath: path };
}

export async function pickVaultFolder(): Promise<PickedVaultFolder | null> {
  if (typeof (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function") {
    try {
      const handle = await pickVaultDirectoryHandle();
      await persistBrowserVaultHandle(handle);
      return { fs: new BrowserFsaVaultFs(handle), name: handle.name || "Vault" };
    } catch (error) {
      if (errorName(error) === "AbortError") return null; // cancelled in the OS picker
      throw error;
    }
  }
  const viaTauri = await pickViaTauriDialog();
  if (viaTauri) return viaTauri;
  throw new VaultError("VAULT_NOT_OPEN");
}

export async function restoreVaultFolder(): Promise<PickedVaultFolder | null> {
  try {
    const restored = await restoreBrowserVaultFs();
    if (restored) return { fs: restored, name: "Vault" };
  } catch { /* corrupted stored handle: fall through to Tauri path */ }
  const invoke = resolveTauriInvoke();
  if (!invoke) return null;
  let path: string | null;
  try {
    path = globalThis.localStorage?.getItem(TAURI_VAULT_PATH_KEY) ?? null;
  } catch {
    return null;
  }
  if (!path) return null;
  return { fs: new TauriNativeVaultFs(path, { invoke }), name: baseName(path), rootPath: path };
}
