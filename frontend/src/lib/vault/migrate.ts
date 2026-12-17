import {
  authoritativePurchaseSchema, completionSchema, entitySchemas, habitLogSchema,
  habitStreakSchema, inventoryPurchaseSchema, scheduleRevisionSchema,
  type EntityMap,
} from "../domain/contracts";
import type { WorkspaceDatabase } from "../db/database";
import { validateBackup, type BackupTables } from "../backup/format";
import {
  characterSchema, estimateSchema, ledgerSchema, occurrenceEstimateSchema,
  validateEconomy, type Character, type CompletionEstimate, type Ledger, type OccurrenceEstimate,
} from "../domain/economy";
import { DomainError, VaultError } from "../domain/errors";
import { newId } from "../domain/ids";
import { streakCount } from "../domain/habit-progress";
import type { VaultFs } from "./fs";
import {
  entityToVaultDocument, serializeVaultDocument, type VaultDomainEntity,
} from "./frontmatter";
import { initializeVault, readVaultManifest, type VaultAuthorityMode } from "./manifest";
import { vaultPathForEntity, VAULT_TYPE_DIRECTORIES } from "./slug";

// One-time migration (atom 5.3.01): Dexie workspace (v1..v7, read-only) or a
// `questlog-local-backup` JSON file (formats 1..6) -> an empty vault folder.
// The source is never modified. Confirmed economy lands in
// `.questlog/ledger/*.jsonl`; unconfirmed estimates and pending purchases
// land in gitignored `.questlog/staging/*.jsonl` and are NOT promoted.
// BYOK settings, drafts, root credentials and legacy sync queues are not
// copied (see MIGRATION.md).

export interface VaultMigrationOptions {
  authorityMode?: VaultAuthorityMode;
  now?: string;
}

export interface VaultMigrationCounts {
  tasks: number;
  projects: number;
  sections: number;
  tags: number;
  habits: number;
  rewards: number;
  stats: number;
  characters: number;
  ledgerEntries: number;
  completions: number;
  purchases: number;
  habitLogs: number;
  scheduleRevisions: number;
  habitStreaks: number;
  pendingEstimates: number;
  pendingPurchases: number;
}

export interface VaultMigrationReport {
  sourceWorkspaceId: string;
  vaultId: string;
  counts: VaultMigrationCounts;
  tombstones: string[];
  confirmedGoldBalance: number;
  confirmedXpTotal: number;
  pendingEstimatedGold: number;
  shieldRemaining: number;
  economyVerified: true;
}

interface MigrationData {
  sourceWorkspaceId: string;
  tasks: EntityMap["task"][];
  projects: EntityMap["project"][];
  sections: EntityMap["section"][];
  tags: EntityMap["tag"][];
  habits: EntityMap["habit"][];
  rewards: EntityMap["reward"][];
  stats: EntityMap["character_stat"][];
  character: Character | null;
  ledger: Ledger[];
  authoritativeCompletions: import("../domain/contracts").ActivityCompletion[];
  localCompletions: import("../domain/contracts").ActivityCompletion[];
  authoritativePurchases: import("../domain/contracts").AuthoritativePurchase[];
  localPurchases: import("../domain/contracts").InventoryPurchase[];
  habitLogs: import("../domain/contracts").HabitLog[];
  authoritativeHabitLogs: import("../domain/contracts").HabitLog[];
  scheduleRevisions: import("../domain/contracts").ScheduleRevision[];
  habitStreaks: import("../domain/contracts").HabitStreak[];
  completionEstimates: CompletionEstimate[];
  occurrenceEstimates: OccurrenceEstimate[];
}

function fromBackupTables(tables: BackupTables, sourceWorkspaceId: string): MigrationData {
  return {
    sourceWorkspaceId,
    tasks: tables.tasks, projects: tables.projects, sections: tables.sections, tags: tables.tags,
    habits: tables.habits ?? [], rewards: tables.rewards ?? [], stats: tables.character_stats ?? [],
    character: tables.characters?.[0] ?? null,
    ledger: tables.economy_ledger ?? [],
    authoritativeCompletions: tables.authoritative_completions ?? [],
    localCompletions: tables.activity_completions,
    authoritativePurchases: tables.authoritative_purchases ?? [],
    localPurchases: tables.inventory_purchases ?? [],
    habitLogs: tables.habit_logs ?? [],
    authoritativeHabitLogs: tables.authoritative_habit_logs ?? [],
    scheduleRevisions: tables.schedule_revisions ?? [],
    habitStreaks: tables.authoritative_habit_streaks ?? [],
    completionEstimates: tables.completion_estimates ?? [],
    occurrenceEstimates: tables.occurrence_estimates ?? [],
  };
}

