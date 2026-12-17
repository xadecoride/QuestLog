import {
  authoritativePurchaseSchema, completionSchema, habitLogSchema,
  habitStreakSchema, scheduleRevisionSchema,
  type ActivityCompletion, type AuthoritativePurchase, type EntityMap, type HabitLog, type HabitStreak, type ScheduleRevision,
} from "../domain/contracts";
import {
  estimateSchema, isConfirmedLedgerRow, ledgerSchema, occurrenceEstimateSchema,
  type Character, type CompletionEstimate, type Ledger, type OccurrenceEstimate,
} from "../domain/economy";
import { DomainError, VaultError } from "../domain/errors";
import { newId } from "../domain/ids";
import { streakCount } from "../domain/habit-progress";
import { validateOccurrence } from "../domain/recurrence";
import { assignedStat } from "../domain/stats";
import { addAwardTotal, completionOnTime, habitAward, taskAward } from "../domain/task-award";
import { effectiveDeadline } from "../domain/task-dates";
import { z } from "../schema";
import type { VaultFs } from "./fs";
import {
  entityToVaultDocument, parseVaultDocument, serializeVaultDocument,
  vaultDocumentToEntity, type VaultDocument,
} from "./frontmatter";
import { readVaultManifest, writeVaultManifest } from "./manifest";
import type { VaultRepository } from "./repository";

// File RPG engine (atom 5.4.01). Two-phase confirmation:
//   staging (.questlog/staging/, gitignored): pending commands + estimates
//     -> commitEconomyBatch validates against the confirmed ledger and
//        appends rows to .questlog/ledger/*.jsonl, rebuilds projections
//        (character.md, stats xp_total) and clears applied staging rows
//     -> caller (Git layer, 6.1) commits; local_git confirms at the commit
//        OID, remote_synced only after a successful push (`pushedThrough`).
// Until confirmation a purchase can only spend confirmed gold and a freeze
// only confirmed shield units. Ledger rows are append-only; a corrupt line
// is VAULT_ECONOMY_MISMATCH, never silent zeroing.

export const VAULT_LEDGER_PATH = ".questlog/ledger/ledger.jsonl";
export const VAULT_COMPLETIONS_PATH = ".questlog/ledger/completions.jsonl";
export const VAULT_PURCHASES_PATH = ".questlog/ledger/purchases.jsonl";
export const VAULT_HABIT_LOGS_PATH = ".questlog/ledger/habit-logs.jsonl";
export const VAULT_SCHEDULE_REVISIONS_PATH = ".questlog/ledger/schedule-revisions.jsonl";
export const VAULT_HABIT_STREAKS_PATH = ".questlog/ledger/habit-streaks.jsonl";
export const VAULT_PENDING_COMMANDS_PATH = ".questlog/staging/pending-commands.jsonl";
export const VAULT_ESTIMATES_PATH = ".questlog/staging/estimates.jsonl";
export const VAULT_OCCURRENCE_ESTIMATES_PATH = ".questlog/staging/occurrence-estimates.jsonl";
export const VAULT_CHARACTER_PATH = ".questlog/character.md";

const pendingCommandBase = {
  command_id: z.string().min(1),
};

export const pendingCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...pendingCommandBase, kind: z.literal("task.complete"),
    completion_id: z.string().min(1), estimate_id: z.string().min(1),
    task_id: z.string().min(1), completed_at: z.string().min(1),
  }),
  z.strictObject({
    ...pendingCommandBase, kind: z.literal("task_occurrence.complete"),
    completion_id: z.string().min(1), estimate_id: z.string().min(1), occurrence_id: z.string().min(1),
    task_id: z.string().min(1), occurrence_key: z.string().min(1),
    schedule_revision_id: z.string().min(1), scheduled_local_at: z.string().min(1), completed_at: z.string().min(1),
  }),
  z.strictObject({
    ...pendingCommandBase, kind: z.literal("habit.complete"),
    completion_id: z.string().min(1), estimate_id: z.string().min(1), log_id: z.string().min(1),
    habit_id: z.string().min(1), occurrence_key: z.string().min(1),
    schedule_revision_id: z.string().min(1), scheduled_local_at: z.string().min(1), completed_at: z.string().min(1),
  }),
  z.strictObject({
    ...pendingCommandBase, kind: z.literal("habit.freeze"),
    log_id: z.string().min(1), habit_id: z.string().min(1), occurrence_key: z.string().min(1),
    schedule_revision_id: z.string().min(1), scheduled_local_at: z.string().min(1),
    shield_purchase_id: z.string().min(1),
  }),
  z.strictObject({
    ...pendingCommandBase, kind: z.literal("reward.purchase"),
    purchase_id: z.string().min(1), reward_id: z.string().min(1), quantity: z.number().int().min(1).max(100),
  }),
  z.strictObject({
    ...pendingCommandBase, kind: z.literal("purchase.redeem"),
    purchase_id: z.string().min(1), redeemed_at: z.string().min(1),
  }),
]);
export type PendingCommand = z.infer<typeof pendingCommandSchema>;

export interface VaultLedgerState {
  ledger: Ledger[];
  completions: ActivityCompletion[];
  purchases: AuthoritativePurchase[];
  habitLogs: HabitLog[];
  scheduleRevisions: ScheduleRevision[];
  habitStreaks: HabitStreak[];
}

export interface VaultStagingState {
  commands: PendingCommand[];
  estimates: CompletionEstimate[];
  occurrenceEstimates: OccurrenceEstimate[];
}

export interface VaultEconomyView {
  confirmedXp: number;
  confirmedGold: number;
  pendingXp: number;
  pendingGold: number;
  totalXp: number;
  totalGold: number;
  pendingStatXp: Record<string, number>;
  shieldRemainingConfirmed: number;
  committedUnpushed: boolean;
}

export interface CommitEconomyHead {
  authorityMode: "local_git" | "remote_synced";
  committedOid: string | null;
  pushedOid?: string | null;
  pushedThroughSyncVersion?: number;
}

export interface CommitEconomyResult {
  appliedCommands: number;
  confirmedThroughSyncVersion: number;
  character: Character | null;
}

function mismatch(path: string): VaultError {
  return new VaultError("VAULT_ECONOMY_MISMATCH", path);
}

function assertUniqueRows<T>(rows: T[], keyOf: (row: T) => string, path: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row);
    if (seen.has(key)) throw mismatch(path);
    seen.add(key);
  }
}

async function readJsonl<T>(fs: VaultFs, path: string, parse: (row: unknown) => T): Promise<T[]> {
  let text: string;
  try {
    text = await fs.readText(path);
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") return [];
    throw error;
  }
  const rows: T[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    try {
      rows.push(parse(JSON.parse(line) as unknown));
    } catch {
      throw mismatch(`${path}#${index + 1}`);
    }
  }
  return rows;
}

