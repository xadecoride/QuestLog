import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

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
      aborted = false;
      constructor(private readonly commit: (text: string) => void) {}
      async write(data: string | Uint8Array): Promise<void> {
        this.buffer += typeof data === "string" ? data : new TextDecoder().decode(data);
      }
      async close(): Promise<void> { this.commit(this.buffer); }
      async abort(): Promise<void> { this.aborted = true; this.buffer = ""; }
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

async function axe(page: Page): Promise<void> {
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
}

test("vault migration wizard copies the workspace to a picked folder and verifies economy", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  const input = quick(page);
  await input.fill("Задача для Vault");
  await input.press("Enter");
  await expect(page.getByText("Задача для Vault", { exact: true })).toBeVisible();

  await installMockPicker(page);
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Перенести в Vault…" }).click();
  await expect(page.getByRole("dialog").last()).toBeVisible();
  await axe(page);

  await page.getByRole("button", { name: "Выбрать папку Vault" }).click();
  await expect(page.getByText(/Выбрано: QuestLogVault/)).toBeVisible();
  await page.getByRole("button", { name: "Перенести в Vault", exact: true }).click();
  await expect(page.getByText("Перенос завершён и экономика проверена.")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/задач: 1/)).toBeVisible();
  await axe(page);

  const files = await page.evaluate(() => {
    const map = (window as unknown as { __mockVaultFiles: Map<string, { content: string }> }).__mockVaultFiles;
    return [...map.entries()].map(([path, rec]) => ({ path, content: rec.content }));
  });
  const taskFile = files.find((f) => f.path.startsWith("tasks/") && f.path.endsWith(".md"));
  expect(taskFile).toBeTruthy();
  expect(taskFile?.content).toContain("Задача для Vault");
  expect(files.some((f) => f.path === ".questlog/vault.json")).toBe(true);
  expect(files.some((f) => f.path === ".gitignore")).toBe(true);

  // Source workspace is untouched: the task is still in the app after reload.
  await page.reload();
  await expect(page.getByText("Задача для Vault", { exact: true })).toBeVisible();
});
