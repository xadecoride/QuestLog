import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { GitBranch, RefreshCw } from "lucide-react";
import type { GitClient, GitConflictInfo, GitStatusResult } from "@/lib/git/client";
import type { VaultFs } from "@/lib/vault/fs";
import { parseConflictMarkers } from "@/lib/git/md-merge";
import { errorMessage } from "@/lib/ui-errors";
import { getActiveVaultSession } from "@/lib/vault/workspace";
import { notifyVaultPicked } from "@/lib/vault/pick";
import { Button } from "@/components/ui/button";

const GitConflictDialog = lazy(() => import("./git-conflict-dialog").then((m) => ({ default: m.GitConflictDialog })));

/**
 * Sidebar Source Control panel (atom 6.1.02). Appears only after the user
 * picks (or restores) a vault folder; the isomorphic adapter is loaded
 * dynamically so the main bundle stays slim. No automatic network calls:
 * every operation is an explicit button press.
 */
export function GitPanel() {
  const [fs, setFs] = useState<VaultFs | null>(null);
  const [client, setClient] = useState<GitClient | null>(null);
  const [folderName, setFolderName] = useState("");
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [conflicts, setConflicts] = useState<GitConflictInfo[]>([]);
  const [notRepo, setNotRepo] = useState(false);
  const [messageText, setMessageText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflictPath, setConflictPath] = useState<string | null>(null);
  const [conflictVersions, setConflictVersions] = useState<{ base: string | null; ours: string; theirs: string | null }>({ base: null, ours: "", theirs: null });

  const refresh = useCallback(async (target: GitClient, targetFs: VaultFs) => {
    try {
      const next = await target.status();
      setStatus(next);
      setNotRepo(false);
      setConflicts(await target.listConflicts());
      void targetFs;
    } catch (failure) {
      if ((failure as { code?: string })?.code === "GIT_NOT_REPO") {
        setNotRepo(true);
        setStatus(null);
        setConflicts([]);
      } else {
        setError(errorMessage(failure));
      }
    }
  }, []);

  const attach = useCallback(async (vaultFs: VaultFs, name: string, rootPath?: string) => {
    if (rootPath) {
      const { resolveTauriInvoke } = await import("@/lib/vault/fs-tauri");
      if (resolveTauriInvoke()) {
        const { TauriGit2Client } = await import("@/lib/git/tauri-adapter");
        const created = new TauriGit2Client(rootPath, vaultFs);
        setFs(vaultFs);
        setClient(created);
        setFolderName(name);
        await refresh(created, vaultFs);
        return;
      }
    }
    // isomorphic-git expects a Node-style Buffer global in browser builds.
    const globals = globalThis as { Buffer?: unknown };
    if (!globals.Buffer) {
      const { Buffer } = await import("buffer");
      globals.Buffer = Buffer;
    }
    const { IsomorphicGitClient } = await import("@/lib/git/isomorphic-adapter");
    const created = new IsomorphicGitClient(vaultFs);
    setFs(vaultFs);
    setClient(created);
    setFolderName(name);
    await refresh(created, vaultFs);
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { restoreVaultFolder } = await import("@/lib/vault/pick");
        const restored = await restoreVaultFolder();
        if (!cancelled && restored) await attach(restored.fs, restored.name, restored.rootPath);
      } catch { /* no restored handle: picker stays available */ }
    })();
    return () => { cancelled = true; };
  }, [attach]);

  useEffect(() => {
    type PickedDetail = { fs: VaultFs; name: string; rootPath?: string };
    const onPicked = (event: Event) => {
      const detail = (event as CustomEvent<PickedDetail>).detail;
      if (detail?.fs) void attach(detail.fs, detail.name, detail.rootPath);
    };
    globalThis.addEventListener?.("questlog:vault-picked", onPicked);
    return () => { globalThis.removeEventListener?.("questlog:vault-picked", onPicked); };
  }, [attach]);

  async function pickFolder() {
    setError("");
    try {
      const { pickVaultFolder } = await import("@/lib/vault/pick");
      const picked = await pickVaultFolder();
      if (!picked) return; // cancelled in the OS picker
      await attach(picked.fs, picked.name, picked.rootPath);
      notifyVaultPicked(picked);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function act(action: () => Promise<string>) {
    if (!client || !fs || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const text = await action();
      setNotice(text);
      await refresh(client, fs);
    } catch (failure) {
      setError(errorMessage(failure));
      await refresh(client, fs).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function openConflict(path: string) {
    if (!client || !fs) return;
    try {
      const working = await fs.readText(path).catch(() => "");
      const diffs = await client.diff(path).catch(() => []);
      const entry = diffs[0];
      const sides = parseConflictMarkers(working);
      setConflictVersions({
        base: entry?.before ?? null,
        ours: sides ? sides.ours.replace(/\n$/, "") : working,
        theirs: sides ? sides.theirs.replace(/\n$/, "") : null,
      });
      setConflictPath(path);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  const changedCount = status ? status.staged.length + status.unstaged.length + status.untracked.length : 0;

  return <section aria-label="Git Vault" className="border-t px-3 py-3">
    <div className="mb-2 flex items-center gap-2 text-xs font-medium">
      <GitBranch className="size-3.5" aria-hidden="true" /> Git Vault
    </div>
    {!client
      ? <div className="space-y-2">
          <p className="text-[11px] text-muted-foreground">Синхронизация папки Vault через Git появится после выбора папки.</p>
          <Button variant="outline" className="min-h-11 w-full justify-start" disabled={busy} onClick={() => void pickFolder()}>
            Выбрать папку Vault
          </Button>
        </div>
      : <div className="space-y-2">
          <p role="status" className="font-mono text-[11px] text-muted-foreground">
            {folderName} · {notRepo ? "репозиторий не инициализирован" : `${status?.branch ?? "—"} · изменено: ${changedCount} · ↑${status?.ahead ?? 0} ↓${status?.behind ?? 0}`}
          </p>
          {notRepo
            ? <Button variant="outline" className="min-h-11 w-full justify-start" disabled={busy} onClick={() => void act(async () => { await client.init(); return "Репозиторий инициализирован."; })}>
                Инициализировать репозиторий
              </Button>
            : <>
                <label className="block text-[11px] text-muted-foreground">
                  Сообщение коммита
                  <input
                    className="mt-1 min-h-11 w-full rounded-sm border bg-background px-2 text-xs"
                    value={messageText}
                    placeholder="QuestLog: изменения"
                    onChange={(event) => setMessageText(event.target.value)}
                  />
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => void act(async () => { const session = getActiveVaultSession(); const r = await client.commit(messageText.trim() || "QuestLog: изменения", session ? { beforeCommit: () => session.prepareGitCommit() } : undefined); if (session) await session.afterGitCommit(r.oid); return `Коммит ${r.oid.slice(0, 7)} создан.`; })}>Commit</Button>
                  <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => void act(async () => { const r = await client.pull(); await getActiveVaultSession()?.refresh(); return r.conflicts.length > 0 ? `Pull дал конфликты: ${r.conflicts.length}` : "Pull выполнен."; })}>Pull</Button>
                  <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => void act(async () => { await client.push(); return "Push выполнен."; })}>Push</Button>
                  <Button variant="secondary" className="min-h-11" disabled={busy} onClick={() => void act(async () => { const session = getActiveVaultSession(); const r = await client.commit(messageText.trim() || "QuestLog: sync", session ? { beforeCommit: () => session.prepareGitCommit() } : undefined); if (session) await session.afterGitCommit(r.oid); await client.pull(); await client.push(); await session?.refresh(); return "Sync выполнен (commit → pull → push)."; })}>Sync</Button>
                </div>
                <Button variant="ghost" className="min-h-11 w-full justify-start text-[11px]" disabled={busy} onClick={() => { if (fs) void refresh(client, fs); }}>
                  <RefreshCw className="size-3.5" aria-hidden="true" /> Обновить статус
                </Button>
                <Button variant="ghost" className="min-h-11 w-full justify-start text-[11px]" disabled={busy} onClick={() => void pickFolder()}>
                  Сменить папку
                </Button>
              </>}
          {conflicts.length > 0
            ? <div className="space-y-1">
                <p role="alert" className="text-[11px] text-red-300">Конфликты ({conflicts.length}):</p>
                {conflicts.map((conflict) => (
                  <div key={conflict.path} className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{conflict.path}</span>
                    <Button variant="outline" className="min-h-11 px-2 text-[11px]" disabled={busy} onClick={() => void openConflict(conflict.path)}>Разрешить</Button>
                  </div>
                ))}
              </div>
            : null}
        </div>}
    {notice ? <p role="status" className="mt-2 text-[11px] text-muted-foreground">{notice}</p> : null}
    {error ? <p role="alert" className="mt-2 text-[11px] text-red-300">{error}</p> : null}
    {conflictPath && client
      ? <Suspense fallback={null}>
          <GitConflictDialog
            path={conflictPath}
            base={conflictVersions.base}
            ours={conflictVersions.ours}
            theirs={conflictVersions.theirs}
            client={client}
            busy={busy}
            onClose={() => setConflictPath(null)}
            onRestoreFocus={() => setConflictPath(null)}
            onResolved={() => {
              setConflictPath(null);
              if (fs) void refresh(client, fs);
            }}
          />
        </Suspense>
      : null}
  </section>;
}
