// The LVGL renderer: the espOS panel firmware's widget code compiled to
// WebAssembly (espos-p4-cockpit-wasm). Only what this page calls is typed.

import { type ChartModule, createChartFeed } from "./chart-feed.js";

/** null is a path the server cleared (a pilot gone off-line). */
export type SkScalar = number | boolean | string | null;

/** Called by the renderer when a widget wants to write a value. */
export type PutHandler = (path: string, value: unknown) => void;
/**
 * Called by the renderer when the alert overlay's ACK is tapped. Without
 * one the ACK holds on this display alone, and the renderer knows that no
 * echo will come: it would take the alarm's next clear for that echo and
 * keep the alarm after it quiet.
 */
export type AckHandler = (pathAfterPrefix: string) => void;
/**
 * Called by the renderer for a REST call of a Signal K v2 API (the
 * autopilot). Resolves whether the server answered 2xx; the renderer
 * sends the next call only after that. `signal` aborts when the renderer
 * gives up on the call, so it is not sent after the next one.
 */
export type ApiHandler = (
  method: string,
  path: string,
  json: string,
  signal?: AbortSignal,
) => Promise<boolean>;

interface JlpModule extends ChartModule {
  _jlp_init(w: number, h: number): number;
  _jlp_resize?(w: number, h: number): number;
  _jlp_apply_layout(json: number): number;
  // The runtime mode (every screen, tabs, swipes, touch, writes). A
  // bundle without it only previews the first screen.
  _jlp_run_layout?(json: number): number;
  _jlp_select_screen?(id: number): number;
  _jlp_set_value_float(path: number, v: number): void;
  _jlp_set_value_int(path: number, v: number): void;
  _jlp_set_value_bool(path: number, v: number): void;
  // String subjects (the autopilot's state and mode); newer bundles only.
  _jlp_set_value_string?(path: number, text: number): void;
  _jlp_set_value_null?(path: number): void;
  _jlp_set_path_meta(path: number, meta: number): void;
  _jlp_set_notifications(json: number): void;
  // The alert overlay over the running layout; newer bundles only.
  _jlp_set_alerts?(on: number): number;
  _jlp_set_theme?(mode: number): number;
  _jlp_pointer?(x: number, y: number, pressed: number): void;
  _jlp_set_read_only?(on: number): number;
  // Layout pixels to screen pixels, for sharp drawing on a dense screen.
  _jlp_set_scale?(scale: number): number;
  // A canvas the page shows through; before _jlp_init only.
  _jlp_set_see_through?(on: number): number;
  // Widget tiles as glass at an opacity 0..255, or -1 for the layout's look.
  _jlp_set_glass?(opacity: number): number;
  _malloc(n: number): number;
  _free(p: number): void;
  stringToUTF8(s: string, ptr: number, max: number): void;
  lengthBytesUTF8(s: string): number;
  UTF8ToString(ptr: number): string;
}

interface ModuleOptions {
  canvas: HTMLCanvasElement;
  keyEventTarget: HTMLElement;
  mouseEventTarget: HTMLElement;
  print: (s: string) => void;
  printErr: (s: string) => void;
  jlpPut: (path: string, json: string) => void;
  jlpAck?: (pathAfterPrefix: string) => void;
  jlpApi?: ApiHandler;
  jlpTile: (
    chart: string,
    theme: string,
    z: number,
    x: number,
    y: number,
  ) => Promise<void>;
  jlpTargets: (rangeM: number) => void;
}

type ModuleFactory = (opts: ModuleOptions) => Promise<JlpModule>;

export class Renderer {
  private warnedNull = false;

  private constructor(private readonly mod: JlpModule) {}

  /** True when the bundle takes touch and sends writes. */
  get interactive(): boolean {
    return typeof this.mod._jlp_pointer === "function";
  }

  static async load(
    canvas: HTMLCanvasElement,
    w: number,
    h: number,
    onPut: PutHandler,
    onAck: AckHandler | null,
    seeThrough = false,
    onApi?: ApiHandler,
  ): Promise<Renderer> {
    const url = new URL("./wasm/jlp_wasm.js", document.baseURI).href;
    const imported = (await import(/* @vite-ignore */ url)) as {
      default: ModuleFactory;
    };
    // The chart widget asks for tiles only after _jlp_init, by when the
    // module is set.
    let loaded: JlpModule | null = null;
    const chart = createChartFeed(() => loaded);
    const mod = await imported.default({
      canvas,
      // Keeps SDL's listeners on the canvas instead of the whole page.
      keyEventTarget: canvas,
      mouseEventTarget: canvas,
      print: (s) => console.info("[jlp]", s),
      printErr: (s) => console.warn("[jlp]", s),
      jlpPut: (path, json) => {
        try {
          onPut(path, JSON.parse(json) as unknown);
        } catch {
          console.warn("[jlp] unreadable write for", path);
        }
      },
      ...(onAck ? { jlpAck: (p: string) => onAck(p) } : {}),
      ...(onApi ? { jlpApi: onApi } : {}),
      jlpTile: (c, t, z, x, y) => chart.jlpTile(c, t, z, x, y),
      jlpTargets: (rangeM) => chart.jlpTargets(rangeM),
    });
    loaded = mod;
    if (seeThrough) mod._jlp_set_see_through?.(1);
    if (mod._jlp_init(w, h) !== 0) throw new Error("renderer did not start");
    return new Renderer(mod);
  }

