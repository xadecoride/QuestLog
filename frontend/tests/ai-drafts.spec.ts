import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const DB = "questlog::ai-drafts";
const TEXT = "Завтра до 18:00 отправить клиенту смету";

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const draft = (page: Page) => page.getByRole("textbox", { name: "AI-инбокс — черновик", exact: true });
const status = (page: Page) => page.locator('[role="status"]').filter({ hasText: /^Черновик/ });

async function start(page: Page) {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await expect(draft(page)).toBeVisible();
  await expect(status(page)).toHaveText("Черновик пуст");
}

async function databaseNames(page: Page) {
  return page.evaluate(async () => (await indexedDB.databases()).map((database) => database.name));
}

/** Reads the raw draft row and the log count straight from IndexedDB. */
async function stored(page: Page) {
  return page.evaluate((name) => new Promise<{ text: string | null; logs: number }>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("drafts")) { db.close(); resolve({ text: null, logs: 0 }); return; }
      const tx = db.transaction(["drafts", "logs"], "readonly");
      const row = tx.objectStore("drafts").get("composer");
      const logs = tx.objectStore("logs").count();
      tx.oncomplete = () => {
        db.close();
        resolve({ text: (row.result as { text?: string } | undefined)?.text ?? null, logs: logs.result });
      };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }), DB);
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

test("AI composer keeps the draft on this device across reload, deletes it when cleared and never calls a provider", async ({ page }) => {
  const providerCalls: string[] = [];
  await page.route("**/chat/completions", async (route) => { providerCalls.push(route.request().url()); await route.abort(); });
  await page.route("**/api/tags", async (route) => { providerCalls.push(route.request().url()); await route.abort(); });

  await start(page);
  // Opening the app only looks for a draft: it does not create the AI database.
  expect(await databaseNames(page)).not.toContain(DB);
  const parse = page.getByRole("button", { name: "Разобрать с AI", exact: true });
  await expect(parse).toBeDisabled();
  await expect(page.getByText("Черновик хранится на этом устройстве. Разбор отправит текст выбранному провайдеру.", { exact: true })).toBeVisible();

  await draft(page).fill(TEXT);
  await expect(status(page)).toHaveText("Черновик сохранён на устройстве");
  expect(await databaseNames(page)).toContain(DB);
  expect(await stored(page)).toEqual({ text: TEXT, logs: 0 });
  // 4.2 wires the button to the review flow, but saving the draft never sends it.
  await expect(parse).toBeEnabled();
  expect(providerCalls).toEqual([]);

  // Reload restores the text from IndexedDB, not from a session copy.
  await page.reload();
  await expect(quick(page)).toBeEnabled();
  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await expect(draft(page)).toHaveValue(TEXT);
  await expect(status(page)).toHaveText("Черновик сохранён на устройстве");

  // An edit is flushed on blur without waiting for the debounce.
  await draft(page).fill(`${TEXT} (правка)`);
  await draft(page).blur();
  await expect(status(page)).toHaveText("Черновик сохранён на устройстве");
  expect((await stored(page)).text).toBe(`${TEXT} (правка)`);

  // Clearing the text deletes the row instead of storing an empty draft.
  await draft(page).fill("");
  await expect(status(page)).toHaveText("Черновик пуст");
  await page.waitForFunction((name) => new Promise<boolean>((resolve) => {
    const open = indexedDB.open(name);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("drafts", "readonly");
      const row = tx.objectStore("drafts").get("composer");
      tx.oncomplete = () => { db.close(); resolve(row.result === undefined); };
    };
  }), DB);

  await page.reload();
  await page.getByRole("tab", { name: "AI-инбокс", exact: true }).click();
  await expect(draft(page)).toHaveValue("");
  await expect(status(page)).toHaveText("Черновик пуст");

  expect(providerCalls).toEqual([]);
  expect(await stored(page)).toEqual({ text: null, logs: 0 });
  await axe(page);
});

test("the AI draft stays usable on a phone without horizontal overflow", async ({ page }) => {
  const providerCalls: string[] = [];
  await page.route("**/chat/completions", async (route) => { providerCalls.push(route.request().url()); await route.abort(); });
  await page.setViewportSize({ width: 390, height: 844 });
  await start(page);

  await draft(page).fill("Каждый вторник созвон с командой в 10:00");
  await expect(status(page)).toHaveText("Черновик сохранён на устройстве");

  const geometry = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    width: window.innerWidth,
    height: document.querySelector<HTMLTextAreaElement>('textarea[aria-label="AI-инбокс — черновик"]')?.getBoundingClientRect().height ?? 0,
  }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
  expect(geometry.height).toBeGreaterThanOrEqual(72);
  expect(await stored(page)).toEqual({ text: "Каждый вторник созвон с командой в 10:00", logs: 0 });

  // Keyboard path: the draft and the enabled send button are reachable, and
  // reaching them alone never contacts a provider.
  await draft(page).focus();
  await expect(draft(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Разобрать с AI", exact: true })).toBeEnabled();
  expect(providerCalls).toEqual([]);
  await axe(page);
});
