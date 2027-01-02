// The parts of a JLP layout the plugin itself needs to read. The full
// schema lives in the designer (schema.ts) and the firmware
// (JLP-PROTOCOL.md); the renderer in the browser validates everything else.
// Shared with the webapp, so nothing here may need Node.

/** The firmware's POST /layout cap; a browser display keeps the same. */
export const MAX_LAYOUT_BYTES = 64 * 1024;

export interface LayoutWidget {
  type: string;
  id: string;
  [field: string]: unknown;
}

export interface LayoutScreen {
  id: string;
  title?: string;
  widgets: LayoutWidget[];
}

export interface Layout {
  schema: 1;
  name: string;
  screens: LayoutScreen[];
  [field: string]: unknown;
}

export type LayoutCheck =
  { ok: true; layout: Layout; widgets: number } | { ok: false; err: string };

/**
 * The checks that decide whether a layout is worth storing: the envelope
 * the firmware rejects first. Widget kinds and fields are the renderer's
 * to judge, like on the panel.
 */
export function checkLayout(body: unknown): LayoutCheck {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, err: "layout must be a JSON object" };
  }
  const size = new TextEncoder().encode(JSON.stringify(body)).length;
  if (size > MAX_LAYOUT_BYTES) return { ok: false, err: "layout too large" };
  const l = body as Record<string, unknown>;
  if (l.schema !== 1) {
    return {
      ok: false,
      err: `unsupported schema ${String(l.schema)} (want 1)`,
    };
  }
  if (typeof l.name !== "string") return { ok: false, err: "name missing" };
  if (!Array.isArray(l.screens) || l.screens.length === 0) {
    return { ok: false, err: "no screens" };
  }
  const screenIds = new Set<string>();
  let widgets = 0;
  for (const s of l.screens as unknown[]) {
    if (typeof s !== "object" || s === null) {
      return { ok: false, err: "screen must be an object" };
    }
    const scr = s as Record<string, unknown>;
    if (typeof scr.id !== "string")
      return { ok: false, err: "screen missing id" };
    if (screenIds.has(scr.id)) {
      return { ok: false, err: `duplicate screen id: ${scr.id}` };
    }
    screenIds.add(scr.id);
    if (!Array.isArray(scr.widgets)) {
      return { ok: false, err: `screen ${scr.id} has no widgets` };
    }
    for (const w of scr.widgets as unknown[]) {
      const widget = w as { type?: unknown; id?: unknown } | null;
      if (
        typeof widget !== "object" ||
        widget === null ||
        typeof widget.type !== "string" ||
        typeof widget.id !== "string"
      ) {
        return { ok: false, err: `screen ${scr.id}: widget needs type and id` };
      }
    }
    widgets += scr.widgets.length;
  }
  return { ok: true, layout: body as Layout, widgets };
}

/** The second paths of the level widgets: a tank's capacity, a
 *  battery's voltage, current and time remaining, a trend's second line. */
const SIDE_BINDS = [
  "capacity_bind",
  "voltage_bind",
  "current_bind",
  "time_bind",
  "bind2",
] as const;

const AUTOPILOT_PATHS = [
  "steering.autopilot.target",
  "steering.autopilot.mode",
  "steering.autopilot.engaged",
  "steering.autopilot.state",
];

// The target under names that say its reference, and the variation that
// turns it into the other one: the firmware reads them to place the target
// in the reference of heading_ref.
const TARGET_REF_PATHS = [
  "steering.autopilot.target.headingMagnetic",
  "steering.autopilot.target.headingTrue",
  "navigation.magneticVariation",
];

const headingPath = (mag: boolean): string =>
  mag ? "navigation.headingMagnetic" : "navigation.headingTrue";

/** The paths a sailing or helm instrument reads, as the firmware's
 *  sail_widgets.cpp and helm_widgets.cpp pick them from the widget's
 *  options. These kinds take no bind. The heel reads fields of navigation.attitude, which the page
 *  feeds as "navigation.attitude#roll" (see fieldValues). */
