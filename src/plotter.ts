// Layout tiles for chartplotters that host Plotter Extensions (apiVersion 1),
// such as Freeboard-SK: a screen of an HMI display drawn by the same LVGL
// renderer, in a widget area on the chart.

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
  }[];
}

export function buildPlotterManifest(version: string): PlotterManifest {
  return {
    name: "espOS HMI tiles",
    description:
      "A screen of an espOS HMI display on the chart: gauges, bars, values and switches drawn exactly as on the helm display and the espOS panel.",
    version,
    apiVersion: "1",
    requires: ["widgets", "panels.iframe", "signalk.stream"],
    optional: ["signalk.put", "nightMode", "display"],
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
    ],
  };
}