function totalsOf(ledger: Ledger[]): { xp: number; gold: number } {
  let xp = 0n;
  let gold = 0n;
  for (const row of ledger) {
    xp += BigInt(row.xp_delta);
    gold += BigInt(row.gold_delta);
  }
  if (xp > BigInt(Number.MAX_SAFE_INTEGER) || gold > BigInt(Number.MAX_SAFE_INTEGER) || gold < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw mismatch(VAULT_LEDGER_PATH);
  }
  if (gold < 0n) throw mismatch(VAULT_LEDGER_PATH);
  return { xp: Number(xp), gold: Number(gold) };
}

function statTotalsOf(ledger: Ledger[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of ledger) {
    if (row.stat_id) totals.set(row.stat_id, (totals.get(row.stat_id) ?? 0) + row.stat_xp_delta);
  }
  return totals;
}

function subjectOfCommand(command: PendingCommand): string | null {
  if (command.kind === "task.complete") return command.task_id;
  if (command.kind === "task_occurrence.complete") return `task-occurrence:${command.task_id}:${command.schedule_revision_id}:${command.occurrence_key}`;
  if (command.kind === "habit.complete" || command.kind === "habit.freeze") {
    return `habit:${command.habit_id}:${command.schedule_revision_id}:${command.occurrence_key}`;
  }
  return null;
}

export class VaultEconomyStore {
  constructor(
    private readonly fs: VaultFs,
    private readonly repo: VaultRepository,
    private readonly options: { deviceId: string; now?: () => string } = { deviceId: "" },
  ) {}

