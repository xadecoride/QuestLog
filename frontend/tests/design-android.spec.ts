import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

async function axe(page: Page): Promise<void> {
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(audit.violations).toEqual([]);
}

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });

test("desktop scale and smoked glass material match ADR-035", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await quick(page).fill("Проверить масштаб и стекло");
  await quick(page).press("Enter");
  await expect(page.getByRole("button", { name: "Проверить масштаб и стекло", exact: true })).toBeVisible();
  await axe(page);
  const geometry = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const glass = document.querySelector(".ql-glass");
    return {
      sidebar: rect("aside")?.width,
      header: rect("header")?.height,
      row: rect("[data-task-key]")?.height,
      bodyFont: getComputedStyle(document.body).fontSize,
      glassBlur: glass ? getComputedStyle(glass).backdropFilter : "",
      glassSpecular: glass ? getComputedStyle(glass).boxShadow : "",
    };
  });
  expect(geometry.sidebar).toBe(248);
  expect(geometry.header).toBe(44);
  expect(geometry.row).toBe(38);
  expect(geometry.bodyFont).toBe("14px");
  expect(geometry.glassBlur).toContain("blur(24px)");
  expect(geometry.glassSpecular).toContain("inset");
  await page.screenshot({ path: testInfo.outputPath("design-desktop.png") });
});

test("Android bottom glass dock gives 4 destinations plus FAB with 44px targets", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  const dock = page.getByRole("navigation", { name: "Быстрая навигация" });
  await expect(dock).toBeVisible();
  for (const name of ["Сегодня", "Инбокс", "Привычки", "Все разделы", "Новая задача"]) {
    await expect(dock.getByRole("button", { name, exact: true })).toBeVisible();
  }
  const undersized = await dock.evaluate((nav) => [...nav.querySelectorAll("button")]
    .map((el) => ({ label: el.getAttribute("aria-label") ?? el.textContent?.trim(), w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height }))
    .filter((box) => box.w < 44 || box.h < 44));
  expect(undersized).toEqual([]);
  await expect(page.locator("html")).toHaveJSProperty("scrollWidth", 390);
  await axe(page);
  await page.screenshot({ path: testInfo.outputPath("design-android.png") });

  // Active destination is marked with the diamond signature; navigation switches views.
  await expect(dock.getByRole("button", { name: "Сегодня", exact: true })).toHaveAttribute("aria-current", "page");
  await dock.getByRole("button", { name: "Привычки", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Привычки", exact: true })).toBeVisible();
  await expect(dock.getByRole("button", { name: "Привычки", exact: true })).toHaveAttribute("aria-current", "page");
  await dock.getByRole("button", { name: "Все разделы", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Навигация QuestLog", exact: true });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("status")).toBeVisible();
  await drawer.getByRole("button", { name: "Магазин", exact: false }).click();
  await expect(drawer).toHaveCount(0);
});
