import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Dexie from "dexie";
import { readFileSync } from "node:fs";
import { v7 } from "uuid";
import { decodeKey, deriveRoot, encodeKey, generateRoot, normalizeRoot, parseRootFile, ROOT_PREFIX, rootFile } from "./crypto";
import { CredentialsDatabase, readRoot, saveRoot } from "./credentials";
import { bootstrapRoot, permitsAuthOrigin } from "./bootstrap";
import { z } from "../schema";

const vector = JSON.parse(readFileSync(new URL("../../../../fixtures/auth-v1.json", import.meta.url), "utf8")) as Record<string, string>;
const other = encodeKey(new Uint8Array(32).fill(42));
const success = () => new Response(JSON.stringify({ workspace_id: vector.workspace_id, protocol_version: 1, server_time: "2026-11-25T12:00:00Z", cursor: "0" }));

beforeEach(() => { vi.stubGlobal("location", { origin: "http://localhost:5173" }); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); await Dexie.delete("questlog::credentials"); });

describe("root crypto and separate backup", () => {
  it("validates strict schemas without the CSP-forbidden Function probe", () => {
    const probe = vi.spyOn(globalThis, "Function").mockImplementation(() => { throw new Error("CSP eval forbidden"); });
    expect(z.config().jitless).toBe(true);
    const schema = z.strictObject({ value: z.string() });
    expect(schema.safeParse({ value: "ok" }).success).toBe(true);
    expect(schema.safeParse({ value: "ok", unknown: true }).success).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
  it("matches the public Go/TS fixture", async () => {
    expect(await deriveRoot(vector.master!)).toEqual({ auth: vector.auth, enc: vector.enc, workspaceId: vector.workspace_id, verifier: vector.verifier });
  });
  it("generates exactly 32 CSPRNG bytes and normalizes only canonical encodings", () => {
    const root = generateRoot(); expect(decodeKey(root)).toHaveLength(32); expect(root).not.toBe(generateRoot());
    expect(normalizeRoot(`  ${vector.master}\n`)).toBe(vector.master);
    expect(normalizeRoot(ROOT_PREFIX + vector.master)).toBe(vector.master);
    expect(normalizeRoot([...decodeKey(vector.master!)].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase())).toBe(vector.master);
    for (const bad of ["", vector.master + "=", "https://example.com/#" + vector.master, "A".repeat(42) + "B", "a b", "💥".repeat(43)]) expect(() => normalizeRoot(bad)).toThrow("INVALID_ROOT");
  });
  it("accepts only strict 4 KiB root files, never task backups", () => {
    expect(parseRootFile(rootFile(vector.master!))).toBe(vector.master);
    for (const value of [{ format: "questlog-local-backup", format_version: 1, master: vector.master }, { format: "questlog-root", format_version: 1, master: vector.master, key: "extra" }, { format: "questlog-root", format_version: 1, master: ` ${vector.master}` }, [], null]) expect(() => parseRootFile(JSON.stringify(value))).toThrow("INVALID_ROOT");
    expect(() => parseRootFile(" ".repeat(4097))).toThrow("INVALID_ROOT");
  });
});

describe("independent credential slots", () => {
  it("preserves created_at for identical roots and isolates local workspaces", async () => {
    const local = `local:${v7()}`, second = `local:${v7()}`;
    expect(await readRoot(local)).toBeNull();
    const original = await saveRoot(local, vector.master!);
    expect(await saveRoot(local, vector.master!)).toEqual(original);
    await saveRoot(second, other);
    expect(await readRoot(local)).toEqual(original); expect((await readRoot(second))?.master).toBe(other);
  });
  it("rejects concurrent different roots without overwrite", async () => {
    const local = `local:${v7()}`;
    const results = await Promise.allSettled([saveRoot(local, vector.master!), saveRoot(local, other)]);
    expect(results.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((v) => v.status === "rejected").map((v) => v.reason.message)).toEqual(["ROOT_CONFLICT"]);
    const record = await readRoot(local); expect([vector.master, other]).toContain(record?.master);
  });
  it("fails closed on storage errors/corruption without repairing the record", async () => {
    const local = `local:${v7()}`; const original = await saveRoot(local, vector.master!);
    const db = new CredentialsDatabase(); const corrupt = { ...original, workspace_id: "a".repeat(64) }; await db.roots.put(corrupt);
    await expect(readRoot(local)).rejects.toThrow("ROOT_STORAGE_ERROR"); expect(await db.roots.get(local)).toEqual(corrupt); db.close();
    const failure = vi.spyOn(Dexie.prototype, "transaction").mockRejectedValue(new Error("private storage details"));
    await expect(saveRoot(`local:${v7()}`, other)).rejects.toThrow("ROOT_STORAGE_ERROR"); failure.mockRestore();
  });
});

describe("same-origin bootstrap transport", () => {
  it("sends only K_auth with no body, credentials, cache, or redirects", async () => {
    const fetcher = vi.fn().mockResolvedValue(success()); vi.stubGlobal("fetch", fetcher);
    await bootstrapRoot(vector.master!);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe("/api/v1/workspaces/bootstrap");
    expect(options).toMatchObject({ method: "POST", headers: { Authorization: "Bearer " + vector.auth }, credentials: "omit", cache: "no-store", redirect: "error" });
    expect(options.body).toBeUndefined(); expect(JSON.stringify(options)).not.toContain(vector.master); expect(JSON.stringify(options)).not.toContain(vector.enc);
  });
  it("rejects identity/schema/protocol mismatches and oversized streamed responses", async () => {
    for (const data of [{ workspace_id: "a".repeat(64), protocol_version: 1, server_time: "2026-11-25T12:00:00Z", cursor: "0" }, { workspace_id: vector.workspace_id, protocol_version: 2, server_time: "2026-11-25T12:00:00Z", cursor: "0" }, { master: vector.master }]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(data)))); await expect(bootstrapRoot(vector.master!)).rejects.toThrow("INVALID_RESPONSE");
    }
    const cancelled = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4097)); }, cancel: cancelled }))));
    await expect(bootstrapRoot(vector.master!)).rejects.toThrow("INVALID_RESPONSE"); expect(cancelled).toHaveBeenCalledOnce();
  });
  it("returns safe network/server errors and supports cancel and 10s timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private credential request"))); await expect(bootstrapRoot(vector.master!)).rejects.toThrow("NETWORK_ERROR");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"error":{"code":"UNAUTHORIZED"}}', { status: 401 }))); await expect(bootstrapRoot(vector.master!)).rejects.toThrow("UNAUTHORIZED");
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url, { signal }: RequestInit) => new Promise((_resolve, reject) => { if (signal?.aborted) reject(new DOMException("aborted", "AbortError")); else signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))); })));
    const controller = new AbortController(); controller.abort(); await expect(bootstrapRoot(vector.master!, controller.signal)).rejects.toThrow("CANCELLED");
    vi.useFakeTimers(); const timeout = expect(bootstrapRoot(vector.master!)).rejects.toThrow("TIMEOUT"); await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0)); await vi.advanceTimersByTimeAsync(10_000); await timeout;
  });
  it("never sends auth over public HTTP", async () => {
    for (const origin of ["https://questlog.example.com", "http://localhost:8081", "http://127.0.0.1", "http://[::1]:5173"]) expect(permitsAuthOrigin(origin)).toBe(true);
    for (const origin of ["http://questlog.example.com", "http://localhost.evil.test", "file:///tmp/index.html"]) expect(permitsAuthOrigin(origin)).toBe(false);
    vi.stubGlobal("location", { origin: "http://questlog.example.com" }); const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    await expect(bootstrapRoot(vector.master!)).rejects.toThrow("HTTPS_REQUIRED"); expect(fetcher).not.toHaveBeenCalled();
  });
});
