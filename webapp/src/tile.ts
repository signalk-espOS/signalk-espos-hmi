// A chartplotter tile (Plotter Extensions widget): one screen of an HMI
// display, drawn by the LVGL renderer in the host's widget area. Values come
// through the host's Signal K stream, so the tile opens no socket of its own.

import "./tile.css";

import {
  connectExtension,
  type ExtensionClient,
  type Unsubscribe,
} from "signalk-plotterext-bus/extension";

import { boundPaths, valueUpdates, type Layout } from "../../src/layout.js";
import {
  fitTile,
  notificationRows,
  parseTileConfig,
  tileView,
  toLayout,
  type TileConfig,
  type TileFit,
  type TileView,
} from "./tile-model.js";
import { skApi } from "./signalk.js";
import { Renderer } from "./wasm.js";

const PLUGIN = "/plugins/signalk-espos-hmi";
const LONG_PRESS_MS = 1500;
// A finger that moves this far is dragging, not holding.
const HOLD_SLOP_PX = 10;
const MODE_PATH = "environment.mode";
// The host's stream carries values of known paths only, so a list of
// notifications is read from the server, as the designer does.
const NOTIFICATIONS = "notifications";
const NOTIFICATION_POLL_MS = 3000;
// The tiles' glass when the chartplotter leaves the panels' look to each
// widget.
const DEFAULT_GLASS = 0.7;
// Below this a white tile over a busy chart can no longer be read.
const MIN_GLASS = 0.35;

const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const notice = document.getElementById("notice") as HTMLDivElement;

function say(text: string | null): void {
  notice.textContent = text ?? "";
  notice.hidden = text === null;
  canvas.hidden = text !== null;
}

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: "same-origin" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

const skUrl = (path: string): string =>
  `/signalk/v1/api/vessels/self/${path.split(".").map(encodeURIComponent).join("/")}`;

