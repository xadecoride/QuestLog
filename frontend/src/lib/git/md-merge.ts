import { taskPatchGroups } from "../domain/contracts";
import { parseVaultDocument, serializeVaultDocument, type VaultDocument } from "../vault/frontmatter";
import type { VaultFrontmatter } from "../vault/schema";

// Three-way semantic merge for entity `.md` files (atom 6.1.02, §4.4).
// Fields are grouped like the command layer's patch groups: if only one side
// changed a group, the merge is automatic; if both sides changed the same
// group differently (or the Markdown body), the caller gets a structured
// conflict instead of corrupt text. `xp_total` on stats/character is a
// projection and merges by max; everything else follows the group rules.

export type MdMergeResult =
  | { status: "merged"; content: string; mergedGroups: string[] }
  | { status: "conflict"; groups: string[]; base: string; ours: string; theirs: string };

function groupsFor(type: VaultFrontmatter["type"]): string[][] {
  if (type === "task") {
    // description_md lives in the Markdown body, not in frontmatter.
    const groups = taskPatchGroups.map((group) =>
      [...new Set(group.map((key) => (key === "description_md" ? "body" : key)))],
    );
    if (!groups.some((group) => group.includes("body"))) groups.push(["body"]);
    return groups;
  }
  if (type === "habit") {
    return [
      ["title", "body"],
      ["project_id"],
      ["tag_ids", "tags"],
      ["stat_id"],
      ["difficulty"],
      ["recurrence"],
      ["active_from", "archived_at", "shield_enabled"],
    ];
  }
  if (type === "project") {
    return [
      ["title", "body"],
      ["color", "icon"],
      ["sort_key"],
      ["default_stat_id"],
      ["archived_at"],
    ];
  }
  if (type === "section") return [["title"], ["project_id"], ["sort_key"], ["body"]];
  if (type === "tag") return [["title"], ["color"], ["default_stat_id"], ["body"]];
  if (type === "reward") {
    return [
      ["title", "body"],
      ["price_gold"],
      ["kind"],
      ["icon"],
      ["sort_key"],
      ["enabled"],
    ];
  }
  if (type === "stat") return [["title"], ["icon"], ["color"], ["sort_key"], ["key"], ["xp_total"]];
  return [["display_name"], ["xp_total", "gold_balance"], ["body"]];
}

function groupValues(document: VaultDocument, group: string[]): unknown[] {
  const frontmatter = document.frontmatter as unknown as Record<string, unknown>;
  return group.map((key) => (key === "body" ? document.body : frontmatter[key]));
}

