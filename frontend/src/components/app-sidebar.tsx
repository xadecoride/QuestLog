import { useState, type Dispatch, type SetStateAction } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, CalendarDays, CalendarRange, ClipboardList, FolderOpen, History, Inbox, KeyRound, PanelLeft, Plus, Repeat, ShoppingBag, Sun, Tags, Target, Trash2, X, type LucideIcon } from "lucide-react";
import { CharacterHud } from "@/components/character-hud";
import { GitPanel } from "@/components/git-panel";
import { lazy, Suspense } from "react";
import { legacyHttpSyncEnabled } from "@/config/features";

const HealthStatus = lazy(() => import("@/components/health-status").then((m) => ({ default: m.HealthStatus })));
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import type { WorkspaceView } from "@/lib/ui-workspace";
import type { EntityMap, Task } from "@/lib/domain/contracts";
import { cn } from "@/lib/utils";
import type { EconomyView } from "@/lib/domain/economy-view";

type SidebarProps = {
  view: WorkspaceView;
  project: string | null;
  tasks: Task[]; projects: EntityMap["project"][];
  economy?: EconomyView;
  stats: EntityMap["character_stat"][];
  showRpg: boolean;
  counts: Partial<Record<WorkspaceView, number>>;
  onNavigate: (view: WorkspaceView, project?: string) => void;
  onNewProject: () => void; onTags: () => void; onProjectSettings: (id: string) => void;
  onCreateDefaults: () => void; onOpenCharacter: () => void; onShop: () => void; onAiSettings: () => void; onVaultMode?: () => void;
  storageStatus?: string;
};

const navigation: Array<{ view: WorkspaceView; label: string; icon: LucideIcon; key: string }> = [
  { view: "today", label: "Сегодня", icon: Sun, key: "1" },
  { view: "inbox", label: "Инбокс", icon: Inbox, key: "2" },
  { view: "log", label: "Журнал", icon: History, key: "3" },
  { view: "plans", label: "Планы", icon: CalendarDays, key: "" },
  { view: "habits", label: "Привычки", icon: Repeat, key: "4" },
  { view: "calendar", label: "Календарь", icon: CalendarRange, key: "" },
  { view: "analytics", label: "Графики", icon: BarChart3, key: "" },
  { view: "review", label: "Неделя", icon: ClipboardList, key: "" },
  { view: "focus", label: "Фокус", icon: Target, key: "" },
  { view: "trash", label: "Удаленные", icon: Trash2, key: "" },
];

export function Brand() {
  return (
    <div className="flex items-center gap-2.5">
      {/* The desktop/app icon diamond: product signature, not decoration. */}
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 1.5 22.5 12 12 22.5 1.5 12Z" fill="#ff5500" /></svg>
      <span className="text-[16px] font-semibold tracking-[-0.045em]">QuestLog</span>
    </div>
  );
}

