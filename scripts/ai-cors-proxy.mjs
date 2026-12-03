#!/usr/bin/env node
// Dev-only CORS helper for OpenAI-compatible providers that do not send the
// Access-Control-Allow-Origin headers a browser needs.
//
// QuestLog never proxies your key. This process runs on your machine, forwards
// requests to one fixed upstream and adds CORS headers so the browser accepts
// the response. Treat it as a local development aid, not a production server.
//
// Usage:
//   AI_PROXY_UPSTREAM="https://code.verboo.ai/router/v1" node scripts/ai-cors-proxy.mjs
//
// Then in QuestLog (AI и ключи → провайдер Custom):
//   base URL = http://127.0.0.1:8787
//   model    = the provider's model id
//
// The page must be served over http (dev/preview). An https page cannot call
// this http loopback proxy because of mixed content.
//
// Guardrails: binds loopback only, forwards to the configured origin only,
// follows no redirects and logs no headers, bodies, keys or query strings.

import http from "node:http";
import https from "node:https";

const HOST = process.env.AI_PROXY_HOST ?? "127.0.0.1";
const PORT = Number(process.env.AI_PROXY_PORT ?? 8787);
const UPSTREAM = process.env.AI_PROXY_UPSTREAM ?? "";
const TIMEOUT_MS = 60_000;

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
if (!LOOPBACK.has(HOST)) {
  console.error("AI_PROXY_HOST must stay on loopback. Refusing to start.");
  process.exit(1);
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535) {
  console.error("AI_PROXY_PORT must be a valid TCP port.");
  process.exit(1);
}

let upstream;
try {
  upstream = new URL(UPSTREAM);
} catch {
  console.error('Set AI_PROXY_UPSTREAM, e.g. AI_PROXY_UPSTREAM="https://host/router/v1".');
  process.exit(1);
}
if (upstream.protocol !== "https:" && !(upstream.protocol === "http:" && LOOPBACK.has(upstream.hostname))) {
  console.error("Upstream must be https (or http on loopback).");
  process.exit(1);
}
if (upstream.search || upstream.hash || upstream.username || upstream.password) {
  console.error("Upstream must not contain credentials, query or fragment.");
  process.exit(1);
}

const upstreamBasePath = upstream.pathname.replace(/\/+$/, "");

function corsHeaders(requestOrigin) {
  return {
    "access-control-allow-origin": requestOrigin || "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": [
      "authorization", "content-type", "accept", "x-api-key",
      "anthropic-version", "anthropic-dangerous-direct-browser-access",
    ].join(", "),
    "access-control-max-age": "600",
  };
}

const server = http.createServer((request, response) => {
  const origin = typeof request.headers.origin === "string" ? request.headers.origin : "";

  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders(origin));
    response.end();
    return;
  }

  let incoming;
  try {
    incoming = new URL(request.url ?? "/", "http://localhost");
  } catch {
    response.writeHead(400, corsHeaders(origin));
    response.end();
    return;
  }

  // Fixed origin + base path, so this cannot act as an open proxy.
  const target = new URL(upstream.origin + upstreamBasePath + incoming.pathname);
  const transport = target.protocol === "https:" ? https : http;

  const headers = {};
  for (const name of [
    "authorization", "content-type", "accept", "x-api-key",
    "anthropic-version", "anthropic-dangerous-direct-browser-access",
  ]) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }

  const forward = transport.request(target, {
    method: request.method,
    headers,
    timeout: TIMEOUT_MS,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, {
      ...corsHeaders(origin),
      "content-type": upstreamResponse.headers["content-type"] ?? "application/json",
      "cache-control": "no-store",
    });
    upstreamResponse.pipe(response);
  });

  forward.on("timeout", () => forward.destroy(new Error("timeout")));
  forward.on("error", () => {
    if (!response.headersSent) response.writeHead(502, corsHeaders(origin));
    response.end();
  });

  request.pipe(forward);
});

server.listen(PORT, HOST, () => {
  // Only the method and path are logged; headers and bodies never are.
  console.log(`AI CORS proxy on http://${HOST}:${PORT} → ${upstream.origin}${upstreamBasePath}`);
  console.log("Dev aid only: your key passes through this local process. Stop it when done.");
});