  private nowIso(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  async loadLedger(): Promise<VaultLedgerState> {
    const [ledger, completions, purchases, habitLogs, scheduleRevisions, habitStreaks] = await Promise.all([
      readJsonl(this.fs, VAULT_LEDGER_PATH, (row) => ledgerSchema.parse(row)),
      readJsonl(this.fs, VAULT_COMPLETIONS_PATH, (row) => completionSchema.parse(row)),
      readJsonl(this.fs, VAULT_PURCHASES_PATH, (row) => authoritativePurchaseSchema.parse(row)),
      readJsonl(this.fs, VAULT_HABIT_LOGS_PATH, (row) => habitLogSchema.parse(row)),
      readJsonl(this.fs, VAULT_SCHEDULE_REVISIONS_PATH, (row) => scheduleRevisionSchema.parse(row)),
      readJsonl(this.fs, VAULT_HABIT_STREAKS_PATH, (row) => habitStreakSchema.parse(row)),
    ]);
    assertUniqueRows(ledger, (row) => row.id, VAULT_LEDGER_PATH);
    assertUniqueRows(ledger, (row) => row.award_key, VAULT_LEDGER_PATH);
    assertUniqueRows(completions, (row) => row.id, VAULT_COMPLETIONS_PATH);
    assertUniqueRows(completions, (row) => row.subject_key, VAULT_COMPLETIONS_PATH);
    assertUniqueRows(purchases, (row) => row.id, VAULT_PURCHASES_PATH);
    assertUniqueRows(purchases, (row) => row.command_id, VAULT_PURCHASES_PATH);
    assertUniqueRows(habitLogs, (row) => `${row.habit_id}:${row.schedule_revision_id}:${row.occurrence_key}`, VAULT_HABIT_LOGS_PATH);
    assertUniqueRows(scheduleRevisions, (row) => row.id, VAULT_SCHEDULE_REVISIONS_PATH);
    assertUniqueRows(habitStreaks, (row) => row.subject_key, VAULT_HABIT_STREAKS_PATH);
    return { ledger, completions, purchases, habitLogs, scheduleRevisions, habitStreaks };
  }

  async loadStaging(): Promise<VaultStagingState> {
    const [commands, estimates, occurrenceEstimates] = await Promise.all([
      readJsonl(this.fs, VAULT_PENDING_COMMANDS_PATH, (row) => pendingCommandSchema.parse(row)),
      readJsonl(this.fs, VAULT_ESTIMATES_PATH, (row) => estimateSchema.parse(row)),
      readJsonl(this.fs, VAULT_OCCURRENCE_ESTIMATES_PATH, (row) => occurrenceEstimateSchema.parse(row)),
    ]);
    return { commands, estimates, occurrenceEstimates };
  }

  /**
   * Reads character.md and verifies it against the ledger. A mismatched (or
   * unparseable) derived file is rebuilt from the ledger; a corrupt ledger
   * throws VAULT_ECONOMY_MISMATCH. Also repairs stats/*.md xp_total drift.
   */
  async verifyProjection(): Promise<{ character: Character | null; rebuilt: boolean }> {
    const state = await this.loadLedger();
    const { xp, gold } = totalsOf(state.ledger);
    let character: Character | null;
    let rebuilt = false;
    let existing: Character | null;
    let existingExtra: Record<string, unknown> = {};
    try {
      const parsed = parseVaultDocument(await this.fs.readText(VAULT_CHARACTER_PATH), VAULT_CHARACTER_PATH);
      if (parsed.frontmatter.type !== "character") throw mismatch(VAULT_CHARACTER_PATH);
      existing = vaultDocumentToEntity(parsed, { workspaceId: this.repo.workspaceId, syncVersion: "0" }) as Character;
      existingExtra = parsed.extra_frontmatter;
    } catch {
      existing = null; // derived file unreadable: rebuild from ledger below
    }
    if (state.ledger.length === 0 && !existing) {
      character = null;
    } else if (existing && existing.xp_total === xp && existing.gold_balance === gold) {
      character = existing;
    } else {
      character = {
        id: existing?.id ?? newId(),
        workspace_id: this.repo.workspaceId,
        created_at: existing?.created_at ?? this.nowIso(),
        updated_at: this.nowIso(),
        deleted_at: null,
        sync_version: "0",
        updated_by_device_id: existing?.updated_by_device_id ?? (this.options.deviceId || newId()),
        display_name: existing?.display_name ?? "",
        xp_total: xp,
        gold_balance: gold,
      };
      const document = entityToVaultDocument(character, { extraFrontmatter: existingExtra });
      await this.fs.writeTextAtomic(VAULT_CHARACTER_PATH, serializeVaultDocument(document));
      rebuilt = true;
    }
    const statTotals = statTotalsOf(state.ledger);
    const stats = this.repo.collections().character_stat;
    const drifted = stats.filter((stat) => stat.xp_total !== (statTotals.get(stat.id) ?? 0));
    if (drifted.length > 0) {
      await this.repo.transaction(async (tx) => {
        for (const stat of drifted) tx.upsert({ ...stat, xp_total: statTotals.get(stat.id) ?? 0 });
      });
      rebuilt = true;
    }
    return { character, rebuilt };
  }

  private async appendPending(command: PendingCommand): Promise<void> {
    await this.fs.appendJsonlLine(VAULT_PENDING_COMMANDS_PATH, command);
  }

  private async appendEstimate(estimate: CompletionEstimate | OccurrenceEstimate, occurrence: boolean): Promise<void> {
    await this.fs.appendJsonlLine(occurrence ? VAULT_OCCURRENCE_ESTIMATES_PATH : VAULT_ESTIMATES_PATH, estimate);
  }

  private async ensureSubjectFree(subject: string): Promise<void> {
    const [ledgerState, staging] = await Promise.all([this.loadLedger(), this.loadStaging()]);
    if (ledgerState.completions.some((row) => row.subject_key === subject)) throw new DomainError("OCCURRENCE_EXISTS");
    if (staging.commands.some((row) => subjectOfCommand(row) === subject)) throw new DomainError("OCCURRENCE_EXISTS");
  }

  async stageTaskCompletion(taskId: string): Promise<string> {
    const task = this.repo.task(taskId);
    if (!task || task.deleted_at) throw new DomainError("NOT_FOUND");
    if (task.recurrence) throw new DomainError("INVALID_STATE");
    if (task.status !== "open") throw new DomainError("INVALID_STATE");
    await this.ensureSubjectFree(taskId);
    const collections = this.repo.collections();
    const byId = new Map(collections.task.map((item) => [item.id, item]));
    const deadline = effectiveDeadline(task, byId);
    const completedAt = this.nowIso();
    const onTime = completionOnTime(completedAt, deadline);
    const award = taskAward(task.difficulty, task.priority, task.reward_mode, task.reward_mode === "none" ? "legacy_none" : "normal", onTime);
    const statId = assignedStat(task, new Map(collections.project.map((p) => [p.id, p])), new Map(collections.tag.map((t) => [t.id, t])));
    const estimateId = newId();
    const commandId = newId();
    const estimate: CompletionEstimate = estimateSchema.parse({
      id: estimateId, workspace_id: this.repo.workspaceId, task_id: taskId, command_id: commandId,
      completed_at: completedAt, formula_version: "rpg-v1", stat_id: statId,
      calculation_snapshot: {
        reward_policy: "normal", reward_mode: task.reward_mode, on_time: onTime,
        difficulty: task.difficulty, priority: task.priority, effective_deadline: deadline,
        xp_awarded: award.xp, gold_awarded: award.gold,
      },
    });
    await this.appendEstimate(estimate, false);
    await this.appendPending({
      kind: "task.complete", command_id: commandId, completion_id: estimateId,
      estimate_id: estimateId, task_id: taskId, completed_at: completedAt,
    });
    return commandId;
  }

  async stageTaskOccurrenceCompletion(taskId: string, occurrenceKey: string): Promise<string> {
    const task = this.repo.task(taskId);
    if (!task || task.deleted_at) throw new DomainError("NOT_FOUND");
    if (!task.recurrence) throw new DomainError("NOT_RECURRING");
    if (task.status === "cancelled") throw new DomainError("INVALID_STATE");
    validateOccurrence(task.recurrence, occurrenceKey);
    const subject = `task-occurrence:${taskId}:${task.recurrence.schedule_revision_id}:${occurrenceKey}`;
    await this.ensureSubjectFree(subject);
    const ledgerState = await this.loadLedger();
    const revision = ledgerState.scheduleRevisions.find((row) => row.id === task.recurrence!.schedule_revision_id);
    if (revision && occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
    const collections = this.repo.collections();
    const byId = new Map(collections.task.map((item) => [item.id, item]));
    const deadline = effectiveDeadline(task, byId);
    const completedAt = this.nowIso();
    const onTime = completionOnTime(completedAt, deadline);
    const award = taskAward(task.difficulty, task.priority, task.reward_mode, "normal", onTime);
    const statId = assignedStat(task, new Map(collections.project.map((p) => [p.id, p])), new Map(collections.tag.map((t) => [t.id, t])));
    const estimateId = newId();
    const commandId = newId();
    const occurrenceId = newId();
    const estimate: OccurrenceEstimate = occurrenceEstimateSchema.parse({
      id: estimateId, workspace_id: this.repo.workspaceId, owner_type: "task", owner_id: taskId,
      schedule_revision_id: task.recurrence.schedule_revision_id, occurrence_key: occurrenceKey,
      subject_key: subject, command_id: commandId, completed_at: completedAt, formula_version: "rpg-v1",
      stat_id: statId,
      calculation_snapshot: {
        reward_policy: "normal", reward_mode: task.reward_mode, on_time: onTime,
        difficulty: task.difficulty, priority: task.priority, effective_deadline: deadline,
        xp_awarded: award.xp, gold_awarded: award.gold,
      },
    });
    await this.appendEstimate(estimate, true);
    await this.appendPending({
      kind: "task_occurrence.complete", command_id: commandId, completion_id: estimateId,
      estimate_id: estimateId, occurrence_id: occurrenceId, task_id: taskId, occurrence_key: occurrenceKey,
      schedule_revision_id: task.recurrence.schedule_revision_id,
      scheduled_local_at: occurrenceKey, completed_at: completedAt,
    });
    return commandId;
  }

  async stageHabitCompletion(habitId: string, occurrenceKey: string): Promise<string> {
    const habit = this.repo.collections().habit.find((item) => item.id === habitId);
    if (!habit || habit.deleted_at) throw new DomainError("NOT_FOUND");
    if (habit.archived_at) throw new DomainError("ARCHIVED");
    if (occurrenceKey < habit.active_from) throw new DomainError("INVALID_OCCURRENCE");
    const occurrence = validateOccurrence(habit.recurrence, occurrenceKey);
    const nowIso = this.nowIso();
    if (Date.parse(occurrence.scheduled_at) > Date.parse(nowIso)) throw new DomainError("FUTURE_OCCURRENCE");
    const subject = `habit:${habitId}:${habit.recurrence.schedule_revision_id}:${occurrenceKey}`;
    await this.ensureSubjectFree(subject);
    const [ledgerState, staging] = await Promise.all([this.loadLedger(), this.loadStaging()]);
    const revisionId = habit.recurrence.schedule_revision_id;
    if (ledgerState.habitLogs.some((log) => log.habit_id === habitId && log.schedule_revision_id === revisionId && log.occurrence_key === occurrenceKey)) {
      throw new DomainError("OCCURRENCE_EXISTS");
    }
    const currentRevision = ledgerState.scheduleRevisions.find((row) => row.id === revisionId)
      ?? revisionFromHabit(habit);
    if (occurrenceKey < currentRevision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
    const revisions = ledgerState.scheduleRevisions.some((row) => row.id === currentRevision.id)
      ? ledgerState.scheduleRevisions
      : [...ledgerState.scheduleRevisions, currentRevision];
    const logs = [...ledgerState.habitLogs, ...stagedHabitLogs(staging)];
    const count = streakCount({
      revision: currentRevision,
      revisions,
      activeFrom: habit.active_from,
      occurrenceKey,
      nowMs: Date.parse(nowIso),
      logs: logs.filter((log) => log.habit_id === habitId),
    });
    const award = habitAward(habit.difficulty, Math.max(1, count));
    const completedAt = nowIso;
    const estimateId = newId();
    const commandId = newId();
    const logId = newId();
    const collections = this.repo.collections();
    const projectDefault = habit.project_id
      ? collections.project.find((p) => p.id === habit.project_id)?.default_stat_id ?? null
      : null;
    const tagged = collections.tag.filter((t) => habit.tag_ids.includes(t.id) && t.default_stat_id)
      .sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    const estimate: OccurrenceEstimate = occurrenceEstimateSchema.parse({
      id: estimateId, workspace_id: this.repo.workspaceId, owner_type: "habit", owner_id: habitId,
      schedule_revision_id: revisionId, occurrence_key: occurrenceKey,
      subject_key: subject, command_id: commandId, completed_at: completedAt, formula_version: "rpg-v1",
      stat_id: habit.stat_id ?? projectDefault ?? tagged?.default_stat_id ?? undefined,
      calculation_snapshot: {
        kind: "habit_base", difficulty: habit.difficulty, streak_count: Math.max(1, count),
        streak_multiplier_percent: award.percent, base_gold: award.baseGold,
        xp_awarded: award.xp, gold_awarded: award.gold,
      },
    });
    await this.appendEstimate(estimate, true);
    await this.appendPending({
      kind: "habit.complete", command_id: commandId, completion_id: estimateId, estimate_id: estimateId,
      log_id: logId, habit_id: habitId, occurrence_key: occurrenceKey,
      schedule_revision_id: revisionId,
      scheduled_local_at: occurrenceKey, completed_at: completedAt,
    });
    return commandId;
  }

  async stageHabitFreeze(habitId: string, occurrenceKey: string, shieldPurchaseId: string): Promise<string> {
    const habit = this.repo.collections().habit.find((item) => item.id === habitId);
    if (!habit || habit.deleted_at) throw new DomainError("NOT_FOUND");
    if (habit.archived_at) throw new DomainError("ARCHIVED");
    if (occurrenceKey < habit.active_from) throw new DomainError("INVALID_OCCURRENCE");
    const occurrence = validateOccurrence(habit.recurrence, occurrenceKey);
    if (Date.parse(occurrence.scheduled_at) > Date.parse(this.nowIso())) throw new DomainError("FUTURE_OCCURRENCE");
    const subject = `habit:${habitId}:${habit.recurrence.schedule_revision_id}:${occurrenceKey}`;
    await this.ensureSubjectFree(subject);
    const [ledgerState, staging] = await Promise.all([this.loadLedger(), this.loadStaging()]);
    const revisionId = habit.recurrence.schedule_revision_id;
    const revision = ledgerState.scheduleRevisions.find((row) => row.id === revisionId);
    if (revision && occurrenceKey < revision.effective_from) throw new DomainError("INVALID_OCCURRENCE");
    if (ledgerState.habitLogs.some((log) => log.habit_id === habitId && log.schedule_revision_id === revisionId && log.occurrence_key === occurrenceKey)) {
      throw new DomainError("OCCURRENCE_EXISTS");
    }
    const purchase = ledgerState.purchases.find((row) => row.id === shieldPurchaseId);
    if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "shield") {
      throw new DomainError("NO_SHIELD");
    }
    const alreadyStaged = staging.commands.filter(
      (row) => row.kind === "habit.freeze" && row.shield_purchase_id === shieldPurchaseId,
    ).length;
    if (purchase.remaining_quantity - alreadyStaged < 1) throw new DomainError("NO_SHIELD");
    const commandId = newId();
    await this.appendPending({
      kind: "habit.freeze", command_id: commandId, log_id: newId(), habit_id: habitId,
      occurrence_key: occurrenceKey, schedule_revision_id: revisionId,
      scheduled_local_at: occurrenceKey, shield_purchase_id: shieldPurchaseId,
    });
    return commandId;
  }

  async stagePurchase(rewardId: string, quantity: number): Promise<string> {
    const reward = this.repo.collections().reward.find((item) => item.id === rewardId);
    if (!reward) throw new DomainError("NOT_FOUND");
    if (!reward.enabled || reward.deleted_at) throw new DomainError("REWARD_DISABLED");
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) throw new DomainError("INVALID_ENTITY");
    const total = reward.price_gold * quantity;
    if (!Number.isSafeInteger(total)) throw new DomainError("ECONOMY_OVERFLOW");
    const state = await this.loadLedger();
    const confirmedGold = totalsOf(state.ledger).gold;
    const stagedSpend = (await this.loadStaging()).commands
      .filter((row): row is Extract<PendingCommand, { kind: "reward.purchase" }> => row.kind === "reward.purchase")
      .reduce((sum, row) => sum + (this.repo.collections().reward.find((r) => r.id === row.reward_id)?.price_gold ?? 0) * row.quantity, 0);
    if (confirmedGold - stagedSpend < total) throw new DomainError("INSUFFICIENT_FUNDS");
    const commandId = newId();
    await this.appendPending({
      kind: "reward.purchase", command_id: commandId, purchase_id: newId(),
      reward_id: rewardId, quantity,
    });
    return commandId;
  }

  async stageRedeem(purchaseId: string): Promise<string> {
    const state = await this.loadLedger();
    const purchase = state.purchases.find((row) => row.id === purchaseId);
    if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "real_world" || purchase.redeemed_at !== null) {
      throw new DomainError("INVALID_STATE");
    }
    const staging = await this.loadStaging();
    if (staging.commands.some((row) => row.kind === "purchase.redeem" && row.purchase_id === purchaseId)) {
      throw new DomainError("INVALID_STATE");
    }
    const commandId = newId();
    await this.appendPending({
      kind: "purchase.redeem", command_id: commandId, purchase_id: purchaseId, redeemed_at: this.nowIso(),
    });
    return commandId;
  }

