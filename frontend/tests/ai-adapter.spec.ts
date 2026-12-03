import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";

const KEY = "sk-adapter-secret-999";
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

async function routeChat(page: Page, url: string, captured: Captured[], fulfill: { status: number; body: unknown }) {
  await page.route(url, async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "authorization, content-type, accept" } });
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

test("structured probe runs only on demand, sends synthetic JSON and keeps key/task text out of payload and backup", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await quick(page).fill(TASK);
  await quick(page).press("Enter");

  const dialog = await openAi(page);
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();

  // Saving a key is not consent: the chat probe stays disabled and no request is made.
  const probeButton = dialog.getByRole("button", { name: "Проверить structured output", exact: true });
  await expect(probeButton).toBeDisabled();
  await expect(dialog.getByText("Нужно сохраненное согласие: проверка отправляет синтетический текст провайдеру.", { exact: true })).toBeVisible();
  expect(captured).toEqual([]);

  await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  await expect(probeButton).toBeEnabled();

  const success = { choices: [{ message: { role: "assistant", content: '{"ok":true,"note":"ready"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } };
  await routeChat(page, "https://api.openai.com/v1/chat/completions", captured, { status: 200, body: success });
  await probeButton.click();
  await expect(dialog.getByText(/Structured output подтвержден за \d+ мс; режим native_json_schema; JSON валиден\./)).toBeVisible();
  await expect(dialog.getByText("Режим: native_json_schema; JSON валиден; ответ «ready». Токенов: 15.", { exact: true })).toBeVisible();
  await axe(page);

  const post = captured.find((entry) => entry.method === "POST");
  expect(post).toBeTruthy();
  expect(post!.url).toBe("https://api.openai.com/v1/chat/completions");
  expect(post!.url).not.toContain(KEY);
  expect(post!.headers.authorization).toBe(`Bearer ${KEY}`);
  const body = JSON.parse(post!.body!);
  expect(body.model).toBe("gpt-4.1-mini");
  expect(body.stream).toBe(false);
  expect(body.temperature).toBe(0);
  expect(body.max_tokens).toBe(128);
  expect(body.response_format).toEqual({ type: "json_schema", json_schema: expect.objectContaining({ strict: true, name: "questlog_structured_probe" }) });
  expect(body.messages).toHaveLength(2);
  expect(JSON.stringify(body)).not.toContain(TASK);
  expect(JSON.stringify(body)).not.toContain(KEY);

  // A rate limit is reported as a safe message, never with the key or response body.
  await routeChat(page, "https://api.openai.com/v1/chat/completions", captured, { status: 429, body: { error: { message: `slow down ${KEY}` } } });
  await probeButton.click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("ограничил частоту запросов");
  await expect(alert).not.toContainText(KEY);

  await close(page);
  const copy = await backup(page);
  expect(JSON.stringify(copy)).not.toContain(KEY);

  const stored = await page.evaluate(() => ({ local: JSON.stringify(Object.entries(localStorage)), session: JSON.stringify(Object.entries(sessionStorage)) }));
  expect(stored.local).not.toContain(KEY);
  expect(stored.session).not.toContain(KEY);
});

test("Anthropic probe uses the Messages API, tool_use and the browser CORS opt-in without leaking task text or key", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await quick(page).fill(TASK);
  await quick(page).press("Enter");

  const dialog = await openAi(page);
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "Anthropic", exact: true }).click();
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  expect(captured).toEqual([]);

  await page.route("https://api.anthropic.com/v1/messages", async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    if (request.method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "content-type, accept, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access",
        },
      });
      return;
    }
    captured.push({ method: request.method(), url: request.url(), body: request.postData(), headers });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({
        content: [{ type: "tool_use", id: "toolu_1", name: "questlog_structured_probe", input: { ok: true, note: "ready" } }],
        stop_reason: "tool_use",
        usage: { input_tokens: 11, output_tokens: 4 },
      }),
    });
  });

  const probeButton = dialog.getByRole("button", { name: "Проверить structured output", exact: true });
  await expect(probeButton).toBeEnabled();
  await probeButton.click();
  await expect(dialog.getByText(/Structured output подтвержден за \d+ мс; режим tool_use; JSON валиден\./)).toBeVisible();
  await expect(dialog.getByText("Режим: tool_use; JSON валиден; ответ «ready». Токенов: 15.", { exact: true })).toBeVisible();
  await axe(page);

  const post = captured.find((entry) => entry.method === "POST");
  expect(post).toBeTruthy();
  expect(post!.url).toBe("https://api.anthropic.com/v1/messages");
  expect(post!.url).not.toContain(KEY);
  expect(post!.headers["x-api-key"]).toBe(KEY);
  expect(post!.headers.authorization).toBeUndefined();
  expect(post!.headers["anthropic-version"]).toBe("2023-06-01");
  expect(post!.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");

  const body = JSON.parse(post!.body!);
  expect(body.model).toBe("claude-sonnet-4-5");
  expect(body.stream).toBe(false);
  expect(body.max_tokens).toBe(128);
  expect(body.temperature).toBe(0);
  expect(body.messages).toHaveLength(1);
  expect(body.messages[0].role).toBe("user");
  expect(body.system).toContain("connectivity probe");
  expect(body.tools).toEqual([expect.objectContaining({ name: "questlog_structured_probe", input_schema: expect.objectContaining({ required: ["ok", "note"] }) })]);
  expect(body.tool_choice).toEqual({ type: "tool", name: "questlog_structured_probe" });
  expect(body.response_format).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain(TASK);
  expect(JSON.stringify(body)).not.toContain(KEY);

  await close(page);
});
