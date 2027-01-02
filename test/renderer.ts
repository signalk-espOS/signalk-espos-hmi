// Checks the staged renderer (npm run test:renderer, after copy-wasm.sh)
// in a real browser: a reading that is lost goes back to the dash a tile
// shows before its first value, both on a null and after a layout's
// stale_s, and the tile beside it keeps its value. LVGL draws to a canvas
// with no text to read, so the check compares the tile's pixels with
// themselves: before any value, with one, and after it is gone. An on/off
// tile (a toggle, a lamp: whole-number values in the renderer) greys out
// on a null, as before its first value; the autopilot keeps its engaged
// state, which its state and mode qualify.
//
// Node runs this file directly (type stripping): erasable TypeScript only.
// CHROMIUM_PATH picks a browser other than the one Playwright installed.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "playwright";

interface Jlp {
  run(layout: unknown): string;
  float(path: string, v: number): void;
  int(path: string, v: number): void;
  bool(path: string, v: boolean): void;
  str(path: string, v: string): void;
  nul(path: string): void;
}

const WASM_DIR = join(import.meta.dirname, "..", "webapp", "public", "wasm");
const W = 480;
const H = 300;

const PAGE = `<!DOCTYPE html><html><body style="margin:0;background:#000">
<canvas id="c" width="${W}" height="${H}"></canvas>
<script type="module">
import factory from "./jlp_wasm.js";
const canvas = document.getElementById("c");
const mod = await factory({ canvas, keyEventTarget: canvas,
  mouseEventTarget: canvas, print() {}, printErr() {},
  jlpPut() {}, jlpAck() {}, jlpTile: async () => {}, jlpTargets() {} });
const str = (s, fn) => { const n = mod.lengthBytesUTF8(s) + 1;
  const p = mod._malloc(n); mod.stringToUTF8(s, p, n);
  try { return fn(p); } finally { mod._free(p); } };
mod._jlp_init(${W}, ${H});
window.jlp = {
  run: (l) => str(JSON.stringify(l), (p) => mod.UTF8ToString(mod._jlp_run_layout(p))),
  float: (path, v) => str(path, (p) => mod._jlp_set_value_float(p, v)),
  int: (path, v) => str(path, (p) => mod._jlp_set_value_int(p, v)),
  bool: (path, v) => str(path, (p) => mod._jlp_set_value_bool(p, v ? 1 : 0)),
  str: (path, v) => str(path, (p) => str(v, (t) => mod._jlp_set_value_string(p, t))),
  nul: (path) => str(path, (p) => mod._jlp_set_value_null(p)),
};
window.ready = true;
</script></body></html>`;

function fail(message: string): never {
  console.error(`::error::${message}`);
  process.exit(1);
}

const tile = (id: string, bind: string, x: number): object => ({
  type: "value",
  id,
  label: "T",
  bind,
  display: { unit: " kn", scale: 1, decimals: 1, font_size: 48 },
  x,
  y: 10,
  w: 220,
  h: 140,
});
// Without stale_s for the null, so no reading ages out meanwhile.
const layout = (staleS?: number): object => ({
  schema: 1,
  name: "renderer check",
  ...(staleS ? { stale_s: staleS } : {}),
  screens: [
    {
      id: "s",
      title: "S",
      widgets: [
        tile("a", "test.a", 10),
        tile("b", "test.b", 250),
        {
          type: "toggle",
          id: "c",
          label: "T",
          bind: "test.c",
          x: 10,
          y: 160,
          w: 220,
          h: 120,
        },
      ],
    },
  ],
});

// The other whole-number bindings in the firmware: a lamp on a value path
// and the autopilot's engaged state (the heading tape's autopilot marker
// reads the same subject as the autopilot widget).
const onOffLayout = {
  schema: 1,
  name: "renderer check, on/off",
  screens: [
    {
      id: "s",
      title: "S",
      widgets: [
        {
          type: "lamp",
          id: "l",
          label: "L",
          bind: "test.d",
          x: 10,
          y: 10,
          w: 140,
          h: 120,
        },
        { type: "autopilot", id: "p", x: 155, y: 10, w: 320, h: 280 },
      ],
    },
  ],
};

