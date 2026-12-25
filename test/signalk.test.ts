import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkClient } from "../webapp/src/signalk.js";
import type { SkScalar } from "../webapp/src/wasm.js";

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(s: string): void {
    this.sent.push(s);
  }
  close(): void {
    this.onclose?.();
  }
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  deliver(values: Array<{ path: string; value: unknown }>): void {
    this.onmessage?.({ data: JSON.stringify({ updates: [{ values }] }) });
  }
}

describe("SkClient", () => {
  let seen: Array<[string, SkScalar]>;
  let client: SkClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("location", { protocol: "http:", host: "sk.local" });
    seen = [];
    client = new SkClient({
      onValue: (p, v) => seen.push([p, v]),
      onMeta: () => undefined,
      onNotifications: () => undefined,
      onMode: () => undefined,
      onConnection: () => undefined,
    });
    client.follow(["navigation.speedOverGround", "navigation.attitude"]);
    FakeSocket.last?.open();
    FakeSocket.last?.deliver([
      { path: "navigation.speedOverGround", value: 3.2 },
      { path: "navigation.attitude", value: { roll: 0.1, pitch: 0 } },
    ]);
    seen = [];
  });

  afterEach(() => {
    client.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the readings through a short drop", () => {
    FakeSocket.last?.close();
    vi.advanceTimersByTime(5000);
    FakeSocket.last?.open();
    FakeSocket.last?.deliver([
      { path: "navigation.speedOverGround", value: 3.2 },
      { path: "navigation.attitude", value: { roll: 0.1, pitch: 0 } },
    ]);
    vi.advanceTimersByTime(10000);
    expect(seen.every(([, v]) => v !== null)).toBe(true);
  });

  it("clears what a restarted server no longer sends", () => {
    FakeSocket.last?.close();
    vi.advanceTimersByTime(3000);
    FakeSocket.last?.open();
    FakeSocket.last?.deliver([
      { path: "navigation.speedOverGround", value: 3.4 },
    ]);
    vi.advanceTimersByTime(4000);
    expect(seen.filter(([, v]) => v === null)).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(
      seen
        .filter(([, v]) => v === null)
        .map(([k]) => k)
        .sort(),
    ).toEqual(["navigation.attitude#pitch", "navigation.attitude#roll"]);
  });

  it("clears an unsent reading through repeated short connections", () => {
    for (let i = 0; i < 3; i++) {
      FakeSocket.last?.close();
      vi.advanceTimersByTime(1000);
      FakeSocket.last?.open();
      FakeSocket.last?.deliver([
        { path: "navigation.speedOverGround", value: 3.4 },
      ]);
      vi.advanceTimersByTime(4000);
    }
    expect(
      seen
        .filter(([, v]) => v === null)
        .map(([k]) => k)
        .sort(),
    ).toEqual(["navigation.attitude#pitch", "navigation.attitude#roll"]);
  });

  it("clears every reading once the server stays away", () => {
    FakeSocket.last?.close();
    vi.advanceTimersByTime(10000);
    expect(seen.every(([, v]) => v === null)).toBe(true);
    expect(seen.map(([k]) => k).sort()).toEqual([
      "navigation.attitude#pitch",
      "navigation.attitude#roll",
      "navigation.speedOverGround",
    ]);
  });

  it("clears an object's fields when the server sets it to null", () => {
    FakeSocket.last?.deliver([{ path: "navigation.attitude", value: null }]);
    expect(seen.every(([, v]) => v === null)).toBe(true);
    expect(seen.map(([k]) => k).sort()).toEqual([
      "navigation.attitude",
      "navigation.attitude#pitch",
      "navigation.attitude#roll",
    ]);
  });

  it("clears a field the server sets to null, and only that one", () => {
    FakeSocket.last?.deliver([
      {
        path: "navigation.attitude",
        value: { roll: null, pitch: 0.2, yaw: null },
      },
    ]);
    expect(seen).toEqual([
      ["navigation.attitude#pitch", 0.2],
      ["navigation.attitude#roll", null],
    ]);
  });
});
