import { describe, expect, it } from "vitest";
import { DomainError, type DomainErrorCode } from "../domain/errors";
import {
  AI_CONTEXT_DESCRIPTION_LIMIT, AI_CONTEXT_JSON_LIMIT_BYTES, AI_CONTEXT_PROJECTS_LIMIT, AI_INBOX_INPUT_LIMIT,
  buildAiContext, buildInboxPrompt, type AiContext, type AiContextProjectSource, type AiContextSectionSource, type AiContextTagSource,
} from "./prompt";

const created = "2026-11-30T09:00:00.000Z";

function uuid(index: number): string {
  return `019af000-0000-7000-8000-${String(index).padStart(12, "0")}`;
}

function project(index: number, patch: Partial<AiContextProjectSource> = {}): AiContextProjectSource {
  return {
    id: uuid(index), title: `Проект ${index}`, description: `Описание ${index}`, sort_key: `P${String(index).padStart(3, "0")}`,
    archived_at: null, deleted_at: null, ...patch,
  };
}

function section(index: number, projectId: string, patch: Partial<AiContextSectionSource> = {}): AiContextSectionSource {
  return { id: uuid(10_000 + index), project_id: projectId, title: `Раздел ${index}`, sort_key: `S${String(index).padStart(3, "0")}`, deleted_at: null, ...patch };
}

function tag(index: number, patch: Partial<AiContextTagSource> = {}): AiContextTagSource {
  return { id: uuid(20_000 + index), title: `Тег ${index}`, deleted_at: null, ...patch };
}

function sources(patch: Partial<Parameters<typeof buildAiContext>[0]> = {}) {
  return {
    now: new Date("2026-11-30T12:00:00.000Z"),
    timezone: "Europe/Moscow",
    locale: "ru-RU",
    projects: [project(1)],
    sections: [section(1, uuid(1))],
    tags: [tag(1)],
    ...patch,
  };
}

async function expectCode(run: () => unknown, code: DomainErrorCode) {
  const failure = await Promise.resolve().then(run).then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(DomainError);
  expect((failure as DomainError).code).toBe(code);
}

describe("minimal AI context", () => {
  it("includes only active projects, their active sections and active tags", () => {
    const context = buildAiContext(sources({
      projects: [
        project(2, { sort_key: "B" }), project(1, { sort_key: "A" }),
        project(3, { archived_at: created }), project(4, { deleted_at: created }),
      ],
      sections: [
        section(2, uuid(2), { sort_key: "B" }), section(1, uuid(1), { sort_key: "A" }),
        section(3, uuid(1), { deleted_at: created }),
        section(4, uuid(3)),
      ],
      tags: [
        tag(2, { title: "Яблоко" }), tag(1, { title: "Арбуз" }), tag(3, { title: "Арбуз", deleted_at: created }),
        tag(4, { title: "Арбуз" }),
      ],
    }));

    expect(context.projects.map((item) => item.id)).toEqual([uuid(1), uuid(2)]);
    expect(context.sections).toEqual([
      { id: uuid(10_001), project_id: uuid(1), title: "Раздел 1" },
      { id: uuid(10_002), project_id: uuid(2), title: "Раздел 2" },
    ]);
    expect(context.tags.map((item) => item.id)).toEqual([uuid(20_001), uuid(20_004), uuid(20_002)]);
    expect(context).toMatchObject({ now: "2026-11-30T12:00:00.000Z", timezone: "Europe/Moscow", locale: "ru-RU" });
  });

  it("contains no task, journal, balance, ledger or secret fields", () => {
    const context = buildAiContext(sources());
    expect(Object.keys(context).sort()).toEqual(["locale", "now", "projects", "sections", "tags", "timezone"]);
    expect(Object.keys(context.projects[0]!).sort()).toEqual(["description", "id", "title"]);
    expect(Object.keys(context.sections[0]!).sort()).toEqual(["id", "project_id", "title"]);
    expect(Object.keys(context.tags[0]!).sort()).toEqual(["id", "title"]);
    expect(JSON.stringify(context)).not.toMatch(/xp|gold|balance|ledger|api_key|secret|input_text/i);
  });

  it("is deterministic for the same workspace snapshot", () => {
    const input = sources({ projects: [project(2, { sort_key: "B" }), project(1, { sort_key: "A" })] });
    expect(JSON.stringify(buildAiContext(input))).toBe(JSON.stringify(buildAiContext(input)));
  });

  it("truncates long descriptions by code points without splitting surrogate pairs", () => {
    const description = "😀".repeat(AI_CONTEXT_DESCRIPTION_LIMIT + 1);
    const context = buildAiContext(sources({ projects: [project(1, { description })] }));
    const stored = context.projects[0]!.description;
    expect(Array.from(stored)).toHaveLength(AI_CONTEXT_DESCRIPTION_LIMIT);
    expect(stored.endsWith("😀")).toBe(true);
    expect(stored.length).toBe(AI_CONTEXT_DESCRIPTION_LIMIT * 2);
  });

  it("rejects a section that references an unknown project", async () => {
    await expectCode(() => buildAiContext(sources({ sections: [section(1, uuid(99))] })), "AI_INVALID_REQUEST");
  });

  it("rejects duplicate IDs and invalid locale, timezone or now", async () => {
    await expectCode(() => buildAiContext(sources({ projects: [project(1), project(1)] })), "AI_INVALID_REQUEST");
    await expectCode(() => buildAiContext(sources({ locale: "123" })), "AI_INVALID_REQUEST");
    await expectCode(() => buildAiContext(sources({ timezone: "Mars/Olympus" })), "AI_INVALID_REQUEST");
    await expectCode(() => buildAiContext(sources({ now: "not-a-date" })), "AI_INVALID_REQUEST");
  });

  it("rejects too many projects and an oversized JSON instead of truncating", async () => {
    const many = Array.from({ length: AI_CONTEXT_PROJECTS_LIMIT + 1 }, (_, index) => project(index + 1));
    await expectCode(() => buildAiContext(sources({ projects: many, sections: [] })), "AI_CONTEXT_TOO_LARGE");

    const heavy = Array.from({ length: AI_CONTEXT_PROJECTS_LIMIT }, (_, index) =>
      project(index + 1, { description: "ж".repeat(AI_CONTEXT_DESCRIPTION_LIMIT) }));
    await expectCode(() => buildAiContext(sources({ projects: heavy, sections: [] })), "AI_CONTEXT_TOO_LARGE");
  });
});

