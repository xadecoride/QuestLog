import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  completionSchema, defaultUiPreferences, habitLogSchema, inventoryPurchaseSchema, taskOccurrenceSchema,
  uiPreferencesSchema, type TaskOccurrence,
} from "../domain/contracts";
import {
  authoritativePurchaseSchema, characterSchema, type CompletionEstimate, type OccurrenceEstimate,
} from "../domain/economy";
import { purchaseView } from "../domain/shop";
import type { WorkspaceDatabase } from "../db/database";
import type { WorkspaceData } from "../db/read-workspace";
import type { PickedVaultFolder } from "./pick";
import { readVaultManifest, writeVaultManifest } from "./manifest";
import { VaultEconomyStore } from "./economy-store";
import { VaultRepository } from "./repository";
import { VaultUiCommands } from "./workspace-commands";

export interface VaultSessionState {
  data: WorkspaceData | null;
  error: unknown;
}

export interface VaultSessionOptions {
  now?: () => string;
}

/**
 * Reactive Vault Mode session for the UI (stage "UI → Vault").
 *
 * Reads Markdown entities from VaultRepository and the append-only economy
 * files from VaultEconomyStore, and projects them into the same read model
 * the existing components already consume. Pending completions and frozen
 * occurrences are surfaced as local (sync_version "0") rows so the UI shows
 * optimistic rewards before a Git commit confirms the ledger batch.
 */
