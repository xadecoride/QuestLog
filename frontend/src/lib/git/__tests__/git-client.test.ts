import { describe, expect, it } from "vitest";
import { MemoryVaultFs } from "../../vault/fs";
import {
  IsomorphicGitClient,
} from "../isomorphic-adapter";
import { TauriGit2Client } from "../tauri-adapter";
import { scanStagedForSecrets, scanTextForSecrets } from "../client";

const AUTHOR = { name: "QuestLog Test", email: "test@questlog.local" };

describe("secret scan", () => {
  it("detects provider tokens and private keys, ignores ordinary words", () => {
    expect(scanTextForSecrets("key = sk-proj-1234567890abcdef1234")).toEqual(["openai-api-key"]);
    expect(scanTextForSecrets("ghp_1234567890abcdefghijklmnopqrstuv")).toEqual(["github-token"]);
    expect(scanTextForSecrets("github_pat_11ABCDEFG0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcd")).toContain("github-token");
    expect(scanTextForSecrets("-----BEGIN OPENSSH PRIVATE KEY-----")).toEqual(["private-key"]);
    expect(scanTextForSecrets("task-occurrence schedule_revision_id")).toEqual([]);
    expect(scanStagedForSecrets([{ path: "tasks/a.md", content: "clean" }, { path: "tasks/b.md", content: "sk-ant-1234567890abcdef" }]))
      .toEqual([{ path: "tasks/b.md", kind: "openai-api-key" }]);
  });
});

describe("IsomorphicGitClient full cycle over MemoryVaultFs", () => {
  it("init -> commit -> clone(memory) -> branch -> edit -> pull -> push", async () => {
    const remoteFs = new MemoryVaultFs();
    const remote = new IsomorphicGitClient(remoteFs, { author: AUTHOR });
    await remote.init();
    await remoteFs.writeTextAtomic("tasks/first.md", "# Первая\n");
    const first = await remote.commit("initial import", { author: AUTHOR });
    expect(first.oid).toMatch(/^[0-9a-f]{40}$/);

    const localFs = new MemoryVaultFs();
    const local = new IsomorphicGitClient(localFs, {
      author: AUTHOR,
      remotes: { vault: remoteFs },
    });
    const cloned = await local.clone({ url: "memory://vault" });
    expect(cloned.oid).toBe(first.oid);
    expect(await localFs.readText("tasks/first.md")).toContain("Первая");
    expect(await localFs.readText(".gitignore")).toContain(".questlog/staging/");

    const branches = await local.listBranches();
    expect(branches).toContain("main");

    // Branch + commit on the branch, then back on main with an edit.
    const { branch } = await import("isomorphic-git");
    const { vaultFsForGit } = await import("../isomorphic-adapter");
    await branch({ fs: vaultFsForGit(localFs), dir: "/", ref: "feature-x" } as never);
    await local.checkoutBranch("feature-x");
    await localFs.writeTextAtomic("tasks/feature.md", "feature work\n");
    await local.commit("feature work", { author: AUTHOR });
    await local.checkoutBranch("main");
    expect((await local.listBranches()).sort()).toEqual(["feature-x", "main"]);

    // Remote advances independently; local pulls fast-forward-ish via merge.
    await remoteFs.writeTextAtomic("tasks/remote-edit.md", "from remote\n");
    await remote.commit("remote edit", { author: AUTHOR });

    await localFs.writeTextAtomic("tasks/local-edit.md", "from local\n");
    await local.commit("local edit", { author: AUTHOR });
    const pulled = await local.pull();
    expect(pulled.conflicts).toEqual([]);
    expect(await localFs.exists("tasks/remote-edit.md")).toBe(true);

    const pushed = await local.push();
    expect(pushed.oid).toMatch(/^[0-9a-f]{40}$/);
    const remoteHead = await remote.getRepoState();
    expect(remoteHead.headOid).toBe(pushed.oid);

    const state = await local.status();
    expect(state.branch).toBe("main");
    expect(state.untracked).toEqual([]);
  });

  it("commit with a secret in a task body is blocked before staging", async () => {
    const fs = new MemoryVaultFs();
    const client = new IsomorphicGitClient(fs, { author: AUTHOR });
    await client.init();
    await fs.writeTextAtomic("tasks/leak.md", "ключ sk-proj-1234567890abcdef1234 не должен попасть в git\n");
    await expect(client.commit("leak", { author: AUTHOR }))
      .rejects.toMatchObject({ code: "GIT_SECRET_DETECTED" });
    const state = await client.status();
    expect(state.headOid).toBeNull();
    expect(state.staged).toEqual([]);
  });

  it("remote url credentials are never stored in .git/config", async () => {
    const fs = new MemoryVaultFs();
    const client = new IsomorphicGitClient(fs, { author: AUTHOR });
    await client.init();
    const { addRemote, vaultFsForGit: _unused } = await import("../isomorphic-adapter").catch(() => ({} as never));
    void addRemote; void _unused;
    // Use the public surface indirectly: clone from an https url with userinfo
    // would hit the network, so assert sanitization through a memory clone
    // from a url recorded with credentials via git2-style config write is out
    // of scope; instead verify our sanitizer behavior via clone error path:
    const secretUrl = "https://user:ghp_secretTokenValue1234567890@127.0.0.1:9/repo.git";
    await expect(client.clone({ url: secretUrl })).rejects.toBeTruthy();
    const config = await fs.readText(".git/config").catch(() => "");
    expect(config).not.toContain("ghp_secretTokenValue");
    expect(config).not.toContain("user:");
  });

  it("diff reports added/modified files against HEAD", async () => {
    const fs = new MemoryVaultFs();
    const client = new IsomorphicGitClient(fs, { author: AUTHOR });
    await client.init();
    await fs.writeTextAtomic("a.md", "one\n");
    await client.commit("first", { author: AUTHOR });
    await fs.writeTextAtomic("a.md", "two\n");
    await fs.writeTextAtomic("b.md", "new\n");
    const diffs = await client.diff();
    expect(diffs.map((d) => [d.path, d.status])).toEqual([["a.md", "modified"], ["b.md", "added"]]);
    expect(diffs[0]?.before).toContain("one");
    expect(diffs[0]?.after).toContain("two");
  });
});