async function assertTargetAcceptable(fs: VaultFs, sourceVaultId: string): Promise<void> {
  const files = await fs.listFiles("", { recursive: true });
  const relevant = files.filter((file) => file.path.split("/").pop() !== ".DS_Store");
  if (relevant.length === 0) return;
  let manifest: Awaited<ReturnType<typeof readVaultManifest>>;
  try {
    manifest = await readVaultManifest(fs);
  } catch {
    throw new VaultError("VAULT_TARGET_NOT_EMPTY");
  }
  if (manifest && manifest.vault_id === sourceVaultId) return; // idempotent re-run
  throw new VaultError("VAULT_TARGET_NOT_EMPTY");
}

function vaultIdOf(sourceWorkspaceId: string): string {
  if (!sourceWorkspaceId.startsWith("local:")) throw new DomainError("WORKSPACE_MISMATCH");
  const uuid = sourceWorkspaceId.slice("local:".length);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid)) {
    throw new DomainError("WORKSPACE_MISMATCH");
  }
  return uuid;
}

function byCreatedThenId<T extends { created_at: string; id: string }>(a: T, b: T): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function byCompletedThenId<T extends { completed_at: string; id: string }>(a: T, b: T): number {
  if (a.completed_at !== b.completed_at) return a.completed_at < b.completed_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function jsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : "");
}

async function writeFile(fs: VaultFs, path: string, content: string): Promise<void> {
  await fs.writeTextAtomic(path, content);
}

function dedupeCompletions(data: MigrationData): MigrationData["authoritativeCompletions"] {
  const bySubject = new Map<string, MigrationData["authoritativeCompletions"][number]>();
  for (const row of data.localCompletions) bySubject.set(row.subject_key, row);
  for (const row of data.authoritativeCompletions) bySubject.set(row.subject_key, row); // authoritative wins
  return [...bySubject.values()].sort(byCreatedThenId);
}

function dedupePurchases(data: MigrationData): MigrationData["authoritativePurchases"] {
  const byCommand = new Map<string, MigrationData["authoritativePurchases"][number]>();
  for (const row of data.localPurchases) {
    if (row.status === "pending") continue;
    byCommand.set(row.command_id, row as unknown as MigrationData["authoritativePurchases"][number]);
  }
  for (const row of data.authoritativePurchases) byCommand.set(row.command_id, row);
  return [...byCommand.values()].sort(byCreatedThenId);
}

function pendingPurchasesOf(data: MigrationData): MigrationData["localPurchases"] {
  const authoritativeCommands = new Set(data.authoritativePurchases.map((row) => row.command_id));
  return data.localPurchases.filter((row) => row.status === "pending" && !authoritativeCommands.has(row.command_id));
}

// Staging JSONL is consumed by VaultEconomyStore: pending-commands.jsonl holds
// PendingCommand envelopes (not raw Dexie rows) so loadStaging/commit can
// validate and apply migrated pending work without a VAULT_ECONOMY_MISMATCH.
function pendingCommandsOf(data: MigrationData, pendingPurchases: MigrationData["localPurchases"]): unknown[] {
  const commands: unknown[] = [];
  for (const estimate of data.completionEstimates) {
    commands.push({
      kind: "task.complete", command_id: estimate.command_id,
      completion_id: estimate.id, estimate_id: estimate.id,
      task_id: estimate.task_id, completed_at: estimate.completed_at,
    });
  }
  for (const estimate of data.occurrenceEstimates) {
    if (estimate.owner_type === "task") {
      commands.push({
        kind: "task_occurrence.complete", command_id: estimate.command_id,
        completion_id: estimate.id, estimate_id: estimate.id, occurrence_id: newId(),
        task_id: estimate.owner_id, occurrence_key: estimate.occurrence_key,
        schedule_revision_id: estimate.schedule_revision_id,
        scheduled_local_at: estimate.occurrence_key, completed_at: estimate.completed_at,
      });
    } else {
      commands.push({
        kind: "habit.complete", command_id: estimate.command_id,
        completion_id: estimate.id, estimate_id: estimate.id, log_id: newId(),
        habit_id: estimate.owner_id, occurrence_key: estimate.occurrence_key,
        schedule_revision_id: estimate.schedule_revision_id,
        scheduled_local_at: estimate.occurrence_key, completed_at: estimate.completed_at,
      });
    }
  }
  for (const purchase of pendingPurchases) {
    commands.push({
      kind: "reward.purchase", command_id: purchase.command_id,
      purchase_id: purchase.id, reward_id: purchase.reward_id, quantity: purchase.quantity,
    });
  }
  return commands;
}

