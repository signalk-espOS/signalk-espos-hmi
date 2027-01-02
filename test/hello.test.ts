import { describe, expect, it } from "vitest";

import { buildHello, TAB_ICONS, WIDGET_CATALOG } from "../src/hello.js";

describe("buildHello", () => {
  const hello = buildHello(
    { id: "helm", name: "Helm", resolution: "1280x800", readOnly: true },
    "0.1.0",
    "Mine",
    "stored",
  );

  it("describes the display like a panel's /hello", () => {
    expect(hello.schema).toBe(1);
    expect(hello.display).toMatchObject({ w: 1280, h: 800 });
    expect(hello.read_only).toBe(true);
    expect(hello.layout_source).toBe("stored");
  });

  it("takes a layout's stale_s", () => {
    expect(hello.display.stale_s).toBe(true);
  });

  it("sets no panel's subscription limit", () => {
    expect(hello.display.subscriptions).toBeGreaterThanOrEqual(1000);
  });

  it("ends the firmware string with the version", () => {
    expect(hello.firmware).toMatch(/0\.1\.0$/);
  });

  it("offers the helm widgets and history on tap", () => {
    expect(WIDGET_CATALOG).toHaveProperty("autopilot");
    expect(WIDGET_CATALOG).toHaveProperty("heading_tape");
    expect(WIDGET_CATALOG.chart?.fields).toEqual(
      expect.arrayContaining(["chart", "zoom", "ais", "ais_range"]),
    );
    for (const kind of ["value", "arc", "bar"]) {
      expect(WIDGET_CATALOG[kind]?.fields).toContain("history_s");
    }
  });

  it("offers the small instruments and controls", () => {
    for (const kind of ["position", "clock", "horizon", "select", "timer"]) {
      expect(WIDGET_CATALOG).toHaveProperty(kind);
    }
    expect(WIDGET_CATALOG.select?.fields).toContain("options");
    expect(WIDGET_CATALOG.alert?.fields).toContain("bind");
  });

  it("offers no kind that needs a panel's hardware", () => {
    for (const kind of ["voice", "speaker", "mic", "volume", "stream"]) {
      expect(WIDGET_CATALOG).not.toHaveProperty(kind);
    }
  });

  it("lists the tab icons and label modes the renderer draws", () => {
    expect(hello.display.tab_icons).toEqual([...TAB_ICONS]);
    expect(hello.display.tab_icons).toEqual(
      expect.arrayContaining(["engine", "tank", "anchor"]),
    );
    expect(new Set(TAB_ICONS).size).toBe(TAB_ICONS.length);
    expect(hello.display.tab_strip_labels).toEqual(["below", "none"]);
  });
});
