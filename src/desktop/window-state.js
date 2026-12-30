// The main window's size, position and maximized state between launches,
// kept in ~/.edith/desktop-window.json: { version, bounds: { x, y, width,
// height }, maximized }. Numbers only; no content. Main process only.
//
// Fit the saved window to the work area that still has its title bar.
// When no display has enough of it left, let the system choose the place.
import { readJsonFile, writeJsonAtomic } from "./json-file.js";

export const DEFAULT_SIZE = Object.freeze({ width: 1100, height: 800 });
const MIN_SIZE = Object.freeze({ width: 480, height: 480 });
// How much of the title bar must be on a display to reach it with the mouse.
const REACHABLE = Object.freeze({ width: 120, height: 32 });
const SAVE_DELAY_MS = 500;

const integer = (value) => Number.isSafeInteger(value);

function cleanBounds(value) {
  if (!value || typeof value !== "object") return null;
  const { x, y, width, height } = value;
  if (![x, y, width, height].every(integer) || width < MIN_SIZE.width || height < MIN_SIZE.height || width > 32_768 || height > 32_768) return null;
  return { x, y, width, height };
}

// A title bar can straddle two displays. Prefer the one showing more of
// it. The work areas and window bounds are already in the same units.
function titleBarArea(bounds, areas) {
  let home = null, widest = 0;
  for (const area of areas) {
    if (bounds.y < area.y || bounds.y + REACHABLE.height > area.y + area.height) continue;
    const visible = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
    if (visible >= REACHABLE.width && visible > widest) {
      home = area;
      widest = visible;
    }
  }
  return home;
}

// The BrowserWindow options for a saved state on these displays (Electron's
// screen.getAllDisplays(): each has a workArea rectangle).
export function windowPlacement(saved, displays = []) {
  const bounds = cleanBounds(saved?.bounds);
  const maximized = saved?.maximized === true;
  const areas = displays.map((display) => display?.workArea)
    .filter((area) => area && [area.x, area.y, area.width, area.height].every(integer) && area.width > 0 && area.height > 0);
  if (!bounds) return { ...DEFAULT_SIZE, maximized: false };
  const home = titleBarArea(bounds, areas);
  const target = home ?? areas.reduce((best, area) => (!best || area.width * area.height > best.width * best.height ? area : best), null);
  const fit = (size, room, minimum) => Math.max(minimum, Math.min(size, room ?? size));
  const width = fit(bounds.width, target?.width, MIN_SIZE.width);
  const height = fit(bounds.height, target?.height, MIN_SIZE.height);
  if (!home) return { width, height, maximized };
  // Fit before positioning, including the normal bounds behind a maximized
  // window. If even the minimum won't fit, keep the top left accessible.
  const x = Math.max(home.x, Math.min(bounds.x, home.x + home.width - width));
  const y = Math.max(home.y, Math.min(bounds.y, home.y + home.height - height));
  return { x, y, width, height, maximized };
}

// load(displays) -> placement; track(window) saves after each change (moved,
// resized, maximized) and saveNow(window) at once, for the close.
export function createWindowStateStore(path, { delayMs = SAVE_DELAY_MS } = {}) {
  let timer = null;

  function saveNow(window) {
    clearTimeout(timer);
    timer = null;
    try {
      if (!window || window.isDestroyed()) return;
      // Minimized or maximized, the normal bounds are where it comes back to.
      const bounds = cleanBounds(window.getNormalBounds());
      if (bounds) writeJsonAtomic(path, { version: 1, bounds, maximized: window.isMaximized() });
    } catch { /* the window's place is a convenience */ }
  }

  return {
    load(displays) { return windowPlacement(readJsonFile(path), displays); },
    track(window) {
      const later = () => {
        clearTimeout(timer);
        timer = setTimeout(() => saveNow(window), delayMs);
        timer.unref?.();
      };
      for (const event of ["resize", "move", "maximize", "unmaximize"]) window.on(event, later);
    },
    saveNow,
  };
}
