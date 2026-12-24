import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import { v7 } from "uuid";

const input = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const rows = (page: Page) => page.locator("[data-task-key]");
async function start(page: Page) { await page.goto("/"); await expect(input(page)).toBeEnabled(); }
async function add(page: Page, title: string) { await input(page).fill(title); await input(page).press("Enter"); await expect(input(page)).toHaveValue(""); await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible(); }
async function data(page: Page) { await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click(); await expect(page.getByRole("dialog")).toBeVisible(); }
async function close(page: Page) { await page.getByRole("dialog").getByRole("button", { name: "Закрыть редактор", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden(); }
async function download(page: Page) {
  const promise = page.waitForEvent("download"); await page.getByRole("button", { name: "Скачать JSON-копию", exact: true }).click();
  const file = await promise; const path = await file.path(); expect(path).not.toBeNull(); return JSON.parse(await readFile(path!, "utf8"));
}
async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze(); expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}
async function choose(page: Page, label: string, option: string) { await page.getByRole("combobox", { name: label, exact: true }).click(); await page.getByRole("option", { name: option, exact: true }).click(); }

test("quick add/Escape/IME, move alternative, drag, reload and keyboard", async ({ page }) => {
  test.setTimeout(120_000); // CI runner is ~2x slower; assertion set is unchanged.
  await start(page); await input(page).fill("Отменить"); await input(page).press("Escape"); await expect(input(page)).toHaveValue("");
  await input(page).fill("IME draft"); await input(page).dispatchEvent("keydown", { key: "Escape", isComposing: true }); await expect(input(page)).toHaveValue("IME draft"); await input(page).press("Escape");
  await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Инбокс/ }).click();
  await add(page, "Первый"); await add(page, "Второй"); await add(page, "Третий");
  await expect(rows(page)).toHaveCount(3); await axe(page);
  await page.getByRole("button", { name: "Переместить: Третий", exact: true }).click(); await page.getByRole("button", { name: "Выше", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByRole("button", { name: "Переместить: Третий", exact: true })).toBeFocused();
  await expect(rows(page).nth(1)).toContainText("Третий");
  const from = await page.getByRole("button", { name: "Переместить: Первый", exact: true }).boundingBox(), to = await page.getByRole("button", { name: "Переместить: Второй", exact: true }).boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2); await page.mouse.down(); await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 12 }); await page.mouse.up();
  await expect(rows(page).last()).toContainText("Первый");
  const keyboardHandle = page.getByRole("button", { name: "Переместить: Второй", exact: true });
  await expect(keyboardHandle).toBeEnabled(); await keyboardHandle.focus(); await page.keyboard.press("Space"); await expect(keyboardHandle).toHaveAttribute("aria-pressed", "true");
  // Let the mouse-drop CSS transform settle before measuring the baseline:
  // a mid-transition fractional top made CI's comparison meaningless.
  await page.waitForTimeout(250);
  const beforeArrow = await rows(page).filter({ hasText: "Второй" }).evaluate((row) => row.getBoundingClientRect().top);
  await page.keyboard.press("ArrowUp"); await expect.poll(() => rows(page).filter({ hasText: "Второй" }).evaluate((row) => row.getBoundingClientRect().top)).toBeLessThan(beforeArrow - 10);
  await page.waitForTimeout(250);
  await page.keyboard.press("Space");
  await expect(rows(page).first()).toContainText("Второй"); await expect(page.getByRole("dialog")).toBeHidden();
  await page.reload(); await expect(input(page)).toBeEnabled(); await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Инбокс/ }).click(); await expect(rows(page).last()).toContainText("Первый");
  await rows(page).first().focus(); await page.keyboard.press("j"); await expect(rows(page).nth(1)).toBeFocused(); await page.keyboard.press("m"); await axe(page); await choose(page, "Позиция", "В начало"); await page.getByRole("button", { name: "Переместить", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden();
  await page.keyboard.press("Control+k"); await page.getByRole("combobox").fill("Данные и офлайн"); await page.getByRole("option", { name: /Данные и офлайн/ }).click(); await axe(page); await close(page);
});

