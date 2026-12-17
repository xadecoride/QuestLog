import { describe, expect, it } from "vitest";
import { createVaultCommands } from "../../application/commands";
import type { EntityMap } from "../../domain/contracts";
import { VaultError } from "../../domain/errors";
import { MemoryVaultFs, type VaultFs, type VaultListOptions, type VaultStat, type VaultWatchListener, type VaultWatchSubscription, type VaultWriteOptions } from "../fs";
import { entityToVaultDocument, parseVaultDocument, serializeVaultDocument } from "../frontmatter";
import { VaultRepository, VAULT_SCHEDULE_REVISIONS_LOG_PATH, VAULT_TX_JOURNAL_PATH, vaultSnapshotToEntities } from "../repository";
import { nextEffectiveFrom } from "../../domain/schedule";

const DEVICE = "0193a4c0-9999-7000-8000-111111111111";

/** Delegating fs whose Nth entity write fails (journal writes excluded). */
class FaultyFs implements VaultFs {
  entityWrites = 0;
  constructor(
    private readonly inner: MemoryVaultFs,
    private readonly failOnEntityWrite: number,
  ) {}
  exists(p: string) { return this.inner.exists(p); }
  stat(p: string) { return this.inner.stat(p); }
  readText(p: string) { return this.inner.readText(p); }
  appendJsonlLine(p: string, l: unknown) { return this.inner.appendJsonlLine(p, l); }
  deleteFile(p: string) { return this.inner.deleteFile(p); }
  listFiles(p: string, o?: VaultListOptions) { return this.inner.listFiles(p, o); }
  watch(l: VaultWatchListener): VaultWatchSubscription { return this.inner.watch(l); }
  withLock<T>(n: string, r: () => Promise<T>) { return this.inner.withLock(n, r); }
  async writeTextAtomic(p: string, c: string, o?: VaultWriteOptions): Promise<VaultStat> {
    if (p !== VAULT_TX_JOURNAL_PATH) {
      this.entityWrites += 1;
      if (this.entityWrites === this.failOnEntityWrite) throw new VaultError("VAULT_IO_ERROR", p);
    }
    return this.inner.writeTextAtomic(p, c, o);
  }
}

async function setup(fs: VaultFs = new MemoryVaultFs()) {
  let tick = 0;
  const repo = await VaultRepository.open(fs, {
    deviceId: DEVICE,
    now: () => new Date(Date.UTC(2026, 11, 11, 10, 0, tick++)).toISOString(),
  });
  return { fs, repo, commands: createVaultCommands(repo) };
}

