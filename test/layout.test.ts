import { describe, expect, it } from "vitest";

import {
  boundPaths,
  valueUpdates,
  checkLayout,
  fieldValues,
  fixedPaths,
  MAX_LAYOUT_BYTES,
} from "../src/layout.js";

const ok = {
  schema: 1,
  name: "Helm",
  screens: [
    {
      id: "main",
      widgets: [
        { type: "toggle", id: "a", bind: "electrical.switches.bank.1.state" },
        { type: "label", id: "b", bind: "@clock" },
        {
          type: "bargroup",
          id: "c",
          bars: [
            { bind: "tanks.fuel.0.currentLevel" },
            { bind: "@local" },
            { bind: 5 },
            null,
          ],
        },
      ],
    },
  ],
};

describe("checkLayout", () => {
  it("takes a well-formed layout and counts its widgets", () => {
    const r = checkLayout(ok);
    expect(r.ok && r.widgets).toBe(3);
  });

  it.each([
    [null, "layout must be a JSON object"],
    [[], "layout must be a JSON object"],
    [{ ...ok, schema: 2 }, "unsupported schema 2 (want 1)"],
    [{ ...ok, name: 3 }, "name missing"],
    [{ ...ok, screens: [] }, "no screens"],
    [
      {
        ...ok,
        screens: [
          { id: "a", widgets: [] },
          { id: "a", widgets: [] },
        ],
      },
      "duplicate screen id: a",
    ],
    [{ ...ok, screens: [{ id: "a" }] }, "screen a has no widgets"],
  ])("refuses %j", (body, err) => {
    expect(checkLayout(body)).toEqual({ ok: false, err });
  });

  it("refuses a layout over the panel's size cap", () => {
    const big = { ...ok, name: "x".repeat(MAX_LAYOUT_BYTES) };
    expect(checkLayout(big)).toEqual({ ok: false, err: "layout too large" });
  });
});

describe("boundPaths", () => {
  it("lists Signal K binds, sub-bars included, and skips local sources", () => {
    const r = checkLayout(ok);
    if (!r.ok) throw new Error(r.err);
    expect(boundPaths(r.layout).sort()).toEqual([
      "electrical.switches.bank.1.state",
      "tanks.fuel.0.currentLevel",
    ]);
  });

  it("subscribes no empty bind", () => {
    const r = checkLayout({
      schema: 1,
      name: "Empty",
      screens: [
        {
          id: "s",
          widgets: [{ type: "position", id: "p", bind: "" }],
        },
      ],
    });
    if (!r.ok) throw new Error(r.err);
    expect(boundPaths(r.layout)).toEqual(["navigation.position"]);
  });
});

describe("boundPaths of the level widgets", () => {
  it("lists their second paths", () => {
    const r = checkLayout({
      schema: 1,
      name: "Levels",
      screens: [
        {
          id: "s",
          widgets: [
            {
              type: "tank",
              id: "t",
              bind: "tanks.fuel.0.currentLevel",
              capacity_bind: "tanks.fuel.0.capacity",
            },
            {
              type: "battery",
              id: "b",
              bind: "electrical.batteries.house.capacity.stateOfCharge",
              voltage_bind: "electrical.batteries.house.voltage",
              current_bind: "",
            },
            {
              type: "trend",
              id: "d",
              bind: "environment.wind.directionTrue",
              bind2: "environment.wind.speedTrue",
            },
          ],
        },
      ],
    });
    if (!r.ok) throw new Error(r.err);
    expect(boundPaths(r.layout).sort()).toEqual([
      "electrical.batteries.house.capacity.stateOfCharge",
      "electrical.batteries.house.voltage",
      "environment.wind.directionTrue",
      "environment.wind.speedTrue",
      "tanks.fuel.0.capacity",
      "tanks.fuel.0.currentLevel",
    ]);
  });
});

describe("checkLayout widgets", () => {
  it("refuses a widget without type and id", () => {
    expect(
      checkLayout({ ...ok, screens: [{ id: "m", widgets: [null] }] }),
    ).toEqual({ ok: false, err: "screen m: widget needs type and id" });
    expect(
      checkLayout({
        ...ok,
        screens: [{ id: "m", widgets: [{ type: "label" }] }],
      }).ok,
    ).toBe(false);
  });
});

