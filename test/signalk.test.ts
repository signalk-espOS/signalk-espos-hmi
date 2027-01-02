import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { endsSubscriptionsById, SkClient } from "../webapp/src/signalk.js";
import type { NotificationRow } from "../webapp/src/wasm.js";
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
  hello(version: string): void {
    this.onmessage?.({
      data: JSON.stringify({
        name: "signalk-server",
        version,
        self: "vessels.urn:mrn:signalk:uuid:0",
        roles: ["master", "main"],
      }),
    });
  }
  deliver(values: Array<{ path: string; value: unknown }>): void {
    this.onmessage?.({ data: JSON.stringify({ updates: [{ values }] }) });
  }
}

describe("SkClient", () => {
  let seen: Array<[string, SkScalar]>;
  let alarms: NotificationRow[][];
  let client: SkClient;
  let probes: number;
  let server: "up" | "gone" | "proxy";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("location", { protocol: "http:", host: "sk.local" });
    probes = 0;
    server = "up";
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        probes++;
        if (server === "up")
          return Promise.resolve(
            new Response('{"endpoints":{"v1":{"version":"2.0.0"}}}'),
          );
        if (server === "proxy")
          return Promise.resolve(
            new Response("<html>Bad Gateway</html>", { status: 502 }),
          );
        // a link that is gone: no answer until the probe gives up
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        });
      }),
    );
    seen = [];
    alarms = [];
    client = new SkClient({
      onValue: (p, v) => seen.push([p, v]),
      onMeta: () => undefined,
      onNotifications: (rows) => alarms.push(rows),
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

  it("keeps quiet readings while the server answers", async () => {
    await vi.advanceTimersByTimeAsync(35000);
    expect(probes).toBeGreaterThanOrEqual(3);
    expect(seen).toEqual([]);
  });

  it("asks nothing while messages come", async () => {
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      FakeSocket.last?.deliver([
        { path: "navigation.speedOverGround", value: 3.3 },
      ]);
    }
    expect(probes).toBe(0);
  });

  it("clears the readings when an open socket goes silent", async () => {
    const silent = FakeSocket.last;
    server = "gone";
    // 10 s quiet, 5 s unanswered probe: lost; then the 10 s cutoff
    await vi.advanceTimersByTimeAsync(15000);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(10000);
    // the silent socket was given up and a new one dialled
    expect(FakeSocket.last).not.toBe(silent);
    expect(seen).toContainEqual(["navigation.speedOverGround", null]);
    expect(seen.every(([, v]) => v === null)).toBe(true);
  });

  it("clears the readings when only a proxy in between answers", async () => {
    server = "proxy";
    await vi.advanceTimersByTimeAsync(25000);
    expect(seen).toContainEqual(["navigation.speedOverGround", null]);
  });

  it("drops a server check still out when stopped", async () => {
    server = "gone";
    await vi.advanceTimersByTimeAsync(10000);
    const fetchMock = vi.mocked(fetch);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    client.stop();
    expect(signal?.aborted).toBe(true);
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

  describe("changing the page", () => {
    const sent = (): unknown[] =>
      (FakeSocket.last?.sent ?? []).map((m) => JSON.parse(m) as unknown);
    const alarm = (): void =>
      FakeSocket.last?.deliver([
        {
          path: "notifications.engine.overTemperature",
          value: { state: "alarm", message: "Engine hot" },
        },
      ]);

    it("swaps only the page's paths on a server that ends them by id", () => {
      FakeSocket.last?.hello("2.39.0");
      alarm();
      alarms = [];
      if (FakeSocket.last) FakeSocket.last.sent = [];
      client.follow(["environment.depth.belowKeel"]);
      expect(sent()).toEqual([
        { unsubscribe: ["page-1"] },
        {
          context: "vessels.self",
          subscriptionId: "page-2",
          subscribe: [
            { path: "environment.depth.belowKeel", policy: "instant" },
          ],
        },
      ]);
      // the alarm stays, as the server does not send it again
      expect(alarms).toEqual([]);
    });

    it("ends everything on a server without ids", () => {
      FakeSocket.last?.hello("2.38.2");
      alarm();
      alarms = [];
      if (FakeSocket.last) FakeSocket.last.sent = [];
      client.follow(["environment.depth.belowKeel"]);
      expect(sent()).toEqual([
        { context: "*", unsubscribe: [{ path: "*" }] },
        {
          context: "vessels.self",
          subscribe: [
            { path: "notifications.*", policy: "instant" },
            { path: "environment.mode", policy: "instant" },
          ],
        },
        {
          context: "vessels.self",
          subscriptionId: "page-2",
          subscribe: [
            { path: "environment.depth.belowKeel", policy: "instant" },
          ],
        },
      ]);
      // the server sends the alarms again
      expect(alarms).toEqual([[]]);
    });

    it("ends everything until the hello has been read", () => {
      if (FakeSocket.last) FakeSocket.last.sent = [];
      client.follow(["environment.depth.belowKeel"]);
      expect(sent()[0]).toEqual({ context: "*", unsubscribe: [{ path: "*" }] });
    });

    it("forgets the server's ids when the socket reconnects", () => {
      FakeSocket.last?.hello("2.39.0");
      FakeSocket.last?.close();
      vi.advanceTimersByTime(1000);
      FakeSocket.last?.open();
      if (FakeSocket.last) FakeSocket.last.sent = [];
      client.follow(["environment.depth.belowKeel"]);
      expect(sent()[0]).toEqual({ context: "*", unsubscribe: [{ path: "*" }] });
    });

    it("sends no page subscription for a page without paths", () => {
      FakeSocket.last?.hello("2.39.0");
      if (FakeSocket.last) FakeSocket.last.sent = [];
      client.follow([]);
      client.follow(["environment.depth.belowKeel"]);
      expect(sent()).toEqual([
        { unsubscribe: ["page-1"] },
        {
          context: "vessels.self",
          subscriptionId: "page-2",
          subscribe: [
            { path: "environment.depth.belowKeel", policy: "instant" },
          ],
        },
      ]);
    });
  });
});

describe("endsSubscriptionsById", () => {
  it.each([
    ["signalk-server", "2.39.0", true],
    ["signalk-server", "2.40.0-beta.1", true],
    ["signalk-server", "3.0.0", true],
    ["signalk-server", "2.38.2", false],
    ["signalk-server", "1.46.3", false],
    ["another-server", "2.39.0", false],
  ])("%s %s: %s", (name, version, ids) => {
    expect(endsSubscriptionsById({ name, version })).toBe(ids);
  });

  it("reads a hello without a version as a server without ids", () => {
    expect(endsSubscriptionsById({ name: "signalk-server" })).toBe(false);
  });
});
