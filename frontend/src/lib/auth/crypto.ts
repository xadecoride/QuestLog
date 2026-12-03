const encoder = new TextEncoder();
export const ROOT_PREFIX = "questlog-root-v1:";

export function encodeKey(bytes: Uint8Array): string {
  if (bytes.length !== 32) throw new Error("INVALID_ROOT");
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("INVALID_ROOT");
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "="), (char) => char.charCodeAt(0));
  if (bytes.length !== 32 || encodeKey(bytes) !== value) throw new Error("INVALID_ROOT");
  return bytes;
}

export function normalizeRoot(input: string): string {
  const value = input.trim().replace(new RegExp(`^${ROOT_PREFIX}`), "");
  if (/^[0-9a-fA-F]{64}$/.test(value)) return encodeKey(Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16)));
  return encodeKey(decodeKey(value));
}

export function generateRoot(): string { return encodeKey(crypto.getRandomValues(new Uint8Array(32))); }

export async function deriveRoot(input: string) {
  const bytes = decodeKey(normalizeRoot(input));
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveBits"]);
    const derive = async (info: string) => new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: encoder.encode("QuestLog/v1"), info: encoder.encode(info) }, material, 256));
    const [auth, enc] = await Promise.all([derive("workspace-auth"), derive("content-encryption")]);
    const hexDigest = async (prefix: string) => {
      const prefixBytes = encoder.encode(prefix), data = new Uint8Array(prefixBytes.length + auth.length); data.set(prefixBytes); data.set(auth, prefixBytes.length);
      return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const [workspaceId, verifier] = await Promise.all([hexDigest("QuestLog/workspace-id/v1"), hexDigest("QuestLog/auth-verifier/v1")]);
    const result = { auth: encodeKey(auth), enc: encodeKey(enc), workspaceId, verifier };
    auth.fill(0); enc.fill(0); return result;
  } finally { bytes.fill(0); }
}

export function rootFile(master: string): string {
  return JSON.stringify({ format: "questlog-root", format_version: 1, master: normalizeRoot(master) });
}

export function parseRootFile(text: string): string {
  if (encoder.encode(text).byteLength > 4096) throw new Error("INVALID_ROOT");
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "format,format_version,master") throw new Error();
    const data = value as Record<string, unknown>;
    if (data.format !== "questlog-root" || data.format_version !== 1 || typeof data.master !== "string") throw new Error();
    decodeKey(data.master); return data.master;
  } catch { throw new Error("INVALID_ROOT"); }
}