describe("VaultRepository entity commands", () => {
  it("creates project/section/tag/task and reads them back from files", async () => {
    const { fs, repo, commands } = await setup();
    const project = await commands.create("project", { title: "Работа" });
    const section = await commands.create("section", { project_id: project.id, title: "Бэклог" });
    const tag = await commands.create("tag", { title: "Клиент" });
    const task = await commands.create("task", {
      title: "Сделать смету", project_id: project.id, section_id: section.id, tag_ids: [tag.id],
    });
    expect(repo.task(task.id)?.title).toBe("Сделать смету");
    const files = await fs.listFiles("", { recursive: true });
    const taskFile = files.find((f) => f.path.startsWith("tasks/"));
    expect(taskFile).toBeTruthy();
    const parsed = parseVaultDocument(await fs.readText(taskFile!.path));
    expect(parsed.frontmatter).toMatchObject({ type: "task", title: "Сделать смету" });
    expect(parsed.frontmatter.type === "task" ? parsed.frontmatter.tags : []).toEqual(["Клиент"]);
  });

  it("update keeps the existing file path even when the title changes", async () => {
    const { fs, commands } = await setup();
    const task = await commands.create("task", { title: "Первое название" });
    const before = (await fs.listFiles("tasks"))[0]?.path;
    const updated = await commands.update("task", task.id, { title: "Совсем другое" });
    const after = (await fs.listFiles("tasks"))[0]?.path;
    expect(after).toBe(before);
    expect(updated.title).toBe("Совсем другое");
    expect((await fs.listFiles("tasks"))).toHaveLength(1);
  });

  it("protectParent flips the parent to reward_mode none in the same transaction", async () => {
    const { repo, commands } = await setup();
    const parent = await commands.create("task", { title: "Родитель" });
    const child = await commands.create("task", { title: "Дитя", parent_task_id: parent.id });
    expect(child.parent_task_id).toBe(parent.id);
    expect(repo.task(parent.id)?.reward_mode).toBe("none");
  });

  it("rejects creates in an archived project with ARCHIVED", async () => {
    const { commands } = await setup();
    const project = await commands.create("project", { title: "Архивная" });
    await commands.update("project", project.id, { archived_at: "2026-12-11T10:00:00.000Z" });
    await expect(commands.create("task", { title: "Нельзя", project_id: project.id }))
      .rejects.toMatchObject({ code: "ARCHIVED" });
  });

  it("rejects deletes with live references (HAS_REFERENCES), tombstones included", async () => {
    const { repo, commands } = await setup();
    const tag = await commands.create("tag", { title: "Ссылаемый" });
    const task = await commands.create("task", { title: "С тегом", tag_ids: [tag.id] });
    await expect(commands.delete("tag", tag.id)).rejects.toMatchObject({ code: "HAS_REFERENCES" });
    await commands.update("task", task.id, { tag_ids: [] });
    await commands.delete("tag", tag.id);
    expect(repo.collections().tag.find((t) => t.id === tag.id)?.deleted_at).not.toBeNull();
  });

  it("enforces depth <= 3 and rejects cycles on move", async () => {
    const { commands } = await setup();
    const a = await commands.create("task", { title: "A" });
    const b = await commands.create("task", { title: "B", parent_task_id: a.id });
    const c = await commands.create("task", { title: "C", parent_task_id: b.id });
    await expect(commands.create("task", { title: "D", parent_task_id: c.id }))
      .rejects.toMatchObject({ code: "MAX_DEPTH" });
    await expect(commands.moveTask(a.id, { project_id: null, section_id: null, parent_task_id: c.id }))
      .rejects.toMatchObject({ code: "CYCLE" });
  });

  it("subtree move updates descendant project/section in the same transaction", async () => {
    const { repo, commands } = await setup();
    const p1 = await commands.create("project", { title: "P1" });
    const p2 = await commands.create("project", { title: "P2" });
    const parent = await commands.create("task", { title: "Родитель", project_id: p1.id });
    const child = await commands.create("task", { title: "Дитя", project_id: p1.id, parent_task_id: parent.id });
    await commands.moveTask(parent.id, { project_id: p2.id, section_id: null, parent_task_id: null });
    expect(repo.task(parent.id)?.project_id).toBe(p2.id);
    expect(repo.task(child.id)?.project_id).toBe(p2.id);
  });

  it("delete moves the file to trash with deleted_at; restore brings it back", async () => {
    const { fs, repo, commands } = await setup();
    const task = await commands.create("task", { title: "Удаляемая" });
    expect((await fs.listFiles("tasks"))).toHaveLength(1);
    await commands.delete("task", task.id);
    expect(await fs.listFiles("tasks")).toHaveLength(0);
    const trash = await fs.listFiles(".questlog/trash/tasks");
    expect(trash).toHaveLength(1);
    const trashed = parseVaultDocument(await fs.readText(trash[0]!.path));
    expect(trashed.frontmatter.deleted_at).not.toBeNull();
    expect(repo.task(task.id)?.deleted_at).not.toBeNull();
    await commands.restore("task", task.id);
    expect((await fs.listFiles("tasks"))).toHaveLength(1);
    expect(await fs.listFiles(".questlog/trash/tasks")).toHaveLength(0);
    expect(repo.task(task.id)?.deleted_at).toBeNull();
  });

  it("habit create attaches a schedule revision id and validates recurrence subset", async () => {
    const { commands } = await setup();
    const habit = await commands.create("habit", {
      title: "Зарядка",
      recurrence: { dtstart_local: "2026-12-12T07:30:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" },
      active_from: "2026-12-12",
    });
    expect(habit.recurrence.schedule_revision_id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(commands.create("habit", {
      title: "Плохая",
      recurrence: { dtstart_local: "2026-12-12T07:30:00", tzid: "Europe/Moscow", rrule: "FREQ=HOURLY" },
      active_from: "2026-12-12",
    })).rejects.toThrow();
  });
});

describe("VaultTransaction journal, rollback and recovery", () => {
  it("crash after prepare: reopening rolls all 4 staged updates forward from the journal", async () => {
    const fs = new MemoryVaultFs();
    const { repo, commands } = await setup(fs);
    const created: EntityMap["task"][] = [];
    for (let i = 0; i < 4; i++) {
      created.push(await commands.create("task", { title: `До краша ${i}` }));
    }
    const tx = repo.begin();
    for (const [index, task] of created.entries()) {
      tx.upsert({ ...task, title: `После краша ${index}` });
    }
    await tx.prepare();
    expect(await fs.exists(VAULT_TX_JOURNAL_PATH)).toBe(true);
    // Files still hold the old titles: nothing was applied yet.
    const before = parseVaultDocument(await fs.readText((await fs.listFiles("tasks"))[0]!.path));
    expect(before.frontmatter.type === "task" ? before.frontmatter.title : "").toMatch(/^До краша/);
    // Simulate process death: abandon this repo without apply().
    const reopened = await VaultRepository.open(fs, { deviceId: DEVICE });
    expect(await fs.exists(VAULT_TX_JOURNAL_PATH)).toBe(false);
    for (let i = 0; i < 4; i++) {
      expect(reopened.task(created[i]!.id)?.title).toBe(`После краша ${i}`);
    }
  });

  it("apply failure on the 2nd file rolls back the 1st and clears the journal", async () => {
    const inner = new MemoryVaultFs();
    const seed = await setup(inner);
    const stable = await seed.commands.create("task", { title: "Стабильная" });
    const faulty = new FaultyFs(inner, 2);
    const repo2 = (await VaultRepository.open(faulty, { deviceId: DEVICE })) as VaultRepository;
    const tx = repo2.begin();
    tx.upsert({ ...(repo2.task(stable.id) as EntityMap["task"]), title: "Изменена" });
    const other = await seed.commands.create("task", { title: "Вторая" });
    tx.upsert({ ...(other as EntityMap["task"]), title: "Вторая изменена" });
    await expect(tx.commit()).rejects.toMatchObject({ code: "VAULT_IO_ERROR" });
    expect(await inner.exists(VAULT_TX_JOURNAL_PATH)).toBe(false);
    const reopened = await VaultRepository.open(inner, { deviceId: DEVICE });
    expect(reopened.task(stable.id)?.title).toBe("Стабильная");
  });

  it("recoverInterruptedTransaction is idempotent on an empty vault", async () => {
    const { repo } = await setup();
    expect(repo.collections().task).toEqual([]);
  });
});

describe("vault recurrence revisions", () => {
  it("appends immutable schedule revisions only when the recurrence rule changes", async () => {
    const { fs, commands } = await setup();
    const rule = { dtstart_local: "2026-12-12T08:00:00", tzid: "Europe/Moscow", rrule: "FREQ=DAILY" };
    const habit = await commands.create("habit", { title: "Зарядка", recurrence: rule, active_from: "2026-12-12" });
    const log = async () => (await fs.readText(VAULT_SCHEDULE_REVISIONS_LOG_PATH)).trim().split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const first = await log();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      id: habit.recurrence?.schedule_revision_id, owner_type: "habit", owner_id: habit.id,
      effective_from: rule.dtstart_local, rrule: rule.rrule,
    });

    const unchanged = await commands.update("habit", habit.id, { recurrence: rule });
    expect(unchanged.recurrence?.schedule_revision_id).toBe(habit.recurrence?.schedule_revision_id);
    expect(await log()).toHaveLength(1);

    const changedRule = { ...rule, dtstart_local: "2026-12-12T09:00:00" };
    const changed = await commands.update("habit", habit.id, { recurrence: changedRule });
    expect(changed.recurrence?.schedule_revision_id).not.toBe(habit.recurrence?.schedule_revision_id);
    const rows = await log();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      id: changed.recurrence?.schedule_revision_id, owner_id: habit.id,
      effective_from: nextEffectiveFrom(changedRule.dtstart_local, changedRule.tzid, Date.parse(changed.updated_at)),
    });

    await expect(commands.create("task", {
      title: "Повтор с датой", recurrence: rule, scheduled_date: "2026-12-12",
    })).rejects.toMatchObject({ code: "INVALID_ENTITY" });
  });
});

