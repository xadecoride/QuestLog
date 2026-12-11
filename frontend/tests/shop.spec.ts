import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createServer, request as httpRequest, type Server } from "node:http";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

let url: string, server: Server, api: ChildProcess;

test.beforeEach(async () => {
  test.setTimeout(150_000);
  let temporary = tmpdir(); try { await access("/tmp/opencode"); temporary = "/tmp/opencode"; } catch { /* CI may not provide the harness directory. */ }
  const dir = await mkdtemp(join(temporary, "questlog-shop-browser-")), binary = join(dir, "api");
  await promisify(execFile)("go", ["build", "-trimpath", "-o", binary, "./cmd/server"], { cwd: resolve("../backend"), env: { ...process.env, CGO_ENABLED: "0" }, timeout: 90_000 });
  const reservation = createServer(); await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
  const port = (reservation.address() as AddressInfo).port; await new Promise<void>((done) => reservation.close(() => done()));
  api = spawn(binary, [], { env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), SQLITE_PATH: join(dir, "fixture.db"), ALLOW_INSECURE_LOOPBACK: "true", TRUSTED_PROXY_CIDRS: "", GIN_MODE: "release" }, stdio: "ignore" });
  await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${port}/healthz`)).status; } catch { return 0; } }, { timeout: 15_000 }).toBe(200);
  const root = resolve("dist");
  server = createServer((request, response) => {
    void (async () => {
      response.setHeader("Cache-Control", "no-store"); response.setHeader("X-Content-Type-Options", "nosniff");
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path.startsWith("/api/")) {
        const upstream = httpRequest({ hostname: "127.0.0.1", port, path: request.url!.replace(/^\/api/, ""), method: request.method, headers: request.headers }, (result) => { response.writeHead(result.statusCode!, result.headers); result.pipe(response); });
        upstream.on("error", () => { response.writeHead(503); response.end(); });
        if (path.endsWith("/bootstrap")) upstream.end(); else request.pipe(upstream); return;
      }
      const file = resolve(root, path === "/" ? "index.html" : `.${path}`);
      if (!file.startsWith(`${root}/`)) { response.writeHead(404); response.end(); return; }
      const mime: Record<string, string> = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
      response.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream"); response.end(await readFile(file));
    })().catch(() => { response.writeHead(404); response.end(); });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
  if (api && api.exitCode === null) { const exited = new Promise<void>((done) => api.once("exit", () => done())); api.kill("SIGTERM"); await exited; }
});

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
const nav = (page: Page, label: string) => page.getByRole("navigation", { name: "Главная навигация", exact: true }).getByRole("button", { name: new RegExp(`^${label}`) }).click();
const hud = (page: Page) => page.getByRole("region", { name: "Персонаж — уровень, опыт и характеристики", exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
async function start(page: Page) { await page.goto(`${url}?legacyHttpSync=1`); await expect(quick(page)).toBeEnabled(); }
async function add(page: Page, title: string) { await quick(page).fill(title); await quick(page).press("Enter"); await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible(); }
async function data(page: Page) { await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click(); await expect(dialog(page)).toBeVisible(); }
async function close(page: Page) {
  await dialog(page).getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  const discard = page.getByRole("button", { name: "Не сохранять и закрыть", exact: true });
  if (await discard.isVisible().catch(() => false)) await discard.click();
  await expect(dialog(page)).toBeHidden();
}
async function save(page: Page) { await page.getByRole("checkbox", { name: "Я сохранил копию ключа вне браузера и понимаю риск потери", exact: true }).check(); await page.getByRole("button", { name: "Сохранить ключ на устройстве", exact: true }).click(); await expect(page.getByRole("button", { name: "Включить синхронизацию", exact: true })).toBeDisabled(); }
async function sync(page: Page) { await data(page); await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(dialog(page).getByText(/не подтверждено 0 · заблокировано \d+/)).toBeVisible(); await expect(dialog(page).getByText("Изменения подтверждены", { exact: true })).toBeVisible(); }
async function download(page: Page) { const event = page.waitForEvent("download"); await page.getByRole("button", { name: "Скачать JSON-копию", exact: true }).click(); return JSON.parse(await readFile((await (await event).path())!, "utf8")); }
async function axe(page: Page) {
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze(); expect(audit.violations).toEqual([]);
  await test.info().attach("axe-summary.json", { body: JSON.stringify({ url: page.url(), viewport: page.viewportSize(), violations: audit.violations.length, incomplete: audit.incomplete.length }), contentType: "application/json" });
}

test("shop spends confirmed gold, keeps pending purchases visible and freezes a missed habit with a shield", async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  await start(page);
  // A server-backed workspace is required for confirmed gold; shop never
  // spends the optimistic pending balance.
  await data(page); await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click(); await save(page);
  await page.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }).check();
  await page.getByRole("button", { name: "Включить синхронизацию", exact: true }).click();
  await expect(dialog(page).getByText("Изменения подтверждены", { exact: true })).toBeVisible();
  await close(page);

  await add(page, "Заработать золото");
  await page.locator("[data-task-key]").first().getByRole("checkbox", { name: /Выполнить:/ }).click();
  await sync(page); await close(page);
  await expect(hud(page).getByLabel("Подтверждено сервером: 32 XP, 11 G", { exact: true })).toBeVisible();

  // Keyboard shortcut 5 opens the shop as an action dialog, not a view.
  await page.keyboard.press("5");
  await expect(dialog(page)).toBeVisible(); await expect(page.getByRole("heading", { name: "Магазин", exact: true })).toBeVisible(); await axe(page);
  const form = dialog(page).locator("form");
  await form.getByLabel("Название", { exact: true }).fill("Щит");
  await form.getByLabel("Цена, G", { exact: true }).fill("10");
  await form.getByRole("combobox", { name: "Тип", exact: true }).click();
  await page.getByRole("option", { name: "Щит", exact: true }).click();
  await form.getByRole("button", { name: "Создать награду", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Награда создана локально" })).toBeVisible();
  await dialog(page).locator("summary").filter({ hasText: "Щит" }).click();
  await page.getByRole("button", { name: "Купить", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Покупка создана и ожидает подтверждения" })).toBeVisible();
  const history = page.getByRole("list", { name: "История покупок", exact: true });
  await expect(history.getByRole("listitem").filter({ hasText: "Щит" })).toContainText("Ожидает");
  // A pending purchase never reserves or spends confirmed gold locally; the
  // server remains the only authority and would reject a second overspend.
  await expect(history.getByRole("listitem").filter({ hasText: "Щит" })).toContainText("золото не списано до подтверждения");
  await expect(dialog(page).getByText("11 G доступно к покупке", { exact: true })).toBeVisible();
  await axe(page);
  await close(page);

  await data(page);
  const pending = await download(page);
  expect(pending.format_version).toBe(6);
  expect(pending.tables.rewards).toHaveLength(1);
  expect(pending.tables.rewards[0]).toMatchObject({ title: "Щит", price_gold: 10, kind: "shield", enabled: true });
  expect(pending.tables.inventory_purchases).toHaveLength(1);
  expect(pending.tables.inventory_purchases[0]).toMatchObject({ status: "pending", unit_price_gold: 10, total_price_gold: 10, remaining_quantity: 1 });
  expect(pending.tables.authoritative_purchases).toEqual([]);
  await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click();
  await expect(dialog(page).getByText("Изменения подтверждены", { exact: true })).toBeVisible();
  const confirmed = await download(page);
  expect(confirmed.tables.authoritative_purchases).toHaveLength(1);
  expect(confirmed.tables.authoritative_purchases[0]).toMatchObject({ status: "completed", remaining_quantity: 1, unit_price_gold: 10 });
  expect(confirmed.tables.economy_ledger.filter((row: { event_type: string }) => row.event_type === "purchase")).toHaveLength(1);
  expect(confirmed.tables.characters[0]).toMatchObject({ gold_balance: 1 });
  await close(page);
  await expect(hud(page).getByLabel("Подтверждено сервером: 32 XP, 1 G", { exact: true })).toBeVisible();

  await page.keyboard.press("5");
  await expect(history.getByRole("listitem").filter({ hasText: "Щит" })).toContainText("Подтверждено");
  await expect(history.getByRole("listitem").filter({ hasText: "Щит" })).toContainText("осталось 1 из 1");
  await close(page);

  // A missed habit occurrence can only spend the confirmed shield unit.
  await nav(page, "Привычки");
  await page.getByRole("button", { name: "Новая привычка", exact: true }).first().click();
  await page.getByRole("textbox", { name: "Название привычки", exact: true }).fill("Пропуск");
  await page.getByLabel("Время", { exact: true }).fill("00:00");
  await page.getByRole("button", { name: "Создать привычку", exact: true }).click();
  await expect(dialog(page)).toBeHidden();
  await page.keyboard.press("5");
  await expect(page.getByRole("heading", { name: "Магазин", exact: true })).toBeVisible();
  await expect(page.getByText("Щит замораживает одну истёкшую отметку привычки", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Заморозить", exact: true }).first().click();
  await expect(page.getByRole("status").filter({ hasText: "заморожена" })).toBeVisible();
  await axe(page);
  await close(page);

  await sync(page); await close(page);
  await page.keyboard.press("5");
  await expect(history.getByRole("listitem").filter({ hasText: "Щит" })).toContainText("осталось 0 из 1");
  await page.reload(); await expect(quick(page)).toBeEnabled();
  await nav(page, "Магазин");
  await expect(page.getByRole("dialog").getByText("Щит", { exact: true }).first()).toBeVisible();
  await expect(history.getByRole("listitem").filter({ hasText: "Щит" })).toContainText("осталось 0 из 1");
  await axe(page);
  expect(errors).toEqual([]);
});

test("a completion credits XP and gold immediately without a dialog, and pending gold cannot be spent", async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  await start(page);
  await add(page, "Мгновенная награда");

  // A single checkbox action completes the task: no confirm dialog and no
  // second "assign the reward" step. XP and gold are credited in the same UI step.
  await page.locator("[data-task-key]").first().getByRole("checkbox", { name: "Выполнить: Мгновенная награда", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Задача завершена сразу. Начислено +32 XP · 11 G (локально; сервер подтвердит в фоне). Повторных наград нет.", { exact: true })).toBeVisible();

  // The HUD shows the credited medium/medium on-time-less task reward even though
  // nothing has been sent to the server yet; the confirmed split stays separate.
  const region = hud(page);
  await expect(region.getByLabel("Опыт: 32", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Золото: 11", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Подтверждено сервером: 0 XP, 0 G", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Ожидает подтверждения: 32 XP, 11 G", { exact: true })).toBeVisible();

  // Reopening keeps the history and the already-credited reward; completing again
  // never adds a second award for the same task.
  await nav(page, "Журнал");
  await page.getByRole("checkbox", { name: "Открыть снова: Мгновенная награда", exact: true }).click();
  await expect(page.getByText("Задача снова открыта. История и прежние награды сохранены.", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Ожидает подтверждения: 32 XP, 11 G", { exact: true })).toBeVisible();
  await page.getByRole("checkbox", { name: "Выполнить: Мгновенная награда", exact: true }).click();
  await expect(page.getByText("Задача завершена сразу. Начислено +32 XP · 11 G (локально; сервер подтвердит в фоне). Повторных наград нет.", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Опыт: 32", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Золото: 11", { exact: true })).toBeVisible();

  // The optimistic gold is visible in the shop but explicitly unspendable: only
  // confirmed gold buys rewards, so a 10 G reward stays disabled at 0 confirmed.
  await page.keyboard.press("5");
  await expect(page.getByRole("heading", { name: "Магазин", exact: true })).toBeVisible();
  await expect(dialog(page).getByText("0 G доступно к покупке", { exact: true })).toBeVisible();
  await expect(dialog(page).getByText("+11 G ждёт сервер · покупки только за подтвержденное золото", { exact: true })).toBeVisible();
  const form = dialog(page).locator("form");
  await form.getByLabel("Название", { exact: true }).fill("Награда");
  await form.getByLabel("Цена, G", { exact: true }).fill("10");
  await form.getByRole("button", { name: "Создать награду", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Награда создана локально" })).toBeVisible();
  await dialog(page).locator("summary").filter({ hasText: "Награда" }).click();
  await expect(dialog(page).getByText("10 G · подтверждено 0 G", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Купить", exact: true })).toBeDisabled();
  await expect(page.getByRole("list", { name: "История покупок", exact: true }).or(dialog(page).getByText("Покупок пока нет. Подтвержденное золото можно потратить на награду или щит.", { exact: true }))).toBeVisible();
  await axe(page);
  await close(page);

  // The local estimate survives a reload: the credit is immediate and durable on
  // the device, still awaiting server confirmation.
  await page.reload(); await expect(quick(page)).toBeEnabled();
  await expect(region.getByLabel("Ожидает подтверждения: 32 XP, 11 G", { exact: true })).toBeVisible();
  await expect(region.getByLabel("Подтверждено сервером: 0 XP, 0 G", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
