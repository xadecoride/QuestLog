import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";

// PWA ServiceWorker update verification (waiting update, explicit activation,
// draft preservation, atomic failed install, offline v2 reload). It runs in a
// child Node process because Playwright's test worker can stall
// ServiceWorkerRegistration.update(); all assertions live unchanged in
// scripts/verify-pwa-update.mjs.
test("waiting update never reloads drafts, explicit activation retains old caches; failed install is atomic", async () => {
  const output = execFileSync(process.execPath, ["scripts/verify-pwa-update.mjs"], {
    cwd: ".",
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env },
  });
  expect(output).toContain("PWA_UPDATE_OK");
});
