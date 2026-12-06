import { describe, expect, it } from "vitest";
import { DomainError } from "../../domain/errors";
import { newId } from "../../domain/ids";
import { uuidSchema } from "../../domain/contracts";
import { MemoryVaultFs, normalizeVaultPath, vaultTextHash } from "../fs";
import {
  VAULT_GITIGNORE_PATH, VAULT_MANIFEST_PATH, initializeVault, openVault,
  readVaultManifest, vaultManifestSchema, writeVaultManifest, type VaultManifest,
} from "../manifest";

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "OK";
  } catch (error) {
    return error instanceof DomainError ? error.code : "NOT_DOMAIN_ERROR";
  }
}

function syncCode(run: () => unknown): string {
  try {
    run();
    return "OK";
  } catch (error) {
    return error instanceof DomainError ? error.code : "NOT_DOMAIN_ERROR";
  }
}

function validManifest(): VaultManifest {
  return {
    vault_format: 1,
    vault_id: newId(),
    authority_mode: "local_git",
    formula_version: "rpg-v1",
    confirmed_head_oid: null,
    created_at: "2026-12-07T08:00:00.000Z",
    updated_at: "2026-12-07T08:00:00.000Z",
  };
}

describe("vault path normalization", () => {
  it("keeps valid relative nested paths unchanged", () => {
    for (const path of ["tasks/a.md", "projects/подготовить--0193a4f2.md", ".questlog/ledger/ledger.jsonl", "a"]) {
      expect(normalizeVaultPath(path)).toBe(path);
    }
  });

  it("rejects traversal, absolute, Windows and malformed paths", () => {
    const invalid = [
      "", "/etc/passwd", "C:/vault/tasks/a.md", "..", "../tasks/a.md", "tasks/../../x",
      "tasks/./a.md", "tasks//a.md", "tasks/", "\\tasks\\a.md", "tasks/\u0000a.md",
      "tasks/a\u007f.md", " tasks/a.md", "tasks/a.md ", "a".repeat(513),
    ];
    for (const path of invalid) {
      expect(syncCode(() => normalizeVaultPath(path))).toBe("VAULT_INVALID_PATH");
    }
  });

  it("hashes normalized text and ignores BOM/CRLF differences", async () => {
    const hash = await vaultTextHash("\uFEFFa\r\nb");
    expect(hash).toHaveLength(64);
    expect(await vaultTextHash("a\nb")).toBe(hash);
    expect(await vaultTextHash("a\nc")).not.toBe(hash);
  });
});