function dedupeHabitLogs(data: MigrationData): MigrationData["habitLogs"] {
  const keyOf = (row: MigrationData["habitLogs"][number]) => `${row.habit_id}:${row.schedule_revision_id}:${row.occurrence_key}`;
  const byKey = new Map<string, MigrationData["habitLogs"][number]>();
  for (const row of data.habitLogs) byKey.set(keyOf(row), row);
  for (const row of data.authoritativeHabitLogs) byKey.set(keyOf(row), row);
  return [...byKey.values()].sort(byCreatedThenId);
}

function safeSum(values: number[]): number {
  let total = 0n;
  for (const value of values) total += BigInt(value);
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new VaultError("VAULT_ECONOMY_MISMATCH");
  }
  return Number(total);
}

function verifyEconomy(data: MigrationData, completions: MigrationData["authoritativeCompletions"], purchases: MigrationData["authoritativePurchases"]): { gold: number; xp: number } {
  const gold = safeSum(data.ledger.map((row) => row.gold_delta));
  const xp = safeSum(data.ledger.map((row) => row.xp_delta));
  if (data.character) {
    if (data.character.gold_balance !== gold || data.character.xp_total !== xp) {
      throw new VaultError("VAULT_ECONOMY_MISMATCH");
    }
  }
  const statXp = new Map<string, number>();
  for (const row of data.ledger) {
    if (row.stat_id) statXp.set(row.stat_id, (statXp.get(row.stat_id) ?? 0) + row.stat_xp_delta);
  }
  for (const stat of data.stats) {
    if ((statXp.get(stat.id) ?? 0) !== stat.xp_total) throw new VaultError("VAULT_ECONOMY_MISMATCH");
  }
  const cursor = data.ledger.reduce((max, row) => (BigInt(row.sync_version) > BigInt(max) ? row.sync_version : max), "0");
  try {
    validateEconomy(completions, data.ledger, data.character ? [data.character] : [], cursor, data.habitStreaks, purchases);
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("VAULT_ECONOMY_MISMATCH");
  }
  // Streaks: recompute each authoritative streak from migrated logs.
  const logs = dedupeHabitLogs(data);
  for (const streak of data.habitStreaks) {
    const habit = data.habits.find((item) => item.id === streak.habit_id);
    const revision = data.scheduleRevisions.find((item) => item.id === streak.schedule_revision_id);
    if (!habit || !revision) throw new VaultError("VAULT_ECONOMY_MISMATCH");
    const recomputed = streakCount({
      revision,
      revisions: data.scheduleRevisions,
      activeFrom: habit.active_from,
      occurrenceKey: streak.occurrence_key,
      nowMs: Date.parse(streak.updated_at),
      logs: logs.filter((log) => log.habit_id === streak.habit_id),
    });
    if (recomputed !== streak.successful_count) throw new VaultError("VAULT_ECONOMY_MISMATCH");
  }
  return { gold, xp };
}

