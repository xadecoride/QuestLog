import { completionSchema, defaultUiPreferences, entitySchemas, habitLogSchema, habitStreakSchema, inventoryPurchaseSchema, queueSchema, scheduleRevisionSchema, syncMetaSchema, taskOccurrenceSchema, uiPreferencesSchema } from "../domain/contracts";
import { validateStats } from "../domain/stats";
import { authoritativePurchaseSchema, characterSchema, estimateSchema, ledgerSchema, occurrenceEstimateSchema, validateEconomy, validateEstimates, validateOccurrenceEstimates } from "../domain/economy";
import { purchaseView, validateShop } from "../domain/shop";
import { economyView } from "../domain/economy-view";
import { validateRecurrenceGraph } from "../domain/recurrence-graph";
import { storedReceiptSchema } from "../sync/state";
import { DomainError } from "../domain/errors";
import type { WorkspaceDatabase } from "./database";

async function readSnapshot(db: WorkspaceDatabase) {
  return db.transaction("r", db.tables, async () => {
    const [tasks, projects, sections, tags, history, remoteHistory, ledgers, characters, estimates, queue, receipts, rawMeta, stats, preferences,
      habits, revisions, occurrences, logs, occurrenceEstimates, remoteOccurrences, remoteLogs, remoteStreaks, rewards, purchases, authoritativePurchases] = await Promise.all([
      db.tasks.toArray(), db.projects.toArray(), db.sections.toArray(), db.tags.toArray(), db.activity_completions.toArray(),
      db.authoritative_completions.toArray(), db.economy_ledger.toArray(), db.characters.toArray(), db.completion_estimates.toArray(), db.sync_queue.toArray(), db.sync_receipts.toArray(), db.sync_meta.get(db.workspaceId),
      db.character_stats.toArray(), db.ui_preferences.get("active"),
      db.habits.toArray(), db.schedule_revisions.toArray(), db.task_occurrences.toArray(), db.habit_logs.toArray(), db.occurrence_estimates.toArray(),
      db.authoritative_task_occurrences.toArray(), db.authoritative_habit_logs.toArray(), db.authoritative_habit_streaks.toArray(),
      db.rewards.toArray(), db.inventory_purchases.toArray(), db.authoritative_purchases.toArray(),
    ]);
    const data = {
      tasks: tasks.map((item) => entitySchemas.task.parse(item)), projects: projects.map((item) => entitySchemas.project.parse(item)),
      sections: sections.map((item) => entitySchemas.section.parse(item)), tags: tags.map((item) => entitySchemas.tag.parse(item)),
      history: history.map((item) => completionSchema.parse(item)),
      authoritativeHistory: remoteHistory.map((item) => completionSchema.parse(item)), ledgers: ledgers.map((item) => ledgerSchema.parse(item)),
      characters: characters.map((item) => characterSchema.parse(item)), estimates: estimates.map((item) => estimateSchema.parse(item)),
      stats: stats.map((item) => entitySchemas.character_stat.parse(item)),
      habits: habits.map((item) => entitySchemas.habit.parse(item)), scheduleRevisions: revisions.map((item) => scheduleRevisionSchema.parse(item)),
      taskOccurrences: occurrences.map((item) => taskOccurrenceSchema.parse(item)), habitLogs: logs.map((item) => habitLogSchema.parse(item)),
      occurrenceEstimates: occurrenceEstimates.map((item) => occurrenceEstimateSchema.parse(item)),
      authoritativeTaskOccurrences: remoteOccurrences.map((item) => taskOccurrenceSchema.parse(item)),
      authoritativeHabitLogs: remoteLogs.map((item) => habitLogSchema.parse(item)),
      authoritativeHabitStreaks: remoteStreaks.map((item) => habitStreakSchema.parse(item)),
      rewards: rewards.map((item) => entitySchemas.reward.parse(item)),
      purchases: purchaseView(purchases.map((item) => inventoryPurchaseSchema.parse(item)), authoritativePurchases.map((item) => authoritativePurchaseSchema.parse(item))),
      localPurchases: purchases.map((item) => inventoryPurchaseSchema.parse(item)),
      authoritativePurchases: authoritativePurchases.map((item) => authoritativePurchaseSchema.parse(item)),
    };
    if (Object.values(data).some((items) => Array.isArray(items) && items.some((item: unknown) => (item as { workspace_id?: string }).workspace_id !== db.workspaceId))) throw new DomainError("WORKSPACE_MISMATCH");
    const meta = syncMetaSchema.parse(rawMeta);
    validateEconomy(data.authoritativeHistory, data.ledgers, data.characters, meta.last_pull_cursor, data.authoritativeHabitStreaks, data.authoritativePurchases);
    validateShop(data.rewards, data.localPurchases, data.authoritativePurchases, data.authoritativeHabitLogs, logs.map((item) => habitLogSchema.parse(item)));
    await validateRecurrenceGraph(db, "read");
    const parsedQueue = queue.map((item) => queueSchema.parse(item)), taskIds = new Set(data.tasks.map((task) => task.id));
    if (data.authoritativeHistory.some((entry) => entry.subject_type === "task" && !taskIds.has(entry.subject_key))) throw new DomainError("INVALID_REFERENCE");
    validateEstimates(data.history, data.estimates, parsedQueue);
    validateOccurrenceEstimates(data.history, data.occurrenceEstimates, parsedQueue);
    validateStats(data.stats, data.ledgers, { tasks: data.tasks, projects: data.projects, tags: data.tags, habits: data.habits, history: [...data.history, ...data.authoritativeHistory], estimates: data.estimates, occurrenceEstimates: data.occurrenceEstimates });
    const merged = new Map(data.authoritativeHistory.map((item) => [item.subject_key, item]));
    for (const item of data.history) merged.set(item.subject_key, item);
    return { ...data, preferences: uiPreferencesSchema.parse(preferences ?? defaultUiPreferences), history: [...merged.values()], economy: economyView(data.ledgers, data.characters, data.estimates, parsedQueue, receipts.map((item) => storedReceiptSchema.parse(item)), meta.last_pull_cursor, data.occurrenceEstimates) };
  });
}

export function createWorkspaceReader(db: WorkspaceDatabase) {
  let previous: Awaited<ReturnType<typeof readSnapshot>> | null = null;
  return async () => {
    try { previous = await readSnapshot(db); return { data: previous, error: null }; }
    catch (error) { return { data: previous, error }; }
  };
}

/** Complete read-model shape consumed by the UI (Dexie and Vault modes). */
export type WorkspaceData = NonNullable<Awaited<ReturnType<ReturnType<typeof createWorkspaceReader>>>["data"]>;