  /** Reopen before commit drops the pending rows for the subject; after commit it changes nothing economically. */
  async stageReopenTask(taskId: string): Promise<boolean> {
    const staging = await this.loadStaging();
    const removed = staging.commands.filter((row) => subjectOfCommand(row) === taskId);
    if (removed.length === 0) return false;
    const commandIds = new Set(removed.map((row) => row.command_id));
    await this.rewriteStagingFiles(
      staging.commands.filter((row) => !commandIds.has(row.command_id)),
      staging.estimates.filter((row) => !commandIds.has(row.command_id)),
      staging.occurrenceEstimates.filter((row) => !commandIds.has(row.command_id)),
    );
    return true;
  }

  async appendScheduleRevision(revision: ScheduleRevision): Promise<boolean> {
    const existing = await this.loadLedger();
    if (existing.scheduleRevisions.some((row) => row.id === revision.id)) return false;
    await this.fs.appendJsonlLine(VAULT_SCHEDULE_REVISIONS_PATH, scheduleRevisionSchema.parse(revision));
    return true;
  }

  /**
   * Validates the whole staging queue against the confirmed ledger and, only
   * if every command is applicable, appends ledger rows, rebuilds the
   * projections and clears applied staging rows. Any validation failure
   * writes nothing and keeps staging intact.
   */
  async commitEconomyBatch(head: CommitEconomyHead): Promise<CommitEconomyResult> {
    if (head.authorityMode === "local_git" && !head.committedOid) throw new DomainError("INVALID_STATE");
    const [state, staging] = await Promise.all([this.loadLedger(), this.loadStaging()]);
    if (staging.commands.length === 0) {
      const { character } = await this.verifyProjection();
      return { appliedCommands: 0, confirmedThroughSyncVersion: Number(maxSync(state)), character };
    }
    const plan = this.planCommit(state, staging);
    // Append phase (idempotent by unique keys on retry).
    for (const row of plan.newCompletions) await this.appendIfAbsent(VAULT_COMPLETIONS_PATH, row, state.completions.map((r) => r.id));
    for (const row of plan.newLedger) await this.appendIfAbsent(VAULT_LEDGER_PATH, row, state.ledger.map((r) => r.award_key), "award_key");
    for (const row of plan.newHabitLogs) await this.appendIfAbsent(VAULT_HABIT_LOGS_PATH, row, state.habitLogs.map((r) => r.id));
    if (plan.purchasesDirty) {
      await this.writeJsonlFile(VAULT_PURCHASES_PATH, plan.nextPurchases);
    }
    if (plan.streaksDirty && plan.nextStreaks) {
      await this.writeJsonlFile(VAULT_HABIT_STREAKS_PATH, plan.nextStreaks);
    }
    const { character } = await this.verifyProjectionAfterCommit(plan);
    await this.rewriteStagingFiles([], [], []);
    const through = maxSync({ ...state, ledger: [...state.ledger, ...plan.newLedger] });
    if (head.authorityMode === "local_git" && head.committedOid) {
      await this.updateManifestOid(head.committedOid);
    } else if (head.authorityMode === "remote_synced" && head.pushedOid && head.pushedThroughSyncVersion !== undefined) {
      await this.updateManifestOid(head.pushedOid);
    }
    const confirmedThrough = head.authorityMode === "local_git"
      ? Number(through)
      : head.pushedThroughSyncVersion ?? previousConfirmedThrough(state);
    return { appliedCommands: staging.commands.length, confirmedThroughSyncVersion: confirmedThrough, character };
  }

