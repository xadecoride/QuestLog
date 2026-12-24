import { expect, test, type Page } from "@playwright/test";

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });

/** Minimal in-page File System Access mock backed by a Map on window. */
async function installMockPicker(page: Page): Promise<void> {
  await page.evaluate(() => {
    type FileRec = { content: string; mtime: number };
    const files = new Map<string, FileRec>();
    (window as unknown as { __mockVaultFiles: Map<string, FileRec> }).__mockVaultFiles = files;
    let clock = 1_700_000_000_000;
    const notFound = () => new DOMException("not found", "NotFoundError");
    class Writable {
      buffer = "";
      constructor(private readonly commit: (text: string) => void) {}
      async write(data: string | Uint8Array): Promise<void> {
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 8192) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        }
        this.buffer += binary;
      }
      async close(): Promise<void> { this.commit(this.buffer); }
      async abort(): Promise<void> { this.buffer = ""; }
    }
    class FileHandle {
      readonly kind = "file" as const;
      constructor(readonly name: string, private readonly path: string) {}
      async getFile() {
        const rec = files.get(this.path);
        if (!rec) throw notFound();
        const bytes = new Uint8Array(rec.content.length);
        for (let i = 0; i < rec.content.length; i += 1) bytes[i] = rec.content.charCodeAt(i) & 0xff;
        return {
          text: async () => new TextDecoder().decode(bytes),
          arrayBuffer: async () => bytes.buffer,
          size: bytes.length,
          lastModified: rec.mtime,
        };
      }
      async createWritable() {
        return new Writable((text) => { files.set(this.path, { content: text, mtime: ++clock }); });
      }
    }
    class DirHandle {
      readonly kind = "directory" as const;
      constructor(readonly name: string, private readonly prefix: string) {}
      private childPath(name: string): string { return this.prefix ? `${this.prefix}/${name}` : name; }
      async queryPermission(): Promise<string> { return "granted"; }
      async requestPermission(): Promise<string> { return "granted"; }
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const child = new DirHandle(name, this.childPath(name));
        const exists = [...files.keys()].some((p) => p.startsWith(`${child.prefix}/`));
        if (!options?.create && !exists) throw notFound();
        return child;
      }
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const path = this.childPath(name);
        if (!options?.create && !files.has(path)) throw notFound();
        if (!files.has(path)) files.set(path, { content: "", mtime: ++clock });
        return new FileHandle(name, path);
      }
      async removeEntry(name: string): Promise<void> {
        if (!files.delete(this.childPath(name))) throw notFound();
      }
      async *values() {
        const dirs = new Set<string>();
        for (const path of files.keys()) {
          if (this.prefix && !path.startsWith(`${this.prefix}/`)) continue;
          const rest = this.prefix ? path.slice(this.prefix.length + 1) : path;
          const [head] = rest.split("/");
          if (!head) continue;
          if (rest.includes("/")) dirs.add(head);
          else yield new FileHandle(head, path);
        }
        for (const dir of dirs) yield new DirHandle(dir, this.childPath(dir));
      }
    }
    (window as unknown as { showDirectoryPicker: () => Promise<DirHandle> }).showDirectoryPicker =
      async () => new DirHandle("QuestLogVault", "");
  });
}

