import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const input = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const rows = (page: Page) => page.locator("[data-task-key]");
const openCharacter = (page: Page) => page.getByRole("button", { name: "Открыть персонажа и настройки RPG", exact: true });
const hud = (page: Page) => page.getByRole("region", { name: "Персонаж — уровень, опыт и характеристики", exact: true });
async function start(page: Page) { await page.goto("/"); await expect(input(page)).toBeEnabled(); }
async function add(page: Page, title: string) { await input(page).fill(title); await input(page).press("Enter"); await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible(); }
async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze(); expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}
async function choose(page: Page, label: string, option: string) { await page.getByRole("combobox", { name: label, exact: true }).click(); await page.getByRole("option", { name: option, exact: true }).click(); }
async function closeDialog(page: Page) {
  await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  const discard = page.getByRole("button", { name: "Не сохранять и закрыть", exact: true });
  if (await discard.isVisible().catch(() => false)) await discard.click();
  await expect(page.getByRole("dialog")).toBeHidden();
}

test("recommended stats are created on explicit action and shown as confirmed levels in HUD", async ({ page }) => {
  await start(page); await expect(hud(page)).toBeVisible();
  await openCharacter(page).click(); await expect(page.getByRole("dialog")).toBeVisible(); await axe(page);
  await page.getByRole("button", { name: "Добавить рекомендуемые пять", exact: true }).click();
  for (const title of ["Интеллект", "Здоровье", "Ремесло/Карьера", "Быт", "Социальное"]) await expect(page.getByRole("textbox", { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })).toBeVisible();
  await closeDialog(page);
  const section = hud(page);
  for (const key of ["INT", "STR", "WRK", "HOME", "SOCIAL"]) await expect(section).toContainText(key);
  await expect(section).toContainText("01"); await axe(page);
});

test("task stat select snapshots the chosen stat; pending stat XP appears separately in HUD", async ({ page }) => {
  await start(page); await openCharacter(page).click(); await page.getByRole("button", { name: "Добавить рекомендуемые пять", exact: true }).click(); await closeDialog(page);
  await add(page, "Задача с характеристикой");
  await page.getByRole("button", { name: "Задача с характеристикой", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await choose(page, "Характеристика", "Интеллект (int)");
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden();
  await rows(page).first().getByRole("checkbox", { name: /Выполнить:/ }).click();
  await expect(hud(page).getByLabel("Ожидает подтверждения: 32 XP, 11 G", { exact: true })).toBeVisible();
  await expect(hud(page).getByTitle(/Интеллект: 32 XP \(подтверждено 0, ожидает 32\)/)).toBeVisible();
});

test("RPG-off hides HUD and reward columns, persists across reload, and can be toggled back", async ({ page }) => {
  await start(page); await add(page, "Задача");
  await openCharacter(page).click(); await page.getByRole("checkbox", { name: "Показывать HUD персонажа и награды", exact: true }).click(); await closeDialog(page);
  await expect(hud(page)).toBeHidden();
  await expect(page.getByText("Награда", { exact: true })).toHaveCount(0);
  await expect(rows(page).first()).not.toContainText("XP");
  await page.reload(); await expect(input(page)).toBeEnabled();
  await expect(hud(page)).toBeHidden(); await expect(rows(page).first()).not.toContainText("XP");
  await page.keyboard.press("Control+k"); await page.getByRole("combobox").fill("Персонаж"); await page.getByRole("option", { name: /Персонаж и RPG/ }).click();
  await page.getByRole("checkbox", { name: "Показывать HUD персонажа и награды", exact: true }).click(); await closeDialog(page);
  await expect(hud(page)).toBeVisible(); await expect(rows(page).first()).toContainText("XP"); await axe(page);
});

test("duplicate stat keys are rejected; referenced deletion is guarded and restore works", async ({ page }) => {
  await start(page); await openCharacter(page).click();
  await page.getByRole("textbox", { name: "Ключ (латиница)", exact: true }).fill("dex"); await page.getByRole("textbox", { name: "Название", exact: true }).fill("Ловкость");
  await page.getByRole("button", { name: "Создать характеристику", exact: true }).click();
  await expect(page.getByRole("textbox", { name: /Ловкость/ })).toBeVisible();
  await page.getByRole("textbox", { name: "Ключ (латиница)", exact: true }).fill("dex"); await page.getByRole("textbox", { name: "Название", exact: true }).fill("Ловкость2");
  await page.getByRole("button", { name: "Создать характеристику", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Ключ");
  await closeDialog(page);
  await add(page, "Задача с ловкостью"); await page.getByRole("button", { name: "Задача с ловкостью", exact: true }).click();
  await choose(page, "Характеристика", "Ловкость (dex)"); await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await openCharacter(page).click(); await page.getByRole("button", { name: "Удалить", exact: true }).first().click();
  await page.getByRole("button", { name: "Подтвердить", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Есть связанные задачи");
  await closeDialog(page);
  await page.getByRole("button", { name: "Задача с ловкостью", exact: true }).click(); await choose(page, "Характеристика", "Авто (проект/тег/только XP)");
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await openCharacter(page).click(); await page.getByRole("button", { name: "Удалить", exact: true }).first().click(); await page.getByRole("button", { name: "Подтвердить", exact: true }).click();
  await page.getByRole("button", { name: "Вернуть", exact: true }).click(); await expect(page.getByRole("textbox", { name: /Ловкость/ })).toBeVisible();
  await axe(page);
});
