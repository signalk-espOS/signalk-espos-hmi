import type { ExtensionClient } from "signalk-plotterext-bus/extension";
import { describe, expect, it } from "vitest";

import { colorScheme, followLook, hostTheme } from "../webapp/src/host.js";

describe("colorScheme", () => {
  it("takes light and dark, and nothing else", () => {
    expect(colorScheme({ colorScheme: "dark" })).toBe("dark");
    expect(colorScheme({ colorScheme: "light" })).toBe("light");
    expect(colorScheme({ colorScheme: "sepia" })).toBeNull();
    expect(colorScheme(null)).toBeNull();
  });
});

describe("hostTheme", () => {
  it("puts night before the chartplotter's theme", () => {
    expect(hostTheme(true, "light")).toBe("night");
    expect(hostTheme(false, "light")).toBe("day");
    expect(hostTheme(false, "dark")).toBe("dark");
    expect(hostTheme(false, null)).toBe("auto");
  });
});

describe("followLook", () => {
  type Handler = (name: string, params: unknown) => void;

  function host(capabilities: string[]): {
    client: ExtensionClient;
    emit: Handler;
  } {
    const handlers = new Map<string, Handler>();
    const client = {
      hasCapability: (c: string) => capabilities.includes(c),
      subscribe: (names: string[], fn: Handler) => {
        for (const n of names) handlers.set(n, fn);
        return Promise.resolve(() => Promise.resolve());
      },
      nightMode: { get: () => Promise.resolve({ enabled: false }) },
      display: { get: () => Promise.resolve({ colorScheme: "light" }) },
    } as unknown as ExtensionClient;
    return { client, emit: (n, p) => handlers.get(n)?.(n, p) };
  }

  const looks = (): {
    last: () => unknown;
    onLook: (night: boolean | null, scheme: unknown) => void;
  } => {
    const seen: unknown[] = [];
    return {
      last: () => seen.at(-1),
      onLook: (night, scheme) => seen.push([night, scheme]),
    };
  };

  it("reports the look now and on every change", async () => {
    const { last, onLook } = looks();
    const { client, emit } = host(["nightMode", "display"]);
    await followLook(client, onLook);
    expect(last()).toEqual([false, "light"]);
    emit("nightMode.changed", { enabled: true });
    expect(last()).toEqual([true, "light"]);
    emit("display.changed", { colorScheme: "dark" });
    expect(last()).toEqual([true, "dark"]);
  });

  it("leaves night to the page when the host has none", async () => {
    const { last, onLook } = looks();
    await followLook(host(["display"]).client, onLook);
    expect(last()).toEqual([null, "light"]);
  });

  it("follows one when the host fails to answer the other", async () => {
    const { last, onLook } = looks();
    const { client } = host(["nightMode", "display"]);
    client.nightMode.get = () => Promise.reject(new Error("timeout"));
    await followLook(client, onLook);
    expect(last()).toEqual([null, "light"]);
  });
});
