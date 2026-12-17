import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const BASE_ORIGIN = "http://127.0.0.1:4179";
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
        if (typeof data === "string") {
          this.buffer += data;
        } else {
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
  });
}

test("vault mode: zero background network while creating vault, tasks, habit and shop attempt", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto("/");
  await installMockPicker(page);
  await expect(quick(page)).toBeEnabled();

  // Create a vault through the onboarding dialog (mock folder).
  await page.getByRole("button", { name: "Vault Mode" }).click();
  await expect(page.getByRole("dialog").last()).toBeVisible();
  await page.getByRole("button", { name: "Создать новый Vault" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Vault создан" })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The Source Control panel attaches to the same folder picked during onboarding.
  await expect(page.getByText("QuestLogVault · репозиторий не инициализирован")).toBeVisible({ timeout: 15_000 });

  // Ten tasks via quick-add.
  for (let i = 1; i <= 10; i += 1) {
    await quick(page).fill(`Задача ${i}`);
    await quick(page).press("Enter");
  }
  await expect(page.getByText("Задача 10", { exact: true })).toBeVisible();

  // Habit: create and complete today's occurrence (local pending award).
  await page.getByRole("button", { name: "Привычки" }).click();
  await page.getByRole("button", { name: "Новая привычка", exact: true }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("textbox", { name: "Название привычки", exact: true }).fill("Зарядка");
  await page.getByLabel("Время", { exact: true }).fill("00:00");
  await page.getByRole("button", { name: "Создать привычку", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.getByRole("checkbox", { name: "Отметить: Зарядка", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Отметка уже сохранена: Зарядка", exact: true })).toBeChecked();

  // Shop: pending gold exists but is not spendable without confirmation.
  await page.keyboard.press("5");
  await expect(page.getByRole("heading", { name: "Магазин", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/доступно к покупке|ждёт сервер/).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);

  const externalOrApi = requests.filter((url) => !url.startsWith(BASE_ORIGIN) || url.includes("/api/"));
  expect(externalOrApi).toEqual([]);
  expect(requests.filter((url) => url.includes("/api/"))).toEqual([]);
});
