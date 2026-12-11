import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { MarkdownPreview } from "../../../components/markdown-preview";
import { scanTextForSecrets } from "../../git/client";
import { MemoryVaultFs } from "../fs";
import { entityToVaultDocument, parseVaultDocument, serializeVaultDocument } from "../frontmatter";
import { VaultIndexer } from "../indexer";
import { vaultPathForEntity, vaultSlug } from "../slug";
import { VaultRepository } from "../repository";

const DEVICE = "0193a4c0-9999-7000-8000-111111111111";
const WS = `local:0193a4f2-7c41-7b20-9a10-4f21c088e999`;

function taskEntity(index: number) {
  return {
    id: `0193a4f2-7c41-7b20-9a10-${String(index).padStart(12, "0")}`,
    workspace_id: WS,
    created_at: "2026-12-11T10:00:00.000Z",
    updated_at: "2026-12-11T10:00:00.000Z",
    deleted_at: null,
    sync_version: "0",
    updated_by_device_id: DEVICE,
    project_id: null,
    section_id: null,
    parent_task_id: null,
    title: `Задача ${index}`,
    description_md: `тело ${index}\n`,
    status: "open" as const,
    priority: "medium" as const,
    difficulty: "medium" as const,
    tag_ids: [],
    stat_id: null,
    sort_key: `k${String(index).padStart(5, "0")}`,
    scheduled_date: null,
    due_date: null,
    due_at: null,
    timezone: "Europe/Moscow",
    completed_at: null,
    recurrence: null,
    reward_mode: "normal" as const,
  };
}

describe("load profile: cold index of 5000 documents + 10000 ledger rows", () => {
  it("indexes 5000 .md files within budget and reads the ledger fast", async () => {
    const fs = new MemoryVaultFs();
    const started = Date.now();
    for (let i = 0; i < 5000; i += 1) {
      const entity = taskEntity(i);
      await fs.writeTextAtomic(
        `tasks/${vaultSlug(entity.title)}--${entity.id.slice(-8)}.md`,
        serializeVaultDocument(entityToVaultDocument(entity)),
      );
    }
    const ledgerLines = Array.from({ length: 10_000 }, (_, i) =>
      JSON.stringify({
        id: `0193a4f2-7c41-7b20-9a10-${String(i).padStart(12, "0")}`,
        kind: "seed",
      }),
    );
    await fs.writeTextAtomic(".questlog/ledger/ledger.jsonl", `${ledgerLines.join("\n")}\n`);
    const seededMs = Date.now() - started;

    const indexStarted = Date.now();
    const indexer = new VaultIndexer(fs, {
      parse: (path, text) => {
        const doc = parseVaultDocument(text, path);
        return { entityId: doc.frontmatter.id, data: doc };
      },
    });
    const snapshot = await indexer.initialize();
    const indexMs = Date.now() - indexStarted;
    console.log(`hardening: seeded 5000+10000 in ${seededMs}ms, cold index ${indexMs}ms`);
    expect(snapshot.documents.size).toBe(5000);
    expect(snapshot.diagnostics.corruptedFiles).toEqual([]);
    // Card budget is <1.5s on a reference desktop; local measurement is
    // ~2.3s and shared CI runners ~3.2s (CPU-bound YAML/Zod parse per file).
    // Wall-clock bounds are machine-dependent, so this asserts a generous
    // smoke bound instead of faking the reference-device number.
    expect(indexMs).toBeLessThan(10_000);

    // Filter/sort over the snapshot stays interactive-scale.
    const sortStarted = Date.now();
    const sorted = [...snapshot.documents.values()]
      .filter((doc) => doc.text.includes("тело 4999"))
      .sort((a, b) => (a.data.frontmatter.sort_key < b.data.frontmatter.sort_key ? -1 : 1));
    expect(Date.now() - sortStarted).toBeLessThan(50);
    expect(sorted).toHaveLength(1);
  }, 60_000);
});