// A tile's pixels once two frames in a row agree, so a frame caught
// mid-draw is not taken for the result.
async function shot(
  page: Page,
  x: number,
  y = 10,
  width = 220,
  height = 120,
): Promise<string> {
  let last = "";
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150);
    const now = (
      await page.screenshot({ clip: { x, y, width, height } })
    ).toString("base64");
    if (now === last) return now;
    last = now;
  }
  fail(`the tile at x=${x} never stopped changing`);
}

const server = createServer((req, res) => {
  const name = basename(req.url ?? "/");
  if (name === "" || req.url === "/") {
    res.setHeader("content-type", "text/html");
    res.end(PAGE);
    return;
  }
  readFile(join(WASM_DIR, name)).then(
    (body) => {
      res.setHeader(
        "content-type",
        name.endsWith(".js") ? "text/javascript" : "application/wasm",
      );
      res.end(body);
    },
    () => {
      res.statusCode = 404;
      res.end();
    },
  );
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const { port } = server.address() as AddressInfo;

const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
  args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  page.on("pageerror", (e) => fail(`page error: ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => "ready" in globalThis, null, {
    timeout: 30000,
  });
  const run = async (l: object): Promise<void> => {
    const err = await page.evaluate(
      (x) => (globalThis as unknown as { jlp: Jlp }).jlp.run(x),
      l,
    );
    if (err !== "") fail(`layout refused: ${err}`);
  };
  const set = (path: string, v: number | null, int = false): Promise<void> =>
    page.evaluate(
      ([p, x, whole]) => {
        const j = (globalThis as unknown as { jlp: Jlp }).jlp;
        if (x === null) j.nul(p);
        else if (whole) j.int(p, x);
        else j.float(p, x);
      },
      [path, v, int] as const,
    );

  await run(layout());
  const emptyA = await shot(page, 10);
  const emptyB = await shot(page, 250);
  await set("test.a", 6.4);
  await set("test.b", 6.4);
  const shownA = await shot(page, 10);
  const shownB = await shot(page, 250);
  if (shownA === emptyA || shownB === emptyB)
    fail("a value did not change its tile");
  await set("test.a", null);
  if ((await shot(page, 10)) !== emptyA)
    fail("a null did not bring the tile back to its dash");
  if ((await shot(page, 250)) !== shownB)
    fail("a null for one path changed the tile beside it");

  const off = await shot(page, 10, 160);
  await set("test.c", 1, true);
  const on = await shot(page, 10, 160);
  if (on === off) fail("switching a toggle on did not change it");
  await set("test.c", null);
  if ((await shot(page, 10, 160)) !== off)
    fail("a null did not grey a toggle out as before its first value");

  await run(onOffLayout);
  const lampOff = await shot(page, 10, 10, 140, 120);
  await set("test.d", 1, true);
  const lampOn = await shot(page, 10, 10, 140, 120);
  if (lampOn === lampOff) fail("switching a lamp on did not change it");
  await set("test.d", null);
  if ((await shot(page, 10, 10, 140, 120)) !== lampOff)
    fail("a null did not grey a lamp out as before its first value");
  // a state the widget reads neither way, so only engaged decides
  await page.evaluate(() => {
    const j = (globalThis as unknown as { jlp: Jlp }).jlp;
    j.str("steering.autopilot.mode", "compass");
    j.str("steering.autopilot.state", "ready");
    j.bool("steering.autopilot.engaged", false);
  });
  const standby = await shot(page, 155, 10, 320, 280);
  await page.evaluate(() => {
    const j = (globalThis as unknown as { jlp: Jlp }).jlp;
    j.bool("steering.autopilot.engaged", true);
  });
  const engaged = await shot(page, 155, 10, 320, 280);
  if (engaged === standby)
    fail("engaging the autopilot did not change its widget");
  await set("steering.autopilot.engaged", null);
  if ((await shot(page, 155, 10, 320, 280)) !== engaged)
    fail("a null changed the autopilot's engaged state; it should keep it");

  // a new layout with stale_s 2 s; the subjects keep their values
  await run(layout(2));
  await set("test.b", 7.5);
  const fresh = await shot(page, 250);
  if (fresh === emptyB) fail("a value did not change its tile");
  await page.waitForTimeout(3500);
  if ((await shot(page, 250)) !== emptyB)
    fail("a value older than stale_s still shows");
  console.log(
    "renderer check: null and stale_s bring a tile back to its dash; a null greys a toggle and a lamp out; the autopilot keeps its engaged state",
  );
} finally {
  await browser.close();
  server.close();
}
