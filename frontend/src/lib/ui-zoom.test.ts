import { beforeEach, describe, expect, it } from "vitest";
import {
  UI_ZOOM_STORAGE_KEY, clampUiZoom, getUiZoom, handleZoomKey,
  loadUiZoom, resetUiZoom, setUiZoom, zoomIn, zoomOut,
} from "./ui-zoom";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    map,
  };
}

beforeEach(() => {
  setUiZoom(1, memoryStorage());
});

describe("ui zoom", () => {
  it("clamps to the nearest supported level", () => {
    expect(clampUiZoom(1.15)).toBe(1.1);
    expect(clampUiZoom(1.17)).toBe(1.1);
    expect(clampUiZoom(1.18)).toBe(1.25);
    expect(clampUiZoom(1.4)).toBe(1.5);
    expect(clampUiZoom(100)).toBe(2);
    expect(clampUiZoom(0.01)).toBe(0.8);
    expect(clampUiZoom(Number.NaN)).toBe(1);
  });

  it("steps in/out/reset and persists the chosen level", () => {
    const storage = memoryStorage();
    setUiZoom(1, storage);
    expect(zoomIn(storage)).toBe(1.1);
    expect(zoomIn(storage)).toBe(1.25);
    expect(storage.map.get(UI_ZOOM_STORAGE_KEY)).toBe("1.25");
    expect(loadUiZoom(storage)).toBe(1.25);
    expect(zoomOut(storage)).toBe(1.1);
    expect(resetUiZoom(storage)).toBe(1);
    expect(getUiZoom()).toBe(1);
  });

  it("loads stored values defensively", () => {
    expect(loadUiZoom(memoryStorage({ [UI_ZOOM_STORAGE_KEY]: "1.5" }))).toBe(1.5);
    expect(loadUiZoom(memoryStorage({ [UI_ZOOM_STORAGE_KEY]: "garbage" }))).toBe(1);
    expect(loadUiZoom(null)).toBe(1);
    expect(loadUiZoom(memoryStorage())).toBe(1);
  });

  it("keyboard shortcuts mirror browser zoom", () => {
    setUiZoom(1, memoryStorage());
    expect(handleZoomKey({ key: "=", ctrlKey: true })).toBe(true);
    expect(getUiZoom()).toBe(1.1);
    expect(handleZoomKey({ key: "+", metaKey: true })).toBe(true);
    expect(getUiZoom()).toBe(1.25);
    expect(handleZoomKey({ key: "-", ctrlKey: true })).toBe(true);
    expect(getUiZoom()).toBe(1.1);
    expect(handleZoomKey({ key: "0", ctrlKey: true })).toBe(true);
    expect(getUiZoom()).toBe(1);
    expect(handleZoomKey({ key: "=", ctrlKey: false, metaKey: false })).toBe(false);
    expect(handleZoomKey({ key: "k", ctrlKey: true })).toBe(false);
  });
});
