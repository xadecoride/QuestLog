import { useState } from "react";
import type { WorkspaceDatabase } from "@/lib/db/database";
import { migrateDexieWorkspaceToVault, migrateJsonBackupToVault, type VaultMigrationReport } from "@/lib/vault/migrate";
import { pickVaultFolder } from "@/lib/vault/pick";
import type { VaultFs } from "@/lib/vault/fs";
import { errorMessage } from "@/lib/ui-errors";
import { EditorDialog } from "./ui/editor-dialog";
import { Button } from "./ui/button";

/**
 * One-time migration wizard (atom 5.3.01): Dexie workspace (read-only) or a
 * JSON backup copy -> an empty vault folder. The target must be empty (or
 * the same vault on a re-run); BYOK keys and the old sync queue are not
 * copied, confirmed economy is verified before the report is shown.
 */
export function VaultMigrationDialog({ db, busy, onClose, onRestoreFocus }: {
  db: WorkspaceDatabase;
  busy: boolean;
  onClose: () => void;
  onRestoreFocus: () => void;
}) {
  const [target, setTarget] = useState<{ fs: VaultFs; name: string } | null>(null);
  const [sourceMode, setSourceMode] = useState<"dexie" | "json">("dexie");
  const [jsonText, setJsonText] = useState("");
  const [jsonName, setJsonName] = useState("");
  const [working, setWorking] = useState(false);
  const [report, setReport] = useState<VaultMigrationReport | null>(null);
  const [error, setError] = useState("");

  async function pickTarget() {
    setError("");
    try {
      const picked = await pickVaultFolder();
      if (!picked) return; // cancelled in the OS picker
      setTarget({ fs: picked.fs, name: picked.name || "папка Vault" });
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function run() {
    if (!target || working) return;
    setWorking(true);
    setError("");
    setReport(null);
    try {
      const result = sourceMode === "dexie"
        ? await migrateDexieWorkspaceToVault(db, target.fs)
        : await migrateJsonBackupToVault(jsonText, target.fs);
      setReport(result);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setWorking(false);
    }
  }

  const canRun = !busy && !working && target !== null && (sourceMode === "dexie" || jsonText.length > 0);

  return <EditorDialog
    title="Перенос в Vault"
    description="Одноразовый read-only перенос в локальную папку Markdown. Исходная база не изменяется."
    busy={working || busy}
    onClose={onClose}
    onRestoreFocus={onRestoreFocus}
  >
    <div className="space-y-5">
      <section className="space-y-2">
        <h2 className="text-sm font-medium">1. Папка назначения</h2>
        <p className="text-xs text-muted-foreground">
          Выберите пустую папку на диске (например <span className="font-mono">~/Documents/QuestLogVault</span>).
          Если в папке уже лежат файлы или другой Vault, перенос остановится без перезаписи.
        </p>
        {target
          ? <p role="status" className="text-xs">Выбрано: {target.name}</p>
          : <Button variant="outline" disabled={working || busy} onClick={() => void pickTarget()}>Выбрать папку Vault</Button>}
      </section>

      <section className="space-y-2 border-t pt-4">
        <h2 className="text-sm font-medium">2. Источник</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant={sourceMode === "dexie" ? "secondary" : "outline"} disabled={working} onClick={() => setSourceMode("dexie")}>
            Текущее пространство (браузер)
          </Button>
          <Button variant={sourceMode === "json" ? "secondary" : "outline"} disabled={working} onClick={() => setSourceMode("json")}>
            JSON-копия (файл)
          </Button>
        </div>
        {sourceMode === "json"
          ? <label className="block text-xs">
              Файл questlog-local-backup
              <input
                type="file"
                accept="application/json,.json"
                disabled={working}
                className="mt-2 block max-w-full text-xs file:mr-2 file:min-h-11 file:rounded-sm file:border file:bg-secondary file:px-3 file:text-foreground"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  setJsonName(file.name);
                  void file.text().then(setJsonText).catch(() => setError("Файл не читается."));
                }}
              />
              {jsonName ? <span role="status" className="mt-1 block">Выбран файл: {jsonName}</span> : null}
            </label>
          : <p className="text-xs text-muted-foreground">Читается только текущая локальная база этого браузера (origin). Данные не удаляются и не изменяются.</p>}
        <p className="text-xs text-muted-foreground">
          Подтверждённая экономика переносится в <span className="font-mono">.questlog/ledger/</span>, неподтверждённые оценки и покупки — в
          <span className="font-mono"> .questlog/staging/</span>. Ключ AI, корневой ключ и старая очередь синхронизации в Vault не копируются.
        </p>
      </section>

      <section className="space-y-2 border-t pt-4">
        <h2 className="text-sm font-medium">3. Перенос</h2>
        <Button variant="secondary" disabled={!canRun} onClick={() => void run()}>
          {working ? "Перенос…" : "Перенести в Vault"}
        </Button>
        {error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
        {report
          ? <div role="status" className="space-y-1 text-xs">
              <p>Перенос завершён и экономика проверена.</p>
              <p className="font-mono">
                задач: {report.counts.tasks} · проектов: {report.counts.projects} · привычек: {report.counts.habits} · наград: {report.counts.rewards}
              </p>
              <p className="font-mono">
                подтверждено: {report.confirmedXpTotal} XP · {report.confirmedGoldBalance} G · щитов осталось: {report.shieldRemaining}
              </p>
              <p className="font-mono">ждёт подтверждения: {report.pendingEstimatedGold} G · удалённых (trash): {report.tombstones.length}</p>
              <p>Исходные данные не изменены. Старые JSON-копии и браузерная база остаются на месте.</p>
              <p>Перенос — одноразовый снимок: интерфейс продолжает работать с локальной базой браузера, а новые изменения в Vault сами не попадают до переключения UI на файлы.</p>
            </div>
          : null}
      </section>
    </div>
  </EditorDialog>;
}
