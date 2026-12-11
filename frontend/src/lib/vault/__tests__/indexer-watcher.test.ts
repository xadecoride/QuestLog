import { describe, expect, it, vi } from "vitest";
import { MemoryVaultFs } from "../fs";
import { VaultIndexer, type VaultDocumentParser } from "../indexer";
import { EchoSuppressionRegistry, VaultWatcher } from "../watcher";

const ID_A = "0193a4f2-7c41-7b20-9a10-4f21c088e101";
const ID_B = "0193a4f2-7c41-7b20-9a10-4f21c088e102";

function doc(id: string, title: string, extra = ""): string {
  return `---\nql_schema: 1\nid: "${id}"\ntitle: "${title}"\n---\n${extra}body of ${title}\n`;
}

/** Minimal fake parser: stands in for the real frontmatter parser (5.2.01). */
function fakeParser(counter?: { calls: number }): VaultDocumentParser {
  return {
    parse: (_path, text) => {
      if (counter) counter.calls += 1;
      if (text.includes("BROKEN_YAML")) throw new Error("bad yaml at line 3");
      const match = text.match(/^id:\s*"([^"]+)"/m);
      const title = text.match(/^title:\s*"([^"]+)"/m)?.[1] ?? null;
      return { entityId: match?.[1] ?? null, data: { title } };
    },
  };
}

