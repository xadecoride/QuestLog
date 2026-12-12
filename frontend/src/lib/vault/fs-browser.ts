import Dexie, { type Table } from "dexie";
import { DomainError, VaultError } from "../domain/errors";
import {
  hasControlCharacters,
  normalizeVaultDirectoryPath, normalizeVaultPath, normalizeVaultText,
  type VaultFs, type VaultListOptions, type VaultStat, type VaultWatchListener,
  type VaultWatchSubscription, type VaultWriteOptions,
} from "./fs";

// Browser File System Access adapter (atom 5.1.02). Chromium-only by platform
// design: feature detection is used everywhere instead of user-agent checks,
// and every failure maps to the shared vault error codes. The directory
// handle is the only thing persisted (in `questlog::vault-handles`, no
// secrets); permissions are re-checked through queryPermission /
// requestPermission before operations.

export interface FsaFileLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  readonly size: number;
  readonly lastModified: number;
}

export interface FsaWritableLike {
  write(data: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface FsaFileHandleLike {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<FsaFileLike>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<FsaWritableLike>;
}

export interface FsaDirectoryHandleLike {
  readonly kind: "directory";
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsaDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsaFileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<FsaFileHandleLike | FsaDirectoryHandleLike>;
  queryPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<string>;
  requestPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<string>;
}

export interface VaultLockManagerLike {
  request<T>(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown | null) => Promise<T>): Promise<T>;
}

export const VAULT_HANDLES_DB_NAME = "questlog::vault-handles";
export const VAULT_ROOT_HANDLE_SLOT = "root";

interface VaultRootHandleRecord {
  slot: string;
  handle: unknown;
  updated_at: string;
}

export class VaultHandlesDatabase extends Dexie {
  roots!: Table<VaultRootHandleRecord, string>;
  constructor() {
    super(VAULT_HANDLES_DB_NAME);
    this.version(1).stores({ roots: "&slot, updated_at" });
  }
}

export interface VaultHandleStore {
  save(handle: unknown): Promise<void>;
  load(): Promise<unknown | null>;
  clear(): Promise<void>;
}

function vaultStorageError(): VaultError {
  return new VaultError("VAULT_IO_ERROR");
}

/** Default handle persistence: a dedicated Dexie DB outside the workspace DB. */
export function dexieVaultHandleStore(): VaultHandleStore {
  return {
    async save(handle: unknown): Promise<void> {
      const db = new VaultHandlesDatabase();
      try {
        await db.roots.put({ slot: VAULT_ROOT_HANDLE_SLOT, handle, updated_at: new Date().toISOString() });
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw vaultStorageError();
      } finally {
        db.close();
      }
    },
    async load(): Promise<unknown | null> {
      if (!(await Dexie.exists(VAULT_HANDLES_DB_NAME))) return null;
      const db = new VaultHandlesDatabase();
      try {
        const record = await db.roots.get(VAULT_ROOT_HANDLE_SLOT);
        return record ? record.handle : null;
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw vaultStorageError();
      } finally {
        db.close();
      }
    },
    async clear(): Promise<void> {
      if (!(await Dexie.exists(VAULT_HANDLES_DB_NAME))) return;
      const db = new VaultHandlesDatabase();
      try {
        await db.roots.delete(VAULT_ROOT_HANDLE_SLOT);
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw vaultStorageError();
      } finally {
        db.close();
      }
    },
  };
}

/** In-memory handle store for tests and non-persistent browser contexts. */
export class MemoryVaultHandleStore implements VaultHandleStore {
  private handle: unknown = null;
  async save(handle: unknown): Promise<void> { this.handle = handle; }
  async load(): Promise<unknown | null> { return this.handle; }
  async clear(): Promise<void> { this.handle = null; }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

function isNotFound(error: unknown): boolean {
  return errorName(error) === "NotFoundError";
}

function mapVaultError(error: unknown, path?: string): DomainError {
  if (error instanceof DomainError) return error;
  const name = errorName(error);
  if (name === "NotAllowedError" || name === "SecurityError" || name === "AbortError") {
    return new VaultError("VAULT_PERMISSION_DENIED", path);
  }
  return new VaultError("VAULT_IO_ERROR", path);
}

function assertDirectoryHandle(value: unknown): FsaDirectoryHandleLike {
  const candidate = value as FsaDirectoryHandleLike | null;
  if (!candidate || typeof candidate !== "object" || candidate.kind !== "directory"
    || typeof candidate.getDirectoryHandle !== "function" || typeof candidate.getFileHandle !== "function") {
    throw new VaultError("VAULT_IO_ERROR");
  }
  return candidate;
}

export interface PickVaultDirectoryOptions {
  /** Directory picker start-in id; only a mode hint, never a stored path. */
  id?: string;
}

/**
 * Opens the system directory picker. Must be called from a user gesture.
 * Unsupported browsers fail with VAULT_NOT_OPEN (no handle was opened).
 */
export async function pickVaultDirectoryHandle(options: PickVaultDirectoryOptions = {}): Promise<FsaDirectoryHandleLike> {
  const picker = (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker;
  if (typeof picker !== "function") throw new VaultError("VAULT_NOT_OPEN");
  try {
    const handle = await (picker as (input?: { id?: string }) => Promise<unknown>).call(globalThis, { id: options.id });
    return assertDirectoryHandle(handle);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    // User cancellation is not a permission failure: let AbortError propagate
    // so callers (pick.ts) can treat it as a silent no-op.
    if (errorName(error) === "AbortError") throw error;
    throw mapVaultError(error);
  }
}

export interface BrowserFsaVaultFsOptions {
  locks?: VaultLockManagerLike | null;
}

export class BrowserFsaVaultFs implements VaultFs {
  private readonly localLocks = new Set<string>();

  constructor(
    private readonly root: FsaDirectoryHandleLike,
    private readonly options: BrowserFsaVaultFsOptions = {},
  ) {}

  /** Re-checks handle permission; `requestPermission` needs a user gesture. */
  async ensurePermission(mode: "read" | "readwrite"): Promise<void> {
    if (typeof this.root.queryPermission !== "function") return;
    let state: string;
    try {
      state = await this.root.queryPermission({ mode });
    } catch {
      throw new VaultError("VAULT_PERMISSION_DENIED");
    }
    if (state === "granted") return;
    if (typeof this.root.requestPermission === "function") {
      try {
        state = await this.root.requestPermission({ mode });
      } catch {
        throw new VaultError("VAULT_PERMISSION_DENIED");
      }
      if (state === "granted") return;
    }
    throw new VaultError("VAULT_PERMISSION_DENIED");
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stat(path)) !== null;
  }

  async stat(path: string): Promise<VaultStat | null> {
    const normalized = normalizeVaultPath(path);
    await this.ensurePermission("read");
    try {
      const handle = await this.resolveFileHandle(normalized, false);
      const file = await handle.getFile();
      return { path: normalized, kind: "file", size: file.size, mtimeMs: file.lastModified };
    } catch (error) {
      if (!isNotFound(error)) throw mapVaultError(error, normalized);
    }
    try {
      await this.resolveDirectoryHandle(normalized, false);
      return { path: normalized, kind: "directory", size: 0, mtimeMs: 0 };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw mapVaultError(error, normalized);
    }
  }

  async readText(path: string): Promise<string> {
    const normalized = normalizeVaultPath(path);
    await this.ensurePermission("read");
    try {
      const handle = await this.resolveFileHandle(normalized, false);
      const file = await handle.getFile();
      return normalizeVaultText(await file.text());
    } catch (error) {
      if (isNotFound(error)) throw new DomainError("NOT_FOUND");
      throw mapVaultError(error, normalized);
    }
  }

  async writeTextAtomic(path: string, content: string, options: VaultWriteOptions = {}): Promise<VaultStat> {
    const normalized = normalizeVaultPath(path);
    if (typeof content !== "string") throw new VaultError("VAULT_IO_ERROR", normalized);
    await this.ensurePermission("readwrite");
    if (options.expectedMtimeMs !== undefined) {
      const current = await this.stat(normalized);
      if (!current || current.kind !== "file" || current.mtimeMs !== options.expectedMtimeMs) {
        throw new DomainError("STALE_EDIT");
      }
    }
    const normalizedContent = normalizeVaultText(content);
    let writable: FsaWritableLike;
    try {
      const handle = await this.resolveFileHandle(normalized, true);
      writable = await handle.createWritable({ keepExistingData: false });
    } catch (error) {
      throw mapVaultError(error, normalized);
    }
    try {
      await writable.write(normalizedContent);
      await writable.close();
    } catch (error) {
      // A failed createWritable swap must never publish partial bytes:
      // abort discards the buffered content and the old file stays intact.
      try { await writable.abort(); } catch { /* already discarded */ }
      throw mapVaultError(error, normalized);
    }
    const stat = await this.stat(normalized);
    if (!stat) throw new VaultError("VAULT_IO_ERROR", normalized);
    return stat;
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const normalized = normalizeVaultPath(path);
    await this.ensurePermission("read");
    try {
      const handle = await this.resolveFileHandle(normalized, false);
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      if (isNotFound(error)) throw new DomainError("NOT_FOUND");
      throw mapVaultError(error, normalized);
    }
  }

  async writeBytesAtomic(path: string, data: Uint8Array, options: VaultWriteOptions = {}): Promise<VaultStat> {
    const normalized = normalizeVaultPath(path);
    await this.ensurePermission("readwrite");
    if (options.expectedMtimeMs !== undefined) {
      const current = await this.stat(normalized);
      if (!current || current.kind !== "file" || current.mtimeMs !== options.expectedMtimeMs) {
        throw new DomainError("STALE_EDIT");
      }
    }
    let writable: FsaWritableLike;
    try {
      const handle = await this.resolveFileHandle(normalized, true);
      writable = await handle.createWritable({ keepExistingData: false });
    } catch (error) {
      throw mapVaultError(error, normalized);
    }
    try {
      await writable.write(data);
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* already discarded */ }
      throw mapVaultError(error, normalized);
    }
    const stat = await this.stat(normalized);
    if (!stat) throw new VaultError("VAULT_IO_ERROR", normalized);
    return stat;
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
    let existing = "";
    try {
      existing = await this.readText(normalized);
    } catch (error) {
      if (!(error instanceof DomainError && error.code === "NOT_FOUND")) throw error;
    }
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? `${existing}\n` : existing;
    return this.writeTextAtomic(normalized, `${prefix}${serialized}\n`);
  }

