import { normalizeBaseUrl, type AiProvider } from "./settings";

export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434";

/**
 * Reasons why a browser request from the QuestLog page to a local Ollama may
 * be blocked. These are diagnostics, not hard guards: browsers disagree on
 * loopback (Chrome treats http://127.0.0.1 as potentially trustworthy, others
 * block it as mixed content), so a working setup must still be attempted.
 */
export type AiConnectivityIssue = "mixed_content" | "private_network" | "cors" | "wrong_base_url";

export type AiPageEnv = { protocol: string; origin: string };

export type AiConnectivityTarget = { provider: AiProvider; base_url: string };

export type AiConnectivityAdvice = {
  provider: "ollama";
  base_url: string;
  endpoint: string;
  origin: string | null;
  cross_origin: boolean;
  issues: AiConnectivityIssue[];
  origin_env: string;
};

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return loopbackHosts.has(hostname.toLowerCase());
}

export function browserPageEnv(): AiPageEnv | null {
  if (typeof window === "undefined" || !window.location) return null;
  return { protocol: window.location.protocol, origin: window.location.origin };
}

/**
 * Pure, network-free advice for the current Ollama target. Returns null for
 * cloud providers and for a base URL that cannot be normalized, so the caller
 * can render guidance without duplicating URL/schema rules.
 */
export function aiConnectivityAdvice(
  target: AiConnectivityTarget,
  env: AiPageEnv | null = browserPageEnv(),
): AiConnectivityAdvice | null {
  if (target.provider !== "ollama") return null;
  let base: string;
  try {
    base = normalizeBaseUrl(target.base_url);
  } catch {
    return null;
  }
  const endpoint = `${base}/api/tags`;
  const url = new URL(endpoint);
  const origin = env?.origin || null;
  const cross_origin = origin ? url.origin !== origin : false;
  const issues: AiConnectivityIssue[] = [];

  if (env?.protocol === "https:" && url.protocol === "http:") {
    issues.push("mixed_content");
    if (isLoopbackHost(url.hostname)) issues.push("private_network");
  }
  // Ollama's native API always lives at the server root; a /v1 suffix turns
  // the model listing into a 404 instead of a CORS/auth problem.
  if (url.pathname !== "/api/tags") issues.push("wrong_base_url");
  if (cross_origin) issues.push("cors");

  return {
    provider: "ollama",
    base_url: base,
    endpoint,
    origin,
    cross_origin,
    issues,
    origin_env: `OLLAMA_ORIGINS=${origin ?? "<origin QuestLog>"}`,
  };
}

/** Actionable hints for the detected issues, in a stable order. */
export function aiConnectivityHints(advice: AiConnectivityAdvice): string[] {
  const hints: string[] = [];
  if (advice.issues.includes("wrong_base_url")) {
    hints.push("Для Ollama базовый URL — корень сервера без /v1 и без /api: native API находится по адресу {base}/api/tags.");
  }
  if (advice.issues.includes("cors")) {
    hints.push(`Ollama по умолчанию не отвечает cross-origin запросам. Запустите его с ${advice.origin_env} и перезапустите сервер.`);
  }
  if (advice.issues.includes("mixed_content")) {
    hints.push("Страница открыта по HTTPS, а Ollama — по HTTP: браузер может заблокировать запрос как mixed content. Используйте HTTPS reverse proxy перед Ollama или откройте QuestLog по http://localhost.");
  }
  if (advice.issues.includes("private_network")) {
    hints.push("HTTPS-страница обращается к loopback: Chrome Private Network Access требует preflight, который Ollama не отправляет. Тот же запрос из localhost обычно работает.");
  }
  return hints;
}
