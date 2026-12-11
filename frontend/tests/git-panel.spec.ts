import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const MARKER_FILE = "tasks/conflict.md";
const MARKER_TEXT = "---\nql_schema: 1\ntype: task\nid: \"0193a4f2-7c41-7b20-9a10-4f21c088e101\"\n---\n<<<<<<< ours\nмоя версия\n=======\nчужая версия\n>>>>>>> theirs\n";

/** Minimal in-page File System Access mock backed by a Map on window. */
async function installMockPicker(page: Page, seed: Record<string, string>): Promise<void> {
  await page.evaluate((seedFiles) => {
    type FileRec = { content: string; mtime: number };
    const files = new Map<string, FileRec>();
    for (const [path, content] of Object.entries(seedFiles)) files.set(path, { content, mtime: 1_700_000_000_000 });
    (window as unknown as { __mockVaultFiles: Map<string, FileRec> }).__mockVaultFiles = files;
    let clock = 1_700_000_000_000;
    const notFound = () => new DOMException("not found", "NotFoundError");
    class Writable {
      buffer = "";
      constructor(private readonly commit: (text: string) => void) {}
      async write(data: string | Uint8Array): Promise<void> {
        if (typeof data === "string") {
          this.buffer += data;
        } else {
          // Store bytes losslessly as latin1 text.
          let binary = "";
          for (let offset = 0; offset < data.length; offset += 8192) {
            binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
          }
          this.buffer += binary;
        }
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
  }, seed);
}

async function axe(page: Page): Promise<void> {
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
}

test("git panel initializes a repo and resolves a marker conflict from the keyboard", async ({ page }) => {
  await page.goto("/");
  await installMockPicker(page, { [MARKER_FILE]: MARKER_TEXT });

  const choose = page.getByRole("button", { name: "Выбрать папку Vault" });
  await expect(choose).toBeVisible();
  await choose.click();
  await expect(page.getByRole("button", { name: "Инициализировать репозиторий" })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Инициализировать репозиторий" }).click();

  await expect(page.getByText(/Конфликты \(1\)/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Разрешить" }).click();
  const dialog = page.getByRole("dialog").last();
  await expect(dialog).toBeVisible();
  await axe(page);

  const manual = dialog.getByLabel("Ручная версия файла", { exact: true });
  await manual.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Исправлено вручную\n");
  await page.keyboard.press("Control+Enter");

  await expect(page.getByText(/Конфликты \(/)).toHaveCount(0, { timeout: 15_000 });
  const stored = await page.evaluate((path) => {
    const map = (window as unknown as { __mockVaultFiles: Map<string, { content: string }> }).__mockVaultFiles;
    return map.get(path)?.content ?? null;
  }, MARKER_FILE);
  expect(stored).toBe("Исправлено вручную\n");
  await axe(page);
});
