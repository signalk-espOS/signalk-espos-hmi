// One WebSocket to the Signal K server for everything the display shows,
// and REST for writes. The page runs on the server's own origin, so the
// signed-in user's session applies to both.

import { valueUpdates } from "../../src/layout.js";
import type { NotificationRow, SkScalar } from "./wasm.js";

export interface SkHandlers {
  onValue(path: string, value: SkScalar): void;
  onMeta(path: string, meta: unknown): void;
  onNotifications(rows: NotificationRow[]): void;
  onMode(mode: string | null): void;
  onConnection(connected: boolean): void;
}

interface DeltaValue {
  path?: unknown;
  value?: unknown;
}

interface Delta {
  context?: unknown;
  updates?: { values?: DeltaValue[]; meta?: DeltaValue[] }[];
  name?: unknown;
  version?: unknown;
}

const NOTIFICATIONS = "notifications.";
// What every page follows besides its own paths.
const ALWAYS = ["notifications.*", "environment.mode"];
// The first signalk-server release that ends a single subscription by its
// subscriptionId (SignalK/signalk-server#3288). It says so only through its
// version; earlier ones close the connection on such an unsubscribe.
const IDS_SINCE: readonly [number, number] = [2, 39];

/** True when a hello comes from a server that ends subscriptions by id. */
export function endsSubscriptionsById(hello: {
  name?: unknown;
  version?: unknown;
}): boolean {
  if (hello.name !== "signalk-server" || typeof hello.version !== "string") {
    return false;
  }
  const m = /^(\d+)\.(\d+)\./.exec(hello.version);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return (
    major > IDS_SINCE[0] || (major === IDS_SINCE[0] && minor >= IDS_SINCE[1])
  );
}

// A renderer call that outlasts this is reported failed: the panel gives
// up after the same time, and a hung call must not hold back the next one
// (standby among them).
const API_TIMEOUT_MS = 3000;
// How long the socket may stay closed before the readings turn to dashes;
// the panel waits as long (kStreamLostMs).
const LOST_MS = 10000;
// A socket can stay open in the browser after the link is gone, and quiet
// paths send nothing either: after this long without a message the server
// is asked for its discovery document over HTTP, and one that does not
// send it in PROBE_MS counts as lost, as if the socket had closed.
const QUIET_MS = 10000;
const PROBE_MS = 5000;
// After a reconnect the server sends the values it holds at once; a reading
// it has not sent again by then is one it lost in a restart.
const REPLAY_MS = 5000;
const API_PREFIX = "/signalk/v2/api/";

/**
 * A call to a Signal K v2 REST API, such as the autopilot's, as the
 * signed-in user. Only PUT and POST, only below /signalk/v2/api/ on this
 * server. True when the server answered 2xx in time.
 */
export async function skApi(
  method: string,
  path: string,
  json: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const url = new URL(path, location.origin);
  if (
    (method !== "PUT" && method !== "POST") ||
    url.origin !== location.origin ||
    !url.pathname.startsWith(API_PREFIX)
  ) {
    console.warn(`[jlp] refused ${method} ${path}`);
    return false;
  }
  try {
    const r = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: json ? { "Content-Type": "application/json" } : {},
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)])
        : AbortSignal.timeout(API_TIMEOUT_MS),
      ...(json ? { body: json } : {}),
    });
    if (!r.ok) console.warn(`${method} ${url.pathname}: HTTP ${r.status}`);
    return r.ok;
  } catch (err) {
    console.warn(`${method} ${url.pathname}: ${(err as Error).message}`);
    return false;
  }
}

function rows(paths: string[]): { path: string; policy: string }[] {
  return paths.map((path) => ({ path, policy: "instant" }));
}

