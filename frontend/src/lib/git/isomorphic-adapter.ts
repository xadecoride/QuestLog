import * as git from "isomorphic-git";
import defaultHttp from "isomorphic-git/http/web";
import { DomainError, GitError } from "../domain/errors";
import type { VaultFs } from "../vault/fs";
import { ensureVaultGitignore } from "../vault/manifest";
import { hasConflictMarkers } from "../vault/frontmatter";
import {
  assertNoSecrets, type GitClient, type GitCloneOptions, type GitCommitOptions,
  type GitConflictInfo, type GitConflictResolution, type GitFileDiff, type GitStatusResult,
} from "./client";

// IsomorphicGitClient (atom 6.1.01): isomorphic-git over any VaultFs.
// Binary Git objects need byte-exact storage: adapters with
// readBytes/writeBytesAtomic (Memory, Browser FSA, Tauri) store the real
// `.git` layout; text-only adapters (Android SAF mirror) base64-encode the
// binary object files transparently. Remote URLs are sanitized so tokens
// never land in `.git/config`; credentials come from the injected `onAuth`
// callback (keychain-backed in the Tauri shell, 6.3).

type GitFs = Parameters<typeof git.init>[0]["fs"];

function enoent(): Error & { code: string } {
  return Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
}

function normalizeGitPath(path: string): string {
  const parts: string[] = [];
  for (const segment of path.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") { parts.pop(); continue; }
    parts.push(segment);
  }
  return parts.join("/");
}

