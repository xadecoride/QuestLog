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
        this.buffer += typeof data === "string" ? data : new TextDecoder().decode(data);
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
        return {
          text: async () => rec.content,
          size: new TextEncoder().encode(rec.content).length,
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

test("vault onboarding creates and opens a vault folder without switching the Dexie task store", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await installMockPicker(page);

  await page.getByRole("button", { name: "Vault Mode" }).click();
  const dialog = page.getByRole("dialog").last();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Сейчас список задач интерфейса хранится/)).toBeVisible();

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

  // Vault Mode currently only prepares the folder; the main task list still
  // works against IndexedDB until the UI switch lands.
  await quick(page).fill("Задача после Vault");
  await quick(page).press("Enter");
  await expect(page.getByRole("button", { name: "Задача после Vault", exact: true })).toBeVisible();
  const remaining = await page.evaluate(() => {
    const map = (window as unknown as { __mockVaultFiles: Map<string, { content: string }> }).__mockVaultFiles;
    return [...map.keys()].filter((path) => path.startsWith("tasks/"));
  });
  expect(remaining).toEqual([]);
});
