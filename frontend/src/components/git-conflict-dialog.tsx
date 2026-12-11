import { useState } from "react";
import type { GitClient, GitConflictResolution } from "@/lib/git/client";
import { mergeMarkdownEntityThreeWay } from "@/lib/git/md-merge";
import { errorMessage } from "@/lib/ui-errors";
import { EditorDialog } from "./ui/editor-dialog";
import { Button } from "./ui/button";

/**
 * Three-way conflict dialog (atom 6.1.02): shows base/ours/theirs versions of
 * one vault file and resolves via the GitClient. When the three versions
 * merge cleanly by field groups, an automatic merge is offered first.
 * Fully keyboard operable: all actions are native buttons and the manual
 * editor applies with Ctrl/Cmd+Enter.
 */
export function GitConflictDialog({ path, base, ours, theirs, client, busy, onClose, onResolved, onRestoreFocus }: {
  path: string;
  base: string | null;
  ours: string;
  theirs: string | null;
  client: GitClient;
  busy?: boolean;
  onClose: () => void;
  onResolved: () => void;
  onRestoreFocus: () => void;
}) {
  const [manual, setManual] = useState(ours);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  const autoMerge = base !== null && theirs !== null
    ? mergeMarkdownEntityThreeWay(base, ours, theirs)
    : null;

  async function resolve(resolution: GitConflictResolution, content?: string) {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      await client.resolveConflict(path, resolution, content);
      onResolved();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setWorking(false);
    }
  }

  const pane = "max-h-44 w-full overflow-auto whitespace-pre-wrap break-words rounded-sm border bg-background p-2 font-mono text-[11px]";

  return <EditorDialog
    title={`Конфликт Git: ${path}`}
    description="Три версии одного файла. Выберите свою, удалённую или соберите вручную."
    dirty={manual !== ours}
    busy={working || busy === true}
    onClose={onClose}
    onRestoreFocus={onRestoreFocus}
  >
    <div className="space-y-4">
      {autoMerge?.status === "merged"
        ? <div className="space-y-2">
            <p role="status" className="text-xs">Группы полей не пересекаются — можно объединить автоматически.</p>
            <Button
              variant="secondary"
              className="min-h-11"
              disabled={working}
              onClick={() => void resolve("manual", autoMerge.content)}
            >Объединить автоматически</Button>
          </div>
        : null}
      {base !== null
        ? <section className="space-y-1">
            <h3 className="text-xs font-medium">База</h3>
            <textarea className={pane} readOnly value={base} aria-label="База" rows={6} />
          </section>
        : null}
      <section className="space-y-1">
        <h3 className="text-xs font-medium">Моя версия</h3>
        <textarea className={pane} readOnly value={ours} aria-label="Моя версия" rows={6} />
      </section>
      {theirs !== null
        ? <section className="space-y-1">
            <h3 className="text-xs font-medium">Удалённая версия</h3>
            <textarea className={pane} readOnly value={theirs} aria-label="Удалённая версия" rows={6} />
          </section>
        : null}
      <section className="space-y-1">
        <h3 className="text-xs font-medium">Собрать вручную</h3>
        <textarea
          className={pane}
          value={manual}
          aria-label="Ручная версия файла"
          rows={8}
          onChange={(event) => setManual(event.target.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void resolve("manual", manual);
            }
          }}
        />
        <p className="text-[11px] text-muted-foreground">Ctrl+Enter — применить ручную версию.</p>
      </section>
      {error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
      <div className="flex flex-wrap gap-2 border-t pt-3">
        <Button variant="outline" className="min-h-11" disabled={working} onClick={() => void resolve("ours")}>Оставить мою</Button>
        <Button variant="outline" className="min-h-11" disabled={working || theirs === null} onClick={() => void resolve("theirs")}>Принять удалённую</Button>
        <Button variant="secondary" className="min-h-11" disabled={working} onClick={() => void resolve("manual", manual)}>Применить вручную</Button>
        <Button variant="ghost" className="min-h-11" disabled={working} onClick={onClose}>Отмена</Button>
      </div>
    </div>
  </EditorDialog>;
}
