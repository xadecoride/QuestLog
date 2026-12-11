import { describe, expect, it, vi } from "vitest";
import {
  VaultLifecycleRegistry, installVaultLifecycle, VAULT_BACK_EVENT, VAULT_PAUSE_EVENT,
} from "../mobile-lifecycle";

class FakeTarget extends EventTarget {
  document = { hidden: false };
  dispatch(type: string): Event {
    const event = new Event(type, { cancelable: true });
    this.dispatchEvent(event);
    return event;
  }
}

describe("VaultLifecycleRegistry", () => {
  it("flushes all registered buffers in order and unregisters cleanly", async () => {
    const registry = new VaultLifecycleRegistry();
    const order: string[] = [];
    const off1 = registry.registerFlush(async () => { order.push("first"); });
    registry.registerFlush(() => { order.push("second"); });
    expect(registry.flushCount).toBe(2);
    expect(await registry.flushAll()).toBe(2);
    expect(order).toEqual(["first", "second"]);
    off1();
    expect(registry.flushCount).toBe(1);
    expect(await registry.flushAll()).toBe(1);
    expect(order).toEqual(["first", "second", "second"]);
  });

  it("back handlers run topmost-first and consumption stops propagation", () => {
    const registry = new VaultLifecycleRegistry();
    const calls: string[] = [];
    registry.registerBackHandler(() => { calls.push("bottom"); return true; });
    registry.registerBackHandler(() => { calls.push("top"); return false; });
    expect(registry.handleBack()).toBe(true);
    expect(calls).toEqual(["top", "bottom"]);
    const empty = new VaultLifecycleRegistry();
    expect(empty.handleBack()).toBe(false);
  });
});

describe("installVaultLifecycle", () => {
  it("flushes on questlog:pause and pagehide, consumes back when handled", async () => {
    const target = new FakeTarget();
    const registry = new VaultLifecycleRegistry();
    const flush = vi.fn();
    registry.registerFlush(flush);
    const cleanup = installVaultLifecycle(target, registry);

    target.dispatch(VAULT_PAUSE_EVENT);
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(1);

    target.dispatch("pagehide");
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(2);

    // Unhandled back: not prevented.
    const unhandled = target.dispatch(VAULT_BACK_EVENT);
    expect(unhandled.defaultPrevented).toBe(false);

    const off = registry.registerBackHandler(() => true);
    const handled = target.dispatch(VAULT_BACK_EVENT);
    expect(handled.defaultPrevented).toBe(true);
    off();

    // visibilitychange with hidden document flushes; visible does not.
    target.document.hidden = true;
    const visEvent = new Event("visibilitychange", { cancelable: true });
    Object.defineProperty(visEvent, "target", { value: target.document });
    target.dispatchEvent(visEvent);
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(3);

    cleanup();
    target.dispatch(VAULT_PAUSE_EVENT);
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it("is a no-op without a target", () => {
    expect(() => installVaultLifecycle(null)).not.toThrow();
    expect(() => installVaultLifecycle(undefined)).not.toThrow();
  });
});
