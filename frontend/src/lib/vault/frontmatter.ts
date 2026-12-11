import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { EntityMap } from "../domain/contracts";

type Task = EntityMap["task"];
type Project = EntityMap["project"];
type Section = EntityMap["section"];
type Tag = EntityMap["tag"];
type Habit = EntityMap["habit"];
type Reward = EntityMap["reward"];
type CharacterStat = EntityMap["character_stat"];
import type { Character } from "../domain/economy";
import { DomainError, VaultError } from "../domain/errors";
import { normalizeVaultText } from "./fs";
import {
  KNOWN_FRONTMATTER_KEYS, VAULT_ENTITY_TYPES, VAULT_FRONTMATTER_KEY_ORDER,
  vaultFrontmatterSchema,
  type VaultEntityType, type VaultFrontmatter,
} from "./schema";

// Deterministic `.md` document codec (atom 5.2.01):
//
//   ---\n<YAML frontmatter>\n---\n<body verbatim>
//
// Known keys serialize in the fixed per-type order of
// `VAULT_FRONTMATTER_KEY_ORDER`; unknown Obsidian keys are carried in
// `extra_frontmatter` (sorted ASCII after the known keys) and are never
// dropped or reordered into the strict schema. The body is the entity
// description verbatim (no synthetic heading), so round-trips are exact.

export interface VaultDocument {
  frontmatter: VaultFrontmatter;
  body: string;
  extra_frontmatter: Record<string, unknown>;
}

export type VaultDomainEntity = Task | Project | Section | Tag | Habit | Reward | CharacterStat | Character;

export interface EntityToDocumentOptions {
  /** Human-readable tag titles mirroring `tag_ids` into `tags`. */
  tagTitles?: string[];
  extraFrontmatter?: Record<string, unknown>;
}

export interface DocumentToEntityContext {
  workspaceId: string;
  syncVersion?: string;
}

const CONFLICT_MARKER_LINE = /^(<{7}|={7}|>{7})(\s.*)?$/;

export function hasConflictMarkers(text: string): boolean {
  return normalizeVaultText(text).split("\n").some((line) => CONFLICT_MARKER_LINE.test(line));
}

function invalidFrontmatter(path?: string): VaultError {
  return new VaultError("VAULT_INVALID_FRONTMATTER", path);
}

function splitDocument(text: string, path?: string): { yamlText: string; body: string } {
  const normalized = normalizeVaultText(text);
  if (hasConflictMarkers(normalized)) throw new VaultError("VAULT_CONFLICT_MARKERS", path);
  if (!normalized.startsWith("---\n")) throw invalidFrontmatter(path);
  const closingIndex = normalized.indexOf("\n---\n", 4);
  if (closingIndex === -1) {
    // A document that ends right after the closing delimiter has an empty body.
    if (normalized.endsWith("\n---")) return { yamlText: normalized.slice(4, -3), body: "" };
    if (normalized.trimEnd().endsWith("---")) {
      const trimmed = normalized.trimEnd();
      return { yamlText: trimmed.slice(4, trimmed.length - 3), body: "" };
    }
    throw invalidFrontmatter(path);
  }
  return {
    yamlText: normalized.slice(4, closingIndex + 1),
    body: normalized.slice(closingIndex + 5),
  };
}

function separateExtra(
  type: VaultEntityType,
  raw: Record<string, unknown>,
): { known: Record<string, unknown>; extra: Record<string, unknown> } {
  const knownKeys = KNOWN_FRONTMATTER_KEYS[type];
  const known: Record<string, unknown> = {};
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (knownKeys.has(key)) known[key] = value;
    else extra[key] = value;
  }
  return { known, extra };
}

function assertPlainRecord(value: unknown, path?: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidFrontmatter(path);
  return value as Record<string, unknown>;
}

