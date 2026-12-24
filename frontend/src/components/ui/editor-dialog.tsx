import { useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { Button } from "./button";

export function EditorDialog({ title, description, dirty = false, busy, onClose, onRestoreFocus, children, storageIssue }: {
  title: string; description: string; dirty?: boolean; busy: boolean; onClose: () => void; onRestoreFocus: () => void; children: ReactNode; storageIssue?: ReactNode;
}) {
  const [discard, setDiscard] = useState(false);
  function requestClose() { if (busy) return; if (dirty) setDiscard(true); else onClose(); }
  return <Dialog.Root open onOpenChange={(open) => { if (!open) requestClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="palette-overlay fixed inset-0 z-50 bg-black/65" />
      <Dialog.Content className="ql-glass vault-safe-area editor-dialog fixed left-1/2 top-1/2 z-[60] flex max-h-[calc(90dvh*var(--ql-zoom-inv,1))] w-[min(620px,calc(100%-24px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-md border bg-popover outline-none max-sm:inset-0 max-sm:max-h-none max-sm:h-[calc(100dvh*var(--ql-zoom-inv,1))] max-sm:w-full max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none" onCloseAutoFocus={(event) => { event.preventDefault(); onRestoreFocus(); }} onEscapeKeyDown={(event) => { event.preventDefault(); requestClose(); }} onInteractOutside={(event) => { event.preventDefault(); }}>
        <header className="flex shrink-0 items-center gap-2 border-b px-4 py-3"><div className="min-w-0 flex-1"><Dialog.Title className="truncate text-base font-medium">{title}</Dialog.Title><Dialog.Description className="mt-1 text-[11px] text-muted-foreground">{description}</Dialog.Description></div><Button variant="ghost" size="icon" aria-label="Закрыть редактор" disabled={busy} onClick={requestClose}><X /></Button></header>
        {discard ? <div className="border-b px-4 py-3" role="alert"><p className="mb-2 text-xs">Есть несохраненные изменения. Закрыть без сохранения?</p><div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy} onClick={() => setDiscard(false)}>Продолжить редактирование</Button><Button variant="secondary" disabled={busy} onClick={onClose}>Не сохранять и закрыть</Button></div></div> : null}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{storageIssue}{children}</div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
