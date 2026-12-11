import { describe, expect, it } from "vitest";
import type { EntityMap } from "../../domain/contracts";

type Task = EntityMap["task"];
type Project = EntityMap["project"];
type Section = EntityMap["section"];
type Tag = EntityMap["tag"];
type Habit = EntityMap["habit"];
type Reward = EntityMap["reward"];
type CharacterStat = EntityMap["character_stat"];
import type { Character } from "../../domain/economy";
import { MemoryVaultFs } from "../fs";
import {
  entityToVaultDocument, hasConflictMarkers, parseVaultDocument,
  reconcileTagMirror, serializeVaultDocument, vaultDocumentParser,
  vaultDocumentToEntity, type VaultDomainEntity,
} from "../frontmatter";
import { VaultIndexer } from "../indexer";
import { vaultFileName, vaultPathForEntity, vaultSlug, VAULT_CHARACTER_PATH } from "../slug";

const WS = "local:0193a4f2-7c41-7b20-9a10-4f21c088e999";
const DEVICE = "0193a4c0-9999-7000-8000-111111111111";
const TS = "2026-12-11T10:00:00.000Z";

function base(id: string) {
  return {
    id, workspace_id: WS, created_at: TS, updated_at: TS, deleted_at: null,
    sync_version: "0", updated_by_device_id: DEVICE,
  };
}

const task: Task = {
  ...base("0193a4f2-7c41-7b20-9a10-4f21c088e101"),
  project_id: "0193a4e0-1100-7a00-8000-000000000001", section_id: null, parent_task_id: null,
  title: "Подготовить релиз Vault-слоя", description_md: "Проверить края.\n\n- [x] схема\n- [ ] откат\n",
  status: "open", priority: "high", difficulty: "hard",
  tag_ids: ["0193a4d5-0002-7000-8000-000000000020"], stat_id: null, sort_key: "a0V",
  scheduled_date: "2026-12-12", due_date: "2026-12-20", due_at: null, timezone: "Europe/Moscow",
  completed_at: null, recurrence: null, reward_mode: "normal",
};

const recurringTask: Task = {
  ...task,
  id: "0193a4f2-7c41-7b20-9a10-4f21c088e201",
  title: "Ежедневный обзор", scheduled_date: null,
  recurrence: {
    dtstart_local: "2026-12-12T09:30:00", tzid: "Europe/Moscow",
    rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR", schedule_revision_id: "0193a4f2-7c41-7b20-9a10-4f21c088e301",
  },
};

const project: Project = {
  ...base("0193a4e0-1100-7a00-8000-000000000001"),
  title: "Работа", description: "Клиенты и релизы\n", color: "#FF5500", icon: "briefcase",
  sort_key: "a0", default_stat_id: null, archived_at: null,
};

const section: Section = {
  ...base("0193a4e1-2200-7a00-8000-000000000002"),
  project_id: project.id, title: "Бэклог", sort_key: "a1",
};

const tag: Tag = {
  ...base("0193a4d5-0002-7000-8000-000000000020"),
  title: "Architecture", color: "#A1A1AA", default_stat_id: null,
};

const habit: Habit = {
  ...base("0193a4f2-7c41-7b20-9a10-4f21c088e401"),
  project_id: null, title: "Зарядка 10 минут", description_md: "Утром\n",
  tag_ids: [], stat_id: null, difficulty: "easy",
  recurrence: {
    dtstart_local: "2026-12-12T07:30:00", tzid: "Europe/Moscow",
    rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", schedule_revision_id: "0193a4f2-7c41-7b20-9a10-4f21c088e402",
  },
  active_from: "2026-12-12", archived_at: null, shield_enabled: true,
};

const reward: Reward = {
  ...base("0193a4f2-7c41-7b20-9a10-4f21c088e501"),
  title: "Серия сериала", description: "Вечером\n", price_gold: 50, kind: "real_world",
  icon: "tv", sort_key: "a0", enabled: true,
};

const stat: CharacterStat = {
  ...base("0193a4d0-0001-7000-8000-000000000010"),
  key: "intellect", title: "Интеллект", icon: "brain", color: "#FF5500", sort_key: "a0", xp_total: 120,
};

const character: Character = {
  ...base("0193a4d0-0002-7000-8000-000000000011"),
  display_name: "Герой", xp_total: 383, gold_balance: 120,
};