/** Parses one entity `.md` file. Throws VaultError codes, never repairs. */
export function parseVaultDocument(text: string, path?: string): VaultDocument {
  const { yamlText, body } = splitDocument(text, path);
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch {
    throw invalidFrontmatter(path);
  }
  const raw = assertPlainRecord(parsed, path);
  const typeValue = raw.type;
  if (typeof typeValue !== "string" || !(VAULT_ENTITY_TYPES as readonly string[]).includes(typeValue)) {
    throw invalidFrontmatter(path);
  }
  const type = typeValue as VaultEntityType;
  if (raw.ql_schema !== 1) throw invalidFrontmatter(path);
  const { known, extra } = separateExtra(type, raw);
  const result = vaultFrontmatterSchema.safeParse(known);
  if (!result.success) throw invalidFrontmatter(path);
  return { frontmatter: result.data, body, extra_frontmatter: extra };
}

/** Adapter from the 5.1.04 indexer parser contract to this codec. */
export function vaultDocumentParser(path: string, text: string): { entityId: string | null; data: VaultDocument } {
  const document = parseVaultDocument(text, path);
  return { entityId: document.frontmatter.id, data: document };
}

function orderedFrontmatter(frontmatter: VaultFrontmatter): Record<string, unknown> {
  const order = VAULT_FRONTMATTER_KEY_ORDER[frontmatter.type];
  const source = frontmatter as unknown as Record<string, unknown>;
  const ordered: Record<string, unknown> = {};
  for (const key of order) {
    if (!(key in source)) throw invalidFrontmatter();
    ordered[key] = source[key];
  }
  return ordered;
}

export function serializeVaultDocument(document: VaultDocument): string {
  const frontmatter = vaultFrontmatterSchema.parse(document.frontmatter);
  const merged: Record<string, unknown> = { ...orderedFrontmatter(frontmatter) };
  const extraKeys = Object.keys(document.extra_frontmatter).sort();
  for (const key of extraKeys) merged[key] = document.extra_frontmatter[key];
  const yamlText = stringifyYaml(merged, { lineWidth: 0, sortMapEntries: false });
  return `---\n${yamlText}---\n${document.body}`;
}

function baseOf(entity: Task | Project | Section | Tag | Habit | Reward | CharacterStat | Character): Record<string, unknown> {
  return {
    ql_schema: 1,
    id: entity.id,
    created_at: entity.created_at,
    updated_at: entity.updated_at,
    deleted_at: entity.deleted_at,
    updated_by_device_id: entity.updated_by_device_id,
  };
}

/**
 * Maps a domain entity to its vault document. `workspace_id`/`sync_version`
 * are not written (derived on read); descriptions become the body verbatim;
 * `tags` mirror is filled from `tagTitles` (canonical order = tag_ids order).
 */