describe("boundPaths of the sailing instruments", () => {
  it("lists the paths each one reads with its options", () => {
    const r = checkLayout({
      schema: 1,
      name: "Sail",
      screens: [
        {
          id: "s",
          widgets: [
            { type: "wind", id: "w", true_wind: false, target_angle: true },
            { type: "compass", id: "c", heading_ref: "true", markers: ["cog"] },
            { type: "heel", id: "h" },
            { type: "rudder", id: "r" },
          ],
        },
      ],
    });
    if (!r.ok) throw new Error(r.err);
    expect(boundPaths(r.layout).sort()).toEqual([
      "environment.wind.angleApparent",
      "environment.wind.angleTrueWater",
      "environment.wind.speedApparent",
      "navigation.attitude",
      "navigation.courseOverGroundTrue",
      "navigation.headingTrue",
      "performance.targetAngle",
      "steering.rudderAngle",
    ]);
  });

  it("reads the default compass markers and the true wind", () => {
    expect(fixedPaths({ type: "compass", id: "c" })).toEqual([
      "navigation.headingMagnetic",
      "navigation.courseOverGroundMagnetic",
      "navigation.course.calcValues.bearingMagnetic",
    ]);
    expect(fixedPaths({ type: "wind", id: "w" })).toEqual([
      "environment.wind.angleApparent",
      "environment.wind.speedApparent",
      "environment.wind.angleTrueWater",
      "environment.wind.speedTrue",
    ]);
  });

  it("reads the autopilot and the heading tape's markers", () => {
    const ap = [
      "steering.autopilot.target",
      "steering.autopilot.mode",
      "steering.autopilot.engaged",
      "steering.autopilot.state",
    ];
    expect(fixedPaths({ type: "autopilot", id: "a" })).toEqual([
      "steering.autopilot.state",
      "steering.autopilot.mode",
      "steering.autopilot.target",
      "steering.autopilot.engaged",
      "navigation.headingMagnetic",
      "steering.autopilot.availableActions",
      "steering.rudderAngle",
      "environment.wind.angleApparent",
      "navigation.course.calcValues.bearingMagnetic",
      "navigation.course.calcValues.distance",
      "navigation.course.calcValues.crossTrackError",
      "navigation.course.calcValues.timeToGo",
      "navigation.course.activeRoute",
      "steering.autopilot.target.headingMagnetic",
      "steering.autopilot.target.headingTrue",
      "navigation.magneticVariation",
    ]);
    expect(
      fixedPaths({ type: "autopilot", id: "a", heading_ref: "true" }),
    ).toContain("navigation.course.calcValues.bearingTrue");
    expect(
      fixedPaths({ type: "autopilot", id: "a", tack: false }),
    ).not.toContain("steering.autopilot.availableActions");
    expect(fixedPaths({ type: "heading_tape", id: "t" })).toEqual([
      "navigation.headingMagnetic",
      "navigation.courseOverGroundMagnetic",
      "navigation.course.calcValues.bearingMagnetic",
      ...ap,
      "steering.autopilot.target.headingMagnetic",
      "steering.autopilot.target.headingTrue",
      "navigation.magneticVariation",
    ]);
    expect(
      fixedPaths({
        type: "heading_tape",
        id: "t",
        heading_ref: "true",
        markers: ["wind"],
      }),
    ).toEqual(["navigation.headingTrue", "environment.wind.directionTrue"]);
  });

  it("reads the attitude for the horizon and a position for position", () => {
    expect(fixedPaths({ type: "horizon", id: "h" })).toEqual([
      "navigation.attitude",
    ]);
    expect(fixedPaths({ type: "position", id: "p" })).toEqual([
      "navigation.position",
    ]);
    expect(
      fixedPaths({
        type: "position",
        id: "p",
        bind: "navigation.course.nextPoint.position",
      }),
    ).toEqual(["navigation.course.nextPoint.position"]);
    expect(fixedPaths({ type: "position", id: "p", bind: "@clock" })).toEqual(
      [],
    );
  });

  it("reads the own vessel for the chart", () => {
    expect(fixedPaths({ type: "chart", id: "c" })).toEqual([
      "navigation.position",
      "navigation.courseOverGroundTrue",
      "navigation.speedOverGround",
      "navigation.headingTrue",
    ]);
  });
});

describe("fieldValues", () => {
  it("keys the numeric members of an object as path#field", () => {
    expect(
      fieldValues("navigation.attitude", {
        roll: 0.1,
        pitch: -0.02,
        yaw: null,
      }),
    ).toEqual([
      ["navigation.attitude#roll", 0.1],
      ["navigation.attitude#pitch", -0.02],
    ]);
  });

  it("ignores scalars, arrays and null", () => {
    expect(fieldValues("a", 1)).toEqual([]);
    expect(fieldValues("a", [1, 2])).toEqual([]);
    expect(fieldValues("a", null)).toEqual([]);
  });
});

describe("valueUpdates", () => {
  const fed = new Set([
    "navigation.attitude#roll",
    "navigation.attitude#pitch",
  ]);

  it("sets a scalar under its path", () => {
    expect(valueUpdates("a.b", 2, fed)).toEqual([["a.b", 2]]);
    expect(valueUpdates("a.b", "x", fed)).toEqual([["a.b", "x"]]);
  });

  it("sets an array as its JSON text", () => {
    expect(
      valueUpdates("steering.autopilot.availableActions", ["tack"], fed),
    ).toEqual([["steering.autopilot.availableActions", '["tack"]']]);
  });

  it("clears an object's fed fields with a null", () => {
    expect(valueUpdates("navigation.attitude", null, fed)).toEqual([
      ["navigation.attitude", null],
      ["navigation.attitude#roll", null],
      ["navigation.attitude#pitch", null],
    ]);
  });

  it("clears a field that is no number any more", () => {
    expect(
      valueUpdates("navigation.attitude", { roll: null, pitch: 0.1 }, fed),
    ).toEqual([
      ["navigation.attitude#pitch", 0.1],
      ["navigation.attitude#roll", null],
    ]);
  });
});
