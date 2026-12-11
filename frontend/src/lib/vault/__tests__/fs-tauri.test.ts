import { describe, expect, it, vi } from "vitest";
import { DomainError, VaultError } from "../../domain/errors";
import { MemoryVaultFs, type VaultStat } from "../fs";
import { TauriNativeVaultFs, createTauriNativeVaultFs, type TauriInvoke } from "../fs-tauri";

/**
 * Fake Rust bridge: implements the `vault_*` command surface over a
 * MemoryVaultFs with the same semantics (expectedMtimeMs, error-code
 * strings) the real std core enforces, so the TS adapter is exercised
 * end-to-end without a Tauri runtime.
 */
function fakeBridge(inner = new MemoryVaultFs()) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const invoke: TauriInvoke = async (command, args = {}) => {
    calls.push({ command, args });
    const path = String(args.path ?? "");
    switch (command) {
      case "vault_stat":
        return inner.stat(path);
      case "vault_read_text":
        return inner.readText(path);
      case "vault_write_atomic": {
        const options = typeof args.expectedMtimeMs === "number" ? { expectedMtimeMs: args.expectedMtimeMs } : {};
        return inner.writeTextAtomic(path, String(args.content), options);
      }
      case "vault_append_jsonl":
        return inner.appendJsonlLine(path, JSON.parse(String(args.line)));
      case "vault_delete_file":
        return inner.deleteFile(path);
      case "vault_list_files":
        return inner.listFiles(path, { recursive: args.recursive === true });
      default:
        throw new Error(`unknown command ${command}`);
    }
  };
  return { invoke, calls, inner };
}

describe("TauriNativeVaultFs", () => {
  it("round-trips through vault_* commands with exact args", async () => {
    const { invoke, calls } = fakeBridge();
    const fs = new TauriNativeVaultFs("/vault-root", { invoke });
    const stat = await fs.writeTextAtomic("tasks/a.md", "hello\n");
    expect(stat).toMatchObject({ path: "tasks/a.md", kind: "file", size: 6 });
    expect(calls[0]).toEqual({
      command: "vault_write_atomic",
      args: { root: "/vault-root", path: "tasks/a.md", content: "hello\n" },
    });
    expect(await fs.readText("tasks/a.md")).toBe("hello\n");
    await fs.appendJsonlLine(".questlog/ledger/ledger.jsonl", { a: 1 });
    expect(await fs.readText(".questlog/ledger/ledger.jsonl")).toBe("{\"a\":1}\n");
    expect((await fs.listFiles("tasks")).map((s: VaultStat) => s.path)).toEqual(["tasks/a.md"]);
    await fs.deleteFile("tasks/a.md");
    expect(await fs.stat("tasks/a.md")).toBeNull();
  });

  it("passes expectedMtimeMs and maps the bridge STALE_EDIT string to DomainError", async () => {
    const { invoke, inner } = fakeBridge();
    const fs = createTauriNativeVaultFs("/vault-root", { invoke });
    const first = await fs.writeTextAtomic("tasks/a.md", "v1\n");
    await inner.simulateExternalWrite("tasks/a.md", "v2\n");
    const error = await fs.writeTextAtomic("tasks/a.md", "v3\n", { expectedMtimeMs: first.mtimeMs })
      .catch((e: unknown) => e);
    // The fake bridge delegates to MemoryVaultFs (DomainError); the real Rust
    // bridge throws the "STALE_EDIT" code string, mapped below in its own test.
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe("STALE_EDIT");
  });

  it("maps Rust error-code strings to vault errors without leaking bridge text", async () => {
    const invoke = vi.fn<TauriInvoke>(async () => { throw "VAULT_INVALID_PATH"; });
    const fs = new TauriNativeVaultFs("/vault-root", { invoke });
    const error = await fs.readText("tasks/escape.md").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VaultError);
    expect((error as VaultError).code).toBe("VAULT_INVALID_PATH");
    expect((error as VaultError).path).toBe("tasks/escape.md");

    const stale = new TauriNativeVaultFs("/vault-root", {
      invoke: async () => { throw { code: "STALE_EDIT", detail: "/etc/passwd" }; },
    });
    const staleError = await stale.writeTextAtomic("tasks/a.md", "x\n").catch((e: unknown) => e);
    expect(staleError).toBeInstanceOf(DomainError);
    expect(staleError).not.toBeInstanceOf(VaultError);
    expect((staleError as DomainError).code).toBe("STALE_EDIT");
    expect((staleError as Error).message).not.toContain("/etc");
  });

  it("fails with VAULT_NOT_OPEN when no invoke is resolvable", async () => {
    const fs = new TauriNativeVaultFs("/vault-root");
    await expect(fs.stat("tasks/a.md")).rejects.toMatchObject({ code: "VAULT_NOT_OPEN" });
  });

  it("rejects malformed bridge responses as VAULT_IO_ERROR", async () => {
    const fs = new TauriNativeVaultFs("/vault-root", { invoke: async () => ({ nope: true }) });
    await expect(fs.stat("tasks/a.md")).rejects.toMatchObject({ code: "VAULT_IO_ERROR" });
    const listFs = new TauriNativeVaultFs("/vault-root", { invoke: async () => "not-an-array" });
    await expect(listFs.listFiles("tasks")).rejects.toMatchObject({ code: "VAULT_IO_ERROR" });
  });

  it("watch is a no-op subscription and withLock is exclusive in-process", async () => {
    const { invoke } = fakeBridge();
    const fs = new TauriNativeVaultFs("/vault-root", { invoke });
    const subscription = fs.watch(() => undefined);
    expect(() => subscription.close()).not.toThrow();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = fs.withLock("economy", async () => gate);
    await expect(fs.withLock("economy", async () => 1)).rejects.toMatchObject({ code: "SYNC_BUSY" });
    release?.();
    await first;
    await expect(fs.withLock("bad\nname", async () => 1)).rejects.toMatchObject({ code: "VAULT_LOCKED" });
  });

  it("validates paths before calling the bridge", async () => {
    const invoke = vi.fn<TauriInvoke>(async () => null);
    const fs = new TauriNativeVaultFs("/vault-root", { invoke });
    await expect(fs.readText("../secret.md")).rejects.toMatchObject({ code: "VAULT_INVALID_PATH" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps bridge failures out of adapter messages", async () => {
    const fs = new TauriNativeVaultFs("/vault-root", {
      invoke: async () => { throw new Error("failed at /Users/someone/secret-vault/tasks"); },
    });
    const error = await fs.listFiles("tasks").catch((e: unknown) => e);
    expect((error as VaultError).code).toBe("VAULT_IO_ERROR");
    expect((error as Error).message).not.toContain("/Users");
  });
});
