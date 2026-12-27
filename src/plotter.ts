// What this plugin offers chartplotters that host Plotter Extensions
// (apiVersion 1), such as Freeboard-SK: a screen of an HMI display as a tile
// on the chart, and a whole display beside the chart in a split screen. Both
// are drawn by the same LVGL renderer as the helm page.

import type { DisplayProfile } from "./config.js";

/** Signal K serves the webapp's public/ here, to every user of the server. */
export const WEBAPP_BASE = "/signalk-espos-hmi";

/** The tile sizes offered, as columns x rows of the host's widget area. */
export const TILE_SIZES = ["1x1", "2x1", "1x2", "2x2"] as const;

const TILE_TITLES: Record<(typeof TILE_SIZES)[number], string> = {
  "1x1": "HMI tile (small)",
  "2x1": "HMI tile (wide)",
  "1x2": "HMI tile (tall)",
  "2x2": "HMI tile (large)",
};

export interface PlotterManifest {
  name: string;
  description: string;
  version: string;
  apiVersion: "1";
  requires: string[];
  optional: string[];
  widgets: {
    id: string;
    title: string;
    type: "iframe";
    url: string;
    size: string;
    configPanel: string;
    lifecycle: "whileEnabled";
  }[];
  panels: {
    id: string;
    title: string;
    type: "iframe";
    url: string;
    lifecycle: "onOpen";
    /** Offered for the chartplotter's split screen, beside the chart. */
    pane?: true;
  }[];
}

export function buildPlotterManifest(
  version: string,
  displays: readonly DisplayProfile[],
): PlotterManifest {
  return {
    name: "espOS HMI",
    description:
      "espOS HMI displays with the chart: one screen as a tile on it, or a whole display beside it. Gauges, bars, values and switches are drawn exactly as on the helm display and the espOS panel.",
    version,
    apiVersion: "1",
    requires: ["widgets", "panels.iframe", "signalk.stream"],
    optional: ["signalk.put", "nightMode", "display", "panes"],
    widgets: TILE_SIZES.map((size) => ({
      id: `tile-${size}`,
      title: TILE_TITLES[size],
      type: "iframe",
      url: `${WEBAPP_BASE}/tile.html`,
      size,
      configPanel: "tile-config",
      lifecycle: "whileEnabled",
    })),
    panels: [
      {
        id: "tile-config",
        title: "HMI tile",
        type: "iframe",
        url: `${WEBAPP_BASE}/tile-config.html`,
        lifecycle: "onOpen",
      },
      // The user picks from these by title, and the chartplotter remembers
      // the choice by id: the display's address, which a rename keeps.
      ...displays.map((d) => ({
        id: `display-${d.id}`,
        title: `HMI: ${d.name}`,
        type: "iframe" as const,
        url: `${WEBAPP_BASE}/?display=${encodeURIComponent(d.id)}`,
        lifecycle: "onOpen" as const,
        pane: true as const,
      })),
    ],
  };
}
