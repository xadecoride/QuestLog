import type { VaultFs, VaultWatchEvent, VaultWatchSubscription } from "./fs";

// VaultWatcher (atom 5.1.04): turns the adapter-level watch stream into
// debounced batches and owns the own-write echo registry. Echo suppression
// itself needs content hashes, so the registry is consumed by the indexer;
// the watcher only guarantees deterministic batching (default 150 ms
// trailing debounce, coalesced per path) so a `git checkout`/`git pull`
// burst becomes one snapshot update instead of a storm of re-reads.

export interface VaultEchoEntry {
  path: string;
  sha256: string;
  atMs: number;
}

export interface EchoRegistryOptions {
  ttlMs?: number;
  capacity?: number;
  now?: () => number;
}

/**
 * Ring buffer of recent own writes `(path, sha256)` with a TTL (2 s by
 * default). `consumeIfEcho` matches and removes the entry, so an echo is
 * suppressed at most once and stale entries cannot suppress real edits.
 */
export class EchoSuppressionRegistry {
  private readonly entries: VaultEchoEntry[] = [];
  private readonly ttlMs: number;
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: EchoRegistryOptions = {}) {
    this.ttlMs = options.ttlMs ?? 2_000;
    this.capacity = options.capacity ?? 256;
    this.now = options.now ?? Date.now;
  }

  noteOwnWrite(path: string, sha256: string): void {
    this.prune();
    this.entries.push({ path, sha256, atMs: this.now() });
    while (this.entries.length > this.capacity) this.entries.shift();
  }

  /** Tombstone echo for own deletes: consumed by the matching remove event. */
  noteOwnDelete(path: string): void {
    this.noteOwnWrite(path, "");
  }

  consumeIfEcho(path: string, sha256: string): boolean {
    this.prune();
    const index = this.entries.findIndex((entry) => entry.path === path && entry.sha256 === sha256);
    if (index === -1) return false;
    this.entries.splice(index, 1);
    return true;
  }

  consumeIfOwnDelete(path: string): boolean {
    return this.consumeIfEcho(path, "");
  }

  get size(): number {
    this.prune();
    return this.entries.length;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    while (this.entries.length > 0 && (this.entries[0]?.atMs ?? 0) < cutoff) this.entries.shift();
  }
}

export type VaultWatcherListener = (events: VaultWatchEvent[]) => void;

export interface VaultWatcherOptions {
  debounceMs?: number;
}

export class VaultWatcher {
  private readonly buffered = new Map<string, VaultWatchEvent>();
  private readonly listeners = new Set<VaultWatcherListener>();
  private subscription: VaultWatchSubscription | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;

  constructor(
    private readonly fs: VaultFs,
    options: VaultWatcherOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? 150;
  }

  start(): void {
    if (this.subscription) return;
    this.subscription = this.fs.watch((event) => {
      this.buffered.set(event.path, event);
      this.scheduleFlush();
    });
  }

  stop(): void {
    this.subscription?.close();
    this.subscription = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.buffered.clear();
  }

  subscribe(listener: VaultWatcherListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Delivers buffered events immediately (focus-time catch-up path). */
  flushNow(): VaultWatchEvent[] {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffered.size === 0) return [];
    const events = [...this.buffered.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    this.buffered.clear();
    for (const listener of [...this.listeners]) listener(events);
    return events;
  }

  get pendingCount(): number {
    return this.buffered.size;
  }

  private scheduleFlush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushNow();
    }, this.debounceMs);
  }
}
