import { beforeEach, describe, expect, it } from "vitest";
import { DomainError, VaultError } from "../../domain/errors";
import {
  BrowserFsaVaultFs, MemoryVaultHandleStore, VAULT_HANDLES_DB_NAME,
  dexieVaultHandleStore, persistBrowserVaultHandle, pickVaultDirectoryHandle,
  restoreBrowserVaultFs,
  type FsaDirectoryHandleLike, type FsaFileHandleLike, type FsaWritableLike,
} from "../fs-browser";

let clock = 1_000;

function notFound(): DOMException {
  return new DOMException("The requested entry was not found", "NotFoundError");
}

class MockWritable implements FsaWritableLike {
  buffer = "";
  aborted = false;
  closed = false;
  constructor(private readonly file: MockFileHandle) {}
  async write(data: string | Uint8Array): Promise<void> {
    if (this.file.failNextWrite) {
      this.file.failNextWrite = false;
      throw new DOMException("Quota exceeded", "InvalidModificationError");
    }
    this.buffer += typeof data === "string" ? data : new TextDecoder().decode(data);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.file.content = this.buffer;
    this.file.mtimeMs = ++clock;
  }
  async abort(): Promise<void> {
    this.aborted = true;
    this.buffer = "";
  }
}

class MockFileHandle implements FsaFileHandleLike {
  readonly kind = "file" as const;
  content = "";
  mtimeMs = 0;
  failNextWrite = false;
  lastWritable: MockWritable | null = null;
  constructor(readonly name: string) {}
  async getFile() {
    const content = this.content;
    const size = new TextEncoder().encode(content).length;
    const lastModified = this.mtimeMs;
    return {
      text: async () => content,
      size,
      lastModified,
    };
  }
  async createWritable(): Promise<FsaWritableLike> {
    this.lastWritable = new MockWritable(this);
    return this.lastWritable;
  }
  /** Simulates an external (Obsidian) edit straight into the mock file. */
  externalWrite(content: string): void {
    this.content = content;
    this.mtimeMs = ++clock;
  }
}

