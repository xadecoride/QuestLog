import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

async function axe(page: Page): Promise<void> {
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
  const serious = audit.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious).toEqual([]);
}

test("onboarding and migration dialogs are axe-clean; mobile targets are 44px", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Название новой задачи", exact: true })).toBeEnabled();

  await page.getByRole("button", { name: "Vault Mode" }).click();
  const onboarding = page.getByRole("dialog").last();
  await expect(onboarding).toBeVisible();
  await axe(page);
  // Mobile geometry with the dialog already open (sidebar itself is a sheet on mobile).
  await page.setViewportSize({ width: 390, height: 844 });

  for (const name of ["Создать новый Vault", "Открыть папку Vault", "Перенести данные из прежней версии браузера"]) {
    const box = await onboarding.getByRole("button", { name }).boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Перенести в Vault…" }).click();
  await expect(page.getByRole("dialog").last()).toBeVisible();
  await axe(page);
  await page.getByRole("button", { name: "Выбрать папку Vault" }).click().catch(() => undefined);
});
