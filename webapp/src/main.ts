import "./style.css";

import { connectExtension } from "signalk-plotterext-bus/extension";

import { boundPaths, type Layout } from "../../src/layout.js";
import { fitBox, toDisplay, type Box } from "./fit.js";
import { followLook, hostTheme, type ColorScheme } from "./host.js";
import { runSettings } from "./settings.js";
import { SkClient } from "./signalk.js";
import { Renderer } from "./wasm.js";

const PLUGIN = "/plugins/signalk-espos-hmi";

interface DisplayInfo {
  id: string;
  name: string;
  w: number;
  h: number;
  readOnly: boolean;
}

const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const notice = document.getElementById("notice") as HTMLDivElement;
const picker = document.getElementById("picker") as HTMLDivElement;
const settingsRoot = document.getElementById("settings") as HTMLElement;

// The connection's state stays on screen beside any other notice, which
// may come and go while the server is gone.
let rendererNote: string | null = null;
let linkNote: string | null = null;
let otherNote: string | null = null;
function showNotes(): void {
  const text = [rendererNote, linkNote, otherNote]
    .filter((t) => t !== null)
    .join(" · ");
  notice.textContent = text;
  notice.hidden = text === "";
}
function say(text: string | null): void {
  otherNote = text;
  showNotes();
}
function sayLink(text: string | null): void {
  linkNote = text;
  showNotes();
}

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: "same-origin" });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

/** The display named in the address, or the only one, or a choice. */
async function chooseDisplay(): Promise<DisplayInfo | null> {
  const { displays } = await json<{ displays: DisplayInfo[] }>(
    `${PLUGIN}/displays`,
  );
  const wanted = new URLSearchParams(location.search).get("display");
  const match = displays.find((d) => d.id === wanted);
  if (match) return match;
  // A chartplotter's pane was picked for one display: when that is gone, it
  // asks again instead of showing another one's switches under its name.
  const paneGone = wanted !== null && window.parent !== window;
  if (!paneGone && displays.length === 1 && displays[0]) return displays[0];
  picker.replaceChildren(
    ...displays.map((d) => {
      const a = document.createElement("a");
      // Keeps the rest of the address, so ?screen= reaches the display.
      const query = new URLSearchParams(location.search);
      query.set("display", d.id);
      a.href = `?${query.toString()}`;
      a.textContent = `${d.name} · ${d.w} × ${d.h}`;
      return a;
    }),
    Object.assign(document.createElement("a"), {
      href: "?settings",
      className: "settings-link",
      textContent: "Settings",
    }),
  );
  picker.hidden = false;
  return null;
}

