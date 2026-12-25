import { describe, expect, it } from "vitest";

import { panelScreens, pickScreen, sharedNames } from "../src/screens.js";

describe("pickScreen", () => {
  const ids = ["nav", "engine", "anchor"];

  it("takes a screen id", () => {
    expect(pickScreen(ids, "nav", "anchor")).toBe("anchor");
  });

  it("steps with next and prev, wrapping round", () => {
    expect(pickScreen(ids, "anchor", "next")).toBe("nav");
    expect(pickScreen(ids, "nav", "prev")).toBe("anchor");
    expect(pickScreen(ids, "nav", "next")).toBe("engine");
  });

  it("starts from the first screen when none was chosen", () => {
    expect(pickScreen(ids, undefined, "next")).toBe("nav");
    expect(pickScreen(ids, "gone", "prev")).toBe("nav");
  });

  it("prefers a screen called next over the step", () => {
    expect(pickScreen(["a", "next"], "a", "next")).toBe("next");
  });

  it("refuses anything else", () => {
    expect(pickScreen(ids, "nav", "salon")).toBeNull();
    expect(pickScreen(ids, "nav", 2)).toBeNull();
    expect(pickScreen([], undefined, "next")).toBeNull();
  });
});

describe("panelScreens", () => {
  it("lists other displays with their screens, not our own", () => {
    const tree = {
      helm: { screens: { value: ["nav"] } },
      "espos-cockpit-1a2b": {
        screen: { value: "nav" },
        screens: { value: ["nav", "anchor", 3] },
      },
      scene: { value: "anchor" },
      broken: { screens: { value: "nav" } },
    };
    expect(panelScreens(tree, new Set(["helm"]))).toEqual([
      { id: "espos-cockpit-1a2b", screens: ["nav", "anchor"] },
    ]);
  });

  it("copes with no displays", () => {
    expect(panelScreens(undefined, new Set())).toEqual([]);
  });
});

describe("sharedNames", () => {
  it("names a display whose screens another source writes too", () => {
    const tree = {
      helm: {
        screens: {
          value: ["nav"],
          values: {
            "signalk-espos-hmi": { value: ["nav"] },
            "ws.helm": { value: ["nav", "anchor"] },
          },
        },
      },
      salon: { screens: { value: ["nav", "anchor"] } },
    };
    const own = new Set(["helm", "salon"]);
    const self = "signalk-espos-hmi";
    expect(sharedNames(tree, own, "anchor", self)).toEqual(["helm"]);
    expect(sharedNames(tree, own, "nav", self)).toEqual(["helm"]);
    expect(sharedNames(tree, own, "engine", self)).toEqual([]);
    expect(sharedNames(undefined, own, "nav", self)).toEqual([]);
  });

  it("goes by the panel's list, not this plugin's", () => {
    const tree = {
      helm: {
        screens: {
          values: {
            "signalk-espos-hmi": { value: ["anchor"] },
            "ws.helm": { value: ["nav"] },
          },
        },
      },
    };
    const own = new Set(["helm"]);
    const self = "signalk-espos-hmi";
    expect(sharedNames(tree, own, "anchor", self)).toEqual([]);
    expect(sharedNames(tree, own, "nav", self)).toEqual(["helm"]);
  });

  it("names a display only a panel writes", () => {
    const own = new Set(["helm"]);
    const self = "signalk-espos-hmi";
    const panel = {
      helm: { screens: { value: ["nav"], $source: "ws.helm" } },
    };
    const mine = {
      helm: { screens: { value: ["nav"], $source: self } },
    };
    expect(sharedNames(panel, own, "nav", self)).toEqual(["helm"]);
    expect(sharedNames(mine, own, "nav", self)).toEqual([]);
  });
});
