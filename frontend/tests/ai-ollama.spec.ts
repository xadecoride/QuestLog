import { expect, test, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const ENDPOINT = "http://127.0.0.1:11434/api/tags";
const TASK = "Секретная задача не для Ollama";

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

async function selectOllama(page: Page, dialog: Locator) {
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).click();
  await page.getByRole("option", { name: "Ollama (локальный)", exact: true }).click();
  await expect(dialog.getByLabel("Базовый URL", { exact: true })).toHaveValue("http://127.0.0.1:11434");
  return dialog.getByRole("note", { name: "Подключение к Ollama", exact: true });
}

async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", {
    body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }),
    contentType: "application/json",
  });
}

test("Ollama guidance names the endpoint and CORS origin, then reports an unreachable server without sending task text", async ({ page }) => {
  const captured: Captured[] = [];
  await start(page);
  await quick(page).fill(TASK);
  await quick(page).press("Enter");

  const dialog = await openAi(page);
  const note = await selectOllama(page, dialog);

  // Guidance is computed locally: no request is made just by selecting Ollama.
  await expect(note).toBeVisible();
  await expect(note).toContainText(ENDPOINT);
  await expect(note).toContainText("OLLAMA_ORIGINS=http://127.0.0.1:4179");
  await expect(note).toContainText("ollama serve");
  await expect(note).toContainText("mixed content");
  await expect(note).toContainText("не проксирует");
  expect(captured).toEqual([]);

  await dialog.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
  await expect(dialog.getByText("Настройки сохранены на этом устройстве.", { exact: true })).toBeVisible();

  await page.route(ENDPOINT, async (route) => {
    const request = route.request();
    captured.push({ method: request.method(), url: request.url(), body: request.postData(), headers: await request.allHeaders() });
    await route.abort();
  });
  const checkButton = dialog.getByRole("button", { name: "Проверить подключение", exact: true });
  await expect(checkButton).toBeEnabled();
  await checkButton.click();

  const alert = dialog.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Ollama не ответил");
  await expect(alert).toContainText("OLLAMA_ORIGINS");
  await expect(alert).toContainText("mixed content");
  await expect(alert).not.toContainText(TASK);

  expect(captured).toHaveLength(1);
  const [call] = captured;
  expect(call!.method).toBe("GET");
  expect(call!.url).toBe(ENDPOINT);
  expect(call!.url).not.toContain(TASK);
  expect(call!.body).toBeNull();
  expect(call!.headers.authorization).toBeUndefined();
  expect(JSON.stringify(call!.headers)).not.toContain(TASK);

  // A reachable Ollama needs no key and the returned list is selectable.
  await page.unroute(ENDPOINT);
  await page.route(ENDPOINT, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-allow-headers": "accept, authorization" } });
      return;
    }
    captured.push({ method: route.request().method(), url: route.request().url(), body: route.request().postData(), headers: await route.request().allHeaders() });
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ models: [{ name: "llama3.2" }] }) });
  });
  await checkButton.click();
  await expect(dialog.getByText(/Подключение подтверждено за \d+ мс; моделей в списке: 1\./)).toBeVisible();
  const models = dialog.getByRole("combobox", { name: "Модели провайдера (1)", exact: true });
  await expect(models).toBeVisible();
  await expect(models).toContainText("llama3.2");
  await expect(alert).toBeHidden();

  // Keyboard: Tab leaves the provider select and lands on the base URL field.
  await dialog.getByRole("combobox", { name: "Провайдер", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(dialog.getByLabel("Базовый URL", { exact: true })).toBeFocused();

  await axe(page);

  // Mobile: the guidance stays readable with no horizontal overflow and 44px actions.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(note).toBeVisible();
  const geometry = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    width: window.innerWidth,
  }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
  const box = await checkButton.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(43.5);
  await axe(page);
});
