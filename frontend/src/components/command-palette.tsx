import { useRef, type RefObject } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import { ArrowDown, ArrowUp, CornerDownLeft, Search, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";

export type CommandAction = { id: string; label: string; icon: LucideIcon; group: "Навигация" | "Действия"; shortcut?: string; run: () => void };

export function CommandPalette({ open, onOpenChange, actions, returnFocus, query }: { open: boolean; onOpenChange: (open: boolean) => void; actions: CommandAction[]; returnFocus: RefObject<HTMLElement | null>; query?: string }) {
  const pendingAction = useRef<(() => void) | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="palette-overlay fixed inset-0 z-50 bg-black/65" />
        <Dialog.Content className="palette-content fixed inset-x-3 top-[calc(16dvh*var(--ql-zoom-inv,1))] z-[60] mx-auto max-w-[520px] overflow-hidden rounded-md border bg-popover outline-none" onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (pendingAction.current) { const action = pendingAction.current; pendingAction.current = null; action(); }
          else returnFocus.current?.focus();
        }}>
          <Dialog.Title className="sr-only">Команды QuestLog</Dialog.Title><Dialog.Description className="sr-only">Найти действие или перейти в представление. Стрелки для выбора, Enter для запуска, Escape для закрытия.</Dialog.Description>
          <Command label="Команды QuestLog" loop>
            <div className="flex h-12 items-center gap-3 border-b px-3"><Search className="size-4 text-muted-foreground" aria-hidden="true" /><Command.Input key={query ?? ""} defaultValue={query ?? ""} autoFocus placeholder="Найти команду…" aria-label="Поиск команды" className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground" /><Dialog.Close asChild><Button size="icon" variant="ghost" aria-label="Закрыть команды"><X /></Button></Dialog.Close></div>
            <Command.List className="max-h-[calc(50dvh*var(--ql-zoom-inv,1))] min-h-20 overflow-y-auto p-1.5">
              <Command.Empty className="px-3 py-6 text-xs text-muted-foreground">Нет подходящих команд.</Command.Empty>
              {(["Навигация", "Действия"] as const).map((group) => (
                <Command.Group key={group} heading={group}>
                  {actions.filter((action) => action.group === group).map(({ id, label, icon: Icon, shortcut, run }) => (
                    <Command.Item key={id} value={`${id} ${label}`} onSelect={() => { pendingAction.current = run; onOpenChange(false); }} className="flex h-9 items-center gap-3 rounded-sm px-3 text-xs text-muted-foreground max-sm:h-11">
                      <Icon className="size-3.5" strokeWidth={1.5} aria-hidden="true" /><span>{label}</span>{shortcut && <Kbd className="ml-auto">{shortcut}</Kbd>}
                    </Command.Item>
                  ))}
                </Command.Group>
              ))}
            </Command.List>
            <div className="flex items-center gap-2 border-t px-3 py-2 text-[10px] text-muted-foreground"><Kbd><ArrowUp className="size-2.5" /></Kbd><Kbd><ArrowDown className="size-2.5" /></Kbd><span>выбрать</span><Kbd className="ml-2"><CornerDownLeft className="size-2.5" /></Kbd><span>запустить</span><span className="ml-auto font-mono">esc</span></div>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
