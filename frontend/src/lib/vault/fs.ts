import { DomainError, VaultError, type VaultErrorCode } from "../domain/errors";

// The vault filesystem contract is deliberately platform-neutral: the same
// commands run over Browser File System Access, Tauri's native bridge, the
// Android SAF mirror and the in-memory adapter used by unit/browser tests.
// Paths are vault-relative POSIX paths; the adapters decide how to reach disk.

export const VAULT_MAX_PATH_LENGTH = 512;
export const VAULT_TEXT_ENCODER = new TextEncoder();

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

export function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalizes and validates a vault-relative path. The function is strict on
 * purpose: it rejects empty paths, absolute/Windows paths, traversal segments
 * and control characters instead of silently repairing them. A rejected path
 * can never reach a host filesystem, so `..` cannot escape the vault root.
 */
export function normalizeVaultPath(path: string): string {
  if (path.length === 0 || path.length > VAULT_MAX_PATH_LENGTH) throw new VaultError("VAULT_INVALID_PATH", path);
  if (path !== path.trim() || hasControlCharacters(path)) throw new VaultError("VAULT_INVALID_PATH", path);
  if (path.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(path) || path.includes("\\")) {
    throw new VaultError("VAULT_INVALID_PATH", path);
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new VaultError("VAULT_INVALID_PATH", path);
  }
  return path;
}

/** Directory form used by list operations: "" means the vault root. */
export function normalizeVaultDirectoryPath(path: string): string {
  return path === "" ? path : normalizeVaultPath(path);
}

/**
 * File contents are stored as UTF-8 without BOM and LF line endings. Reads
 * apply the same normalization so external Obsidian/Windows edits produce
 * deterministic Markdown and JSONL. CRLF and lone CR are both converted.
 */
export function normalizeVaultText(content: string): string {
  const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  return withoutBom.replace(/\r\n?/g, "\n");
}

export function vaultTextByteLength(content: string): number {
  return VAULT_TEXT_ENCODER.encode(content).length;
}

