import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function listRecursive(root: string, dir = root, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await listRecursive(root, full, out);
    else out.push(relative(root, full));
  }
  return out;
}

async function makeRepo(label: string, fileName: string, content: string): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(tmpdir(), `questlog-md-${label}-`));
  await mkdir(join(dir, "tasks"), { recursive: true });
  await writeFile(join(dir, "tasks", fileName), content);
  await exec("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await exec("git", ["-c", "user.email=t@x.local", "-c", "user.name=Test", "add", "-A"], { cwd: dir });
  await exec("git", ["-c", "user.email=t@x.local", "-c", "user.name=Test", "commit", "-qm", `seed ${label}`], { cwd: dir });
  const files: Record<string, string> = {};
  for (const rel of await listRecursive(dir)) {
    const data = await readFile(join(dir, rel));
    files[rel] = data.toString("base64");
  }
  return files;
}

/** Installs a two-root mock FSA picker: successive picks return root A then B. */
async function installTwoRootPicker(page: Page, roots: Array<{ name: string; files: Record<string, string> }>): Promise<void> {
  await page.evaluate((seeds) => {
    type FileRec = { content: string; mtime: number };
    const rootMaps = seeds.map((seed) => {
      const map = new Map<string, FileRec>();
      for (const [path, b64] of Object.entries(seed.files)) {
        const binary = atob(b64);
        map.set(path, { content: binary, mtime: 1_700_000_000_000 });
      }
      return { name: seed.name, map };
    });
    let pickIndex = 0;
    let clock = 1_700_000_000_000;
    const notFound = () => new DOMException("not found", "NotFoundError");
    class Writable {
      buffer = "";
      constructor(private readonly commit: (text: string) => void) {}
      async write(data: string | Uint8Array): Promise<void> {
        if (typeof data === "string") this.buffer += data;
        else {
          let binary = "";
          for (let offset = 0; offset < data.length; offset += 8192) binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
          this.buffer += binary;
        }
      }
      async close(): Promise<void> { this.commit(this.buffer); }
      async abort(): Promise<void> { this.buffer = ""; }
    }
    class FileHandle {
      readonly kind = "file" as const;
      constructor(readonly name: string, private readonly path: string, private readonly map: Map<string, FileRec>) {}
      async getFile() {
        const rec = this.map.get(this.path);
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
        return new Writable((text) => { this.map.set(this.path, { content: text, mtime: ++clock }); });
      }
    }
    class DirHandle {
      readonly kind = "directory" as const;
      constructor(readonly name: string, private readonly prefix: string, private readonly map: Map<string, FileRec>) {}
      private childPath(name: string): string { return this.prefix ? `${this.prefix}/${name}` : name; }
      async queryPermission(): Promise<string> { return "granted"; }
      async requestPermission(): Promise<string> { return "granted"; }
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const child = new DirHandle(name, this.childPath(name), this.map);
        const exists = [...this.map.keys()].some((p) => p.startsWith(`${child.prefix}/`));
        if (!options?.create && !exists) throw notFound();
        return child;
      }
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const path = this.childPath(name);
        if (!options?.create && !this.map.has(path)) throw notFound();
        if (!this.map.has(path)) this.map.set(path, { content: "", mtime: ++clock });
        return new FileHandle(name, path, this.map);
      }
      async removeEntry(name: string): Promise<void> {
        if (!this.map.delete(this.childPath(name))) throw notFound();
      }
      async *values() {
        const dirs = new Set<string>();
        for (const path of this.map.keys()) {
          if (this.prefix && !path.startsWith(`${this.prefix}/`)) continue;
          const rest = this.prefix ? path.slice(this.prefix.length + 1) : path;
          const [head] = rest.split("/");
          if (!head) continue;
          if (rest.includes("/")) dirs.add(head);
          else yield new FileHandle(head, path, this.map);
        }
        for (const dir of dirs) yield new DirHandle(dir, this.childPath(dir), this.map);
      }
    }
    (window as unknown as { showDirectoryPicker: () => Promise<DirHandle> }).showDirectoryPicker = async () => {
      const root = rootMaps[Math.min(pickIndex++, rootMaps.length - 1)]!;
      return new DirHandle(root.name, "", root.map);
    };
  }, roots);
}

test("git panel switches between two vault folders (two devices)", async ({ page }) => {
  const [a, b] = await Promise.all([
    makeRepo("a", "alpha.md", "# Alpha\n"),
    makeRepo("b", "beta.md", "# Beta\n"),
  ]);
  await page.goto("/");
  await installTwoRootPicker(page, [
    { name: "VaultAlpha", files: a },
    { name: "VaultBeta", files: b },
  ]);

  await page.getByRole("button", { name: "Выбрать папку Vault" }).click();
  await expect(page.getByText(/VaultAlpha · main/)).toBeVisible({ timeout: 20_000 });

  await page.getByRole("button", { name: "Сменить папку" }).click();
  await expect(page.getByText(/VaultBeta · main/)).toBeVisible({ timeout: 20_000 });
  const state = await page.evaluate(async () => {
    const text = document.body.innerText;
    return text;
  });
  expect(state).toContain("изменено: 0");
  void stat;
});
