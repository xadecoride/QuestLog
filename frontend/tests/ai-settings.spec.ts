import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const KEY = "sk-test-secret-123";
const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
async function start(page: Page) { await page.goto("/"); await expect(quick(page)).toBeEnabled(); }
async function openAi(page: Page) { await page.getByRole("button", { name: "AI и ключи", exact: true }).click(); const dialog = page.getByRole("dialog", { name: "AI и ключи", exact: true }); await expect(dialog).toBeVisible(); await expect(dialog.getByRole("combobox", { name: "Провайдер", exact: true })).toBeEnabled(); return dialog; }
async function close(page: Page) { await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden(); }
async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze(); expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}
async function backup(page: Page) {
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  const promise = page.waitForEvent("download"); await page.getByRole("button", { name: "Скачать JSON-копию", exact: true }).click();
  const file = await promise; return JSON.parse(await readFile((await file.path())!, "utf8"));
}

test("AI settings keep a device-local key with explicit consent, hide it after reload and never send or back it up", async ({ page }) => {
  test.setTimeout(120_000); // CI runner is ~2x slower; assertion set is unchanged.
  const errors: string[] = [], requests: Array<{ url: string; method: string }> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push({ url: request.url(), method: request.method() }));
  await start(page);
  const dialog = await openAi(page);
  await expect(dialog.locator('[aria-label="Контекст для AI-инбокса"]')).toContainText("Журнал, баланс и ключ не отправляются");
  await axe(page);

  await dialog.getByLabel("Базовый URL", { exact: true }).fill("https://example.com/v1/");
  await dialog.getByLabel("Модель", { exact: true }).fill("test-model");
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await expect(dialog.getByLabel("API-ключ", { exact: true })).toHaveAttribute("type", "password");
  await dialog.getByRole("button", { name: "Показать введенный ключ", exact: true }).click();
  await expect(dialog.getByLabel("API-ключ", { exact: true })).toHaveAttribute("type", "text");
  await expect(dialog.getByLabel("API-ключ", { exact: true })).toHaveValue(KEY);
  await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  await close(page);

  await page.reload(); await expect(quick(page)).toBeEnabled();
  const reopened = await openAi(page);
  await expect(reopened.getByLabel("Базовый URL", { exact: true })).toHaveValue("https://example.com/v1");
  await expect(reopened.getByLabel("Модель", { exact: true })).toHaveValue("test-model");
  await expect(reopened.getByLabel("API-ключ", { exact: true })).toHaveValue("");
  await expect(reopened.getByText("Ключ сохранен на этом устройстве. Сохраненный ключ не отображается.", { exact: true })).toBeVisible();
  await expect(reopened.getByRole("checkbox", { name: /Я понимаю/ })).toBeChecked();

  // The task/root backup never includes device-local AI settings or the key.
  await close(page);
  await quick(page).fill("Без ключа в копии"); await quick(page).press("Enter");
  const copy = await backup(page); expect(JSON.stringify(copy)).not.toContain(KEY); expect(JSON.stringify(copy)).not.toContain("test-model");
  await close(page);
  const stored = await page.evaluate(() => ({ local: JSON.stringify(Object.entries(localStorage)), session: JSON.stringify(Object.entries(sessionStorage)) }));
  expect(stored.local).not.toContain(KEY); expect(stored.session).not.toContain(KEY);
  const databases = await page.evaluate(async () => (await indexedDB.databases()).map((item) => item.name ?? ""));
  expect(databases).toContain("questlog::ai-settings");
  // The service worker shell cache must not contain the device-local key either.
  const cached = await page.evaluate(async () => {
    const chunks: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        chunks.push(request.url);
        const response = await cache.match(request);
        if (response) chunks.push(await response.clone().text());
      }
    }
    return chunks.join("\n");
  });
  expect(cached).not.toContain(KEY);

  // Changing the destination invalidates consent and requires a second explicit confirmation.
  const changed = await openAi(page);
  await changed.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "Ollama (локальный)", exact: true }).click();
  await expect(changed.getByLabel("Базовый URL", { exact: true })).toHaveValue("http://127.0.0.1:11434");
  await expect(changed.getByRole("checkbox", { name: /Я понимаю/ })).not.toBeChecked();
  await changed.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await changed.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(changed.getByText(/согласие сброшено/)).toBeVisible();
  await expect(changed.getByRole("checkbox", { name: /Я понимаю/ })).not.toBeChecked();
  await changed.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await changed.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(changed.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  await expect(changed.getByRole("checkbox", { name: /Я понимаю/ })).toBeChecked();

  // Only HTTPS or loopback HTTP destinations are accepted; the failed save keeps the previous record.
  await changed.getByLabel("Базовый URL", { exact: true }).fill("http://example.com/v1");
  await changed.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(changed.getByRole("alert")).toContainText("Проверьте провайдера");
  await changed.getByLabel("Базовый URL", { exact: true }).fill("http://127.0.0.1:11434");
  await expect(changed.getByRole("alert")).toBeHidden();

  // Changing provider must not forward the previous provider's key.
  await expect(changed.getByRole("button", { name: "Очистить ключ", exact: true })).toBeDisabled();
  await changed.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await changed.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await changed.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await changed.getByRole("button", { name: "Очистить ключ", exact: true }).click();
  await expect(changed.getByText("Ключ удален с этого устройства. Остальные настройки сохранены.", { exact: true })).toBeVisible();
  await expect(changed.getByText("Ключ не задан. Без ключа облачный провайдер недоступен.", { exact: true })).toBeVisible();
  await axe(page);
  await close(page);

  // Reload keeps the cleared key and the confirmed Ollama destination without any network call.
  await page.reload(); await expect(quick(page)).toBeEnabled();
  const final = await openAi(page);
  await expect(final.getByLabel("Базовый URL", { exact: true })).toHaveValue("http://127.0.0.1:11434");
  await expect(final.getByText("Ключ не задан. Без ключа облачный провайдер недоступен.", { exact: true })).toBeVisible();
  await expect(final.getByRole("checkbox", { name: /Я понимаю/ })).toBeChecked();
  await close(page);

  expect(requests.filter((request) => /example\.com|api\.openai\.com|openrouter\.ai|api\.deepseek\.com|moonshot|11434/.test(request.url))).toEqual([]);
  expect(requests.filter((request) => request.method !== "GET" && !request.url.includes("/api/healthz"))).toEqual([]);
  expect(errors).toEqual([]);
});