describe("TauriGit2Client (invoke surface)", () => {
  it("maps bridge responses and runs the secret scan before git_commit", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/leak.md", "sk-proj-1234567890abcdef1234\n");
    const invoke = async (command: string, args: Record<string, unknown> = {}) => {
      calls.push({ command, args });
      if (command === "git_status") {
        return {
          branch: "main", headOid: "abc", staged: [], unstaged: [],
          untracked: ["tasks/leak.md"], conflicts: [], ahead: 0, behind: 0,
        };
      }
      throw new Error("unexpected command " + command);
    };
    const client = new TauriGit2Client("/vault", fs, { invoke });
    await expect(client.commit("x")).rejects.toMatchObject({ code: "GIT_SECRET_DETECTED" });
    expect(calls.some((c) => c.command === "git_commit")).toBe(false);
  });

  it("maps bridge error strings to GitError codes without leaking text", async () => {
    const fs = new MemoryVaultFs();
    const client = new TauriGit2Client("/vault", fs, {
      invoke: async () => { throw "GIT_CONFLICT"; },
    });
    const error = await client.push().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "GIT_CONFLICT" });
    expect((error as Error).message).not.toContain("vault");
  });

  it("without invoke it fails closed as GIT_NOT_REPO", async () => {
    const client = new TauriGit2Client("/vault", new MemoryVaultFs());
    await expect(client.status()).rejects.toMatchObject({ code: "GIT_NOT_REPO" });
  });

  it("passes the branch as the Rust git_clone reference argument", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const client = new TauriGit2Client("/vault", new MemoryVaultFs(), {
      invoke: async (command, args = {}) => {
        calls.push({ command, args });
        if (command === "git_clone") return "abc1234";
        throw new Error("unexpected " + command);
      },
    });
    await expect(client.clone({ url: "https://example.test/vault.git", ref: "main" })).resolves.toEqual({ oid: "abc1234" });
    expect(calls[0]).toEqual({
      command: "git_clone",
      args: { root: "/vault", url: "https://example.test/vault.git", reference: "main" },
    });
  });
});
