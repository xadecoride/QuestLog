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

// Keep the user's preference separate from the fit for this particular tile.
// The compositor already supplies CSS pixels, including fractional monitor scale.
let effective: number = current;
export function applyUiZoom(preferred: UiZoomLevel): void {
  effective = preferred;
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const width = root.clientWidth;
  const minWidth = width < 640 ? 260 : 520;
  const minHeight = width < 640 ? 400 : 360;
  const fit = Math.max(1, Math.min(width / minWidth, root.clientHeight / minHeight));
  effective = Math.min(preferred, fit);
  const supportsZoom = "zoom" in root.style;
  if (supportsZoom) document.body.style.setProperty("zoom", String(effective));
  else root.style.fontSize = `${16 * effective}px`;
  root.style.setProperty("--ql-zoom-inv", supportsZoom ? String(1 / effective) : "1");
}

function fitWindow() {
  const previous = effective;
  applyUiZoom(current);
  if (effective !== previous) listeners.forEach((notify) => notify());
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
  const index = UI_ZOOM_LEVELS.findIndex((level) => level >= effective);
  return setUiZoom(UI_ZOOM_LEVELS[Math.max(index - 1, 0)]!, storage);
}

export function resetUiZoom(storage: UiZoomStorage | null = defaultStorage()): UiZoomLevel {
  return setUiZoom(UI_ZOOM_DEFAULT, storage);
}

export function subscribeUiZoom(listener: () => void): () => void {
  if (!listeners.size && typeof window !== "undefined") {
    window.addEventListener("resize", fitWindow);
    fitWindow();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("resize", fitWindow);
  };
}

export function useUiZoom(): number {
  return useSyncExternalStore(subscribeUiZoom, () => effective, () => UI_ZOOM_DEFAULT);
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