async function main(): Promise<void> {
  const client = await connectExtension();
  let config: TileConfig = parseTileConfig({});
  let view: TileView | null = null;
  let fit: TileFit | null = null;
  let renderer: Renderer | null = null;
  let loadingRenderer: Promise<Renderer> | null = null;
  let pollSeq = 0;
  let appliedPollSeq = 0;
  let generation = 0;
  let unsubscribe: Unsubscribe | undefined;
  // Object fields fed so far; the renderer keeps their values across a
  // screen change, so a parent null after one still has to clear them.
  const fed = new Set<string>();
  // The subscription whose values reach the renderer; a newer one ends it.
  let subscription = 0;
  let events: EventSource | null = null;
  let eventsFor = "";
  let notificationTimer: ReturnType<typeof setInterval> | undefined;
  let hostNight = false;
  let skNight = false;
  const canPut = client.hasCapability("signalk.put");
  const hostHasNight = client.hasCapability("nightMode");
  const hostHasDisplay = client.hasCapability("display");
  let hostScheme: "light" | "dark" | null = null;
  let glass = DEFAULT_GLASS;

  /** Night first, then the chartplotter's light or dark theme. */
  const theme = (): void => {
    const night = hostHasNight ? hostNight : skNight;
    renderer?.setTheme(
      night
        ? "night"
        : hostScheme === "dark"
          ? "dark"
          : hostScheme === "light"
            ? "day"
            : "auto",
    );
  };

  /** Takes the chartplotter's theme and panel opacity. */
  const followDisplay = (state: unknown): void => {
    const d = state as { colorScheme?: unknown; panelOpacity?: unknown };
    hostScheme =
      d.colorScheme === "dark" || d.colorScheme === "light"
        ? d.colorScheme
        : null;
    glass =
      typeof d.panelOpacity === "number" && Number.isFinite(d.panelOpacity)
        ? Math.min(1, Math.max(MIN_GLASS, d.panelOpacity))
        : DEFAULT_GLASS;
    applyGlass();
    theme();
  };

  const applyGlass = (): void => {
    renderer?.setGlass(config.solid ? 1 : glass);
  };

  /** Sizes the canvas to the frame and the renderer's factor to the screen. */
  const place = (): void => {
    if (!view || !renderer) return;
    const r = renderer;
    const fitFor = (sharp: boolean): TileFit =>
      fitTile(
        view?.w ?? 1,
        view?.h ?? 1,
        innerWidth,
        innerHeight,
        devicePixelRatio,
        sharp,
      );
    let next = fitFor(r.scalable);
    const size = (f: TileFit): void => {
      if (f.pixelW !== fit?.pixelW || f.pixelH !== fit.pixelH) {
        r.resize(f.pixelW, f.pixelH);
      }
    };
    size(next);
    // A factor the renderer refuses leaves it at layout size.
    if (
      next.renderScale !== fit?.renderScale &&
      !r.setScale(next.renderScale)
    ) {
      fit = next;
      next = fitFor(false);
      size(next);
    }
    Object.assign(canvas.style, {
      left: `${next.left}px`,
      top: `${next.top}px`,
      width: `${next.width}px`,
      height: `${next.height}px`,
    });
    fit = next;
  };

  /** Follows the layout pushes and settings of `display`. */
  const listen = (display: string): void => {
    if (display === eventsFor) return;
    events?.close();
    events = null;
    eventsFor = display;
    if (display === "") return;
    events = new EventSource(
      `${PLUGIN}/displays/${encodeURIComponent(display)}/events`,
    );
    events.addEventListener("layout", () => void reload());
    events.addEventListener("settings", () => void reload());
  };

  /** Stops the values of the screen shown before. */
  const drop = async (): Promise<void> => {
    clearInterval(notificationTimer);
    notificationTimer = undefined;
    const u = unsubscribe;
    unsubscribe = undefined;
    await u?.().catch(() => undefined);
  };

  const pollNotifications = async (mine: number): Promise<void> => {
    const seq = ++pollSeq;
    let tree: unknown = {};
    try {
      tree = await json<unknown>(skUrl(NOTIFICATIONS));
    } catch (err) {
      // No notifications yet: the server answers 404. Any other failure
      // keeps what is shown until the next poll.
      if ((err as Error).message !== "HTTP 404") return;
    }
    // A slower, older answer never replaces a newer one, but an answer that
    // outlasts the poll interval still counts.
    if (mine === generation && seq > appliedPollSeq) {
      appliedPollSeq = seq;
      renderer?.setNotifications(notificationRows(tree));
    }
  };

  const follow = async (layout: Layout, mine: number): Promise<void> => {
    await drop();
    if (mine !== generation) return;
    const bound = boundPaths(layout);
    const paths = bound.filter((p) => p !== NOTIFICATIONS);
    const sub = ++subscription;
    const u = await client.signalk.subscribe([...paths, MODE_PATH], (ev) => {
      // a subscription a newer screen replaced feeds nothing, as its
      // values and nulls would land on the newer screen's readings; the
      // screen shown keeps its values while a reload is still loading
      if (sub !== subscription) return;
      if (ev.path === MODE_PATH) {
        skNight = ev.value === "night";
        theme();
        return;
      }
      // the chartplotter's connection feeds these, so the page's own
      // expiry of an unreachable server does not apply; a parent set to
      // null still clears its fields, as on the page
      for (const [key, v] of valueUpdates(ev.path, ev.value, fed)) {
        if (v === null) fed.delete(key);
        else fed.add(key);
        renderer?.setValue(key, v);
      }
    });
    if (mine !== generation) {
      await u().catch(() => undefined);
      return;
    }
    unsubscribe = u;
    if (bound.includes(NOTIFICATIONS)) {
      void pollNotifications(mine);
      notificationTimer = setInterval(
        () => void pollNotifications(mine),
        NOTIFICATION_POLL_MS,
      );
    }
    // Zones and display units come with the metadata; the stream through
    // the host carries values only.
    await Promise.all(
      paths.map(async (p) => {
        try {
          const meta = await json<unknown>(`${skUrl(p)}/meta`);
          if (mine === generation) renderer?.setMeta(p, meta);
        } catch {
          // A path without metadata draws without zones.
        }
      }),
    );
  };

  /** Shows `text` instead of a screen, unless a newer show took over. */
  const stop = async (mine: number, text: string): Promise<void> => {
    if (mine !== generation) return;
    await drop();
    if (mine === generation) say(text);
  };

  const show = async (): Promise<void> => {
    const mine = ++generation;
    const read = parseTileConfig(await client.state.get());
    // An older answer that comes in late must not undo the newer settings.
    if (mine !== generation) return;
    config = read;
    // Before the layout is read, so a push that fixes it reaches the tile.
    listen(config.display);
    if (config.display === "") {
      await stop(mine, "Press and hold to pick a screen");
      return;
    }
    let layout: Layout;
    try {
      layout = await json<Layout>(
        `${PLUGIN}/displays/${encodeURIComponent(config.display)}/layout`,
      );
    } catch (err) {
      await stop(mine, `Not shown: ${(err as Error).message}`);
      return;
    }
    if (mine !== generation) return;
    const next = tileView(layout, config.screen);
    if (!next) {
      await stop(mine, "This screen has no widgets");
      return;
    }
    view = next;
    if (!renderer) {
      // One renderer per canvas, even when reloads overlap.
      loadingRenderer ??= Renderer.load(
        canvas,
        view.w,
        view.h,
        (path, value) => {
          if (!config.interactive || !canPut) return;
          client.signalk.put(path, value).catch((err: unknown) => {
            console.warn("[tile] write refused:", (err as Error).message);
          });
        },
        // An alarm is acknowledged where it is shown in full, not here.
        () => undefined,
        // The chart shows through around and behind the widgets.
        true,
        (method, path, json, signal) =>
          config.interactive && canPut
            ? skApi(method, path, json, signal)
            : Promise.resolve(false),
      );
      try {
        renderer = await loadingRenderer;
      } catch (err) {
        loadingRenderer = null;
        throw err;
      }
      if (mine !== generation) return;
    }
    // Before the layout, so it is built once and in glass.
    applyGlass();
    fit = null;
    place();
    renderer.setReadOnly(!(config.interactive && canPut));
    const err = renderer.apply(view.layout);
    if (err) {
      await stop(mine, `Not shown: ${err}`);
      return;
    }
    say(null);
    theme();
    await follow(view.layout, mine);
  };

  const reload = async (): Promise<void> => {
    try {
      await show();
    } catch (err) {
      say(`Not shown: ${(err as Error).message}`);
    }
  };

  // A new factor rebuilds the layout in the renderer (jlp_set_scale).
  addEventListener("resize", place);
  // A move to a screen of another density (a second monitor) changes the
  // ratio without a resize.
  const watchDensity = (): void => {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        place();
        watchDensity();
      },
      { once: true },
    );
  };
  watchDensity();

  installTouch(
    client,
    () => renderer,
    () => fit,
    () => view,
    () => config,
  );

  await client.subscribe(["state.changed"], () => void reload());
  if (hostHasNight) {
    await client.subscribe(["nightMode.changed"], (_name, params) => {
      hostNight =
        (params as { enabled?: unknown } | undefined)?.enabled === true;
      theme();
    });
    hostNight = (await client.nightMode.get()).enabled;
  }
  if (hostHasDisplay) {
    await client.subscribe(["display.changed"], (_name, params) => {
      followDisplay(params);
    });
    followDisplay(await client.display.get());
  }
  await reload();
}