test("production shell offline reload includes lazy editors/backup worker, excludes API", async ({ page, context }) => {
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  await start(page); await add(page, "Офлайн задача");
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true); await page.reload(); await expect(page.getByRole("button", { name: "Офлайн задача", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Офлайн задача", exact: true }).click(); await expect(page.getByRole("textbox", { name: "Название задачи", exact: true })).toHaveValue("Офлайн задача"); await axe(page); await close(page);
  await add(page, "Создана без сети"); await data(page); await expect(page.getByText("Оболочка сохранена для офлайн-перезагрузки.", { exact: true })).toBeVisible();
  const copy = await download(page); expect(copy.tables.tasks).toHaveLength(2); await axe(page);
  const cachePaths = await page.evaluate(async () => { const paths: string[] = []; for (const name of await caches.keys()) for (const key of await (await caches.open(name)).keys()) paths.push(new URL(key.url).pathname); return paths; });
  expect(cachePaths).toContain("/index.html"); expect(cachePaths.some((p) => p.includes("task-editor"))).toBe(true); expect(cachePaths.some((p) => p.includes("worker-"))).toBe(true); expect(cachePaths.some((p) => p.startsWith("/api"))).toBe(false); expect(errors).toEqual([]);
});

test("backup restores isolated workspace, retains other-tab draft and blocks overwrite", async ({ page, browser }) => {
  await start(page); await add(page, "Из копии"); await page.getByRole("checkbox", { name: "Выполнить: Из копии", exact: true }).click(); await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Журнал/ }).click(); await expect(rows(page)).toHaveCount(1);
  await data(page); const copy = await download(page);
  const target = await browser.newContext({ baseURL: "http://127.0.0.1:4179" });
  try {
    const a = await target.newPage(), b = await target.newPage(); await start(a); await add(a, "Исходное пространство"); await start(b); await input(b).fill("Не терять draft");
    await data(a); await a.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(copy)) });
    await a.getByRole("button", { name: "Подтвердить восстановление", exact: true }).click(); await expect(a.getByText(/Копия восстановлена\./)).toBeVisible();
    await expect(input(b)).toHaveValue("Не терять draft"); await expect(input(b)).toBeDisabled();
    await a.getByRole("button", { name: "Вернуть исходное пространство", exact: true }).click();
    await expect(input(b)).toBeEnabled(); await expect(input(b)).toHaveValue("Не терять draft");
    await a.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(copy)) });
    await a.getByRole("button", { name: "Подтвердить восстановление", exact: true }).click(); await expect(input(b)).toBeDisabled();
    await a.getByRole("button", { name: "Перезагрузить приложение", exact: true }).click(); await a.getByRole("button", { name: "Перезагрузить, потеряв черновики", exact: true }).click(); await expect(input(a)).toBeEnabled();
    await data(a); const restored = await download(a); expect(restored.identity).toEqual(copy.identity); expect(restored.tables).toEqual(copy.tables);
    await close(a); await add(a, "После восстановления"); await data(a); await a.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(copy)) }); await a.getByRole("button", { name: "Подтвердить восстановление", exact: true }).click(); await expect(a.getByRole("alert").filter({ hasText: "Ничего не перезаписано" })).toBeVisible();
    const retained = await download(a); expect(retained.tables.tasks).toHaveLength(2); expect(retained.tables.sync_queue.length).toBe(copy.tables.sync_queue.length + 1);
    await a.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from('{"format":"bad"}') }); await expect(a.getByRole("alert").filter({ hasText: "Операция не выполнена" })).toBeVisible(); await axe(a);
  } finally { await target.close(); }
});