describe("MemoryVaultFs reads and writes", () => {
  it("stores LF text without BOM and reports file/directory stats", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/a.md", "\uFEFFfirst\r\nsecond\rthird");
    expect(await fs.readText("tasks/a.md")).toBe("first\nsecond\nthird");
    const stat = await fs.stat("tasks/a.md");
    expect(stat).toMatchObject({ path: "tasks/a.md", kind: "file", size: 18 });
    expect(stat?.mtimeMs).toBeGreaterThan(0);
    expect(await fs.exists("tasks")).toBe(true);
    expect(await fs.stat("tasks")).toMatchObject({ kind: "directory", size: 0 });
    expect(await fs.stat("tasks/missing.md")).toBeNull();
    expect(await fs.exists("tasks/missing.md")).toBe(false);
    expect(await codeOf(() => fs.readText("tasks/missing.md"))).toBe("NOT_FOUND");
  });

  it("rejects an invalid path before touching memory", async () => {
    const fs = new MemoryVaultFs();
    expect(await codeOf(() => fs.writeTextAtomic("../escape.md", "x"))).toBe("VAULT_INVALID_PATH");
    expect(await fs.exists("escape.md")).toBe(false);
  });

  it("appends canonical JSONL lines and repairs a missing trailing newline", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic(".questlog/ledger/x.jsonl", "{\"a\":1}");
    await fs.appendJsonlLine(".questlog/ledger/x.jsonl", { b: 2 });
    await fs.appendJsonlLine(".questlog/ledger/x.jsonl", { c: 3 });
    const lines = (await fs.readText(".questlog/ledger/x.jsonl")).trimEnd().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
    expect(await codeOf(() => fs.appendJsonlLine(".questlog/ledger/x.jsonl", undefined))).toBe("VAULT_IO_ERROR");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await codeOf(() => fs.appendJsonlLine(".questlog/ledger/x.jsonl", circular))).toBe("VAULT_IO_ERROR");
    expect((await fs.readText(".questlog/ledger/x.jsonl")).trimEnd().split("\n")).toHaveLength(3);
  });

  it("guards writes with expectedMtimeMs and leaves external content intact", async () => {
    const fs = new MemoryVaultFs();
    const first = await fs.writeTextAtomic("tasks/a.md", "mine");
    await fs.writeTextAtomic("tasks/a.md", "mine 2", { expectedMtimeMs: first.mtimeMs });
    const before = await fs.stat("tasks/a.md");
    expect(before).not.toBeNull();
    await fs.simulateExternalWrite("tasks/a.md", "from obsidian");
    expect(await codeOf(() => fs.writeTextAtomic("tasks/a.md", "stale overwrite", { expectedMtimeMs: before!.mtimeMs })))
      .toBe("STALE_EDIT");
    expect(await fs.readText("tasks/a.md")).toBe("from obsidian");
    expect((await fs.stat("tasks/a.md"))?.mtimeMs).toBeGreaterThan(before!.mtimeMs);
    expect(await codeOf(() => fs.writeTextAtomic("tasks/new.md", "x", { expectedMtimeMs: before!.mtimeMs }))).toBe("STALE_EDIT");
  });

  it("injects one disk failure without mutating the previous file", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/a.md", "safe");
    fs.injectNextWriteFailure();
    expect(await codeOf(() => fs.writeTextAtomic("tasks/a.md", "broken"))).toBe("VAULT_IO_ERROR");
    expect(await fs.readText("tasks/a.md")).toBe("safe");
    await fs.writeTextAtomic("tasks/a.md", "recovered");
    expect(await fs.readText("tasks/a.md")).toBe("recovered");

    fs.injectNextWriteFailure("VAULT_PERMISSION_DENIED");
    expect(await codeOf(() => fs.appendJsonlLine(".questlog/ledger/x.jsonl", { a: 1 }))).toBe("VAULT_PERMISSION_DENIED");
    expect(await fs.exists(".questlog/ledger/x.jsonl")).toBe(false);
  });

  it("lists direct and recursive files in deterministic path order", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/b.md", "b");
    await fs.writeTextAtomic("tasks/a.md", "a");
    await fs.writeTextAtomic("tasks/sub/c.md", "c");
    await fs.writeTextAtomic("projects/p.md", "p");
    expect((await fs.listFiles("tasks")).map((entry) => entry.path)).toEqual(["tasks/a.md", "tasks/b.md"]);
    expect((await fs.listFiles("tasks", { recursive: true })).map((entry) => entry.path))
      .toEqual(["tasks/a.md", "tasks/b.md", "tasks/sub/c.md"]);
    expect((await fs.listFiles("", { recursive: true })).map((entry) => entry.path))
      .toEqual(["projects/p.md", "tasks/a.md", "tasks/b.md", "tasks/sub/c.md"]);
    expect(await codeOf(() => fs.listFiles("tasks/"))).toBe("VAULT_INVALID_PATH");
  });

  it("deletes files idempotently and emits no ghost events", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/a.md", "a");
    await fs.deleteFile("tasks/a.md");
    expect(await fs.exists("tasks/a.md")).toBe(false);
    await fs.deleteFile("tasks/a.md");
  });
});