async function writeMigration(fs: VaultFs, data: MigrationData, options: VaultMigrationOptions): Promise<VaultMigrationReport> {
  const vaultId = vaultIdOf(data.sourceWorkspaceId);
  await assertTargetAcceptable(fs, vaultId);
  const completions = dedupeCompletions(data);
  const purchases = dedupePurchases(data);
  const { gold, xp } = verifyEconomy(data, completions, purchases);

  await initializeVault(fs, { vaultId, authorityMode: options.authorityMode ?? "local_git", ...(options.now ? { now: options.now } : {}) });

  const tombstones: string[] = [];
  const tagTitles = (ids: string[]) => ids.map((id) => data.tags.find((tag) => tag.id === id)?.title ?? id);
  const writeEntity = async (entity: VaultDomainEntity, kind: "task" | "project" | "section" | "tag" | "habit" | "reward" | "character_stat") => {
    const document = entityToVaultDocument(entity, {
      tagTitles: kind === "task" || kind === "habit" ? tagTitles((entity as { tag_ids: string[] }).tag_ids) : [],
    });
    const isDeleted = (entity as { deleted_at: string | null }).deleted_at !== null;
    const path = kind === "character_stat"
      ? vaultPathForEntity("stat", entity as EntityMap["character_stat"] & { key: string })
      : vaultPathForEntity(kind, entity as never);
    const target = isDeleted ? `.questlog/trash/${VAULT_TYPE_DIRECTORIES[kind === "character_stat" ? "stat" : kind]}/${path.split("/").pop()}` : path;
    await writeFile(fs, target, serializeVaultDocument(document));
    if (isDeleted) tombstones.push(target);
  };

  for (const entity of data.projects) await writeEntity(entity, "project");
  for (const entity of data.sections) await writeEntity(entity, "section");
  for (const entity of data.tags) await writeEntity(entity, "tag");
  for (const entity of data.stats) await writeEntity(entity, "character_stat");
  for (const entity of data.tasks) await writeEntity(entity, "task");
  for (const entity of data.habits) await writeEntity(entity, "habit");
  for (const entity of data.rewards) await writeEntity(entity, "reward");

  if (data.character) {
    await writeFile(fs, ".questlog/character.md", serializeVaultDocument(entityToVaultDocument(data.character)));
  }

  const ledgerSorted = [...data.ledger].sort(byCreatedThenId);
  if (ledgerSorted.length > 0) await writeFile(fs, ".questlog/ledger/ledger.jsonl", jsonl(ledgerSorted));
  if (completions.length > 0) await writeFile(fs, ".questlog/ledger/completions.jsonl", jsonl(completions));
  if (purchases.length > 0) await writeFile(fs, ".questlog/ledger/purchases.jsonl", jsonl(purchases));
  const logs = dedupeHabitLogs(data);
  if (logs.length > 0) await writeFile(fs, ".questlog/ledger/habit-logs.jsonl", jsonl(logs));
  const revisionsSorted = [...data.scheduleRevisions].sort(byCreatedThenId);
  if (revisionsSorted.length > 0) await writeFile(fs, ".questlog/ledger/schedule-revisions.jsonl", jsonl(revisionsSorted));
  const streaksSorted = [...data.habitStreaks].sort((a, b) => (a.subject_key < b.subject_key ? -1 : a.subject_key > b.subject_key ? 1 : 0));
  if (streaksSorted.length > 0) await writeFile(fs, ".questlog/ledger/habit-streaks.jsonl", jsonl(streaksSorted));

  const pendingPurchases = pendingPurchasesOf(data);
  const pendingCommands = pendingCommandsOf(data, pendingPurchases);
  const pendingEstimatedGold = safeSum([
    ...data.completionEstimates.map((row) => row.calculation_snapshot.gold_awarded),
    ...data.occurrenceEstimates.map((row) => row.calculation_snapshot.gold_awarded),
  ]);
  if (data.completionEstimates.length > 0) {
    await writeFile(fs, ".questlog/staging/estimates.jsonl", jsonl([...data.completionEstimates].sort(byCompletedThenId)));
  }
  if (data.occurrenceEstimates.length > 0) {
    await writeFile(fs, ".questlog/staging/occurrence-estimates.jsonl", jsonl([...data.occurrenceEstimates].sort(byCompletedThenId)));
  }
  if (pendingCommands.length > 0) {
    await writeFile(fs, ".questlog/staging/pending-commands.jsonl", jsonl(pendingCommands));
  }

  const shieldRemaining = safeSum(purchases
    .filter((row) => row.status === "completed" && row.reward_kind_snapshot === "shield")
    .map((row) => row.remaining_quantity));

  return {
    sourceWorkspaceId: data.sourceWorkspaceId,
    vaultId,
    counts: {
      tasks: data.tasks.length,
      projects: data.projects.length,
      sections: data.sections.length,
      tags: data.tags.length,
      habits: data.habits.length,
      rewards: data.rewards.length,
      stats: data.stats.length,
      characters: data.character ? 1 : 0,
      ledgerEntries: ledgerSorted.length,
      completions: completions.length,
      purchases: purchases.length,
      habitLogs: logs.length,
      scheduleRevisions: revisionsSorted.length,
      habitStreaks: streaksSorted.length,
      pendingEstimates: data.completionEstimates.length + data.occurrenceEstimates.length,
      pendingPurchases: pendingPurchases.length,
    },
    tombstones: tombstones.sort(),
    confirmedGoldBalance: gold,
    confirmedXpTotal: xp,
    pendingEstimatedGold,
    shieldRemaining,
    economyVerified: true,
  };
}