const ALL: Array<{ entity: VaultDomainEntity; tagTitles?: string[] }> = [
  { entity: task, tagTitles: ["Architecture"] },
  { entity: recurringTask },
  { entity: project },
  { entity: section },
  { entity: tag },
  { entity: habit },
  { entity: reward },
  { entity: stat },
  { entity: character },
];

function roundTrip(entity: VaultDomainEntity, tagTitles?: string[]): VaultDomainEntity {
  const document = entityToVaultDocument(entity, { tagTitles });
  const text = serializeVaultDocument(document);
  const parsed = parseVaultDocument(text);
  return vaultDocumentToEntity(parsed, { workspaceId: WS, syncVersion: "0" });
}

describe("vault frontmatter round-trip", () => {
  it.each(ALL.map(({ entity, tagTitles }) => [entity, tagTitles] as const))(
    "entity -> document -> entity is identity for %s",
    (entity, tagTitles) => {
      expect(roundTrip(entity, tagTitles)).toEqual(entity);
    },
  );

  it("serialize(parse(x)) is a fixed point and deterministic", () => {
    const document = entityToVaultDocument(task, { tagTitles: ["Architecture"] });
    const once = serializeVaultDocument(document);
    const twice = serializeVaultDocument(parseVaultDocument(once));
    expect(twice).toBe(once);
    expect(serializeVaultDocument(document)).toBe(once);
  });

  it("known keys serialize in the fixed per-type order", () => {
    const text = serializeVaultDocument(entityToVaultDocument(task, { tagTitles: ["Architecture"] }));
    const keys = ["ql_schema:", "type:", "id:", "title:", "status:", "tag_ids:", "tags:", "created_at:"];
    const positions = keys.map((key) => text.indexOf(key));
    expect(positions.every((pos) => pos >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("preserves arbitrary Obsidian extra fields through serialize/parse", () => {
    const document = entityToVaultDocument(task, {
      tagTitles: ["Architecture"],
      extraFrontmatter: { aliases: ["Vault MVP"], cssclasses: ["quest-card"], custom_note_prop: 42, nested: { a: [1, 2] } },
    });
    const parsed = parseVaultDocument(serializeVaultDocument(document));
    expect(parsed.extra_frontmatter).toEqual({
      aliases: ["Vault MVP"], cssclasses: ["quest-card"], custom_note_prop: 42, nested: { a: [1, 2] },
    });
    expect(vaultDocumentToEntity(parsed, { workspaceId: WS })).toEqual(task);
    // Extra keys land after known keys, sorted.
    const text = serializeVaultDocument(document);
    expect(text.indexOf("updated_by_device_id:")).toBeLessThan(text.indexOf("aliases:"));
    expect(text.indexOf("aliases:")).toBeLessThan(text.indexOf("cssclasses:"));
  });

  it("accepts CRLF + BOM input and normalizes to LF", () => {
    const text = serializeVaultDocument(entityToVaultDocument(task, { tagTitles: ["Architecture"] }));
    const crlf = `\ufeff${text.replace(/\n/g, "\r\n")}`;
    expect(vaultDocumentToEntity(parseVaultDocument(crlf), { workspaceId: WS })).toEqual(task);
  });

  it("keeps the body verbatim, including checklists and a user H1", () => {
    const withHeading: Task = { ...task, description_md: "# Подготовить релиз Vault-слоя\n\n- [ ] пункт\n" };
    expect(roundTrip(withHeading, ["Architecture"])).toEqual(withHeading);
  });
});

describe("vault frontmatter rejections", () => {
  function edited(mutate: (text: string) => string): string {
    return mutate(serializeVaultDocument(entityToVaultDocument(task, { tagTitles: ["Architecture"] })));
  }

  it("rejects ql_schema: 99", () => {
    const text = edited((t) => t.replace("ql_schema: 1", "ql_schema: 99"));
    expect(() => parseVaultDocument(text)).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
  });

  it("rejects due_date + due_at together", () => {
    const text = edited((t) => t.replace("due_at: null", "due_at: 2026-12-20T18:00:00.000Z"));
    expect(() => parseVaultDocument(text)).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
  });

  it("rejects invalid rrule", () => {
    const text = serializeVaultDocument(entityToVaultDocument(recurringTask));
    const broken = text.replace("FREQ=WEEKLY;BYDAY=MO,WE,FR", "FREQ=HOURLY;BYHOUR=3");
    expect(() => parseVaultDocument(broken)).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
  });

  it("rejects recurring task with scheduled_date", () => {
    const text = serializeVaultDocument(entityToVaultDocument(recurringTask));
    const broken = text.replace("scheduled_date: null", "scheduled_date: '2026-12-12'");
    expect(() => parseVaultDocument(broken)).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
  });

  it("rejects Git conflict markers anywhere in the file", () => {
    const conflicted = edited((t) => `${t}\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n`);
    expect(hasConflictMarkers(conflicted)).toBe(true);
    expect(() => parseVaultDocument(conflicted)).toThrow(expect.objectContaining({ code: "VAULT_CONFLICT_MARKERS" }));
    expect(hasConflictMarkers("normal\n======\nnot seven equals is fine")).toBe(false);
  });

  it("rejects missing frontmatter and broken YAML", () => {
    expect(() => parseVaultDocument("# just a heading\n")).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
    expect(() => parseVaultDocument("---\nql_schema: [1,\n---\nbody\n")).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
  });

  it("rejects unknown type and status/timestamp mismatch", () => {
    const unknownType = edited((t) => t.replace("type: task", "type: banana"));
    expect(() => parseVaultDocument(unknownType)).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
    const mismatch = edited((t) => t.replace("status: open", "status: completed"));
    expect(() => parseVaultDocument(mismatch)).toThrow(expect.objectContaining({ code: "VAULT_INVALID_FRONTMATTER" }));
  });
});

describe("tag mirror reconciliation", () => {
  const available = [
    { id: tag.id, title: "Architecture" },
    { id: "0193a4d5-0002-7000-8000-000000000021", title: "работа" },
  ];

  it("resolves titles case-insensitively and reports unknowns without inventing ids", () => {
    const result = reconcileTagMirror({ tags: ["architecture", "Работа", "Несуществующая"], availableTags: available });
    expect(result.tagIds).toEqual([tag.id, available[1]?.id]);
    expect(result.tags).toEqual(["Architecture", "работа"]);
    expect(result.unresolvedTitles).toEqual(["Несуществующая"]);
  });

  it("derives titles from canonical ids when tags mirror is absent", () => {
    const result = reconcileTagMirror({ tagIds: [tag.id], availableTags: available });
    expect(result).toEqual({ tagIds: [tag.id], tags: ["Architecture"], unresolvedTitles: [] });
  });
});

describe("vault slugs and paths", () => {
  it("slugifies cyrillic, spaces and forbidden chars; falls back to untitled", () => {
    expect(vaultSlug("Подготовить релиз: Vault/слой?")).toBe("подготовить-релиз-vault-слой");
    expect(vaultSlug("   ")).toBe("untitled");
    expect(vaultSlug("***")).toBe("untitled");
  });

  it("caps slug at 64 code points without splitting surrogates", () => {
    const long = vaultSlug("😀".repeat(80));
    expect(Array.from(long).length).toBeLessThanOrEqual(64);
  });

  it("builds type paths, stat-by-key path and the character path", () => {
    expect(vaultPathForEntity("task", task)).toBe(`tasks/${vaultSlug(task.title)}--${task.id.slice(-8)}.md`);
    expect(vaultPathForEntity("stat", stat)).toBe("stats/intellect.md");
    expect(vaultFileName("Работа", project.id)).toBe(`работа--${project.id.slice(-8)}.md`);
    expect(VAULT_CHARACTER_PATH).toBe(".questlog/character.md");
  });
});

describe("indexer integration with the real codec", () => {
  it("indexes by frontmatter.id and isolates a broken file as corrupted", async () => {
    const fs = new MemoryVaultFs();
    await fs.writeTextAtomic("tasks/a.md", serializeVaultDocument(entityToVaultDocument(task, { tagTitles: ["Architecture"] })));
    await fs.writeTextAtomic("tasks/broken.md", "---\nql_schema: 1\ntype: task\nid: broken\n---\n");
    const indexer = new VaultIndexer(fs, { parse: (path, text) => vaultDocumentParser(path, text) });
    const snapshot = await indexer.initialize();
    expect(snapshot.byEntityId.get(task.id)).toBe("tasks/a.md");
    expect(snapshot.diagnostics.corruptedFiles).toEqual([
      expect.objectContaining({ path: "tasks/broken.md" }),
    ]);
  });
});
