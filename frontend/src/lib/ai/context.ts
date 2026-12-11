import type { VaultRepository } from "../vault/repository";
import { vaultSnapshotToEntities } from "../vault/repository";
import { buildAiContext, type AiContext } from "./prompt";

// Vault-backed AI context source (atom 6.2.01). The BYOK contracts are
// frozen: this module only changes WHERE the read-only snapshot comes from
// (VaultRepository collections instead of Dexie rows). `buildAiContext`
// keeps its exact signature, filtering and limits; settings, keys, consent,
// transport and CSP are untouched.

export interface VaultAiContextOptions {
  now: Date | string;
  timezone: string;
  locale: string;
}

/** Builds the minimal AI context from the current VaultRepository snapshot. */
export function buildAiContextFromVault(repo: VaultRepository, options: VaultAiContextOptions): AiContext {
  const collections = repo.collections();
  return buildAiContext({
    now: options.now,
    timezone: options.timezone,
    locale: options.locale,
    projects: collections.project,
    sections: collections.section,
    tags: collections.tag,
  });
}

/**
 * Builds the minimal AI context from a raw indexer snapshot (no repository
 * instance needed, e.g. during startup before commands are wired).
 */
export function buildAiContextFromSnapshot(
  snapshot: Parameters<typeof vaultSnapshotToEntities>[0],
  workspaceId: string,
  options: VaultAiContextOptions,
): AiContext {
  const entities = vaultSnapshotToEntities(snapshot, workspaceId);
  return buildAiContext({
    now: options.now,
    timezone: options.timezone,
    locale: options.locale,
    projects: entities.projects,
    sections: entities.sections,
    tags: entities.tags,
  });
}
