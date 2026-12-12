import { useSyncExternalStore } from "react";

// UI zoom (user-requested 2026-12-12): browser/Word-style magnification for
// every surface (web, PWA, Tauri desktop/mobile). Implemented with the CSS
// `zoom` property on <body> (layout + visuals scale together, dialogs
// included), falling back to root font-size where `zoom` is unsupported.
// The chosen level is persisted per device in localStorage; keyboard
// shortcuts mirror browsers (Ctrl/Cmd + "+" / "-" / "0").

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
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const body = document.body;
    // Preferred: CSS `zoom` on <body> — scales layout and visuals together
    // (like browser zoom, including portaled dialogs and fixed-size chrome
    // such as the 220px sidebar). Root font-size alone left fixed-px
    // elements unscaled while text grew, breaking the layout at high zoom.
    const supportsZoom = "zoom" in root.style;
    root.style.fontSize = "";
    root.style.removeProperty("zoom");
    if (body) body.style.removeProperty("zoom");
    if (supportsZoom) {
      (body ?? root).style.setProperty("zoom", String(scale));
      // Viewport units (dvh/vh) are NOT shrunk by zoom the way auto sizes
      // are: an explicit 100dvh root renders zoom*viewport tall, pushing
      // the footer off-screen (or leaving a gap below it). Layout code
      // multiplies dvh lengths by this inverse factor so the shell and
      // dialog content always fit the visual viewport at every level.
      root.style.setProperty("--ql-zoom-inv", String(1 / scale));
    } else {
      root.style.fontSize = `${16 * scale}px`;
      root.style.setProperty("--ql-zoom-inv", "1");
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