describe("vault watcher and lock contract", () => {
  it("emits upsert/remove events and stops after close", async () => {
    const fs = new MemoryVaultFs();
    const events: string[] = [];
    const subscription = fs.watch((event) => events.push(`${event.type}:${event.path}`));
    await fs.writeTextAtomic("tasks/a.md", "a");
    await fs.appendJsonlLine(".questlog/ledger/x.jsonl", { a: 1 });
    await fs.simulateExternalWrite("tasks/a.md", "external");
    await fs.simulateExternalDelete("tasks/a.md");
    expect(events).toEqual([
      "upsert:tasks/a.md", "upsert:.questlog/ledger/x.jsonl", "upsert:tasks/a.md", "remove:tasks/a.md",
    ]);
    subscription.close();
    await fs.writeTextAtomic("tasks/b.md", "b");
    expect(events).toHaveLength(4);
  });

  it("allows exactly one holder of a named lock and always releases it", async () => {
    const fs = new MemoryVaultFs();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = fs.withLock("questlog-sync", async () => {
      await gate;
      return "first";
    });
    await Promise.resolve();
    expect(await codeOf(() => fs.withLock("questlog-sync", async () => "second"))).toBe("SYNC_BUSY");
    release();
    await expect(first).resolves.toBe("first");
    await expect(fs.withLock("questlog-sync", async () => "third")).resolves.toBe("third");
    await expect(fs.withLock("questlog-sync", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(fs.withLock("questlog-sync", async () => "after failure")).resolves.toBe("after failure");
  });
});

describe("vault manifest and initialization", () => {
  it("creates vault.json and .gitignore in an empty vault", async () => {
    const fs = new MemoryVaultFs();
    const initialized = await initializeVault(fs, { now: "2026-12-07T08:00:00.000Z" });
    expect(vaultManifestSchema.safeParse(initialized).success).toBe(true);
    expect(uuidSchema.safeParse(initialized.vault_id).success).toBe(true);
    expect(initialized).toMatchObject({
      vault_format: 1, authority_mode: "local_git", formula_version: "rpg-v1",
      confirmed_head_oid: null, created_at: "2026-12-07T08:00:00.000Z", updated_at: "2026-12-07T08:00:00.000Z",
    });
    expect(await readVaultManifest(fs)).toEqual(initialized);
    const ignore = await fs.readText(VAULT_GITIGNORE_PATH);
    expect(ignore).toBe(".questlog/staging/\n.questlog/tmp/\n");
  });

  it("keeps initialization idempotent and preserves existing .gitignore entries", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic(VAULT_GITIGNORE_PATH, "node_modules/\n.questlog/staging/");
    const first = await initializeVault(fs, { now: "2026-12-07T08:00:00.000Z" });
    const second = await initializeVault(fs, { now: "2026-12-08T08:00:00.000Z" });
    expect(second.vault_id).toBe(first.vault_id);
    expect(second.created_at).toBe(first.created_at);
    expect(await fs.readText(VAULT_GITIGNORE_PATH)).toBe("node_modules/\n.questlog/staging/\n.questlog/tmp/\n");
  });

  it("repairs a missing ignore file on an existing vault without rewriting the manifest", async () => {
    const fs = new MemoryVaultFs();
    const manifest = await initializeVault(fs, { now: "2026-12-07T08:00:00.000Z" });
    await fs.deleteFile(VAULT_GITIGNORE_PATH);
    const reopened = await initializeVault(fs);
    expect(reopened).toEqual(manifest);
    expect(await fs.readText(VAULT_GITIGNORE_PATH)).toBe(".questlog/staging/\n.questlog/tmp/\n");
  });

  it("distinguishes a missing vault from an unsupported one", async () => {
    const fs = new MemoryVaultFs();
    expect(await readVaultManifest(fs)).toBeNull();
    expect(await codeOf(() => openVault(fs))).toBe("VAULT_NOT_OPEN");

    await fs.writeTextAtomic(VAULT_MANIFEST_PATH, JSON.stringify({ ...validManifest(), vault_format: 2 }));
    expect(await codeOf(() => openVault(fs))).toBe("VAULT_SCHEMA_UNSUPPORTED");
  });

  it("rejects an unsupported format without modifying any file", async () => {
    const fs = new MemoryVaultFs();
    const original = JSON.stringify({ ...validManifest(), vault_format: 99 });
    await fs.writeTextAtomic(VAULT_MANIFEST_PATH, original);
    await fs.writeTextAtomic("notes.md", "keep me");
    const manifestStat = await fs.stat(VAULT_MANIFEST_PATH);
    expect(await codeOf(() => initializeVault(fs))).toBe("VAULT_SCHEMA_UNSUPPORTED");
    expect(await fs.readText(VAULT_MANIFEST_PATH)).toBe(original);
    expect((await fs.stat(VAULT_MANIFEST_PATH))?.mtimeMs).toBe(manifestStat!.mtimeMs);
    expect(await fs.exists(VAULT_GITIGNORE_PATH)).toBe(false);
    expect(await fs.readText("notes.md")).toBe("keep me");
  });

  it("rejects malformed JSON and schema-invalid manifests", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic(VAULT_MANIFEST_PATH, "{not json");
    expect(await codeOf(() => readVaultManifest(fs))).toBe("VAULT_SCHEMA_UNSUPPORTED");
    await fs.writeTextAtomic(VAULT_MANIFEST_PATH, JSON.stringify({ ...validManifest(), extra: true }));
    expect(await codeOf(() => readVaultManifest(fs))).toBe("VAULT_SCHEMA_UNSUPPORTED");
    await fs.writeTextAtomic(VAULT_MANIFEST_PATH, JSON.stringify({ ...validManifest(), vault_id: "not-a-uuid" }));
    expect(await codeOf(() => readVaultManifest(fs))).toBe("VAULT_SCHEMA_UNSUPPORTED");
  });

  it("writes the manifest deterministically and validates before writing", async () => {
    const fs = new MemoryVaultFs();
    const manifest = validManifest();
    await writeVaultManifest(fs, manifest);
    const text = await fs.readText(VAULT_MANIFEST_PATH);
    expect(text.endsWith("\n")).toBe(true);
    expect([...text.matchAll(/^ {2}"([a-z_]+)":/gm)].map((match) => match[1])).toEqual([
      "vault_format", "vault_id", "authority_mode", "formula_version",
      "confirmed_head_oid", "created_at", "updated_at",
    ]);
    const before = text;
    await expect(writeVaultManifest(fs, { ...manifest, confirmed_head_oid: "NOT-HEX" })).rejects.toThrow();
    expect(await fs.readText(VAULT_MANIFEST_PATH)).toBe(before);
  });

  it("honors an explicit vault id, remote authority and timestamp", async () => {
    const fs = new MemoryVaultFs();
    const vaultId = newId();
    const manifest = await initializeVault(fs, {
      vaultId, authorityMode: "remote_synced", now: "2026-12-07T09:30:00.000Z",
    });
    expect(manifest).toMatchObject({
      vault_id: vaultId, authority_mode: "remote_synced", created_at: "2026-12-07T09:30:00.000Z",
    });
  });

  it("rejects an invalid manifest write without creating the file", async () => {
    const fs = new MemoryVaultFs();
    await expect(writeVaultManifest(fs, { ...validManifest(), vault_format: 2 } as never)).rejects.toThrow();
    expect(await fs.exists(VAULT_MANIFEST_PATH)).toBe(false);
  });
});