test("storage refusal, mobile/reduced motion and 2000-row bounded rendering", async ({ page }, testInfo) => {
  test.setTimeout(120_000); // Includes seven axe/screenshot passes; not an interaction-latency budget.
  await page.addInitScript(() => { Object.defineProperty(navigator.storage, "persist", { value: async () => false }); });
  await start(page); await add(page, "Seed"); await data(page); const copy = await download(page); await page.getByRole("button", { name: "Запросить защиту хранения", exact: true }).click(); await expect(page.getByText("Браузер отказал в защите; CRUD доступен", { exact: true })).toBeVisible(); await axe(page); await close(page);
  const template = copy.tables.tasks[0]; const tasks = Array.from({ length: 1999 }, (_, i) => ({ ...template, id: v7(), title: `Большой список ${i}`, sort_key: `${String(i).padStart(10, "0")}V` }));
  const startTime = Date.now();
  await page.evaluate(async ({ workspace, tasks }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(`questlog::${workspace}`); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    await new Promise<void>((resolve, reject) => { const tx = db.transaction("tasks", "readwrite"); for (const task of tasks) tx.objectStore("tasks").add(task); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); db.close();
  }, { workspace: copy.identity.workspace_id, tasks });
  // Test-only fixture writes raw IndexedDB, then reloads to refresh Dexie read cache.
  await page.reload(); await expect(input(page)).toBeEnabled(); await expect(rows(page)).toHaveCount(200); await expect(page.getByRole("button", { name: /Показать еще 200 \(200 из 2000\)/ })).toBeVisible();
  await page.getByRole("button", { name: /Показать еще 200/ }).click(); await expect(rows(page)).toHaveCount(400);
  await testInfo.attach("large-smoke.json", { body: JSON.stringify({ records: 2000, rendered: 400, fixtureWriteAndReloadMs: Date.now() - startTime, note: "Not a reference-device p95 measurement" }), contentType: "application/json" });
  for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 768 }, { width: 768, height: 1024 }]) {
    await page.setViewportSize(size); await page.locator("[data-task-scroll]").evaluate((scroll) => { scroll.scrollTop = 0; }); await axe(page); await page.screenshot({ path: testInfo.outputPath(`desktop-${size.width}.png`) });
    const geometry = await page.locator("[data-task-scroll]").evaluate((scroll) => {
      const viewport = scroll.getBoundingClientRect(), items = [...scroll.querySelectorAll("[data-task-key]")].map((row) => row.getBoundingClientRect());
      return { rowHeight: items[0]!.height, visibleRows: items.filter((row) => row.top >= viewport.top && row.bottom <= viewport.bottom).length };
    });
    // ADR-035: denser-by-choice 38px desktop row (was 34px); visibility budget
    // recalculated honestly for 768–900px viewports instead of assuming old density.
    expect(geometry.rowHeight).toBe(38); expect(geometry.visibleRows).toBeGreaterThanOrEqual(12);
    await testInfo.attach(`geometry-${size.width}.json`, { body: JSON.stringify({ ...size, ...geometry }), contentType: "application/json" });
  }
  await data(page); const largeCopy = await download(page); expect(largeCopy.tables.tasks).toHaveLength(2000);
  await page.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "large-backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(largeCopy)) });
  await page.getByRole("button", { name: "Подтвердить восстановление", exact: true }).click(); await expect(page.getByText(/Копия восстановлена\./)).toBeVisible(); await close(page);
  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ reducedMotion: "reduce" }); await expect(page.locator("html")).toHaveJSProperty("scrollWidth", 390); await axe(page); await page.screenshot({ path: testInfo.outputPath("mobile-list.png") });
  await page.getByRole("button", { name: /Переместить: Большой список/ }).first().click(); await axe(page); await page.screenshot({ path: testInfo.outputPath("mobile-move.png") }); await close(page);
  await page.setViewportSize({ width: 320, height: 760 }); await data(page); await axe(page); expect(await page.getByRole("dialog").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true); await page.screenshot({ path: testInfo.outputPath("narrow-data.png") });
});

