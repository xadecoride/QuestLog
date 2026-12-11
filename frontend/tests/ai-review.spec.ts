import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";

// 4.2.05 — Review/Accept (CLAUDE.md §5.11 / ADR-032). AI creates drafts only:
// nothing appears in tasks/habits before Accept, Accept is one transaction
// (parents→children) with an in-memory `draft_id→id` mapping, and the device-
// local draft, settings/key and backup formats are untouched.

const KEY = "sk-adapter-secret-999";
const INPUT_TEXT = "Завтра отправить клиенту предложение: сначала собрать смету, потом написать текст. Еще оплатить интернет до пятницы и купить молоко с яйцами. С завтрашнего дня делать зарядку по будням.";

type Captured = { method: string; url: string; body: string | null; headers: Record<string, string> };

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const draft = (page: Page) => page.getByRole("textbox", { name: "AI-инбокс — черновик", exact: true });
const draftStatus = (page: Page) => page.locator('[role="status"]').filter({ hasText: /^Черновик/ });

async function start(page: Page) {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
}

async function workspaceName(page: Page) {
  return page.evaluate(() => new Promise<string>((resolve, reject) => {
    const open = indexedDB.open("questlog::local-registry");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("workspaces", "readonly");
      const row = tx.objectStore("workspaces").get("active");
      tx.oncomplete = () => { db.close(); resolve((row.result as { workspace_id: string }).workspace_id); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));
}

/** Raw counts straight from the workspace IndexedDB (not the app's reactive view). */
async function counts(page: Page, workspace: string) {
  return page.evaluate((ws) => new Promise<Record<string, number>>((resolve, reject) => {
    const open = indexedDB.open(`questlog::${ws}`);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const stores = ["tasks", "habits", "sync_queue", "schedule_revisions", "activity_completions", "economy_ledger", "projects", "tags"];
      const tx = db.transaction(stores, "readonly");
      const out: Record<string, IDBRequest<number>> = {};
      for (const store of stores) out[store] = tx.objectStore(store).count();
      tx.oncomplete = () => { db.close(); resolve(Object.fromEntries(Object.entries(out).map(([key, request]) => [key, request.result]))); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }), workspace);
}

async function idsOf(page: Page, workspace: string) {
  return page.evaluate((ws) => new Promise<{ projects: Array<{ id: string; title: string }>; tags: Array<{ id: string; title: string }> }>((resolve, reject) => {
    const open = indexedDB.open(`questlog::${ws}`);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(["projects", "tags"], "readonly");
      const projects = tx.objectStore("projects").getAll();
      const tags = tx.objectStore("tags").getAll();
      tx.oncomplete = () => { db.close(); resolve({ projects: projects.result as never, tags: tags.result as never }); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }), workspace);
}

async function ensureProjectAndTag(page: Page) {
  await page.getByRole("button", { name: "Новый проект", exact: true }).click();
  const projectDialog = page.getByRole("dialog", { name: "Новый проект", exact: true });
  await expect(projectDialog).toBeVisible();
  await projectDialog.getByLabel("Название проекта", { exact: true }).fill("Работа");
  await projectDialog.getByRole("button", { name: "Создать проект", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  await page.getByRole("button", { name: "Теги", exact: true }).click();
  const tagDialog = page.getByRole("dialog", { name: "Теги", exact: true });
  await expect(tagDialog).toBeVisible();
  await tagDialog.getByLabel("Название нового тега", { exact: true }).fill("Клиент");
  await tagDialog.getByRole("button", { name: "Создать тег", exact: true }).click();
  await expect(tagDialog.getByLabel("Название нового тега", { exact: true })).toHaveValue("");
  await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
}

async function saveSettingsWithConsent(page: Page) {
  await page.getByRole("button", { name: "AI и ключи", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "AI и ключи", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
}

async function routeChat(page: Page, url: string, captured: Captured[], body: unknown) {
  await page.route(url, async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "authorization, content-type, accept" } });
      return;
    }
    captured.push({ method: request.method(), url: request.url(), body: request.postData(), headers });
    // Keep the accepting state visible long enough to assert it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
  });
}

function providerResponse(fixture: unknown) {
  return { choices: [{ message: { role: "assistant", content: JSON.stringify(fixture) }, finish_reason: "stop" }], usage: { prompt_tokens: 120, completion_tokens: 64, total_tokens: 184 } };
}

// §5.8-style answer with a real project/tag from the workspace context. Task 1
// is a parent with one child; deleting it exercises the confirm-delete subtree
// path and leaves exactly 2 tasks + 1 habit for Accept.
function inboxFixture(projectId: string, tagId: string) {
  // Tomorrow in Europe/Moscow: the on-time forecast multiplier must not
  // depend on the calendar date the suite happens to run on.
  const moscowToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(new Date());
  const tomorrowDate = new Date(`${moscowToday}T00:00:00Z`);
  tomorrowDate.setUTCDate(tomorrowDate.getUTCDate() + 1);
  const dueDate = tomorrowDate.toISOString().slice(0, 10);
  return {
    schema_version: "1",
    tasks: [
      { draft_id: "t1", title: "Отправить клиенту предложение по QuestLog", description: "", project_id: projectId, section_id: null, parent_draft_id: null, tag_ids: [tagId], priority: "high", difficulty: "hard", scheduled_date: null, due_date: null, due_at: `${dueDate}T18:00:00+03:00`, timezone: "Europe/Moscow", recurrence: null },
      { draft_id: "t2", title: "Собрать смету для предложения", description: "", project_id: projectId, section_id: null, parent_draft_id: "t1", tag_ids: [tagId], priority: "high", difficulty: "medium", scheduled_date: null, due_date: null, due_at: null, timezone: "Europe/Moscow", recurrence: null },
      { draft_id: "t3", title: "Оплатить домашний интернет", description: "Сумма: 900 рублей.", project_id: null, section_id: null, parent_draft_id: null, tag_ids: [], priority: "medium", difficulty: "easy", scheduled_date: null, due_date: dueDate, due_at: null, timezone: "Europe/Moscow", recurrence: null },
      { draft_id: "t4", title: "Купить молоко и яйца", description: "", project_id: null, section_id: null, parent_draft_id: null, tag_ids: [], priority: "medium", difficulty: "easy", scheduled_date: null, due_date: null, due_at: null, timezone: "Europe/Moscow", recurrence: null },
    ],
    habits: [
      { draft_id: "h1", title: "Делать зарядку 10 минут", description: "", project_id: null, tag_ids: [], difficulty: "easy", recurrence: { dtstart_local: "2026-12-04T07:30:00", tzid: "Europe/Moscow", rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" } },
    ],
    warnings: ["Проект для «Дом» не найден — оставлено без проекта."],
  };
}

async function parseToReview(page: Page) {
  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await expect(draft(page)).toBeVisible();
  await draft(page).fill(INPUT_TEXT);
  await expect(draftStatus(page)).toHaveText("Черновик сохранён на устройстве");
  await page.getByRole("button", { name: "Разобрать с AI", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Проверка AI-черновиков", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function backup(page: Page) {
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  const promise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Скачать JSON-копию", exact: true }).click();
  const file = await promise;
  const path = await file.path();
  expect(path).not.toBeNull();
  return JSON.parse(await readFile(path!, "utf8"));
}

async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}

test("review accepts an edited tree in one transaction without awards or leaks", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await ensureProjectAndTag(page);

  const workspace = await workspaceName(page);
  const base = await counts(page, workspace);
  // The fresh workspace contains the project and tag from ensureProjectAndTag;
  // each entity.create wrote one outbox row, so sync_queue already has 2.
  expect(base.tasks).toBe(0);
  expect(base.habits).toBe(0);
  expect(base.sync_queue).toBe(2);
  expect(base.schedule_revisions).toBe(0);
  expect(base.activity_completions).toBe(0);
  expect(base.economy_ledger).toBe(0);
  expect(base.projects).toBe(1);
  expect(base.tags).toBe(1);

  const { projects, tags } = await idsOf(page, workspace);
  const projectId = projects.find((project) => project.title === "Работа")!.id;
  const tagId = tags.find((tag) => tag.title === "Клиент")!.id;

  await saveSettingsWithConsent(page);
  await routeChat(page, "https://api.openai.com/v1/chat/completions", captured, providerResponse(inboxFixture(projectId, tagId)));

  const dialog = await parseToReview(page);

  // Review shows the parsed tree, warnings and the local rpg-v1 forecast only.
  await expect(dialog.getByText("Задачи · 4", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Привычки · 1", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Черновиков: 5. Прогноз — не выплата; награда начисляется только после выполнения.", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Предупреждения модели" })).toContainText("Проект для «Дом» не найден");
  // t1 is a parent → reward_mode=none (0/0); t2 is medium/high on-time → 35/11;
  // the habit is easy at streak 1 → 15/5.
  await expect(dialog.getByText("Прогноз: +0 XP · 0 G · группа без отдельной награды", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Прогноз: +35 XP · 11 G", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Прогноз: +15 XP · 5 G · серия 1", { exact: true })).toBeVisible();

  // Nothing appears in tasks/habits before Accept.
  expect(await counts(page, workspace)).toEqual(base);

  // The parse request is one OpenAI-compatible POST: strict JSON schema name,
  // the key only in the Authorization header, no key in the body.
  const posts = captured.filter((entry) => entry.method === "POST");
  expect(posts).toHaveLength(1);
  const post = posts[0];
  expect(post!.url).toBe("https://api.openai.com/v1/chat/completions");
  expect(post!.url).not.toContain(KEY);
  expect(post!.headers.authorization).toBe(`Bearer ${KEY}`);
  const body = JSON.parse(post!.body!);
  expect(body.model).toBe("gpt-4.1-mini");
  expect(body.stream).toBe(false);
  expect(body.response_format).toEqual({ type: "json_schema", json_schema: expect.objectContaining({ strict: true, name: "questlog_inbox_parse" }) });
  expect(body.messages.length).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(body)).not.toContain(KEY);
  expect(JSON.stringify(body)).toContain(INPUT_TEXT);

  // Inline edit, then delete task 1 (subtree of 2: parent + one child).
  const taskOne = dialog.getByRole("article", { name: "Задача 1", exact: true });
  await taskOne.getByLabel("Название задачи 1", { exact: true }).fill("Отправить клиенту предложение (исправлено)");
  await expect(dialog.getByRole("button", { name: "Отменить изменения", exact: true })).toBeVisible();
  await taskOne.getByRole("button", { name: "Удалить задачу 1", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Вместе с этой задачей будет удалено дочерних черновиков: 1.");
  await dialog.getByRole("button", { name: "Удалить поддерево", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: /^Удалено черновиков: 2\.$/ })).toBeVisible();
  await expect(dialog.getByText("Задачи · 2", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Черновиков: 3. Прогноз — не выплата; награда начисляется только после выполнения.", { exact: true })).toBeVisible();

  // Accept is one atomic batch: two rapid clicks create one batch (acceptMemo
  // is the in-session guard; the button is replaced by the accepted section).
  const createButton = dialog.getByRole("button", { name: "Создать задачи", exact: true });
  // A real double-click fires two handlers synchronously; the second accept()
  // call hits the session memo and creates nothing extra.
  await createButton.evaluate((element) => { const button = element as HTMLElement; button.click(); button.click(); });
  await expect(dialog.getByRole("status").filter({ hasText: /^Создано задач: 2, привычек: 1\./ })).toBeVisible();
  await expect(page.locator('[role="status"]').filter({ hasText: /^AI-черновики сохранены: задач 2, привычек 1\.$/ })).toBeVisible();

  const after = await counts(page, workspace);
  expect(after.tasks).toBe(base.tasks + 2);
  expect(after.habits).toBe(base.habits + 1);
  expect(after.sync_queue).toBe(base.sync_queue + 3);
  expect(after.schedule_revisions).toBe(base.schedule_revisions + 1);
  expect(after.activity_completions).toBe(base.activity_completions);
  expect(after.economy_ledger).toBe(base.economy_ledger);
  expect(after.projects).toBe(base.projects);
  expect(after.tags).toBe(base.tags);

  await dialog.getByRole("button", { name: "Готово", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  // Reload persists entities and outbox; the device-local draft stays intact.
  await page.reload();
  await expect(quick(page)).toBeEnabled();
  await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Инбокс/ }).click();
  await expect(page.getByRole("button", { name: "Оплатить домашний интернет", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Купить молоко и яйца", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await expect(draft(page)).toHaveValue(INPUT_TEXT);
  await expect(draftStatus(page)).toHaveText("Черновик сохранён на устройстве");
  await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Привычки/ }).click();
  await expect(page.getByRole("button", { name: "Делать зарядку 10 минут", exact: true })).toBeVisible();

  // Secrets, the input text and the provider answer never reach backup, storage or cache.
  const copy = await backup(page);
  const serialized = JSON.stringify(copy);
  expect(serialized).not.toContain(KEY);
  expect(serialized).not.toContain(INPUT_TEXT);
  expect(serialized).not.toContain("draft_id");
  expect(serialized).not.toContain("Проект для «Дом» не найден");
  const stored = await page.evaluate(() => ({ local: JSON.stringify(Object.entries(localStorage)), session: JSON.stringify(Object.entries(sessionStorage)) }));
  expect(stored.local).not.toContain(KEY);
  expect(stored.local).not.toContain(INPUT_TEXT);
  expect(stored.session).not.toContain(KEY);
  expect(stored.session).not.toContain(INPUT_TEXT);
  const cacheUrls = await page.evaluate(async () => { const urls: string[] = []; for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(request.url); return urls; });
  expect(cacheUrls.some((url) => url.includes("/api/") || url.includes(KEY) || decodeURIComponent(url).includes(INPUT_TEXT))).toBe(false);
  await axe(page);
});

test("accept revalidates against a fresh context and refuses invalid edits without writing", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await ensureProjectAndTag(page);
  const workspace = await workspaceName(page);
  const base = await counts(page, workspace);
  const { projects, tags } = await idsOf(page, workspace);
  const projectId = projects.find((project) => project.title === "Работа")!.id;
  const tagId = tags.find((tag) => tag.title === "Клиент")!.id;
  await saveSettingsWithConsent(page);
  await routeChat(page, "https://api.openai.com/v1/chat/completions", captured, providerResponse(inboxFixture(projectId, tagId)));
  const dialog = await parseToReview(page);

  // An invalid timezone passes the inline editor but fails revalidation at Accept.
  await dialog.getByRole("article", { name: "Задача 1", exact: true }).getByLabel("Часовой пояс задачи 1", { exact: true }).fill("Not/AZone");
  await dialog.getByRole("button", { name: "Создать задачи", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Модель вернула невалидный черновик: структура, даты, расписание или дерево не соответствуют схеме. Ничего не сохранено.");
  // The review stays open with the edited tree; nothing was written.
  await expect(dialog.getByLabel("Часовой пояс задачи 1", { exact: true })).toHaveValue("Not/AZone");
  expect(await counts(page, workspace)).toEqual(base);
});

test("cancel keeps drafts in memory only; mobile review has no overflow", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await ensureProjectAndTag(page);
  const workspace = await workspaceName(page);
  const base = await counts(page, workspace);
  const { projects, tags } = await idsOf(page, workspace);
  const projectId = projects.find((project) => project.title === "Работа")!.id;
  const tagId = tags.find((tag) => tag.title === "Клиент")!.id;
  await saveSettingsWithConsent(page);
  await routeChat(page, "https://api.openai.com/v1/chat/completions", captured, providerResponse(inboxFixture(projectId, tagId)));
  const dialog = await parseToReview(page);

  // «Отменить изменения» is the explicit cancel affordance: it discards the
  // in-memory review directly (the dirty guard applies to X/Escape only).
  await dialog.getByRole("article", { name: "Задача 1", exact: true }).getByLabel("Название задачи 1", { exact: true }).fill("Изменено перед отменой");
  await dialog.getByRole("button", { name: "Отменить изменения", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(await counts(page, workspace)).toEqual(base);

  // Mobile: the saved draft survives reload and the review is usable at 390×844.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(quick(page)).toBeEnabled();
  const geometry = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, width: window.innerWidth }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await expect(draft(page)).toHaveValue(INPUT_TEXT);
  const mobileDialog = await parseToReview(page);
  const mobileGeometry = await mobileDialog.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, width: window.innerWidth }));
  expect(mobileGeometry.scrollWidth).toBeLessThanOrEqual(mobileGeometry.width);
  await axe(page);
  await mobileDialog.getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(await counts(page, workspace)).toEqual(base);
});

test("an in-flight parse can be cancelled without losing the draft", async ({ page }) => {
  await start(page);
  await ensureProjectAndTag(page);
  const workspace = await workspaceName(page);
  const base = await counts(page, workspace);
  await saveSettingsWithConsent(page);

  let requested = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("https://api.openai.com/v1/chat/completions", async (route) => {
    requested = true;
    await gate;
    // The browser aborts the request: fulfilling afterwards is expected to fail.
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" }).catch(() => {});
  });

  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await draft(page).fill(INPUT_TEXT);
  await expect(draftStatus(page)).toHaveText("Черновик сохранён на устройстве");
  await expect(page.getByText("до 3 минут", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Разобрать с AI", exact: true }).click();

  // The AI-inbox run has its own 180 s budget, so the UI must offer a cancel
  // control instead of freezing the composer for minutes (§5.10).
  const cancel = page.getByRole("button", { name: "Отменить разбор", exact: true });
  await expect(cancel).toBeVisible();
  await expect.poll(() => requested).toBe(true);
  await cancel.click();

  await expect(page.getByRole("button", { name: "Разобрать с AI", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(draft(page)).toHaveValue(INPUT_TEXT);
  expect(await counts(page, workspace)).toEqual(base);
  release();
});