export function fixedPaths(w: LayoutWidget): string[] {
  switch (w.type) {
    case "wind": {
      const trueWind = w.true_wind !== false;
      const target = w.target_angle === true;
      const out = [
        "environment.wind.angleApparent",
        "environment.wind.speedApparent",
      ];
      if (trueWind || target) out.push("environment.wind.angleTrueWater");
      if (trueWind) out.push("environment.wind.speedTrue");
      if (target) out.push("performance.targetAngle");
      return out;
    }
    case "autopilot": {
      const mag = w.heading_ref !== "true";
      return [
        "steering.autopilot.state",
        "steering.autopilot.mode",
        "steering.autopilot.target",
        "steering.autopilot.engaged",
        headingPath(mag),
        ...(w.tack === false ? [] : ["steering.autopilot.availableActions"]),
        "steering.rudderAngle",
        "environment.wind.angleApparent",
        mag
          ? "navigation.course.calcValues.bearingMagnetic"
          : "navigation.course.calcValues.bearingTrue",
        "navigation.course.calcValues.distance",
        "navigation.course.calcValues.crossTrackError",
        "navigation.course.calcValues.timeToGo",
        "navigation.course.activeRoute",
        ...TARGET_REF_PATHS,
      ];
    }
    case "heading_tape":
    case "compass": {
      const tape = w.type === "heading_tape";
      const mag = w.heading_ref !== "true";
      const markers = Array.isArray(w.markers)
        ? (w.markers as unknown[])
        : tape
          ? ["cog", "waypoint", "autopilot"]
          : ["cog", "waypoint"];
      const out = [headingPath(mag)];
      if (markers.includes("cog")) {
        out.push(
          mag
            ? "navigation.courseOverGroundMagnetic"
            : "navigation.courseOverGroundTrue",
        );
      }
      if (markers.includes("waypoint")) {
        out.push(
          mag
            ? "navigation.course.calcValues.bearingMagnetic"
            : "navigation.course.calcValues.bearingTrue",
        );
      }
      if (markers.includes("wind")) {
        out.push(
          mag
            ? "environment.wind.directionMagnetic"
            : "environment.wind.directionTrue",
        );
      }
      if (tape && markers.includes("autopilot")) {
        out.push(...AUTOPILOT_PATHS, ...TARGET_REF_PATHS);
      }
      return out;
    }
    case "heel":
    case "horizon":
      return ["navigation.attitude"];
    // A position is an object {latitude, longitude}, fed as field subjects.
    // An @ bind is the page's own source, not a Signal K path.
    case "position":
      if (typeof w.bind === "string" && w.bind.startsWith("@")) return [];
      return [
        typeof w.bind === "string" && w.bind !== ""
          ? w.bind
          : "navigation.position",
      ];
    case "performance":
      return [
        "navigation.speedThroughWater",
        "performance.polarSpeed",
        "performance.velocityMadeGood",
      ];
    case "rudder":
      return ["steering.rudderAngle"];
    // Tiles and AIS targets come from signalk-espos-charts (chart-feed.ts);
    // the own vessel from these.
    case "chart":
      return [
        "navigation.position",
        "navigation.courseOverGroundTrue",
        "navigation.speedOverGround",
        "navigation.headingTrue",
      ];
    default:
      return [];
  }
}

/** The numeric members of an object value, keyed "path#field" as the
 *  renderer's field subjects are (navigation.attitude#roll). */
export function fieldValues(
  path: string,
  value: unknown,
): Array<[string, number]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [];
  }
  const out: Array<[string, number]> = [];
  for (const [field, v] of Object.entries(value)) {
    if (typeof v === "number") out.push([`${path}#${field}`, v]);
  }
  return out;
}

/** What a Signal K value sets, keyed as the renderer's subjects: a
 *  scalar or null under its path, an array as its JSON text, as the
 *  panel keeps it (the autopilot's available actions), an object's
 *  numbers as "path#field".
 *  A field fed before (`fed`) that the value no longer carries as a
 *  number is cleared: every one for a null, else a field that turned
 *  into something else (roll: null in navigation.attitude). */
export function valueUpdates(
  path: string,
  value: unknown,
  fed: ReadonlySet<string>,
): Array<[string, string | number | boolean | null]> {
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return [[path, value]];
  }
  if (Array.isArray(value)) return [[path, JSON.stringify(value)]];
  if (value === null) {
    const prefix = `${path}#`;
    const out: Array<[string, null]> = [[path, null]];
    for (const key of fed) if (key.startsWith(prefix)) out.push([key, null]);
    return out;
  }
  const out: Array<[string, number | null]> = fieldValues(path, value);
  if (typeof value === "object") {
    for (const [field, m] of Object.entries(value as Record<string, unknown>)) {
      const key = `${path}#${field}`;
      if (typeof m !== "number" && fed.has(key)) out.push([key, null]);
    }
  }
  return out;
}

/** Every Signal K path a layout reads: binds, sub-bars, the level widgets'
 *  second paths and the sailing instruments' fixed paths. */
export function boundPaths(layout: Layout): string[] {
  const paths = new Set<string>();
  for (const s of layout.screens) {
    for (const w of s.widgets) {
      if (
        typeof w.bind === "string" &&
        w.bind !== "" &&
        !w.bind.startsWith("@")
      ) {
        paths.add(w.bind);
      }
      for (const key of SIDE_BINDS) {
        const bind = w[key];
        if (typeof bind === "string" && bind !== "" && !bind.startsWith("@")) {
          paths.add(bind);
        }
      }
      if (Array.isArray(w.bars)) {
        for (const b of w.bars as unknown[]) {
          const bind = (b as { bind?: unknown } | null)?.bind;
          if (typeof bind === "string" && !bind.startsWith("@")) {
            paths.add(bind);
          }
        }
      }
      for (const p of fixedPaths(w)) paths.add(p);
    }
  }
  return [...paths];
}
