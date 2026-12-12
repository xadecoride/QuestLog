import { expect, test, type Page } from "@playwright/test";

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const zoomLabel = (page: Page) => page.getByRole("button", { name: "Сбросить масштаб интерфейса", exact: true });

async function bodyZoom(page: Page): Promise<number> {
  return page.evaluate(() => Number.parseFloat(getComputedStyle(document.body).zoom || "1"));
}

test("ui zoom buttons, keyboard shortcuts and persistence", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await expect(zoomLabel(page)).toHaveText("100%");
  const baseZoom = await bodyZoom(page);
  expect(baseZoom).toBeCloseTo(1, 1);

  // Button zoom-in twice: 100 -> 110 -> 125.
  await page.getByRole("button", { name: "Увеличить интерфейс" }).click();
  await expect(zoomLabel(page)).toHaveText("110%");
  await page.getByRole("button", { name: "Увеличить интерфейс" }).click();
  await expect(zoomLabel(page)).toHaveText("125%");
  expect(await bodyZoom(page)).toBeCloseTo(1.25, 2);
  // Layout scales together (button box grows), unlike root-font-only scaling.
  const zoomButtonBox = await page.getByRole("button", { name: "Увеличить интерфейс" }).boundingBox();
  expect(zoomButtonBox).not.toBeNull();
  expect(zoomButtonBox!.height).toBeGreaterThan(30);

  // Keyboard zoom-out (Ctrl+-) and reset (Ctrl+0), browser-style.
  await page.keyboard.press("Control+-");
  await expect(zoomLabel(page)).toHaveText("110%");
  await page.keyboard.press("Control+=");
  await expect(zoomLabel(page)).toHaveText("125%");
  await page.keyboard.press("Control+0");
  await expect(zoomLabel(page)).toHaveText("100%");

  // Zoom out twice by button, reload: level persists per device.
  await page.getByRole("button", { name: "Уменьшить интерфейс" }).click();
  await page.getByRole("button", { name: "Уменьшить интерфейс" }).click();
  await expect(zoomLabel(page)).toHaveText("80%");
  await page.reload();
  await expect(quick(page)).toBeEnabled();
  await expect(zoomLabel(page)).toHaveText("80%");
  expect(await bodyZoom(page)).toBeCloseTo(0.8, 2);

  // Reset button restores 100%.
  await zoomLabel(page).click();
  await expect(zoomLabel(page)).toHaveText("100%");
});

test("ui zoom works at mobile viewport with 44px targets", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  const inButton = page.getByRole("button", { name: "Увеличить интерфейс" });
  const box = await inButton.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await inButton.click();
  await expect(zoomLabel(page)).toHaveText("110%");
  await page.keyboard.press("Control+0");
  await expect(zoomLabel(page)).toHaveText("100%");
});