export function entityToVaultDocument(entity: VaultDomainEntity, options: EntityToDocumentOptions = {}): VaultDocument {
  const tagTitles = options.tagTitles ?? [];
  let frontmatter: VaultFrontmatter;
  let body = "";
  if ("status" in entity && "priority" in entity) {
    const task = entity as Task;
    frontmatter = {
      ...baseOf(task), type: "task", title: task.title, status: task.status,
      priority: task.priority, difficulty: task.difficulty, project_id: task.project_id,
      section_id: task.section_id, parent_task_id: task.parent_task_id, sort_key: task.sort_key,
      scheduled_date: task.scheduled_date, due_date: task.due_date, due_at: task.due_at,
      timezone: task.timezone, completed_at: task.completed_at, stat_id: task.stat_id,
      reward_mode: task.reward_mode, recurrence: task.recurrence,
      tag_ids: task.tag_ids, tags: [...tagTitles],
    } as VaultFrontmatter;
    body = task.description_md;
  } else if ("price_gold" in entity) {
    const reward = entity as Reward;
    frontmatter = {
      ...baseOf(reward), type: "reward", title: reward.title, price_gold: reward.price_gold,
      kind: reward.kind, icon: reward.icon, sort_key: reward.sort_key, enabled: reward.enabled,
    } as VaultFrontmatter;
    body = reward.description;
  } else if ("recurrence" in entity && "shield_enabled" in entity) {
    const habit = entity as Habit;
    frontmatter = {
      ...baseOf(habit), type: "habit", project_id: habit.project_id, title: habit.title,
      tag_ids: habit.tag_ids, tags: [...tagTitles], stat_id: habit.stat_id,
      difficulty: habit.difficulty, recurrence: habit.recurrence, active_from: habit.active_from,
      archived_at: habit.archived_at, shield_enabled: habit.shield_enabled,
    } as VaultFrontmatter;
    body = habit.description_md;
  } else if ("key" in entity && "xp_total" in entity && !("gold_balance" in entity)) {
    const stat = entity as CharacterStat;
    frontmatter = {
      ...baseOf(stat), type: "stat", key: stat.key, title: stat.title, icon: stat.icon,
      color: stat.color, sort_key: stat.sort_key, xp_total: stat.xp_total,
    } as VaultFrontmatter;
  } else if ("gold_balance" in entity) {
    const character = entity as Character;
    frontmatter = {
      ...baseOf(character), type: "character", display_name: character.display_name,
      xp_total: character.xp_total, gold_balance: character.gold_balance,
    } as VaultFrontmatter;
  } else if ("description" in entity && "color" in entity) {
    const project = entity as Project;
    frontmatter = {
      ...baseOf(project), type: "project", title: project.title, color: project.color,
      icon: project.icon, sort_key: project.sort_key, default_stat_id: project.default_stat_id,
      archived_at: project.archived_at,
    } as VaultFrontmatter;
    body = project.description;
  } else if ("project_id" in entity && "sort_key" in entity) {
    const section = entity as Section;
    frontmatter = {
      ...baseOf(section), type: "section", project_id: section.project_id,
      title: section.title, sort_key: section.sort_key,
    } as VaultFrontmatter;
  } else {
    const tag = entity as Tag;
    frontmatter = {
      ...baseOf(tag), type: "tag", title: tag.title, color: tag.color,
      default_stat_id: tag.default_stat_id,
    } as VaultFrontmatter;
  }
  const validated = vaultFrontmatterSchema.parse(frontmatter);
  return { frontmatter: validated, body, extra_frontmatter: { ...(options.extraFrontmatter ?? {}) } };
}

/**
 * Maps a vault document back to the domain entity. `workspace_id` comes from
 * the manifest context and `sync_version` from the index (default `"0"`);
 * `tag_ids` is canonical — the `tags` mirror is reconciled separately by
 * `reconcileTagMirror` in the repository (5.2.02) where titles resolve to ids.
 */
