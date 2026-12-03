import { describe, expect, it, vi } from "vitest";
import { probeCorsReachability, probeOrigin, watchCspViolations, type FetchLike } from "./transport";

function violation(target: EventTarget, directive: string) {
  const event = new Event("securitypolicyviolation") as Event & { violatedDirective?: string };
  event.violatedDirective = directive;
  target.dispatchEvent(event);
}

describe("CSP violation watcher", () => {
  it("reports a blocked request when connect-src failed", () => {
    const page = new EventTarget();
    const watch = watchCspViolations(page);
    violation(page, "connect-src");
    expect(watch.stop()).toBe(true);
  });

  it("ignores unrelated directives so a stylesheet violation is not blamed on the request", () => {
    const page = new EventTarget();
    const watch = watchCspViolations(page);
    violation(page, "img-src");
    expect(watch.stop()).toBe(false);
  });

  it("treats an unspecified directive as a possible blocked fetch", () => {
    const page = new EventTarget();
    const watch = watchCspViolations(page);
    violation(page, "");
    expect(watch.stop()).toBe(true);
  });

  it("stops listening after stop and is safe without a page target", () => {
    const page = new EventTarget();
    const watch = watchCspViolations(page);
    expect(watch.stop()).toBe(false);
    violation(page, "connect-src");
    expect(watch.stop()).toBe(false);
    expect(watchCspViolations(null).stop()).toBe(false);
  });
});

describe("CORS reachability probe", () => {
  it("derives an origin root and never invents a path", () => {
    expect(probeOrigin("https://code.verboo.ai/router/v1/chat/completions")).toBe("https://code.verboo.ai/");
    expect(probeOrigin("https://api.openai.com/v1/models")).toBe("https://api.openai.com/");
    expect(probeOrigin("http://127.0.0.1:11434/api/tags")).toBe("http://127.0.0.1:11434/");
    expect(probeOrigin("not a url")).toBeNull();
  });

  it("sends a keyless no-cors GET and reports reachability when the opaque response resolves", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));
    await expect(probeCorsReachability("https://code.verboo.ai/", { fetchImpl })).resolves.toBe(true);

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://code.verboo.ai/");
    expect(init.method).toBe("GET");
    expect(init.mode).toBe("no-cors");
    expect(init.redirect).toBe("follow");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.referrerPolicy).toBe("no-referrer");
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it("reports an unreachable host as false", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => { throw new TypeError("Failed to fetch"); });
    await expect(probeCorsReachability("https://dead.example/", { fetchImpl })).resolves.toBe(false);
  });

  it("bounds the probe with its own timeout", async () => {
    const hanging: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
    const startedAt = Date.now();
    await expect(probeCorsReachability("https://slow.example/", { fetchImpl: hanging, timeoutMs: 5 })).resolves.toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("honors an already-aborted signal without touching the network", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(null));
    const controller = new AbortController();
    controller.abort();
    await expect(probeCorsReachability("https://code.verboo.ai/", { fetchImpl, signal: controller.signal })).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
