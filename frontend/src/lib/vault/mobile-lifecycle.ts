// Mobile lifecycle plumbing (atom 6.3.02): dirty-buffer flushing on
// pause/background and hardware Back handling. The Android activity
// dispatches cancelable `questlog:back` / `questlog:pause` CustomEvents;
// desktop/web fallbacks are `visibilitychange` + `pagehide`. Dialogs and
// panels register flush/back handlers here; nothing fires automatically
// on load.

export type VaultLifecycleFlush = () => void | Promise<void>;
export type VaultBackHandler = () => boolean;

export const VAULT_BACK_EVENT = "questlog:back";
export const VAULT_PAUSE_EVENT = "questlog:pause";

export class VaultLifecycleRegistry {
  private readonly flushers = new Set<VaultLifecycleFlush>();
  private readonly backHandlers: VaultBackHandler[] = [];

  registerFlush(flush: VaultLifecycleFlush): () => void {
    this.flushers.add(flush);
    return () => { this.flushers.delete(flush); };
  }

  registerBackHandler(handler: VaultBackHandler): () => void {
    this.backHandlers.push(handler);
    return () => {
      const index = this.backHandlers.indexOf(handler);
      if (index >= 0) this.backHandlers.splice(index, 1);
    };
  }

  /** Runs every registered flush in registration order; returns how many ran. */
  async flushAll(): Promise<number> {
    let ran = 0;
    for (const flush of [...this.flushers]) {
      await flush();
      ran += 1;
    }
    return ran;
  }

  /** Latest-registered handler wins (topmost dialog); true = consumed. */
  handleBack(): boolean {
    for (let index = this.backHandlers.length - 1; index >= 0; index -= 1) {
      if (this.backHandlers[index]?.()) return true;
    }
    return false;
  }

  get flushCount(): number {
    return this.flushers.size;
  }

  get backHandlerCount(): number {
    return this.backHandlers.length;
  }
}

export const vaultLifecycle = new VaultLifecycleRegistry();

interface LifecycleTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  document?: { hidden: boolean };
}

/**
 * Wires pause/back signals from a window-like target into the registry.
 * Returns a cleanup function. Safe to call in non-DOM environments
 * (no-op without listeners when target is nullish).
 */
export function installVaultLifecycle(
  target: LifecycleTarget | null | undefined,
  registry: VaultLifecycleRegistry = vaultLifecycle,
): () => void {
  if (!target) return () => undefined;
  const onPause = () => { void registry.flushAll().catch(() => undefined); };
  const onVisibility = (event: Event) => {
    const doc = (event.target as { hidden?: boolean } | null)?.hidden ?? target.document?.hidden;
    if (doc) onPause();
  };
  const onBack = (event: Event) => {
    if (registry.handleBack()) event.preventDefault();
  };
  target.addEventListener(VAULT_PAUSE_EVENT, onPause);
  target.addEventListener("pagehide", onPause);
  target.addEventListener("visibilitychange", onVisibility);
  target.addEventListener(VAULT_BACK_EVENT, onBack);
  return () => {
    target.removeEventListener(VAULT_PAUSE_EVENT, onPause);
    target.removeEventListener("pagehide", onPause);
    target.removeEventListener("visibilitychange", onVisibility);
    target.removeEventListener(VAULT_BACK_EVENT, onBack);
  };
}

/** Convenience: flush on the next pause signal, with explicit registration. */
export function registerVaultFlush(flush: VaultLifecycleFlush): () => void {
  return vaultLifecycle.registerFlush(flush);
}