export function vaultDocumentToEntity(document: VaultDocument, context: DocumentToEntityContext): VaultDomainEntity {
  const frontmatter = vaultFrontmatterSchema.parse(document.frontmatter);
  const base = {
    id: frontmatter.id,
    workspace_id: context.workspaceId,
    created_at: frontmatter.created_at,
    updated_at: frontmatter.updated_at,
    deleted_at: frontmatter.deleted_at,
    sync_version: context.syncVersion ?? "0",
    updated_by_device_id: frontmatter.updated_by_device_id,
  };
  switch (frontmatter.type) {
    case "task":
      return {
        ...base, title: frontmatter.title, description_md: document.body,
        project_id: frontmatter.project_id, section_id: frontmatter.section_id,
        parent_task_id: frontmatter.parent_task_id, status: frontmatter.status,
        priority: frontmatter.priority, difficulty: frontmatter.difficulty,
        tag_ids: frontmatter.tag_ids, stat_id: frontmatter.stat_id, sort_key: frontmatter.sort_key,
        scheduled_date: frontmatter.scheduled_date, due_date: frontmatter.due_date,
        due_at: frontmatter.due_at, timezone: frontmatter.timezone,
        completed_at: frontmatter.completed_at, recurrence: frontmatter.recurrence,
        reward_mode: frontmatter.reward_mode,
      } satisfies Task;
    case "project":
      return {
        ...base, title: frontmatter.title, description: document.body, color: frontmatter.color,
        icon: frontmatter.icon, sort_key: frontmatter.sort_key,
        default_stat_id: frontmatter.default_stat_id, archived_at: frontmatter.archived_at,
      } satisfies Project;
    case "section":
      return {
        ...base, project_id: frontmatter.project_id, title: frontmatter.title, sort_key: frontmatter.sort_key,
      } satisfies Section;
    case "tag":
      return {
        ...base, title: frontmatter.title, color: frontmatter.color, default_stat_id: frontmatter.default_stat_id,
      } satisfies Tag;
    case "habit":
      return {
        ...base, project_id: frontmatter.project_id, title: frontmatter.title,
        description_md: document.body, tag_ids: frontmatter.tag_ids, stat_id: frontmatter.stat_id,
        difficulty: frontmatter.difficulty, recurrence: frontmatter.recurrence,
        active_from: frontmatter.active_from, archived_at: frontmatter.archived_at,
        shield_enabled: frontmatter.shield_enabled,
      } satisfies Habit;
    case "reward":
      return {
        ...base, title: frontmatter.title, description: document.body,
        price_gold: frontmatter.price_gold, kind: frontmatter.kind, icon: frontmatter.icon,
        sort_key: frontmatter.sort_key, enabled: frontmatter.enabled,
      } satisfies Reward;
    case "stat":
      return {
        ...base, key: frontmatter.key, title: frontmatter.title, icon: frontmatter.icon,
        color: frontmatter.color, sort_key: frontmatter.sort_key, xp_total: frontmatter.xp_total,
      } satisfies CharacterStat;
    case "character":
      return {
        ...base, deleted_at: null, display_name: frontmatter.display_name,
        xp_total: frontmatter.xp_total, gold_balance: frontmatter.gold_balance,
      } satisfies Character;
  }
}

export interface TagMirrorReconciliation {
  tagIds: string[];
  tags: string[];
  unresolvedTitles: string[];
}

/**
 * Bilateral tag mirror sync: resolves human titles (case-insensitive) to
 * existing tag ids. Unknown titles never invent ids; `tag_ids` order follows
 * the resolved `tags` order. Canonical `tag_ids` win when `tags` is absent.
 */
export function reconcileTagMirror(input: {
  tagIds?: string[];
  tags?: string[];
  availableTags: Array<{ id: string; title: string }>;
}): TagMirrorReconciliation {
  const byTitle = new Map(input.availableTags.map((tag) => [tag.title.trim().toLowerCase(), tag]));
  const tagIds: string[] = [];
  const tags: string[] = [];
  const unresolvedTitles: string[] = [];
  if (input.tags === undefined) {
    const byId = new Map(input.availableTags.map((tag) => [tag.id, tag]));
    for (const id of input.tagIds ?? []) {
      const tag = byId.get(id);
      if (tag) { tagIds.push(id); tags.push(tag.title); }
      else unresolvedTitles.push(id);
    }
    return { tagIds, tags, unresolvedTitles };
  }
  for (const rawTitle of input.tags) {
    const title = rawTitle.trim();
    if (title.length === 0) continue;
    const tag = byTitle.get(title.toLowerCase());
    if (!tag) { unresolvedTitles.push(title); continue; }
    if (!tagIds.includes(tag.id)) { tagIds.push(tag.id); tags.push(tag.title); }
  }
  return { tagIds, tags, unresolvedTitles };
}

/** Convenience for the 5.1.04 indexer: parse without entity context. */
export function parseVaultDocumentForIndexer(text: string, path?: string): VaultDocument {
  try {
    return parseVaultDocument(text, path);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw invalidFrontmatter(path);
  }
}
