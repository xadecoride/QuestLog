import { expect, test, type Page } from "@playwright/test";

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const zoomLabel = (page: Page) => page.getByRole("button", { name: "Сбросить масштаб интерфейса", exact: true });

async function bodyZoom(page: Page): Promise<number> {
  return page.evaluate(() => Number.parseFloat(getComputedStyle(document.body).zoom || "1"));
}

async function geometry(page: Page) {
  return page.evaluate(() => {
    const rect = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    };
    return {
      innerW: window.innerWidth, innerH: window.innerHeight,
      clientW: document.documentElement.clientWidth,
      scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight,
      header: rect(document.querySelector("header")),
      footer: rect(document.querySelector("footer")),
      shell: rect(document.querySelector("#root > div")),
    };
  });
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

test("zoom keeps header/footer pinned and dialogs inside the viewport at extreme levels", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();

  // 200% via keyboard (100 -> 110 -> 125 -> 150 -> 175 -> 200).
  for (let i = 0; i < 5; i += 1) await page.keyboard.press("Control+=");
  await expect(zoomLabel(page)).toHaveText("200%");
  const at200 = await geometry(page);
  expect(at200.header!.top).toBeCloseTo(0, 0);
  // Regression (0.2.2): footer bottom used to render at zoom*viewport
  // (1800px at 200%), i.e. off-screen; at 80% it floated 180px above bottom.
  expect(Math.abs(at200.footer!.bottom - at200.innerH)).toBeLessThanOrEqual(2);
  expect(Math.abs(at200.shell!.bottom - at200.innerH)).toBeLessThanOrEqual(2);
  expect(at200.scrollH).toBeLessThanOrEqual(at200.innerH + 2);
  expect(at200.scrollW).toBeLessThanOrEqual(at200.clientW + 1);

  // Command palette stays fully inside the viewport at 200%.
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Команды QuestLog" });
  await expect(dialog).toBeVisible();
  const dialogBox = await dialog.boundingBox();
  expect(dialogBox).not.toBeNull();
  expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(at200.innerH + 2);
  expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(at200.innerW + 2);
  await page.keyboard.press("Escape");

  // Reset, then 80%: footer must still sit on the bottom edge, not float.
  await page.keyboard.press("Control+0");
  await expect(zoomLabel(page)).toHaveText("100%");
  await page.keyboard.press("Control+-");
  await page.keyboard.press("Control+-");
  await expect(zoomLabel(page)).toHaveText("80%");
  const at80 = await geometry(page);
  expect(at80.header!.top).toBeCloseTo(0, 0);
  expect(Math.abs(at80.footer!.bottom - at80.innerH)).toBeLessThanOrEqual(2);
  expect(at80.scrollH).toBeLessThanOrEqual(at80.innerH + 2);
  await page.keyboard.press("Control+0");
});

test("ui zoom works at mobile viewport with 44px targets", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  const undersized = await page.evaluate(() => [...document.querySelectorAll("button, [role='tab']")]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== "hidden"
        && (rect.width < 44 || rect.height < 44);
    })
    .map((element) => `${element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 30)}: ${Math.round(element.getBoundingClientRect().width)}x${Math.round(element.getBoundingClientRect().height)}`));
  expect(undersized).toEqual([]);
  const inButton = page.getByRole("button", { name: "Увеличить интерфейс" });
  const box = await inButton.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await inButton.click();
  await expect(zoomLabel(page)).toHaveText("110%");
  await page.keyboard.press("Control+0");
  await expect(zoomLabel(page)).toHaveText("100%");

  // Up to 150% on a phone the header controls and pinned footer must stay
  // fully inside the 390px viewport (150% = 260px effective layout width).
  await inButton.click(); await inButton.click(); await inButton.click();
  await expect(zoomLabel(page)).toHaveText("150%");
  const box150 = await inButton.boundingBox();
  expect(box150).not.toBeNull();
  expect(box150!.x + box150!.width).toBeLessThanOrEqual(390);
  const at150 = await geometry(page);
  expect(Math.abs(at150.footer!.bottom - at150.innerH)).toBeLessThanOrEqual(2);
  expect(at150.scrollW).toBeLessThanOrEqual(at150.clientW + 1);
  expect(at150.scrollH).toBeLessThanOrEqual(at150.innerH + 2);
  await page.keyboard.press("Control+0");
});

test("zoom adapts to tiled windows and restores the preferred level", async ({ page }) => {
  await page.goto("/");
  await quick(page).fill("Проверить расписание");
  await quick(page).press("Enter");
  const title = page.locator(".quest-title").first();
  await expect(title).toBeVisible();
  for (let n = 0; n < 5; n++) await page.keyboard.press("Control+=");
  for (const [width, height] of [[1280, 820], [980, 635], [768, 560], [360, 760], [320, 640], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    await expect(title).toBeInViewport({ ratio: 0.95 });
    await expect.poll(async () => (await title.boundingBox())?.width).toBeGreaterThan(90);
    for (const label of ["Открыть команды", "Увеличить интерфейс", "Добавить задачу"]) {
      await expect(page.getByRole("button", { name: label, exact: true })).toBeInViewport({ ratio: 0.98 });
    }
    if (width < 640) await expect(page.locator(".ql-dock nav button").last()).toBeInViewport({ ratio: 0.98 });
    const { shell, footer } = await geometry(page);
    expect(Math.abs(shell!.right - width)).toBeLessThan(2);
    expect(Math.abs(footer!.bottom - height)).toBeLessThan(2);
  }
  await expect(zoomLabel(page)).toHaveText("200%");
  expect(await bodyZoom(page)).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(zoomLabel(page)).toHaveText("150%");
  await page.keyboard.press("Control+-");
  await expect(zoomLabel(page)).toHaveText("125%");
});
