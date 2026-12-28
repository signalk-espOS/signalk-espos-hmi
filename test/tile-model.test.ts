import { describe, expect, it } from "vitest";

import type { Layout } from "../src/layout.js";
import {
  fitTile,
  notificationRows,
  parseTileConfig,
  tileView,
  toLayout,
} from "../webapp/src/tile-model.js";

const layout: Layout = {
  schema: 1,
  name: "Helm",
  status_overlay: true,
  screens: [
    {
      id: "main",
      widgets: [{ type: "label", id: "t", x: 0, y: 0, w: 100, h: 40 }],
    },
    {
      id: "chart",
      title: "Chart",
      widgets: [
        { type: "arc", id: "wind", bind: "a", x: 400, y: 300, w: 200, h: 200 },
        { type: "value", id: "sog", bind: "b", x: 620, y: 300 },
      ],
    },
    { id: "empty", widgets: [] },
  ],
};

describe("tileView", () => {
  it("cuts a screen to its widgets and moves them to the origin", () => {
    const v = tileView(layout, "chart");
    expect(v?.w).toBe(340); // 620 + the default width 120 - 400
    expect(v?.h).toBe(200);
    expect(v?.layout.screens).toHaveLength(1);
    expect(v?.layout.status_overlay).toBe(false);
    expect(v?.screen.widgets.map((w) => [w.x, w.y])).toEqual([
      [0, 0],
      [220, 0],
    ]);
  });

  it("falls back to the first screen and refuses an empty one", () => {
    expect(tileView(layout, "gone")?.screen.id).toBe("main");
    expect(tileView(layout, "")?.screen.id).toBe("main");
    expect(tileView(layout, "empty")).toBeNull();
  });

  it("leaves the stored layout alone", () => {
    tileView(layout, "chart");
    expect(layout.screens[1]?.widgets[0]?.x).toBe(400);
    expect(layout.status_overlay).toBe(true);
  });
});

describe("fitTile", () => {
  it("draws at the screen's density when the renderer can scale", () => {
    // A 200 x 200 tile in a 100 x 100 frame on a Retina screen: half the
    // size, twice the pixels, so one renderer pixel per screen pixel.
    const f = fitTile(200, 200, 100, 100, 2, true);
    expect(f).toMatchObject({ width: 100, height: 100, renderScale: 1 });
    const big = fitTile(100, 100, 200, 200, 2, true);
    expect(big.renderScale).toBe(4);
    expect([big.pixelW, big.pixelH]).toEqual([400, 400]);
  });

  it("keeps layout size when the renderer cannot scale", () => {
    const f = fitTile(100, 50, 300, 300, 2, false);
    expect(f).toMatchObject({
      renderScale: 1,
      pixelW: 100,
      pixelH: 50,
      width: 300,
      height: 150,
      top: 75,
    });
  });

  it("rounds the scale to quarter steps", () => {
    expect(fitTile(100, 100, 113, 113, 1, true).renderScale).toBe(1.25);
    expect(fitTile(100, 100, 113, 113, Number.NaN, true).renderScale).toBe(
      1.25,
    );
  });
});

describe("fitTile limits", () => {
  it("keeps the factor within what the renderer takes", () => {
    expect(fitTile(120, 60, 1200, 600, 2, true).renderScale).toBe(8);
  });
});

describe("notificationRows", () => {
  it("lists raised notifications by their path", () => {
    const rows = notificationRows({
      engine: {
        overTemperature: {
          value: { state: "alarm", message: "Engine hot" },
          timestamp: "t",
        },
        oilPressure: { value: { state: "normal", message: "" } },
      },
      mob: { value: { state: "emergency" }, meta: { a: 1 } },
    });
    expect(rows).toEqual([
      { path: "engine.overTemperature", state: "alarm", message: "Engine hot" },
      { path: "mob", state: "emergency", message: "" },
    ]);
  });
});

describe("toLayout", () => {
  it("maps the frame to layout pixels", () => {
    const f = fitTile(200, 100, 100, 100, 1, true);
    expect(toLayout(f, 200, 100, 50, 50)).toEqual({ x: 100, y: 50 });
    expect(toLayout(f, 200, 100, 50, 10)).toBeNull();
  });
});

describe("parseTileConfig", () => {
  it("reads what the host stored and defaults the rest", () => {
    expect(parseTileConfig({})).toEqual({
      display: "",
      screen: "",
      interactive: false,
      solid: false,
    });
    const stored = {
      display: "helm",
      screen: "x",
      interactive: true,
      solid: true,
    };
    expect(parseTileConfig(stored)).toEqual(stored);
  });
});