class MockDirectoryHandle implements FsaDirectoryHandleLike {
  readonly kind = "directory" as const;
  readonly dirs = new Map<string, MockDirectoryHandle>();
  readonly files = new Map<string, MockFileHandle>();
  permissionState: string = "granted";
  requestGrants = true;
  constructor(readonly name: string) {}
  async queryPermission(): Promise<string> { return this.permissionState; }
  async requestPermission(): Promise<string> {
    if (this.requestGrants) this.permissionState = "granted";
    return this.permissionState;
  }
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsaDirectoryHandleLike> {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    if (!options?.create) throw notFound();
    const created = new MockDirectoryHandle(name);
    this.dirs.set(name, created);
    return created;
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FsaFileHandleLike> {
    const existing = this.files.get(name);
    if (existing) return existing;
    if (!options?.create) throw notFound();
    const created = new MockFileHandle(name);
    this.files.set(name, created);
    return created;
  }
  async removeEntry(name: string): Promise<void> {
    if (this.files.delete(name)) return;
    throw notFound();
  }
  async *values(): AsyncIterable<FsaFileHandleLike | FsaDirectoryHandleLike> {
    for (const file of this.files.values()) yield file;
    for (const dir of this.dirs.values()) yield dir;
  }
  fileAt(path: string): MockFileHandle {
    return this.lookup(path.split("/"));
  }
  private lookup(parts: string[]): MockFileHandle {
    const [head, ...rest] = parts;
    if (rest.length === 0) {
      const file = this.files.get(head ?? "");
      if (!file) throw new Error(`no mock file ${head}`);
      return file;
    }
    const next = this.dirs.get(head ?? "");
    if (!next) throw new Error(`no mock dir ${head}`);
    return next.lookup(rest);
  }
}

function fakeLocks() {
  const held = new Set<string>();
  return {
    async request<T>(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown | null) => Promise<T>): Promise<T> {
      if (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        throw new Error("would block");
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

function setup(root = new MockDirectoryHandle("vault")) {
  return { root, fs: new BrowserFsaVaultFs(root, { locks: fakeLocks() }) };
}

function resetHandlesDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(VAULT_HANDLES_DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  clock = 1_000;
  await resetHandlesDb();
});

describe("BrowserFsaVaultFs", () => {
  it("writes and reads nested files with stat metadata", async () => {
    const { fs } = setup();
    const stat = await fs.writeTextAtomic("tasks/hello--abc12345.md", "hello\n");
    expect(stat.kind).toBe("file");
    expect(stat.size).toBe(6);
    expect(await fs.exists("tasks/hello--abc12345.md")).toBe(true);
    expect(await fs.readText("tasks/hello--abc12345.md")).toBe("hello\n");
    expect(await fs.stat("tasks")).toMatchObject({ kind: "directory" });
    expect(await fs.stat("tasks/missing.md")).toBeNull();
    await expect(fs.readText("tasks/missing.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("normalizes BOM and CRLF on read and write", async () => {
    const { root, fs } = setup();
    await fs.writeTextAtomic("tasks/crlf.md", "\ufeffone\r\ntwo\rthree\n");
    expect(root.fileAt("tasks/crlf.md").content).toBe("one\ntwo\nthree\n");
    root.fileAt("tasks/crlf.md").externalWrite("\ufeffext\r\nline\r\n");
    expect(await fs.readText("tasks/crlf.md")).toBe("ext\nline\n");
  });

  it("rejects stale expectedMtimeMs without touching the file", async () => {
    const { root, fs } = setup();
    const first = await fs.writeTextAtomic("tasks/a.md", "v1\n");
    root.fileAt("tasks/a.md").externalWrite("v2-external\n");
    await expect(fs.writeTextAtomic("tasks/a.md", "v3\n", { expectedMtimeMs: first.mtimeMs }))
      .rejects.toMatchObject({ code: "STALE_EDIT" });
    expect(root.fileAt("tasks/a.md").content).toBe("v2-external\n");
  });

  it("aborts a failed createWritable swap and keeps the previous file", async () => {
    const { root, fs } = setup();
    await fs.writeTextAtomic("tasks/stable.md", "stable\n");
    const file = root.fileAt("tasks/stable.md");
    file.failNextWrite = true;
    await expect(fs.writeTextAtomic("tasks/stable.md", "partial replacement\n"))
      .rejects.toBeInstanceOf(VaultError);
    expect(file.lastWritable?.aborted).toBe(true);
    expect(file.lastWritable?.closed).toBe(false);
    expect(await fs.readText("tasks/stable.md")).toBe("stable\n");
  });

  it("appends JSONL lines and repairs a missing trailing newline", async () => {
    const { fs } = setup();
    await fs.writeTextAtomic(".questlog/ledger/ledger.jsonl", "{\"a\":1}");
    await fs.appendJsonlLine(".questlog/ledger/ledger.jsonl", { b: 2 });
    expect(await fs.readText(".questlog/ledger/ledger.jsonl")).toBe("{\"a\":1}\n{\"b\":2}\n");
  });

  it("lists flat and recursively, and returns [] for a missing directory", async () => {
    const { fs } = setup();
    await fs.writeTextAtomic("tasks/a.md", "a\n");
    await fs.writeTextAtomic("tasks/nested/b.md", "b\n");
    await fs.writeTextAtomic("projects/p.md", "p\n");
    expect((await fs.listFiles("tasks")).map((s) => s.path)).toEqual(["tasks/a.md"]);
    expect((await fs.listFiles("tasks", { recursive: true })).map((s) => s.path))
      .toEqual(["tasks/a.md", "tasks/nested/b.md"]);
    expect(await fs.listFiles("missing-dir")).toEqual([]);
  });

  it("deletes files and treats missing deletes as no-ops", async () => {
    const { fs } = setup();
    await fs.writeTextAtomic("tasks/a.md", "a\n");
    await fs.deleteFile("tasks/a.md");
    expect(await fs.exists("tasks/a.md")).toBe(false);
    await expect(fs.deleteFile("tasks/a.md")).resolves.toBeUndefined();
  });

  it("maps denied permission to VAULT_PERMISSION_DENIED", async () => {
    const root = new MockDirectoryHandle("vault");
    root.permissionState = "denied";
    root.requestGrants = false;
    const fs = new BrowserFsaVaultFs(root, { locks: fakeLocks() });
    await expect(fs.readText("tasks/a.md")).rejects.toMatchObject({ code: "VAULT_PERMISSION_DENIED" });
  });

  it("requests permission when state is prompt and proceeds after grant", async () => {
    const root = new MockDirectoryHandle("vault");
    root.permissionState = "prompt";
    root.requestGrants = true;
    const fs = new BrowserFsaVaultFs(root, { locks: fakeLocks() });
    await fs.writeTextAtomic("tasks/a.md", "ok\n");
    expect(root.permissionState).toBe("granted");
    expect(await fs.readText("tasks/a.md")).toBe("ok\n");
  });

  it("watch is a safe no-op subscription without FileSystemObserver", async () => {
    const { fs } = setup();
    const subscription = fs.watch(() => undefined);
    expect(() => subscription.close()).not.toThrow();
  });

  it("withLock rejects concurrent holders with SYNC_BUSY through navigator.locks shape", async () => {
    const { fs } = setup();
    let release: ((value: string) => void) | null = null;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const first = fs.withLock("economy", async () => gate);
    await expect(fs.withLock("economy", async () => "second")).rejects.toMatchObject({ code: "SYNC_BUSY" });
    release?.("done");
    await expect(first).resolves.toBe("done");
  });

  it("withLock falls back to an in-process set when locks are unavailable", async () => {
    const fs = new BrowserFsaVaultFs(new MockDirectoryHandle("vault"), { locks: null });
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = fs.withLock("economy", async () => gate);
    await expect(fs.withLock("economy", async () => 1)).rejects.toMatchObject({ code: "SYNC_BUSY" });
    release?.();
    await first;
    await expect(fs.withLock("economy", async () => 42)).resolves.toBe(42);
    await expect(fs.withLock("", async () => 1)).rejects.toMatchObject({ code: "VAULT_LOCKED" });
  });

  it("rejects traversal paths before touching handles", async () => {
    const { fs } = setup();
    await expect(fs.readText("../outside.md")).rejects.toMatchObject({ code: "VAULT_INVALID_PATH" });
    await expect(fs.writeTextAtomic("/abs.md", "x")).rejects.toMatchObject({ code: "VAULT_INVALID_PATH" });
  });
});

describe("vault handle persistence", () => {
  it("round-trips through the in-memory store and restores an adapter", async () => {
    const root = new MockDirectoryHandle("vault");
    const store = new MemoryVaultHandleStore();
    expect(await restoreBrowserVaultFs(store)).toBeNull();
    await persistBrowserVaultHandle(root, store);
    const restored = await restoreBrowserVaultFs(store, { locks: fakeLocks() });
    expect(restored).toBeInstanceOf(BrowserFsaVaultFs);
    await restored!.writeTextAtomic("tasks/restored.md", "yes\n");
    expect(await restored!.readText("tasks/restored.md")).toBe("yes\n");
    await store.clear();
    expect(await restoreBrowserVaultFs(store)).toBeNull();
  });

  it("persists a serializable handle in the questlog::vault-handles Dexie DB", async () => {
    const store = dexieVaultHandleStore();
    expect(await store.load()).toBeNull();
    await store.save({ kind: "directory", name: "vault", marker: 7 });
    await expect(store.load()).resolves.toMatchObject({ kind: "directory", name: "vault", marker: 7 });
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("pickVaultDirectoryHandle feature-detects the picker", async () => {
    const globals = globalThis as { showDirectoryPicker?: unknown };
    const original = globals.showDirectoryPicker;
    try {
      globals.showDirectoryPicker = undefined;
      await expect(pickVaultDirectoryHandle()).rejects.toMatchObject({ code: "VAULT_NOT_OPEN" });
      const root = new MockDirectoryHandle("picked");
      globals.showDirectoryPicker = async () => root;
      await expect(pickVaultDirectoryHandle()).resolves.toBe(root);
      globals.showDirectoryPicker = async () => { throw new DOMException("cancelled", "AbortError"); };
      // Cancellation propagates raw so pick.ts can turn it into a silent no-op.
      await expect(pickVaultDirectoryHandle()).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      globals.showDirectoryPicker = original;
    }
  });

  it("surface DomainError for stat-like calls keeps shared codes", async () => {
    const { fs } = setup();
    const error = await fs.readText("tasks/none.md").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe("NOT_FOUND");
  });
});