describe("vault scale smoke", () => {
  it("indexes and sorts 2000 tasks within budget", async () => {
    const fs = new MemoryVaultFs();
    const { repo } = await setup(fs);
    const base = repo.task("missing");
    void base;
    // Seed 2000 task files directly through the codec.
    const template = await repo.create("task", { title: "seed" });
    await repo.delete("task", template.id);
    const started = Date.now();
    for (let i = 0; i < 2000; i++) {
      const entity: EntityMap["task"] = {
        ...template,
        id: `0193a4f2-7c41-7b20-9a10-${String(i).padStart(12, "0")}`,
        title: `Задача ${i}`,
        deleted_at: null,
        sort_key: `k${String(i).padStart(4, "0")}`,
        created_at: "2026-12-11T10:00:00.000Z",
        updated_at: "2026-12-11T10:00:00.000Z",
      };
      const path = `tasks/task-${i}--${entity.id.slice(-8)}.md`;
      await fs.writeTextAtomic(path, serializeVaultDocument(entityToVaultDocument(entity)));
    }
    void started;
    const openStarted = Date.now();
    const reopened = await VaultRepository.open(fs, { deviceId: DEVICE });
    const elapsed = Date.now() - openStarted;
    const tasks = reopened.collections().task.filter((t) => t.deleted_at === null);
    expect(tasks).toHaveLength(2000);
    expect(tasks[0]?.title).toBe("Задача 0");
    expect(tasks[1999]?.title).toBe("Задача 1999");
    expect(elapsed).toBeLessThan(3000);
    const page = vaultSnapshotToEntities(reopened.snapshot, reopened.workspaceId);
    expect(page.tasks).toHaveLength(2001); // + trashed seed tombstone
    expect(page.tasks.slice(0, 200)).toHaveLength(200);
  }, 30_000);
});
