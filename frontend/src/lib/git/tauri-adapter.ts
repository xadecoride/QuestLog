import { DomainError, GitError, type GitErrorCode } from "../domain/errors";
import type { VaultFs } from "../vault/fs";
import {
  assertNoSecrets,
  type GitClient, type GitCloneOptions, type GitCommitOptions, type GitConflictInfo,
  type GitConflictResolution, type GitFileDiff, type GitStatusResult,
} from "./client";

// TauriGit2Client (atom 6.1.01): thin invoke client over the Rust git2 bridge
// (`packaging/tauri/src/git_bridge.rs`). Invoke resolution mirrors
// TauriNativeVaultFs (feature detection, injectable for tests). Secret scan
// runs on this side before staging, exactly like the isomorphic adapter.

export type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

const KNOWN_GIT_CODES: readonly GitErrorCode[] = [
  "GIT_SECRET_DETECTED", "GIT_NOT_REPO", "GIT_IO_ERROR", "GIT_AUTH_REQUIRED", "GIT_CONFLICT",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapInvokeError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  const code = typeof error === "string"
    ? error
    : isRecord(error) && typeof error.code === "string" ? error.code : null;
  if (code !== null && (KNOWN_GIT_CODES as readonly string[]).includes(code)) {
    return new GitError(code as GitErrorCode);
  }
  return new GitError("GIT_IO_ERROR");
}

function resolveDefaultInvoke(): TauriInvoke | null {
  const globals = globalThis as {
    __TAURI__?: { core?: { invoke?: unknown } };
    __TAURI_INTERNALS__?: { invoke?: unknown };
  };
  const candidate = globals.__TAURI__?.core?.invoke ?? globals.__TAURI_INTERNALS__?.invoke;
  return typeof candidate === "function" ? (candidate as TauriInvoke) : null;
}

function parseStatus(value: unknown): GitStatusResult {
  if (!isRecord(value)) throw new GitError("GIT_IO_ERROR");
  const strings = (key: string): string[] => {
    const raw = value[key];
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) throw new GitError("GIT_IO_ERROR");
    return raw as string[];
  };
  const number = (key: string): number => {
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) throw new GitError("GIT_IO_ERROR");
    return raw;
  };
  return {
    branch: typeof value.branch === "string" ? value.branch : null,
    headOid: typeof value.headOid === "string" ? value.headOid : null,
    staged: strings("staged"),
    unstaged: strings("unstaged"),
    untracked: strings("untracked"),
    conflicts: strings("conflicts"),
    ahead: number("ahead"),
    behind: number("behind"),
  };
}

export interface TauriGit2ClientOptions {
  invoke?: TauriInvoke;
  author?: { name: string; email: string };
}

export class TauriGit2Client implements GitClient {
  constructor(
    private readonly rootPath: string,
    private readonly fs: VaultFs,
    private readonly options: TauriGit2ClientOptions = {},
  ) {
    if (rootPath.length === 0) throw new GitError("GIT_IO_ERROR");
  }

  private async call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const invoke = this.options.invoke ?? resolveDefaultInvoke();
    if (!invoke) throw new GitError("GIT_NOT_REPO");
    try {
      return await invoke(command, { root: this.rootPath, ...args }) as T;
    } catch (error) {
      throw mapInvokeError(error);
    }
  }

  async init(): Promise<{ oid: string | null }> {
    const oid = await this.call<string | null>("git_init");
    return { oid: typeof oid === "string" && oid.length > 0 ? oid : null };
  }

  async clone(options: GitCloneOptions): Promise<{ oid: string }> {
    const oid = await this.call<string>("git_clone", { url: options.url, reference: options.ref ?? null });
    return { oid };
  }

  async status(): Promise<GitStatusResult> {
    return parseStatus(await this.call("git_status"));
  }

  async getRepoState(): Promise<GitStatusResult> {
    return this.status();
  }

  async diff(path?: string): Promise<GitFileDiff[]> {
    const raw = await this.call<unknown>("git_diff", { path: path ?? null });
    if (!Array.isArray(raw)) throw new GitError("GIT_IO_ERROR");
    return raw.map((entry) => {
      if (!isRecord(entry) || typeof entry.path !== "string") throw new GitError("GIT_IO_ERROR");
      return {
        path: entry.path,
        status: entry.status === "added" || entry.status === "deleted" ? entry.status : "modified",
        before: typeof entry.before === "string" ? entry.before : null,
        after: typeof entry.after === "string" ? entry.after : null,
      };
    });
  }

  async listBranches(): Promise<string[]> {
    const raw = await this.call<unknown>("git_list_branches");
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) throw new GitError("GIT_IO_ERROR");
    return raw as string[];
  }

  async checkoutBranch(name: string): Promise<void> {
    await this.call("git_checkout_branch", { name });
  }

  async commit(message: string, options: GitCommitOptions = {}): Promise<{ oid: string }> {
    await options.beforeCommit?.();
    const state = await this.status();
    const changed = [...new Set([...state.staged, ...state.unstaged, ...state.untracked])].sort();
    const scanFiles: Array<{ path: string; content: string }> = [];
    for (const path of changed) {
      if (state.unstaged.includes(path) && !state.staged.includes(path) && state.untracked.length === 0) {
        // Deleted-in-worktree paths have no content to scan.
      }
      try {
        scanFiles.push({ path, content: await this.fs.readText(path) });
      } catch {
        // Deleted file: nothing to scan.
      }
    }
    assertNoSecrets(scanFiles);
    const author = options.author ?? this.options.author ?? { name: "QuestLog", email: "questlog@localhost" };
    const oid = await this.call<string>("git_commit", {
      message, authorName: author.name, authorEmail: author.email,
    });
    return { oid };
  }

  async pull(): Promise<{ oid: string; conflicts: GitConflictInfo[] }> {
    const raw = await this.call<{ oid: string; conflicts?: Array<{ path: string; kind: string }> }>("git_pull");
    return {
      oid: raw.oid,
      conflicts: (raw.conflicts ?? []).map((c) => ({ path: c.path, kind: c.kind === "ledger" ? "ledger" : "content" })),
    };
  }

  async push(): Promise<{ oid: string }> {
    const oid = await this.call<string>("git_push");
    return { oid };
  }

  async listConflicts(): Promise<GitConflictInfo[]> {
    const state = await this.status();
    return state.conflicts.map((path) => ({
      path,
      kind: path.startsWith(".questlog/ledger/") ? "ledger" as const : "content" as const,
    }));
  }

  async resolveConflict(path: string, resolution: GitConflictResolution, content?: string): Promise<void> {
    await this.call("git_resolve_conflict", { path, resolution, content: content ?? null });
  }
}

export function createTauriGit2Client(rootPath: string, fs: VaultFs, options: TauriGit2ClientOptions = {}): TauriGit2Client {
  return new TauriGit2Client(rootPath, fs, options);
}