test("AI settings dialog is keyboard reachable on mobile without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await start(page);
  await page.getByRole("button", { name: "Открыть навигацию", exact: true }).click();
  await page.getByRole("button", { name: "AI и ключи", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "AI и ключи", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Провайдер", exact: true })).toBeEnabled();
  await expect(dialog.locator('[aria-label="Контекст для AI-инбокса"]')).toContainText("Журнал, баланс и ключ не отправляются");
  const height = await dialog.getByLabel("API-ключ", { exact: true }).evaluate((element) => element.getBoundingClientRect().height);
  expect(height).toBeGreaterThanOrEqual(43);
  const checkHeight = await dialog.getByRole("button", { name: "Проверить подключение", exact: true }).evaluate((element) => element.getBoundingClientRect().height);
  expect(checkHeight).toBeGreaterThanOrEqual(43);
  const probeHeight = await dialog.getByRole("button", { name: "Проверить structured output", exact: true }).evaluate((element) => element.getBoundingClientRect().height);
  expect(probeHeight).toBeGreaterThanOrEqual(43);
  const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await dialog.getByLabel("Модель", { exact: true }).fill("mobile-model");
  await expect(dialog.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeEnabled();
  await axe(page);
  await dialog.getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  await expect(page.getByRole("button", { name: "Не сохранять и закрыть", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Не сохранять и закрыть", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("custom provider lets the user point at an OpenAI-compatible endpoint with its own base URL and key", async ({ page }) => {
  const requests: Array<{ url: string; method: string }> = [];
  page.on("request", (request) => requests.push({ url: request.url(), method: request.method() }));
  await start(page);
  const dialog = await openAi(page);

  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "Custom (OpenAI-совместимый)", exact: true }).click();
  // A custom endpoint has no preset: both fields start empty and Save stays disabled.
  await expect(dialog.getByLabel("Базовый URL", { exact: true })).toHaveValue("");
  await expect(dialog.getByLabel("Модель", { exact: true })).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "Сохранить настройки", exact: true })).toBeDisabled();
  await expect(dialog.locator('[aria-label="Custom endpoint"]')).toContainText("/chat/completions");
  await expect(dialog.locator('[aria-label="Custom endpoint"]')).toContainText("Введите ID модели вручную");

  await dialog.getByLabel("Базовый URL", { exact: true }).fill("https://llm.example.com/v1");
  await dialog.getByLabel("Модель", { exact: true }).fill("my-model");
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  await close(page);

  // Saving settings performs no network calls at all.
  expect(requests.some((entry) => entry.method !== "GET" && entry.url.includes("healthz"))).toBe(false);
  expect(requests.filter((entry) => entry.url.includes("chat/completions") || entry.url.includes("/models")).length).toBe(0);

  await page.reload(); await expect(quick(page)).toBeEnabled();
  const reopened = await openAi(page);
  await expect(reopened.getByRole("combobox", { name: "Провайдер", exact: true })).toHaveText("Custom (OpenAI-совместимый)");
  await expect(reopened.getByLabel("Базовый URL", { exact: true })).toHaveValue("https://llm.example.com/v1");
  await expect(reopened.getByLabel("Модель", { exact: true })).toHaveValue("my-model");
  await expect(reopened.getByLabel("API-ключ", { exact: true })).toHaveValue("");
  await expect(reopened.getByRole("checkbox", { name: /Я понимаю/ })).toBeChecked();
  await close(page);

  const copy = await backup(page);
  expect(JSON.stringify(copy)).not.toContain(KEY);
  expect(JSON.stringify(copy)).not.toContain("llm.example.com");
  await close(page);
  await axe(page);
});

