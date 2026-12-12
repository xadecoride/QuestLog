import { afterEach, describe, expect, it } from "vitest";
import { pickVaultFolder } from "../pick";

const globals = globalThis as { showDirectoryPicker?: unknown };

afterEach(() => {
  delete globals.showDirectoryPicker;
});

describe("pickVaultFolder", () => {
  it("cancellation in the OS picker resolves to null (silent no-op)", async () => {
    globals.showDirectoryPicker = async () => {
      throw new DOMException("The user aborted a request.", "AbortError");
    };
    await expect(pickVaultFolder()).resolves.toBeNull();
  });

  it("without FSA picker or Tauri runtime it fails closed with VAULT_NOT_OPEN", async () => {
    delete globals.showDirectoryPicker;
    await expect(pickVaultFolder()).rejects.toMatchObject({ code: "VAULT_NOT_OPEN" });
  });
});
