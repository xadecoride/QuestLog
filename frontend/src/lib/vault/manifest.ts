import { timestampSchema, uuidSchema } from "../domain/contracts";
import { DomainError, VaultError } from "../domain/errors";
import { newId } from "../domain/ids";
import { z } from "../schema";
import type { VaultFs } from "./fs";

// `.questlog/vault.json` is the only durable descriptor of a vault. It never
// contains secrets, task text or economy values; those live in `.md`/`.jsonl`.
export const VAULT_MANIFEST_PATH = ".questlog/vault.json";
export const VAULT_GITIGNORE_PATH = ".gitignore";
export const VAULT_FORMAT_VERSION = 1;
export const VAULT_FORMULA_VERSION = "rpg-v1";

/** Local staging and atomic-write scratch space must never reach Git. */
export const VAULT_GITIGNORE_ENTRIES = [".questlog/staging/", ".questlog/tmp/"] as const;

/** Flat per-type entity directories (see docs/VAULT_ARCHITECTURE_AND_PLAN.md §2.1). */
export const VAULT_ENTITY_DIRECTORIES = [
  "tasks", "projects", "sections", "tags", "habits", "rewards", "stats",
] as const;

export const VAULT_SYSTEM_DIRECTORIES = [
  ".questlog", ".questlog/ledger", ".questlog/staging", ".questlog/tmp", ".questlog/trash",
  ".questlog/trash/tasks", ".questlog/trash/projects", ".questlog/trash/sections",
  ".questlog/trash/tags", ".questlog/trash/habits", ".questlog/trash/rewards", ".questlog/trash/stats",
] as const;

export const vaultAuthorityModeSchema = z.enum(["remote_synced", "local_git"]);
export type VaultAuthorityMode = z.infer<typeof vaultAuthorityModeSchema>;

export const vaultManifestSchema = z.strictObject({
  vault_format: z.literal(VAULT_FORMAT_VERSION),
  vault_id: uuidSchema,
  authority_mode: vaultAuthorityModeSchema,
  formula_version: z.literal(VAULT_FORMULA_VERSION),
  confirmed_head_oid: z.string().regex(/^[0-9a-f]{4,64}$/).nullable(),
  created_at: timestampSchema,
  updated_at: timestampSchema,
});
export type VaultManifest = z.infer<typeof vaultManifestSchema>;

export interface InitializeVaultOptions {
  vaultId?: string;
  authorityMode?: VaultAuthorityMode;
  /** ISO timestamp injection for deterministic tests. */
  now?: string;
}

async function readOptionalText(fs: VaultFs, path: string): Promise<string | null> {
  try {
    return await fs.readText(path);
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

/**
 * Reads and validates the manifest. A missing manifest means "no vault yet"
 * (`null`). Any unsupported format or malformed document is a hard
 * VAULT_SCHEMA_UNSUPPORTED: files are never repaired, migrated or rewritten on
 * read, so a future format cannot be downgraded silently.
 */
export async function readVaultManifest(fs: VaultFs): Promise<VaultManifest | null> {
  const raw = await readOptionalText(fs, VAULT_MANIFEST_PATH);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VaultError("VAULT_SCHEMA_UNSUPPORTED", VAULT_MANIFEST_PATH);
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const format = (parsed as { vault_format?: unknown }).vault_format;
    if (typeof format === "number" && format !== VAULT_FORMAT_VERSION) {
      throw new VaultError("VAULT_SCHEMA_UNSUPPORTED", VAULT_MANIFEST_PATH);
    }
    if (typeof format === "string" && format !== String(VAULT_FORMAT_VERSION)) {
      throw new VaultError("VAULT_SCHEMA_UNSUPPORTED", VAULT_MANIFEST_PATH);
    }
  }
  const manifest = vaultManifestSchema.safeParse(parsed);
  if (!manifest.success) throw new VaultError("VAULT_SCHEMA_UNSUPPORTED", VAULT_MANIFEST_PATH);
  return manifest.data;
}

/** Opens an existing vault; an absent manifest is VAULT_NOT_OPEN. */
export async function openVault(fs: VaultFs): Promise<VaultManifest> {
  const manifest = await readVaultManifest(fs);
  if (!manifest) throw new VaultError("VAULT_NOT_OPEN");
  return manifest;
}

/**
 * Writes the manifest with a fixed key order and a trailing LF, so routine
 * saves from QuestLog never produce noisy Git diffs. Validation happens before
 * any bytes are written.
 */
export async function writeVaultManifest(fs: VaultFs, input: VaultManifest): Promise<void> {
  const manifest = vaultManifestSchema.parse(input);
  const serialized = JSON.stringify({
    vault_format: manifest.vault_format,
    vault_id: manifest.vault_id,
    authority_mode: manifest.authority_mode,
    formula_version: manifest.formula_version,
    confirmed_head_oid: manifest.confirmed_head_oid,
    created_at: manifest.created_at,
    updated_at: manifest.updated_at,
  }, null, 2);
  await fs.writeTextAtomic(VAULT_MANIFEST_PATH, `${serialized}\n`);
}

/**
 * Guarantees that `.gitignore` excludes the local staging/scratch directories.
 * Existing user entries are preserved; the required lines are only appended
 * when missing. Init is idempotent and never rewrites an identical file.
 */
export async function ensureVaultGitignore(fs: VaultFs): Promise<void> {
  const existing = await readOptionalText(fs, VAULT_GITIGNORE_PATH);
  if (existing === null) {
    await fs.writeTextAtomic(VAULT_GITIGNORE_PATH, `${VAULT_GITIGNORE_ENTRIES.join("\n")}\n`);
    return;
  }
  const present = new Set(existing.split("\n").map((line) => line.trim()));
  const missing = VAULT_GITIGNORE_ENTRIES.filter((entry) => !present.has(entry));
  if (missing.length === 0) return;
  const base = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  await fs.writeTextAtomic(VAULT_GITIGNORE_PATH, `${base}${missing.join("\n")}\n`);
}

/**
 * Initializes an empty vault (manifest + .gitignore) or returns the existing
 * supported manifest. An unsupported `vault_format` is rejected before any
 * file is modified, including `.gitignore`.
 *
 * `local_git` is the default authority mode for a fresh single-device vault;
 * `remote_synced` is selected explicitly when a Git remote is configured.
 */
export async function initializeVault(fs: VaultFs, options: InitializeVaultOptions = {}): Promise<VaultManifest> {
  const existing = await readVaultManifest(fs);
  if (existing) {
    await ensureVaultGitignore(fs);
    return existing;
  }
  const now = options.now ?? new Date().toISOString();
  const manifest = vaultManifestSchema.parse({
    vault_format: VAULT_FORMAT_VERSION,
    vault_id: options.vaultId ?? newId(),
    authority_mode: options.authorityMode ?? "local_git",
    formula_version: VAULT_FORMULA_VERSION,
    confirmed_head_oid: null,
    created_at: now,
    updated_at: now,
  });
  // The ignore rules are written before the manifest: a crash in between
  // leaves a safe partial init (no staging can be committed), and a retry
  // completes it. The manifest is validated before either write.
  await ensureVaultGitignore(fs);
  await writeVaultManifest(fs, manifest);
  return manifest;
}