  async deleteFile(path: string): Promise<void> {
    const normalized = normalizeVaultPath(path);
    await this.ensurePermission("readwrite");
    const segments = normalized.split("/");
    const name = segments[segments.length - 1] ?? "";
    try {
      const parent = await this.resolveDirectoryHandle(segments.slice(0, -1).join("/"), false);
      await parent.removeEntry(name);
    } catch (error) {
      if (isNotFound(error)) return;
      throw mapVaultError(error, normalized);
    }
  }

  async listFiles(path: string, options: VaultListOptions = {}): Promise<VaultStat[]> {
    const prefix = normalizeVaultDirectoryPath(path);
    await this.ensurePermission("read");
    let directory: FsaDirectoryHandleLike;
    try {
      directory = await this.resolveDirectoryHandle(prefix, false);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw mapVaultError(error, prefix);
    }
    const recursive = options.recursive ?? false;
    const results: VaultStat[] = [];
    await this.collect(directory, prefix, recursive, results);
    return results.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  }

  watch(listener: VaultWatchListener): VaultWatchSubscription {
    // FileSystemObserver is experimental and absent in most browsers; when it
    // is unavailable the subscription is a no-op and the indexer (5.1.04)
    // falls back to focus-time diffing. Feature-detected, never UA-sniffed.
    const Observer = (globalThis as { FileSystemObserver?: unknown }).FileSystemObserver;
    if (typeof Observer !== "function") return { close: () => undefined };
    try {
      const observer = new (Observer as new (
        callback: (records: Array<{ changedHandles?: Iterable<{ kind?: string; name?: string }> }>) => void,
      ) => { observe(handle: unknown, options: { recursive: boolean }): Promise<void>; disconnect(): void })(
        (records) => {
          for (const record of records) {
            for (const handle of record.changedHandles ?? []) {
              if (handle && typeof handle.name === "string" && handle.name.length > 0) {
                listener({ type: "upsert", path: handle.name });
              }
            }
          }
        },
      );
      void observer.observe(this.root, { recursive: true }).catch(() => undefined);
      return { close: () => { try { observer.disconnect(); } catch { /* already closed */ } } };
    } catch {
      return { close: () => undefined };
    }
  }