  async economyView(confirmedThroughSyncVersion?: number): Promise<VaultEconomyView> {
    const [state, staging] = await Promise.all([this.loadLedger(), this.loadStaging()]);
    const through = confirmedThroughSyncVersion ?? Number.MAX_SAFE_INTEGER;
    const confirmed = state.ledger.filter((row) => isConfirmedLedgerRow(row, through));
    const unpushed = state.ledger.filter((row) => !isConfirmedLedgerRow(row, through));
    const confirmedTotals = totalsOf(confirmed);
    let pendingXp = 0;
    let pendingGold = 0;
    const pendingStatXp: Record<string, number> = {};
    const awardedSubjects = new Set(state.completions.map((row) => row.subject_key));
    const awardedKeys = new Set(state.ledger.map((row) => row.award_key));
    for (const row of unpushed) {
      pendingXp += row.xp_delta;
      pendingGold += row.gold_delta;
      if (row.stat_id) pendingStatXp[row.stat_id] = (pendingStatXp[row.stat_id] ?? 0) + row.stat_xp_delta;
    }
    for (const estimate of staging.estimates) {
      if (!awardedSubjects.has(estimate.task_id) && !awardedKeys.has(`task:${estimate.task_id}`)) {
        pendingXp = addAwardTotal(pendingXp, estimate.calculation_snapshot.xp_awarded);
        pendingGold = addAwardTotal(pendingGold, estimate.calculation_snapshot.gold_awarded);
        if (estimate.stat_id) pendingStatXp[estimate.stat_id] = (pendingStatXp[estimate.stat_id] ?? 0) + estimate.calculation_snapshot.xp_awarded;
      }
    }
    for (const estimate of staging.occurrenceEstimates) {
      const key = estimate.owner_type === "habit" ? `${estimate.subject_key}:base` : estimate.subject_key;
      if (!awardedSubjects.has(estimate.subject_key) && !awardedKeys.has(key)) {
        pendingXp = addAwardTotal(pendingXp, estimate.calculation_snapshot.xp_awarded);
        pendingGold = addAwardTotal(pendingGold, estimate.calculation_snapshot.gold_awarded);
        if (estimate.stat_id) pendingStatXp[estimate.stat_id] = (pendingStatXp[estimate.stat_id] ?? 0) + estimate.calculation_snapshot.xp_awarded;
      }
    }
    const shieldRemainingConfirmed = state.purchases
      .filter((row) => row.status === "completed" && row.reward_kind_snapshot === "shield" && BigInt(row.sync_version) <= BigInt(through))
      .reduce((sum, row) => sum + row.remaining_quantity, 0);
    return {
      confirmedXp: confirmedTotals.xp,
      confirmedGold: confirmedTotals.gold,
      pendingXp,
      pendingGold,
      totalXp: confirmedTotals.xp + pendingXp,
      totalGold: confirmedTotals.gold + pendingGold,
      pendingStatXp,
      shieldRemainingConfirmed,
      committedUnpushed: unpushed.length > 0,
    };
  }

