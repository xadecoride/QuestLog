// Vault file naming (atom 5.2.01): `<type-dir>/<slug>--<id8>.md`, stats by
// key, character at `.questlog/character.md`. The slug is decoration for
// humans and Obsidian; `frontmatter.id` is the only primary key, so a rename
// in Obsidian never changes identity. Slugs are capped at 64 code points
// (Windows NTFS / ext4 safe) while the full title stays in YAML.

export const VAULT_SLUG_MAX_LENGTH = 64;

export const VAULT_TYPE_DIRECTORIES = {
  task: "tasks",
  project: "projects",
  section: "sections",
  tag: "tags",
  habit: "habits",
  reward: "rewards",
  stat: "stats",
} as const;

export type VaultSluggedEntityType = keyof typeof VAULT_TYPE_DIRECTORIES;

const FORBIDDEN_CHARS = /[<>:"/\\|?*]/g;

function stripControlCharacters(value: string): string {
  return Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? " " : char;
  }).join("");
}

export function vaultSlug(title: string): string {
  const cleaned = stripControlCharacters(title)
    .replace(FORBIDDEN_CHARS, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const capped = Array.from(cleaned).slice(0, VAULT_SLUG_MAX_LENGTH).join("")
    .replace(/[-.]+$/g, "");
  return capped.length > 0 ? capped : "untitled";
}

export function vaultFileName(title: string, id: string): string {
  return `${vaultSlug(title)}--${id.slice(-8)}.md`;
}

export interface VaultPathEntity {
  id: string;
  title: string;
}

export function vaultPathForEntity(type: VaultSluggedEntityType, entity: VaultPathEntity & { key?: string }): string {
  if (type === "stat") {
    const key = entity.key;
    if (!key) throw new Error("stat entity requires key for vault path");
    return `stats/${key}.md`;
  }
  return `${VAULT_TYPE_DIRECTORIES[type]}/${vaultFileName(entity.title, entity.id)}`;
}

export const VAULT_CHARACTER_PATH = ".questlog/character.md";
