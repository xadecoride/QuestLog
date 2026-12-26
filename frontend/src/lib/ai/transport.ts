import { DomainError } from "../domain/errors";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

type NativeInvoke = (command: string, args: Record<string, unknown>) => Promise<{ status: number; body: string }>;

/** Custom uses device HTTP in Tauri. Never retry a native failure via the WebView. */
export function providerFetch(provider: string, override?: FetchLike): FetchLike {
  if (override) return override;
  const bridge = (globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke?: NativeInvoke } }).__TAURI_INTERNALS__;
  if (provider !== "custom" || !bridge?.invoke) return fetch;
  const invoke = bridge.invoke.bind(bridge);
  return async (url, init) => {
    const id = crypto.randomUUID();
    const signal = init.signal;
    signal?.throwIfAborted();
    const cancel = () => { void invoke("ai_cancel", { id }).catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const key = new Headers(init.headers).get("authorization")?.replace(/^Bearer /i, "");
      const { status, body } = await invoke("ai_request", { id, url, key, body: init.body ?? null });
      signal?.throwIfAborted();
      return new Response(body || null, { status });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error === "size") throw new DomainError("AI_INVALID_RESPONSE");
      if (error === "timeout") throw new DomainError("AI_TIMEOUT");
      throw new DomainError("AI_NETWORK_ERROR");
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
}

export type CspViolationWatch = { stop: () => boolean };

export const AI_CORS_PROBE_TIMEOUT_MS = 3_000;

/** Origin + "/" is the cheapest URL to probe: it assumes no API path. */
export function probeOrigin(endpoint: string): string | null {
  try {
    return `${new URL(endpoint).origin}/`;
  } catch {
    return null;
  }
}

/**
 * A CORS-mode fetch failure surfaces as a generic TypeError, which is the same
 * error a dead host, VPN or offline browser produces. A `no-cors` GET tells
 * them apart: browsers resolve it with an opaque response whenever the network
 * reached the server, and throw for DNS/offline/refused connections. No key,
 * headers, body or user text is sent, and the opaque response is never read.
 */
export async function probeCorsReachability(
  url: string,
  options: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? AI_CORS_PROBE_TIMEOUT_MS);
  try {
    await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      mode: "no-cors",
      redirect: "follow",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Browsers surface a CSP-blocked fetch as an opaque network failure, so the
 * only way to tell it apart from CORS is to observe the page's
 * `securitypolicyviolation` event while the request is in flight. The watcher
 * is best-effort and pure: it never reads the key, request body or response.
 */
export function watchCspViolations(target?: EventTarget | null): CspViolationWatch {
  const page = target ?? (typeof window === "undefined" ? null : window);
  let blocked = false;
  const listener = (event: Event) => {
    const directive = (event as SecurityPolicyViolationEvent).violatedDirective ?? "";
    // An empty directive means the browser did not report which policy failed;
    // treat it as connect-src only when the fetch itself already failed.
    if (!directive || directive.startsWith("connect-src")) blocked = true;
  };
  page?.addEventListener("securitypolicyviolation", listener);
  return {
    stop() {
      page?.removeEventListener("securitypolicyviolation", listener);
      return blocked;
    },
  };
}

/**
 * Reads a response body with a hard byte ceiling. Network responses are never
 * trusted to respect their declared length, so the body is streamed and the
 * caller-supplied limit is enforced while reading rather than afterwards.
 */
export async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > limit) throw new DomainError("AI_INVALID_RESPONSE");
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > limit) {
        await reader.cancel().catch(() => undefined);
        throw new DomainError("AI_INVALID_RESPONSE");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return text;
}
