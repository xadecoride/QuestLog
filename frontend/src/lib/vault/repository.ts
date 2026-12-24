import {
  createSchemas, entitySchemas, habitUpdateSchema, scheduleRevisionSchema, timestampSchema, updateSchemas, uuidSchema,
  type EntityMap, type EntityType, type ScheduleRevision,
} from "../domain/contracts";
import { DomainError, VaultError } from "../domain/errors";
import { newId } from "../domain/ids";
import { nextEffectiveFrom, revisionOf } from "../domain/schedule";
import { z } from "../schema";
import type { VaultFs } from "./fs";
import {
  entityToVaultDocument, parseVaultDocument, serializeVaultDocument,
  vaultDocumentToEntity, type VaultDocument, type VaultDomainEntity,
  type DocumentToEntityContext,
} from "./frontmatter";
import { VaultIndexer, type VaultReadSnapshot } from "./indexer";
import { initializeVault, type VaultManifest } from "./manifest";
import { vaultPathForEntity, VAULT_TYPE_DIRECTORIES } from "./slug";
import { vaultDocumentParser } from "./frontmatter";

export const VAULT_TX_JOURNAL_PATH = ".questlog/staging/tx-journal.json";
export const VAULT_SCHEDULE_REVISIONS_LOG_PATH = ".questlog/ledger/schedule-revisions.jsonl";

export type VaultRepositoryKind = EntityType;

const VAULT_TYPE_BY_KIND: Record<VaultRepositoryKind, string> = {
  task: "task", project: "project", section: "section", tag: "tag",
  character_stat: "stat", habit: "habit", reward: "reward",
};

type VaultFileType = "task" | "project" | "section" | "tag" | "habit" | "reward" | "stat";

const txJournalEntrySchema = z.strictObject({
  path: z.string().min(1).max(512),
  action: z.enum(["write", "delete"]),
  previous_body: z.string().max(2_000_000).nullable(),
  next_body: z.string().max(2_000_000).nullable(),
});

export const txJournalSchema = z.strictObject({
  tx_id: uuidSchema,
  created_at: timestampSchema,
  entries: z.array(txJournalEntrySchema).min(1).max(5_000),
});
export type TxJournal = z.infer<typeof txJournalSchema>;

async function readScheduleRevisionLog(fs: VaultFs, path: string): Promise<ScheduleRevision[]> {
  let text: string;
  try {
    text = await fs.readText(path);
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") return [];
    throw error;
  }
  const rows: ScheduleRevision[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      rows.push(scheduleRevisionSchema.parse(JSON.parse(line) as unknown));
    } catch {
      throw new VaultError("VAULT_ECONOMY_MISMATCH", path);
    }
  }
  return rows;
}

type JournalEntry = z.infer<typeof txJournalEntrySchema>;

