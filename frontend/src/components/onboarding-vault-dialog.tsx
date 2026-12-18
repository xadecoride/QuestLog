import { useState } from "react";
import { FolderOpen, GitBranch, Plus, Upload } from "lucide-react";
import type { WorkspaceDatabase } from "@/lib/db/database";
import type { PickedVaultFolder } from "@/lib/vault/pick";
import { openVault } from "@/lib/vault/manifest";
import { errorMessage } from "@/lib/ui-errors";
import { EditorDialog } from "./ui/editor-dialog";
import { Button } from "./ui/button";
import { VaultMigrationDialog } from "./vault-migration-dialog";

/**
 * Vault Mode entry point (atom 6.4.01): create a new vault, open an existing
 * one, clone from Git, or migrate legacy browser data. Browser FSA is used
 * when available; the isomorphic Git adapter is loaded dynamically.
 */
export function OnboardingVaultDialog({ db, onClose, onRestoreFocus }: {
  db: WorkspaceDatabase;
  onClose: () => void;
  onRestoreFocus: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [cloneUrl, setCloneUrl] = useState("");
  const [migrationOpen, setMigrationOpen] = useState(false);

  async function pickFolder(): Promise<PickedVaultFolder | null> {
    const { pickVaultFolder } = await import("@/lib/vault/pick");
    return pickVaultFolder();
  }

  async function publishPicked(picked: PickedVaultFolder): Promise<void> {
    try {
      const { notifyVaultPicked } = await import("@/lib/vault/pick");
      notifyVaultPicked(picked);
    } catch { /* Git panel refresh is optional */ }
  }

  async function gitClientFor(picked: PickedVaultFolder) {
    if (picked.rootPath) {
      const { resolveTauriInvoke } = await import("@/lib/vault/fs-tauri");
      if (resolveTauriInvoke()) {
        const { TauriGit2Client } = await import("@/lib/git/tauri-adapter");
        return new TauriGit2Client(picked.rootPath, picked.fs);
      }
    }
    const globals = globalThis as { Buffer?: unknown };
    if (!globals.Buffer) {
      const { Buffer } = await import("buffer");
      globals.Buffer = Buffer;
    }
    const { IsomorphicGitClient } = await import("@/lib/git/isomorphic-adapter");
    return new IsomorphicGitClient(picked.fs);
  }

  async function act(action: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setNotice(await action());
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function createVault() {
    const picked = await pickFolder();
    if (!picked) return "";
    const { initializeVault } = await import("@/lib/vault/manifest");
    const manifest = await initializeVault(picked.fs);
    await publishPicked(picked);
    return `Vault создан: ${picked.name} (id ${manifest.vault_id.slice(0, 8)}…).`;
  }

  async function openExistingVault() {
    const picked = await pickFolder();
    if (!picked) return "";
    const manifest = await openVault(picked.fs);
    await publishPicked(picked);
    return `Vault открыт: ${picked.name} (id ${manifest.vault_id.slice(0, 8)}…, ${manifest.authority_mode}).`;
  }

  async function cloneFromGit() {
    const url = cloneUrl.trim();
    if (!url) throw new Error("GIT_IO_ERROR");
    const picked = await pickFolder();
    if (!picked) return "";
    const client = await gitClientFor(picked);
    const { oid } = await client.clone({ url });
    await publishPicked(picked);
    return `Клонировано в ${picked.name}: ${oid.slice(0, 7)}.`;
  }

  return <>
    <EditorDialog
      title="Vault Mode"
      description="Локальная папка Markdown: перенос данных, Git-панель и файловый RPG-движок."
      busy={busy}
      onClose={onClose}
      onRestoreFocus={onRestoreFocus}
    >
      <div className="space-y-3">
        <p className="border px-2 py-1.5 text-[11px] text-muted-foreground">
          Vault Mode переключает задачи, привычки и награды на выбранную папку Markdown: после создания или открытия Vault
          интерфейс читает и пишет файлы (<span className="font-mono">tasks/</span>, <span className="font-mono">.questlog/ledger/</span>). Прежняя
          браузерная база IndexedDB не удаляется и используется, пока Vault не активен. Награды подтверждаются Git-коммитом.
        </p>
        <Button variant="outline" className="min-h-11 w-full justify-start gap-2" disabled={busy} onClick={() => void act(createVault)}>
          <Plus className="size-4" aria-hidden="true" /> Создать новый Vault
        </Button>
        <Button variant="outline" className="min-h-11 w-full justify-start gap-2" disabled={busy} onClick={() => void act(openExistingVault)}>
          <FolderOpen className="size-4" aria-hidden="true" /> Открыть папку Vault
        </Button>
        <div className="space-y-2 border-t pt-3">
          <label className="block text-xs">
            URL Git-репозитория для клонирования
            <input
              className="mt-1 min-h-11 w-full rounded-sm border bg-background px-2 text-xs"
              placeholder="https://github.com/you/questlog-vault.git"
              value={cloneUrl}
              onChange={(event) => setCloneUrl(event.target.value)}
            />
          </label>
          <Button variant="outline" className="min-h-11 w-full justify-start gap-2" disabled={busy || cloneUrl.trim().length === 0} onClick={() => void act(cloneFromGit)}>
            <GitBranch className="size-4" aria-hidden="true" /> Клонировать из Git
          </Button>
        </div>
        <Button variant="outline" className="min-h-11 w-full justify-start gap-2" disabled={busy} onClick={() => setMigrationOpen(true)}>
          <Upload className="size-4" aria-hidden="true" /> Перенести данные из прежней версии браузера
        </Button>
        <p className="text-[11px] text-muted-foreground">
          Ключ AI и старый серверный sync в Vault не копируются. Перенос данных только читает браузерную базу и не удаляет её.
        </p>
        {notice ? <p role="status" className="text-xs">{notice}</p> : null}
        {error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
      </div>
    </EditorDialog>
    {migrationOpen
      ? <VaultMigrationDialog
          db={db}
          busy={busy}
          onClose={() => setMigrationOpen(false)}
          onRestoreFocus={() => setMigrationOpen(false)}
        />
      : null}
  </>;
}