export class SkClient {
  private ws: WebSocket | null = null;
  private paths: string[] = [];
  // The subscriptionId the page's own paths went out with on this socket.
  private pageId: string | null = null;
  private pageSeq = 0;
  private serverIds = false;
  private retry = 1000;
  private closed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly notifications = new Map<string, NotificationRow>();
  // Keys handed to onValue, so a lost server can take them all back.
  private readonly delivered = new Set<string>();
  private lostTimer: ReturnType<typeof setTimeout> | null = null;
  private quietTimer: ReturnType<typeof setTimeout> | null = null;
  private probing: AbortController | null = null;
  // Readings from before a drop that the server has not sent again yet,
  // each with the time it goes. A deadline outlives the connection it was
  // set on, so drops that come before it do not keep a lost reading alive.
  private readonly unconfirmed = new Map<string, number>();
  private replayTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly h: SkHandlers) {}

  /** Follows these paths from now on, replacing the previous set. */
  follow(paths: string[]): void {
    this.paths = paths;
    const ws = this.ws;
    // One still connecting subscribes when it opens.
    if (ws?.readyState !== WebSocket.OPEN) {
      this.resetNotifications();
      this.open();
      return;
    }
    // A server that ends a subscription by id swaps the page's paths alone;
    // the alarms and the mode stay subscribed and are not sent again.
    if (this.serverIds) {
      if (this.pageId !== null) {
        ws.send(JSON.stringify({ unsubscribe: [this.pageId] }));
      }
      this.subscribePage(ws);
      return;
    }
    // Any other takes no unsubscribe but all of them, and then sends the
    // last known values of everything subscribed again.
    this.resetNotifications();
    ws.send(JSON.stringify({ context: "*", unsubscribe: [{ path: "*" }] }));
    this.subscribeAll(ws);
  }

  stop(): void {
    this.closed = true;
    if (this.lostTimer !== null) clearTimeout(this.lostTimer);
    this.lostTimer = null;
    this.endQuiet();
    this.probing?.abort();
    this.endReplay();
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.ws?.close();
  }

  private open(): void {
    // One socket per page: a retry and a follow() must not both open one.
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.closed || this.ws) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(
      `${proto}//${location.host}/signalk/v1/stream?subscribe=none&sendMeta=all`,
    );
    this.ws = ws;
    this.serverIds = false;
    this.pageId = null;
    ws.onopen = () => {
      this.retry = 1000;
      if (this.lostTimer !== null) clearTimeout(this.lostTimer);
      this.lostTimer = null;
      const due = performance.now() + REPLAY_MS;
      for (const key of this.delivered) {
        if (!this.unconfirmed.has(key)) this.unconfirmed.set(key, due);
      }
      this.armReplay();
      // Alarms cleared while the socket was down are never sent again.
      this.resetNotifications();
      this.h.onConnection(true);
      this.subscribeAll(ws);
      this.armQuiet(ws);
    };
    ws.onmessage = (ev: MessageEvent<string>) => {
      this.armQuiet(ws);
      let msg: Delta;
      try {
        msg = JSON.parse(ev.data) as Delta;
      } catch {
        return;
      }
      if (Array.isArray(msg.updates)) this.delta(msg);
      else if (typeof msg.version === "string") {
        this.serverIds = endsSubscriptionsById(msg);
      }
    };
    ws.onclose = () => this.dropped(ws);
  }

  private dropped(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.endQuiet();
    this.h.onConnection(false);
    if (this.closed) return;
    // A short drop keeps the readings; a server gone for longer leaves
    // dashes rather than values that look live, as on the panel.
    this.lostTimer ??= setTimeout(() => {
      this.lostTimer = null;
      this.forget();
    }, LOST_MS);
    this.retryTimer = setTimeout(() => this.open(), this.retry);
    this.retry = Math.min(this.retry * 2, 15000);
  }

  private endQuiet(): void {
    if (this.quietTimer !== null) clearTimeout(this.quietTimer);
    this.quietTimer = null;
  }

  /** Starts the quiet watch over again on every message. */
  private armQuiet(ws: WebSocket): void {
    this.endQuiet();
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      void this.probe(ws);
    }, QUIET_MS);
  }

  private async probe(ws: WebSocket): Promise<void> {
    const ctl = new AbortController();
    this.probing = ctl;
    const t = setTimeout(() => ctl.abort(), PROBE_MS);
    let up: boolean;
    try {
      // Signal K's own discovery document, not just any answer: a proxy in
      // between may answer while the server is out of reach
      const r = await fetch("/signalk", {
        signal: ctl.signal,
        cache: "no-store",
      });
      const doc = (await r.json()) as { endpoints?: unknown };
      up = typeof doc.endpoints === "object" && doc.endpoints !== null;
    } catch {
      up = false;
    } finally {
      clearTimeout(t);
      if (this.probing === ctl) this.probing = null;
    }
    // a message, a close or a stop meanwhile settled it already
    if (this.closed || this.ws !== ws || this.quietTimer !== null) return;
    if (up) {
      this.armQuiet(ws);
      return;
    }
    // close() on a dead link may not report back for a long time
    this.dropped(ws);
    ws.onclose = null;
    ws.close();
  }

  /** Every value handed out goes back to none. */
  private forget(): void {
    for (const key of this.delivered) this.h.onValue(key, null);
    this.delivered.clear();
    this.endReplay();
  }

  private endReplay(): void {
    if (this.replayTimer !== null) clearTimeout(this.replayTimer);
    this.replayTimer = null;
    this.unconfirmed.clear();
  }

  /** Runs the timer to the earliest deadline still owed. */
  private armReplay(): void {
    if (this.replayTimer !== null) clearTimeout(this.replayTimer);
    this.replayTimer = null;
    if (this.unconfirmed.size === 0) return;
    const next = Math.min(...this.unconfirmed.values());
    this.replayTimer = setTimeout(
      () => {
        this.replayTimer = null;
        const now = performance.now();
        const gone = [...this.unconfirmed]
          .filter(([, due]) => due <= now)
          .map(([key]) => key);
        for (const key of gone) this.value(key, null);
        this.armReplay();
      },
      Math.max(0, next - performance.now()),
    );
  }

  private value(key: string, v: SkScalar): void {
    this.unconfirmed.delete(key);
    if (v === null) this.delivered.delete(key);
    else this.delivered.add(key);
    this.h.onValue(key, v);
  }

  private subscribeAll(ws: WebSocket): void {
    ws.send(
      JSON.stringify({ context: "vessels.self", subscribe: rows(ALWAYS) }),
    );
    this.subscribePage(ws);
  }

  /** The page's paths under an id of their own, which older servers ignore. */
  private subscribePage(ws: WebSocket): void {
    if (this.paths.length === 0) {
      this.pageId = null;
      return;
    }
    this.pageId = `page-${++this.pageSeq}`;
    ws.send(
      JSON.stringify({
        context: "vessels.self",
        subscriptionId: this.pageId,
        subscribe: rows(this.paths),
      }),
    );
  }

  private resetNotifications(): void {
    this.notifications.clear();
    this.h.onNotifications([]);
  }

  private delta(msg: Delta): void {
    let notificationsChanged = false;
    for (const u of msg.updates ?? []) {
      for (const m of u.meta ?? []) {
        if (typeof m.path === "string") this.h.onMeta(m.path, m.value);
      }
      for (const v of u.values ?? []) {
        if (typeof v.path !== "string") continue;
        if (v.path.startsWith(NOTIFICATIONS)) {
          this.notification(v.path.slice(NOTIFICATIONS.length), v.value);
          notificationsChanged = true;
        } else if (v.path === "environment.mode") {
          this.h.onMode(typeof v.value === "string" ? v.value : null);
        } else {
          for (const [key, n] of valueUpdates(
            v.path,
            v.value,
            this.delivered,
          )) {
            this.value(key, n);
          }
        }
      }
    }
    if (notificationsChanged) {
      this.h.onNotifications([...this.notifications.values()]);
    }
  }

  private notification(path: string, value: unknown): void {
    const n = value as { state?: unknown; message?: unknown } | null;
    const state = typeof n?.state === "string" ? n.state : "normal";
    if (state === "normal" || state === "nominal") {
      this.notifications.delete(path);
      return;
    }
    this.notifications.set(path, {
      path,
      state,
      message: typeof n?.message === "string" ? n.message : "",
    });
  }

  /** PUT through the server, which hands it to the device that owns the path. */
  async put(path: string, value: unknown): Promise<void> {
    const r = await fetch(
      `/signalk/v1/api/vessels/self/${path.split(".").map(encodeURIComponent).join("/")}`,
      {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value }),
      },
    );
    if (!r.ok && r.status !== 202) {
      throw new Error(`PUT ${path}: HTTP ${r.status}`);
    }
  }

  /** A call to a Signal K v2 REST API; see skApi. */
  api(
    method: string,
    path: string,
    json: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return skApi(method, path, json, signal);
  }

  /**
   * Clears a notification the way the panel does: a delta with state
   * normal, which the server's notification manager takes, where a PUT
   * to the path is not wired up.
   */
  ack(pathAfterPrefix: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(
      JSON.stringify({
        context: "vessels.self",
        updates: [
          {
            values: [
              {
                path: NOTIFICATIONS + pathAfterPrefix,
                value: { state: "normal", message: "", method: [] },
              },
            ],
          },
        ],
      }),
    );
    return true;
  }
}