for (const mode of ["granted", "error", "unsupported"] as const) {
  test(`storage API ${mode} remains explicit and does not break CRUD`, async ({ page }) => {
    await page.addInitScript((mode) => {
      Object.defineProperty(navigator.storage, "persist", { value: mode === "unsupported" ? undefined : async () => { if (mode === "error") throw new Error("Injected permission failure"); return true; } });
      if (mode === "unsupported") { Object.defineProperty(navigator.storage, "persisted", { value: undefined }); Object.defineProperty(navigator.storage, "estimate", { value: undefined }); }
    }, mode);
    await start(page); await data(page); const request = page.getByRole("button", { name: "Запросить защиту хранения", exact: true });
    if (mode === "unsupported") { await expect(request).toBeDisabled(); await expect(page.getByText("API не поддерживается", { exact: true })).toBeVisible(); }
    else { await request.click(); await expect(page.getByText(mode === "granted" ? "Защита предоставлена" : "Ошибка запроса защиты; повторите. CRUD доступен", { exact: true })).toBeVisible(); }
    await axe(page); await close(page); await add(page, `CRUD ${mode}`);
  });
}

test("anchor edited in another tab during drag rejects stale drop without remount or extra outbox", async ({ page, context }) => {
  await start(page); await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Инбокс/ }).click(); await add(page, "Drag source"); await add(page, "Drag anchor");
  await data(page); const before = await download(page); await close(page);
  const other = await context.newPage(); await start(other); await other.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Инбокс/ }).click();
  await rows(other).last().focus(); await other.keyboard.press("Enter"); const edit = other.getByRole("textbox", { name: "Редактировать название задачи", exact: true }); await edit.fill("Anchor edited");
  const from = await page.getByRole("button", { name: "Переместить: Drag source", exact: true }).boundingBox(), to = await page.getByRole("button", { name: "Переместить: Drag anchor", exact: true }).boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2); await page.mouse.down(); await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 12 });
  await edit.press("Enter"); await expect(page.getByRole("button", { name: "Anchor edited", exact: true })).toBeVisible(); await page.mouse.up();
  await expect(page.getByRole("alert").filter({ hasText: "Задача изменилась в другой вкладке" })).toBeVisible(); await expect(rows(page).first()).toContainText("Drag source");
  await data(page); const after = await download(page); expect(after.tables.sync_queue.length).toBe(before.tables.sync_queue.length + 1);
  expect(after.tables.tasks.map((task: { sort_key: string }) => task.sort_key)).toEqual(before.tables.tasks.map((task: { sort_key: string }) => task.sort_key));
  await other.close();
});

test("filtered parent promotes child visually but leaves drag disabled and move alternative available", async ({ page }) => {
  await start(page); await page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: /^Инбокс/ }).click(); await add(page, "Parent");
  await page.getByRole("button", { name: "Parent", exact: true }).click(); await page.getByRole("textbox", { name: "Название подзадачи", exact: true }).fill("Child");
  await page.getByRole("button", { name: "Добавить подзадачу", exact: true }).click(); await expect(page.getByRole("textbox", { name: "Название подзадачи", exact: true })).toHaveValue(""); await close(page);
  await expect(page.getByRole("button", { name: "Переместить: Child", exact: true })).toHaveAttribute("aria-roledescription", "sortable");
  await page.getByRole("checkbox", { name: "Выполнить: Parent", exact: true }).click(); await expect(rows(page)).toHaveCount(1);
  const move = page.getByRole("button", { name: "Переместить: Child", exact: true }); await expect(move).toBeEnabled(); await expect(move).not.toHaveAttribute("aria-roledescription");
  await move.focus(); await move.press("Space"); await expect(page.getByRole("dialog")).toBeVisible(); await choose(page, "Родитель назначения", "Корневая задача"); await page.getByRole("button", { name: "Переместить", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden(); await expect(move).toHaveAttribute("aria-roledescription", "sortable"); await axe(page);
});
