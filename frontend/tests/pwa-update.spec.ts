import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { resolve, extname } from "node:path";

test("waiting update never reloads drafts, explicit activation retains old caches; failed install is atomic", async ({ page, context, browser }) => {
  let version = 1, failInstall = false;
  const root = resolve("dist"), originalWorker = await readFile(resolve(root, "sw.js"), "utf8");
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (failInstall && path === "/icon.svg") { response.writeHead(503); response.end(); return; }
      const file = resolve(root, path === "/" ? "index.html" : `.${path}`);
      if (!file.startsWith(`${root}/`)) { response.writeHead(404); response.end(); return; }
      const mime: Record<string, string> = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
      response.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream");
      response.setHeader("Cache-Control", "no-store"); response.setHeader("Vary", "Origin");
      if (path === "/sw.js") response.end(originalWorker.replace(/const CACHE = PREFIX \+ '[^']+';/, `const CACHE = PREFIX + 'fixture-${version}';`));
      else if (file.endsWith("index.html")) response.end((await readFile(file, "utf8")).replace("<body>", `<body data-shell-version="${version}">`));
      else response.end(await readFile(file));
    })().catch(() => { response.writeHead(404); response.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await page.goto(url); const input = page.getByRole("textbox", { name: "Название новой задачи", exact: true }); await expect(input).toBeEnabled();
    await page.evaluate(async () => { await navigator.serviceWorker.ready; }); await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await input.fill("Сохранить draft при update"); let navigations = 0; page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations++; });
    version = 2; await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration())!.update(); });
    await expect(page.getByRole("button", { name: "Открыть обновление", exact: true })).toBeVisible(); await expect(input).toHaveValue("Сохранить draft при update"); expect(navigations).toBe(0);
    await page.evaluate(async () => { await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
    expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
    await expect(page.locator("body")).toHaveAttribute("data-shell-version", "1");
    await page.getByRole("button", { name: "Открыть обновление", exact: true }).click(); await page.getByRole("button", { name: "Установить обновление", exact: true }).click();
    await expect(page.getByRole("button", { name: "Перезагрузить приложение", exact: true })).toBeEnabled();
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state)).toBe("activated");
    await page.getByRole("button", { name: "Закрыть редактор", exact: true }).click(); await expect(page.getByRole("dialog")).toBeHidden();
    await expect(input).toHaveValue("Сохранить draft при update"); expect(navigations).toBe(0);
    await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
    const caches = await page.evaluate(() => window.caches.keys()); expect(caches.some((key) => key.endsWith("fixture-1"))).toBe(true); expect(caches.some((key) => key.endsWith("fixture-2"))).toBe(true);
    await page.getByRole("button", { name: "Перезагрузить приложение", exact: true }).click(); await expect(page.getByText(/Несохраненные черновики редактора/)).toBeVisible();
    await page.getByRole("button", { name: "Перезагрузить, потеряв черновики", exact: true }).click(); await expect(input).toBeEnabled(); await expect(page.locator("body")).toHaveAttribute("data-shell-version", "2"); await expect(input).toHaveValue("");
    version = 3; failInstall = true;
    await page.evaluate(async () => {
      const registration = (await navigator.serviceWorker.getRegistration())!;
      await new Promise<void>((resolve, reject) => {
        registration.addEventListener("updatefound", () => { const worker = registration.installing!; worker.addEventListener("statechange", () => { if (worker.state === "redundant") resolve(); }); }, { once: true });
        void registration.update().catch(reject);
      });
    });
    expect(await page.evaluate(() => window.caches.keys())).toEqual(caches); await expect(page.getByRole("button", { name: "Открыть обновление", exact: true })).toBeHidden();
    await page.getByRole("button", { name: "Данные и офлайн", exact: true }).click(); await expect(page.getByText("Обновление не установлено. Прежняя офлайн-версия сохранена. Повторите при доступной сети.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Закрыть редактор", exact: true }).click();
    await context.setOffline(true); await page.reload(); await expect(input).toBeEnabled(); await expect(page.locator("body")).toHaveAttribute("data-shell-version", "2");
    const fresh = await browser.newContext();
    try {
      const first = await fresh.newPage(); await first.goto(url); await expect(first.getByRole("textbox", { name: "Название новой задачи", exact: true })).toBeEnabled();
      await first.getByRole("button", { name: "Данные и офлайн", exact: true }).click();
      await expect(first.getByText("Не удалось подготовить офлайн-версию. Попробуйте перезагрузить при доступной сети.", { exact: true })).toBeVisible();
      expect(await first.evaluate(() => window.caches.keys())).toEqual([]);
    } finally { await fresh.close(); }
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});