test("a reachable endpoint without CORS headers is reported as AI_CORS_BLOCKED, not as a network failure", async ({ page }) => {
  const seen: Array<{ method: string; url: string; authorization: string | null }> = [];
  // A real cross-origin (different port) server with no Access-Control-Allow-Origin:
  // route interception cannot reproduce CORS, because fulfill() bypasses the check.
  const server = createServer((request, response) => {
    seen.push({
      method: request.method ?? "",
      url: request.url ?? "",
      authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : null,
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "no-cors-model" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await start(page);
    const dialog = await openAi(page);
    await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
    await page.getByRole("option", { name: "Custom (OpenAI-совместимый)", exact: true }).click();
    await dialog.getByLabel("Базовый URL", { exact: true }).fill(`http://127.0.0.1:${port}/v1`);
    await dialog.getByLabel("Модель", { exact: true }).fill("no-cors-model");
    await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
    await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
    await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
    await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();

    // The host answers, so a dead-network message would be wrong.
    await dialog.getByRole("button", { name: "Загрузить список моделей", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("запрещает браузерные запросы");
    await expect(dialog.getByRole("alert")).toContainText("Access-Control-Allow-Origin");
    await expect(dialog.getByRole("alert")).not.toContainText(KEY);

    const models = seen.filter((entry) => entry.url === "/v1/models");
    expect(models.length).toBeGreaterThan(0);
    // The only request that may carry the key is the CORS-mode one the browser refused to deliver.
    const keyed = seen.filter((entry) => entry.authorization !== null);
    expect(keyed.every((entry) => entry.url === "/v1/models" && entry.authorization === `Bearer ${KEY}`)).toBe(true);
    // The reachability probe is a keyless origin GET.
    const probe = seen.find((entry) => entry.method === "GET" && entry.url === "/");
    expect(probe).toBeTruthy();
    expect(probe!.authorization).toBeNull();
    await axe(page);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a complete endpoint pasted into the base URL is not duplicated on connection test or structured probe", async ({ page }) => {
  const TASK = "Текст задачи не для провайдера";
  const captured: Array<{ method: string; url: string; body: string | null; headers: Record<string, string> }> = [];
  async function routeJson(url: string, reply: unknown) {
    await page.route(url, async (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: {
          "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "authorization, content-type, accept",
        } });
        return;
      }
      captured.push({ method: request.method(), url: request.url(), body: request.postData(), headers: await request.allHeaders() });
      await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(reply) });
    });
  }
  await start(page);
  await quick(page).fill(TASK); await quick(page).press("Enter");

  const dialog = await openAi(page);
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "Custom (OpenAI-совместимый)", exact: true }).click();
  // The exact paste that produced `…/chat/completions/chat/completions` and a 404.
  await dialog.getByLabel("Базовый URL", { exact: true }).fill("https://api.inceptionlabs.ai/v1/chat/completions");
  await dialog.getByLabel("Модель", { exact: true }).fill("mercury-3");
  await dialog.getByLabel("API-ключ", { exact: true }).fill(KEY);
  await dialog.getByRole("checkbox", { name: /Я понимаю/ }).check();
  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();
  // The stored base path is normalized, so reopening shows the canonical `/v1`.
  await expect(dialog.getByLabel("Базовый URL", { exact: true })).toHaveValue("https://api.inceptionlabs.ai/v1");

  await routeJson("https://api.inceptionlabs.ai/v1/models", { data: [{ id: "mercury-3" }, { id: "mercury-2" }] });
  await dialog.getByRole("button", { name: "Загрузить список моделей", exact: true }).click();
  await expect(dialog.getByText(/Подключение подтверждено за \d+ мс; моделей в списке: 2\./, { exact: true })).toBeVisible();
  const models = captured.filter((entry) => entry.method === "GET");
  expect(models).toHaveLength(1);
  expect(models[0]!.url).toBe("https://api.inceptionlabs.ai/v1/models");
  expect(models[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(models[0]!.url).not.toContain(KEY);
  expect(models[0]!.url).not.toContain(TASK);

  await routeJson("https://api.inceptionlabs.ai/v1/chat/completions", {
    choices: [{ message: { content: JSON.stringify({ ok: true, note: "ready" }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  });
  await dialog.getByRole("button", { name: "Проверить модель", exact: true }).click();
  await expect(dialog.getByText(/Structured output подтвержден за \d+ мс; режим json_mode; JSON валиден\./)).toBeVisible();
  const post = captured.find((entry) => entry.method === "POST");
  expect(post).toBeTruthy();
  expect(post!.url).toBe("https://api.inceptionlabs.ai/v1/chat/completions");
  expect(post!.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(post!.url).not.toContain(KEY);
  expect(post!.body ?? "").not.toContain(KEY);
  expect(post!.body ?? "").not.toContain(TASK);
  const body = JSON.parse(post!.body ?? "{}");
  expect(body.stream).toBe(false);
  expect(body.response_format).toEqual({ type: "json_object" });
  expect(post!.url).not.toContain("/chat/completions/chat/completions");
  await axe(page);
});
