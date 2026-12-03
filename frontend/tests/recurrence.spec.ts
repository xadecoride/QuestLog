import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";

const input = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const nav = (page: Page, label: string) => page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: new RegExp(`^${label}`) }).click();
const occurrence = (page: Page, title: string, tone: "habit" | "task") => page.locator(`li[data-occurrence="${tone}"]`).filter({ hasText: title });
async function start(page: Page) { await page.goto("/"); await expect(input(page)).toBeEnabled(); }
async function add(page: Page, title: string) { await input(page).fill(title); await input(page).press("Enter"); await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible(); }
async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze(); expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}
async function closeDialog(page: Page) {
  await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  const discard = page.getByRole("button", { name: "Не сохранять и закрыть", exact: true });
  if (await discard.isVisible().catch(() => false)) await discard.click();
  await expect(page.getByRole("dialog")).toBeHidden();
}
async function download(page: Page) {
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const promise = page.waitForEvent("download"); await page.getByRole("button", { name: "Скачать JSON-копию", exact: true }).click();
  const file = await promise; const path = await file.path(); expect(path).not.toBeNull(); return JSON.parse(await readFile(path!, "utf8"));
}

test("habit occurrence can be completed once, survives reload and appears in Today and Journal", async ({ page }) => {
  await start(page);
  await nav(page, "Привычки");
  await page.getByRole("button", { name: "Новая привычка", exact: true }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("textbox", { name: "Название привычки", exact: true }).fill("Зарядка");
  await page.getByLabel("Время", { exact: true }).fill("00:00");
  await axe(page);
  await page.getByRole("button", { name: "Создать привычку", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  const habitRow = occurrence(page, "Зарядка", "habit");
  await expect(habitRow).toBeVisible();
  await expect(habitRow).toContainText("Ежедневно");
  await habitRow.getByRole("checkbox", { name: "Отметить: Зарядка", exact: true }).click();
  // Completion credits immediately: no confirmation dialog, and the row shows
  // the medium/default habit award (30 XP, streak-1 gold x1.00 = 10 G).
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(habitRow.getByRole("checkbox", { name: "Отметка уже сохранена: Зарядка", exact: true })).toBeChecked();
  await expect(habitRow).toContainText("+30 XP · 10 G");
  await expect(page.getByRole("status").filter({ hasText: "Отметка сохранена сразу" })).toBeAttached();
  await axe(page);

  await nav(page, "Сегодня");
  const todayHabit = occurrence(page, "Зарядка", "habit");
  await expect(todayHabit.getByRole("checkbox", { name: "Отметка уже сохранена: Зарядка", exact: true })).toBeChecked();
  await nav(page, "Журнал");
  const journal = page.locator("p").filter({ hasText: /Зарядка · привычка/ });
  await expect(journal).toBeVisible();
  await expect(journal).toContainText(/✓ подтверждено|≈ ожидает подтверждения/);

  await page.reload(); await expect(input(page)).toBeEnabled();
  await expect(occurrence(page, "Зарядка", "habit").getByRole("checkbox", { name: "Отметка уже сохранена: Зарядка", exact: true })).toBeChecked();
  await nav(page, "Привычки");
  await expect(occurrence(page, "Зарядка", "habit")).toContainText("серия 1");

  await occurrence(page, "Зарядка", "habit").getByRole("button", { name: "Зарядка", exact: true }).click();
  await page.getByRole("button", { name: "Архивировать привычку", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(occurrence(page, "Зарядка", "habit")).toHaveCount(0);
  await page.getByRole("button", { name: "Активные", exact: true }).click();
  await expect(occurrence(page, "Зарядка", "habit")).toBeVisible();
  await occurrence(page, "Зарядка", "habit").getByRole("button", { name: "Зарядка", exact: true }).click();
  await page.getByRole("button", { name: "Вернуть из архива", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(occurrence(page, "Зарядка", "habit").getByRole("checkbox", { name: "Отметка уже сохранена: Зарядка", exact: true })).toBeChecked();
  await axe(page);
});

test("recurring task master is not completed directly; occurrence completion keeps one revision history", async ({ page }) => {
  await start(page); await add(page, "Ежедневный обзор");
  await page.getByRole("button", { name: "Ежедневный обзор", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("checkbox", { name: "Повторяющаяся задача", exact: true }).click();
  await page.getByLabel("Время", { exact: true }).fill("00:00");
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  const todayTask = occurrence(page, "Ежедневный обзор", "task");
  await expect(todayTask).toBeVisible();
  await expect(page.locator("li[data-task-key]").filter({ hasText: "Ежедневный обзор" })).toHaveCount(0);

  await nav(page, "Инбокс");
  const master = page.getByRole("listitem").filter({ hasText: "Ежедневный обзор" });
  await expect(master.getByRole("checkbox", { name: "Повторяющаяся задача: отметка по occurrence: Ежедневный обзор", exact: true })).toBeDisabled();
  await expect(master.getByRole("checkbox", { name: "Выполнить: Ежедневный обзор", exact: true })).toHaveCount(0);

  await nav(page, "Сегодня");
  await occurrence(page, "Ежедневный обзор", "task").getByRole("checkbox", { name: "Отметить: Ежедневный обзор", exact: true }).click();
  await expect(occurrence(page, "Ежедневный обзор", "task").getByRole("checkbox", { name: "Отметка уже сохранена: Ежедневный обзор", exact: true })).toBeChecked();

  await occurrence(page, "Ежедневный обзор", "task").getByRole("button", { name: "Ежедневный обзор", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Повторяющаяся задача", exact: true })).toHaveCount(0);
  await page.getByLabel("Время", { exact: true }).fill("23:59");
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  const copy = await download(page);
  expect(copy.format_version).toBe(5);
  expect(copy.tables.schedule_revisions).toHaveLength(2);
  expect(copy.tables.task_occurrences).toHaveLength(1);
  expect(copy.tables.tasks.find((task: { title: string }) => task.title === "Ежедневный обзор").status).toBe("open");
  await closeDialog(page);
  await nav(page, "Привычки");
  await expect(page.getByText("Пока нет привычек.", { exact: false })).toBeVisible();
  await axe(page);
});

const localDay = (page: Page, shift = 0) => page.evaluate((days) => new Date(Date.now() + days * 86_400_000).toLocaleDateString("en-CA"), shift);
const choose = async (page: Page, label: string, option: string) => { await page.getByRole("combobox", { name: label, exact: true }).click(); await page.getByRole("option", { name: option, exact: true }).click(); };

test("future habit marks stay disabled, task schedule overlap is rejected and cancellation stops occurrences", async ({ page }) => {
  await start(page);
  await nav(page, "Привычки");
  await page.getByRole("button", { name: "Новая привычка", exact: true }).first().click();
  await page.getByRole("textbox", { name: "Название привычки", exact: true }).fill("Растяжка");
  await page.getByLabel("Первый день (DTSTART)", { exact: true }).fill(await localDay(page));
  await page.getByLabel("Время", { exact: true }).fill("00:00");
  await page.getByRole("button", { name: "Создать привычку", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  await nav(page, "Планы");
  const habitOccurrences = occurrence(page, "Растяжка", "habit");
  await expect(habitOccurrences.first()).toBeVisible();
  await expect(habitOccurrences.first().getByRole("checkbox", { name: "Отметить: Растяжка", exact: true })).toBeEnabled();
  const habitCount = await habitOccurrences.count();
  expect(habitCount).toBeGreaterThan(1);
  await expect(habitOccurrences.nth(habitCount - 1).getByRole("checkbox", { name: "Отметить: Растяжка", exact: true })).toBeDisabled();
  await axe(page);

  await nav(page, "Сегодня");
  await add(page, "Отчёт");
  await page.getByRole("button", { name: "Отчёт", exact: true }).click();
  await page.getByRole("checkbox", { name: "Повторяющаяся задача", exact: true }).click();
  await page.getByLabel("Первый день (DTSTART)", { exact: true }).fill(await localDay(page));
  await page.getByLabel("Время", { exact: true }).fill("00:00");
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  await nav(page, "Планы");
  const taskOccurrences = occurrence(page, "Отчёт", "task");
  const lastTask = taskOccurrences.nth(await taskOccurrences.count() - 1);
  // A task occurrence may be completed ahead of its date; the accepted mark
  // then blocks a schedule change that would rewrite it.
  await lastTask.getByRole("checkbox", { name: "Отметить: Отчёт", exact: true }).click();
  await expect(lastTask.getByRole("checkbox", { name: "Отметка уже сохранена: Отчёт", exact: true })).toBeChecked();
  await lastTask.getByRole("button", { name: "Отчёт", exact: true }).click();
  await page.getByLabel("Первый день (DTSTART)", { exact: true }).fill(await localDay(page, -1));
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Новое расписание пересекается с сохраненными отметками" })).toBeVisible();
  await page.getByRole("button", { name: "Отменить изменения", exact: true }).click();
  const discard = page.getByRole("button", { name: "Не сохранять и закрыть", exact: true });
  if (await discard.isVisible().catch(() => false)) await discard.click();
  await expect(page.getByRole("dialog")).toBeHidden();

  await page.getByRole("button", { name: "Отчёт", exact: true }).first().click();
  await choose(page, "Статус", "Отменена");
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(occurrence(page, "Отчёт", "task")).toHaveCount(0);

  await nav(page, "Журнал");
  const journal = page.locator("p").filter({ hasText: /Отчёт · повторение/ });
  await expect(journal).toBeVisible();
  await expect(journal).toContainText(/✓ подтверждено|≈ ожидает подтверждения/);
  await axe(page);
});