  private async verifyProjectionAfterCommit(plan: CommitPlan): Promise<{ character: Character | null }> {
    const state = await this.loadLedger();
    void plan;
    const { xp, gold } = totalsOf(state.ledger);
    const statTotals = statTotalsOf(state.ledger);
    const existingText = await readTextOrNull(this.fs, VAULT_CHARACTER_PATH);
    let existing: Character | null = null;
    let existingExtra: Record<string, unknown> = {};
    if (existingText) {
      try {
        const parsed = parseVaultDocument(existingText, VAULT_CHARACTER_PATH);
        if (parsed.frontmatter.type === "character") {
          existing = vaultDocumentToEntity(parsed, { workspaceId: this.repo.workspaceId, syncVersion: "0" }) as Character;
          existingExtra = parsed.extra_frontmatter;
        }
      } catch { existing = null; }
    }
    const character: Character = {
      id: existing?.id ?? newId(),
      workspace_id: this.repo.workspaceId,
      created_at: existing?.created_at ?? this.nowIso(),
      updated_at: this.nowIso(),
      deleted_at: null,
      sync_version: "0",
      updated_by_device_id: existing?.updated_by_device_id ?? (this.options.deviceId || newId()),
      display_name: existing?.display_name ?? "",
      xp_total: xp,
      gold_balance: gold,
    };
    const document: VaultDocument = entityToVaultDocument(character, { extraFrontmatter: existingExtra });
    await this.fs.writeTextAtomic(VAULT_CHARACTER_PATH, serializeVaultDocument(document));
    const stats = this.repo.collections().character_stat;
    const drifted = stats.filter((stat) => stat.xp_total !== (statTotals.get(stat.id) ?? 0));
    if (drifted.length > 0) {
      await this.repo.transaction(async (tx) => {
        for (const stat of drifted) tx.upsert({ ...stat, xp_total: statTotals.get(stat.id) ?? 0 });
      });
    }
    return { character };
  }

  private planCommit(state: VaultLedgerState, staging: VaultStagingState): CommitPlan {
    const collections = this.repo.collections();
    const estimatesById = new Map(staging.estimates.map((row) => [row.id, row]));
    const occurrenceEstimatesById = new Map(staging.occurrenceEstimates.map((row) => [row.id, row]));
    const subjectTaken = new Set(state.completions.map((row) => row.subject_key));
    const awardTaken = new Set(state.ledger.map((row) => row.award_key));
    const habitLogKeys = new Set(state.habitLogs.map((row) => `${row.habit_id}:${row.schedule_revision_id}:${row.occurrence_key}`));
    let gold = totalsOf(state.ledger).gold;
    let ordinal = Number(maxSync(state));
    const nextOrdinal = () => String(++ordinal);
    const newCompletions: ActivityCompletion[] = [];
    const newLedger: Ledger[] = [];
    const newHabitLogs: HabitLog[] = [];
    const nextPurchases = state.purchases.map((row) => ({ ...row }));
    const nextPurchaseById = new Map(nextPurchases.map((row) => [row.id, row]));
    let purchasesDirty = false;

    const pushCompletionAndLedger = (completion: ActivityCompletion, ledgerRow: Ledger) => {
      if (subjectTaken.has(completion.subject_key)) throw new DomainError("OCCURRENCE_EXISTS");
      if (awardTaken.has(ledgerRow.award_key)) throw new DomainError("DUPLICATE_ID");
      subjectTaken.add(completion.subject_key);
      awardTaken.add(ledgerRow.award_key);
      newCompletions.push(completionSchema.parse(completion));
      newLedger.push(ledgerSchema.parse(ledgerRow));
      gold += ledgerRow.gold_delta;
    };

    for (const command of staging.commands) {
      if (command.kind === "task.complete") {
        const estimate = estimatesById.get(command.estimate_id);
        if (!estimate) throw new VaultError("VAULT_ECONOMY_MISMATCH", VAULT_ESTIMATES_PATH);
        const sync = nextOrdinal();
        const completion: ActivityCompletion = {
          id: command.completion_id, workspace_id: this.repo.workspaceId, subject_type: "task",
          subject_key: command.task_id, completed_at: command.completed_at,
          difficulty_snapshot: estimate.calculation_snapshot.difficulty,
          priority_snapshot: estimate.calculation_snapshot.priority,
          effective_deadline_snapshot: estimate.calculation_snapshot.effective_deadline,
          stat_id_snapshot: estimate.stat_id ?? null, formula_version: "rpg-v1",
          command_id: command.command_id, created_at: command.completed_at, sync_version: sync,
        };
        pushCompletionAndLedger(completion, {
          id: newId(), workspace_id: this.repo.workspaceId, award_key: `task:${command.task_id}`,
          event_type: "completion", source_id: completion.id,
          xp_delta: estimate.calculation_snapshot.xp_awarded, gold_delta: estimate.calculation_snapshot.gold_awarded,
          stat_id: estimate.stat_id ?? null,
          stat_xp_delta: estimate.stat_id ? estimate.calculation_snapshot.xp_awarded : 0,
          formula_version: "rpg-v1", calculation_snapshot: estimate.calculation_snapshot,
          created_at: command.completed_at, sync_version: sync,
        } as Ledger);
      } else if (command.kind === "task_occurrence.complete") {
        const estimate = occurrenceEstimatesById.get(command.estimate_id);
        if (!estimate) throw new VaultError("VAULT_ECONOMY_MISMATCH", VAULT_OCCURRENCE_ESTIMATES_PATH);
        const subject = subjectOfCommand(command) as string;
        const sync = nextOrdinal();
        const completion: ActivityCompletion = {
          id: command.completion_id, workspace_id: this.repo.workspaceId, subject_type: "task_occurrence",
          subject_key: subject, completed_at: command.completed_at,
          difficulty_snapshot: estimate.calculation_snapshot.difficulty,
          priority_snapshot: "kind" in estimate.calculation_snapshot ? "medium" : estimate.calculation_snapshot.priority,
          effective_deadline_snapshot: "kind" in estimate.calculation_snapshot ? null : estimate.calculation_snapshot.effective_deadline,
          stat_id_snapshot: estimate.stat_id ?? null, formula_version: "rpg-v1",
          command_id: command.command_id, created_at: command.completed_at, sync_version: sync,
        };
        pushCompletionAndLedger(completion, {
          id: newId(), workspace_id: this.repo.workspaceId, award_key: subject,
          event_type: "completion", source_id: completion.id,
          xp_delta: estimate.calculation_snapshot.xp_awarded, gold_delta: estimate.calculation_snapshot.gold_awarded,
          stat_id: estimate.stat_id ?? null,
          stat_xp_delta: estimate.stat_id ? estimate.calculation_snapshot.xp_awarded : 0,
          formula_version: "rpg-v1", calculation_snapshot: estimate.calculation_snapshot,
          created_at: command.completed_at, sync_version: sync,
        } as Ledger);
      } else if (command.kind === "habit.complete") {
        const estimate = occurrenceEstimatesById.get(command.estimate_id);
        if (!estimate) throw new VaultError("VAULT_ECONOMY_MISMATCH", VAULT_OCCURRENCE_ESTIMATES_PATH);
        const key = `${command.habit_id}:${command.schedule_revision_id}:${command.occurrence_key}`;
        if (habitLogKeys.has(key)) throw new DomainError("OCCURRENCE_EXISTS");
        habitLogKeys.add(key);
        const subject = subjectOfCommand(command) as string;
        const sync = nextOrdinal();
        const completion: ActivityCompletion = {
          id: command.completion_id, workspace_id: this.repo.workspaceId, subject_type: "habit_occurrence",
          subject_key: subject, completed_at: command.completed_at,
          difficulty_snapshot: estimate.calculation_snapshot.difficulty, priority_snapshot: "medium",
          effective_deadline_snapshot: null, stat_id_snapshot: estimate.stat_id ?? null,
          formula_version: "rpg-v1", command_id: command.command_id, created_at: command.completed_at, sync_version: sync,
        };
        pushCompletionAndLedger(completion, {
          id: newId(), workspace_id: this.repo.workspaceId, award_key: `${subject}:base`,
          event_type: "completion", source_id: completion.id,
          xp_delta: estimate.calculation_snapshot.xp_awarded, gold_delta: estimate.calculation_snapshot.gold_awarded,
          stat_id: estimate.stat_id ?? null,
          stat_xp_delta: estimate.stat_id ? estimate.calculation_snapshot.xp_awarded : 0,
          formula_version: "rpg-v1", calculation_snapshot: estimate.calculation_snapshot,
          created_at: command.completed_at, sync_version: sync,
        } as Ledger);
        newHabitLogs.push(habitLogSchema.parse({
          id: command.log_id, workspace_id: this.repo.workspaceId,
          created_at: command.completed_at, updated_at: command.completed_at, deleted_at: null,
          sync_version: sync, updated_by_device_id: this.options.deviceId || newId(),
          habit_id: command.habit_id, schedule_revision_id: command.schedule_revision_id,
          occurrence_key: command.occurrence_key, scheduled_local_at: command.scheduled_local_at,
          status: "completed", completed_at: command.completed_at, shield_purchase_id: null,
        }));
      } else if (command.kind === "habit.freeze") {
        const key = `${command.habit_id}:${command.schedule_revision_id}:${command.occurrence_key}`;
        if (habitLogKeys.has(key)) throw new DomainError("OCCURRENCE_EXISTS");
        const purchase = nextPurchaseById.get(command.shield_purchase_id);
        if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "shield" || purchase.remaining_quantity < 1) {
          throw new DomainError("NO_SHIELD");
        }
        habitLogKeys.add(key);
        purchase.remaining_quantity -= 1;
        purchasesDirty = true;
        newHabitLogs.push(habitLogSchema.parse({
          id: command.log_id, workspace_id: this.repo.workspaceId,
          created_at: this.nowIso(), updated_at: this.nowIso(), deleted_at: null,
          sync_version: nextOrdinal(), updated_by_device_id: this.options.deviceId || newId(),
          habit_id: command.habit_id, schedule_revision_id: command.schedule_revision_id,
          occurrence_key: command.occurrence_key, scheduled_local_at: command.scheduled_local_at,
          status: "frozen", completed_at: null, shield_purchase_id: command.shield_purchase_id,
        }));
      } else if (command.kind === "reward.purchase") {
        const reward = collections.reward.find((item) => item.id === command.reward_id);
        if (!reward || !reward.enabled || reward.deleted_at) throw new DomainError("REWARD_DISABLED");
        const total = reward.price_gold * command.quantity;
        if (gold < total) throw new DomainError("INSUFFICIENT_FUNDS");
        if (nextPurchaseById.has(command.purchase_id)) throw new DomainError("DUPLICATE_ID");
        gold -= total;
        const sync = nextOrdinal();
        const purchase: AuthoritativePurchase = authoritativePurchaseSchema.parse({
          id: command.purchase_id, workspace_id: this.repo.workspaceId,
          created_at: this.nowIso(), updated_at: this.nowIso(), deleted_at: null,
          sync_version: sync, updated_by_device_id: this.options.deviceId || newId(),
          reward_id: reward.id, reward_title_snapshot: reward.title, reward_kind_snapshot: reward.kind,
          unit_price_gold: reward.price_gold, quantity: command.quantity, total_price_gold: total,
          remaining_quantity: command.quantity, status: "completed",
          purchased_at: this.nowIso(), redeemed_at: null, command_id: command.command_id,
        });
        nextPurchases.push(purchase);
        nextPurchaseById.set(purchase.id, purchase);
        purchasesDirty = true;
        const awardKey = `purchase:${command.command_id}`;
        if (awardTaken.has(awardKey)) throw new DomainError("DUPLICATE_ID");
        awardTaken.add(awardKey);
        newLedger.push(ledgerSchema.parse({
          id: newId(), workspace_id: this.repo.workspaceId, award_key: awardKey,
          event_type: "purchase", source_id: purchase.id, xp_delta: 0, gold_delta: -total,
          stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
          calculation_snapshot: {
            kind: "purchase", unit_price_gold: reward.price_gold, quantity: command.quantity,
            total_price_gold: total, remaining_quantity: command.quantity,
          },
          created_at: purchase.purchased_at, sync_version: sync,
        }));
      } else if (command.kind === "purchase.redeem") {
        const purchase = nextPurchaseById.get(command.purchase_id);
        if (!purchase || purchase.status !== "completed" || purchase.reward_kind_snapshot !== "real_world" || purchase.redeemed_at !== null) {
          throw new DomainError("INVALID_STATE");
        }
        purchase.redeemed_at = command.redeemed_at;
        purchase.updated_at = command.redeemed_at;
        purchasesDirty = true;
      }
    }