function isBinaryGitPath(path: string): boolean {
  return path.startsWith(".git/objects/") || path === ".git/index";
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  const chunk = 8192;
  for (let offset = 0; offset < data.length; offset += chunk) {
    binary += String.fromCharCode(...data.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text.trim());
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

function inoForPath(path: string): number {
  let hash = 5381;
  for (let index = 0; index < path.length; index += 1) hash = ((hash * 33) ^ path.charCodeAt(index)) >>> 0;
  return hash % 2_147_483_647;
}

/**
 * Bridges a VaultFs to the promise-style fs interface isomorphic-git expects.
 * Paths are vault-relative; "/" and "" both mean the vault root.
 */
export function vaultFsForGit(fs: VaultFs): GitFs {
  const binarySafe = typeof fs.readBytes === "function" && typeof fs.writeBytesAtomic === "function";
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  async function readBytesOf(path: string): Promise<Uint8Array> {
    const rel = normalizeGitPath(path);
    if (binarySafe) {
      try {
        return await fs.readBytes!(rel);
      } catch (error) {
        if (error instanceof DomainError && error.code === "NOT_FOUND") throw enoent();
        throw error;
      }
    }
    let text: string;
    try {
      text = await fs.readText(rel);
    } catch (error) {
      if (error instanceof DomainError && error.code === "NOT_FOUND") throw enoent();
      throw error;
    }
    return isBinaryGitPath(rel) ? base64ToBytes(text) : encoder.encode(text);
  }

  async function writeData(path: string, data: string | Uint8Array): Promise<void> {
    const rel = normalizeGitPath(path);
    if (rel === "") throw enoent();
    if (binarySafe) {
      const bytes = typeof data === "string" ? encoder.encode(data) : data;
      await fs.writeBytesAtomic!(rel, bytes);
      return;
    }
    if (typeof data === "string") await fs.writeTextAtomic(rel, data);
    else if (isBinaryGitPath(rel)) await fs.writeTextAtomic(rel, bytesToBase64(data));
    else await fs.writeTextAtomic(rel, decoder.decode(data));
  }

  const promises = {
    async readFile(path: string, options?: { encoding?: string } | string) {
      const encoding = typeof options === "string" ? options : options?.encoding;
      const bytes = await readBytesOf(path);
      return encoding ? decoder.decode(bytes) : bytes;
    },
    async writeFile(path: string, data: string | Uint8Array) {
      await writeData(path, data);
    },
    async unlink(path: string) {
      const rel = normalizeGitPath(path);
      if (!(await fs.exists(rel))) throw enoent();
      await fs.deleteFile(rel);
    },
    async readdir(path: string): Promise<string[]> {
      const rel = normalizeGitPath(path);
      const stat = rel === "" ? { kind: "directory" as const } : await fs.stat(rel);
      if (!stat) throw enoent();
      if (stat.kind !== "directory") throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
      const all = await fs.listFiles(rel, { recursive: true });
      const names = new Set<string>();
      for (const file of all) {
        const rest = rel === "" ? file.path : file.path.slice(rel.length + 1);
        const [head] = rest.split("/");
        if (head) names.add(head);
      }
      return [...names].sort();
    },
    async mkdir(_path: string) {
      void _path;
      // Vault directories are implicit (created by file writes).
      return undefined;
    },
    async rmdir(_path: string) {
      void _path;
      return undefined;
    },
    async stat(path: string) {
      const rel = normalizeGitPath(path);
      const stat = rel === "" ? { kind: "directory" as const, size: 0, mtimeMs: 0 } : await fs.stat(rel);
      if (!stat) throw enoent();
      const mtimeMs = "mtimeMs" in stat ? stat.mtimeMs : 0;
      const isDir = stat.kind === "directory";
      return {
        ctimeSeconds: Math.floor(mtimeMs / 1000),
        ctimeNanoseconds: (mtimeMs % 1000) * 1_000_000,
        mtimeSeconds: Math.floor(mtimeMs / 1000),
        mtimeNanoseconds: (mtimeMs % 1000) * 1_000_000,
        dev: 0,
        ino: inoForPath(rel || "/"),
        mode: isDir ? 0o40755 : 0o100644,
        uid: 0,
        gid: 0,
        size: "size" in stat ? stat.size : 0,
        isDirectory: () => isDir,
        isFile: () => !isDir,
        isSymbolicLink: () => false,
      };
    },
    async lstat(path: string) {
      return promises.stat(path);
    },
    async readlink(_path: string): Promise<string> {
      void _path;
      throw enoent();
    },
    async symlink(_target: string, _path: string): Promise<void> {
      void _target;
      void _path;
      // Vault files are regular files; symlinks are not materialized.
      throw Object.assign(new Error("ENOSYS: symlinks unsupported"), { code: "ENOSYS" });
    },
  };
  return { promises } as unknown as GitFs;
}

function sanitizeRemoteUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function mapGitError(error: unknown): unknown {
  if (error instanceof DomainError) return error;
  const code = (error as { code?: string })?.code ?? (error as { name?: string })?.name ?? "";
  const message = error instanceof Error ? error.message : "";
  if (code === "NotFoundError" || message.includes("ENOENT") || message.includes("no HEAD")) {
    return new GitError("GIT_NOT_REPO");
  }
  if (code === "MissingRefError" || code === "EmptyRepoError" || code === "NotInRepoError") {
    return new GitError("GIT_NOT_REPO");
  }
  return new GitError("GIT_IO_ERROR");
}

export interface IsomorphicGitClientOptions {
  remotes?: Record<string, VaultFs>;
  http?: typeof defaultHttp;
  onAuth?: (url: string) => { username?: string; password?: string } | void | Promise<{ username?: string; password?: string } | void>;
  author?: { name: string; email: string };
}

export class IsomorphicGitClient implements GitClient {
  private readonly gitFs: GitFs;
  private readonly dir = "/";
  private readonly remoteName = "origin";

  constructor(
    private readonly fs: VaultFs,
    private readonly options: IsomorphicGitClientOptions = {},
  ) {
    this.gitFs = vaultFsForGit(fs);
  }

  private args(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { fs: this.gitFs, dir: this.dir, ...extra };
  }

  private author() {
    return this.options.author ?? { name: "QuestLog", email: "questlog@localhost" };
  }

  private async headOid(): Promise<string | null> {
    try {
      return await git.resolveRef({ ...this.args(), ref: "HEAD" } as never) as string;
    } catch {
      return null;
    }
  }

  private async currentBranchName(): Promise<string | null> {
    try {
      return (await git.currentBranch({ ...this.args(), fullname: false } as never) as string | undefined) ?? null;
    } catch {
      return null;
    }
  }

  async init(): Promise<{ oid: string | null }> {
    try {
      await git.init({ ...this.args(), defaultBranch: "main", bare: false } as never);
      await ensureVaultGitignore(this.fs);
      return { oid: await this.headOid() };
    } catch (error) {
      throw mapGitError(error);
    }
  }

  async clone(cloneOptions: GitCloneOptions): Promise<{ oid: string }> {
    try {
      const url = sanitizeRemoteUrl(cloneOptions.url);
      if (url.startsWith("memory://")) {
        const oid = await this.cloneFromMemory(url.slice("memory://".length), cloneOptions.ref);
        return { oid };
      }
      await git.clone({
        ...this.args(),
        url,
        ref: cloneOptions.ref,
        depth: cloneOptions.depth,
        singleBranch: false,
        http: this.options.http ?? defaultHttp,
        onAuth: this.options.onAuth ? async (u: string) => (await this.options.onAuth!(u)) ?? {} : undefined,
      } as never);
      await ensureVaultGitignore(this.fs);
      const oid = await this.headOid();
      if (!oid) throw new GitError("GIT_IO_ERROR");
      return { oid };
    } catch (error) {
      throw mapGitError(error);
    }
  }

  private async cloneFromMemory(name: string, ref?: string): Promise<string> {
    const remoteFs = this.options.remotes?.[name];
    if (!remoteFs) throw new GitError("GIT_NOT_REPO");
    const remoteGitFs = vaultFsForGit(remoteFs);
    await git.init({ ...this.args(), defaultBranch: "main" } as never);
    const remoteHead = await readHeadRef(remoteFs);
    const branch = ref ?? remoteHead.branch;
    const oid = await git.resolveRef({ fs: remoteGitFs, dir: "/", ref: `refs/heads/${branch}` } as never) as string;
    await copyReachableObjects(remoteGitFs, this.gitFs, oid);
    await git.writeRef({ ...this.args(), ref: `refs/heads/${branch}`, value: oid, force: true } as never);
    await git.addRemote({ ...this.args(), remote: this.remoteName, url: `memory://${name}` } as never);
    await git.checkout({ ...this.args(), ref: branch, force: true } as never);
    await ensureVaultGitignore(this.fs);
    return oid;
  }

  async status(): Promise<GitStatusResult> {
    try {
      if (!(await this.fs.exists(".git/HEAD"))) throw new GitError("GIT_NOT_REPO");
      const rows = await git.statusMatrix(this.args() as never) as Array<[string, number, number, number]>;
      const staged: string[] = [];
      const unstaged: string[] = [];
      const untracked: string[] = [];
      const conflicts: string[] = [];
      for (const [path, head, workdir, stage] of rows) {
        if (head === 0 && workdir === 2 && stage === 0) untracked.push(path);
        if (stage === 2) staged.push(path);
        else if (workdir === 2 && stage !== 2) unstaged.push(path);
        if (head === 2 && workdir === 2 && stage === 0) conflicts.push(path);
      }
      const branch = await this.currentBranchName();
      const { ahead, behind } = await this.aheadBehind(branch);
      return {
        branch,
        headOid: await this.headOid(),
        staged: staged.sort(), unstaged: unstaged.sort(), untracked: untracked.sort(), conflicts: conflicts.sort(),
        ahead, behind,
      };
    } catch (error) {
      throw mapGitError(error);
    }
  }

  private async aheadBehind(branch: string | null): Promise<{ ahead: number; behind: number }> {
    if (!branch) return { ahead: 0, behind: 0 };
    try {
      const remoteRef = `${this.remoteName}/${branch}`;
      const remoteOid = await git.resolveRef({ ...this.args(), ref: remoteRef } as never) as string;
      const localOid = await git.resolveRef({ ...this.args(), ref: "HEAD" } as never) as string;
      const countReachableOnly = async (tip: string, exclude: string): Promise<number> => {
        const excluded = new Set(await collectCommits(this.gitFs, exclude));
        let count = 0;
        for (const oid of await collectCommits(this.gitFs, tip)) if (!excluded.has(oid)) count += 1;
        return count;
      };
      return {
        ahead: await countReachableOnly(localOid, remoteOid),
        behind: await countReachableOnly(remoteOid, localOid),
      };
    } catch {
      return { ahead: 0, behind: 0 };
    }
  }

  async getRepoState(): Promise<GitStatusResult> {
    return this.status();
  }

  async diff(path?: string): Promise<GitFileDiff[]> {
    try {
      const rows = await git.statusMatrix(this.args() as never) as Array<[string, number, number, number]>;
      const headOid = await this.headOid();
      const result: GitFileDiff[] = [];
      for (const [filePath, head, workdir] of rows) {
        if (path && filePath !== path) continue;
        if (head === 1 && workdir === 1) continue;
        if (head === 0 && workdir === 0) continue;
        const before = headOid && head !== 0 ? await this.readBlobAt(headOid, filePath) : null;
        const after = workdir !== 0 ? await this.readWorktree(filePath) : null;
        result.push({
          path: filePath,
          status: head === 0 ? "added" : workdir === 0 ? "deleted" : "modified",
          before, after,
        });
      }
      return result.sort((a, b) => (a.path < b.path ? -1 : 1));
    } catch (error) {
      throw mapGitError(error);
    }
  }

  private async readBlobAt(ref: string, path: string): Promise<string | null> {
    try {
      const result = await git.readBlob({ ...this.args(), oid: ref, filepath: path } as never) as { blob: Uint8Array };
      return new TextDecoder().decode(result.blob);
    } catch {
      return null;
    }
  }

  private async readWorktree(path: string): Promise<string | null> {
    try {
      return await this.fs.readText(path);
    } catch {
      return null;
    }
  }

  async listBranches(): Promise<string[]> {
    try {
      // Read refs directly: isomorphic-git's listRefs walker is sensitive to
      // stat-shape details of custom filesystems, while refs are plain files.
      const names = new Set<string>();
      for (const file of await this.fs.listFiles(".git/refs/heads", { recursive: true })) {
        const name = file.path.slice(".git/refs/heads/".length);
        if (name && !name.endsWith(".lock")) names.add(name);
      }
      try {
        const packed = await this.fs.readText(".git/packed-refs");
        for (const line of packed.split("\n")) {
          const match = line.match(/^[0-9a-f]{40} refs\/heads\/(.+)$/);
          if (match?.[1]) names.add(match[1].trim());
        }
      } catch { /* packed-refs is optional */ }
      return [...names].sort();
    } catch (error) {
      throw mapGitError(error);
    }
  }

  async checkoutBranch(name: string): Promise<void> {
    try {
      await git.checkout({ ...this.args(), ref: name } as never);
    } catch (error) {
      throw mapGitError(error);
    }
  }

  async commit(message: string, options: GitCommitOptions = {}): Promise<{ oid: string }> {
    try {
      const rows = await git.statusMatrix(this.args() as never) as Array<[string, number, number, number]>;
      const changed = rows.filter(([, head, workdir, stage]) => !(head === 1 && workdir === 1 && stage === 1) && !(head === 0 && workdir === 0 && stage === 0));
      const scanFiles: Array<{ path: string; content: string }> = [];
      for (const [path, , workdir] of changed) {
        if (workdir === 0) continue;
        const content = await this.readWorktree(path);
        if (content !== null) scanFiles.push({ path, content });
      }
      assertNoSecrets(scanFiles);
      // Economy confirmation runs after the secret scan so a blocked commit
      // never publishes a ledger batch. Re-read the matrix because the hook
      // appends ledger/character files.
      await options.beforeCommit?.();
      const nextRows = await git.statusMatrix(this.args() as never) as Array<[string, number, number, number]>;
      const nextChanged = nextRows.filter(([, head, workdir, stage]) => !(head === 1 && workdir === 1 && stage === 1) && !(head === 0 && workdir === 0 && stage === 0));
      for (const [path, , workdir] of nextChanged) {
        if (workdir === 0) await git.remove({ ...this.args(), filepath: path } as never);
        else await git.add({ ...this.args(), filepath: path } as never);
      }
      const oid = await git.commit({
        ...this.args(), message, author: options.author ?? this.author(),
      } as never) as string;
      return { oid };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw mapGitError(error);
    }
  }

  async pull(): Promise<{ oid: string; conflicts: GitConflictInfo[] }> {
    try {
      const remotes = await git.listRemotes(this.args() as never) as Array<{ remote: string; url: string }>;
      const origin = remotes.find((r) => r.remote === this.remoteName);
      if (!origin) throw new GitError("GIT_NOT_REPO");
      if (origin.url.startsWith("memory://")) {
        return this.pullFromMemory(origin.url.slice("memory://".length));
      }
      const result = await git.pull({
        ...this.args(),
        author: this.author(),
        http: this.options.http ?? defaultHttp,
        onAuth: this.options.onAuth ? async (u: string) => (await this.options.onAuth!(u)) ?? {} : undefined,
      } as never) as unknown as { oid: string; mergeResult?: { failures?: string[] } };
      const failures = result.mergeResult?.failures ?? [];
      return { oid: result.oid, conflicts: failures.map((path) => ({ path, kind: conflictKind(path) })) };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw mapGitError(error);
    }
  }

  private async pullFromMemory(name: string): Promise<{ oid: string; conflicts: GitConflictInfo[] }> {
    const remoteFs = this.options.remotes?.[name];
    if (!remoteFs) throw new GitError("GIT_NOT_REPO");
    const remoteGitFs = vaultFsForGit(remoteFs);
    const branch = (await this.currentBranchName()) ?? "main";
    const remoteOid = await git.resolveRef({ fs: remoteGitFs, dir: "/", ref: `refs/heads/${branch}` } as never) as string;
    await copyReachableObjects(remoteGitFs, this.gitFs, remoteOid);
    const mergeResult = await git.merge({
      ...this.args(),
      ours: branch,
      theirs: remoteOid,
      message: "Merge remote vault",
      author: this.author(),
      abortOnConflict: false,
    } as never) as { oid?: string; failures?: string[] };
    const failures = mergeResult.failures ?? [];
    if (failures.length > 0) throw new GitError("GIT_CONFLICT", failures[0]);
    if (mergeResult.oid) {
      // isomorphic-git's merge updates refs/index but not the worktree.
      await git.checkout({ ...this.args(), ref: branch, force: true } as never);
    }
    const oid = (mergeResult.oid ?? await this.headOid()) as string;
    return { oid, conflicts: [] };
  }

  async push(): Promise<{ oid: string }> {
    try {
      const remotes = await git.listRemotes(this.args() as never) as Array<{ remote: string; url: string }>;
      const origin = remotes.find((r) => r.remote === this.remoteName);
      if (!origin) throw new GitError("GIT_NOT_REPO");
      const branch = (await this.currentBranchName()) ?? "main";
      const localOid = await this.headOid();
      if (!localOid) throw new GitError("GIT_NOT_REPO");
      if (origin.url.startsWith("memory://")) {
        const name = origin.url.slice("memory://".length);
        const remoteFs = this.options.remotes?.[name];
        if (!remoteFs) throw new GitError("GIT_NOT_REPO");
        const remoteGitFs = vaultFsForGit(remoteFs);
        let remoteOid: string | null = null;
        try {
          remoteOid = await git.resolveRef({ fs: remoteGitFs, dir: "/", ref: `refs/heads/${branch}` } as never) as string;
        } catch { remoteOid = null; }
        if (remoteOid && remoteOid !== localOid) {
          const localCommits = await collectCommits(this.gitFs, localOid);
          if (!localCommits.includes(remoteOid)) throw new GitError("GIT_CONFLICT");
        }
        await copyReachableObjects(this.gitFs, remoteGitFs, localOid);
        await git.writeRef({ fs: remoteGitFs, dir: "/", ref: `refs/heads/${branch}`, value: localOid, force: true } as never);
        return { oid: localOid };
      }
      await git.push({
        ...this.args(),
        remote: this.remoteName,
        http: this.options.http ?? defaultHttp,
        onAuth: this.options.onAuth ? async (u: string) => (await this.options.onAuth!(u)) ?? {} : undefined,
      } as never);
      return { oid: localOid };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw mapGitError(error);
    }
  }

  async listConflicts(): Promise<GitConflictInfo[]> {
    const state = await this.status();
    const paths = new Set(state.conflicts);
    // Conflict markers left in a worktree file (e.g. after a manual merge)
    // are surfaced even without a merge in progress, without breaking reads.
    for (const file of await this.fs.listFiles("", { recursive: true })) {
      if (!file.path.endsWith(".md")) continue;
      try {
        if (hasConflictMarkers(await this.fs.readText(file.path))) paths.add(file.path);
      } catch { /* unreadable files stay diagnostics, not conflicts */ }
    }
    return [...paths].sort().map((path) => ({ path, kind: conflictKind(path) }));
  }

  async resolveConflict(path: string, resolution: GitConflictResolution, content?: string): Promise<void> {
    try {
      if (resolution === "manual") {
        if (content === undefined) throw new GitError("GIT_IO_ERROR", path);
        await this.fs.writeTextAtomic(path, content);
      } else if (resolution === "theirs") {
        const branch = (await this.currentBranchName()) ?? "main";
        const remoteOid = await git.resolveRef({ ...this.args(), ref: `${this.remoteName}/${branch}` } as never).catch(async () =>
          git.resolveRef({ ...this.args(), ref: "HEAD" } as never)) as string;
        const theirs = await this.readBlobAt(remoteOid, path);
        if (theirs === null) await this.fs.deleteFile(path);
        else await this.fs.writeTextAtomic(path, theirs);
      }
      // "ours" keeps the worktree file as-is.
      const exists = await this.fs.exists(path);
      if (exists) await git.add({ ...this.args(), filepath: path } as never);
      else await git.remove({ ...this.args(), filepath: path } as never);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw mapGitError(error);
    }
  }
}

function conflictKind(path: string): GitConflictInfo["kind"] {
  return path.startsWith(".questlog/ledger/") ? "ledger" : "content";
}

async function readHeadRef(fs: VaultFs): Promise<{ branch: string }> {
  const head = await fs.readText(".git/HEAD");
  const match = head.match(/^ref:\s*refs\/heads\/(.+)$/m);
  return { branch: match?.[1]?.trim() ?? "main" };
}

async function collectCommits(gitFs: GitFs, tip: string): Promise<string[]> {
  const seen = new Set<string>();
  const queue = [tip];
  while (queue.length > 0) {
    const oid = queue.pop() as string;
    if (seen.has(oid)) continue;
    seen.add(oid);
    try {
      const object = await git.readObject({ fs: gitFs, dir: "/", oid } as never) as { type: string; object: { parent?: string[]; tree?: string } };
      if (object.type === "commit") {
        const parents = (object.object as { parent?: string[] }).parent ?? [];
        queue.push(...parents);
      }
    } catch {
      break;
    }
  }
  return [...seen];
}

async function copyReachableObjects(srcFs: GitFs, dstFs: GitFs, tip: string): Promise<void> {
  const seen = new Set<string>();
  const queue: string[] = [tip];
  while (queue.length > 0) {
    const oid = queue.pop() as string;
    if (seen.has(oid)) continue;
    seen.add(oid);
    const raw = await git.readObject({ fs: srcFs, dir: "/", oid, format: "content" } as never) as { type: string; object: Uint8Array };
    let present = true;
    try {
      await git.readObject({ fs: dstFs, dir: "/", oid, format: "content" } as never);
    } catch {
      present = false;
    }
    if (!present) {
      const written = await git.writeObject({ fs: dstFs, dir: "/", type: raw.type, object: raw.object } as never) as string;
      if (written !== oid) throw new GitError("GIT_IO_ERROR");
    }
    if (raw.type === "commit") {
      const parsed = await git.readObject({ fs: srcFs, dir: "/", oid } as never) as { object: { tree: string; parent?: string[] } };
      queue.push(parsed.object.tree, ...(parsed.object.parent ?? []));
    } else if (raw.type === "tree") {
      const parsed = await git.readObject({ fs: srcFs, dir: "/", oid } as never) as { object: Array<{ oid: string }> };
      for (const entry of parsed.object) queue.push(entry.oid);
    }
  }
}
