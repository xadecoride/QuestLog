import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const KEY = "sk-connection-secret-789";
const TASK = "Секретная задача не для провайдера";

type Captured = { method: string; url: string; body: string | null; headers: Record<string, string> };

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
async function start(page: Page) { await page.goto("/"); await expect(quick(page)).toBeEnabled(); }
async function openAi(page: Page) {
  await page.getByRole("button", { name: "AI и ключи", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "AI и ключи", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Провайдер", exact: true })).toBeEnabled();
  return dialog;
}
async function close(page: Page) { await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden(); }
async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}
async function backup(page: Page) {
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  const promise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Скачать JSON-копию", exact: true }).click();
  const file = await promise;
  return JSON.parse(await readFile((await file.path())!, "utf8"));
}

async function routeModels(page: Page, url: string, captured: Captured[], fulfill: { status: number; body: unknown }) {
  await page.route(url, async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-allow-headers": "authorization, accept, x-api-key, anthropic-version" } });
      return;
    }
    captured.push({ method: request.method(), url: request.url(), body: request.postData(), headers });
    await route.fulfill({
      status: fulfill.status,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(fulfill.body),
    });
  });
}

test("connection test lists models only on demand, sends no task text and reports a rejected key safely", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await quick(page).fill(TASK);
  await quick(page).press("Enter");

  const dialog = await openAi(page);
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "Ollama (локальный)", exact: true }).click();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();

  // Saving alone performs no network request.
  expect(captured).toEqual([]);

  await routeModels(page, "http://127.0.0.1:11434/api/tags", captured, { status: 200, body: { models: [{ name: "llama3.2" }, { name: "qwen2.5" }] } });
  await dialog.getByRole("button", { name: "Проверить подключение", exact: true }).click();
  await expect(dialog.getByText(/Подключение подтверждено за \d+ мс; моделей в списке: 2\./, { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Заявленные возможности: JSON Schema — да, tool use — да, JSON mode — да/)).toBeVisible();
  await axe(page);

  expect(captured).toHaveLength(1);
  expect(captured[0]!.method).toBe("GET");
  expect(captured[0]!.url).toBe("http://127.0.0.1:11434/api/tags");
  expect(captured[0]!.body).toBeNull();
  expect(JSON.stringify(captured[0]!.headers)).not.toContain(TASK);
  expect(captured[0]!.url).not.toContain(TASK);

  // The returned list becomes a model picker; the choice is not stored until Save.
  const models = dialog.getByRole("combobox", { name: "Модели провайдера (2)", exact: true });
  await expect(models).toBeVisible();
  await models.click();
  await page.getByRole("option", { name: "qwen2.5", exact: true }).click();
  await expect(dialog.getByLabel("Модель", { exact: true })).toHaveValue("qwen2.5");
  await expect(dialog.getByText("Сначала сохраните настройки: проверка использует сохраненные значения.", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();

  // A cloud provider with a rejected key must not leak the key or the response body.
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "OpenAI", exact: true }).click();
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByLabel("API-ключ", { exact: true })).toHaveValue("");
  await expect(dialog.getByText("Ключ сохранен на этом устройстве. Сохраненный ключ не отображается.", { exact: true })).toBeVisible();

  await routeModels(page, "https://api.openai.com/v1/models", captured, { status: 401, body: { error: { message: `invalid key ${KEY}` } } });
  await dialog.getByRole("button", { name: "Проверить подключение", exact: true }).click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("Провайдер отклонил ключ");
  await expect(alert).not.toContainText(KEY);
  await expect(dialog.getByText(/Подключение подтверждено/)).toBeHidden();
  await axe(page);

  const cloud = captured.filter((entry) => entry.method === "GET" && entry.url.includes("api.openai.com"));
  expect(cloud).toHaveLength(1);
  expect(cloud[0]!.url).toBe("https://api.openai.com/v1/models");
  expect(cloud[0]!.body).toBeNull();
  expect(cloud[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(cloud[0]!.url).not.toContain(KEY);
  expect(cloud[0]!.body ?? "").not.toContain(TASK);

  const stored = await page.evaluate(() => ({ local: JSON.stringify(Object.entries(localStorage)), session: JSON.stringify(Object.entries(sessionStorage)) }));
  expect(stored.local).not.toContain(KEY);
  expect(stored.session).not.toContain(KEY);

  await close(page);
  const copy = await backup(page);
  expect(JSON.stringify(copy)).not.toContain(KEY);
  expect(JSON.stringify(copy)).not.toContain("qwen2.5");
});

test("a large provider catalog keeps the saved model selectable and reports how many are hidden", async ({ page }) => {
  const captured: Captured[] = [];
  const late = "nvidia/late-model-550b:free";
  const catalog = Array.from({ length: 250 }, (_, index) => ({ id: `vendor/model-${index}` }));
  catalog[240] = { id: late };

  await start(page);
  const dialog = await openAi(page);
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "OpenRouter", exact: true }).click();
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByLabel("Модель", { exact: true }).fill(late);
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();

  await routeModels(page, "https://openrouter.ai/api/v1/models", captured, { status: 200, body: { data: catalog } });
  await dialog.getByRole("button", { name: "Проверить подключение", exact: true }).click();
  await expect(dialog.getByText(/Подключение подтверждено за \d+ мс; моделей в каталоге: 250, показано: 200\./, { exact: true })).toBeVisible();
  // A saved model outside the first page of the catalog is still found, so the
  // status must not claim it is missing.
  await expect(dialog.getByText(/не найдена в каталоге/)).toHaveCount(0);

  const models = dialog.getByRole("combobox", { name: "Модели провайдера (200 из 250)", exact: true });
  await expect(models).toBeVisible();
  await models.click();
  // The saved model is pinned first, so the user can re-pick it without scrolling.
  await expect(page.getByRole("option").first()).toHaveText(late);
  await page.keyboard.press("Escape");
  await expect(dialog.getByLabel("Модель", { exact: true })).toHaveValue(late);
  await axe(page);

  expect(captured).toHaveLength(1);
  expect(captured[0]!.method).toBe("GET");
  expect(captured[0]!.url).toBe("https://openrouter.ai/api/v1/models");
  expect(captured[0]!.body).toBeNull();
  expect(captured[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(captured[0]!.url).not.toContain(KEY);
  await close(page);
});

test("production CSP permits custom HTTPS but not arbitrary plaintext", async () => {
  const caddyfile = await readFile(resolve(process.cwd(), "../deployment/Caddyfile"), "utf8");
  const csp = caddyfile.match(/Content-Security-Policy "([^"]+)"/)![1]!;
  const connect = csp.match(/connect-src ([^;]+)/)![1]!.split(" ");
  for (const origin of ["https://api.openai.com", "https://api.anthropic.com", "https://openrouter.ai", "https://api.deepseek.com", "https://api.moonshot.cn", "http://127.0.0.1:11434", "http://localhost:11434"]) {
    expect(connect).toContain(origin);
  }
  expect(connect).not.toContain("*");
  expect(connect).toContain("https:");
  expect(connect).not.toContain("http:");
});
