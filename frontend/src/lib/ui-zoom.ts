import { useSyncExternalStore } from "react";

// UI zoom (user-requested 2026-12-12): browser/Word-style magnification for
// every surface (web, PWA, Tauri desktop/mobile). Implemented as the root
// font size because the whole layout is rem-based (Tailwind spacing/text),
// so dialogs portaled outside the app tree scale too. The chosen level is
// persisted per device in localStorage; keyboard shortcuts mirror browsers
// (Ctrl/Cmd + "+" / "-" / "0").

export const UI_ZOOM_LEVELS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export type UiZoomLevel = (typeof UI_ZOOM_LEVELS)[number];
export const UI_ZOOM_STORAGE_KEY = "questlog:uiZoom";
export const UI_ZOOM_DEFAULT: UiZoomLevel = 1;

export interface UiZoomStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): UiZoomStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function clampUiZoom(value: number): UiZoomLevel {
  if (!Number.isFinite(value)) return UI_ZOOM_DEFAULT;
  let best: UiZoomLevel = UI_ZOOM_LEVELS[0];
  for (const level of UI_ZOOM_LEVELS) {
    if (Math.abs(level - value) < Math.abs(best - value)) best = level;
  }
  return best;
}

export function loadUiZoom(storage: UiZoomStorage | null = defaultStorage()): UiZoomLevel {
  try {
    const raw = storage?.getItem(UI_ZOOM_STORAGE_KEY);
    if (raw === null || raw === undefined) return UI_ZOOM_DEFAULT;
    return clampUiZoom(Number(raw));
  } catch {
    return UI_ZOOM_DEFAULT;
  }
}

const listeners = new Set<() => void>();
let current: UiZoomLevel = loadUiZoom();

export function getUiZoom(): UiZoomLevel {
  return current;
}

export function applyUiZoom(scale: UiZoomLevel): void {
  try {
    if (typeof document !== "undefined") {
      document.documentElement.style.fontSize = `${16 * scale}px`;
    }
  } catch { /* non-DOM environment */ }
}

export function setUiZoom(scale: number, storage: UiZoomStorage | null = defaultStorage()): UiZoomLevel {
  const next = clampUiZoom(scale);
  current = next;
  try {
    storage?.setItem(UI_ZOOM_STORAGE_KEY, String(next));
  } catch { /* storage unavailable: zoom still applies for the session */ }
  applyUiZoom(next);
  for (const listener of [...listeners]) listener();
  return next;
}

export function zoomIn(storage: UiZoomStorage | null = defaultStorage()): UiZoomLevel {
  const index = UI_ZOOM_LEVELS.indexOf(current);
  return setUiZoom(UI_ZOOM_LEVELS[Math.min(index + 1, UI_ZOOM_LEVELS.length - 1)]!, storage);
}

export function zoomOut(storage: UiZoomStorage | null = defaultStorage()): UiZoomLevel {
  const index = UI_ZOOM_LEVELS.indexOf(current);
  return setUiZoom(UI_ZOOM_LEVELS[Math.max(index - 1, 0)]!, storage);
}

export function resetUiZoom(storage: UiZoomStorage | null = defaultStorage()): UiZoomLevel {
  return setUiZoom(UI_ZOOM_DEFAULT, storage);
}

export function subscribeUiZoom(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useUiZoom(): UiZoomLevel {
  return useSyncExternalStore(subscribeUiZoom, getUiZoom, () => UI_ZOOM_DEFAULT);
}

/** Returns true when the event was a zoom shortcut and was handled. */
export function handleZoomKey(event: { key: string; ctrlKey?: boolean; metaKey?: boolean }): boolean {
  if (!event.ctrlKey && !event.metaKey) return false;
  if (event.key === "+" || event.key === "=") {
    zoomIn();
    return true;
  }
  if (event.key === "-" || event.key === "_") {
    zoomOut();
    return true;
  }
  if (event.key === "0") {
    resetUiZoom();
    return true;
  }
  return false;
}

// Apply the persisted level as soon as the module loads (first paint).
applyUiZoom(current);