async function tick(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function setup(options: { debounceMs?: number } = {}) {
  const fs = new MemoryVaultFs();
  const counter = { calls: 0 };
  const indexer = new VaultIndexer(fs, fakeParser(counter));
  const watcher = new VaultWatcher(fs, { debounceMs: options.debounceMs ?? 10 });
  indexer.attachWatcher(watcher);
  watcher.start();
  return { fs, indexer, watcher, counter };
}

describe("VaultIndexer + VaultWatcher", () => {
  it("initialize indexes documents, entity ids and fingerprints", async () => {
    const { fs, indexer } = setup();
    await fs.writeTextAtomic("tasks/a--1.md", doc(ID_A, "Alpha"));
    await fs.writeTextAtomic("tasks/b--2.md", doc(ID_B, "Beta"));
    await fs.writeTextAtomic(".questlog/ledger/ledger.jsonl", "{\"x\":1}\n");
    const snapshot = await indexer.initialize();
    expect(snapshot.documents.size).toBe(2);
    expect(snapshot.byEntityId.get(ID_A)).toBe("tasks/a--1.md");
    expect(snapshot.fingerprints.get("tasks/a--1.md")).toMatchObject({ entityId: ID_A, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(snapshot.diagnostics.corruptedFiles).toEqual([]);
  });

  it("getSnapshot returns a stable reference between revisions", async () => {
    const { fs, indexer } = setup();
    await fs.writeTextAtomic("tasks/a.md", doc(ID_A, "Alpha"));
    await indexer.initialize();
    const first = indexer.getSnapshot();
    expect(indexer.getSnapshot()).toBe(first);
    await indexer.handleEvents([]);
    expect(indexer.getSnapshot()).toBe(first);
  });

  it("external edit reaches the snapshot quickly (<300ms) and reparses once", async () => {
    const { fs, indexer, counter } = setup({ debounceMs: 10 });
    await fs.writeTextAtomic("tasks/a.md", doc(ID_A, "Alpha"));
    await indexer.initialize();
    counter.calls = 0;
    const started = Date.now();
    await fs.simulateExternalWrite("tasks/a.md", doc(ID_A, "Alpha edited"));
    await tick(60);
    const elapsed = Date.now() - started;
    const document = indexer.getSnapshot().documents.get("tasks/a.md");
    expect(document?.data).toEqual({ title: "Alpha edited" });
    expect(elapsed).toBeLessThan(300);
    expect(counter.calls).toBe(1);
  });

  it("rename: same entity id at a new path replaces the old path atomically", async () => {
    const { fs, indexer } = setup();
    const content = doc(ID_A, "Alpha", "keep me\n");
    await fs.writeTextAtomic("tasks/old-name--11111111.md", content);
    await indexer.initialize();
    // Obsidian rename: new file appears, old file disappears (one batch).
    await fs.simulateExternalWrite("tasks/new-name--22222222.md", content);
    await fs.simulateExternalDelete("tasks/old-name--11111111.md");
    await tick(60);
    const snapshot = indexer.getSnapshot();
    expect(snapshot.documents.has("tasks/old-name--11111111.md")).toBe(false);
    expect(snapshot.byEntityId.get(ID_A)).toBe("tasks/new-name--22222222.md");
    expect(snapshot.documents.get("tasks/new-name--22222222.md")?.data).toEqual({ title: "Alpha" });
    expect(snapshot.documents.get("tasks/new-name--22222222.md")?.text).toContain("keep me");
  });

  it("own writes are echo-suppressed: no second parse of the same bytes", async () => {
    const { indexer, counter } = setup();
    await indexer.initialize();
    counter.calls = 0;
    await indexer.writeText("tasks/own.md", doc(ID_A, "Mine"));
    expect(counter.calls).toBe(1);
    await tick(60); // watcher echo arrives here
    expect(counter.calls).toBe(1);
    expect(indexer.getSnapshot().documents.get("tasks/own.md")?.data).toEqual({ title: "Mine" });
  });

  it("external edit after own write still applies", async () => {
    const { fs, indexer } = setup();
    await indexer.initialize();
    await indexer.writeText("tasks/own.md", doc(ID_A, "Mine"));
    await tick(60);
    await fs.simulateExternalWrite("tasks/own.md", doc(ID_A, "Theirs"));
    await tick(60);
    expect(indexer.getSnapshot().documents.get("tasks/own.md")?.data).toEqual({ title: "Theirs" });
  });

  it("own delete applies locally and its remove echo is a no-op", async () => {
    const { fs, indexer } = setup();
    await fs.writeTextAtomic("tasks/a.md", doc(ID_A, "Alpha"));
    await indexer.initialize();
    await indexer.deleteText("tasks/a.md");
    expect(indexer.getSnapshot().documents.has("tasks/a.md")).toBe(false);
    await tick(60);
    expect(indexer.getSnapshot().documents.has("tasks/a.md")).toBe(false);
    expect(indexer.getSnapshot().byEntityId.has(ID_A)).toBe(false);
  });

  it("broken YAML is isolated in diagnostics; other documents stay usable and it can heal", async () => {
    const { fs, indexer } = setup();
    await fs.writeTextAtomic("tasks/good.md", doc(ID_A, "Good"));
    await fs.writeTextAtomic("tasks/bad.md", doc(ID_B, "Bad"));
    await indexer.initialize();
    await fs.simulateExternalWrite("tasks/bad.md", "---\nBROKEN_YAML: [\n");
    await tick(60);
    let snapshot = indexer.getSnapshot();
    expect(snapshot.diagnostics.corruptedFiles).toEqual([
      expect.objectContaining({ path: "tasks/bad.md", code: "PARSE_ERROR" }),
    ]);
    expect(snapshot.documents.get("tasks/good.md")?.data).toEqual({ title: "Good" });
    expect(snapshot.documents.has("tasks/bad.md")).toBe(false);
    await fs.simulateExternalWrite("tasks/bad.md", doc(ID_B, "Fixed"));
    await tick(60);
    snapshot = indexer.getSnapshot();
    expect(snapshot.diagnostics.corruptedFiles).toEqual([]);
    expect(snapshot.documents.get("tasks/bad.md")?.data).toEqual({ title: "Fixed" });
  });

  it("watcher batches a burst into one listener call (debounce coalescing)", async () => {
    const fs = new MemoryVaultFs();
    const watcher = new VaultWatcher(fs, { debounceMs: 15 });
    const batches: number[][] = [];
    watcher.subscribe((events) => batches.push(events.map((e) => e.path.length)));
    watcher.start();
    await fs.simulateExternalWrite("tasks/1.md", "one");
    await fs.simulateExternalWrite("tasks/2.md", "two");
    await fs.simulateExternalWrite("tasks/1.md", "one updated");
    await tick(80);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    watcher.stop();
  });

  it("external remove deletes the document and its entity mapping", async () => {
    const { fs, indexer } = setup();
    await fs.writeTextAtomic("tasks/a.md", doc(ID_A, "Alpha"));
    await indexer.initialize();
    await fs.simulateExternalDelete("tasks/a.md");
    await tick(60);
    const snapshot = indexer.getSnapshot();
    expect(snapshot.documents.has("tasks/a.md")).toBe(false);
    expect(snapshot.byEntityId.has(ID_A)).toBe(false);
    expect(snapshot.fingerprints.has("tasks/a.md")).toBe(false);
  });

  it("rescan (focus fallback) picks up changes without re-reading unchanged files", async () => {
    const fs = new MemoryVaultFs();
    const counter = { calls: 0 };
    const indexer = new VaultIndexer(fs, fakeParser(counter));
    await fs.writeTextAtomic("tasks/a.md", doc(ID_A, "Alpha"));
    await fs.writeTextAtomic("tasks/b.md", doc(ID_B, "Beta"));
    await indexer.initialize();
    counter.calls = 0;
    // Change hits disk with no watcher attached to the indexer.
    await fs.simulateExternalWrite("tasks/b.md", doc(ID_B, "Beta v2"));
    await indexer.rescan();
    expect(counter.calls).toBe(1); // only Beta reparsed
    expect(indexer.getSnapshot().documents.get("tasks/b.md")?.data).toEqual({ title: "Beta v2" });
    await fs.simulateExternalDelete("tasks/a.md");
    await indexer.rescan();
    expect(indexer.getSnapshot().documents.has("tasks/a.md")).toBe(false);
  });

  it("snapshot subscribers are notified once per applied batch", async () => {
    const { fs, indexer } = setup();
    await fs.writeTextAtomic("tasks/a.md", doc(ID_A, "Alpha"));
    await indexer.initialize();
    const seen = vi.fn();
    const unsubscribe = indexer.subscribe((snapshot) => seen(snapshot.revision));
    await fs.simulateExternalWrite("tasks/a.md", doc(ID_A, "Alpha 2"));
    await fs.simulateExternalWrite("tasks/a.md", doc(ID_A, "Alpha 3"));
    await tick(80);
    expect(seen).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe("EchoSuppressionRegistry", () => {
  it("matches once, expires by TTL, and respects capacity", async () => {
    let now = 1_000;
    const registry = new EchoSuppressionRegistry({ ttlMs: 100, capacity: 2, now: () => now });
    registry.noteOwnWrite("a.md", "h1");
    expect(registry.consumeIfEcho("a.md", "h1")).toBe(true);
    expect(registry.consumeIfEcho("a.md", "h1")).toBe(false);
    registry.noteOwnWrite("b.md", "h2");
    now += 200; // expired
    expect(registry.consumeIfEcho("b.md", "h2")).toBe(false);
    registry.noteOwnWrite("c.md", "h3");
    registry.noteOwnWrite("d.md", "h4");
    registry.noteOwnWrite("e.md", "h5"); // evicts c.md (capacity 2)
    expect(registry.consumeIfEcho("c.md", "h3")).toBe(false);
    expect(registry.consumeIfEcho("e.md", "h5")).toBe(true);
    registry.noteOwnDelete("f.md");
    expect(registry.consumeIfOwnDelete("f.md")).toBe(true);
  });
});
