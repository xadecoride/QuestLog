import { z } from "../schema";
import { deriveRoot } from "../auth/crypto";
import { permitsAuthOrigin } from "../auth/bootstrap";
import { errorCodeSchema } from "../domain/contracts";
import { MAX_PULL_BYTES, MAX_PUSH_BYTES, MAX_SNAPSHOT_BYTES, pushSchema, pushResponseSchema, pullResponseSchema, snapshotResponseSchema, type Mutation } from "./protocol";

const knownCodes = new Set(["FULL_RESYNC_REQUIRED", "UNAUTHORIZED", "HTTPS_REQUIRED", "ORIGIN_REJECTED", "RATE_LIMITED", "STORAGE_UNAVAILABLE", "SNAPSHOT_TOO_LARGE", "INVALID_CURSOR", "INVALID_REQUEST", "BODY_TOO_LARGE"]);
async function text(response: Response, maximum: number) {
  if (!response.body) throw new Error("INVALID_RESPONSE");
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
      if (size > maximum) { await reader.cancel(); throw new Error("INVALID_RESPONSE"); } chunks.push(part.value); }
    const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally { reader.releaseLock(); }
}
export class SyncTransport {
  constructor(private readonly master: string, readonly workspace: string, private readonly signal?: AbortSignal) {}
  private async request(path: string, maximum: number, body?: unknown): Promise<unknown> {
    if (!permitsAuthOrigin(location.origin)) throw new Error("HTTPS_REQUIRED");
    const key = await deriveRoot(this.master); if (key.workspaceId !== this.workspace) throw new Error("WORKSPACE_MISMATCH");
    const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 10_000), cancel = () => abort.abort();
    this.signal?.addEventListener("abort", cancel, { once: true }); if (this.signal?.aborted) cancel();
    try {
      const response = await fetch(`/api/v1/sync/${path}`, { method: body === undefined ? "GET" : "POST", credentials: "omit", cache: "no-store", redirect: "error", signal: abort.signal,
        headers: { Authorization: `Bearer ${key.auth}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const raw = await text(response, response.ok ? maximum : 4096); let json: unknown;
      try { json = JSON.parse(raw); } catch { throw new Error("INVALID_RESPONSE"); }
      if (!response.ok) { const parsed = z.strictObject({ error: z.strictObject({ code: errorCodeSchema }) }).safeParse(json); throw new Error(parsed.success && knownCodes.has(parsed.data.error.code) ? parsed.data.error.code : "SERVER_ERROR"); }
      return json;
    } catch (error) {
      // Never propagate request objects, body text or credentials at this boundary.
      // eslint-disable-next-line preserve-caught-error
      if (abort.signal.aborted) throw new Error(this.signal?.aborted ? "CANCELLED" : "TIMEOUT");
      if (error instanceof Error && (knownCodes.has(error.message) || ["INVALID_RESPONSE", "SERVER_ERROR", "WORKSPACE_MISMATCH"].includes(error.message))) throw error;
      // eslint-disable-next-line preserve-caught-error -- credential-bearing transport details are deliberately redacted
      throw new Error("NETWORK_ERROR");
    } finally { clearTimeout(timeout); this.signal?.removeEventListener("abort", cancel); }
  }
  async push(device: string, mutations: Mutation[]) {
    const body = pushSchema.parse({ protocol_version: 1, device_id: device, mutations });
    if (new TextEncoder().encode(JSON.stringify(body)).length > MAX_PUSH_BYTES) throw new Error("BODY_TOO_LARGE");
    const result = pushResponseSchema.parse(await this.request("push", MAX_PULL_BYTES, body));
    if (result.workspace_id !== this.workspace || result.results.length !== mutations.length || new Set(result.results.map((r) => r.mutation_id)).size !== mutations.length || result.results.some((r) => !mutations.some((m) => m.mutation_id === r.mutation_id))) throw new Error("INVALID_RESPONSE");
    return result;
  }
  async pull(device: string, cursor: string) {
    const response = pullResponseSchema.parse(await this.request(`pull?device_id=${encodeURIComponent(device)}&cursor=${encodeURIComponent(cursor)}&limit=100`, MAX_PULL_BYTES));
    if (response.workspace_id !== this.workspace) throw new Error("WORKSPACE_MISMATCH"); return response;
  }
  async snapshot(device: string) {
    const response = snapshotResponseSchema.parse(await this.request(`snapshot?device_id=${encodeURIComponent(device)}`, MAX_SNAPSHOT_BYTES));
    if (response.workspace_id !== this.workspace) throw new Error("WORKSPACE_MISMATCH"); return response;
  }
}
