import { DomainError, VaultError, type DomainErrorCode, type VaultErrorCode } from "../domain/errors";
import {
  hasControlCharacters,
  normalizeVaultDirectoryPath, normalizeVaultPath,
  type VaultFs, type VaultListOptions, type VaultStat, type VaultWatchListener,
  type VaultWatchSubscription, type VaultWriteOptions,
} from "./fs";

// Tauri native FS bridge (atom 5.1.02). The Rust side (`packaging/tauri/src/
// vault_fs.rs`) owns the opened vault root and enforces canonicalize-
// containment, so this adapter is a thin, strict client over the `vault_*`
// commands. The invoke function is resolved by feature detection
// (Tauri v2 globals) or injected in tests; no `@tauri-apps/api` dependency is
// required at this layer because the full Tauri app crate arrives in 6.3.01.

export type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

const KNOWN_ERROR_CODES: readonly DomainErrorCode[] = [
  "NOT_FOUND", "STALE_EDIT", "VAULT_NOT_OPEN", "VAULT_INVALID_PATH",
  "VAULT_IO_ERROR", "VAULT_PERMISSION_DENIED", "VAULT_SCHEMA_UNSUPPORTED", "VAULT_LOCKED",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapInvokeError(error: unknown, path?: string): DomainError {
  if (error instanceof DomainError) return error;
  // The Rust bridge returns plain error-code strings; accept objects carrying
  // a `code` too, but never surface raw bridge text (paths stay vault-relative).
  const code = typeof error === "string"
    ? error
    : isRecord(error) && typeof error.code === "string" ? error.code : null;
  if (code !== null && (KNOWN_ERROR_CODES as readonly string[]).includes(code)) {
    if (code === "STALE_EDIT" || code === "NOT_FOUND") return new DomainError(code);
    return new VaultError(code as VaultErrorCode, path);
  }
  return new VaultError("VAULT_IO_ERROR", path);
}

function parseStat(value: unknown, path: string): VaultStat {
  if (!isRecord(value)) throw new VaultError("VAULT_IO_ERROR", path);
  const kind = value.kind === "directory" ? "directory" : value.kind === "file" ? "file" : null;
  if (kind === null || typeof value.path !== "string"
    || typeof value.size !== "number" || !Number.isFinite(value.size) || value.size < 0
    || typeof value.mtimeMs !== "number" || !Number.isFinite(value.mtimeMs) || value.mtimeMs < 0) {
    throw new VaultError("VAULT_IO_ERROR", path);
  }
  return { path: value.path, kind, size: value.size, mtimeMs: value.mtimeMs };
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  const chunk = 8192;
  for (let offset = 0; offset < data.length; offset += chunk) {
    binary += String.fromCharCode(...data.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

export function resolveTauriInvoke(): TauriInvoke | null {
  return resolveDefaultInvoke();
}

function resolveDefaultInvoke(): TauriInvoke | null {
  const globals = globalThis as {
    __TAURI__?: { core?: { invoke?: unknown } };
    __TAURI_INTERNALS__?: { invoke?: unknown };
  };
  const candidate = globals.__TAURI__?.core?.invoke ?? globals.__TAURI_INTERNALS__?.invoke;
  return typeof candidate === "function" ? (candidate as TauriInvoke) : null;
}

export interface TauriNativeVaultFsOptions {
  invoke?: TauriInvoke;
}

export class TauriNativeVaultFs implements VaultFs {
  private readonly localLocks = new Set<string>();

  constructor(
    private readonly rootPath: string,
    private readonly options: TauriNativeVaultFsOptions = {},
  ) {
    if (rootPath.length === 0) throw new VaultError("VAULT_INVALID_PATH", rootPath);
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stat(path)) !== null;
  }

  async stat(path: string): Promise<VaultStat | null> {
    const normalized = normalizeVaultPath(path);
    const result = await this.call("vault_stat", { root: this.rootPath, path: normalized }, normalized);
    return result === null ? null : parseStat(result, normalized);
  }

  async readText(path: string): Promise<string> {
    const normalized = normalizeVaultPath(path);
    const result = await this.call("vault_read_text", { root: this.rootPath, path: normalized }, normalized);
    if (typeof result !== "string") throw new VaultError("VAULT_IO_ERROR", normalized);
    return result;
  }

  async writeTextAtomic(path: string, content: string, options: VaultWriteOptions = {}): Promise<VaultStat> {
    const normalized = normalizeVaultPath(path);
    if (typeof content !== "string") throw new VaultError("VAULT_IO_ERROR", normalized);
    const result = await this.call("vault_write_atomic", {
      root: this.rootPath,
      path: normalized,
      content,
      ...(options.expectedMtimeMs !== undefined ? { expectedMtimeMs: options.expectedMtimeMs } : {}),
    }, normalized);
    return parseStat(result, normalized);
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const normalized = normalizeVaultPath(path);
    const result = await this.call("vault_read_bytes", { root: this.rootPath, path: normalized }, normalized);
    if (typeof result !== "string") throw new VaultError("VAULT_IO_ERROR", normalized);
    return base64ToBytes(result);
  }

  async writeBytesAtomic(path: string, data: Uint8Array, options: VaultWriteOptions = {}): Promise<VaultStat> {
    const normalized = normalizeVaultPath(path);
    const result = await this.call("vault_write_bytes_atomic", {
      root: this.rootPath,
      path: normalized,
      contentBase64: bytesToBase64(data),
      ...(options.expectedMtimeMs !== undefined ? { expectedMtimeMs: options.expectedMtimeMs } : {}),
    }, normalized);
    return parseStat(result, normalized);
  }

  async appendJsonlLine(path: string, line: unknown): Promise<VaultStat> {
    const normalized = normalizeVaultPath(path);
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(line);
    } catch {
      throw new VaultError("VAULT_IO_ERROR", normalized);
    }
    if (typeof serialized !== "string") throw new VaultError("VAULT_IO_ERROR", normalized);
    const result = await this.call("vault_append_jsonl", { root: this.rootPath, path: normalized, line: serialized }, normalized);
    return parseStat(result, normalized);
  }

  async deleteFile(path: string): Promise<void> {
    const normalized = normalizeVaultPath(path);
    await this.call("vault_delete_file", { root: this.rootPath, path: normalized }, normalized);
  }

  async listFiles(path: string, options: VaultListOptions = {}): Promise<VaultStat[]> {
    const prefix = normalizeVaultDirectoryPath(path);
    const result = await this.call("vault_list_files", {
      root: this.rootPath,
      path: prefix,
      recursive: options.recursive ?? false,
    }, prefix);
    if (!Array.isArray(result)) throw new VaultError("VAULT_IO_ERROR", prefix);
    return result.map((entry) => parseStat(entry, prefix));
  }

  watch(_listener: VaultWatchListener): VaultWatchSubscription {
    // Native notify watching lands with the indexer in 5.1.04; until then the
    // subscription is a documented no-op (feature-detected, never throws).
    void _listener;
    return { close: () => undefined };
  }

  async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (name.length === 0 || name.length > 128 || hasControlCharacters(name)) {
      throw new VaultError("VAULT_LOCKED", name);
    }
    if (this.localLocks.has(name)) throw new VaultError("SYNC_BUSY");
    this.localLocks.add(name);
    try {
      return await run();
    } finally {
      this.localLocks.delete(name);
    }
  }

  private async call(command: string, args: Record<string, unknown>, path: string): Promise<unknown> {
    const invoke = this.options.invoke ?? resolveDefaultInvoke();
    if (!invoke) throw new VaultError("VAULT_NOT_OPEN", path);
    try {
      return await invoke(command, args);
    } catch (error) {
      throw mapInvokeError(error, path);
    }
  }
}

/** Creates the adapter with the Tauri v2 globals resolved lazily per call. */
export function createTauriNativeVaultFs(rootPath: string, options: TauriNativeVaultFsOptions = {}): TauriNativeVaultFs {
  return new TauriNativeVaultFs(rootPath, options);
}
