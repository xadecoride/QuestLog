import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, ChevronRight, Database, FileText, History, Inbox, Info, KeyRound, Keyboard, Menu, Plus, Repeat, Search, Settings2, ShoppingBag, Sun, Tags, Terminal, ZoomIn, ZoomOut } from "lucide-react";
import { AppSidebar, Brand, MobileSidebar } from "@/components/app-sidebar";
import { CommandPalette, type CommandAction } from "@/components/command-palette";
import { QuickAddBar } from "@/components/quick-add-bar";
import { OccurrenceRow } from "@/components/occurrence-row";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip";
import { LocalCommands } from "@/lib/application/commands";
import { useActiveIdentity, useWorkspace, useWorkspaceData } from "@/lib/db/use-workspace";
import type { WorkspaceDatabase } from "@/lib/db/database";
import type { EntityMap, LocalIdentity, Task } from "@/lib/domain/contracts";
import { useOfflineShell } from "@/lib/pwa";
import { useSync } from "@/lib/sync/use-sync";
import { legacyHttpSyncEnabled } from "@/config/features";
import { VAULT_PICKED_EVENT, restoreVaultFolder, type PickedVaultFolder } from "@/lib/vault/pick";
import { openVault } from "@/lib/vault/manifest";
import { openVaultSession, setActiveVaultSession, useVaultWorkspace, type VaultWorkspaceSession } from "@/lib/vault/workspace";
import { handleZoomKey, resetUiZoom, useUiZoom, zoomIn, zoomOut } from "@/lib/ui-zoom";
import type { TaskRowProps } from "@/components/task-row";
import { effectiveDeadline, localDay } from "@/lib/domain/task-dates";
import { completionOnTime, habitAward, taskAward } from "@/lib/domain/task-award";
import { habitStreakView } from "@/lib/domain/habit-view";
import { describeRecurrence, todayOccurrence, upcomingOccurrences } from "@/lib/domain/recurrence-ui";
import { readAiSettings } from "@/lib/ai/settings";
import type { AiSettings } from "@/lib/ai/settings";
import { buildAiContext } from "@/lib/ai/prompt";
import { openLocalCalendarStore, CalendarStore } from "@/lib/calendar/store";
import { defaultCalendarSettings, type CalendarSettings } from "@/lib/calendar/ics";
import { buildHeatmap } from "@/lib/analytics/heatmap";
import { buildWeeklyReview } from "@/lib/analytics/weekly-review";
import type { CalendarPlan } from "@/lib/ai/calendar-plan";

import { persistInboxRun } from "@/lib/ai/drafts";
import type { AiInboxResult } from "@/lib/ai/inbox";
import { DomainError } from "@/lib/domain/errors";
import { errorMessage } from "@/lib/ui-errors";
import { comparePosition, flattenTree, isEditingTarget, sortedHistory, statusLabels, visibleTasks, type ComposerMode, type WorkspaceView } from "@/lib/ui-workspace";

const TaskEditor = lazy(() => import("@/components/task-editor").then((module) => ({ default: module.TaskEditor })));
const ProjectEditor = lazy(() => import("@/components/project-editor").then((module) => ({ default: module.ProjectEditor })));
const TagEditor = lazy(() => import("@/components/project-editor").then((module) => ({ default: module.TagEditor })));
const MoveTaskDialog = lazy(() => import("@/components/move-task-dialog").then((module) => ({ default: module.MoveTaskDialog })));
const DataDialog = lazy(() => import("@/components/data-dialog").then((module) => ({ default: module.DataDialog })));
const OnboardingVaultDialog = lazy(() => import("@/components/onboarding-vault-dialog").then((module) => ({ default: module.OnboardingVaultDialog })));
const CharacterDialog = lazy(() => import("@/components/character-dialog").then((module) => ({ default: module.CharacterDialog })));
const HabitEditor = lazy(() => import("@/components/habit-editor").then((module) => ({ default: module.HabitEditor })));
const ShopDialog = lazy(() => import("@/components/shop-dialog").then((module) => ({ default: module.ShopDialog })));
const AiSettingsDialog = lazy(() => import("@/components/ai-settings-dialog").then((module) => ({ default: module.AiSettingsDialog })));
const AiReviewDialog = lazy(() => import("@/components/ai-review-dialog").then((module) => ({ default: module.AiReviewDialog })));
const SortableTaskList = lazy(() => import("@/components/sortable-task-list").then((module) => ({ default: module.SortableTaskList })));
const CalendarView = lazy(() => import("@/components/calendar-view").then((module) => ({ default: module.CalendarView })));
const AnalyticsView = lazy(() => import("@/components/analytics-view").then((module) => ({ default: module.AnalyticsView })));
const FocusView = lazy(() => import("@/components/focus-view").then((module) => ({ default: module.FocusView })));
const TodayWidget = lazy(() => import("@/components/today-widget").then((module) => ({ default: module.TodayWidget })));
const viewLabels = { today: "Сегодня", inbox: "Инбокс", log: "Журнал", plans: "Планы", trash: "Удаленные", project: "Проект", habits: "Привычки", calendar: "Календарь", analytics: "Графики", review: "Недельный обзор", focus: "Фокус" };

type OccurrenceEntry = {
  id: string; ownerId: string; kind: "habit" | "task"; title: string; meta: string;
  occurrenceKey: string; scheduledAt: string; completed: boolean; readOnly: boolean;
  reward?: { xp: number; gold: number; confirmed: boolean };
};

export default function App() {
  const { workspace, error, retry } = useWorkspace();
  if (!workspace) return <main className="p-5"><Brand /><div className="mt-6 max-w-lg border-y py-4">{error ? <><p role="alert" className="mb-3 text-sm text-red-300">{errorMessage(error)}</p><Button onClick={retry}>Повторить открытие хранилища</Button></> : <p role="status">Открытие локального хранилища…</p>}</div></main>;
  return <WorkspaceApp db={workspace.db} identity={workspace.identity} />;
}