  private withString<T>(s: string, fn: (ptr: number) => T): T {
    const len = this.mod.lengthBytesUTF8(s) + 1;
    const ptr = this.mod._malloc(len);
    try {
      this.mod.stringToUTF8(s, ptr, len);
      return fn(ptr);
    } finally {
      this.mod._free(ptr);
    }
  }

  resize(w: number, h: number): void {
    this.mod._jlp_resize?.(w, h);
  }

  /** Builds the layout; returns why not, or null when it is on screen. */
  apply(layout: unknown): string | null {
    const run = this.mod._jlp_run_layout?.bind(this.mod);
    const err = this.withString(JSON.stringify(layout), (p) =>
      this.mod.UTF8ToString(run ? run(p) : this.mod._jlp_apply_layout(p)),
    );
    return err === "" ? null : err;
  }

  /**
   * Values only: tabs and swipes still change the screen, no widget takes
   * input. False when the bundle cannot do it.
   */
  setReadOnly(on: boolean): boolean {
    const fn = this.mod._jlp_set_read_only?.bind(this.mod);
    return fn ? fn(on ? 1 : 0) === 1 : false;
  }

  /**
   * Shows alarms over the layout as the panel does, for the levels the
   * layout's `notifications` block names. False when the bundle cannot.
   */
  setAlerts(on: boolean): boolean {
    const fn = this.mod._jlp_set_alerts?.bind(this.mod);
    return fn ? fn(on ? 1 : 0) === 1 : false;
  }

  /** True when the bundle draws a layout at another size than its own. */
  get scalable(): boolean {
    return typeof this.mod._jlp_set_scale === "function";
  }

  /**
   * Draws every layout pixel as `scale` screen pixels from the next
   * layout on, and rebuilds the one shown. False when the bundle cannot.
   */
  setScale(scale: number): boolean {
    const fn = this.mod._jlp_set_scale?.bind(this.mod);
    return fn ? fn(scale) === 1 : false;
  }

  /**
   * Draws widget tiles as glass at `opacity` (0..1), or as the layout says
   * with null. Rebuilds the layout shown. False when the bundle cannot.
   */
  setGlass(opacity: number | null): boolean {
    const fn = this.mod._jlp_set_glass?.bind(this.mod);
    if (!fn) return false;
    const v =
      opacity === null
        ? -1
        : Math.round(Math.min(1, Math.max(0, opacity)) * 255);
    return fn(v) === 1;
  }

  /** Whether a reading can go back to a dash; an older renderer keeps
   *  the last value on screen. A whole-number binding keeps its last
   *  state in any renderer, as 0 would read as off; in the firmware those
   *  are the toggle, the lamp and the autopilot's engaged state (pilot,
   *  heading tape), and no widget binds a Bool. test/renderer.ts holds
   *  both to the pinned bundle. */
  get canClear(): boolean {
    return typeof this.mod._jlp_set_value_null === "function";
  }

  /** Shows the screen with this id, as a tap on its tab would. */
  selectScreen(id: string): boolean {
    const fn = this.mod._jlp_select_screen?.bind(this.mod);
    return fn ? this.withString(id, (p) => fn(p) === 1) : false;
  }

  setValue(path: string, v: SkScalar): void {
    this.withString(path, (p) => {
      if (v === null) {
        if (this.mod._jlp_set_value_null) this.mod._jlp_set_value_null(p);
        else if (!this.warnedNull) {
          // An older renderer keeps the last reading on screen.
          this.warnedNull = true;
          console.warn("[jlp] this renderer cannot clear a reading");
        }
        return;
      }
      if (typeof v === "boolean") {
        this.mod._jlp_set_value_bool(p, v ? 1 : 0);
        return;
      }
      if (typeof v === "string") {
        const fn = this.mod._jlp_set_value_string?.bind(this.mod);
        if (fn) this.withString(v, (t) => fn(p, t));
        return;
      }
      // The setters ignore a subject of the other kind: toggles hold
      // ints, gauges floats, and the page cannot tell which this is.
      this.mod._jlp_set_value_float(p, v);
      this.mod._jlp_set_value_int(p, Math.round(v));
    });
  }

  setMeta(path: string, meta: unknown): void {
    this.withString(path, (p) =>
      this.withString(JSON.stringify(meta), (m) =>
        this.mod._jlp_set_path_meta(p, m),
      ),
    );
  }

  setNotifications(rows: NotificationRow[]): void {
    this.withString(JSON.stringify(rows), (p) =>
      this.mod._jlp_set_notifications(p),
    );
  }

  setTheme(mode: "auto" | "day" | "dark" | "night"): void {
    const fn = this.mod._jlp_set_theme;
    if (fn) this.withString(mode, (p) => fn(p));
  }

  pointer(x: number, y: number, pressed: boolean): void {
    this.mod._jlp_pointer?.(Math.round(x), Math.round(y), pressed ? 1 : 0);
  }
}

/** One notification as the renderer's registry takes it. */
export interface NotificationRow {
  /** The path after `notifications.`. */
  path: string;
  state: string;
  message: string;
}
