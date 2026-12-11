// Build-time feature flags (atom 6.4.01).
//
// Vault Mode is the default: the Go sync server and root-key auth are an
// optional legacy profile enabled only by `VITE_ENABLE_LEGACY_HTTP_SYNC=true`
// at build time. When disabled, sync/auth UI is never rendered (lazy chunks
// only), the health indicator never fetches, and the sync runner is forced
// unavailable — zero background network calls.
//
// Overrides for the existing legacy Playwright suites (auth/shop), which
// exercise several browser contexts: `?legacyHttpSync=1` on the start URL
// (all their pages go through one start() helper) or a localStorage key.
// Production builds without either stay in Vault Mode.

function envFlag(): boolean {
  try {
    return (import.meta.env.VITE_ENABLE_LEGACY_HTTP_SYNC as string | undefined) === "true";
  } catch {
    return false;
  }
}

function storedFlag(): boolean {
  try {
    return globalThis.localStorage?.getItem("questlog:legacyHttpSync") === "1";
  } catch {
    return false;
  }
}

function urlFlag(): boolean {
  try {
    return new URLSearchParams(globalThis.location?.search ?? "").get("legacyHttpSync") === "1";
  } catch {
    return false;
  }
}

export const legacyHttpSyncEnabled: boolean = envFlag() || storedFlag() || urlFlag();
