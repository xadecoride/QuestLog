import { z } from "../schema";
import { timestampSchema, revisionSchema } from "../domain/contracts";
import { deriveRoot } from "./crypto";

const responseSchema = z.strictObject({ workspace_id: z.string().regex(/^[0-9a-f]{64}$/), protocol_version: z.literal(1), server_time: timestampSchema, cursor: revisionSchema });
const codes = new Set(["UNAUTHORIZED", "HTTPS_REQUIRED", "ORIGIN_REJECTED", "RATE_LIMITED", "STORAGE_UNAVAILABLE"]);

async function boundedText(response: Response): Promise<string> {
  if (!response.body) throw new Error("INVALID_RESPONSE");
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 4096) { await reader.cancel(); throw new Error("INVALID_RESPONSE"); }
      parts.push(value);
    }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.length; }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally { reader.releaseLock(); }
}

export function permitsAuthOrigin(origin: string): boolean {
  try { const url = new URL(origin); return url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname); }
  catch { return false; }
}

export async function bootstrapRoot(master: string, signal?: AbortSignal) {
  if (!permitsAuthOrigin(location.origin)) throw new Error("HTTPS_REQUIRED");
  const key = await deriveRoot(master);
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 10_000);
  const cancel = () => abort.abort(); signal?.addEventListener("abort", cancel, { once: true }); if (signal?.aborted) cancel();
  try {
    const response = await fetch("/api/v1/workspaces/bootstrap", { method: "POST", headers: { Authorization: `Bearer ${key.auth}` }, cache: "no-store", credentials: "omit", redirect: "error", signal: abort.signal });
    const text = await boundedText(response);
    let json: unknown; try { json = JSON.parse(text); } catch { throw new Error("INVALID_RESPONSE"); }
    if (!response.ok) {
      const parsed = z.strictObject({ error: z.strictObject({ code: z.string() }) }).safeParse(json);
      throw new Error(parsed.success && codes.has(parsed.data.error.code) ? parsed.data.error.code : "SERVER_ERROR");
    }
    const result = responseSchema.safeParse(json);
    if (!result.success || result.data.workspace_id !== key.workspaceId) throw new Error("INVALID_RESPONSE");
    return result.data;
  } catch (error) {
    // Never attach raw fetch errors: they may carry credential-bearing requests.
    // eslint-disable-next-line preserve-caught-error
    if (abort.signal.aborted) throw new Error(signal?.aborted ? "CANCELLED" : "TIMEOUT");
    if (error instanceof Error && (codes.has(error.message) || ["INVALID_RESPONSE", "SERVER_ERROR"].includes(error.message))) throw error;
    // eslint-disable-next-line preserve-caught-error -- redact request details at the auth boundary
    throw new Error("NETWORK_ERROR");
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
}