describe("inbox prompt assembly", () => {
  const context = () => buildAiContext(sources());

  it("splits the approved prompt into system and user without regex substitutions", () => {
    const prompt = buildInboxPrompt({ context: context(), inputText: "  Купить молоко завтра  ", customInstructions: "Пиши кратко $& {{INPUT_TEXT}}" });

    expect(prompt.user).toBe("Купить молоко завтра");
    expect(prompt.system).toContain("Ты — структурирующий помощник QuestLog.");
    expect(prompt.system).toContain('schema_version всегда "1"');
    expect(prompt.system).toContain(`CONTEXT:\n${JSON.stringify(context())}`);
    expect(prompt.system).toContain("USER_PREFERENCES:\nПиши кратко $& {{INPUT_TEXT}}");
    expect(prompt.system).not.toContain("{{CONTEXT_JSON}}");
    expect(prompt.system).not.toContain("{{USER_CUSTOM_INSTRUCTIONS}}");
    expect(prompt.system).not.toContain("INPUT_TEXT:\n");
    expect(prompt.user).not.toContain("CONTEXT:");
  });

  it("uses a fixed fallback for blank custom instructions", () => {
    const prompt = buildInboxPrompt({ context: context(), inputText: "Задача", customInstructions: "   " });
    expect(prompt.system).toContain("USER_PREFERENCES:\nНет дополнительных инструкций.");
  });

  it("does not include tasks, keys or an input marker in the system message", () => {
    const prompt = buildInboxPrompt({ context: context(), inputText: "Секрет", customInstructions: "" });
    expect(prompt.system).not.toContain("Секрет");
    expect(prompt.system).not.toMatch(/api[_-]?key|sk-/i);
    expect(prompt.user).toBe("Секрет");
  });

  it("rejects empty, oversized or non-string input and oversized instructions", async () => {
    await expectCode(() => buildInboxPrompt({ context: context(), inputText: "   ", customInstructions: "" }), "AI_INVALID_REQUEST");
    await expectCode(() => buildInboxPrompt({ context: context(), inputText: "a".repeat(AI_INBOX_INPUT_LIMIT + 1), customInstructions: "" }), "AI_INVALID_REQUEST");
    await expectCode(() => buildInboxPrompt({ context: context(), inputText: 42 as unknown as string, customInstructions: "" }), "AI_INVALID_REQUEST");
    await expectCode(() => buildInboxPrompt({ context: context(), inputText: "task", customInstructions: "x".repeat(20_001) }), "AI_INVALID_REQUEST");
  });

  it("rejects a context object that bypasses schema or byte limits", async () => {
    const invalid = { ...context(), projects: [{ id: uuid(1), title: "P", description: "D", extra: true }] } as unknown as ReturnType<typeof context>;
    await expectCode(() => buildInboxPrompt({ context: invalid, inputText: "task", customInstructions: "" }), "AI_INVALID_REQUEST");

    const oversized: AiContext = {
      now: "2026-11-30T12:00:00.000Z", timezone: "Europe/Moscow", locale: "ru-RU",
      projects: Array.from({ length: AI_CONTEXT_PROJECTS_LIMIT }, (_, index) => ({ id: uuid(index + 1), title: "P", description: "ж".repeat(300) })),
      sections: [], tags: [],
    };
    expect(new TextEncoder().encode(JSON.stringify(oversized)).length).toBeGreaterThan(AI_CONTEXT_JSON_LIMIT_BYTES);
    await expectCode(() => buildInboxPrompt({ context: oversized, inputText: "task", customInstructions: "" }), "AI_CONTEXT_TOO_LARGE");
  });
});
