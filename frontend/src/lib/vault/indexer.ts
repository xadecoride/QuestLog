import { DomainError } from "../domain/errors";
import {
  vaultTextHash,
  type VaultFs, type VaultWatchEvent, type VaultWriteOptions,
} from "./fs";
import { EchoSuppressionRegistry, type VaultWatcher } from "./watcher";

// Incremental vault indexer (atom 5.1.04). Maintains the reactive in-memory
// snapshot the UI will read in 5.2.02: documents by path, an entity-id index
// (frontmatter.id is the primary key, file names are decoration), content
// fingerprints for cheap change detection, and diagnostics that isolate
// corrupted files instead of failing the whole workspace.
//
// The document parser is injected because the real frontmatter parser lands
// in 5.2.01; until then the default raw parser indexes content with
// `entityId: null`. Rename handling, echo suppression and corrupt isolation
// are parser-independent and fully exercised here.

export interface VaultDocumentParser {
  parse(path: string, text: string): { entityId: string | null; data?: unknown };
}

/** Default until 5.2.01: indexes raw text without entity identity. */
export const rawVaultDocumentParser: VaultDocumentParser = {
  parse: (_path, text) => ({ entityId: null, data: text }),
};

export interface VaultFingerprint {
  sha256: string;
  mtimeMs: number;
  entityId: string | null;
}

export interface VaultIndexedDocument {
  path: string;
  entityId: string | null;
  sha256: string;
  mtimeMs: number;
  text: string;
  data: unknown;
}

export interface VaultCorruptedFile {
  path: string;
  reason: string;
  code: string;
}

export interface VaultDiagnostics {
  corruptedFiles: VaultCorruptedFile[];
}

export interface VaultReadSnapshot {
  documents: ReadonlyMap<string, VaultIndexedDocument>;
  byEntityId: ReadonlyMap<string, string>;
  fingerprints: ReadonlyMap<string, VaultFingerprint>;
  diagnostics: VaultDiagnostics;
  revision: number;
}

export interface VaultIndexerOptions {
  /** Defaults to `.md` documents only. */
  include?: (path: string) => boolean;
  echoTtlMs?: number;
  now?: () => number;
}

export type VaultSnapshotListener = (snapshot: VaultReadSnapshot) => void;

function corruptionReason(error: unknown): { reason: string; code: string } {
  if (error instanceof DomainError) return { reason: "Документ не соответствует схеме.", code: error.code };
  if (error instanceof Error) {
    const reason = error.message.length > 0 ? error.message.slice(0, 200) : "Ошибка разбора документа.";
    return { reason, code: "PARSE_ERROR" };
  }
  return { reason: "Ошибка разбора документа.", code: "PARSE_ERROR" };
}

export class VaultIndexer {
  /** Own-write echo registry; the 5.2 repository registers writes here. */
  readonly echoRegistry: EchoSuppressionRegistry;

  private documents = new Map<string, VaultIndexedDocument>();
  private byEntityId = new Map<string, string>();
  private fingerprints = new Map<string, VaultFingerprint>();
  private corrupted = new Map<string, VaultCorruptedFile>();
  private readonly listeners = new Set<VaultSnapshotListener>();
  private detachWatcher: (() => void) | null = null;
  private snapshot: VaultReadSnapshot;
  private revision = 0;
  private readonly include: (path: string) => boolean;

  constructor(
    private readonly fs: VaultFs,
    private readonly parser: VaultDocumentParser = rawVaultDocumentParser,
    options: VaultIndexerOptions = {},
  ) {
    this.include = options.include ?? ((path) => path.endsWith(".md"));
    this.echoRegistry = new EchoSuppressionRegistry({ ttlMs: options.echoTtlMs ?? 2_000, now: options.now });
    this.snapshot = this.buildSnapshot();
  }

  getSnapshot(): VaultReadSnapshot {
    return this.snapshot;
  }