    // Late-sync streak adjustments: recompute later habit completions.
    const streakAdjustments = this.planStreakAdjustments(state, newHabitLogs, newCompletions, newLedger, () => String(++ordinal));
    newLedger.push(...streakAdjustments.rows);
    const nextStreaks = streakAdjustments.nextStreaks;
    return {
      newCompletions,
      newLedger,
      newHabitLogs,
      nextPurchases,
      purchasesDirty,
      nextStreaks,
      streaksDirty: streakAdjustments.nextStreaks !== null,
    };
  }

  private planStreakAdjustments(
    state: VaultLedgerState,
    newLogs: HabitLog[],
    newCompletions: ActivityCompletion[],
    newLedgerSoFar: Ledger[],
    nextOrdinal: () => string,
  ): { rows: Ledger[]; nextStreaks: HabitStreak[] | null } {
    const affectedHabits = new Set(newLogs.filter((l) => l.status === "completed").map((l) => l.habit_id));
    if (affectedHabits.size === 0) return { rows: [], nextStreaks: null };
    const allLogs = [...state.habitLogs, ...newLogs];
    const allCompletions = [...state.completions, ...newCompletions];
    const allLedger = [...state.ledger, ...newLedgerSoFar];
    const rows: Ledger[] = [];
    const nextStreaksBySubject = new Map(state.habitStreaks.map((row) => [row.subject_key, { ...row }]));
    let streaksDirty = false;
    for (const habitId of affectedHabits) {
      const habit = this.repo.collections().habit.find((item) => item.id === habitId);
      if (!habit) continue;
      const revisions = state.scheduleRevisions;
      const habitLogs = allLogs.filter((log) => log.habit_id === habitId && log.status === "completed");
      habitLogs.sort((a, b) => (a.scheduled_local_at < b.scheduled_local_at ? -1 : 1));
      for (const log of habitLogs) {
        const revision = revisions.find((row) => row.id === log.schedule_revision_id);
        if (!revision) continue;
        const subject = `habit:${habitId}:${log.schedule_revision_id}:${log.occurrence_key}`;
        const completion = allCompletions.find((row) => row.subject_key === subject);
        if (!completion) continue;
        const count = streakCount({
          revision, revisions, activeFrom: habit.active_from,
          occurrenceKey: log.occurrence_key, nowMs: Date.parse(log.scheduled_local_at),
          logs: habitLogs,
        });
        const desired = habitAward(habit.difficulty, Math.max(1, count));
        const paid = allLedger.filter((row) => row.source_id === completion.id).reduce((sum, row) => sum + row.gold_delta, 0)
          + rows.filter((row) => row.source_id === completion.id).reduce((sum, row) => sum + row.gold_delta, 0);
        let lastCalculationRevision = log.sync_version;
        const existing = nextStreaksBySubject.get(subject);
        if (existing && BigInt(existing.calculation_revision) > BigInt(lastCalculationRevision)) {
          lastCalculationRevision = existing.calculation_revision;
        }
        if (desired.gold > paid) {
          const sync = nextOrdinal();
          const key = `${subject}:streak:${sync}`;
          if (allLedger.some((row) => row.award_key === key) || rows.some((row) => row.award_key === key)) continue;
          rows.push(ledgerSchema.parse({
            id: newId(), workspace_id: this.repo.workspaceId, award_key: key,
            event_type: "streak_adjustment", source_id: completion.id, xp_delta: 0,
            gold_delta: desired.gold - paid, stat_id: null, stat_xp_delta: 0, formula_version: "rpg-v1",
            calculation_snapshot: {
              kind: "habit_streak_adjustment", difficulty: habit.difficulty,
              streak_count: Math.max(1, count), streak_multiplier_percent: desired.percent,
              previous_gold: paid, desired_gold: desired.gold, gold_delta: desired.gold - paid,
              calculation_revision: sync,
            },
            created_at: this.nowIso(), sync_version: sync,
          }));
          lastCalculationRevision = sync;
        }
        const paidNow = paid + rows.filter((row) => row.source_id === completion.id).reduce((sum, row) => sum + row.gold_delta, 0);
        if (!existing || existing.successful_count !== count || existing.paid_gold !== paidNow
          || existing.calculation_revision !== lastCalculationRevision) {
          nextStreaksBySubject.set(subject, {
            id: existing?.id ?? newId(), workspace_id: this.repo.workspaceId, habit_id: habitId,
            schedule_revision_id: log.schedule_revision_id, occurrence_key: log.occurrence_key,
            subject_key: subject, successful_count: Math.max(1, count), paid_gold: paidNow,
            calculation_revision: lastCalculationRevision,
            updated_at: this.nowIso(), sync_version: existing?.sync_version ?? log.sync_version,
          });
          streaksDirty = true;
        }
      }
    }
    return { rows, nextStreaks: streaksDirty ? [...nextStreaksBySubject.values()] : null };
  }

  private async appendIfAbsent<T extends { id: string }>(path: string, row: T, existingKeys: string[], keyOf?: "id" | "award_key"): Promise<void> {
    const key = keyOf === "award_key" ? (row as unknown as { award_key: string }).award_key : row.id;
    if (existingKeys.includes(key)) return;
    await this.fs.appendJsonlLine(path, row);
  }

  private async writeJsonlFile(path: string, rows: unknown[]): Promise<void> {
    const text = rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : "");
    await this.fs.writeTextAtomic(path, text);
  }

  private async rewriteStagingFiles(commands: PendingCommand[], estimates: CompletionEstimate[], occurrenceEstimates: OccurrenceEstimate[]): Promise<void> {
    await this.writeJsonlFile(VAULT_PENDING_COMMANDS_PATH, commands);
    await this.writeJsonlFile(VAULT_ESTIMATES_PATH, estimates);
    await this.writeJsonlFile(VAULT_OCCURRENCE_ESTIMATES_PATH, occurrenceEstimates);
  }

  private async updateManifestOid(oid: string): Promise<void> {
    const manifest = await readVaultManifest(this.fs);
    if (!manifest) throw new VaultError("VAULT_NOT_OPEN");
    await writeVaultManifest(this.fs, { ...manifest, confirmed_head_oid: oid, updated_at: this.nowIso() });
  }
}