function SidebarContent({ view, project, tasks, projects, counts, economy, stats, showRpg, onNavigate, onNewProject, onTags, onProjectSettings, onCreateDefaults, onOpenCharacter, onShop, onAiSettings, onVaultMode, storageStatus, mobileClose }: SidebarProps & { mobileClose?: () => void }) {
  return (
    <>
      <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
        <Brand />
        {mobileClose && <Button variant="ghost" size="icon" aria-label="Закрыть навигацию" onClick={mobileClose}><X /></Button>}
      </div>
      {showRpg ? <CharacterHud economy={economy} stats={stats} createDefaults={onCreateDefaults} onOpen={onOpenCharacter} /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto"><nav aria-label="Главная навигация" className="px-2 py-3">
        {navigation.map(({ view: target, label, icon: Icon, key }) => {
          const count = counts[target] ?? 0;
          return (
            <button key={target} type="button" aria-current={view === target ? "page" : undefined} onClick={() => onNavigate(target)} className={cn("flex h-9 w-full items-center gap-2.5 rounded-sm px-2 text-left text-[13px] transition-colors duration-150 ease-tactical hover:bg-muted max-sm:h-11", view === target ? "bg-muted text-foreground" : "text-muted-foreground")}>
              <Icon className="size-3.5" strokeWidth={1.5} aria-hidden="true" /><span>{label}</span><span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">{count || ""}</span>{key ? <Kbd className="border-transparent bg-transparent">{key}</Kbd> : null}
            </button>
          );
        })}
        <button type="button" onClick={onShop} className="flex h-8 w-full items-center gap-2.5 rounded-sm px-2 text-left text-xs text-muted-foreground transition-colors duration-150 ease-tactical hover:bg-muted max-sm:h-11">
          <ShoppingBag className="size-3.5" strokeWidth={1.5} aria-hidden="true" /><span>Магазин</span><Kbd className="ml-auto border-transparent bg-transparent">5</Kbd>
        </button>
      </nav>
      <div className="flex items-center justify-between px-4 pt-3 text-[11px] text-muted-foreground"><span>Проекты</span><Button variant="ghost" size="icon" aria-label="Новый проект" onClick={onNewProject}><Plus /></Button></div>
      <nav aria-label="Проекты" className="px-2">
        {projects.filter((item) => !item.deleted_at && !item.archived_at).map((item) => (
          <button key={item.id} type="button" onClick={() => onNavigate("project", item.id)} aria-current={view === "project" && project === item.id ? "page" : undefined} className={cn("flex h-8 w-full items-center gap-3 rounded-sm px-2 text-xs hover:bg-muted max-sm:h-11", view === "project" && project === item.id ? "bg-muted text-foreground" : "text-muted-foreground")}>
            <span className="size-2 shrink-0" style={{ backgroundColor: item.color }} aria-hidden="true" /><span className="truncate">{item.title}</span><span className="ml-auto font-mono text-[10px]">{tasks.filter((task) => task.project_id === item.id && !task.deleted_at && task.status === "open").length || ""}</span>
          </button>
        ))}
        {projects.some((item) => item.archived_at || item.deleted_at) ? <details className="mt-3 text-xs text-muted-foreground"><summary className="min-h-8 cursor-pointer px-2 py-2 max-sm:min-h-11">Архив / удаленные проекты</summary>{projects.filter((item) => item.archived_at || item.deleted_at).map((item) => <div key={item.id} className="flex"><button className="h-8 min-w-0 flex-1 truncate px-2 text-left max-sm:h-11" onClick={() => item.deleted_at ? onProjectSettings(item.id) : onNavigate("project", item.id)}>{item.title}</button><Button variant="ghost" className="max-sm:h-11" onClick={() => onProjectSettings(item.id)} aria-label={`Настройки: ${item.title}`}>…</Button></div>)}</details> : null}
      </nav>
      <button type="button" className="mt-4 flex h-8 w-full items-center gap-2 px-4 text-xs text-muted-foreground hover:bg-muted max-sm:h-11" onClick={onTags}><Tags className="size-3.5" aria-hidden="true" />Теги</button>
      <button type="button" className="flex h-8 w-full items-center gap-2 px-4 text-xs text-muted-foreground hover:bg-muted max-sm:h-11" onClick={onAiSettings}><KeyRound className="size-3.5" aria-hidden="true" />AI и ключи</button>
      {onVaultMode ? <button type="button" className="flex h-8 w-full items-center gap-2 px-4 text-xs text-muted-foreground hover:bg-muted max-sm:h-11" onClick={onVaultMode}><FolderOpen className="size-3.5" aria-hidden="true" />Vault Mode</button> : null}
      <GitPanel />
      {mobileClose ? <p role="status" className="border-t px-4 py-3 text-[11px] text-muted-foreground">{storageStatus ?? "Сохранено на устройстве"}</p> : null}</div>
      {legacyHttpSyncEnabled ? <div className="mt-auto border-t px-3 py-2"><Suspense fallback={null}><HealthStatus /></Suspense></div> : null}
    </>
  );
}

export function AppSidebar(props: SidebarProps) {
  return <aside className="ql-glass hidden h-full w-[248px] shrink-0 flex-col border-r bg-sidebar md:flex"><SidebarContent {...props} /></aside>;
}

export function MobileSidebar(props: SidebarProps & { open?: boolean; onOpenChange?: Dispatch<SetStateAction<boolean>>; trigger?: boolean }) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = props.open ?? internalOpen;
  const setOpen = props.onOpenChange ?? setInternalOpen;
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      {props.trigger !== false ? <Dialog.Trigger asChild><Button size="icon" variant="ghost" aria-label="Открыть навигацию" className="md:hidden"><PanelLeft /></Button></Dialog.Trigger> : null}
      <Dialog.Portal>
        <Dialog.Overlay className="palette-overlay fixed inset-0 z-50 bg-black/65" />
        <Dialog.Content className="ql-glass sheet-content vault-safe-area fixed inset-y-0 left-0 z-[60] flex w-[276px] max-w-[85vw] flex-col border-r bg-sidebar outline-none">
          <Dialog.Title className="sr-only">Навигация QuestLog</Dialog.Title><Dialog.Description className="sr-only">Персонаж, представления и локальные проекты.</Dialog.Description>
          <SidebarContent {...props} mobileClose={() => setOpen(false)} onNavigate={(view, project) => { props.onNavigate(view, project); setOpen(false); }} onNewProject={() => { setOpen(false); props.onNewProject(); }} onTags={() => { setOpen(false); props.onTags(); }} onAiSettings={() => { setOpen(false); props.onAiSettings(); }} onProjectSettings={(id) => { setOpen(false); props.onProjectSettings(id); }} onCreateDefaults={() => { setOpen(false); props.onCreateDefaults(); }} onOpenCharacter={() => { setOpen(false); props.onOpenCharacter(); }} onShop={() => { setOpen(false); props.onShop(); }} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
