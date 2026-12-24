import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });

async function axe(page: Page): Promise<void> {
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
}

test("calendar creates local Markdown events, imports/exports ICS and keeps events after reload", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await quick(page).fill("Задача рядом с событием");
  await quick(page).press("Enter");
  await expect(page.getByRole("button", { name: "Задача рядом с событием", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Календарь", exact: true }).click();
  await expect(page.getByRole("heading", { name: /План на/ })).toBeVisible();
  await page.getByRole("button", { name: "Событие", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Название", { exact: true }).fill("Собеседование");
  await dialog.getByRole("button", { name: "Сохранить событие" }).click();
  await expect(page.getByText("Событие сохранено в calendar/*.md")).toBeVisible();
  await expect(page.getByTitle("Собеседование").first()).toBeVisible();
  await expect(page.getByText("Собеседование").first()).toBeVisible();
  await axe(page);
  await page.screenshot({ path: testInfo.outputPath("calendar-desktop.png") });

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Экспорт ICS" }).click()]);
  const ics = await (await download.createReadStream()).toArray();
  expect(Buffer.concat(ics as Buffer[]).toString("utf8")).toContain("SUMMARY:Собеседование");

  await page.getByLabel("Выбрать ICS-файл", { exact: true }).setInputFiles({ name: "questlog.ics", mimeType: "text/calendar", buffer: Buffer.concat(ics as Buffer[]) });
  await expect(page.getByText(/Импортировано событий: 0/)).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "Календарь", exact: true }).click();
  await expect(page.getByText("Собеседование").first()).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("html")).toHaveJSProperty("scrollWidth", 390);
  await axe(page);
  await page.screenshot({ path: testInfo.outputPath("calendar-android.png") });
});

test("heatmap, weekly review, focus mode, widget and Share Target work locally", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await quick(page).fill("Закрыть задачу для графика");
  await quick(page).press("Enter");
  await quick(page).fill("Задача для фокуса");
  await quick(page).press("Enter");
  await page.getByRole("checkbox", { name: /Закрыть задачу для графика/ }).click();

  await page.getByRole("button", { name: "Графики", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Активность · 26 недель" })).toBeVisible();
  await expect(page.getByText(/Завершений:/)).toBeVisible();
  await expect(page.getByText(/Недельный обзор/)).toBeVisible();
  await axe(page);

  await page.getByRole("button", { name: "Фокус", exact: true }).click();
  await expect(page.getByRole("button", { name: "Запустить таймер" })).toBeVisible();
  await page.getByRole("button", { name: "Выйти из режима фокуса" }).click();

  await page.goto("/?widget=today");
  await expect(page.getByText("QuestLog · Сегодня")).toBeVisible();
  await expect(page.getByRole("button", { name: "Открыть QuestLog" })).toBeVisible();

  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto("/?share=1&text=Идея%20из%20Android");
  await expect(page.getByRole("textbox", { name: "AI-инбокс — черновик" })).toHaveValue("Идея из Android");
  expect(requests.filter((url) => /api\/|openai|anthropic|openrouter/.test(url))).toEqual([]);
});