/**
 * Touch reaches the renderer when the tile may switch things. Press and
 * hold anywhere opens the tile's settings, as on the other chart widgets;
 * the press is moved off the widget first, so the switch under the finger
 * does not take it as a tap.
 */
function installTouch(
  client: ExtensionClient,
  renderer: () => Renderer | null,
  fit: () => TileFit | null,
  view: () => TileView | null,
  config: () => TileConfig,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | null = null;
  let held = false;

  const forward = (ev: PointerEvent, pressed: boolean): void => {
    const r = renderer();
    const f = fit();
    const v = view();
    if (!r?.interactive || !f || !v || !config().interactive) return;
    const p = toLayout(f, v.w, v.h, ev.clientX, ev.clientY);
    // The renderer works in its own pixels, which the scale multiplies.
    if (p) r.pointer(p.x * f.renderScale, p.y * f.renderScale, pressed);
    else if (!pressed) r.pointer(-1, -1, false);
  };
  const cancel = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  canvas.addEventListener("pointerdown", (ev) => {
    canvas.setPointerCapture(ev.pointerId);
    held = false;
    start = { x: ev.clientX, y: ev.clientY };
    cancel();
    timer = setTimeout(() => {
      held = true;
      renderer()?.pointer(-1, -1, true);
      renderer()?.pointer(-1, -1, false);
      client.call("ui.openConfigPanel").catch(() => undefined);
    }, LONG_PRESS_MS);
    forward(ev, true);
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (
      start &&
      Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > HOLD_SLOP_PX
    ) {
      cancel();
    }
    if (!held && ev.buttons !== 0) forward(ev, true);
  });
  for (const type of ["pointerup", "pointercancel"] as const) {
    canvas.addEventListener(type, (ev) => {
      cancel();
      start = null;
      if (!held) forward(ev, false);
      held = false;
    });
  }
  // The notice covers the frame before a screen is picked.
  notice.addEventListener("pointerdown", () => {
    cancel();
    timer = setTimeout(() => {
      client.call("ui.openConfigPanel").catch(() => undefined);
    }, LONG_PRESS_MS);
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"] as const) {
    notice.addEventListener(type, cancel);
  }
}

main().catch((err: unknown) => {
  say(`Not connected to the chartplotter: ${(err as Error).message}`);
});
