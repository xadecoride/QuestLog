import { DomainError, VaultError } from "../domain/errors";
import {
  normalizeVaultDirectoryPath, normalizeVaultPath, vaultTextHash,
  type VaultFs, type VaultListOptions, type VaultStat, type VaultWatchEvent,
  type VaultWatchListener, type VaultWatchSubscription, type VaultWriteOptions,
} from "./fs";

// Android SAF two-tier adapter (atom 5.1.03). Direct SAF operations are slow
// (IPC per document), so all fast VaultFs operations run against a local
// working mirror (app-private directory / OPFS) and a bridge synchronizes the
// delta with the user's external tree:
//
//   syncMirrorFromSaf()  SAF -> mirror (startup / onResume / manual)
//   flushMirrorToSaf()   mirror -> SAF (batched, after a local transaction)
//
// Synchronization is tracked per path by `SafSyncRow`
// `(relPath, safDocumentId, lastSyncedMtimeMs, sha256)`. Revoked permission
// fails closed with VAULT_PERMISSION_DENIED and never deletes the mirror.

export interface SafTreeGrant {
  treeUri: string;
  displayName: string;
  persistedPermission: boolean;
}

export interface SafDocumentEntry {
  documentId: string;
  relPath: string;
  lastModifiedMs: number;
}

export interface SafBridge {
  listDocuments(treeUri: string): Promise<SafDocumentEntry[]>;
  readDocument(treeUri: string, documentId: string): Promise<string>;
  writeDocument(treeUri: string, relPath: string, content: string): Promise<SafDocumentEntry>;
  deleteDocument(treeUri: string, documentId: string): Promise<void>;
  takePersistablePermission(treeUri: string): Promise<boolean>;
}

export interface SafSyncRow {
  relPath: string;
  safDocumentId: string | null;
  lastSyncedMtimeMs: number | null;
  sha256: string | null;
}

export interface SafFlushSummary {
  flushed: number;
  deleted: number;
}

export interface SafSyncSummary {
  pulled: number;
  removed: number;
  skippedDirty: number;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

function mapSafError(error: unknown, path?: string): DomainError {
  if (error instanceof DomainError) return error;
  const name = errorName(error);
  if (name === "SecurityError" || name === "NotAllowedError") {
    return new VaultError("VAULT_PERMISSION_DENIED", path);
  }
  return new VaultError("VAULT_IO_ERROR", path);
}

function displayNameFromTreeUri(treeUri: string): string {
  try {
    const decoded = decodeURIComponent(treeUri);
    const tail = decoded.split("/").filter((part) => part.length > 0).pop() ?? decoded;
    return tail.includes(":") ? tail.slice(tail.lastIndexOf(":") + 1) : tail;
  } catch {
    return treeUri;
  }
}

/**
 * Takes the persistable URI permission for a user-picked tree and returns the
 * grant. A `false` result is returned as a non-persisted grant (the adapter
 * then fails closed) rather than throwing, so the caller can show the
 * re-pick-folder screen with the mirror intact.
 */
export async function acquireSafTreeGrant(bridge: SafBridge, treeUri: string): Promise<SafTreeGrant> {
  let persisted: boolean;
  try {
    persisted = await bridge.takePersistablePermission(treeUri);
  } catch (error) {
    throw mapSafError(error);
  }
  return { treeUri, displayName: displayNameFromTreeUri(treeUri), persistedPermission: persisted };
}

export class AndroidSafVaultFs implements VaultFs {
  private readonly dirty = new Set<string>();
  private readonly rows = new Map<string, SafSyncRow>();
  private readonly listeners = new Set<VaultWatchListener>();
  private applyingRemote = false;

  constructor(
    private readonly grant: SafTreeGrant,
    private readonly mirror: VaultFs,
    private readonly bridge: SafBridge,
  ) {
    // Mirror changes made through this adapter (or applied from SAF below)
    // are forwarded to watchers; only non-remote changes are dirty to flush.
    this.mirror.watch((event) => {
      if (!this.applyingRemote) this.dirty.add(event.path);
      this.emit(event);
    });
  }

  assertPermission(path?: string): void {
    if (!this.grant.persistedPermission) throw new VaultError("VAULT_PERMISSION_DENIED", path);
  }

  /** Snapshot of the sync table (durable persistence lands with the 5.2 repository). */
  syncTable(): SafSyncRow[] {
    return [...this.rows.values()]
      .map((row) => ({ ...row }))
      .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  }

  /** Import previously persisted sync rows (e.g. after an app restart). */
  importSyncTable(rows: SafSyncRow[]): void {
    for (const row of rows) this.rows.set(row.relPath, { ...row });
  }

  async exists(path: string): Promise<boolean> {
    this.assertPermission(path);
    return this.mirror.exists(path);
  }

  async stat(path: string): Promise<VaultStat | null> {
    this.assertPermission(path);
    return this.mirror.stat(path);
  }