test("vault onboarding creates and opens a vault and switches tasks to Markdown files", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await installMockPicker(page);

  await page.getByRole("button", { name: "Vault Mode" }).click();
  const dialog = page.getByRole("dialog").last();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Vault Mode переключает задачи/)).toBeVisible();

  await dialog.getByRole("button", { name: "Создать новый Vault" }).click();
  await expect(dialog.getByText(/Vault создан: QuestLogVault/)).toBeVisible({ timeout: 15_000 });

  const manifest = await page.evaluate(() => {
    const map = (window as unknown as { __mockVaultFiles: Map<string, { content: string }> }).__mockVaultFiles;
    return {
      manifest: map.get(".questlog/vault.json")?.content ?? null,
      gitignore: map.get(".gitignore")?.content ?? null,
    };
  });
  expect(manifest.manifest).not.toBeNull();
  const parsed = JSON.parse(manifest.manifest ?? "{}") as Record<string, unknown>;
  expect(parsed.vault_format).toBe(1);
  expect(parsed.formula_version).toBe("rpg-v1");
  expect(parsed.authority_mode).toBe("local_git");
  expect(parsed.vault_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(manifest.gitignore).toContain(".questlog/staging/");
  expect(manifest.gitignore).toContain(".questlog/tmp/");

  await dialog.getByRole("button", { name: "Открыть папку Vault" }).click();
  await expect(dialog.getByText(/Vault открыт: QuestLogVault/)).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByText(/local_git/)).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The UI is now backed by the selected Markdown vault: a quick-added task
  // lands in tasks/*.md and its completion stages an optimistic estimate.
  await quick(page).fill("Задача после Vault");
  await quick(page).press("Enter");
  await expect(page.getByRole("button", { name: "Задача после Vault", exact: true })).toBeVisible();
  // Focus the freshly created row explicitly: Vault writes are async, so the
  // composer's focus handoff can land after the assertion on slower runners.
  await page.locator("[data-task-key]").filter({ hasText: "Задача после Vault" }).focus();
  await page.keyboard.press("Space");
  await expect(page.getByText(/Задача завершена сразу/)).toBeVisible();

  const vaultState = await page.evaluate(() => {
    const map = (window as unknown as { __mockVaultFiles: Map<string, { content: string }> }).__mockVaultFiles;
    const decode = (content: string) => new TextDecoder().decode(Uint8Array.from(content, (char) => char.charCodeAt(0) & 0xff));
    const taskFiles = [...map.entries()].filter(([path]) => path.startsWith("tasks/"));
    return {
      tasks: taskFiles.map(([, value]) => decode(value.content)),
      estimates: decode(map.get(".questlog/staging/estimates.jsonl")?.content ?? ""),
      commands: decode(map.get(".questlog/staging/pending-commands.jsonl")?.content ?? ""),
    };
  });
  expect(vaultState.tasks).toHaveLength(1);
  expect(vaultState.tasks[0]).toContain("Задача после Vault");
  expect(vaultState.tasks[0]).toContain("status: completed");
  expect(vaultState.estimates).toContain("calculation_snapshot");
  expect(vaultState.commands).toContain("task.complete");

  // A local Git commit validates the staged economy batch, writes the
  // append-only ledger and clears staging; the UI stays available throughout.
  await page.getByRole("button", { name: "Инициализировать репозиторий" }).click();
  await expect(page.getByRole("button", { name: "Commit", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  await expect(page.getByText(/Коммит [0-9a-f]{7} создан/)).toBeVisible({ timeout: 20_000 });
  const committed = await page.evaluate(() => {
    const map = (window as unknown as { __mockVaultFiles: Map<string, { content: string }> }).__mockVaultFiles;
    const decode = (content: string) => new TextDecoder().decode(Uint8Array.from(content, (char) => char.charCodeAt(0) & 0xff));
    return {
      ledger: decode(map.get(".questlog/ledger/ledger.jsonl")?.content ?? ""),
      completions: decode(map.get(".questlog/ledger/completions.jsonl")?.content ?? ""),
      character: decode(map.get(".questlog/character.md")?.content ?? ""),
      staging: decode(map.get(".questlog/staging/pending-commands.jsonl")?.content ?? ""),
      manifest: decode(map.get(".questlog/vault.json")?.content ?? "{}"),
    };
  });
  expect(committed.ledger).toContain("\"event_type\":\"completion\"");
  expect(committed.completions).toContain("\"subject_type\":\"task\"");
  expect(committed.character).toContain("xp_total: 32");
  expect(committed.character).toContain("gold_balance: 11");
  expect(committed.staging.trim()).toBe("");
  expect(JSON.parse(committed.manifest).confirmed_head_oid).toMatch(/^[0-9a-f]{4,64}$/);
});
