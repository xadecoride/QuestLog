import { GitError } from "../domain/errors";

// Single GitClient contract (atom 6.1.01) shared by the isomorphic-git web
// adapter and the Tauri git2 bridge. Credentials never enter the vault or
// `.git/config`: remotes authenticate through a `credentialRef` resolved by
// the OS keyring store (see keyring_store.rs / `onAuth` callback), never by
// embedding tokens in URLs.

export interface GitStatusResult {
  branch: string | null;
  headOid: string | null;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  conflicts: string[];
  ahead: number;
  behind: number;
}

export interface GitFileDiff {
  path: string;
  status: "added" | "modified" | "deleted";
  before: string | null;
  after: string | null;
}

export interface GitConflictInfo {
  path: string;
  kind: "content" | "ledger";
}

export interface GitCommitOptions {
  /** Runs after the secret scan, before staging (e.g. commitEconomyBatch). */
  beforeCommit?: () => Promise<void>;
  author?: { name: string; email: string };
}

export interface GitCloneOptions {
  url: string;
  ref?: string;
  depth?: number;
}

export type GitConflictResolution = "ours" | "theirs" | "manual";

export interface GitClient {
  init(): Promise<{ oid: string | null }>;
  clone(options: GitCloneOptions): Promise<{ oid: string }>;
  getRepoState(): Promise<GitStatusResult>;
  status(): Promise<GitStatusResult>;
  diff(path?: string): Promise<GitFileDiff[]>;
  listBranches(): Promise<string[]>;
  checkoutBranch(name: string): Promise<void>;
  commit(message: string, options?: GitCommitOptions): Promise<{ oid: string }>;
  pull(): Promise<{ oid: string; conflicts: GitConflictInfo[] }>;
  push(): Promise<{ oid: string }>;
  listConflicts(): Promise<GitConflictInfo[]>;
  resolveConflict(path: string, resolution: GitConflictResolution, content?: string): Promise<void>;
}

export type GitSecretKind = "openai-api-key" | "github-token" | "private-key" | "aws-access-key" | "gitlab-token";

const SECRET_PATTERNS: Array<{ kind: GitSecretKind; pattern: RegExp }> = [
  { kind: "openai-api-key", pattern: /\bsk-(?:proj-|ant-|live_|test_)?[A-Za-z0-9_-]{16,}/ },
  { kind: "github-token", pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{16,}/ },
];

export function scanTextForSecrets(content: string): GitSecretKind[] {
  const kinds: GitSecretKind[] = [];
  for (const { kind, pattern } of SECRET_PATTERNS) {
    if (pattern.test(content) && !kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

export interface GitSecretHit {
  path: string;
  kind: GitSecretKind;
}

/** Scans staged file contents; returns one hit per (path, kind). */
export function scanStagedForSecrets(files: Array<{ path: string; content: string }>): GitSecretHit[] {
  const hits: GitSecretHit[] = [];
  for (const file of files) {
    for (const kind of scanTextForSecrets(file.content)) hits.push({ path: file.path, kind });
  }
  return hits;
}

export function assertNoSecrets(files: Array<{ path: string; content: string }>): void {
  const hits = scanStagedForSecrets(files);
  if (hits.length > 0) throw new GitError("GIT_SECRET_DETECTED", hits[0]?.path);
}
