import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

export function offlineShell(): Plugin {
  return {
    name: "questlog-offline-shell", apply: "build", enforce: "post",
    generateBundle(_, bundle) {
      const publicFiles = ["manifest.webmanifest", "icon.svg", "favicon.svg"];
      const hash = createHash("sha256");
      for (const name of Object.keys(bundle).sort()) { const file = bundle[name]!; hash.update(name); hash.update(file.type === "chunk" ? file.code : file.source); }
      for (const file of publicFiles) hash.update(readFileSync(new URL(`./public/${file}`, import.meta.url)));
      const version = hash.digest("hex").slice(0, 20);
      const assets = [...Object.keys(bundle).filter((name) => !name.endsWith(".map")), ...publicFiles];
      this.emitFile({ type: "asset", fileName: "sw.js", source: `
const BASE = new URL('./', self.location).pathname;
const PREFIX = 'questlog-shell:' + BASE + ':';
const CACHE = PREFIX + '${version}';
const ASSETS = ${JSON.stringify(assets)}.map(name => BASE + name);
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try { const cache = await caches.open(CACHE); await cache.addAll(ASSETS.map(url => new Request(url, {cache: 'reload'}))); }
    catch (error) { await caches.delete(CACHE); throw error; }
  })());
});
// Claim only after successful activation; no reload or automatic skipWaiting.
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
// No old-cache deletion: open tabs
// can still request their previous version's lazy chunks.
self.addEventListener('message', event => {
  if (event.data === 'ACTIVATE_UPDATE') self.skipWaiting();
});
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith(BASE) || url.pathname.startsWith(BASE + 'api/') || url.pathname === BASE + 'api') return;
  if (request.mode === 'navigate') {
    event.respondWith(caches.open(CACHE).then(cache => cache.match(BASE + 'index.html')).then(response => response || fetch(request)));
    return;
  }
  if (url.search || (!ASSETS.includes(url.pathname) && !url.pathname.startsWith(BASE + 'assets/'))) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE), own = await cache.match(request, {ignoreVary: true});
    if (own) return own;
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) {
      const old = await (await caches.open(key)).match(request, {ignoreVary: true}); if (old) return old;
    }
    return fetch(request);
  })());
});
` });
    },
  };
}