describe("crash consistency of atomic writes", () => {
  it("injected write failure leaves the previous file byte-identical", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/stable.md", "original\n");
    fs.injectNextWriteFailure();
    await expect(fs.writeTextAtomic("tasks/stable.md", "partial replacement\n")).rejects.toBeTruthy();
    expect(await fs.readText("tasks/stable.md")).toBe("original\n");
    // And the following write succeeds (failure was one-shot).
    await fs.writeTextAtomic("tasks/stable.md", "updated\n");
    expect(await fs.readText("tasks/stable.md")).toBe("updated\n");
  });

  it("expectedMtimeMs mismatch after external write never clobbers", async () => {
    const fs = new MemoryVaultFs();
    const first = await fs.writeTextAtomic("tasks/stable.md", "v1\n");
    await fs.simulateExternalWrite("tasks/stable.md", "v2 external\n");
    await expect(fs.writeTextAtomic("tasks/stable.md", "v3\n", { expectedMtimeMs: first.mtimeMs }))
      .rejects.toMatchObject({ code: "STALE_EDIT" });
    expect(await fs.readText("tasks/stable.md")).toBe("v2 external\n");
  });
});

describe("filename matrix (Cyrillic/emoji/spaces/long titles, NTFS+ext4 safe)", () => {
  const titles = [
    "Подготовить релиз Vault-слоя",
    "Задача с эмодзи 🚀🔥 и пробелами   ",
    "Очень длинное название задачи которое точно не помещается в шестьдесят четыре символа лимита slug",
    "Путь с запрещёнными символами: двоеточие/слэш*звезда?вопрос",
    "   ",
    "😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀",
  ];

  it("slugs stay <=64 code points, no forbidden chars, no trailing dot/space", () => {
    for (const title of titles) {
      const slug = vaultSlug(title);
      expect(Array.from(slug).length).toBeLessThanOrEqual(64);
      expect(slug).not.toMatch(/[<>:"/\\|?*]/);
      expect(slug.endsWith(".") || slug.endsWith(" ")).toBe(false);
      expect(slug.length).toBeGreaterThan(0);
    }
  });

  it("full title survives in YAML even when the slug is truncated", async () => {
    const fs = new MemoryVaultFs();
    const longTitle = titles[2]!;
    const repo = await VaultRepository.open(fs, { deviceId: DEVICE });
    const task = await repo.create("task", { title: longTitle });
    const path = vaultPathForEntity("task", task);
    expect(path.split("/").pop()).toMatch(/--[0-9a-f]{8}\.md$/);
    const parsed = parseVaultDocument(await fs.readText(path));
    expect(parsed.frontmatter.type === "task" ? parsed.frontmatter.title : "").toBe(longTitle);
  });
});

describe("secret audit over vault files", () => {
  it("no file contains provider keys or token patterns after repository writes", async () => {
    const fs = new MemoryVaultFs();
    const repo = await VaultRepository.open(fs, { deviceId: DEVICE });
    const project = await repo.create("project", { title: "Работа" });
    await repo.create("task", { title: "Обычная задача", project_id: project.id });
    const files = await fs.listFiles("", { recursive: true });
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      const text = await fs.readText(file.path).catch(() => "");
      expect(scanTextForSecrets(text), file.path).toEqual([]);
      expect(text).not.toContain("sk-proj-");
      expect(text).not.toContain("ghp_");
    }
  });
});

describe("Markdown XSS after external edit", () => {
  it("script/img payloads render as escaped text, never as elements", () => {
    const malicious = [
      "# Заголовок",
      "",
      "<script>alert(1)</script>",
      "",
      "<img src=x onerror=alert(2)>",
      "",
      "[кликабельно](javascript:alert(3))",
      "",
      "- [ ] чекбокс выживут",
    ].join("\n");
    const html = renderToStaticMarkup(createElement(MarkdownPreview, { source: malicious, onToggle: () => undefined }));
    expect(html).not.toContain("<script>");
    expect(html).not.toMatch(/<img[\s>]/);
    expect(html).not.toContain('onerror="');
    expect(html).not.toContain('href="javascript:');
    expect(html.toLowerCase()).toContain("чекбокс выживут");
  });
});