/** SHA-256 of normalized vault text (BOM/CRLF ignored), lowercase hex. */
export async function vaultTextHash(content: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", VAULT_TEXT_ENCODER.encode(normalizeVaultText(content)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type VaultEntryKind = "file" | "directory";

export interface VaultStat {
  path: string;
  kind: VaultEntryKind;
  size: number;
  mtimeMs: number;
}

export interface VaultWriteOptions {
  /**
   * Optimistic guard against overwriting an external edit. When the on-disk
   * mtime differs, the write fails with STALE_EDIT and the file is untouched.
   */
  expectedMtimeMs?: number;
}

export interface VaultListOptions {
  recursive?: boolean;
}

export interface VaultWatchEvent {
  type: "upsert" | "remove";
  path: string;
}

export type VaultWatchListener = (event: VaultWatchEvent) => void;

export interface VaultWatchSubscription {
  close(): void;
}

export interface VaultFs {
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<VaultStat | null>;
  readText(path: string): Promise<string>;
  writeTextAtomic(path: string, content: string, options?: VaultWriteOptions): Promise<VaultStat>;
  /**
   * Binary read/write for adapters that store real bytes (Git objects).
   * Optional: text-only adapters (SAF) leave this undefined and callers fall
   * back to a base64 text encoding. Never applies BOM/CRLF normalization.
   */
  readBytes?(path: string): Promise<Uint8Array>;
  writeBytesAtomic?(path: string, data: Uint8Array, options?: VaultWriteOptions): Promise<VaultStat>;
  appendJsonlLine(path: string, line: unknown): Promise<VaultStat>;
  deleteFile(path: string): Promise<void>;
  listFiles(path: string, options?: VaultListOptions): Promise<VaultStat[]>;
  watch(listener: VaultWatchListener): VaultWatchSubscription;
  withLock<T>(name: string, run: () => Promise<T>): Promise<T>;
}

interface MemoryFile {
  content: string;
  mtimeMs: number;
  byteLength?: number;
}

function bytesToLatin1(data: Uint8Array): string {
  let out = "";
  const chunk = 8192;
  for (let offset = 0; offset < data.length; offset += chunk) {
    out += String.fromCharCode(...data.subarray(offset, offset + chunk));
  }
  return out;
}

function latin1ToBytes(content: string): Uint8Array {
  const out = new Uint8Array(content.length);
  for (let index = 0; index < content.length; index += 1) out[index] = content.charCodeAt(index) & 0xff;
  return out;
}

/**
 * Deterministic in-memory VaultFs for Vitest and Playwright.
 *
 * It deliberately implements the same observable semantics as the real
 * adapters (path validation, LF/BOM normalization, expectedMtimeMs protection,
 * exclusive locks, change notifications) so application commands can be tested
 * without IndexedDB or a native filesystem. Test helpers simulate external
 * edits and injected disk failures; neither is part of the shared contract.
 */
export class MemoryVaultFs implements VaultFs {
  private readonly files = new Map<string, MemoryFile>();
  private readonly directories = new Set<string>([""]);
  private readonly listeners = new Set<VaultWatchListener>();
  private readonly locks = new Set<string>();
  private lastMtimeMs = 0;
  private pendingFailure: VaultErrorCode | null = null;

  async exists(path: string): Promise<boolean> {
    const normalized = normalizeVaultPath(path);
    return this.files.has(normalized) || this.directories.has(normalized);
  }

  async stat(path: string): Promise<VaultStat | null> {
    return this.statSync(normalizeVaultPath(path));
  }

  async readText(path: string): Promise<string> {
    const normalized = normalizeVaultPath(path);
    const file = this.files.get(normalized);
    if (!file) throw new DomainError("NOT_FOUND");
    // Byte-written files decode as UTF-8 (binary payloads are only read back
    // through readBytes; text reads of worktree files stay correct).
    if (file.byteLength !== undefined) return normalizeVaultText(new TextDecoder().decode(latin1ToBytes(file.content)));
    return normalizeVaultText(file.content);
  }

  async writeTextAtomic(path: string, content: string, options: VaultWriteOptions = {}): Promise<VaultStat> {
    return this.writeFile(normalizeVaultPath(path), content, options);
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const normalized = normalizeVaultPath(path);
    const file = this.files.get(normalized);
    if (!file) throw new DomainError("NOT_FOUND");
    // Byte-written files round-trip latin1; text-written files encode as UTF-8.
    return file.byteLength !== undefined ? latin1ToBytes(file.content) : VAULT_TEXT_ENCODER.encode(file.content);
  }

  async writeBytesAtomic(path: string, data: Uint8Array, options: VaultWriteOptions = {}): Promise<VaultStat> {
    const normalized = normalizeVaultPath(path);
    if (this.pendingFailure) {
      const failure = this.pendingFailure;
      this.pendingFailure = null;
      throw new VaultError(failure, normalized);
    }
    const existing = this.files.get(normalized);
    if (options.expectedMtimeMs !== undefined && existing?.mtimeMs !== options.expectedMtimeMs) {
      throw new DomainError("STALE_EDIT");
    }
    const mtimeMs = this.nextMtimeMs();
    this.files.set(normalized, { content: bytesToLatin1(data), mtimeMs, byteLength: data.length });
    this.ensureDirectories(normalized);
    this.emit({ type: "upsert", path: normalized });
    const stat = this.statSync(normalized);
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
    const existing = this.files.get(normalized)?.content ?? "";
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? `${existing}\n` : existing;
    return this.writeFile(normalized, `${prefix}${serialized}\n`, {});
  }

  async deleteFile(path: string): Promise<void> {
    const normalized = normalizeVaultPath(path);
    if (this.files.delete(normalized)) this.emit({ type: "remove", path: normalized });
  }

  async listFiles(path: string, options: VaultListOptions = {}): Promise<VaultStat[]> {
    const prefix = normalizeVaultDirectoryPath(path);
    const recursive = options.recursive ?? false;
    const stats: VaultStat[] = [];
    for (const filePath of this.files.keys()) {
      if (prefix !== "" && !filePath.startsWith(`${prefix}/`)) continue;
      const relative = prefix === "" ? filePath : filePath.slice(prefix.length + 1);
      if (!recursive && relative.includes("/")) continue;
      const stat = this.statSync(filePath);
      if (stat) stats.push(stat);
    }
    return stats.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  }

  watch(listener: VaultWatchListener): VaultWatchSubscription {
    this.listeners.add(listener);
    return { close: () => { this.listeners.delete(listener); } };
  }

  async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (name.length === 0 || name.length > 128 || hasControlCharacters(name)) {
      throw new VaultError("VAULT_LOCKED", name);
    }
    if (this.locks.has(name)) throw new VaultError("SYNC_BUSY");
    this.locks.add(name);
    try {
      return await run();
    } finally {
      this.locks.delete(name);
    }
  }

  /** Simulates an Obsidian/other-device edit observed by the watcher. */
  simulateExternalWrite(path: string, content: string): Promise<VaultStat> {
    return this.writeTextAtomic(path, content);
  }

  /** Simulates a file removal performed outside QuestLog. */
  async simulateExternalDelete(path: string): Promise<void> {
    return this.deleteFile(path);
  }

  /** Makes the next write (including a JSONL append) fail before mutation. */
  injectNextWriteFailure(code: VaultErrorCode = "VAULT_IO_ERROR"): void {
    this.pendingFailure = code;
  }

  private writeFile(path: string, content: string, options: VaultWriteOptions): VaultStat {
    if (this.pendingFailure) {
      const failure = this.pendingFailure;
      this.pendingFailure = null;
      throw new VaultError(failure, path);
    }
    if (typeof content !== "string") throw new VaultError("VAULT_IO_ERROR", path);
    const existing = this.files.get(path);
    if (options.expectedMtimeMs !== undefined && existing?.mtimeMs !== options.expectedMtimeMs) {
      throw new DomainError("STALE_EDIT");
    }
    const normalized = normalizeVaultText(content);
    const mtimeMs = this.nextMtimeMs();
    this.files.set(path, { content: normalized, mtimeMs, byteLength: undefined });
    this.ensureDirectories(path);
    this.emit({ type: "upsert", path });
    const stat = this.statSync(path);
    if (!stat) throw new VaultError("VAULT_IO_ERROR", path);
    return stat;
  }

  private statSync(path: string): VaultStat | null {
    const file = this.files.get(path);
    if (file) return { path, kind: "file", size: file.byteLength ?? vaultTextByteLength(file.content), mtimeMs: file.mtimeMs };
    if (this.directories.has(path)) return { path, kind: "directory", size: 0, mtimeMs: 0 };
    return null;
  }

  private ensureDirectories(path: string): void {
    let index = path.lastIndexOf("/");
    while (index > 0) {
      this.directories.add(path.slice(0, index));
      index = path.lastIndexOf("/", index - 1);
    }
  }

  private nextMtimeMs(): number {
    this.lastMtimeMs = Math.max(Date.now(), this.lastMtimeMs + 1);
    return this.lastMtimeMs;
  }

  private emit(event: VaultWatchEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}