async function readTextOrNull(fs: VaultFs, path: string): Promise<string | null> {
  try {
    return await fs.readText(path);
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

async function writeJournal(fs: VaultFs, journal: TxJournal): Promise<void> {
  await fs.writeTextAtomic(VAULT_TX_JOURNAL_PATH, `${JSON.stringify(journal, null, 2)}\n`);
}

/**
 * Rolls a prepared-but-unapplied (or partially applied) transaction forward
 * from the intent journal. Idempotent: applying it twice is a no-op. Returns
 * false when there is no journal. A corrupt journal is VAULT_IO_ERROR and is
 * left untouched for manual inspection.
 */
export async function recoverInterruptedTransaction(fs: VaultFs): Promise<boolean> {
  const raw = await readTextOrNull(fs, VAULT_TX_JOURNAL_PATH);
  if (raw === null) return false;
  let journal: TxJournal;
  try {
    journal = txJournalSchema.parse(JSON.parse(raw));
  } catch {
    throw new VaultError("VAULT_IO_ERROR", VAULT_TX_JOURNAL_PATH);
  }
  for (const entry of journal.entries) {
    if (entry.action === "write") {
      if (entry.next_body !== null) await fs.writeTextAtomic(entry.path, entry.next_body);
    } else {
      await fs.deleteFile(entry.path);
    }
  }
  await fs.deleteFile(VAULT_TX_JOURNAL_PATH);
  return true;
}

type AnyEntity = VaultDomainEntity;

interface VaultCollections {
  task: EntityMap["task"][];
  project: EntityMap["project"][];
  section: EntityMap["section"][];
  tag: EntityMap["tag"][];
  habit: EntityMap["habit"][];
  reward: EntityMap["reward"][];
  character_stat: EntityMap["character_stat"][];
  character: unknown;
  diagnostics: VaultReadSnapshot["diagnostics"];
}

function kindOf(entity: AnyEntity): VaultRepositoryKind {
  if ("status" in entity && "priority" in entity) return "task";
  if ("price_gold" in entity) return "reward";
  if ("shield_enabled" in entity) return "habit";
  if ("key" in entity && "xp_total" in entity && !("gold_balance" in entity)) return "character_stat";
  if ("gold_balance" in entity) throw new VaultError("VAULT_IO_ERROR");
  if ("description" in entity && "color" in entity) return "project";
  if ("project_id" in entity && "sort_key" in entity) return "section";
  return "tag";
}

function sortEntities<T extends { sort_key?: string; id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const leftKey = a.sort_key ?? "";
    const rightKey = b.sort_key ?? "";
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export interface VaultRepositoryOptions {
  deviceId: string;
  now?: () => string;
}

interface StagedEntity {
  kind: VaultRepositoryKind;
  id: string;
  entity: AnyEntity | null; // null = delete (tombstone into trash)
}

export class VaultTransaction {
  private readonly staged = new Map<string, StagedEntity>();
  private readonly stagedAppends = new Map<string, unknown[]>();
  private preparedJournal: TxJournal | null = null;

  constructor(private readonly repo: VaultRepository) {}

  upsert(entity: AnyEntity): this {
    const kind = kindOf(entity);
    this.staged.set(`${kind}:${entity.id}`, { kind, id: entity.id, entity });
    return this;
  }

  /** Stages a create through the same input schemas/defaults as VaultRepository.create. */
  create<K extends VaultRepositoryKind>(kind: K, input: Record<string, unknown>): EntityMap[K] {
    const parsed = createSchemas[kind].parse(input) as Record<string, unknown>;
    const entity = this.repo.buildCreateEntity(kind, parsed);
    this.upsert(entity as AnyEntity);
    return entity;
  }

  /** Stages JSONL appends that become part of the same intent journal. */
  stageAppendJsonl(path: string, row: unknown): this {
    const rows = this.stagedAppends.get(path) ?? [];
    rows.push(row);
    this.stagedAppends.set(path, rows);
    return this;
  }

  delete(kind: VaultRepositoryKind, id: string): this {
    this.staged.set(`${kind}:${id}`, { kind, id, entity: null });
    return this;
  }

  /** Validates, expands protectParent, and writes the intent journal. */
  async prepare(): Promise<TxJournal> {
    this.preparedJournal = await this.repo.prepareTransaction(this.staged, this.stagedAppends);
    return this.preparedJournal;
  }

  /** Applies the prepared journal; on failure rolls back from journal bodies. */
  async apply(): Promise<void> {
    if (!this.preparedJournal) await this.prepare();
    const journal = this.preparedJournal as TxJournal;
    const fs = this.repo.fs;
    const applied: JournalEntry[] = [];
    try {
      for (const entry of journal.entries) {
        if (entry.action === "write") {
          if (entry.next_body !== null) await fs.writeTextAtomic(entry.path, entry.next_body);
        } else {
          await fs.deleteFile(entry.path);
        }
        applied.push(entry);
      }
    } catch (error) {
      // Compensating rollback from the journal's previous bodies. If rollback
      // itself fails the journal is kept so the next open rolls forward.
      let rollbackFailed = false;
      for (const entry of [...applied].reverse()) {
        try {
          if (entry.previous_body === null) await fs.deleteFile(entry.path);
          else await fs.writeTextAtomic(entry.path, entry.previous_body);
        } catch {
          rollbackFailed = true;
        }
      }
      if (!rollbackFailed) await fs.deleteFile(VAULT_TX_JOURNAL_PATH).catch(() => undefined);
      throw error;
    }
    await fs.deleteFile(VAULT_TX_JOURNAL_PATH);
    this.preparedJournal = null;
    // Apply through the indexer by hash (not mtime), so same-millisecond
    // writes on coarse-mtime filesystems still land in the snapshot.
    await this.repo.indexer.handleEvents(journal.entries.map((entry) => ({
      type: entry.action === "write" ? "upsert" as const : "remove" as const,
      path: entry.path,
    })));
    this.repo.invalidateCollectionsCache();
  }

  async commit(): Promise<void> {
    await this.prepare();
    await this.apply();
  }
}

export class VaultRepository {
  readonly indexer: VaultIndexer;
  private collectionsCache: { revision: number; data: VaultCollections } | null = null;

  private constructor(
    readonly fs: VaultFs,
    readonly manifest: VaultManifest,
    readonly workspaceId: string,
    private readonly deviceId: string,
    private readonly now: () => string,
    indexer: VaultIndexer,
  ) {
    this.indexer = indexer;
  }

  static async open(fs: VaultFs, options: VaultRepositoryOptions): Promise<VaultRepository> {
    uuidSchema.parse(options.deviceId);
    const manifest = await initializeVault(fs);
    await recoverInterruptedTransaction(fs);
    const indexer = new VaultIndexer(fs, { parse: (path, text) => vaultDocumentParser(path, text) }, {
      // ADR-036: calendar/*.md and .questlog/{calendar,character}.md/stats use
      // their own codecs; .questlog/trash/ tombstones remain domain entities.
      include: (path) => path.endsWith(".md") && !path.startsWith("calendar/")
        && path !== ".questlog/calendar.md" && path !== ".questlog/character.md"
        && !path.startsWith(".questlog/stats/"),
    });
    await indexer.initialize();
    return new VaultRepository(
      fs, manifest, `local:${manifest.vault_id}`, options.deviceId,
      options.now ?? (() => new Date().toISOString()), indexer,
    );
  }

  get snapshot(): VaultReadSnapshot {
    return this.indexer.getSnapshot();
  }

  async refreshFromDisk(): Promise<void> {
    await this.indexer.rescan();
    this.collectionsCache = null;
  }

  /** @internal Called by VaultTransaction after applying journal entries. */
  invalidateCollectionsCache(): void {
    this.collectionsCache = null;
  }

  collections(): VaultCollections {
    const revision = this.indexer.getSnapshot().revision;
    if (this.collectionsCache?.revision === revision) return this.collectionsCache.data;
    const data =readVaultCollections(this.indexer, this.workspaceId);
    this.collectionsCache = { revision, data };
    return data;
  }

  task(id: string): EntityMap["task"] | undefined {
    return this.collections().task.find((item) => item.id === id);
  }

  begin(): VaultTransaction {
    return new VaultTransaction(this);
  }

  private stamp(): { at: string } {
    return { at: this.now() };
  }

  buildCreateEntity<K extends VaultRepositoryKind>(kind: K, input: Record<string, unknown>): EntityMap[K] {
    const at = this.stamp().at;
    const base = {
      id: newId(), workspace_id: this.workspaceId, created_at: at, updated_at: at,
      deleted_at: null, sync_version: "0", updated_by_device_id: this.deviceId,
    };
    let entity: Record<string, unknown>;
    if (kind === "task" || kind === "habit") {
      const recurrence = (input.recurrence ?? null) as { schedule_revision_id?: string } | null;
      const withRevision = recurrence && !recurrence.schedule_revision_id
        ? { ...recurrence, schedule_revision_id: newId() }
        : recurrence;
      entity = { ...base, ...input, recurrence: withRevision };
    } else if (kind === "character_stat") {
      entity = { ...base, ...input, xp_total: 0 };
    } else {
      entity = { ...base, ...input };
    }
    if (kind === "task") {
      const record = entity as Record<string, unknown>;
      if (typeof record.status !== "string") record.status = "open";
      if (!("completed_at" in record)) record.completed_at = null;
    }
    if (kind === "task" || kind === "section" || kind === "project" || kind === "reward") {
      const record = entity as Record<string, unknown>;
      if (typeof record.sort_key !== "string") record.sort_key = newId();
    }
    if (kind === "task" && (entity as unknown as { recurrence: unknown; scheduled_date: unknown }).recurrence !== null
      && (entity as unknown as { scheduled_date: unknown }).scheduled_date !== null) {
      throw new DomainError("INVALID_ENTITY");
    }
    return entitySchemas[kind].parse(entity) as EntityMap[K];
  }

  async create<K extends VaultRepositoryKind>(kind: K, input: Record<string, unknown>): Promise<EntityMap[K]> {
    const parsedInput = createSchemas[kind].parse(input) as Record<string, unknown>;
    const entity = this.buildCreateEntity(kind, parsedInput);
    const tx = this.begin();
    tx.upsert(entity as AnyEntity);
    await tx.commit();
    return this.require(kind, entity.id) as EntityMap[K];
  }

  async update<K extends VaultRepositoryKind>(kind: K, id: string, patchInput: Record<string, unknown>): Promise<EntityMap[K]> {
    const current = this.require(kind, id) as unknown as Record<string, unknown>;
    if (current.deleted_at) throw new DomainError("DELETED");
    const schema = kind === "habit" ? habitUpdateSchema : updateSchemas[kind];
    const patch = schema.parse(patchInput) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...current, ...patch, updated_at: this.stamp().at, updated_by_device_id: this.deviceId };
    if ((kind === "task" || kind === "habit") && patch.recurrence && typeof patch.recurrence === "object") {
      const rule = patch.recurrence as { dtstart_local: string; tzid: string; rrule: string };
      const previous = (current as { recurrence?: { dtstart_local: string; tzid: string; rrule: string; schedule_revision_id: string } | null }).recurrence ?? null;
      if (previous && previous.dtstart_local === rule.dtstart_local && previous.tzid === rule.tzid && previous.rrule === rule.rrule) {
        merged.recurrence = previous; // unchanged rule keeps its immutable revision
      } else {
        merged.recurrence = { ...rule, schedule_revision_id: newId() };
      }
    }
    if (kind === "task" && merged.recurrence && merged.scheduled_date !== null) merged.scheduled_date = null;
    const parsed = entitySchemas[kind].parse(merged) as AnyEntity;
    const tx = this.begin();
    tx.upsert(parsed);
    await tx.commit();
    return this.require(kind, id) as EntityMap[K];
  }

  async delete(kind: VaultRepositoryKind, id: string): Promise<void> {
    const current = this.require(kind, id) as unknown as Record<string, unknown>;
    if (current.deleted_at) return;
    const tombstone = { ...current, deleted_at: this.stamp().at, updated_at: this.stamp().at, updated_by_device_id: this.deviceId };
    const parsed = entitySchemas[kind].parse(tombstone) as AnyEntity;
    const tx = this.begin();
    tx.upsert(parsed);
    await tx.commit();
  }

  async restore(kind: VaultRepositoryKind, id: string): Promise<void> {
    const current = this.require(kind, id, { includeDeleted: true }) as unknown as Record<string, unknown>;
    if (!current.deleted_at) return;
    const restored: Record<string, unknown> = {
      ...current, deleted_at: null, updated_at: this.stamp().at, updated_by_device_id: this.deviceId,
    };
    // Restoring a task completion pair must stay consistent.
    if (kind === "task" && restored.status === "completed" && !restored.completed_at) {
      restored.completed_at = this.stamp().at;
    }
    const parsed = entitySchemas[kind].parse(restored) as AnyEntity;
    const tx = this.begin();
    tx.upsert(parsed);
    await tx.commit();
  }

  async moveTask(id: string, placement: { project_id: string | null; section_id: string | null; parent_task_id: string | null }, sortKey?: string): Promise<void> {
    const current = this.require("task", id);
    if (current.deleted_at) throw new DomainError("DELETED");
    const tx = this.begin();
    const at = this.stamp().at;
    const moved: EntityMap["task"] = {
      ...current, ...placement, updated_at: at, updated_by_device_id: this.deviceId,
      ...(sortKey ? { sort_key: sortKey } : {}),
    } as EntityMap["task"];
    tx.upsert(moved);
    // Descendants follow the placement root (same project/section).
    const descendants = collectDescendants(this.collections().task, id);
    for (const childId of descendants) {
      const child = this.require("task", childId);
      tx.upsert({
        ...child, project_id: placement.project_id, section_id: placement.section_id,
        updated_at: at, updated_by_device_id: this.deviceId,
      } as AnyEntity);
    }
    await tx.commit();
  }

  async transaction<T>(run: (tx: VaultTransaction) => Promise<T>): Promise<T> {
    const tx = this.begin();
    const result = await run(tx);
    await tx.commit();
    return result;
  }

  private require<K extends VaultRepositoryKind>(kind: K, id: string, options: { includeDeleted?: boolean } = {}): EntityMap[K] {
    const collections = this.collections();
    const list = (collections as unknown as Record<string, unknown[]>)[kind] as EntityMap[K][] | undefined;
    const found = list?.find((item) => item.id === id);
    if (!found || (!options.includeDeleted && (found as unknown as { deleted_at: string | null }).deleted_at !== null)) {
      throw new DomainError("NOT_FOUND");
    }
    return found;
  }

  /** @internal Phase 1 of VaultTransaction: validate + expand + journal. */
  async prepareTransaction(staged: Map<string, StagedEntity>, stagedAppends: Map<string, unknown[]> = new Map()): Promise<TxJournal> {
    const state = this.mergedState(staged);
    validateMergedState(state, staged, this.collections());
    // Recurring tasks/habits own an immutable schedule revision recorded in
    // the append-only ledger journal in the SAME transaction as the entity.
    const stagedRevisionRows = stagedAppends.get(VAULT_SCHEDULE_REVISIONS_LOG_PATH) ?? [];
    const existingRevisions = await readScheduleRevisionLog(this.fs, VAULT_SCHEDULE_REVISIONS_LOG_PATH);
    for (const row of stagedRevisionRows) {
      try { existingRevisions.push(scheduleRevisionSchema.parse(row)); }
      catch { throw new VaultError("VAULT_ECONOMY_MISMATCH", VAULT_SCHEDULE_REVISIONS_LOG_PATH); }
    }
    const revisionIds = new Set(existingRevisions.map((row) => row.id));
    const ownerHasRevision = new Set(existingRevisions.map((row) => `${row.owner_type}:${row.owner_id}`));
    const addedRevisions: ScheduleRevision[] = [];
    for (const change of staged.values()) {
      if (!change.entity || (change.kind !== "task" && change.kind !== "habit")) continue;
      const entity = change.entity as unknown as EntityMap["task"] | EntityMap["habit"];
      if (entity.deleted_at !== null || !entity.recurrence) continue;
      const ownerKey = `${change.kind}:${entity.id}`;
      const recurrence = entity.recurrence;
      if (revisionIds.has(recurrence.schedule_revision_id)) {
        ownerHasRevision.add(ownerKey);
        continue;
      }
      const hasPrior = ownerHasRevision.has(ownerKey);
      const effectiveFrom = hasPrior
        ? nextEffectiveFrom(recurrence.dtstart_local, recurrence.tzid, Date.parse(entity.updated_at))
        : recurrence.dtstart_local;
      const revision = scheduleRevisionSchema.parse(revisionOf(
        change.kind, entity.id, this.workspaceId, recurrence, effectiveFrom, recurrence.schedule_revision_id, entity.updated_at,
      ));
      revisionIds.add(revision.id);
      ownerHasRevision.add(ownerKey);
      addedRevisions.push(revision);
    }
    if (addedRevisions.length > 0) {
      stagedAppends.set(VAULT_SCHEDULE_REVISIONS_LOG_PATH, [...stagedRevisionRows, ...addedRevisions]);
    }
    const entries: JournalEntry[] = [];
    const snapshot = this.indexer.getSnapshot();
    const pathById = new Map<string, string>();
    for (const [path, document] of snapshot.documents) pathById.set(document.entityId ?? "", path);
    for (const stagedEntity of staged.values()) {
      const { kind, id } = stagedEntity;
      const entity = state.byKindAndId.get(`${kind}:${id}`) as AnyEntity | undefined;
      if (!entity) throw new DomainError("NOT_FOUND");
      const fileType = VAULT_TYPE_BY_KIND[kind] as VaultFileType;
      const existingPath = pathById.get(id);
      const isDeleted = (entity as { deleted_at: string | null }).deleted_at !== null;
      const tagTitles = kind === "task" || kind === "habit"
        ? titlesForIds((entity as unknown as { tag_ids: string[] }).tag_ids, this.collections().tag)
        : undefined;
      const document = entityToVaultDocument(entity, { tagTitles });
      const text = serializeVaultDocument(document);
      let targetPath: string;
      if (isDeleted) {
        const base = existingPath ? basename(existingPath) : vaultPathForEntity(fileType, entity as never);
        targetPath = `.questlog/trash/${VAULT_TYPE_DIRECTORIES[fileType]}/${base}`;
      } else if (existingPath && !existingPath.startsWith(".questlog/trash/")) {
        targetPath = existingPath; // updates keep their path (rename-safe)
      } else {
        targetPath = vaultPathForEntity(fileType, entity as never);
      }
      if (existingPath && existingPath !== targetPath) {
        entries.push({ path: existingPath, action: "delete", previous_body: await readTextOrNull(this.fs, existingPath), next_body: null });
      }
      entries.push({
        path: targetPath,
        action: "write",
        previous_body: existingPath === targetPath ? await readTextOrNull(this.fs, targetPath) : await readTextOrNull(this.fs, targetPath),
        next_body: text,
      });
    }
    for (const [path, rows] of stagedAppends) {
      const previous = await readTextOrNull(this.fs, path);
      const prefix = previous === null || previous === "" || previous.endsWith("\n") ? (previous ?? "") : `${previous}\n`;
      entries.push({
        path,
        action: "write",
        previous_body: previous,
        next_body: `${prefix}${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
      });
    }
    const journal: TxJournal = txJournalSchema.parse({
      tx_id: newId(), created_at: this.stamp().at, entries,
    });
    await writeJournal(this.fs, journal);
    return journal;
  }

  private mergedState(staged: Map<string, StagedEntity>): MergedState {
    const collections = this.collections();
    const byKindAndId = new Map<string, AnyEntity>();
    const addAll = (kind: VaultRepositoryKind, items: unknown[]) => {
      for (const item of items) byKindAndId.set(`${kind}:${(item as { id: string }).id}`, item as AnyEntity);
    };
    addAll("task", collections.task); addAll("project", collections.project); addAll("section", collections.section);
    addAll("tag", collections.tag); addAll("habit", collections.habit); addAll("reward", collections.reward);
    addAll("character_stat", collections.character_stat);
    for (const change of staged.values()) {
      if (change.entity) byKindAndId.set(`${change.kind}:${change.id}`, change.entity);
    }
    // protectParent expansion before validation (parents may be staged creates).
    for (const change of staged.values()) {
      if (change.kind === "task" && change.entity) {
        const task = change.entity as EntityMap["task"];
        if (task.parent_task_id && !task.deleted_at) {
          const parent = byKindAndId.get(`task:${task.parent_task_id}`) as EntityMap["task"] | undefined;
          if (parent && parent.reward_mode !== "none" && !parent.deleted_at) {
            const guarded = { ...parent, reward_mode: "none" as const, updated_at: this.stamp().at, updated_by_device_id: this.deviceId };
            staged.set(`task:${parent.id}`, { kind: "task", id: parent.id, entity: guarded });
          }
        }
      }
    }
    for (const change of staged.values()) {
      if (change.entity) byKindAndId.set(`${change.kind}:${change.id}`, change.entity);
    }
    return { byKindAndId, staged };
  }

  async refresh(): Promise<void> {
    await this.refreshFromDisk();
  }
}

interface MergedState {
  byKindAndId: Map<string, AnyEntity>;
  staged: Map<string, StagedEntity>;
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

function titlesForIds(ids: string[], tags: EntityMap["tag"][]): string[] {
  const byId = new Map(tags.map((tag) => [tag.id, tag.title]));
  return ids.map((id) => byId.get(id) ?? id);
}

function collectDescendants(tasks: EntityMap["task"][], rootId: string): string[] {
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.parent_task_id) {
      const list = children.get(task.parent_task_id) ?? [];
      list.push(task.id);
      children.set(task.parent_task_id, list);
    }
  }
  const result: string[] = [];
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of children.get(current) ?? []) {
      result.push(child);
      queue.push(child);
    }
  }
  return result;
}

function getEntity(state: MergedState, kind: VaultRepositoryKind, id: string): AnyEntity | undefined {
  return state.byKindAndId.get(`${kind}:${id}`);
}

function requireAlive(state: MergedState, kind: VaultRepositoryKind, id: string): AnyEntity {
  const entity = getEntity(state, kind, id);
  if (!entity || (entity as { deleted_at: string | null }).deleted_at !== null) throw new DomainError("INVALID_REFERENCE");
  return entity;
}

function validateMergedState(state: MergedState, staged: Map<string, StagedEntity>, before: VaultCollections): void {
  // Parse every staged entity with its domain schema first.
  for (const change of staged.values()) {
    if (change.entity) entitySchemas[change.kind].parse(change.entity);
  }
  // Deletes: still-deleted entities referenced anywhere (including
  // tombstones, mirroring the Dexie policy) cannot be deleted. A delete is a
  // staged tombstone upsert in this repository; detect via deleted_at flip.
  for (const change of staged.values()) {
    if (!change.entity) continue;
    const entity = change.entity as unknown as { deleted_at: string | null };
    if (entity.deleted_at === null) continue;
    const previous = (before as unknown as Record<string, unknown[]>)[change.kind] as Array<{ id: string; deleted_at: string | null }> | undefined;
    const wasAlive = previous?.find((item) => item.id === change.id)?.deleted_at === null;
    if (!wasAlive) continue;
    if (hasReferences(state, change.kind, change.id)) throw new DomainError("HAS_REFERENCES");
  }

  for (const change of staged.values()) {
    if (!change.entity) continue;
    const entity = change.entity as unknown as Record<string, unknown>;
    if (entity.deleted_at !== null) continue;
    if (change.kind === "task") validateTask(state, entity as unknown as EntityMap["task"]);
    if (change.kind === "habit") validateHabit(state, entity as unknown as EntityMap["habit"]);
    if (change.kind === "section") {
      requireAlive(state, "project", (entity as EntityMap["section"]).project_id);
    }
    const defaultStat = entity.default_stat_id as string | null | undefined;
    if (typeof defaultStat === "string") requireAlive(state, "character_stat", defaultStat);
    const statId = entity.stat_id as string | null | undefined;
    if (typeof statId === "string") requireAlive(state, "character_stat", statId);
    const tagIds = entity.tag_ids as string[] | undefined;
    if (tagIds) for (const tagId of tagIds) requireAlive(state, "tag", tagId);
  }
}

function validateTask(state: MergedState, task: EntityMap["task"]): void {
  if (task.project_id !== null) {
    const project = requireAlive(state, "project", task.project_id) as unknown as EntityMap["project"];
    if (project.archived_at !== null) throw new DomainError("ARCHIVED");
  }
  if (task.section_id !== null) {
    const section = requireAlive(state, "section", task.section_id) as unknown as EntityMap["section"];
    if (section.project_id !== task.project_id) throw new DomainError("INVALID_REFERENCE");
  }
  if (task.parent_task_id !== null) {
    const parent = requireAlive(state, "task", task.parent_task_id) as unknown as EntityMap["task"];
    if (parent.project_id !== task.project_id) throw new DomainError("INVALID_REFERENCE");
  }
  // Depth & cycle over the merged parent chain.
  let cursor: EntityMap["task"] | undefined = task;
  const seen = new Set<string>();
  let depth = 0;
  while (cursor) {
    if (seen.has(cursor.id)) throw new DomainError("CYCLE");
    seen.add(cursor.id);
    depth += 1;
    if (depth > 3) throw new DomainError("MAX_DEPTH");
    const parentId: string | null = cursor.parent_task_id;
    if (parentId === null) break;
    cursor = getEntity(state, "task", parentId) as EntityMap["task"] | undefined;
    if (!cursor) throw new DomainError("INVALID_REFERENCE");
  }
}

function validateHabit(state: MergedState, habit: EntityMap["habit"]): void {
  if (habit.project_id !== null) {
    const project = requireAlive(state, "project", habit.project_id) as unknown as EntityMap["project"];
    if (project.archived_at !== null) throw new DomainError("ARCHIVED");
  }
}

function hasReferences(state: MergedState, kind: VaultRepositoryKind, id: string): boolean {
  for (const entity of state.byKindAndId.values()) {
    const record = entity as unknown as Record<string, unknown>;
    if (kind === "project") {
      if (record.project_id === id) return true;
    }
    if (kind === "section" && record.section_id === id) return true;
    if (kind === "task" && record.parent_task_id === id) return true;
    if (kind === "character_stat" && (record.stat_id === id || record.default_stat_id === id)) return true;
    if (kind === "tag" && Array.isArray(record.tag_ids) && record.tag_ids.includes(id)) return true;
  }
  return false;
}

export function readVaultCollections(indexer: VaultIndexer, workspaceId: string): VaultCollections {
  const context: DocumentToEntityContext = { workspaceId, syncVersion: "0" };
  const byKind: Record<string, AnyEntity[]> = {
    task: [], project: [], section: [], tag: [], habit: [], reward: [], character_stat: [],
  };
  let character: unknown = null;
  for (const document of indexer.getSnapshot().documents.values()) {
    const parsed = document.data as VaultDocument | undefined;
    if (!parsed || typeof parsed !== "object" || !("frontmatter" in parsed)) continue;
    const entity = vaultDocumentToEntity(parsed, context);
    if (parsed.frontmatter.type === "character") {
      character = entity;
      continue;
    }
    const kind = kindOf(entity);
    byKind[kind]?.push(entity);
  }
  return {
    task: sortEntities(byKind.task as EntityMap["task"][]),
    project: sortEntities(byKind.project as EntityMap["project"][]),
    section: sortEntities(byKind.section as EntityMap["section"][]),
    tag: byKind.tag as EntityMap["tag"][],
    habit: sortEntities(byKind.habit as EntityMap["habit"][]),
    reward: sortEntities(byKind.reward as EntityMap["reward"][]),
    character_stat: sortEntities(byKind.character_stat as EntityMap["character_stat"][]),
    character,
    diagnostics: indexer.getSnapshot().diagnostics,
  };
}

export { parseVaultDocument };

export interface VaultSnapshotEntities {
  tasks: EntityMap["task"][];
  projects: EntityMap["project"][];
  sections: EntityMap["section"][];
  tags: EntityMap["tag"][];
  habits: EntityMap["habit"][];
  rewards: EntityMap["reward"][];
  stats: EntityMap["character_stat"][];
  character: unknown;
  diagnostics: VaultReadSnapshot["diagnostics"];
}

/**
 * Projects an indexer snapshot into typed entity collections (the additive
 * read-workspace surface of atom 5.2.02; lives here so the Dexie reader —
 * and the app bundle — does not pull the YAML codec in until the storage
 * switch).
 */
export function vaultSnapshotToEntities(snapshot: VaultReadSnapshot, workspaceId: string): VaultSnapshotEntities {
  const context: DocumentToEntityContext = { workspaceId, syncVersion: "0" };
  const byKind: Record<string, AnyEntity[]> = {
    task: [], project: [], section: [], tag: [], habit: [], reward: [], character_stat: [],
  };
  let character: unknown = null;
  for (const document of snapshot.documents.values()) {
    const parsed = document.data as VaultDocument | undefined;
    if (!parsed || typeof parsed !== "object" || !("frontmatter" in parsed)) continue;
    const entity = vaultDocumentToEntity(parsed, context);
    if (parsed.frontmatter.type === "character") { character = entity; continue; }
    byKind[kindOf(entity)]?.push(entity);
  }
  return {
    tasks: sortEntities(byKind.task as EntityMap["task"][]),
    projects: sortEntities(byKind.project as EntityMap["project"][]),
    sections: sortEntities(byKind.section as EntityMap["section"][]),
    tags: byKind.tag as EntityMap["tag"][],
    habits: sortEntities(byKind.habit as EntityMap["habit"][]),
    rewards: sortEntities(byKind.reward as EntityMap["reward"][]),
    stats: sortEntities(byKind.character_stat as EntityMap["character_stat"][]),
    character,
    diagnostics: snapshot.diagnostics,
  };
}
