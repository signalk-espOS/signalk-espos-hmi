import { describe, expect, it, vi } from "vitest";

import { Renderer } from "../webapp/src/wasm.js";

// Only what setValue touches; strings live in a table keyed by pointer.
const fakeModule = (withNull: boolean) => {
  const strings = new Map<number, string>();
  let next = 1;
  const calls: Array<[string, string, unknown?]> = [];
  const mod = {
    lengthBytesUTF8: (s: string) => s.length,
    _malloc: () => next++,
    _free: (p: number) => strings.delete(p),
    stringToUTF8: (s: string, p: number) => strings.set(p, s),
    _jlp_set_value_float: (p: number, v: number) =>
      calls.push(["float", strings.get(p) ?? "", v]),
    _jlp_set_value_int: (p: number, v: number) =>
      calls.push(["int", strings.get(p) ?? "", v]),
    _jlp_set_value_bool: (p: number, v: number) =>
      calls.push(["bool", strings.get(p) ?? "", v]),
    ...(withNull
      ? {
          _jlp_set_value_null: (p: number) =>
            calls.push(["null", strings.get(p) ?? ""]),
        }
      : {}),
  };
  // The constructor is private to keep pages on Renderer.load.
  const renderer = Reflect.construct(
    Renderer as unknown as new (m: unknown) => Renderer,
    [mod],
  );
  return { renderer, calls };
};

describe("Renderer.setValue", () => {
  it("clears a numeric reading through the null setter only", () => {
    const { renderer, calls } = fakeModule(true);
    expect(renderer.canClear).toBe(true);
    renderer.setValue("environment.depth.belowKeel", 4.2);
    renderer.setValue("environment.depth.belowKeel", null);
    expect(calls).toEqual([
      ["float", "environment.depth.belowKeel", 4.2],
      ["int", "environment.depth.belowKeel", 4],
      ["null", "environment.depth.belowKeel"],
    ]);
  });

  it("leaves the reading and warns once on a renderer that cannot clear", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { renderer, calls } = fakeModule(false);
    expect(renderer.canClear).toBe(false);
    renderer.setValue("navigation.speedOverGround", null);
    renderer.setValue("navigation.speedOverGround", null);
    expect(calls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
