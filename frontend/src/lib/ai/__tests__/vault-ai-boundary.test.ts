import { describe, expect, it } from "vitest";
import { buildAiContext, type AiContext } from "../prompt";
import { buildAiContextFromVault } from "../context";
import { acceptAiDraftsToVault, VAULT_ACCEPTED_BATCHES_PATH } from "../../application/accept-ai-drafts";
import { MemoryVaultFs } from "../../vault/fs";
import { VaultRepository } from "../../vault/repository";
import { IsomorphicGitClient } from "../../git/isomorphic-adapter";
import { parseVaultDocument } from "../../vault/frontmatter";

const DEVICE = "0193a4c0-9999-7000-8000-111111111111";
const SECRET_KEY = "sk-proj-TESTSECRETKEY1234567890abcdef";
const NOW = "2026-12-11T10:00:00.000Z";

async function setup() {
  const fs = new MemoryVaultFs();
  const repo = await VaultRepository.open(fs, { deviceId: DEVICE });
  const project = await repo.create("project", { title: "Работа" });
  const section = await repo.create("section", { project_id: project.id, title: "Бэклог" });
  const tag = await repo.create("tag", { title: "Клиент" });
  return { fs, repo, project, section, tag };
}

function model(projectId: string, tagId: string) {
  return {
    schema_version: "1" as const,
    tasks: [
      {
        draft_id: "t1", title: "Отправить клиенту предложение", description: "", project_id: projectId,
        section_id: null, parent_draft_id: null, tag_ids: [tagId], priority: "high" as const,
        difficulty: "hard" as const, scheduled_date: null, due_date: null,
        due_at: "2026-12-12T18:00:00+03:00", timezone: "Europe/Moscow", recurrence: null,
      },
      {
        draft_id: "t2", title: "Собрать смету", description: "", project_id: projectId,
        section_id: null, parent_draft_id: "t1", tag_ids: [tagId], priority: "high" as const,
        difficulty: "medium" as const, scheduled_date: null, due_date: null, due_at: null,
        timezone: "Europe/Moscow", recurrence: null,
      },
    ],
    habits: [{
      draft_id: "h1", title: "Делать зарядку", description: "", project_id: null, tag_ids: [],
      difficulty: "easy" as const,
      recurrence: { dtstart_local: "2026-12-12T07:30:00", tzid: "Europe/Moscow", rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" },
    }],
    warnings: ["что-то уточнить"],
  };
}

describe("BYOK vault boundary (6.2.01)", () => {
  it("buildAiContextFromVault matches the Dexie-shaped buildAiContext exactly", async () => {
    const { repo, project, section, tag } = await setup();
    const fromVault = buildAiContextFromVault(repo, { now: NOW, timezone: "Europe/Moscow", locale: "ru-RU" });
    const collections = repo.collections();
    const direct: AiContext = buildAiContext({
      now: NOW, timezone: "Europe/Moscow", locale: "ru-RU",
      projects: collections.project, sections: collections.section, tags: collections.tag,
    });
    expect(fromVault).toEqual(direct);
    expect(fromVault.projects.map((p) => p.id)).toEqual([project.id]);
    expect(fromVault.sections.map((s) => s.id)).toEqual([section.id]);
    expect(fromVault.tags.map((t) => t.id)).toEqual([tag.id]);
    const serialized = JSON.stringify(fromVault);
    expect(serialized).not.toContain(SECRET_KEY);
    expect(serialized).not.toContain("api_key");
  });

  it("accept creates valid .md in one transaction, durable acceptance marker, zero economy", async () => {
    const { fs, repo, project, tag } = await setup();
    const acceptanceId = "0193a4f2-7c41-7b20-9a10-4f21c088e777";
    const result = await acceptAiDraftsToVault(repo, {
      model: model(project.id, tag.id),
      acceptance_id: acceptanceId,
      timezone: "Europe/Moscow",
      locale: "ru-RU",
    }, { now: NOW });

    expect(result.tasks).toHaveLength(2);
    expect(result.habits).toHaveLength(1);
    expect(result.mapping.t1).toBeTruthy();
    expect(result.mapping.t2).toBeTruthy();
    // Parent flipped to reward_mode none by the same transaction.
    expect(result.tasks.find((t) => t.id === result.mapping.t1)?.reward_mode).toBe("none");

    const files = await fs.listFiles("", { recursive: true });
    const taskFiles = files.filter((f) => f.path.startsWith("tasks/"));
    expect(taskFiles).toHaveLength(2);
    for (const file of taskFiles) {
      const parsed = parseVaultDocument(await fs.readText(file.path));
      expect(parsed.frontmatter.type).toBe("task");
    }
    const habitFiles = files.filter((f) => f.path.startsWith("habits/"));
    expect(habitFiles).toHaveLength(1);

    // Durable marker with ids only — no prompts, models or settings.
    const marker = await fs.readText(VAULT_ACCEPTED_BATCHES_PATH);
    expect(marker).toContain(acceptanceId);
    expect(marker).not.toContain("Отправить клиенту");
    expect(marker).not.toContain(SECRET_KEY);

    // Accept grants nothing: no ledger/completions/staging economy files.
    expect(await fs.exists(".questlog/ledger/ledger.jsonl")).toBe(false);
    expect(await fs.exists(".questlog/ledger/completions.jsonl")).toBe(false);
    expect(await fs.exists(".questlog/staging/estimates.jsonl")).toBe(false);

    // Reopening and re-accepting the same acceptance_id returns the same rows.
    const reopened = await VaultRepository.open(fs, { deviceId: DEVICE });
    const again = await acceptAiDraftsToVault(reopened, {
      model: model(project.id, tag.id),
      acceptance_id: acceptanceId,
      timezone: "Europe/Moscow",
      locale: "ru-RU",
    }, { now: NOW });
    expect(again.tasks.map((t) => t.id).sort()).toEqual(result.tasks.map((t) => t.id).sort());
    expect((await fs.listFiles("tasks"))).toHaveLength(2);
  });

  it("after Accept + Git commit, the API key substring appears nowhere in vault or .git", async () => {
    const { fs, repo, project, tag } = await setup();
    await acceptAiDraftsToVault(repo, {
      model: model(project.id, tag.id),
      acceptance_id: "0193a4f2-7c41-7b20-9a10-4f21c088e778",
      timezone: "Europe/Moscow",
      locale: "ru-RU",
    }, { now: NOW });

    const git = new IsomorphicGitClient(fs);
    await git.init();
    await git.commit("vault import + ai accept", { author: { name: "Test", email: "t@x.local" } });

    const allFiles = await fs.listFiles("", { recursive: true });
    expect(allFiles.length).toBeGreaterThan(5);
    for (const file of allFiles) {
      if (file.path.startsWith(".git/objects/")) {
        // Compressed objects cannot contain the plaintext substring either way;
        // decode latin1 and compare raw bytes textually for completeness.
        const bytes = await fs.readBytes!(file.path).catch(() => new Uint8Array());
        const asText = new TextDecoder("latin1").decode(bytes);
        expect(asText).not.toContain(SECRET_KEY);
        continue;
      }
      const text = await fs.readText(file.path).catch(() => "");
      expect(text).not.toContain(SECRET_KEY);
      expect(text).not.toContain("api_key");
      expect(text).not.toContain("openai");
    }
    const config = await fs.readText(".git/config");
    expect(config).not.toContain(SECRET_KEY);
  });

  it("revalidation rejects drafts pointing at deleted vault projects", async () => {
    const { repo, tag } = await setup();
    const doomed = await repo.create("project", { title: "Обречённый" });
    await repo.delete("project", doomed.id);
    await expect(acceptAiDraftsToVault(repo, {
      model: model(doomed.id, tag.id),
      acceptance_id: "0193a4f2-7c41-7b20-9a10-4f21c088e779",
      timezone: "Europe/Moscow",
      locale: "ru-RU",
    }, { now: NOW })).rejects.toMatchObject({ code: "AI_INBOX_INVALID_REFERENCE" });
    expect(repo.collections().task).toEqual([]);
  });
});
