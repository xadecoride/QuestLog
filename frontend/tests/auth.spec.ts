import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createServer, request as httpRequest, type Server } from "node:http";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

let url: string, server: Server, api: ChildProcess;
let mode: "normal" | "reject" | "outage" | "delay" | "wrong" | "lost_push" = "normal";
let syncCalls = 0;
const requests: { bearer: string; bodyBytes: number }[] = [];
const publicVector = JSON.parse(await readFile(resolve("../fixtures/auth-v1.json"), "utf8")) as Record<string, string>;
const policyEvents = new WeakMap<BrowserContext, unknown[]>();
async function watchPolicy(context: BrowserContext) {
  const events: unknown[] = []; policyEvents.set(context, events);
  await context.exposeBinding("reportPolicyViolation", (_source, event: unknown) => events.push(event));
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      void (window as unknown as { reportPolicyViolation: (event: unknown) => Promise<void> }).reportPolicyViolation({ directive: event.violatedDirective, blocked: event.blockedURI, source: event.sourceFile, line: event.lineNumber });
    });
  });
}

test.beforeEach(async () => {
  test.setTimeout(120_000);
  let temporary = tmpdir(); try { await access("/tmp/opencode"); temporary = "/tmp/opencode"; } catch { /* CI may not have harness directory. */ }
  const dir = await mkdtemp(join(temporary, "questlog-auth-browser-")), binary = join(dir, "api");
  await promisify(execFile)("go", ["build", "-trimpath", "-o", binary, "./cmd/server"], { cwd: resolve("../backend"), env: { ...process.env, CGO_ENABLED: "0" }, timeout: 90_000 });
  const reservation = createServer(); await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
  const port = (reservation.address() as AddressInfo).port; await new Promise<void>((done) => reservation.close(() => done()));
  api = spawn(binary, [], { env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), SQLITE_PATH: join(dir, "fixture.db"), ALLOW_INSECURE_LOOPBACK: "true", TRUSTED_PROXY_CIDRS: "", GIN_MODE: "release" }, stdio: "ignore" });
  await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${port}/healthz`)).status; } catch { return 0; } }, { timeout: 15_000 }).toBe(200);
  const root = resolve("dist"), caddyfile = await readFile(resolve("../deployment/Caddyfile"), "utf8");
  const csp = caddyfile.match(/Content-Security-Policy "([^"]+)"/)![1]!;
  server = createServer((request, response) => {
    void (async () => {
      response.setHeader("Content-Security-Policy", csp); response.setHeader("Cache-Control", "no-store"); response.setHeader("X-Content-Type-Options", "nosniff");
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path.startsWith("/api/")) {
        if (path.endsWith("/bootstrap")) {
          const parts: Buffer[] = []; for await (const chunk of request) parts.push(Buffer.from(chunk));
          requests.push({ bearer: request.headers.authorization ?? "", bodyBytes: Buffer.concat(parts).length });
          if (mode === "delay") return; // Hold open until client abort or fixture cleanup.
          if (mode === "outage") { response.destroy(); return; }
          if (mode === "reject") { response.writeHead(401, { "Content-Type": "application/json" }); response.end('{"error":{"code":"UNAUTHORIZED"}}'); return; }
          if (mode === "wrong") { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify({ workspace_id: "a".repeat(64), protocol_version: 1, server_time: "2026-11-25T00:00:00Z", cursor: "0" })); return; }
        }
        if (path.includes("/sync/")) syncCalls++;
        const lose = mode === "lost_push" && path.endsWith("/push"); if (lose) mode = "normal";
        const upstream = httpRequest({ hostname: "127.0.0.1", port, path: request.url!.replace(/^\/api/, ""), method: request.method, headers: request.headers }, (result) => {
          // Lose the acknowledgement body after Go has committed. A bare socket
          // reset before headers may be transparently retried by Chromium itself.
          if (lose) { result.resume(); result.on("end", () => { response.writeHead(200, { "Content-Type": "application/json" }); response.end("{"); }); return; }
          response.writeHead(result.statusCode!, result.headers); result.pipe(response);
        });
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
test.beforeEach(async ({ context }) => {
  mode = "normal"; requests.length = 0; syncCalls = 0;
  await watchPolicy(context);
});
test.afterEach(async ({ context }) => {
  expect(policyEvents.get(context)).toEqual([]);
});
test.afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
  if (api && api.exitCode === null) { const exited = new Promise<void>((done) => api.once("exit", () => done())); api.kill("SIGTERM"); await exited; }
});

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });
async function start(page: Page) { await page.goto(`${url}?legacyHttpSync=1`); await expect(quick(page)).toBeEnabled(); }
async function data(page: Page) { await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click(); await expect(page.getByRole("button", { name: "Повторить чтение ключа", exact: true })).toBeEnabled(); }
async function close(page: Page) { await page.getByRole("button", { name: "Закрыть редактор", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden(); }
async function save(page: Page) { await page.getByRole("checkbox", { name: "Я сохранил копию ключа вне браузера и понимаю риск потери", exact: true }).check(); await page.getByRole("button", { name: "Сохранить ключ на устройстве", exact: true }).click(); await expect(page.getByRole("button", { name: "Проверить доступ к серверу", exact: true })).toBeEnabled(); }
async function paste(page: Page, root: string) { await page.getByLabel("Импорт корневого ключа", { exact: true }).fill(root); await page.getByRole("button", { name: "Проверить вставленный ключ", exact: true }).click(); await save(page); }
async function download(page: Page, name: string) { const event = page.waitForEvent("download"); await page.getByRole("button", { name, exact: true }).click(); return readFile((await (await event).path())!, "utf8"); }
async function audit(page: Page, name: string) {
  await page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))); });
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze(); expect(result.violations).toEqual([]);
  await test.info().attach(name + "-axe.json", { body: JSON.stringify({ violations: result.violations.length, incomplete: result.incomplete.length }), contentType: "application/json" });
}

test("root generate/reveal/QR/file/reload, real API repeat and no task/cache secrets", async ({ page, browser, context }) => {
  const pageErrors: string[] = []; page.on("pageerror", (e) => pageErrors.push(e.message));
  await start(page); await quick(page).fill("Не отправлять локальную задачу"); await quick(page).press("Enter"); await data(page);
  const before = JSON.parse(await download(page, "Скачать JSON-копию"));
  await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click();
  await expect(page.getByRole("button", { name: "Сохранить ключ на устройстве", exact: true })).toBeDisabled();
  await expect(page.getByLabel("Корневой ключ", { exact: true })).toHaveCount(0); expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "Показать ключ", exact: true }).focus(); await page.keyboard.press("Enter");
  const master = await page.getByLabel("Корневой ключ", { exact: true }).inputValue(); expect(master).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "Скрыть ключ", exact: true }).click(); await expect(page.getByLabel("Корневой ключ", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Показать QR ключа", exact: true }).click(); await expect(page.getByRole("img", { name: /QR корневого ключа/ })).toBeVisible(); await audit(page, "qr");
  await page.screenshot({ path: test.info().outputPath("desktop-root.png") });
  await page.getByRole("button", { name: "Скрыть QR ключа", exact: true }).click(); await expect(page.getByRole("img", { name: /QR корневого ключа/ })).toHaveCount(0);
  const rootJson = await download(page, "Скачать копию ключа"); expect(JSON.parse(rootJson)).toEqual({ format: "questlog-root", format_version: 1, master });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
  await page.getByRole("button", { name: "Копировать ключ", exact: true }).click(); expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(master);
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await save(page); expect(requests).toHaveLength(0);
  for (let i = 0; i < 2; i++) { await page.getByRole("button", { name: "Проверить доступ к серверу", exact: true }).click(); await expect(page.getByText(/Доступ к серверу подтвержден\./)).toBeVisible(); }
  expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]); expect(requests[0]!.bodyBytes).toBe(0); expect(requests[0]!.bearer).not.toContain(master);
  const after = JSON.parse(await download(page, "Скачать JSON-копию")); expect(after.tables).toEqual(before.tables); expect(after.identity).toEqual(before.identity); expect(JSON.stringify(after)).not.toContain(master);
  await close(page); await page.reload(); await expect(quick(page)).toBeEnabled(); await data(page); await page.getByRole("button", { name: "Показать ключ", exact: true }).click(); await expect(page.getByLabel("Корневой ключ", { exact: true })).toHaveValue(master); await close(page);
  expect(await page.locator("input").evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).not.toContain(master);
  const keys = await page.evaluate(async () => { const all: string[] = []; for (const cache of await caches.keys()) for (const request of await (await caches.open(cache)).keys()) all.push(request.url); return all; }); expect(keys.some((key) => key.includes("/api/") || key.includes(master))).toBe(false);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true); await page.reload(); await expect(quick(page)).toBeEnabled(); await data(page); await expect(page.getByRole("button", { name: "Проверить доступ к серверу", exact: true })).toBeEnabled(); await close(page); await context.setOffline(false);
  const second = await browser.newContext();
  try {
    await watchPolicy(second);
    const other = await second.newPage(); await start(other); await data(other); await other.getByLabel("Выбрать файл ключа", { exact: true }).setInputFiles({ name: "questlog-root.json", mimeType: "application/json", buffer: Buffer.from(rootJson) }); await save(other);
    await other.getByRole("button", { name: "Проверить доступ к серверу", exact: true }).click(); await expect(other.getByText(/Доступ к серверу подтвержден\./)).toBeVisible(); expect(requests[2]!.bearer).toBe(requests[0]!.bearer);
    await other.setViewportSize({ width: 320, height: 760 }); await other.emulateMedia({ reducedMotion: "reduce" }); await audit(other, "narrow-saved-root"); expect(await other.getByRole("dialog").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true); await other.screenshot({ path: test.info().outputPath("narrow-root.png") });
  } finally { await second.close(); expect(policyEvents.get(second)).toEqual([]); }
  expect(pageErrors).toEqual([]);
});

test("paste/file strictness, dirty-close/import guards, concurrent root conflict and unchanged saved root", async ({ page, context }) => {
  await start(page); await data(page); await page.getByLabel("Импорт корневого ключа", { exact: true }).fill("bad root"); await page.getByRole("button", { name: "Проверить вставленный ключ", exact: true }).click(); await expect(page.getByRole("alert").filter({ hasText: "Неверный ключ" })).toBeVisible();
  await expect(page.getByLabel("Импорт корневого ключа", { exact: true })).toHaveValue("bad root"); await expect(page.getByLabel("Выбрать JSON-копию", { exact: true })).toBeDisabled();
  await page.keyboard.press("Escape"); await expect(page.getByText("Есть несохраненные изменения. Закрыть без сохранения?", { exact: true })).toBeVisible(); await page.getByRole("button", { name: "Продолжить редактирование", exact: true }).click();
  await page.getByLabel("Выбрать файл ключа", { exact: true }).setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from('{"format":"questlog-local-backup"}') }); await expect(page.getByRole("alert").filter({ hasText: "Неверный ключ" })).toBeVisible();
  const second = await context.newPage(); await start(second); await data(second);
  await page.getByLabel("Импорт корневого ключа", { exact: true }).fill("questlog-root-v1:" + publicVector.master); await page.getByRole("button", { name: "Проверить вставленный ключ", exact: true }).click();
  await second.getByRole("button", { name: "Создать корневой ключ", exact: true }).click(); await save(second);
  await page.getByRole("checkbox", { name: "Я сохранил копию ключа вне браузера и понимаю риск потери", exact: true }).check(); await page.getByRole("button", { name: "Сохранить ключ на устройстве", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "уже сохранен другой ключ" })).toBeVisible();
  await page.getByRole("button", { name: "Показать ключ", exact: true }).click(); await expect(page.getByLabel("Корневой ключ", { exact: true })).toHaveValue(publicVector.master!);
  await page.getByRole("button", { name: "Отменить подготовку ключа", exact: true }).click(); await page.getByRole("button", { name: "Показать ключ", exact: true }).click(); expect(await page.getByLabel("Корневой ключ", { exact: true }).inputValue()).not.toBe(publicVector.master);
  await audit(page, "conflict-retained"); expect(requests).toHaveLength(0); await second.close();
});

test("storage denial/retry, API failure/identity mismatch/cancel, masked root retained", async ({ page }) => {
  await page.addInitScript(() => {
    const original = indexedDB.open.bind(indexedDB); let denied = true;
    (window as unknown as { allowRootStorage: () => void }).allowRootStorage = () => { denied = false; };
    indexedDB.open = (...args) => { if (denied && args[0] === "questlog::credentials") throw new DOMException("denied", "SecurityError"); return original(...args); };
  });
  await start(page); await data(page); await expect(page.getByRole("alert").filter({ hasText: "Не удалось прочитать или сохранить ключ" })).toBeVisible(); await expect(page.getByRole("button", { name: "Создать корневой ключ", exact: true })).toBeDisabled();
  await page.evaluate(() => (window as unknown as { allowRootStorage: () => void }).allowRootStorage()); await page.getByRole("button", { name: "Повторить чтение ключа", exact: true }).click(); await expect(page.getByRole("button", { name: "Создать корневой ключ", exact: true })).toBeEnabled(); await paste(page, publicVector.master!);
  for (const [state, text] of [["reject", "Сервер отклонил ключ"], ["wrong", "Ответ сервера не соответствует"], ["outage", "Операция не выполнена"]] as const) {
    mode = state; await page.getByRole("button", { name: "Проверить доступ к серверу", exact: true }).click(); await expect(page.getByRole("alert").filter({ hasText: text })).toBeVisible(); await expect(page.getByRole("button", { name: "Проверить доступ к серверу", exact: true })).toBeEnabled();
  }
  mode = "delay"; await page.getByRole("button", { name: "Проверить доступ к серверу", exact: true }).click(); await page.getByRole("button", { name: "Отменить проверку доступа", exact: true }).click(); await expect(page.getByRole("alert").filter({ hasText: "Проверка отменена" })).toBeVisible();
  await page.getByRole("button", { name: "Показать ключ", exact: true }).click(); await expect(page.getByLabel("Корневой ключ", { exact: true })).toHaveValue(publicVector.master!); await page.getByRole("button", { name: "Скрыть ключ", exact: true }).click(); await audit(page, "api-cancelled");
  mode = "normal"; await page.getByRole("button", { name: "Проверить доступ к серверу", exact: true }).click(); await expect(page.getByText(/Доступ к серверу подтвержден\./)).toBeVisible(); expect(requests.every((request) => request.bearer === "Bearer " + publicVector.auth && request.bodyBytes === 0)).toBe(true);
});

test("sync opt-in, lost success retry, two independent devices, confirmed history and private backup", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const errors: string[] = []; page.on("pageerror", (e) => errors.push(e.message));
  await start(page); await quick(page).fill("Сохранить на двух устройствах"); await quick(page).press("Enter"); await data(page);
  await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click();
  const rootFile = JSON.parse(await download(page, "Скачать копию ключа")); await save(page);
  expect(syncCalls).toBe(0); await expect(page.getByRole("button", { name: "Включить синхронизацию", exact: true })).toBeDisabled();
  const initial = JSON.parse(await download(page, "Скачать JSON-копию"));
  await page.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }).check();
  mode = "lost_push"; await page.getByRole("button", { name: "Включить синхронизацию", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "INVALID_RESPONSE" })).toBeVisible();
  const interrupted = JSON.parse(await download(page, "Скачать JSON-копию"));
  expect(interrupted.tables.sync_requests).toHaveLength(1);
  expect(interrupted.tables.sync_queue[0].id).toBe(initial.tables.sync_queue[0].id);
  await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
  const first = JSON.parse(await download(page, "Скачать JSON-копию"));
  expect(first.format_version).toBe(2); expect(first.identity).toEqual(initial.identity);
  expect(first.tables.sync_queue).toHaveLength(1); expect(first.tables.sync_receipts[0].receipt).toMatchObject({ status: "duplicate", committed_revision: "1" });
  expect(first.tables.sync_requests).toEqual(interrupted.tables.sync_requests);
  expect(JSON.stringify(first)).not.toContain(rootFile.master);
  const otherContext = await browser.newContext(); await watchPolicy(otherContext);
  try {
    const other = await otherContext.newPage(); await start(other); await data(other); await paste(other, rootFile.master);
    await other.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }).check();
    await other.getByRole("button", { name: "Включить синхронизацию", exact: true }).click();
    await expect(other.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    const second = JSON.parse(await download(other, "Скачать JSON-копию"));
    expect(second.identity.workspace_id).not.toBe(first.identity.workspace_id); expect(second.identity.device_id).not.toBe(first.identity.device_id);
    expect(second.tables.tasks[0]).toMatchObject({ id: first.tables.tasks[0].id, title: "Сохранить на двух устройствах", workspace_id: second.identity.workspace_id, sync_version: "1" });
    await close(other); await other.getByRole("checkbox", { name: "Выполнить: Сохранить на двух устройствах", exact: true }).click();
    await expect(other.getByRole("checkbox", { name: "Выполнить: Сохранить на двух устройствах", exact: true })).toHaveCount(0);
    await data(other); await other.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click();
    await expect(other.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    const completed = JSON.parse(await download(other, "Скачать JSON-копию")); expect(completed.tables.activity_completions).toHaveLength(1); expect(completed.tables.tasks[0].status).toBe("completed");
    await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(page.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    const unchanged = JSON.parse(await download(page, "Скачать JSON-копию")); expect(unchanged.tables.tasks[0].status).toBe("completed"); expect(unchanged.tables.activity_completions).toHaveLength(0); expect(unchanged.tables.authoritative_completions).toHaveLength(1); expect(unchanged.tables.economy_ledger).toHaveLength(1); expect(unchanged.tables.characters[0]).toMatchObject({ xp_total: 32, gold_balance: 11 });
    await other.setViewportSize({ width: 320, height: 760 }); await other.emulateMedia({ reducedMotion: "reduce" }); await other.getByRole("heading", { name: "Синхронизация", exact: true }).scrollIntoViewIfNeeded(); await audit(other, "sync-narrow-confirmed");
    expect(await other.getByRole("dialog").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true); await other.screenshot({ path: test.info().outputPath("narrow-sync.png") });
    await page.getByRole("heading", { name: "Синхронизация", exact: true }).scrollIntoViewIfNeeded(); await audit(page, "sync-desktop"); await page.screenshot({ path: test.info().outputPath("desktop-sync.png") });
    await page.getByRole("button", { name: "Поставить синхронизацию на паузу", exact: true }).click(); await expect(page.getByRole("dialog").getByText("Синхронизация на паузе", { exact: true })).toBeVisible();
    await close(page); await page.reload(); await expect(quick(page)).toBeEnabled(); await data(page); await expect(page.getByRole("dialog").getByText("Синхронизация на паузе", { exact: true })).toBeVisible();
    const paused = JSON.parse(await download(page, "Скачать JSON-копию")); expect(paused.tables.sync_control[0].enabled).toBe(false); expect(paused.tables.sync_requests).toEqual(first.tables.sync_requests);
    const keys = await page.evaluate(async () => { const urls: string[] = []; for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(request.url); return urls; }); expect(keys.some((key) => key.includes("/api/"))).toBe(false);
  } finally { await otherContext.close(); expect(policyEvents.get(otherContext)).toEqual([]); }
  expect(errors).toEqual([]);
});

test("offline reload, edits during full snapshot, exclusive tabs and cancelled pull preserve pending data", async ({ page, context, browser }) => {
  test.setTimeout(120_000);
  await start(page); await quick(page).fill("Исходная задача"); await quick(page).press("Enter"); await data(page);
  await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click(); const rootFile = JSON.parse(await download(page, "Скачать копию ключа")); await save(page);
  const enable = async (target: Page) => { await target.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }).check(); await target.getByRole("button", { name: /^(Включить|Возобновить) синхронизацию$/ }).click(); await expect(target.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible(); };
  await enable(page); await close(page);
  const secondContext = await browser.newContext(); await watchPolicy(secondContext);
  try {
    const remote = await secondContext.newPage(); await start(remote); await data(remote); await paste(remote, rootFile.master); await enable(remote); await close(remote);
    await remote.getByRole("button", { name: "Исходная задача", exact: true }).click();
    await remote.getByRole("combobox", { name: "Приоритет", exact: true }).click(); await remote.getByRole("option", { name: "Высокий", exact: true }).click();
    await remote.getByRole("button", { name: "Сохранить задачу", exact: true }).click(); await expect(remote.getByRole("dialog")).toBeHidden();
    await data(remote); await remote.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(remote.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    await context.setOffline(true);
    const editTitle = async (target: Page, title: string) => { await target.locator("[data-task-key]").first().focus(); await target.keyboard.press("Enter"); const input = target.getByRole("textbox", { name: "Редактировать название задачи", exact: true }); await input.fill(title); await input.press("Enter"); await expect(target.getByRole("button", { name: title, exact: true })).toBeVisible(); };
    await editTitle(page, "Офлайн-правка"); await page.reload(); await expect(quick(page)).toBeEnabled(); await expect(page.getByRole("button", { name: "Офлайн-правка", exact: true })).toBeVisible();
    await data(page); const offlineCopy = JSON.parse(await download(page, "Скачать JSON-копию")); expect(offlineCopy.tables.sync_queue).toHaveLength(2);
    await context.setOffline(false);
    let expire = true; await page.route("**/api/v1/sync/pull?*", async (route) => {
      if (expire) { expire = false; await route.fulfill({ status: 409, contentType: "application/json", body: '{"error":{"code":"FULL_RESYNC_REQUIRED"}}' }); } else await route.continue();
    });
    let release!: () => void, arrived!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }), received = new Promise<void>((resolve) => { arrived = resolve; });
    await page.route("**/api/v1/sync/snapshot?*", async (route) => { const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }); });
    await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await received;
    await expect(page.getByRole("button", { name: "Перезагрузить приложение", exact: true })).toBeDisabled(); await expect(page.getByLabel("Выбрать JSON-копию", { exact: true })).toBeDisabled();
    const tab = await context.newPage(); await start(tab); await editTitle(tab, "Правка во время снимка"); await data(tab);
    const calls = syncCalls; await tab.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(tab.getByRole("button", { name: "Синхронизировать сейчас", exact: true })).toBeEnabled(); expect(syncCalls).toBe(calls);
    release(); await expect(page.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    const merged = JSON.parse(await download(page, "Скачать JSON-копию")); expect(merged.tables.tasks[0]).toMatchObject({ title: "Правка во время снимка", priority: "high" }); expect(merged.tables.sync_queue).toHaveLength(3); expect(merged.tables.activity_completions).toHaveLength(0);
    expect(merged.tables.sync_requests.slice(0, offlineCopy.tables.sync_requests.length)).toEqual(offlineCopy.tables.sync_requests);
    await remote.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(remote.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    const converged = JSON.parse(await download(remote, "Скачать JSON-копию")); expect(converged.tables.tasks[0]).toMatchObject({ title: "Правка во время снимка", priority: "high", sync_version: merged.tables.tasks[0].sync_version });
    await page.unroute("**/api/v1/sync/pull?*"); await page.unroute("**/api/v1/sync/snapshot?*"); await tab.close();
    let releaseCancel!: () => void, cancelArrived!: () => void; const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; }), waiting = new Promise<void>((resolve) => { cancelArrived = resolve; });
    await page.route("**/api/v1/sync/pull?*", async (route) => { const response = await route.fetch(); cancelArrived(); await cancelGate; await route.fulfill({ response }).catch(() => {}); });
    await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await waiting; await page.getByRole("button", { name: "Отменить отправку", exact: true }).click(); releaseCancel();
    await expect(page.getByRole("alert").filter({ hasText: "Отправка отменена" })).toBeVisible();
    const cancelled = JSON.parse(await download(page, "Скачать JSON-копию")); expect(cancelled.tables.sync_queue).toEqual(merged.tables.sync_queue); expect(cancelled.tables.sync_requests).toEqual(merged.tables.sync_requests); expect(cancelled.tables.sync_meta[0].last_pull_cursor).toBe(merged.tables.sync_meta[0].last_pull_cursor);
    await page.unroute("**/api/v1/sync/pull?*"); await close(page); await context.setOffline(true);
    await quick(page).fill("Отправить после восстановления сети"); await quick(page).press("Enter"); await expect(page.getByRole("button", { name: "Отправить после восстановления сети", exact: true })).toBeVisible();
    // Reconnecting fires an automatic cycle, but a cycle that the offline switch
    // interrupted parks the frozen mutation in its retry backoff, and the
    // foreground poll runs every 15 s (no background sync guarantee). The
    // assertion is unchanged: no manual sync, the edit is eventually confirmed.
    await context.setOffline(false); await expect(page.getByRole("button", { name: "Данные и офлайн", exact: true }).getByText("Изменения подтверждены", { exact: true })).toBeVisible({ timeout: 40_000 });
    await data(page); const online = JSON.parse(await download(page, "Скачать JSON-копию")); expect(online.tables.tasks).toHaveLength(2); expect(online.tables.sync_receipts).toHaveLength(4);
  } finally { await secondContext.close(); expect(policyEvents.get(secondContext)).toEqual([]); }
});

test("bound economy backup restores pending frozen IDs, local and confirmed history; root is separate", async ({ page, context, browser }) => {
  test.setTimeout(120_000);
  await start(page); await quick(page).fill("История остается локальной"); await quick(page).press("Enter"); await data(page);
  await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click(); const rootFile = await download(page, "Скачать копию ключа"); await save(page);
  await page.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }).check();
  await page.getByRole("button", { name: "Включить синхронизацию", exact: true }).click(); await expect(page.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible(); await close(page);
  await page.getByRole("checkbox", { name: "Выполнить: История остается локальной", exact: true }).click(); await expect(page.getByRole("checkbox", { name: "Выполнить: История остается локальной", exact: true })).toHaveCount(0);
  await data(page); await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(page.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
  // Freeze preparation offline before reopening the foreground scheduler.
  // Otherwise it may acknowledge the new create before lost_push is armed.
  await context.setOffline(true); await close(page);
  await quick(page).fill("Повторить после восстановления"); await quick(page).press("Enter"); await data(page);
  const offline = JSON.parse(await download(page, "Скачать JSON-копию")); expect(offline.tables.sync_queue).toHaveLength(3); expect(offline.tables.sync_receipts).toHaveLength(2);
  mode = "lost_push"; await context.setOffline(false); await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(page.getByRole("alert").filter({ hasText: "INVALID_RESPONSE" })).toBeVisible();
  const json = await download(page, "Скачать JSON-копию"), backup = JSON.parse(json); expect(backup.format_version).toBe(3); expect(backup.tables.sync_queue).toHaveLength(3); expect(backup.tables.sync_requests).toHaveLength(3); expect(backup.tables.sync_receipts).toHaveLength(2);
  const restoredContext = await browser.newContext(); await watchPolicy(restoredContext);
  try {
    const other = await restoredContext.newPage(); await start(other); await data(other);
    await other.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "bound-workspace.json", mimeType: "application/json", buffer: Buffer.from(json) });
    await other.getByRole("button", { name: "Подтвердить восстановление", exact: true }).click(); await expect(other.getByText(/Копия восстановлена\./)).toBeVisible();
    const calls = syncCalls;
    await other.getByRole("button", { name: "Перезагрузить приложение", exact: true }).click(); await other.getByRole("button", { name: "Перезагрузить, потеряв черновики", exact: true }).click(); await expect(quick(other)).toBeEnabled();
    await expect(other.getByRole("button", { name: "Повторить после восстановления", exact: true })).toBeVisible(); await data(other);
    await expect(other.getByRole("alert").filter({ hasText: "Сначала сохраните корневой ключ" })).toBeVisible(); expect(syncCalls).toBe(calls);
    const restored = JSON.parse(await download(other, "Скачать JSON-копию")); expect(restored.identity).toEqual(backup.identity);
    for (const name of ["tasks", "activity_completions", "authoritative_completions", "economy_ledger", "characters", "completion_estimates", "sync_queue", "sync_requests", "sync_receipts", "entity_shadows", "sync_meta"]) expect(restored.tables[name]).toEqual(backup.tables[name]);
    await other.getByLabel("Выбрать файл ключа", { exact: true }).setInputFiles({ name: "root.json", mimeType: "application/json", buffer: Buffer.from(rootFile) }); await save(other); expect(syncCalls).toBe(calls);
    await other.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(other.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible();
    await expect(other.getByText(/Cursor 3/)).toBeVisible();
    const retried = JSON.parse(await download(other, "Скачать JSON-копию")); expect(retried.tables.sync_requests).toEqual(backup.tables.sync_requests); expect(retried.tables.sync_queue).toHaveLength(3); expect(retried.tables.sync_receipts).toHaveLength(3); expect(retried.tables.activity_completions).toEqual(backup.tables.activity_completions);
    expect(retried.tables.tasks.find((task: { title: string }) => task.title === "История остается локальной").status).toBe("completed");
    expect(JSON.stringify(retried)).not.toContain(JSON.parse(rootFile).master); await audit(other, "bound-backup-restored");
  } finally { await restoredContext.close(); expect(policyEvents.get(restoredContext)).toEqual([]); }
});

test("economy offline two-device lifetime award, lost acknowledgement retry, reopen and HUD", async ({ page, context, browser }) => {
  test.setTimeout(120_000);
  await start(page); await quick(page).fill("Одно начисление за жизнь"); await quick(page).press("Enter"); await data(page);
  await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click(); const rootFile = JSON.parse(await download(page, "Скачать копию ключа")); await save(page);
  const enable = async (target: Page) => { const consent = target.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }); if (await consent.count()) await consent.check(); await target.getByRole("button", { name: /^(Включить|Возобновить) синхронизацию$/ }).click(); };
  const synced = async (target: Page) => { await expect(target.getByRole("dialog").getByText("Изменения подтверждены", { exact: true })).toBeVisible(); };
  await enable(page); await synced(page);
  const secondContext = await browser.newContext(); await watchPolicy(secondContext);
  try {
    const other = await secondContext.newPage(); await start(other); await data(other); await paste(other, rootFile.master); await enable(other); await synced(other);
    for (const target of [page, other]) { await target.getByRole("button", { name: "Поставить синхронизацию на паузу", exact: true }).click(); await close(target); }
    await context.setOffline(true); await secondContext.setOffline(true);
    for (const target of [page, other]) { await target.getByRole("checkbox", { name: "Выполнить: Одно начисление за жизнь", exact: true }).click(); await expect(target.getByRole("checkbox", { name: "Выполнить: Одно начисление за жизнь", exact: true })).toHaveCount(0); }
    // Completion credits immediately: no confirmation dialog, and level/XP/gold already show the note's award.
    await expect(page.getByRole("dialog")).toHaveCount(0); await expect(page.getByLabel("Опыт: 32", { exact: true })).toBeVisible(); await expect(page.getByLabel("Золото: 11", { exact: true })).toBeVisible(); await expect(page.getByLabel("Ожидает подтверждения: 32 XP, 11 G", { exact: true })).toBeVisible(); await expect(page.getByLabel("Подтверждено сервером: 0 XP, 0 G", { exact: true })).toBeVisible();
    await page.reload(); await expect(quick(page)).toBeEnabled(); await expect(page.getByLabel("Ожидает подтверждения: 32 XP, 11 G", { exact: true })).toBeVisible(); await audit(page, "economy-pending-offline");
    await data(page); await data(other); const pending = JSON.parse(await download(page, "Скачать JSON-копию")); expect(pending.tables.completion_estimates).toHaveLength(1);
    await context.setOffline(false); await secondContext.setOffline(false); mode = "lost_push";
    await enable(page); await expect(page.getByRole("alert").filter({ hasText: "INVALID_RESPONSE" })).toBeVisible();
    const lost = JSON.parse(await download(page, "Скачать JSON-копию")); expect(lost.tables.economy_ledger).toEqual([]); expect(lost.tables.sync_requests).toHaveLength(2);
    await enable(other); await synced(other); const otherCopy = JSON.parse(await download(other, "Скачать JSON-копию"));
    expect(otherCopy.tables.economy_ledger).toHaveLength(1); expect(otherCopy.tables.characters[0]).toMatchObject({ xp_total: 32, gold_balance: 11 });
    expect(otherCopy.tables.activity_completions[0].id).not.toBe(otherCopy.tables.authoritative_completions[0].id);
    await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await synced(page);
    const confirmed = JSON.parse(await download(page, "Скачать JSON-копию")); expect(confirmed.tables.economy_ledger).toEqual(otherCopy.tables.economy_ledger.map((entry: Record<string, unknown>) => ({ ...entry, workspace_id: confirmed.identity.workspace_id })));
    expect(confirmed.tables.sync_requests).toEqual(lost.tables.sync_requests); expect(confirmed.tables.sync_receipts.find((r: { id: string }) => r.id === pending.tables.completion_estimates[0].command_id).receipt.status).toBe("duplicate");
    await close(page); await expect(page.getByLabel("Подтверждено сервером: 32 XP, 11 G", { exact: true })).toBeVisible(); await expect(page.getByLabel("Ожидает подтверждения: 0 XP, 0 G", { exact: true })).toHaveCount(0); await expect(page.getByLabel("Опыт: 32", { exact: true })).toBeVisible();
    await page.keyboard.press("3"); await page.getByRole("checkbox", { name: "Открыть снова: Одно начисление за жизнь", exact: true }).click(); await page.keyboard.press("1");
    await page.getByRole("checkbox", { name: "Выполнить: Одно начисление за жизнь", exact: true }).click(); await data(page); await page.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await synced(page);
    const repeated = JSON.parse(await download(page, "Скачать JSON-копию")); expect(repeated.tables.economy_ledger).toEqual(confirmed.tables.economy_ledger); expect(repeated.tables.completion_estimates).toEqual(pending.tables.completion_estimates); expect(repeated.tables.activity_completions).toEqual(pending.tables.activity_completions);
    await close(page); await page.keyboard.press("3"); await audit(page, "economy-confirmed-journal"); await page.screenshot({ path: test.info().outputPath("economy-desktop.png") });
    await page.setViewportSize({ width: 320, height: 760 }); await page.emulateMedia({ reducedMotion: "reduce" }); await page.getByRole("button", { name: "Открыть навигацию", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Навигация QuestLog", exact: true }).getByLabel("Подтверждено сервером: 32 XP, 11 G", { exact: true })).toBeVisible(); await audit(page, "economy-mobile-hud"); await page.screenshot({ path: test.info().outputPath("economy-mobile.png") });
  } finally { await secondContext.close(); expect(policyEvents.get(secondContext)).toEqual([]); }
});

test("legacy backup is not back-paid or rewritten; explicit reopen/completion confirms a zero lifetime key", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await start(page); await quick(page).fill("История до экономики"); await quick(page).press("Enter"); await page.getByRole("checkbox", { name: "Выполнить: История до экономики", exact: true }).click(); await data(page);
  const fixture = JSON.parse(await download(page, "Скачать JSON-копию")); fixture.format_version = 1;
  for (const key of ["completion_estimates", "economy_ledger", "authoritative_completions", "characters"]) delete fixture.tables[key];
  const old = fixture.tables.sync_queue.find((q: { operation: string }) => q.operation === "task.complete"); old.payload = { task_id: old.entity_id, occurrence_key: null, completed_at: old.payload.completed_at };
  await page.getByRole("button", { name: "Создать корневой ключ", exact: true }).click(); const rootFile = JSON.parse(await download(page, "Скачать копию ключа"));
  const restoredContext = await browser.newContext(); await watchPolicy(restoredContext);
  try {
    const other = await restoredContext.newPage(); await start(other); await data(other); await other.getByLabel("Выбрать JSON-копию", { exact: true }).setInputFiles({ name: "legacy.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(fixture)) });
    await other.getByRole("button", { name: "Подтвердить восстановление", exact: true }).click(); await expect(other.getByText(/Копия восстановлена\./)).toBeVisible();
    await other.getByRole("button", { name: "Перезагрузить приложение", exact: true }).click(); await other.getByRole("button", { name: "Перезагрузить, потеряв черновики", exact: true }).click(); await expect(quick(other)).toBeEnabled();
    await data(other); const unchanged = JSON.parse(await download(other, "Скачать JSON-копию")); expect(unchanged.tables.activity_completions).toEqual(fixture.tables.activity_completions); expect(unchanged.tables.sync_queue).toEqual(fixture.tables.sync_queue); expect(unchanged.tables.completion_estimates).toBeUndefined();
    await paste(other, rootFile.master); await other.getByRole("checkbox", { name: "Я разрешаю передачу текста задач моему серверу без E2EE", exact: true }).check(); await other.getByRole("button", { name: "Включить синхронизацию", exact: true }).click();
    await expect(other.getByText(/OPERATION_NOT_SUPPORTED/)).toBeVisible(); const blocked = JSON.parse(await download(other, "Скачать JSON-копию")); expect(blocked.tables.sync_requests.find((q: { id: string }) => q.id === old.id).mutation.payload).toEqual(old.payload);
    await close(other); await other.keyboard.press("3"); await other.getByRole("checkbox", { name: "Открыть снова: История до экономики", exact: true }).click(); await other.keyboard.press("1"); await other.getByRole("checkbox", { name: "Выполнить: История до экономики", exact: true }).click(); await data(other);
    await other.getByRole("button", { name: "Синхронизировать сейчас", exact: true }).click(); await expect(other.getByText(/Cursor 3/)).toBeVisible();
    const zero = JSON.parse(await download(other, "Скачать JSON-копию")); expect(zero.tables.economy_ledger).toHaveLength(1); expect(zero.tables.economy_ledger[0]).toMatchObject({ xp_delta: 0, gold_delta: 0, calculation_snapshot: { reward_policy: "legacy_none" } });
    expect(zero.tables.characters[0]).toMatchObject({ xp_total: 0, gold_balance: 0 }); expect(zero.tables.activity_completions).toEqual(fixture.tables.activity_completions); expect(zero.tables.completion_estimates).toEqual([]);
    expect(zero.tables.sync_requests.find((q: { id: string }) => q.id === old.id)).toEqual(blocked.tables.sync_requests.find((q: { id: string }) => q.id === old.id)); expect(zero.tables.sync_queue.find((q: { id: string }) => q.id === old.id).state).toBe("blocked");
  } finally { await restoredContext.close(); expect(policyEvents.get(restoredContext)).toEqual([]); }
});
