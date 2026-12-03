import { LocalRegistry, WorkspaceDatabase } from "../db/database";
import Dexie from "dexie";
import { equalBackupTables, validateBackupCopy } from "../backup/client";
import { localIdentitySchema, type LocalIdentity } from "../domain/contracts";
import { canonicalTables, validateBackup, type BackupTables, type LocalBackup } from "../backup/format";

export async function readBackupTables(db: WorkspaceDatabase): Promise<BackupTables> {
  return db.transaction("r", db.tables, async () => {
    const tables = Object.fromEntries(await Promise.all(db.tables.filter((table) => table.name !== "ui_preferences").map(async (table) => [table.name, await table.toArray()])));
    if (!["sync_control", "sync_requests", "sync_receipts"].some((name) => tables[name].length)) for (const name of ["sync_control", "sync_requests", "sync_receipts"]) delete tables[name];
    if (!["authoritative_completions", "economy_ledger", "characters", "completion_estimates"].some((name) => tables[name].length)) for (const name of ["authoritative_completions", "economy_ledger", "characters", "completion_estimates"]) delete tables[name];
    if (tables.character_stats.length) for (const name of ["authoritative_completions", "economy_ledger", "characters", "completion_estimates"]) tables[name] ??= [];
    else delete tables.character_stats;
    const recurrence = ["habits", "schedule_revisions", "task_occurrences", "habit_logs", "occurrence_estimates", "authoritative_task_occurrences", "authoritative_habit_logs", "authoritative_habit_streaks"];
    if (recurrence.some((name) => tables[name].length)) {
      for (const name of ["authoritative_completions", "economy_ledger", "characters", "completion_estimates", "character_stats", ...recurrence]) tables[name] ??= [];
    } else for (const name of recurrence) delete tables[name];
    const shop = ["rewards", "inventory_purchases", "authoritative_purchases"];
    if (shop.some((name) => tables[name].length)) {
      // A format-6 file always carries the complete newer groups so formats 4/5
      // gates stay satisfied even when those tables happen to be empty.
      for (const name of ["authoritative_completions", "economy_ledger", "characters", "completion_estimates", "character_stats", ...recurrence, ...shop]) tables[name] ??= [];
    } else for (const name of shop) delete tables[name];
    return tables as BackupTables;
  });
}
export async function exportLocalBackup(db: WorkspaceDatabase, expected: LocalIdentity): Promise<LocalBackup> {
  const tables = await readBackupTables(db);
  const backup = { format: "questlog-local-backup", format_version: tables.rewards ? 6 : tables.habits ? 5 : tables.character_stats ? 4 : tables.completion_estimates ? 3 : tables.sync_control?.length ? 2 : 1, schema_version: 2, created_at: new Date().toISOString(), identity: expected, tables };
  return typeof window === "undefined" ? validateBackup(backup) : validateBackupCopy(backup);
}

// Application entry: validate off-thread before calling with the reviewed copy.
// Revalidate at the trust boundary for non-UI callers; all writes stay transactional.
export async function restoreLocalBackup(input: unknown, expected: LocalIdentity): Promise<void> {
  const backup = typeof window === "undefined" ? validateBackup(input) : await validateBackupCopy(input);
  const registry = new LocalRegistry(), db = new WorkspaceDatabase(backup.identity.workspace_id);
  try {
    await db.transaction("rw", db.tables, async () => {
      const existing = await readBackupTables(db);
      const pristine = { workspace_id: backup.identity.workspace_id, device_id: backup.identity.device_id, last_pull_cursor: "0", last_successful_sync_at: null, server_time_offset_ms: 0, schema_version: 2 as const, hlc_wall_time_ms: 0, hlc_logical_counter: 0 };
      const storedMeta = existing.sync_meta[0];
      const pristineMeta = storedMeta && Object.keys(storedMeta).length === Object.keys(pristine).length && Object.entries(pristine).every(([key, value]) => storedMeta[key as keyof typeof storedMeta] === value);
      const empty = Object.entries(existing).every(([name, rows]) => name === "sync_meta" ? rows.length === 0 || rows.length === 1 && pristineMeta : rows.length === 0);
      if (!empty) {
        const equal = typeof window === "undefined" ? canonicalTables(existing) === canonicalTables(backup.tables) : await Dexie.waitFor(equalBackupTables(existing, backup.tables), 31_000);
        if (!equal) throw new Error("BACKUP_CONFLICT");
        return;
      }
      for (const [name, rows] of Object.entries(backup.tables)) {
        if (!rows) continue;
        if (name === "sync_meta") await db.table(name).bulkPut(rows);
        else await db.table(name).bulkAdd(rows);
      }
    });
    await registry.transaction("rw", registry.workspaces, async () => {
      const active = localIdentitySchema.parse(await registry.workspaces.get("active"));
      if (JSON.stringify(active) !== JSON.stringify(localIdentitySchema.parse(expected))) throw new Error("WORKSPACE_CHANGED");
      await registry.workspaces.put(backup.identity);
    });
  } finally { db.close(); registry.close(); }
}

export async function selectLocalIdentity(expected: LocalIdentity, next: LocalIdentity): Promise<void> {
  localIdentitySchema.parse(next);
  const registry = new LocalRegistry();
  try {
    await registry.transaction("rw", registry.workspaces, async () => {
      const active = localIdentitySchema.parse(await registry.workspaces.get("active"));
      if (JSON.stringify(active) !== JSON.stringify(localIdentitySchema.parse(expected))) throw new Error("WORKSPACE_CHANGED");
      await registry.workspaces.put(next);
    });
  } finally { registry.close(); }
}