async function run(): Promise<void> {
  const display = await chooseDisplay();
  if (!display) return;
  document.title = `${display.name} · espOS HMI`;

  let box: Box = fitBox(display.w, display.h, innerWidth, innerHeight);
  const place = (): void => {
    box = fitBox(display.w, display.h, innerWidth, innerHeight);
    // The canvas is sized by CSS, never by a transform: SDL's WebGL output
    // reads the element's own box.
    Object.assign(canvas.style, {
      left: `${box.left}px`,
      top: `${box.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });
  };
  place();
  addEventListener("resize", place);

  // Beside a chart the page follows the chartplotter's look, on its own the
  // boat's night mode.
  let skNight = false;
  let hostNight: boolean | null = null;
  let hostScheme: ColorScheme = null;
  const theme = (): void =>
    renderer.setTheme(hostTheme(hostNight ?? skNight, hostScheme));

  const sk = new SkClient({
    onValue: (p, v) => renderer.setValue(p, v),
    onMeta: (p, m) => renderer.setMeta(p, m),
    onNotifications: (rows) => renderer.setNotifications(rows),
    onMode: (mode) => {
      skNight = mode === "night";
      theme();
    },
    onConnection: (up) => {
      // a reconnect clears every other notice, as it always has
      if (up) say(null);
      sayLink(up ? null : "Connecting to Signal K…");
    },
  });

  const renderer = await Renderer.load(
    canvas,
    display.w,
    display.h,
    (path, value) => {
      if (display.readOnly) return;
      sk.put(path, value).catch((err: unknown) =>
        console.warn((err as Error).message),
      );
    },
    display.readOnly
      ? null
      : (path) => {
          if (!sk.ack(path)) {
            say("Not connected: the alarm was not acknowledged");
          }
        },
    false,
    (method, path, json, signal) =>
      display.readOnly
        ? Promise.resolve(false)
        : sk.api(method, path, json, signal),
  );

  // In a chartplotter's split screen. Any other page may frame this one
  // too: it never answers, and the display works as it does on its own.
  if (window.parent !== window) {
    connectExtension()
      .then((client) =>
        followLook(client, (night, scheme) => {
          hostNight = night;
          hostScheme = scheme;
          theme();
        }),
      )
      .catch(() => undefined);
  }

  // A renderer that cannot dash out a lost reading may show old values as
  // if live, so the page says so for as long as it runs.
  if (!renderer.canClear) {
    rendererNote =
      "This renderer cannot show a lost reading as a dash: update it";
    showNotes();
  }

  // A display is where alarms are seen, so it pops them over the layout. A
  // chart tile does not: the chartplotter has its own.
  renderer.setAlerts(true);

  // A second screen at the helm can open on its own page: ?screen=<id>.
  // A new layout starts on its first screen, so the choice is made again.
  const screen = new URLSearchParams(location.search).get("screen");

  // Two pushes close together can answer out of order; only the newest
  // request may replace the layout.
  let generation = 0;
  // The screen last chosen over Signal K for this layout. It outranks the
  // page's ?screen= when the layout is fetched again (a reconnect), and goes
  // when a new layout arrives, which starts on its first screen.
  let remote: string | null = null;
  const show = async (): Promise<void> => {
    const mine = ++generation;
    const layout = await json<Layout>(
      `${PLUGIN}/displays/${encodeURIComponent(display.id)}/layout`,
    );
    if (mine !== generation) return;
    const err = renderer.apply(layout);
    if (err) {
      say(`Layout not shown: ${err}`);
      return;
    }
    sk.follow(boundPaths(layout));
    if (remote !== null) {
      renderer.selectScreen(remote);
    } else if (screen) {
      // Only this layout's warning is cleared.
      const note = `Screen "${screen}" not shown`;
      if (!renderer.selectScreen(screen)) say(note);
      else if (otherNote === note) say(null);
    }
  };
  await show();

  // A layout pushed from the designer replaces this one at once.
  const events = new EventSource(
    `${PLUGIN}/displays/${encodeURIComponent(display.id)}/events`,
  );
  const reload = (): void => {
    show().catch((err: unknown) => say((err as Error).message));
  };
  events.addEventListener("layout", () => {
    remote = null;
    reload();
  });
  // A screen chosen over Signal K (displays.<id>.screen or a scene).
  events.addEventListener("screen", (ev: MessageEvent<string>) => {
    try {
      const { id } = JSON.parse(ev.data) as { id?: unknown };
      if (typeof id === "string") {
        remote = id;
        renderer.selectScreen(id);
      }
    } catch {
      // A malformed event changes nothing.
    }
  });
  // The displays were set up anew: this one may be gone, resized or
  // following another.
  events.addEventListener("settings", () => location.reload());
  // A push or a save made before the stream opened, or while it was down,
  // sent no event here. Size and switching are fixed when the page starts,
  // so a change to them needs a fresh start; the layout is fetched anew.
  const recheck = async (): Promise<void> => {
    const { displays } = await json<{ displays: DisplayInfo[] }>(
      `${PLUGIN}/displays`,
    );
    const now = displays.find((d) => d.id === display.id);
    if (
      !now ||
      now.w !== display.w ||
      now.h !== display.h ||
      now.readOnly !== display.readOnly
    ) {
      location.reload();
      return;
    }
    document.title = `${now.name} · espOS HMI`;
    await show();
  };
  events.addEventListener("open", () => {
    // A layout event may have been missed while the stream was down; the
    // server sends the screen still chosen right after this.
    remote = null;
    recheck().catch((err: unknown) => say((err as Error).message));
  });

  // A values-only display still turns pages; the renderer keeps its widgets
  // from taking input. A bundle that cannot do that gets no touch at all.
  const touch =
    renderer.interactive && (!display.readOnly || renderer.setReadOnly(true));
  if (touch) {
    const send = (ev: PointerEvent, pressed: boolean): void => {
      const p = toDisplay(box, display.w, display.h, ev.clientX, ev.clientY);
      if (p) renderer.pointer(p.x, p.y, pressed);
      else if (!pressed) renderer.pointer(0, 0, false);
    };
    canvas.addEventListener("pointerdown", (ev) => {
      canvas.setPointerCapture(ev.pointerId);
      send(ev, true);
    });
    canvas.addEventListener("pointermove", (ev) => {
      if (ev.buttons !== 0) send(ev, true);
    });
    canvas.addEventListener("pointerup", (ev) => send(ev, false));
    canvas.addEventListener("pointercancel", (ev) => send(ev, false));
  }

  // A helm screen should not go dark while the page is open.
  const keepAwake = async (): Promise<void> => {
    if (document.visibilityState !== "visible") return;
    try {
      await navigator.wakeLock?.request("screen");
    } catch {
      // Refused (battery saver, no permission): the screen may sleep.
    }
  };
  document.addEventListener("visibilitychange", () => void keepAwake());
  void keepAwake();
}

const start = new URLSearchParams(location.search).has("settings")
  ? runSettings(settingsRoot)
  : run();
start.catch((err: unknown) => say((err as Error).message));