/** Migrates a questlog-local-backup JSON string (formats 1..6) into an empty vault. */
export async function migrateJsonBackupToVault(rawJson: string, targetFs: VaultFs, options: VaultMigrationOptions = {}): Promise<VaultMigrationReport> {
  let backup: ReturnType<typeof validateBackup>;
  try {
    backup = validateBackup(JSON.parse(rawJson) as unknown);
  } catch (error) {
    // validateEconomy inside backup validation reports a plain SYNC_CONFLICT;
    // surface it as the typed migration economy error.
    if (error instanceof Error && error.message === "SYNC_CONFLICT") throw new VaultError("VAULT_ECONOMY_MISMATCH");
    throw error;
  }
  return writeMigration(targetFs, fromBackupTables(backup.tables, backup.identity.workspace_id), options);
}

/** Migrates the current Dexie workspace (read-only) into an empty vault. */
export async function migrateDexieWorkspaceToVault(db: WorkspaceDatabase, targetFs: VaultFs, options: VaultMigrationOptions = {}): Promise<VaultMigrationReport> {
  const [tasks, projects, sections, tags, habits, rewards, stats, characters, ledger, authoritativeCompletions, localCompletions, authoritativePurchases, localPurchases, habitLogs, authoritativeHabitLogs, scheduleRevisions, habitStreaks, completionEstimates, occurrenceEstimates] = await Promise.all([
    db.tasks.toArray(), db.projects.toArray(), db.sections.toArray(), db.tags.toArray(),
    db.habits.toArray(), db.rewards.toArray(), db.character_stats.toArray(), db.characters.toArray(),
    db.economy_ledger.toArray(), db.authoritative_completions.toArray(), db.activity_completions.toArray(),
    db.authoritative_purchases.toArray(), db.inventory_purchases.toArray(),
    db.habit_logs.toArray(), db.authoritative_habit_logs.toArray(), db.schedule_revisions.toArray(),
    db.authoritative_habit_streaks.toArray(), db.completion_estimates.toArray(), db.occurrence_estimates.toArray(),
  ]);
  const data: MigrationData = {
    sourceWorkspaceId: db.workspaceId,
    tasks: tasks.map((row) => entitySchemas.task.parse(row)),
    projects: projects.map((row) => entitySchemas.project.parse(row)),
    sections: sections.map((row) => entitySchemas.section.parse(row)),
    tags: tags.map((row) => entitySchemas.tag.parse(row)),
    habits: habits.map((row) => entitySchemas.habit.parse(row)),
    rewards: rewards.map((row) => entitySchemas.reward.parse(row)),
    stats: stats.map((row) => entitySchemas.character_stat.parse(row)),
    character: characters[0] ? characterSchema.parse(characters[0]) : null,
    ledger: ledger.map((row) => ledgerSchema.parse(row)),
    authoritativeCompletions: authoritativeCompletions.map((row) => completionSchema.parse(row)),
    localCompletions: localCompletions.map((row) => completionSchema.parse(row)),
    authoritativePurchases: authoritativePurchases.map((row) => authoritativePurchaseSchema.parse(row)),
    localPurchases: localPurchases.map((row) => inventoryPurchaseSchema.parse(row)),
    habitLogs: habitLogs.map((row) => habitLogSchema.parse(row)),
    authoritativeHabitLogs: authoritativeHabitLogs.map((row) => habitLogSchema.parse(row)),
    scheduleRevisions: scheduleRevisions.map((row) => scheduleRevisionSchema.parse(row)),
    habitStreaks: habitStreaks.map((row) => habitStreakSchema.parse(row)),
    completionEstimates: completionEstimates.map((row) => estimateSchema.parse(row)),
    occurrenceEstimates: occurrenceEstimates.map((row) => occurrenceEstimateSchema.parse(row)),
  };
  return writeMigration(targetFs, data, options);
}
