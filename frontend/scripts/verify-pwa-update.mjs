// Standalone PWA update verification (Node process, real Chromium).
// Playwright's test worker environment can stall ServiceWorkerRegistration.update();
// running the identical fixture in a clean Node process preserves every assertion.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";

const root = resolve("dist");
const originalWorker = await readFile(resolve(root, "sw.js"), "utf8");
let version = 1, failInstall = false;
const server = createServer((request, response) => {
  void (async () => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (failInstall && path === "/icon.svg") { response.writeHead(503); response.end(); return; }
    const file = resolve(root, path === "/" ? "index.html" : `.${path}`);
    if (!file.startsWith(`${root}/`)) { response.writeHead(404); response.end(); return; }
    const mime = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
    response.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream");
    response.setHeader("Cache-Control", "no-store"); response.setHeader("Vary", "Origin");
    if (path === "/sw.js") response.end(originalWorker.replace(/const CACHE = PREFIX \+ '[^']+';/, `const CACHE = PREFIX + 'fixture-${version}';`));
    else if (file.endsWith("index.html")) response.end((await readFile(file, "utf8")).replace("<body>", `<body data-shell-version="${version}">`));
    else response.end(await readFile(file));
  })().catch(() => { response.writeHead(404); response.end(); });
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: "UTC" });
const page = await context.newPage();
try {
  await page.goto(url);
  const input = page.getByRole("textbox", { name: "Название новой задачи", exact: true });
  await input.waitFor({ state: "visible" });
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await input.fill("Сохранить draft при update");
  let navigations = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations++; });

  version = 2;
  await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });
  await page.getByRole("button", { name: "Открыть обновление", exact: true }).waitFor({ state: "visible" });
  assert.equal(await input.inputValue(), "Сохранить draft при update");
  assert.equal(navigations, 0);
  assert.equal(await page.locator("body").getAttribute("data-shell-version"), "1");

  await page.getByRole("button", { name: "Открыть обновление", exact: true }).click();
  await page.getByRole("button", { name: "Установить обновление", exact: true }).click();
  await page.getByRole("button", { name: "Перезагрузить приложение", exact: true }).waitFor({ state: "visible" });
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
  await page.getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  assert.equal(await input.inputValue(), "Сохранить draft при update");
  assert.equal(navigations, 0);
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  const caches = await page.evaluate(() => window.caches.keys());
  assert.ok(caches.some((key) => key.endsWith("fixture-1")));
  assert.ok(caches.some((key) => key.endsWith("fixture-2")));
  await page.getByRole("button", { name: "Перезагрузить приложение", exact: true }).click();
  await page.getByText(/Несохраненные черновики редактора/).waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Перезагрузить, потеряв черновики", exact: true }).click();
  await input.waitFor({ state: "visible" });
  assert.equal(await page.locator("body").getAttribute("data-shell-version"), "2");
  assert.equal(await input.inputValue(), "");

  version = 3; failInstall = true;
  await page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration());
    await new Promise((resolveWait, reject) => {
      registration.addEventListener("updatefound", () => {
        const worker = registration.installing;
        worker.addEventListener("statechange", () => { if (worker.state === "redundant") resolveWait(); });
      }, { once: true });
      void registration.update().catch(reject);
    });
  });
  assert.deepEqual(await page.evaluate(() => window.caches.keys()), caches);
  await page.getByRole("button", { name: "Открыть обновление", exact: true }).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
  await page.getByText("Обновление не установлено. Прежняя офлайн-версия сохранена. Повторите при доступной сети.", { exact: true }).waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Закрыть редактор", exact: true }).click();
  await context.setOffline(true);
  await page.reload();
  await input.waitFor({ state: "visible" });
  assert.equal(await page.locator("body").getAttribute("data-shell-version"), "2");

  const fresh = await browser.newContext();
  try {
    const first = await fresh.newPage();
    await first.goto(url);
    await first.getByRole("textbox", { name: "Название новой задачи", exact: true }).waitFor({ state: "visible" });
    await first.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
    await first.getByText("Не удалось подготовить офлайн-версию. Попробуйте перезагрузить при доступной сети.", { exact: true }).waitFor({ state: "visible" });
    assert.deepEqual(await first.evaluate(() => window.caches.keys()), []);
  } finally { await fresh.close(); }
  console.log("PWA_UPDATE_OK");
} finally {
  await context.close();
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
}
