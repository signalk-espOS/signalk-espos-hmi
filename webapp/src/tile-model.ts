// What a chartplotter tile shows: one screen of an HMI display, cut to the
// widgets on it, and the size it is drawn at. Pure, so it is tested without
// a browser.

import type { Layout, LayoutScreen, LayoutWidget } from "../../src/layout.js";

/** A tile's settings, as the chartplotter keeps them per placed widget. */
export interface TileConfig {
  /** The HMI display whose layout the tile shows. */
  display: string;
  /** The screen's id; empty for the layout's first screen. */
  screen: string;
  /** Whether a tap on a switch or button writes to Signal K. */
  interactive: boolean;
  /**
   * Opaque widgets instead of glass. A host does not say where a tile
   * stands: in a side panel nothing worth seeing shines through, and on a
   * dark one a light theme's glass turns grey.
   */
  solid: boolean;
}

export function parseTileConfig(raw: Record<string, unknown>): TileConfig {
  return {
    display: typeof raw.display === "string" ? raw.display : "",
    screen: typeof raw.screen === "string" ? raw.screen : "",
    interactive: raw.interactive === true,
    solid: raw.solid === true,
  };
}

// The firmware's defaults for a widget without geometry
// (widget_factory.cpp, apply_geometry).
const DEFAULT_W = 120;
const DEFAULT_H = 60;

const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

export interface TileView {
  /** A one-screen layout with the screen's widgets moved to the origin. */
  layout: Layout;
  /** The size of that screen's widgets together, in layout pixels. */
  w: number;
  h: number;
  /** The screen the tile shows. */
  screen: LayoutScreen;
}

/**
 * The screen `screenId` of `layout` (its first one when empty or gone), as
 * a layout of its own that is just as large as its widgets. A tile is far
 * smaller than a helm screen: a screen made for the chart holds a few
 * widgets somewhere on a large display, and only they are shown.
 */
export function tileView(layout: Layout, screenId: string): TileView | null {
  const screen =
    layout.screens.find((s) => s.id === screenId) ?? layout.screens[0];
  if (!screen || screen.widgets.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const w of screen.widgets) {
    const x = num(w.x, 0);
    const y = num(w.y, 0);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + num(w.w, DEFAULT_W));
    bottom = Math.max(bottom, y + num(w.h, DEFAULT_H));
  }
  const widgets: LayoutWidget[] = screen.widgets.map((w) => ({
    ...w,
    x: num(w.x, 0) - left,
    y: num(w.y, 0) - top,
  }));
  const shown: LayoutScreen = { ...screen, widgets };
  return {
    layout: {
      ...layout,
      // The chart around the tile is the status: no strip, no tabs.
      status_overlay: false,
      screens: [shown],
    },
    w: Math.max(1, Math.round(right - left)),
    h: Math.max(1, Math.round(bottom - top)),
    screen: shown,
  };
}

export interface TileFit {
  /** The canvas's box in the frame, CSS pixels. */
  left: number;
  top: number;
  width: number;
  height: number;
  /** Layout pixels to canvas pixels: what the renderer draws at. */
  renderScale: number;
  /** The canvas's own size in device pixels. */
  pixelW: number;
  pixelH: number;
}

/**
 * Fits a `w` x `h` tile into a `frameW` x `frameH` frame, centred and with
 * its aspect ratio. With `sharp`, the renderer draws at the screen's own
 * pixel density (devicePixelRatio), so a Retina screen gets crisp text and
 * lines instead of an upscaled picture; without it the renderer draws at
 * layout size and the browser scales the picture.
 */
export function fitTile(
  w: number,
  h: number,
  frameW: number,
  frameH: number,
  dpr: number,
  sharp: boolean,
): TileFit {
  const scale = Math.max(0.01, Math.min(frameW / w, frameH / h));
  const width = Math.floor(w * scale);
  const height = Math.floor(h * scale);
  const density = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  // Quarter steps keep a fractional scale from rebuilding the layout on
  // every pixel of a window resize.
  // The renderer takes factors from 0.25 to 8 (jlp_set_scale).
  const renderScale = sharp
    ? Math.min(8, Math.max(0.25, Math.round(scale * density * 4) / 4))
    : 1;
  return {
    left: Math.floor((frameW - width) / 2),
    top: Math.floor((frameH - height) / 2),
    width,
    height,
    renderScale,
    pixelW: Math.max(1, Math.round(w * renderScale)),
    pixelH: Math.max(1, Math.round(h * renderScale)),
  };
}

/** A pointer position in the frame, in layout pixels, or null outside. */
export function toLayout(
  fit: TileFit,
  w: number,
  h: number,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const x = ((clientX - fit.left) / fit.width) * w;
  const y = ((clientY - fit.top) / fit.height) * h;
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  return { x, y };
}

/** One notification as the renderer takes it (wasm.ts NotificationRow). */
export interface TileNotification {
  path: string;
  state: string;
  message: string;
}

/**
 * The raised notifications in a `notifications` tree from the REST API,
 * keyed by the path after `notifications.`. Normal ones are left out, as
 * the helm page does.
 */
export function notificationRows(tree: unknown): TileNotification[] {
  const rows: TileNotification[] = [];
  const walk = (node: unknown, path: string[]): void => {
    if (typeof node !== "object" || node === null) return;
    const rec = node as Record<string, unknown>;
    const value = rec.value as { state?: unknown; message?: unknown } | null;
    if (path.length > 0 && typeof value?.state === "string") {
      if (value.state !== "normal" && value.state !== "nominal") {
        rows.push({
          path: path.join("."),
          state: value.state,
          message: typeof value.message === "string" ? value.message : "",
        });
      }
      return;
    }
    for (const [k, v] of Object.entries(rec)) {
      if (k === "meta" || k === "$source" || k === "timestamp") continue;
      walk(v, [...path, k]);
    }
  };
  walk(tree, []);
  return rows;
}