function WorkspaceApp({ db, identity }: { db: WorkspaceDatabase; identity: LocalIdentity }) {
  const deviceId = identity.device_id, activeIdentity = useActiveIdentity(), offline = useOfflineShell();
  const [vault, setVault] = useState<VaultWorkspaceSession | null>(null);
  const vaultRef = useRef<VaultWorkspaceSession | null>(null);
  const changedWorkspace = !vault && (!!activeIdentity?.error || !!activeIdentity?.identity && JSON.stringify(activeIdentity.identity) !== JSON.stringify(identity));
  const dexieCommands = useMemo(() => new LocalCommands(db, deviceId), [db, deviceId]);
  const commands = vault ? vault.commands : dexieCommands;
  const [queryAttempt, setQueryAttempt] = useState(0);
  const dexieResult = useWorkspaceData(db, queryAttempt);
  const vaultResult = useVaultWorkspace(vault, queryAttempt);
  const result = vault ? vaultResult : dexieResult;
  const [initialShare] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const text = [params.get("title"), params.get("text"), params.get("url")].filter(Boolean).join("\n").trim();
    return { text, calendar: params.get("view") === "calendar", clean: !!(text || params.has("share") || params.has("view")) };
  });
  const [view, setView] = useState<WorkspaceView>(initialShare.calendar ? "calendar" : "today"), [projectId, setProjectId] = useState<string | null>(null);
  const [composerProject, setComposerProject] = useState<string | null>(null), [mode, setMode] = useState<ComposerMode>(initialShare.text ? "ai" : "task");
  const [selected, setSelected] = useState<string | null>(null), [editing, setEditing] = useState<string | null>(null);
  const [selectedHabit, setSelectedHabit] = useState<string | null>(null);
  const [openOnly, setOpenOnly] = useState(true), [paletteOpen, setPaletteOpen] = useState(false), [navOpen, setNavOpen] = useState(false), [paletteQuery, setPaletteQuery] = useState("");
  const [calendarStore, setCalendarStore] = useState<CalendarStore | null>(null);
  const [calendarSettings, setCalendarSettings] = useState<CalendarSettings>(() => defaultCalendarSettings(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const [sharedText] = useState<string | undefined>(initialShare.text || undefined);
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const widgetMode = new URLSearchParams(window.location.search).get("widget") === "today";
  const [dialog, setDialog] = useState<{ kind: "task" | "project" | "tags" | "move" | "data" | "character" | "habit" | "shop" | "ai" | "review" | "vault"; id: string | null; task?: Task; project?: EntityMap["project"]; habit?: EntityMap["habit"]; review?: AiInboxResult } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [rowLimit, setRowLimit] = useState(200);
  const [focusRequest, setFocusRequest] = useState(0), [announcement, setAnnouncement] = useState("");
  const [pending, setPending] = useState(0), [saveError, setSaveError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null), aiRef = useRef<HTMLTextAreaElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null), dialogFocus = useRef<HTMLElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const pendingFocus = useRef<{ id: string | null; removed: string } | null>(null);
  const data = result?.data;
  const tasks = useMemo(() => data?.tasks ?? [], [data]);
  const projects = data?.projects ?? [], sections = data?.sections ?? [], tags = data?.tags ?? [], stats = data?.stats ?? [];

  // Calendar (ADR-036): Vault calendar/*.md when a Vault is active, otherwise
  // bounded device-local calendar storage. No background network or OAuth.
  useEffect(() => {
    let cancelled = false;
    const open = async () => {
      if (vault) { setCalendarStore(new CalendarStore(vault.repo.fs)); return; }
      const local = await openLocalCalendarStore();
      if (!cancelled) setCalendarStore(local);
    };
    void open();
    return () => { cancelled = true; };
  }, [vault]);

  useEffect(() => {
    let cancelled = false;
    void calendarStore?.readSettings().then((settings) => { if (!cancelled) setCalendarSettings(settings); }).catch(() => {});
    return () => { cancelled = true; };
  }, [calendarStore]);

  useEffect(() => {
    let cancelled = false;
    void readAiSettings().then((settings) => { if (!cancelled) setAiSettings(settings); }).catch(() => { if (!cancelled) setAiSettings(null); });
    return () => { cancelled = true; };
  }, [dialog]);

  useEffect(() => {
    if (initialShare.clean) window.history.replaceState(null, "", window.location.pathname);
  }, [initialShare.clean]);

  // Vault Mode activation: restore a previously picked folder on boot, and
  // switch the whole read/write path when the onboarding dialog publishes a
  // freshly created/opened/cloned vault. Any unusable stored handle falls back
  // to the legacy Dexie workspace without deleting data.
  useEffect(() => {
    let cancelled = false;
    const adopt = (session: VaultWorkspaceSession) => {
      if (cancelled) { session.dispose(); return; }
      vaultRef.current?.dispose();
      vaultRef.current = session;
      setActiveVaultSession(session);
      setVault(session);
      setSaveError("");
    };
    const activate = async (picked: PickedVaultFolder) => {
      try {
        // Only folders that already carry a Vault manifest switch the task UI;
        // picking an arbitrary Git repo in the Source Control panel must not
        // initialize a new vault or dirty that repository with extra files.
        await openVault(picked.fs);
        const session = await openVaultSession(picked, db, deviceId);
        if (session.getState().error) {
          const failure = session.getState().error;
          session.dispose();
          throw failure;
        }
        adopt(session);
      } catch (error) {
        if (!cancelled && !(error instanceof Error && error.message === "VAULT_NOT_OPEN")) setSaveError(errorMessage(error));
      }
    };
    void (async () => {
      try {
        const picked = await restoreVaultFolder();
        if (!picked || cancelled) return;
        await openVault(picked.fs);
        const session = await openVaultSession(picked, db, deviceId);
        if (cancelled) { session.dispose(); return; }
        if (session.getState().error) { session.dispose(); return; }
        vaultRef.current?.dispose();
        vaultRef.current = session;
        setActiveVaultSession(session);
        setVault(session);
      } catch { /* stored handle unavailable: keep the Dexie workspace */ }
    })();
    const onPicked = (event: Event) => {
      const detail = (event as CustomEvent<PickedVaultFolder>).detail;
      if (detail?.fs) void activate(detail);
    };
    globalThis.addEventListener?.(VAULT_PICKED_EVENT, onPicked);
    return () => {
      cancelled = true;
      globalThis.removeEventListener?.(VAULT_PICKED_EVENT, onPicked);
    };
  }, [db, deviceId]);
  useEffect(() => () => {
    vaultRef.current?.dispose();
    vaultRef.current = null;
    setActiveVaultSession(null);
  }, []);
  const habits = data?.habits ?? [], revisions = data?.scheduleRevisions ?? [], habitLogs = [...(data?.habitLogs ?? []), ...(data?.authoritativeHabitLogs ?? [])];
  const taskRecords = [...(data?.taskOccurrences ?? []), ...(data?.authoritativeTaskOccurrences ?? [])];
  const showRpg = data?.preferences.show_rpg ?? true, feedbackEnabled = data?.preferences.completion_feedback ?? true;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const tagById = new Map(tags.map((tag) => [tag.id, tag]));
  const habitById = new Map(habits.map((habit) => [habit.id, habit]));
  const revisionById = new Map(revisions.map((revision) => [revision.id, revision]));
  const activeProjects = new Set(projects.filter((project) => !project.deleted_at && !project.archived_at).map((project) => project.id));
  const currentProject = projectId ? projectById.get(projectId) : undefined;
  const activeComposerProject = projects.some((item) => item.id === composerProject && !item.deleted_at && !item.archived_at) ? composerProject : null;
  const filtered = visibleTasks(tasks, projects, view, projectId, openOnly, now);
  const history = sortedHistory(data?.history ?? []);
  const ledgerByTask = new Map((data?.ledgers ?? []).map((entry) => [entry.award_key.slice(5), entry]));
  const ledgerByAward = new Map((data?.ledgers ?? []).map((entry) => [entry.award_key, entry]));
  const estimateByTask = new Map((data?.estimates ?? []).map((entry) => [entry.task_id, entry]));
  const occurrenceBySubject = new Map((data?.occurrenceEstimates ?? []).map((entry) => [entry.subject_key, entry]));
  const historySubjects = new Set(history.map((entry) => entry.subject_key));
  const flatRows = view === "log" ? history.filter((entry) => entry.subject_type === "task").flatMap((entry) => { const task = byId.get(entry.subject_key); return task ? [{ task, depth: 0, historyDate: entry.completed_at }] : []; }) : flattenTree(filtered);

  function habitReadOnly(habit: EntityMap["habit"]) {
    const project = habit.project_id ? projectById.get(habit.project_id) : undefined;
    return !!habit.deleted_at || !!habit.archived_at || !!project?.archived_at || !!project?.deleted_at;
  }
  function occurrenceReward(subject: string, base: boolean) {
    const estimate = occurrenceBySubject.get(subject), ledger = ledgerByAward.get(base ? `${subject}:base` : subject);
    const snapshot = estimate?.calculation_snapshot;
    return { xp: ledger?.xp_delta ?? snapshot?.xp_awarded ?? 0, gold: ledger?.gold_delta ?? snapshot?.gold_awarded ?? 0, confirmed: !!ledger };
  }
  function habitEntry(habit: EntityMap["habit"], occurrence = todayOccurrence(habit.recurrence, now), disabled = false): OccurrenceEntry | null {
    if (!occurrence) return null;
    const revision = revisionById.get(habit.recurrence.schedule_revision_id);
    if (!revision || occurrence.occurrence_key < revision.effective_from) return null;
    const completed = habitLogs.some((log) => log.habit_id === habit.id && log.schedule_revision_id === habit.recurrence.schedule_revision_id && log.occurrence_key === occurrence.occurrence_key);
    const subject = `habit:${habit.id}:${habit.recurrence.schedule_revision_id}:${occurrence.occurrence_key}`;
    const streak = habitStreakView({ habit, revisions, logs: habitLogs, streaks: data?.authoritativeHabitStreaks ?? [], nowMs: now });
    const reward = occurrenceReward(subject, true), predicted = habitAward(habit.difficulty, Math.max(1, streak.count + (completed ? 0 : 1)));
    const project = habit.project_id ? projectById.get(habit.project_id) : undefined;
    return {
      id: `habit:${habit.id}`, ownerId: habit.id, kind: "habit", title: habit.title,
      meta: `${describeRecurrence(habit.recurrence)} · серия ${streak.count}${streak.confirmed ? "" : " ≈"}${project ? ` · ${project.title}` : ""}`,
      occurrenceKey: occurrence.occurrence_key, scheduledAt: occurrence.scheduled_at, completed,
      readOnly: disabled || habitReadOnly(habit) || (!completed && Date.parse(occurrence.scheduled_at) > now),
      reward: completed && (reward.xp || reward.gold) ? reward : { xp: predicted.xp, gold: predicted.gold, confirmed: false },
    };
  }
  function taskEntry(task: Task, occurrence = todayOccurrence(task.recurrence!, now)): OccurrenceEntry | null {
    if (!task.recurrence || !occurrence) return null;
    const revision = task.recurrence.schedule_revision_id;
    const scheduleRevision = revisionById.get(revision);
    if (!scheduleRevision || occurrence.occurrence_key < scheduleRevision.effective_from) return null;
    const completed = taskRecords.some((record) => record.task_id === task.id && record.schedule_revision_id === revision && record.occurrence_key === occurrence.occurrence_key);
    const subject = `task-occurrence:${task.id}:${revision}:${occurrence.occurrence_key}`;
    const reward = occurrenceReward(subject, false);
    const estimate = occurrenceBySubject.get(subject);
    const predicted = taskAward(task.difficulty, task.priority, task.reward_mode, "normal", completionOnTime(new Date(now).toISOString(), effectiveDeadline(task, byId)));
    const project = task.project_id ? projectById.get(task.project_id) : undefined;
    return {
      id: `task-occurrence:${task.id}:${occurrence.occurrence_key}`, ownerId: task.id, kind: "task", title: task.title,
      meta: `${describeRecurrence(task.recurrence)}${project ? ` · ${project.title}` : ""}`,
      occurrenceKey: occurrence.occurrence_key, scheduledAt: occurrence.scheduled_at, completed, readOnly: !!task.deleted_at,
      reward: completed && (reward.xp || reward.gold || estimate) ? reward : { xp: predicted.xp, gold: predicted.gold, confirmed: false },
    };
  }
  const activeHabits = habits.filter((habit) => !habit.deleted_at && !habit.archived_at && (!habit.project_id || activeProjects.has(habit.project_id)));
  const listedHabits = view === "habits" ? (openOnly ? activeHabits : habits.filter((habit) => !habit.deleted_at)) : activeHabits;
  const todayEntries: OccurrenceEntry[] = view !== "today" ? [] : [
    ...tasks.filter((task) => task.recurrence && !task.deleted_at && task.status === "open" && (!task.project_id || activeProjects.has(task.project_id))).map((task) => taskEntry(task)).filter((entry): entry is OccurrenceEntry => !!entry),
    ...activeHabits.map((habit) => habitEntry(habit)).filter((entry): entry is OccurrenceEntry => !!entry),
  ];
  const planOccurrences = new Map<string, OccurrenceEntry[]>();
  if (view === "plans") {
    for (const task of tasks.filter((item) => item.recurrence && !item.deleted_at && item.status === "open" && (!item.project_id || activeProjects.has(item.project_id)))) {
      for (const occurrence of upcomingOccurrences(task.recurrence!, now, 7)) {
        const entry = taskEntry(task, occurrence); if (!entry) continue;
        const day = occurrence.occurrence_key.slice(0, 10);
        const bucket = planOccurrences.get(day); if (bucket) bucket.push(entry); else planOccurrences.set(day, [entry]);
      }
    }
    for (const habit of activeHabits) {
      for (const occurrence of upcomingOccurrences(habit.recurrence, now, 7)) {
        const entry = habitEntry(habit, occurrence); if (!entry) continue;
        const day = occurrence.occurrence_key.slice(0, 10);
        const bucket = planOccurrences.get(day); if (bucket) bucket.push(entry); else planOccurrences.set(day, [entry]);
      }
    }
  }
  let groups: Array<{ id: string; label: string; rows: Array<{ task: Task; depth: number; historyDate?: string }>; occurrences: OccurrenceEntry[] }>;
  if (view === "project") groups = [{ id: "none", label: "Без раздела", rows: flattenTree(filtered.filter((task) => task.section_id === null)), occurrences: [] }, ...sections.filter((item) => item.project_id === projectId && !item.deleted_at).sort(comparePosition).map((section) => ({ id: section.id, label: section.title, rows: flattenTree(filtered.filter((task) => task.section_id === section.id)), occurrences: [] }))];
  else if (view === "plans") {
    const days = new Set<string>([...filtered.map((task) => task.scheduled_date ?? "Без даты"), ...planOccurrences.keys()]);
    const ordered = [...days].filter((day) => day !== "Без даты").sort();
    if (days.has("Без даты")) ordered.push("Без даты");
    groups = ordered.map((day) => ({ id: day, label: day, rows: flattenTree(filtered.filter((task) => (task.scheduled_date ?? "Без даты") === day)), occurrences: planOccurrences.get(day) ?? [] }));
  } else groups = [{ id: "all", label: "", rows: flatRows, occurrences: todayEntries }];
  const allRows = groups.flatMap((group) => group.rows), rows = allRows.slice(0, rowLimit);
  const loadedIds = new Set(rows.map((row) => row.task.id));
  const activeId = rows.some(({ task }) => task.id === selected) ? selected : rows[0]?.task.id ?? null;
  const activeHabit = listedHabits.some((habit) => habit.id === selectedHabit) ? selectedHabit : listedHabits[0]?.id ?? null;
  const title = view === "project" ? currentProject?.title ?? "Проект недоступен" : viewLabels[view];
  const date = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" }).format(now);
  const busy = pending > 0, unavailable = !data || !!result?.error || changedWorkspace;
  const sync = useSync(db, identity, unavailable || !legacyHttpSyncEnabled || !!vault, dialog?.kind === "data");
  const uiZoom = useUiZoom();
  useEffect(() => {
    function onZoomKey(event: KeyboardEvent) {
      if (handleZoomKey(event)) event.preventDefault();
    }
    window.addEventListener("keydown", onZoomKey);
    return () => window.removeEventListener("keydown", onZoomKey);
  }, []);
  const readOnlyView = view === "project" && (!!currentProject?.archived_at || !!currentProject?.deleted_at || !currentProject);
  const counts = { today: visibleTasks(tasks, projects, "today", null, true, now).length, inbox: visibleTasks(tasks, projects, "inbox", null, true, now).length, log: history.length, plans: visibleTasks(tasks, projects, "plans", null, true, now).length, trash: tasks.filter((task) => task.deleted_at).length, habits: activeHabits.length };

  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 60_000);
    document.addEventListener("visibilitychange", update);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, []);
  useEffect(() => { (mode === "task" ? inputRef.current : aiRef.current)?.focus(); }, [mode, focusRequest, unavailable]);

  const focusComposer = useCallback(() => { setMode("task"); setFocusRequest((value) => value + 1); }, []);
  const navigate = useCallback((next: WorkspaceView, project?: string) => {
    if (next === "focus") setFocusTaskId(selected);
    setView(next); setRowLimit(200); setProjectId(project ?? null); setComposerProject(project ?? null); setSelected(null); setSelectedHabit(null); setEditing(null); setMode("task"); setFocusRequest((value) => value + 1);
  }, [selected]);
  const focusTask = useCallback((id: string) => {
    setSelected(id); const node = rowRefs.current.get(id);
    node?.focus({ preventScroll: true }); node?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, []);
  const focusHabit = useCallback((id: string) => {
    setSelectedHabit(id); const node = rowRefs.current.get(id);
    node?.focus({ preventScroll: true }); node?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, []);
  useEffect(() => {
    const request = pendingFocus.current;
    if (!request || rows.some(({ task }) => task.id === request.removed)) return;
    pendingFocus.current = null;
    if (request.id && rowRefs.current.has(request.id)) focusTask(request.id); else focusComposer();
  }, [rows, focusTask, focusComposer]);

  const run = useCallback(async <T,>(command: () => Promise<T>): Promise<T> => {
    if (unavailable) throw new Error("Local storage read unavailable");
    setPending((value) => value + 1); setSaveError("");
    try { return await command(); }
    catch (error) { setSaveError(errorMessage(error)); throw error; }
    finally { setPending((value) => value - 1); }
  }, [unavailable]);
  function openDialog(kind: "task" | "project" | "tags" | "move" | "data" | "character" | "habit" | "shop" | "ai" | "vault", id: string | null = null) {
    dialogFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setEditing(null); setDialog({ kind, id, ...(id && (kind === "task" || kind === "move") ? { task: byId.get(id) } : {}), ...(id && kind === "project" ? { project: projectById.get(id) } : {}), ...(id && kind === "habit" ? { habit: habitById.get(id) } : {}) });
  }
  function restoreFocus() {
    if (dialogFocus.current?.isConnected) dialogFocus.current.focus();
    else if (view === "habits" && activeHabit && rowRefs.current.has(activeHabit)) focusHabit(activeHabit);
    else if (activeId && rowRefs.current.has(activeId)) focusTask(activeId); else focusComposer();
  }
  function openReview(result: AiInboxResult) {
    dialogFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setEditing(null);
    setDialog({ kind: "review", id: null, review: result });
  }
  /**
   * Explicit AI action: the text is already saved on this device, the request
   * only leaves the browser after settings, consent and the provider key were
   * saved. Drafts stay in memory until the user accepts them in Review (§5.11).
   */
  async function parseAi(text: string, signal?: AbortSignal) {
    const settings = await readAiSettings();
    if (!settings) throw new DomainError("AI_NOT_CONFIGURED");
    const context = buildAiContext({
      now: new Date(now),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: typeof navigator !== "undefined" && navigator.language ? navigator.language : "ru-RU",
      projects, sections, tags,
    });
    const result = await persistInboxRun({ settings, context, inputText: text, customInstructions: settings.custom_instructions, signal });
    openReview(result);
  }
  function toggleOccurrence(entry: OccurrenceEntry) {
    if (busy || entry.completed || entry.readOnly) return;
    const reward = entry.reward ?? { xp: 0, gold: 0 };
    void run(async () => {
      if (entry.kind === "habit") await commands.completeHabitOccurrence(entry.ownerId, entry.occurrenceKey);
      else await commands.completeTaskOccurrence(entry.ownerId, entry.occurrenceKey);
    }).then(() => setAnnouncement(`Отметка сохранена сразу. Начислено +${reward.xp} XP · ${reward.gold} G (локально; сервер подтвердит в фоне). Повторно награда не начисляется.`)).catch(() => {});
  }
  function openOccurrence(entry: OccurrenceEntry) {
    if (entry.kind === "habit") openDialog("habit", entry.ownerId);
    else openDialog("task", entry.ownerId);
  }
  function toggleHabitRow(id: string) {
    const habit = habitById.get(id), entry = habit ? habitEntry(habit) : null;
    if (entry) toggleOccurrence(entry);
  }
  function readOnly(task: Task) { const project = task.project_id ? projectById.get(task.project_id) : undefined; return !!task.deleted_at || !!project?.archived_at || !!project?.deleted_at; }
  function toggleTask(id: string) {
    const task = byId.get(id); if (!task || busy || readOnly(task)) return;
    if (task.recurrence) { setAnnouncement("Повторяющаяся задача отмечается по occurrence в «Сегодня». Обычный статус расписания не меняется; отмена останавливает будущие повторения."); return; }
    const index = rows.findIndex((row) => row.task.id === id);
    const disappears = view !== "log" && view !== "trash" && (view !== "project" || openOnly) && task.status === "open";
    if (disappears) pendingFocus.current = { id: rows[index + 1]?.task.id ?? rows[index - 1]?.task.id ?? null, removed: id };
    const legacy = historySubjects.has(id) && !estimateByTask.has(id) && !ledgerByTask.has(id);
    const award = taskAward(task.difficulty, task.priority, task.reward_mode, legacy ? "legacy_none" : "normal", completionOnTime(new Date(now).toISOString(), effectiveDeadline(task, byId)));
    void run(() => task.status === "open" ? commands.completeTask(id) : commands.reopenTask(id)).then(() => {
      setAnnouncement(task.status !== "open" ? "Задача снова открыта. История и прежние награды сохранены." : legacy ? "Задача завершена сразу. Старая история не даёт награды задним числом." : `Задача завершена сразу. Начислено +${award.xp} XP · ${award.gold} G (локально; сервер подтвердит в фоне). Повторных наград нет.`);
    }).catch(() => { pendingFocus.current = null; });
  }
  async function saveTitle(task: Task, title: string) {
    await run(() => commands.saveTask(task.id, { expected: task, patch: { title } }));
    setEditing(null); setAnnouncement("Название сохранено на устройстве."); focusTask(task.id);
  }
  const showPalette = useCallback(() => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setPaletteOpen(true);
  }, []);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.defaultPrevented || dialog || dragging || document.querySelector('[role="dialog"]') && !paletteOpen) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); if (paletteOpen) setPaletteOpen(false); else showPalette(); return; }
      if (paletteOpen || event.metaKey || event.ctrlKey || event.altKey || isEditingTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "n") { event.preventDefault(); if (view === "habits") openDialog("habit"); else focusComposer(); return; }
      if (["1", "2", "3", "4"].includes(key)) { event.preventDefault(); navigate(key === "1" ? "today" : key === "2" ? "inbox" : key === "3" ? "log" : "habits"); return; }
      if (key === "5") { event.preventDefault(); openDialog("shop"); return; }
      if (view === "habits") {
        if (["j", "k", "arrowdown", "arrowup"].includes(key) && listedHabits.length) {
          event.preventDefault(); const index = listedHabits.findIndex((habit) => habit.id === activeHabit);
          const target = listedHabits[Math.max(0, Math.min(listedHabits.length - 1, index + (key === "j" || key === "arrowdown" ? 1 : -1)))];
          if (target) focusHabit(target.id); return;
        }
        if (event.target instanceof HTMLElement && event.target.closest("button, a")) return;
        if (activeHabit && key === " ") { event.preventDefault(); if (!event.repeat) toggleHabitRow(activeHabit); return; }
        if (activeHabit && (key === "enter" || key === "d")) { event.preventDefault(); openDialog("habit", activeHabit); }
        return;
      }
      if (["j", "k", "arrowdown", "arrowup"].includes(key) && rows.length) {
        event.preventDefault(); const index = rows.findIndex(({ task }) => task.id === activeId);
        const target = rows[Math.max(0, Math.min(rows.length - 1, index + (key === "j" || key === "arrowdown" ? 1 : -1)))];
        if (target) focusTask(target.task.id); return;
      }
      if (event.target instanceof HTMLElement && event.target.closest("button, a")) return;
      if (activeId && key === " ") { event.preventDefault(); if (!event.repeat) toggleTask(activeId); }
      if (activeId && key === "enter") { event.preventDefault(); const task = byId.get(activeId); if (task && !readOnly(task)) setEditing(activeId); }
      if (activeId && key === "d") { event.preventDefault(); openDialog("task", activeId); }
      if (activeId && key === "m" && view !== "log" && view !== "trash") { const task = byId.get(activeId); if (task && !readOnly(task)) { event.preventDefault(); openDialog("move", activeId); } }
    }
    window.addEventListener("keydown", onKeyDown); return () => window.removeEventListener("keydown", onKeyDown);
  });

  async function addTask(title: string, tagTitles: string[], chosenProject: string | null) {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const task = await run(() => commands.quickAdd({ task: { title, project_id: chosenProject, timezone, scheduled_date: view === "today" ? localDay(Date.now(), timezone) : null }, tag_titles: tagTitles }));
    if (view === "log" || view === "trash" || view === "inbox" && chosenProject || view === "project" && chosenProject !== projectId) navigate(chosenProject ? "project" : "inbox", chosenProject ?? undefined);
    setSelected(task.id); setAnnouncement("Задача сохранена на устройстве.");
  }
  const actions: CommandAction[] = [
    ...(["today", "inbox", "log", "plans", "habits"] as const).map((target, i): CommandAction => ({ id: target, label: `Открыть ${viewLabels[target]}`, icon: [Sun, Inbox, History, CalendarDays, Repeat][i]!, group: "Навигация", ...(i < 3 ? { shortcut: String(i + 1) } : target === "habits" ? { shortcut: "4" } : {}), run: () => navigate(target) })),
    ...projects.filter((item) => !item.deleted_at).map((item): CommandAction => ({ id: item.id, label: `Проект: ${item.title}${item.archived_at ? " (архив)" : ""}`, icon: Terminal, group: "Навигация", run: () => navigate("project", item.id) })),
    { id: "new", label: "Новая задача", icon: Plus, group: "Действия", shortcut: "N", run: focusComposer },
    { id: "new-habit", label: "Новая привычка", icon: Repeat, group: "Действия", run: () => openDialog("habit") },
    { id: "new-project", label: "Новый проект", icon: Plus, group: "Действия", run: () => openDialog("project") },
    { id: "tags", label: "Управлять тегами", icon: Tags, group: "Действия", run: () => openDialog("tags") },
    { id: "shop", label: "Открыть магазин", icon: ShoppingBag, group: "Навигация", shortcut: "5", run: () => openDialog("shop") },
    { id: "character", label: "Персонаж и RPG", icon: Settings2, group: "Действия", run: () => openDialog("character") },
    { id: "ai-settings", label: "AI и ключи", icon: KeyRound, group: "Действия", run: () => openDialog("ai") },
    { id: "data", label: "Данные и офлайн", icon: Database, group: "Действия", run: () => openDialog("data") },
    { id: "sync", label: "Синхронизировать", icon: Database, group: "Действия", run: () => { if (sync.summary?.control?.enabled) void sync.synchronize(); else openDialog("data"); } },
    ...(view !== "log" && view !== "trash" && view !== "habits" && activeId && byId.get(activeId) && !readOnly(byId.get(activeId)!) ? [{ id: "move", label: "Переместить выбранную задачу", icon: FileText, group: "Действия" as const, shortcut: "M", run: () => openDialog("move", activeId) }] : []),
    ...(view === "habits" && activeHabit ? [{ id: "habit-details", label: "Открыть выбранную привычку", icon: FileText, group: "Действия" as const, shortcut: "D", run: () => openDialog("habit", activeHabit) }] : activeId ? [{ id: "details", label: "Открыть детали выбранной задачи", icon: FileText, group: "Действия" as const, shortcut: "D", run: () => openDialog("task", activeId) }] : []),
    { id: "ai", label: "Ввести текст в AI-инбокс", icon: Terminal, group: "Действия", run: () => { setMode("ai"); setFocusRequest((value) => value + 1); } },
  ];
  const todayUtc = localDay(now, "UTC");
  const heatmap = useMemo(() => buildHeatmap({
    completions: data?.history ?? [],
    habitLogs: [...(data?.habitLogs ?? []), ...(data?.authoritativeHabitLogs ?? [])],
    habits: data?.habits ?? [],
    today: todayUtc,
    weekStart: calendarSettings.week_start,
  }), [data?.history, data?.habitLogs, data?.authoritativeHabitLogs, data?.habits, todayUtc, calendarSettings.week_start]);
  const weekly = useMemo(() => buildWeeklyReview({
    completions: data?.history ?? [],
    habitLogs: [...(data?.habitLogs ?? []), ...(data?.authoritativeHabitLogs ?? [])],
    tasks,
    today: todayUtc,
  }), [data?.history, data?.habitLogs, data?.authoritativeHabitLogs, tasks, todayUtc]);

  const createTaskFromEvent = (title: string, day: string) => {
    setMode("task");
    setComposerProject(null);
    setSaveError("");
    // Prefill through the same local command path; never auto-save or send to AI.
    void run(() => commands.quickAdd({ task: { title: `${title} — подготовка`, project_id: null, timezone: calendarSettings.timezone, scheduled_date: day }, tag_titles: [] }))
      .then(() => setAnnouncement(`Задача из события создана на ${day}.`))
      .catch(() => {});
  };

  const applyCalendarPlan = async (plan: CalendarPlan) => {
    if (!calendarStore || busy || unavailable) throw new Error("Calendar unavailable");
    const createdIds: string[] = [];
    try {
      for (const item of plan.events) {
        const event = await calendarStore.createEvent({
          uid: "", title: item.title, start_local: item.start_local,
          end_local: item.end_local, all_day: item.all_day,
          timezone: calendarSettings.timezone, description: item.description, location: item.location, rrule: null,
        });
        createdIds.push(event.id);
      }
      const byId = new Map(tasks.map((task) => [task.id, task]));
      for (const item of plan.task_dates) {
        const task = byId.get(item.task_id);
        if (!task || task.status !== "open" || task.deleted_at) continue;
        await run(() => commands.updateTask(task.id, { expected: task, patch: { scheduled_date: item.scheduled_date } }));
      }
      setAnnouncement(`План применён: событий ${createdIds.length}, переносов задач ${plan.task_dates.length}.`);
    } catch (error) {
      for (const id of createdIds) await calendarStore.deleteEvent(id).catch(() => {});
      throw error;
    }
  };

  const storageStatus = busy ? "Сохранение…" : saveError ? "Не сохранено" : unavailable ? "Хранилище недоступно" : "Сохранено на устройстве";
  const sidebar = { view, project: projectId, tasks, economy: data?.economy, stats, showRpg, projects: [...projects].sort(comparePosition), counts, storageStatus, onNavigate: navigate, onNewProject: () => openDialog("project" as const), onTags: () => openDialog("tags" as const), onAiSettings: () => openDialog("ai" as const), onVaultMode: () => openDialog("vault" as const), onProjectSettings: (id: string) => openDialog("project", id), onCreateDefaults: () => { void run(() => commands.createRecommendedStats()).then(() => setAnnouncement("Рекомендуемые характеристики созданы.")).catch(() => {}); }, onOpenCharacter: () => openDialog("character" as const), onShop: () => openDialog("shop" as const) };
  const editorTask = dialog?.kind === "task" && dialog.id ? byId.get(dialog.id) ?? dialog.task : undefined;
  const editorHabit = dialog?.kind === "habit" && dialog.id ? habitById.get(dialog.id) ?? dialog.habit : undefined;
  const storageIssue = unavailable ? <p role="alert" className="mb-3 border border-red-400/40 p-2 text-xs text-red-300">Хранилище недоступно. Черновик сохранен в открытом редакторе.<Button variant="outline" className="ml-2" onClick={() => setQueryAttempt((value) => value + 1)}>Повторить чтение</Button></p> : null;
  const commonDialog = { commands, busy: busy || unavailable, run, onClose: () => { setDialog(null); setSaveError(""); }, onRestoreFocus: restoreFocus, storageIssue };
  function moved(task: Task) { setAnnouncement("Позиция сохранена на устройстве."); if (view === "project" && task.project_id !== projectId || view === "inbox" && task.project_id) navigate(task.project_id ? "project" : "inbox", task.project_id ?? undefined); setSelected(task.id); }
  function reorder(task: Task, anchor: Task, side: "before" | "after") {
    void run(() => commands.reorderTask(task.id, { expected: task, placement: { project_id: task.project_id, section_id: task.section_id, parent_task_id: task.parent_task_id }, anchor, side })).then(moved).catch(() => {});
  }

  const specialized = view === "calendar"
    ? <CalendarView store={calendarStore} settings={calendarSettings} onSettingsChange={async (next) => { setCalendarSettings(next); try { await calendarStore?.writeSettings(next); } catch (error) { setSaveError(errorMessage(error)); } }} tasks={tasks} busy={busy} onError={setSaveError} onCreateTaskFromEvent={createTaskFromEvent} onApplyPlan={applyCalendarPlan} aiSettings={aiSettings} onRestoreFocus={restoreFocus} />
    : view === "analytics" ? <AnalyticsView heatmap={heatmap} weekly={weekly} showRpg={showRpg} />
    : view === "review" ? <AnalyticsView heatmap={heatmap} weekly={weekly} showRpg={showRpg} />
    : view === "focus" ? <FocusView tasks={tasks} initialTaskId={focusTaskId} disabled={busy || unavailable} onComplete={(task) => { toggleTask(task.id); setFocusTaskId(null); setView("today"); }} onExit={() => setView("today")} />
    : null;

  if (widgetMode) return <Suspense fallback={null}><TodayWidget tasks={tasks} now={now} onOpen={() => { window.history.replaceState(null, "", window.location.pathname); setView("today"); }} /></Suspense>;

  return <TooltipProvider delayDuration={400}><div className="vault-shell-safe flex h-[calc(100dvh*var(--ql-zoom-inv,1))] min-h-0 overflow-hidden">
    <a href="#main-content" className="sr-only fixed left-3 top-3 z-[80] rounded-sm bg-primary px-3 py-2 text-background focus:not-sr-only">Перейти к задачам</a>
    <AppSidebar {...sidebar} />
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="ql-glass flex h-11 shrink-0 items-center gap-1 border-b bg-sidebar px-2 sm:gap-2 sm:px-5"><MobileSidebar {...sidebar} open={navOpen} onOpenChange={setNavOpen} trigger={false} /><Button size="icon" variant="ghost" aria-label="Открыть навигацию" className="md:hidden" onClick={() => setNavOpen(true)}><Menu /></Button><div className="flex min-w-0 items-center gap-2 text-[11px]"><span className="hidden text-muted-foreground lg:inline">Рабочее пространство</span><ChevronRight className="hidden size-3 text-zinc-600 lg:block" aria-hidden="true" /><span className="truncate">{title}</span></div><time className="ml-auto hidden font-mono text-[10px] text-muted-foreground lg:inline">{date}</time><Button variant="ghost" className="h-7 min-w-0 gap-2 px-2 text-[10px] text-muted-foreground max-sm:h-11" aria-label="Данные и офлайн" onClick={() => openDialog("data")}><Database className="!size-3" /><span className="max-w-48 truncate max-sm:hidden" role="status">{sync.label}</span></Button><span className="ml-auto flex items-center gap-1 lg:ml-1" aria-label="Масштаб интерфейса"><Button variant="ghost" className="h-7 w-7 px-0 text-muted-foreground max-sm:h-11 max-sm:w-11" aria-label="Уменьшить интерфейс" onClick={() => zoomOut()}><ZoomOut className="!size-4" /></Button><button type="button" className="min-h-7 min-w-10 rounded-sm px-1 font-mono text-[10px] text-muted-foreground hover:bg-muted max-sm:min-h-11" aria-label="Сбросить масштаб интерфейса" title="Сбросить масштаб (Ctrl+0)" onClick={() => resetUiZoom()}>{Math.round(uiZoom * 100)}%</button><Button variant="ghost" className="h-7 w-7 px-0 text-muted-foreground max-sm:h-11 max-sm:w-11" aria-label="Увеличить интерфейс" onClick={() => zoomIn()}><ZoomIn className="!size-4" /></Button></span><Button variant="ghost" className="h-7 gap-2 border px-2 text-muted-foreground sm:ml-1 max-sm:h-11" onClick={showPalette} aria-label="Открыть команды"><Search className="!size-3" /><span className="hidden sm:inline">Команды</span><Kbd className="border-transparent bg-transparent max-sm:hidden">{ /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} K</Kbd></Button></header>
      <main id="main-content" className="flex min-h-0 min-w-0 flex-1 flex-col" tabIndex={-1}>
        <div className="flex h-12 shrink-0 items-center gap-3 px-4 sm:px-6"><h1 className="truncate text-[24px] font-medium tracking-[-0.045em]">{title}</h1>{currentProject?.archived_at && view === "project" ? <span className="text-xs text-muted-foreground">Архив</span> : null}<span className="shrink-0 font-mono text-[10px] text-muted-foreground">{view === "log" ? `${history.length} завершений` : view === "habits" ? `${listedHabits.length} привычек` : `${filtered.filter((task) => task.status === "open").length} открытых`}</span>{view === "project" && currentProject ? <Button variant="ghost" size="icon" className="ml-auto" aria-label="Настройки проекта" onClick={() => openDialog("project", currentProject.id)}><Settings2 /></Button> : null}</div>
        {specialized ? <Suspense fallback={<p role="status" className="px-4 py-2 text-xs">Открытие раздела…</p>}>{specialized}</Suspense> : <>
        {view === "habits" ? <div className="flex shrink-0 flex-wrap items-center gap-3 px-3 sm:px-6"><Button variant="outline" disabled={busy || unavailable} onClick={() => openDialog("habit")} className="max-sm:h-11"><Plus className="!size-3.5" />Новая привычка</Button><p className="text-[11px] text-muted-foreground">Одна отметка на occurrence. Расписание меняется новой будущей версией.</p></div>
          : <div className="shrink-0 px-3 sm:px-6"><QuickAddBar mode={mode} onModeChange={setMode} inputRef={inputRef} aiRef={aiRef} project={activeComposerProject} projects={projects} disabled={busy || unavailable || readOnlyView} onProjectChange={setComposerProject} onAdd={addTask} onParse={parseAi} sharedText={sharedText} /></div>}
        {changedWorkspace ? <p role="alert" className="border-b px-4 py-2 text-xs text-red-300">Активное пространство изменилось или registry недоступен. Черновики не удалены; запись заблокирована.<Button variant="outline" className="ml-2" onClick={() => openDialog("data")}>Открыть данные и перезагрузку</Button></p> : null}
        {offline.waiting ? <p role="status" className="border-b px-4 py-1 text-xs text-muted-foreground">Доступна новая версия. Черновики не будут закрыты автоматически.<Button variant="ghost" className="ml-2" onClick={() => openDialog("data")}>Открыть обновление</Button></p> : null}
        {result?.error ? <div role="alert" className="mx-4 mt-3 border border-red-400/40 p-2 text-xs text-red-300">{errorMessage(result.error)}<Button variant="outline" className="ml-2" onClick={() => setQueryAttempt((value) => value + 1)}>Повторить чтение</Button></div> : !result ? <p role="status" className="px-4 py-2 text-xs">Чтение локальных данных…</p> : null}
        {saveError && !dialog ? <p role="alert" className="px-4 py-2 text-xs text-red-300">{saveError}</p> : null}
        <div className="mt-3 flex h-8 shrink-0 items-center justify-between border-y px-4 sm:px-6 max-sm:h-11"><span className="flex items-center gap-2 text-[11px]">{view === "log" ? "Первые завершения" : view === "habits" ? "Привычки" : "Квесты"}<span className="font-mono text-[10px] text-muted-foreground">{view === "habits" ? listedHabits.length : rows.length}</span></span>{view === "project" || view === "habits" ? <button type="button" aria-pressed={openOnly} onClick={() => setOpenOnly((value) => !value)} className="rounded-sm px-2 py-1 text-[10px] text-muted-foreground hover:bg-muted max-sm:h-11">{view === "habits" ? openOnly ? "Активные" : "Все привычки" : openOnly ? "Только открытые" : "Все задачи"}</button> : showRpg ? <span className="text-[10px] text-muted-foreground">начислено сразу · ✓ сервер</span> : null}</div>
        {showRpg ? <div className="quest-column-header hidden h-7 shrink-0 items-center gap-3 border-b px-4 text-[11px] text-muted-foreground sm:grid" aria-hidden="true"><span /><span>Название</span><span>{view === "log" ? "Дата / состояние" : "Теги / план"}</span><span className="text-right">Награда</span></div> : null}
        <div className="min-h-0 flex-1 overflow-y-auto" data-task-scroll>
          {groups.filter((group) => group.id !== "none" || group.rows.length > 0).filter((group) => !group.rows.length || group.rows.some((row) => loadedIds.has(row.task.id))).map((group) => <section key={group.id} aria-label={group.label || "Задачи"}>{group.label ? <h2 className="border-b bg-sidebar px-4 py-2 font-mono text-[11px] text-muted-foreground">{group.label}</h2> : null}{group.occurrences.length ? <ul aria-label={group.label ? `${group.label}: повторения` : "Повторения и привычки"}>{group.occurrences.map((entry) => <OccurrenceRow key={entry.id} title={entry.title} meta={entry.meta} completed={entry.completed} disabled={busy || unavailable || entry.readOnly} reward={entry.reward} hideReward={!showRpg} feedbackEnabled={feedbackEnabled} tone={entry.kind} onToggle={() => toggleOccurrence(entry)} onOpen={() => openOccurrence(entry)} />)}</ul> : null}<ul aria-label={group.label || "Список квестов"}><Suspense fallback={<li role="status" className="px-4 py-2 text-xs">Открытие списка…</li>}><SortableTaskList enabled={(view === "inbox" || view === "project") && !busy && !unavailable && !readOnlyView && !editing} onDragging={setDragging} onReorder={reorder} rows={group.rows.filter((row) => loadedIds.has(row.task.id)).map((row): TaskRowProps => {
            const task = row.task, project = task.project_id ? projectById.get(task.project_id) : undefined;
            const context = `${task.deleted_at ? "Удалена" : statusLabels[task.status]}${project ? ` · ${project.title}${project.archived_at ? " (архив)" : ""}` : ""}${task.due_date || task.due_at ? ` · до ${task.due_date ?? task.due_at}` : ""}`;
            const ledger = ledgerByTask.get(task.id), estimate = estimateByTask.get(task.id), legacy = historySubjects.has(task.id) && !estimate && !ledger;
            const predicted = taskAward(task.difficulty, task.priority, task.reward_mode, legacy ? "legacy_none" : "normal", completionOnTime(new Date(now).toISOString(), effectiveDeadline(task, byId)));
            const reward = { xp: ledger?.xp_delta ?? estimate?.calculation_snapshot.xp_awarded ?? predicted.xp, gold: ledger?.gold_delta ?? estimate?.calculation_snapshot.gold_awarded ?? predicted.gold, confirmed: !!ledger, legacy };
            return { task, reward, hideReward: !showRpg, feedbackEnabled, draggable: !task.parent_task_id || row.depth > 0, depth: row.depth, tags: task.tag_ids.map((id) => tagById.get(id)?.title ?? "Удаленный тег"), context, historyDate: "historyDate" in row ? String(row.historyDate) : undefined, selected: task.id === activeId, editing: task.id === editing, disabled: busy || unavailable || readOnly(task), toggleDisabled: !!task.recurrence, register: (node) => { if (node) rowRefs.current.set(task.id, node); else rowRefs.current.delete(task.id); }, onFocus: focusTask, onToggle: toggleTask, onDetails: (id) => openDialog("task", id), onMove: !readOnly(task) && view !== "log" && view !== "trash" ? (id) => openDialog("move", id) : undefined, onSave: saveTitle, onCancel: (id) => { setEditing(null); setSaveError(""); focusTask(id); } };
          })} /></Suspense></ul></section>)}
          {view === "habits" ? <section aria-label="Привычки"><ul aria-label="Список привычек">{listedHabits.map((habit) => {
            const entry = habitEntry(habit), readOnlyHabit = busy || unavailable || habitReadOnly(habit);
            return <OccurrenceRow key={habit.id} title={habit.title} meta={entry?.meta ?? describeRecurrence(habit.recurrence)} completed={!!entry?.completed} disabled={readOnlyHabit || !entry || entry.readOnly} reward={entry?.reward} hideReward={!showRpg} feedbackEnabled={feedbackEnabled} tone="habit" register={(node) => { if (node) rowRefs.current.set(habit.id, node); else rowRefs.current.delete(habit.id); }} selected={habit.id === activeHabit} onFocus={() => setSelectedHabit(habit.id)} onToggle={() => entry && toggleOccurrence(entry)} onOpen={() => openDialog("habit", habit.id)} />;
          })}</ul>{!listedHabits.length ? <p className="border-b px-4 py-3 text-[11px] text-muted-foreground">Пока нет привычек. Создайте ежедневное или еженедельное повторение — история отметок сохранится отдельно.</p> : null}</section> : null}
          {view === "log" ? history.filter((entry) => entry.subject_type !== "task").map((entry) => {
            const parts = entry.subject_key.split(":"), owner = entry.subject_type === "task_occurrence" ? byId.get(parts[1] ?? "") : habitById.get(parts[1] ?? "");
            return <p key={entry.id} className="border-b px-4 py-2 text-xs text-muted-foreground"><time dateTime={entry.completed_at}>{entry.completed_at.slice(0, 10)}</time> · {owner?.title ?? (entry.subject_type === "task_occurrence" ? "Повторяющаяся задача недоступна" : "Привычка недоступна")} · {entry.subject_type === "task_occurrence" ? "повторение" : "привычка"} {(parts[3] ?? "").slice(0, 10)} · {entry.sync_version === "0" ? "≈ ожидает подтверждения" : "✓ подтверждено"}</p>;
          }) : null}
          {view === "log" ? history.filter((entry) => entry.subject_type === "task" && !byId.has(entry.subject_key)).map((entry) => <p key={entry.id} className="border-b px-4 py-2 text-xs text-muted-foreground">{entry.completed_at.slice(0, 10)} · Завершенная задача недоступна · история сохранена</p>) : null}
          {view === "log" && !history.length ? <p className="border-b px-4 py-3 text-[11px] text-muted-foreground">Пока нет завершений. Отметьте выполненную задачу — здесь сохранится история.</p> : null}
          {view === "trash" && !filtered.length ? <p className="border-b px-4 py-3 text-[11px] text-muted-foreground">Нет удаленных задач.</p> : null}
          {rows.length < allRows.length ? <Button variant="ghost" className="h-11 w-full justify-start border-b px-4" onClick={() => setRowLimit((value) => value + 200)}>Показать еще 200 ({rows.length} из {allRows.length})</Button> : null}
          <button type="button" onClick={() => view === "habits" ? openDialog("habit") : focusComposer()} disabled={unavailable || readOnlyView} className="flex h-9 w-full items-center gap-3 border-b px-4 text-[11px] text-muted-foreground hover:bg-muted max-sm:h-11"><Plus className="size-3.5" aria-hidden="true" /><span>{view === "habits" ? "Новая привычка" : "Новая задача"}</span><Kbd className="ml-auto">N</Kbd></button>
        </div>
        <footer className="ql-glass ql-dock flex shrink-0 items-center justify-between gap-2 border-t bg-sidebar px-2 text-[11px] text-muted-foreground sm:h-[34px] sm:px-4 max-sm:min-h-[64px]"><div className="hidden items-center gap-1.5 md:flex"><Keyboard className="mr-1 size-3" aria-hidden="true" /><Kbd>J</Kbd><Kbd>K</Kbd><span className="mr-2">выбрать</span><Kbd>Space</Kbd><span className="mr-2">выполнить</span><Kbd>Enter</Kbd><span>название</span><Kbd>D</Kbd><span>детали</span></div><span className="sr-only" role="status">{announcement}</span><div className="ml-auto hidden items-center gap-1.5 sm:flex"><span role="status">{storageStatus}</span><Tooltip content="Локальное сохранение ещё не подтверждение: в Vault-режиме награда подтверждается после локального Git-коммита, в legacy-режиме — после синхронизации с сервером. Скачайте JSON-копию и отдельную копию ключа, если используете legacy-доступ. AI-черновик сохраняется на этом устройстве."><button type="button" aria-label="О локальном сохранении"><Info className="size-3" /></button></Tooltip></div>
          <nav aria-label="Быстрая навигация" className="flex w-full items-center gap-1 px-1 sm:hidden">
            {([{ view: "today" as const, label: "Сегодня", icon: Sun }, { view: "inbox" as const, label: "Инбокс", icon: Inbox }, { view: "habits" as const, label: "Привычки", icon: Repeat }]).map(({ view: target, label, icon: Icon }) => (
              <button key={target} type="button" aria-current={view === target ? "page" : undefined} data-active={view === target} onClick={() => navigate(target)} className="ql-dock-button relative flex min-h-12 min-w-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-sm text-[10px] text-muted-foreground"><Icon className="size-4" strokeWidth={1.7} aria-hidden="true" /><span className="truncate">{label}</span></button>
            ))}
            <button type="button" aria-label="Все разделы" onClick={() => setNavOpen(true)} className="flex min-h-12 min-w-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-sm text-[10px] text-muted-foreground"><Menu className="size-4" strokeWidth={1.7} aria-hidden="true" /><span>Ещё</span></button>
            <button type="button" aria-label={view === "habits" ? "Новая привычка" : "Новая задача"} disabled={unavailable || readOnlyView} onClick={() => view === "habits" ? openDialog("habit") : focusComposer()} className="flex min-h-12 min-w-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-sm bg-primary text-background disabled:opacity-40"><Plus className="size-5" strokeWidth={2} aria-hidden="true" /><span className="text-[10px] font-medium">{view === "habits" ? "Привычка" : "Добавить"}</span></button>
          </nav>
        </footer>
        </>}
      </main>
    </div>
    <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} actions={actions} returnFocus={returnFocus} query={paletteQuery} />
    <Suspense fallback={<span role="status" className="fixed bottom-12 right-4 border bg-popover p-2 text-xs">Открытие редактора…</span>}>
      {editorTask && dialog?.kind === "task" ? <TaskEditor key={editorTask.id} {...commonDialog} now={now} task={editorTask} onWikiLink={(target) => { setPaletteQuery(target); setDialog(null); setPaletteOpen(true); }} tasks={tasks} projects={projects} sections={sections} tags={tags} stats={stats} onCreated={(task) => { setSelected(task.id); setAnnouncement("Подзадача сохранена."); }} /> : null}
      {dialog?.kind === "habit" ? <HabitEditor key={dialog.id ?? "new"} {...commonDialog} now={now} habit={editorHabit ?? null} projects={projects} tags={tags} stats={stats} onCreated={(habit) => { setSelectedHabit(habit.id); setAnnouncement("Привычка сохранена на устройстве."); }} /> : null}
      {dialog?.kind === "project" ? <ProjectEditor key={dialog.id ?? "new"} {...commonDialog} project={(dialog.id ? projectById.get(dialog.id) : undefined) ?? dialog.project ?? null} sections={sections} stats={stats} onCreated={(item) => navigate("project", item.id)} /> : null}
      {dialog?.kind === "tags" ? <TagEditor {...commonDialog} tags={tags} stats={stats} /> : null}
      {dialog?.kind === "move" && dialog.task ? <MoveTaskDialog key={dialog.task.id} {...commonDialog} task={dialog.task} tasks={tasks} projects={projects} sections={sections} onMoved={moved} /> : null}
    {dialog?.kind === "data" ? <DataDialog db={db} identity={identity} sync={sync} busy={busy} changed={changedWorkspace} offline={offline} vaultName={vault?.picked.name} onClose={commonDialog.onClose} onRestoreFocus={restoreFocus} /> : null}
    {dialog?.kind === "character" ? <CharacterDialog {...commonDialog} stats={stats} preferences={{ show_rpg: showRpg, completion_feedback: feedbackEnabled }} /> : null}
      {dialog?.kind === "shop" ? <ShopDialog {...commonDialog} rewards={data?.rewards ?? []} purchases={data?.purchases ?? []} habits={habits} revisions={revisions} habitLogs={habitLogs} authoritativeHabitLogs={data?.authoritativeHabitLogs ?? []} history={history} confirmedGold={data?.economy.confirmedGold ?? 0} pendingGold={data?.economy.pendingGold ?? 0} projects={projects} now={now} /> : null}
      {dialog?.kind === "vault" ? <OnboardingVaultDialog db={db} onClose={commonDialog.onClose} onRestoreFocus={restoreFocus} /> : null}
      {dialog?.kind === "ai" ? <AiSettingsDialog onClose={commonDialog.onClose} onRestoreFocus={restoreFocus} storageIssue={storageIssue} projects={projects} sections={sections} tags={tags} contextLoaded={!!data} /> : null}
      {dialog?.kind === "review" && dialog.review ? <AiReviewDialog result={dialog.review} projects={projects} sections={sections} tags={tags} commands={commands} busy={busy || unavailable} run={run} showRpg={showRpg} now={now} onClose={commonDialog.onClose} onRestoreFocus={restoreFocus} onAccepted={(created) => setAnnouncement(`AI-черновики сохранены: задач ${created.tasks.length}, привычек ${created.habits.length}.`)} /> : null}
    </Suspense>
  </div></TooltipProvider>;
}