function sameValues(a: unknown[], b: unknown[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function applyGroup(target: VaultDocument, source: VaultDocument, group: string[]): void {
  const targetFrontmatter = target.frontmatter as unknown as Record<string, unknown>;
  const sourceFrontmatter = source.frontmatter as unknown as Record<string, unknown>;
  for (const key of group) {
    if (key === "body") target.body = source.body;
    else targetFrontmatter[key] = sourceFrontmatter[key];
  }
}

function cloneDocument(document: VaultDocument): VaultDocument {
  return {
    frontmatter: structuredClone(document.frontmatter),
    body: document.body,
    extra_frontmatter: structuredClone(document.extra_frontmatter),
  };
}

const MAX_MERGE_FIELDS = new Set(["xp_total", "gold_balance"]);

/**
 * Extracts the "ours" and "theirs" sides of a file containing standard Git
 * conflict markers (`<<<<<<<`, optional `|||||||` base, `=======`, `>>>>>>>`).
 * Returns null when the file has no complete conflict block so callers can
 * show the raw working copy as-is.
 */
export function parseConflictMarkers(text: string): { ours: string; theirs: string } | null {
  const crlf = text.includes("\r\n");
  const normalized = crlf ? text.replace(/\r\n/g, "\n") : text;
  const trailing = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (trailing) lines.pop();
  let found = false;
  const ours: string[] = [];
  const theirs: string[] = [];
  let state: "plain" | "ours" | "base" | "theirs" = "plain";
  for (const line of lines) {
    if (line.startsWith("<<<<<<<")) { state = "ours"; found = true; continue; }
    if (state !== "plain" && line.startsWith("|||||||")) { state = "base"; continue; }
    if (state !== "plain" && line === "=======") { state = "theirs"; continue; }
    if (state !== "plain" && line.startsWith(">>>>>>>")) { state = "plain"; continue; }
    if (state === "ours") ours.push(line);
    else if (state === "theirs") theirs.push(line);
    else if (state === "plain") { ours.push(line); theirs.push(line); }
  }
  if (!found || state !== "plain") return null;
  const ending = trailing ? "\n" : "";
  const separator = crlf ? "\r\n" : "\n";
  return { ours: `${ours.join(separator)}${ending}`, theirs: `${theirs.join(separator)}${ending}` };
}

export function mergeMarkdownEntityThreeWay(baseText: string, oursText: string, theirsText: string): MdMergeResult {
  let base: VaultDocument;
  let ours: VaultDocument;
  let theirs: VaultDocument;
  try {
    base = parseVaultDocument(baseText);
    ours = parseVaultDocument(oursText);
    theirs = parseVaultDocument(theirsText);
  } catch {
    return { status: "conflict", groups: ["parse"], base: baseText, ours: oursText, theirs: theirsText };
  }
  if (ours.frontmatter.type !== theirs.frontmatter.type || ours.frontmatter.id !== theirs.frontmatter.id) {
    return { status: "conflict", groups: ["identity"], base: baseText, ours: oursText, theirs: theirsText };
  }

  const groups = groupsFor(ours.frontmatter.type);
  const conflictGroups: string[] = [];
  const merged = cloneDocument(ours);
  const mergedGroups: string[] = [];

  for (const group of groups) {
    const groupName = group.join("+");
    const baseValues = groupValues(base, group);
    const oursValues = groupValues(ours, group);
    const theirsValues = groupValues(theirs, group);
    const oursChanged = !sameValues(oursValues, baseValues);
    const theirsChanged = !sameValues(theirsValues, baseValues);
    if (!oursChanged && !theirsChanged) continue;
    if (oursChanged && theirsChanged && !sameValues(oursValues, theirsValues)) {
      if (group.every((key) => MAX_MERGE_FIELDS.has(key))) {
        applyGroup(merged, theirs, group);
        const target = merged.frontmatter as unknown as Record<string, unknown>;
        const oursMap = ours.frontmatter as unknown as Record<string, unknown>;
        const theirsMap = theirs.frontmatter as unknown as Record<string, unknown>;
        for (const key of group) {
          target[key] = Math.max(Number(oursMap[key] ?? 0), Number(theirsMap[key] ?? 0));
        }
        mergedGroups.push(groupName);
        continue;
      }
      conflictGroups.push(groupName);
      continue;
    }
    if (theirsChanged) applyGroup(merged, theirs, group);
    mergedGroups.push(groupName);
  }

  // Extra frontmatter (Obsidian keys): group-wise union, conflicts per key.
  const extraKeys = new Set([
    ...Object.keys(ours.extra_frontmatter),
    ...Object.keys(theirs.extra_frontmatter),
    ...Object.keys(base.extra_frontmatter),
  ]);
  for (const key of [...extraKeys].sort()) {
    const baseValue = base.extra_frontmatter[key];
    const oursValue = ours.extra_frontmatter[key];
    const theirsValue = theirs.extra_frontmatter[key];
    const oursChanged = JSON.stringify(oursValue) !== JSON.stringify(baseValue);
    const theirsChanged = JSON.stringify(theirsValue) !== JSON.stringify(baseValue);
    if (!oursChanged && !theirsChanged) continue;
    if (oursChanged && theirsChanged && JSON.stringify(oursValue) !== JSON.stringify(theirsValue)) {
      conflictGroups.push(`extra:${key}`);
      continue;
    }
    if (theirsChanged) {
      if (theirsValue === undefined) delete merged.extra_frontmatter[key];
      else merged.extra_frontmatter[key] = theirsValue;
    }
    mergedGroups.push(`extra:${key}`);
  }

  if (conflictGroups.length > 0) {
    return { status: "conflict", groups: conflictGroups.sort(), base: baseText, ours: oursText, theirs: theirsText };
  }

  const mergedFrontmatter = merged.frontmatter as unknown as Record<string, unknown>;
  mergedFrontmatter.updated_at = ours.frontmatter.updated_at > theirs.frontmatter.updated_at
    ? ours.frontmatter.updated_at
    : theirs.frontmatter.updated_at;
  return { status: "merged", content: serializeVaultDocument(merged), mergedGroups: mergedGroups.sort() };
}