  async readText(path: string): Promise<string> {
    this.assertPermission(path);
    return this.mirror.readText(path);
  }

  async writeTextAtomic(path: string, content: string, options?: VaultWriteOptions): Promise<VaultStat> {
    this.assertPermission(path);
    return this.mirror.writeTextAtomic(path, content, options);
  }

  async appendJsonlLine(path: string, line: unknown): Promise<VaultStat> {
    this.assertPermission(path);
    return this.mirror.appendJsonlLine(path, line);
  }

  async deleteFile(path: string): Promise<void> {
    this.assertPermission(path);
    await this.mirror.deleteFile(path);
    // The mirror watch marks the path dirty; a delete of a never-synced path
    // is still flushed (and becomes a no-op in SAF).
    this.dirty.add(normalizeVaultPath(path));
  }

  async listFiles(path: string, options?: VaultListOptions): Promise<VaultStat[]> {
    this.assertPermission(path === "" ? undefined : path);
    return this.mirror.listFiles(normalizeVaultDirectoryPath(path), options);
  }

  watch(listener: VaultWatchListener): VaultWatchSubscription {
    this.listeners.add(listener);
    return { close: () => { this.listeners.delete(listener); } };
  }

  async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
    this.assertPermission();
    return this.mirror.withLock(name, run);
  }

  /**
   * SAF -> mirror. External changes (mtime moved since the last sync, or an
   * unknown document) are pulled; a locally-dirty path is skipped so a
   * pending flush stays authoritative for it (counted as `skippedDirty`).
   * Documents that vanished outside are removed from the mirror.
   */
  async syncMirrorFromSaf(): Promise<SafSyncSummary> {
    this.assertPermission();
    let entries: SafDocumentEntry[];
    try {
      entries = await this.bridge.listDocuments(this.grant.treeUri);
    } catch (error) {
      throw mapSafError(error);
    }
    const summary: SafSyncSummary = { pulled: 0, removed: 0, skippedDirty: 0 };
    const seen = new Set<string>();
    for (const entry of entries) {
      const relPath = normalizeVaultPath(entry.relPath);
      seen.add(relPath);
      if (this.dirty.has(relPath)) {
        summary.skippedDirty += 1;
        continue;
      }
      const row = this.rows.get(relPath);
      if (row && row.safDocumentId === entry.documentId && row.lastSyncedMtimeMs === entry.lastModifiedMs) {
        continue;
      }
      let content: string;
      try {
        content = await this.bridge.readDocument(this.grant.treeUri, entry.documentId);
      } catch (error) {
        throw mapSafError(error, relPath);
      }
      this.applyingRemote = true;
      try {
        await this.mirror.writeTextAtomic(relPath, content);
      } finally {
        this.applyingRemote = false;
      }
      this.rows.set(relPath, {
        relPath,
        safDocumentId: entry.documentId,
        lastSyncedMtimeMs: entry.lastModifiedMs,
        sha256: await vaultTextHash(content),
      });
      summary.pulled += 1;
    }
    for (const row of [...this.rows.values()]) {
      if (row.safDocumentId === null || seen.has(row.relPath) || this.dirty.has(row.relPath)) continue;
      this.applyingRemote = true;
      try {
        await this.mirror.deleteFile(row.relPath);
      } finally {
        this.applyingRemote = false;
      }
      this.rows.delete(row.relPath);
      summary.removed += 1;
    }
    return summary;
  }

  /**
   * Mirror -> SAF for every dirty path (sorted, sequential and therefore
   * deterministic). Failures keep the remaining paths dirty for a later retry
   * and surface as a vault error; the mirror is never modified here.
   */
  async flushMirrorToSaf(): Promise<SafFlushSummary> {
    this.assertPermission();
    const summary: SafFlushSummary = { flushed: 0, deleted: 0 };
    for (const relPath of [...this.dirty].sort()) {
      const stat = await this.mirror.stat(relPath);
      try {
        if (!stat) {
          const row = this.rows.get(relPath);
          if (row?.safDocumentId) {
            await this.bridge.deleteDocument(this.grant.treeUri, row.safDocumentId);
            summary.deleted += 1;
          }
          this.rows.delete(relPath);
        } else {
          const content = await this.mirror.readText(relPath);
          const entry = await this.bridge.writeDocument(this.grant.treeUri, relPath, content);
          this.rows.set(relPath, {
            relPath,
            safDocumentId: entry.documentId,
            lastSyncedMtimeMs: entry.lastModifiedMs,
            sha256: await vaultTextHash(content),
          });
          summary.flushed += 1;
        }
      } catch (error) {
        throw mapSafError(error, relPath);
      }
      this.dirty.delete(relPath);
    }
    return summary;
  }

  /** Dirty paths not yet flushed to SAF (diagnostics/tests). */
  pendingFlushPaths(): string[] {
    return [...this.dirty].sort();
  }

  private emit(event: VaultWatchEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}