interface CommitPlan {
  newCompletions: ActivityCompletion[];
  newLedger: Ledger[];
  newHabitLogs: HabitLog[];
  nextPurchases: AuthoritativePurchase[];
  purchasesDirty: boolean;
  nextStreaks: HabitStreak[] | null;
  streaksDirty: boolean;
}

function maxSync(state: VaultLedgerState): string {
  let max = 0n;
  for (const row of [...state.ledger, ...state.completions, ...state.purchases]) {
    const value = BigInt(row.sync_version);
    if (value > max) max = value;
  }
  return max.toString();
}

function previousConfirmedThrough(state: VaultLedgerState): number {
  return Number(maxSync(state));
}

async function readTextOrNull(fs: VaultFs, path: string): Promise<string | null> {
  try {
    return await fs.readText(path);
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

function revisionFromHabit(habit: EntityMap["habit"]): ScheduleRevision {
  return {
    id: habit.recurrence.schedule_revision_id, workspace_id: habit.workspace_id,
    owner_type: "habit", owner_id: habit.id,
    dtstart_local: habit.recurrence.dtstart_local, tzid: habit.recurrence.tzid,
    rrule: habit.recurrence.rrule, effective_from: habit.recurrence.dtstart_local,
    created_at: habit.created_at, sync_version: habit.sync_version,
  };
}

function stagedHabitLogs(staging: VaultStagingState): HabitLog[] {
  return staging.commands
    .filter((row): row is Extract<PendingCommand, { kind: "habit.complete" }> => row.kind === "habit.complete")
    .map((row) => ({
      id: row.log_id, workspace_id: staging.occurrenceEstimates[0]?.workspace_id ?? "",
      created_at: row.completed_at, updated_at: row.completed_at, deleted_at: null, sync_version: "0",
      updated_by_device_id: "",
      habit_id: row.habit_id, schedule_revision_id: row.schedule_revision_id,
      occurrence_key: row.occurrence_key, scheduled_local_at: row.scheduled_local_at,
      status: "completed" as const, completed_at: row.completed_at, shield_purchase_id: null,
    }));
}
