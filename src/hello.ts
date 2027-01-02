// GET /hello for a browser display: the same capability descriptor an
// espOS panel serves, so the HMI designer pushes to a browser display the
// way it pushes to a panel.

import type { DisplayProfile } from "./config.js";
import { resolutionSize } from "./config.js";

const COMMON = ["x", "y", "w", "h", "bg_color", "fg_color"] as const;

/**
 * The widget kinds the browser renderer builds, with the fields /hello
 * lists for each. Taken from the cockpit firmware's widget catalog
 * (main/jlp/widgets/widget_catalog.h), less the kinds that need the
 * panel's own hardware or network: voice, speaker, mic, volume, stream
 * and the anchor widgets.
 */
export const WIDGET_CATALOG: Record<string, { fields: string[] }> = {
  label: {
    fields: [...COMMON, "label", "bind", "display", "show_description"],
  },
  value: { fields: [...COMMON, "label", "bind", "display", "history_s"] },
  toggle: { fields: [...COMMON, "label", "bind"] },
  arc: {
    fields: [
      ...COMMON,
      "label",
      "bind",
      "display",
      "min",
      "max",
      "start_angle",
      "end_angle",
      "ticks",
      "tick_labels",
      "bands",
      "history_s",
    ],
  },
  bar: {
    fields: [
      ...COMMON,
      "label",
      "bind",
      "display",
      "min",
      "max",
      "vertical",
      "history_s",
    ],
  },
  bargroup: { fields: [...COMMON, "label", "bars"] },
  button: {
    fields: [
      ...COMMON,
      "label",
      "bind",
      "press_value",
      "release_value",
      "hold_ms",
    ],
  },
  notifications: {
    fields: [
      ...COMMON,
      "label",
      "max_rows",
      "row_height",
      "columns",
      "row_color_field",
      "include_cleared",
    ],
  },
  slider: { fields: [...COMMON, "label", "bind", "display", "min", "max"] },
  tank: {
    fields: [
      ...COMMON,
      "label",
      "bind",
      "style",
      "fluid",
      "capacity_bind",
      "capacity",
      "display",
    ],
  },
  battery: {
    fields: [
      ...COMMON,
      "label",
      "bind",
      "voltage_bind",
      "current_bind",
      "time_bind",
    ],
  },
  lamp: { fields: [...COMMON, "label", "bind", "active"] },
  trend: {
    fields: [
      ...COMMON,
      "label",
      "bind",
      "display",
      "window_s",
      "invert",
      "min",
      "max",
      "limit",
      "bind2",
      "display2",
      "stats",
    ],
  },
  wind: {
    fields: [
      ...COMMON,
      "label",
      "display",
      "range",
      "true_wind",
      "target_angle",
    ],
  },
  compass: { fields: [...COMMON, "label", "heading_ref", "markers"] },
  heel: { fields: [...COMMON, "label", "warn_heel"] },
  performance: { fields: [...COMMON, "label", "display"] },
  rudder: { fields: [...COMMON, "label", "max"] },
  autopilot: { fields: [...COMMON, "label", "modes", "tack", "heading_ref"] },
  heading_tape: {
    fields: [...COMMON, "label", "heading_ref", "markers", "span"],
  },
  chart: {
    fields: [...COMMON, "label", "chart", "zoom", "ais", "ais_range"],
  },
  position: { fields: [...COMMON, "label", "bind", "format"] },
  clock: { fields: [...COMMON, "label", "format", "utc"] },
  horizon: { fields: ["x", "y", "w", "h", "label", "pitch_range", "fg_color"] },
  select: {
    fields: ["x", "y", "w", "h", "label", "bind", "options", "bg_color"],
  },
  timer: { fields: [...COMMON, "label", "minutes"] },
  alert: { fields: [...COMMON, "label", "bind"] },
};

/**
 * The names a screen's tab `icon` may take, from the cockpit firmware's
 * icon list (main/jlp/icons/icons.json), in its order. The renderer draws
 * them with the firmware's own tab strip code.
 */
export const TAB_ICONS: readonly string[] = [
  "engine",
  "generator",
  "navigation",
  "weather",
  "tank",
  "alarm",
  "bilge",
  "switch",
  "climate",
  "anchor",
  "sail",
  "propulsion",
  "thruster",
  "windlass",
  "fuel",
  "battery",
  "solar",
  "wind-turbine",
  "shore-power",
  "fridge",
  "radar",
  "lifebuoy",
  "light",
  "wind",
  "temperature",
  "water",
  "settings",
];

export type LayoutSource = "stored" | "starter";

export const BROWSER_SUBSCRIPTIONS = 1000;

export interface Hello {
  schema: 1;
  name: string;
  hostname: string;
  firmware: string;
  display: {
    w: number;
    h: number;
    idle_timeout: false;
    tab_strip: string[];
    tab_icons: string[];
    tab_strip_labels: string[];
    themes: string[];
    stale_s: boolean;
    subscriptions: number;
  };
  widgets: typeof WIDGET_CATALOG;
  read_only: boolean;
  active_layout_name: string;
  layout_source: LayoutSource;
}

export function buildHello(
  display: DisplayProfile,
  version: string,
  layoutName: string,
  source: LayoutSource,
): Hello {
  const { w, h } = resolutionSize(display.resolution);
  return {
    schema: 1,
    name: layoutName,
    hostname: display.name,
    // The designer reads the trailing M.m.p as the renderer's version,
    // so the version stays last.
    firmware: `espos-hmi-${version}`,
    display: {
      w,
      h,
      // A browser cannot dim the screen it runs on.
      idle_timeout: false,
      tab_strip: ["fixed", "overlay-bottom"],
      tab_icons: [...TAB_ICONS],
      tab_strip_labels: ["below", "none"],
      themes: ["auto", "day", "dark", "night"],
      // The renderer runs the firmware's stale check for a layout's stale_s.
      stale_s: true,
      // How many paths a screen may bind. A panel holds a fixed table; the
      // page asks the server for every path on one WebSocket and has none,
      // so a number no layout reaches keeps the designer from warning.
      subscriptions: BROWSER_SUBSCRIPTIONS,
    },
    widgets: WIDGET_CATALOG,
    read_only: display.readOnly,
    active_layout_name: layoutName,
    layout_source: source,
  };
}