  async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (name.length === 0 || name.length > 128 || hasControlCharacters(name)) {
      throw new VaultError("VAULT_LOCKED", name);
    }
    const locks = this.options.locks ?? (globalThis.navigator?.locks as VaultLockManagerLike | undefined) ?? null;
    if (locks) {
      try {
        return await locks.request(`questlog-vault:${name}`, { ifAvailable: true }, async (lock) => {
          if (lock === null) throw new VaultError("SYNC_BUSY");
          return run();
        });
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw mapVaultError(error);
      }
    }
    if (this.localLocks.has(name)) throw new VaultError("SYNC_BUSY");
    this.localLocks.add(name);
    try {
      return await run();
    } finally {
      this.localLocks.delete(name);
    }
  }

  private async collect(
    directory: FsaDirectoryHandleLike,
    prefix: string,
    recursive: boolean,
    results: VaultStat[],
  ): Promise<void> {
    for await (const entry of directory.values()) {
      const childPath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.kind === "file") {
        const file = await entry.getFile();
        results.push({ path: childPath, kind: "file", size: file.size, mtimeMs: file.lastModified });
      } else if (recursive) {
        await this.collect(entry, childPath, recursive, results);
      }
    }
  }

  private async resolveDirectoryHandle(path: string, create: boolean): Promise<FsaDirectoryHandleLike> {
    if (path === "") return this.root;
    let current = this.root;
    for (const segment of path.split("/")) {
      current = await current.getDirectoryHandle(segment, { create });
    }
    return current;
  }

  private async resolveFileHandle(path: string, create: boolean): Promise<FsaFileHandleLike> {
    const segments = path.split("/");
    const name = segments[segments.length - 1] ?? "";
    const parent = await this.resolveDirectoryHandle(segments.slice(0, -1).join("/"), create);
    return parent.getFileHandle(name, { create });
  }
}

/**
 * Restores a previously stored root handle (after a tab restart). A denied
 * permission is VAULT_PERMISSION_DENIED; `prompt` state still yields an
 * adapter whose operations re-check permission on first use.
 */
export async function restoreBrowserVaultFs(
  store: VaultHandleStore = dexieVaultHandleStore(),
  options: BrowserFsaVaultFsOptions = {},
): Promise<BrowserFsaVaultFs | null> {
  const stored = await store.load();
  if (stored === null) return null;
  // Permission state is surfaced lazily by ensurePermission on operations.
  return new BrowserFsaVaultFs(assertDirectoryHandle(stored), options);
}

/** Persists a freshly picked handle so later visits can restore it. */
export async function persistBrowserVaultHandle(
  handle: FsaDirectoryHandleLike,
  store: VaultHandleStore = dexieVaultHandleStore(),
): Promise<void> {
  await store.save(handle);
}