export class VaultWorkspaceSession {
  readonly commands: VaultUiCommands;
  private state: VaultSessionState = { data: null, error: null };
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    readonly picked: PickedVaultFolder,
    readonly db: WorkspaceDatabase,
    readonly deviceId: string,
    readonly repo: VaultRepository,
    readonly store: VaultEconomyStore,
  ) {
    this.commands = new VaultUiCommands(db, deviceId, repo, store, { onChange: () => this.refresh() });
    this.unsubscribe = repo.indexer.subscribe(() => { void this.refresh(); });
  }

  getState = (): VaultSessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  refresh(): Promise<void> {
    const run = async () => {
      if (this.disposed) return;
      try {
        const data = await buildVaultWorkspaceData(this);
        if (this.disposed) return;
        this.state = { data, error: null };
      } catch (error) {
        if (this.disposed) return;
        this.state = { data: this.state.data, error };
      }
      this.emit();
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  /** Called by GitPanel right before a commit: validate and publish staged economy rows. */
  async prepareGitCommit(): Promise<void> {
    await this.store.commitEconomyBatch({ authorityMode: "remote_synced", committedOid: null });
    await this.refresh();
  }

  /** Called after a local Git commit to record the confirmed head oid. */
  async afterGitCommit(oid: string): Promise<void> {
    const manifest = await readVaultManifest(this.repo.fs);
    if (manifest) {
      await writeVaultManifest(this.repo.fs, { ...manifest, confirmed_head_oid: oid, updated_at: new Date().toISOString() });
    }
    await this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.listeners.clear();
  }
}

export async function openVaultSession(
  picked: PickedVaultFolder,
  db: WorkspaceDatabase,
  deviceId: string,
  options: VaultSessionOptions = {},
): Promise<VaultWorkspaceSession> {
  const repo = await VaultRepository.open(picked.fs, { deviceId, now: options.now });
  const store = new VaultEconomyStore(picked.fs, repo, { deviceId, now: options.now });
  const session = new VaultWorkspaceSession(picked, db, deviceId, repo, store);
  await session.refresh();
  return session;
}

let activeSession: VaultWorkspaceSession | null = null;
export function setActiveVaultSession(session: VaultWorkspaceSession | null): void {
  activeSession = session;
}
export function getActiveVaultSession(): VaultWorkspaceSession | null {
  return activeSession;
}

function entityBase(workspaceId: string, deviceId: string, at: string) {
  return {
    workspace_id: workspaceId, created_at: at, updated_at: at, deleted_at: null,
    sync_version: "0", updated_by_device_id: deviceId,
  };
}

async function buildVaultWorkspaceData(session: VaultWorkspaceSession): Promise<WorkspaceData> {
  const { repo, store, db, deviceId } = session;
  const collections = repo.collections();
  const ledgerState = await store.loadLedger();
  const staging = await store.loadStaging();
  const view = await store.economyView();
  let storedPreferences: unknown;
  try { storedPreferences = await db.ui_preferences.get("active"); }
  catch { storedPreferences = undefined; }
  const preferences = uiPreferencesSchema.parse(storedPreferences ?? defaultUiPreferences);
  const now = new Date().toISOString();
  const base = entityBase(repo.workspaceId, deviceId, now);

  const authoritativeHistory = ledgerState.completions;
  const authoritativeSubjects = new Set(authoritativeHistory.map((item) => item.subject_key));
  const awardedKeys = new Set(ledgerState.ledger.map((item) => item.award_key));

  const localHistory: WorkspaceData["history"] = [];
  const localTaskOccurrences: TaskOccurrence[] = [];
  const localHabitLogs: WorkspaceData["habitLogs"] = [];

  for (const estimate of staging.estimates) {
    if (authoritativeSubjects.has(estimate.task_id) || awardedKeys.has(`task:${estimate.task_id}`)) continue;
    const calculation = estimate.calculation_snapshot;
    localHistory.push(completionSchema.parse({
      id: estimate.id, workspace_id: repo.workspaceId, subject_type: "task", subject_key: estimate.task_id,
      completed_at: estimate.completed_at, difficulty_snapshot: calculation.difficulty,
      priority_snapshot: calculation.priority, effective_deadline_snapshot: calculation.effective_deadline,
      stat_id_snapshot: estimate.stat_id ?? null, formula_version: "rpg-v1",
      command_id: estimate.command_id, created_at: estimate.completed_at, sync_version: "0",
    }));
  }

  for (const estimate of staging.occurrenceEstimates as OccurrenceEstimate[]) {
    const awardKey = estimate.owner_type === "habit" ? `${estimate.subject_key}:base` : estimate.subject_key;
    if (authoritativeSubjects.has(estimate.subject_key) || awardedKeys.has(awardKey) || awardedKeys.has(estimate.subject_key)) continue;
    const calculation = estimate.calculation_snapshot;
    const habit = "kind" in calculation;
    localHistory.push(completionSchema.parse({
      id: estimate.id, workspace_id: repo.workspaceId,
      subject_type: estimate.owner_type === "task" ? "task_occurrence" : "habit_occurrence",
      subject_key: estimate.subject_key, completed_at: estimate.completed_at,
      difficulty_snapshot: calculation.difficulty,
      priority_snapshot: habit ? "medium" : calculation.priority,
      effective_deadline_snapshot: habit ? null : calculation.effective_deadline,
      stat_id_snapshot: estimate.stat_id ?? null, formula_version: "rpg-v1",
      command_id: estimate.command_id, created_at: estimate.completed_at, sync_version: "0",
    }));
    if (estimate.owner_type === "task") {
      localTaskOccurrences.push(taskOccurrenceSchema.parse({
        ...base, id: estimate.id, task_id: estimate.owner_id, schedule_revision_id: estimate.schedule_revision_id,
        occurrence_key: estimate.occurrence_key, scheduled_local_at: estimate.occurrence_key,
        completed_at: estimate.completed_at,
      }));
    } else {
      localHabitLogs.push(habitLogSchema.parse({
        ...base, id: estimate.id, habit_id: estimate.owner_id, schedule_revision_id: estimate.schedule_revision_id,
        occurrence_key: estimate.occurrence_key, scheduled_local_at: estimate.occurrence_key,
        status: "completed", completed_at: estimate.completed_at, shield_purchase_id: null,
      }));
    }
  }

  for (const command of staging.commands) {
    if (command.kind !== "habit.freeze") continue;
    const subject = `habit:${command.habit_id}:${command.schedule_revision_id}:${command.occurrence_key}`;
    if (authoritativeSubjects.has(subject)) continue;
    localHabitLogs.push(habitLogSchema.parse({
      ...base, id: command.log_id, habit_id: command.habit_id, schedule_revision_id: command.schedule_revision_id,
      occurrence_key: command.occurrence_key, scheduled_local_at: command.scheduled_local_at,
      status: "frozen", completed_at: null, shield_purchase_id: command.shield_purchase_id,
    }));
  }

  const localPurchases: WorkspaceData["localPurchases"] = [];
  for (const command of staging.commands) {
    if (command.kind !== "reward.purchase") continue;
    const reward = collections.reward.find((item) => item.id === command.reward_id);
    if (!reward) continue;
    localPurchases.push(inventoryPurchaseSchema.parse({
      ...base, id: command.purchase_id, reward_id: reward.id,
      reward_title_snapshot: reward.title, reward_kind_snapshot: reward.kind,
      unit_price_gold: reward.price_gold, quantity: command.quantity,
      total_price_gold: reward.price_gold * command.quantity, remaining_quantity: command.quantity,
      status: "pending", purchased_at: now, redeemed_at: null, command_id: command.command_id,
    }));
  }

  const authoritativeTaskOccurrences: TaskOccurrence[] = [];
  for (const completion of authoritativeHistory) {
    if (completion.subject_type !== "task_occurrence") continue;
    const [, taskId, revisionId, occurrenceKey] = completion.subject_key.split(":");
    if (!taskId || !revisionId || !occurrenceKey) continue;
    authoritativeTaskOccurrences.push(taskOccurrenceSchema.parse({
      ...entityBase(repo.workspaceId, deviceId, completion.created_at), id: completion.id,
      task_id: taskId, schedule_revision_id: revisionId, occurrence_key: occurrenceKey,
      scheduled_local_at: occurrenceKey, completed_at: completion.completed_at,
    }));
  }

  const mergedHistory = new Map(authoritativeHistory.map((item) => [item.subject_key, item]));
  for (const item of localHistory) mergedHistory.set(item.subject_key, item);

  let characters: WorkspaceData["characters"] = [];
  if (collections.character) {
    try { characters = [characterSchema.parse(collections.character)]; }
    catch { characters = []; }
  }
  if (characters.length === 0 && ledgerState.ledger.length > 0) {
    characters = [characterSchema.parse({
      ...base, id: "01900000-0000-7000-8000-000000000001", display_name: "",
      xp_total: view.confirmedXp, gold_balance: view.confirmedGold,
    })];
  }

  const authoritativePurchases = ledgerState.purchases.map((item) => authoritativePurchaseSchema.parse(item));
  const purchases = purchaseView(localPurchases, authoritativePurchases);

  return {
    tasks: collections.task,
    projects: collections.project,
    sections: collections.section,
    tags: collections.tag,
    history: [...mergedHistory.values()],
    authoritativeHistory,
    ledgers: ledgerState.ledger,
    characters,
    estimates: staging.estimates as CompletionEstimate[],
    stats: collections.character_stat,
    habits: collections.habit,
    scheduleRevisions: ledgerState.scheduleRevisions,
    taskOccurrences: localTaskOccurrences,
    habitLogs: localHabitLogs,
    occurrenceEstimates: staging.occurrenceEstimates as WorkspaceData["occurrenceEstimates"],
    authoritativeTaskOccurrences,
    authoritativeHabitLogs: ledgerState.habitLogs,
    authoritativeHabitStreaks: ledgerState.habitStreaks,
    rewards: collections.reward,
    purchases,
    localPurchases,
    authoritativePurchases,
    preferences,
    economy: {
      confirmedXp: view.confirmedXp,
      confirmedGold: view.confirmedGold,
      pendingXp: view.pendingXp,
      pendingGold: view.pendingGold,
      pendingStatXp: view.pendingStatXp,
      totalXp: view.totalXp,
      totalGold: view.totalGold,
    },
  } as unknown as WorkspaceData;
}

export function useVaultWorkspace(session: VaultWorkspaceSession | null, attempt = 0): VaultSessionState | null {
  const subscribe = useCallback((onStoreChange: () => void) => {
    return session ? session.subscribe(onStoreChange) : () => undefined;
  }, [session]);
  const getSnapshot = useCallback(() => (session ? session.getState() : null), [session]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (session && attempt > 0) void session.refresh();
  }, [session, attempt]);
  return state;
}