  subscribe(listener: VaultSnapshotListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Full scan: indexes every included document, isolating corrupt ones.
   * Reads and hashes run in bounded parallel batches (atom 6.4.02 load
   * profile: 5000 documents cold-index within the UI budget); application
   * remains sequential in sorted file order for deterministic rename and
   * duplicate-id handling.
   */
  async initialize(): Promise<VaultReadSnapshot> {
    const files = await this.fs.listFiles("", { recursive: true });
    const included = files.filter((file) => this.include(file.path));
    const next = this.freshState();
    const batchSize = 32;
    for (let offset = 0; offset < included.length; offset += batchSize) {
      const batch = included.slice(offset, offset + batchSize);
      const loaded = await Promise.all(batch.map(async (file) => {
        const text = await this.fs.readText(file.path);
        return { file, text, hash: await vaultTextHash(text) };
      }));
      for (const { file, text, hash } of loaded) {
        await this.applyUpsertTo(next, file.path, text, file.mtimeMs, hash);
      }
    }
    this.commit(next);
    return this.snapshot;
  }

  /**
   * Focus-time fallback (browser without FileSystemObserver, Android
   * onResume): diffs mtimes against fingerprints and re-reads only changed
   * files; removals are applied. Unchanged files are never reparsed.
   */
  async rescan(): Promise<VaultReadSnapshot> {
    const files = await this.fs.listFiles("", { recursive: true });
    const next = this.copyState();
    const seen = new Set<string>();
    for (const file of files) {
      if (!this.include(file.path)) continue;
      seen.add(file.path);
      const fingerprint = next.fingerprints.get(file.path);
      if (fingerprint && fingerprint.mtimeMs === file.mtimeMs) continue;
      const text = await this.fs.readText(file.path);
      await this.applyUpsertTo(next, file.path, text, file.mtimeMs);
    }
    for (const path of [...next.documents.keys(), ...next.corrupted.keys()]) {
      if (!seen.has(path)) this.applyRemoveTo(next, path);
    }
    this.commit(next);
    return this.snapshot;
  }

  /** Applies one watcher batch incrementally (echo-suppressed per file). */
  async handleEvents(events: VaultWatchEvent[]): Promise<void> {
    if (events.length === 0) return;
    const next = this.copyState();
    for (const event of events) {
      if (!this.include(event.path)) continue;
      if (event.type === "remove") {
        if (this.echoRegistry.consumeIfOwnDelete(event.path)) continue;
        this.applyRemoveTo(next, event.path);
        continue;
      }
      let text: string;
      try {
        text = await this.fs.readText(event.path);
      } catch (error) {
        if (error instanceof DomainError && error.code === "NOT_FOUND") {
          this.applyRemoveTo(next, event.path);
          continue;
        }
        throw error;
      }
      const hash = await vaultTextHash(text);
      if (this.echoRegistry.consumeIfEcho(event.path, hash)) continue;
      const fingerprint = next.fingerprints.get(event.path);
      const stat = await this.fs.stat(event.path);
      if (fingerprint && fingerprint.sha256 === hash) continue;
      await this.applyUpsertTo(next, event.path, text, stat?.mtimeMs ?? fingerprint?.mtimeMs ?? 0, hash);
    }
    this.commit(next);
  }

  /**
   * Own write through the indexer: registers the echo BEFORE touching disk,
   * then applies the result locally so the watcher's echo event is a no-op.
   */
  async writeText(path: string, content: string, options?: VaultWriteOptions): Promise<void> {
    const hash = await vaultTextHash(content);
    this.echoRegistry.noteOwnWrite(path, hash);
    const stat = await this.fs.writeTextAtomic(path, content, options);
    if (!this.include(path)) return;
    const next = this.copyState();
    await this.applyUpsertTo(next, path, content, stat.mtimeMs, hash);
    this.commit(next);
  }

  async deleteText(path: string): Promise<void> {
    this.echoRegistry.noteOwnDelete(path);
    await this.fs.deleteFile(path);
    if (!this.include(path)) return;
    const next = this.copyState();
    this.applyRemoveTo(next, path);
    this.commit(next);
  }

  /** Subscribes to debounced watcher batches. Returns a detach function. */
  attachWatcher(watcher: VaultWatcher): () => void {
    this.detachWatcher?.();
    const detach = watcher.subscribe((events) => {
      void this.handleEvents(events);
    });
    this.detachWatcher = detach;
    return detach;
  }

  detach(): void {
    this.detachWatcher?.();
    this.detachWatcher = null;
  }

  private freshState(): IndexerState {
    return {
      documents: new Map(),
      byEntityId: new Map(),
      fingerprints: new Map(),
      corrupted: new Map(),
    };
  }

  private copyState(): IndexerState {
    return {
      documents: new Map(this.documents),
      byEntityId: new Map(this.byEntityId),
      fingerprints: new Map(this.fingerprints),
      corrupted: new Map(this.corrupted),
    };
  }

  private buildSnapshot(): VaultReadSnapshot {
    return {
      documents: this.documents,
      byEntityId: this.byEntityId,
      fingerprints: this.fingerprints,
      diagnostics: { corruptedFiles: [...this.corrupted.values()] },
      revision: this.revision,
    };
  }

  private commit(next: IndexerState): void {
    this.documents = next.documents;
    this.byEntityId = next.byEntityId;
    this.fingerprints = next.fingerprints;
    this.corrupted = next.corrupted;
    this.revision += 1;
    this.snapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) listener(this.snapshot);
  }

  private async applyUpsertTo(state: IndexerState, path: string, text: string, mtimeMs: number, knownHash?: string): Promise<void> {
    let parsed: { entityId: string | null; data?: unknown };
    try {
      parsed = this.parser.parse(path, text);
    } catch (error) {
      this.removeDocumentFrom(state, path);
      state.corrupted.set(path, { path, ...corruptionReason(error) });
      return;
    }
    state.corrupted.delete(path);
    const entityId = parsed.entityId;
    if (entityId !== null) {
      const previousPath = state.byEntityId.get(entityId);
      if (previousPath !== undefined && previousPath !== path) {
        // Rename in Obsidian: the entity moved; the old path stops existing
        // in the same atomic snapshot step, without recreating the entity.
        this.removeDocumentFrom(state, previousPath);
      }
    }
    const previous = state.documents.get(path);
    if (previous?.entityId && previous.entityId !== entityId && state.byEntityId.get(previous.entityId) === path) {
      state.byEntityId.delete(previous.entityId);
    }
    const sha256 = knownHash ?? await vaultTextHash(text);
    state.documents.set(path, {
      path,
      entityId,
      sha256,
      mtimeMs,
      text,
      data: parsed.data ?? null,
    });
    if (entityId !== null) state.byEntityId.set(entityId, path);
    state.fingerprints.set(path, { sha256, mtimeMs, entityId });
  }

  private applyRemoveTo(state: IndexerState, path: string): void {
    this.removeDocumentFrom(state, path);
    state.corrupted.delete(path);
  }

  private removeDocumentFrom(state: IndexerState, path: string): void {
    const document = state.documents.get(path);
    if (document?.entityId && state.byEntityId.get(document.entityId) === path) {
      state.byEntityId.delete(document.entityId);
    }
    state.documents.delete(path);
    state.fingerprints.delete(path);
  }
}

interface IndexerState {
  documents: Map<string, VaultIndexedDocument>;
  byEntityId: Map<string, string>;
  fingerprints: Map<string, VaultFingerprint>;
  corrupted: Map<string, VaultCorruptedFile>;
}
