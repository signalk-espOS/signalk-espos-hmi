import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ActionResult,
  Plugin,
  PluginRouter,
  ResourceProvider,
  ServerAPI,
} from "@signalk/server-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import createPlugin from "../src/index.js";
import type { PlotterManifest } from "../src/plotter.js";

type Handler = (req: FakeReq, res: FakeRes) => unknown;
type PutHandler = (
  context: string,
  path: string,
  value: unknown,
  cb: (r: ActionResult) => void,
) => ActionResult;

interface FakeReq {
  params: Record<string, string>;
  body?: unknown;
  on(event: string, fn: () => void): void;
}

class FakeRes {
  statusCode = 200;
  body: unknown;
  headers: Record<string, string> = {};
  written: string[] = [];
  writableEnded = false;
  on(): this {
    return this;
  }
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  set(k: string | Record<string, string>, v?: string): this {
    if (typeof k === "string") this.headers[k] = v ?? "";
    else Object.assign(this.headers, k);
    return this;
  }
  json(body: unknown): this {
    this.body = body;
    return this;
  }
  end(): this {
    this.writableEnded = true;
    return this;
  }
  flushHeaders(): void {}
  write(chunk: string): boolean {
    this.written.push(chunk);
    return true;
  }
}

/** Routes by "<access> <METHOD> <path>", access being readonly or admin. */
function fakeRouter(routes: Map<string, Handler>): PluginRouter {
  const make = (access: string) => ({
    get: (p: string, h: Handler) => routes.set(`${access} GET ${p}`, h),
    post: (p: string, h: Handler) => routes.set(`${access} POST ${p}`, h),
    put: (p: string, h: Handler) => routes.set(`${access} PUT ${p}`, h),
  });
  return {
    ...make("admin"),
    access: (level: string) => make(level),
  } as unknown as PluginRouter;
}

const req = (params: Record<string, string>, body?: unknown): FakeReq => ({
  params,
  body,
  on: () => undefined,
});

describe("plugin", () => {
  let dir = "";
  let plugin: Plugin;
  let status = "";
  let saved: unknown;
  let providers: ResourceProvider[] = [];
  const routes = new Map<string, Handler>();
  const puts = new Map<string, PutHandler>();
  let published: unknown[] = [];
  let panelPuts: Array<[string, unknown]> = [];
  let panels: unknown = undefined;
  // What a panel answers a PUT with: at once, or PENDING and this later.
  let panelAnswer: ActionResult = { state: "COMPLETED", statusCode: 200 };
  let panelLater = false;
  // Set, a panel's later answer waits until the test calls it.
  let panelHeld: Array<() => void> | null = null;
  // Answers for one panel's path, ahead of panelAnswer.
  let panelAnswerFor: Record<string, ActionResult> = {};
  let panelReject = new Set<string>();

  /** A PUT as the server makes it, answered at once or later. */
  const put = (path: string, value: unknown): Promise<ActionResult> =>
    new Promise((resolve) => {
      const h = puts.get(path);
      if (!h) throw new Error(`no PUT handler on ${path}`);
      const first = h("vessels.self", path, value, resolve);
      if (first.state !== "PENDING") resolve(first);
    });

  const call = async (key: string, r: FakeReq): Promise<FakeRes> => {
    const h = routes.get(key);
    if (!h) throw new Error(`no route ${key}`);
    const res = new FakeRes();
    await h(r, res);
    return res;
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "espos-hmi-"));
    routes.clear();
    puts.clear();
    published = [];
    panelPuts = [];
    panels = undefined;
    panelAnswer = { state: "COMPLETED", statusCode: 200 };
    panelLater = false;
    panelHeld = null;
    panelAnswerFor = {};
    panelReject = new Set();
    saved = undefined;
    providers = [];
    const app = {
      registerResourceProvider: (p: ResourceProvider) => {
        providers.push(p);
      },
      getDataDirPath: () => dir,
      getSelfPath: (p: string) => (p === "displays" ? panels : undefined),
      registerPutHandler: (
        _context: string,
        path: string,
        handler: PutHandler,
      ) => {
        puts.set(path, handler);
      },
      handleMessage: (_id: string, delta: { updates: unknown[] }) => {
        published.push(...delta.updates);
      },
      putSelfPath: (
        path: string,
        value: unknown,
        update: (r: ActionResult) => void,
      ) => {
        panelPuts.push([path, value]);
        if (panelReject.has(path)) {
          return Promise.reject(new Error("socket closed"));
        }
        if (!panelLater) {
          return Promise.resolve(panelAnswerFor[path] ?? panelAnswer);
        }
        const answer = panelAnswerFor[path] ?? panelAnswer;
        if (panelHeld) panelHeld.push(() => update(answer));
        else setTimeout(() => update(answer), 5);
        return Promise.resolve({ state: "PENDING" });
      },
      setPluginStatus: (s: string) => {
        status = s;
      },
      setPluginError: (s: string) => {
        throw new Error(s);
      },
      error: () => undefined,
      savePluginOptions: (o: unknown, cb: (err: null) => void) => {
        saved = o;
        cb(null);
      },
    } as unknown as ServerAPI;
    plugin = createPlugin(app);
    plugin.registerWithRouter?.(fakeRouter(routes));
    await plugin.start({}, () => undefined);
  });

  afterEach(async () => {
    await plugin.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("serves the default display with its size to readers", async () => {
    const res = await call("readonly GET /displays", req({}));
    expect(res.body).toEqual({
      displays: [
        {
          id: "helm",
          name: "Helm",
          resolution: "1920x1080",
          readOnly: false,
          w: 1920,
          h: 1080,
        },
      ],
    });
  });

  it("offers its tiles to chartplotters while running", async () => {
    expect(providers.map((p) => p.type)).toEqual(["plotterExtensions"]);
    const provider = providers[0];
    if (!provider) throw new Error("no provider");
    const listed = (await provider.methods.listResources({})) as Record<
      string,
      PlotterManifest
    >;
    const manifest = listed["signalk-espos-hmi"];
    expect(manifest?.apiVersion).toBe("1");
    expect(manifest?.widgets.map((w) => w.size)).toEqual([
      "1x1",
      "2x1",
      "1x2",
      "2x2",
    ]);
    expect(manifest?.widgets[0]?.url).toBe("/signalk-espos-hmi/tile.html");
    await plugin.stop();
    expect(await provider.methods.listResources({})).toEqual({});
    await expect(
      provider.methods.getResource("signalk-espos-hmi"),
    ).rejects.toThrow();
    // The server drops a stopped plugin's providers; a restart registers anew.
    providers = [];
    await plugin.start({}, () => undefined);
    const again = providers[0];
    if (!again) throw new Error("no provider after restart");
    expect(Object.keys(await again.methods.listResources({}))).toEqual([
      "signalk-espos-hmi",
    ]);
  });

  it("offers each display for the chartplotter's split screen", async () => {
    const panes = async (): Promise<unknown[]> => {
      const provider = providers.at(-1);
      if (!provider) throw new Error("no provider");
      const manifest = (await provider.methods.getResource(
        "signalk-espos-hmi",
      )) as PlotterManifest;
      expect(manifest.optional).toContain("panes");
      return manifest.panels.filter((p) => p.pane);
    };
    expect(await panes()).toEqual([
      {
        id: "display-helm",
        title: "HMI: Helm",
        type: "iframe",
        url: "/signalk-espos-hmi/?display=helm",
        lifecycle: "onOpen",
        pane: true,
      },
    ]);
    // Displays set up later are offered without a restart of the plugin.
    await call(
      "admin PUT /settings",
      req(
        {},
        {
          displays: [
            { id: "helm", name: "Helm" },
            { name: "Beside the chart", resolution: "704x1080" },
          ],
        },
      ),
    );
    expect((await panes()).map((p) => (p as { title: string }).title)).toEqual([
      "HMI: Helm",
      "HMI: Beside the chart",
    ]);
  });

  it("saves nothing for a fresh install", () => {
    expect(saved).toBeUndefined();
  });

  it("saves addresses made from names, so a rename keeps the layout", async () => {
    await plugin.stop();
    await plugin.start({ displays: [{ name: "Salon" }] }, () => undefined);
    expect(saved).toEqual({
      displays: [
        {
          id: "salon",
          name: "Salon",
          resolution: "1920x1080",
          readOnly: false,
        },
      ],
    });
  });

  it("lets only the admin push a layout", () => {
    expect(routes.has("admin POST /displays/:id/layout")).toBe(true);
    expect(routes.has("readonly POST /displays/:id/layout")).toBe(false);
  });

  it("shows the starter until a layout is pushed, then the pushed one", async () => {
    let res = await call(
      "readonly GET /displays/:id/layout",
      req({ id: "helm" }),
    );
    expect(res.headers["X-Layout-Source"]).toBe("starter");

    const events = await call(
      "readonly GET /displays/:id/events",
      req({ id: "helm" }),
    );
    const layout = {
      schema: 1,
      name: "Mine",
      screens: [{ id: "a", widgets: [] }],
    };
    res = await call(
      "admin POST /displays/:id/layout",
      req({ id: "helm" }, layout),
    );
    expect(res.body).toEqual({
      ok: true,
      name: "Mine",
      screens: 1,
      widgets: 0,
    });
    expect(events.written.join("")).toContain("event: layout");

    res = await call("readonly GET /displays/:id/layout", req({ id: "helm" }));
    expect(res.headers["X-Layout-Source"]).toBe("stored");
    expect(res.body).toEqual(layout);

    res = await call("readonly GET /displays/:id/hello", req({ id: "helm" }));
    expect(res.body).toMatchObject({ name: "Mine", layout_source: "stored" });
    await new Promise((r) => setTimeout(r, 20));
    expect(status).toContain("own layout");
  });

  it("refuses a bad layout and an unknown display", async () => {
    let res = await call(
      "admin POST /displays/:id/layout",
      req({ id: "helm" }, { schema: 2 }),
    );
    expect(res.statusCode).toBe(400);
    res = await call(
      "admin POST /displays/:id/layout",
      req({ id: "nope" }, {}),
    );
    expect(res.statusCode).toBe(404);
    res = await call("readonly GET /displays/:id/layout", req({ id: "nope" }));
    expect(res.statusCode).toBe(404);
  });

  describe("a display following another", () => {
    const layout = {
      schema: 1,
      name: "Shared",
      screens: [{ id: "a", widgets: [] }],
    };

    beforeEach(async () => {
      await plugin.stop();
      await plugin.start(
        {
          displays: [
            { id: "helm", name: "Helm" },
            {
              id: "salon",
              name: "Salon",
              resolution: "1280x800",
              layoutFrom: "helm",
            },
          ],
        },
        () => undefined,
      );
    });

    it("is listed with its source and its own size", async () => {
      const res = await call("readonly GET /displays", req({}));
      expect(res.body).toMatchObject({
        displays: [
          { id: "helm", w: 1920, h: 1080 },
          { id: "salon", layoutFrom: "helm", w: 1280, h: 800 },
        ],
      });
      expect(
        (res.body as { displays: object[] }).displays[0],
      ).not.toHaveProperty("layoutFrom");
    });

    it("shows the source's layout and reloads when it changes", async () => {
      const salonEvents = await call(
        "readonly GET /displays/:id/events",
        req({ id: "salon" }),
      );
      const res = await call(
        "admin POST /displays/:id/layout",
        req({ id: "helm" }, layout),
      );
      expect(res.body).toMatchObject({ ok: true });
      expect(salonEvents.written.join("")).toContain("event: layout");

      const shown = await call(
        "readonly GET /displays/:id/layout",
        req({ id: "salon" }),
      );
      expect(shown.headers["X-Layout-Source"]).toBe("stored");
      expect(shown.body).toEqual(layout);

      const hello = await call(
        "readonly GET /displays/:id/hello",
        req({ id: "salon" }),
      );
      expect(hello.body).toMatchObject({
        name: "Shared",
        hostname: "Salon",
        display: { w: 1280, h: 800 },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(status).toContain("Salon (1280×800, shows Helm)");
    });

    it("refuses a push of its own and names the source", async () => {
      const events = await call(
        "readonly GET /displays/:id/events",
        req({ id: "salon" }),
      );
      const res = await call(
        "admin POST /displays/:id/layout",
        req({ id: "salon" }, layout),
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toEqual({
        ok: false,
        err: "Salon shows Helm's layout",
        layoutFrom: "helm",
      });
      expect(events.written).toEqual([]);
    });

    it("saves made-up addresses with the links as they were picked", async () => {
      await plugin.stop();
      await plugin.start(
        {
          displays: [
            { id: "fly", name: "Fly" },
            { id: "helm", name: "Helm", layoutFrom: "fly" },
            { id: "salon", name: "Salon", layoutFrom: "helm" },
            { name: "Nav", layoutFrom: "gone" },
          ],
        },
        () => undefined,
      );
      const links = (
        saved as { displays: { id: string; layoutFrom?: string }[] }
      ).displays.map((d) => [d.id, d.layoutFrom]);
      expect(links).toEqual([
        ["fly", undefined],
        ["helm", "fly"],
        ["salon", "helm"],
        ["nav", "gone"],
      ]);
      const listed = await call("readonly GET /displays", req({}));
      expect(listed.body).toMatchObject({
        displays: [{}, {}, { id: "salon", layoutFrom: "fly" }, { id: "nav" }],
      });
    });

    it("reports a follower whose source is gone", async () => {
      await plugin.stop();
      await plugin.start(
        { displays: [{ id: "salon", name: "Salon", layoutFrom: "helm" }] },
        () => undefined,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(status).toContain("Salon: the display to follow is gone");
    });
  });

  describe("settings from the page", () => {
    it("are for the admin only", () => {
      expect(routes.has("admin GET /settings")).toBe(true);
      expect(routes.has("admin PUT /settings")).toBe(true);
      expect(routes.has("readonly GET /settings")).toBe(false);
      expect(routes.has("readonly PUT /settings")).toBe(false);
    });

    it("lists the displays and the screen sizes", async () => {
      const res = await call("admin GET /settings", req({}));
      const body = res.body as { displays: unknown[]; resolutions: unknown[] };
      expect(body.displays).toEqual([
        { id: "helm", name: "Helm", resolution: "1920x1080", readOnly: false },
      ]);
      expect(body.resolutions).toContainEqual({
        id: "1280x800",
        title: expect.any(String),
      });
    });

    it("saves, applies at once and restarts open pages", async () => {
      const events = await call(
        "readonly GET /displays/:id/events",
        req({ id: "helm" }),
      );
      const res = await call(
        "admin PUT /settings",
        req(
          {},
          {
            displays: [
              { id: "helm", name: "Helm" },
              { name: "Salon", resolution: "1280x800", layoutFrom: "helm" },
            ],
          },
        ),
      );
      const displays = [
        { id: "helm", name: "Helm", resolution: "1920x1080", readOnly: false },
        {
          id: "salon",
          name: "Salon",
          resolution: "1280x800",
          readOnly: false,
          layoutFrom: "helm",
        },
      ];
      expect(res.body).toEqual({ ok: true, displays });
      expect(saved).toEqual({ displays });
      expect(events.written.join("")).toContain("event: settings");

      const listed = await call("readonly GET /displays", req({}));
      expect(listed.body).toMatchObject({
        displays: [{ id: "helm" }, { id: "salon", layoutFrom: "helm" }],
      });
    });

    it("refuses a body without displays", async () => {
      const res = await call("admin PUT /settings", req({}, { foo: 1 }));
      expect(res.statusCode).toBe(400);
      expect(saved).toBeUndefined();
    });
  });

  it("publishes each display's screens and takes a PUT for one", async () => {
    const layout = await call(
      "readonly GET /displays/:id/layout",
      req({ id: "helm" }),
    );
    const ids = (layout.body as { screens: { id: string }[] }).screens.map(
      (s) => s.id,
    );
    const listed = (): unknown =>
      published
        .flatMap(
          (u) =>
            (u as { values?: { path: string; value: unknown }[] }).values ?? [],
        )
        .find((v) => v.path === "displays.helm.screens")?.value;
    for (let i = 0; i < 100 && listed() === undefined; i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(listed()).toEqual(ids);
    const target = ids[ids.length - 1] ?? "";
    expect(await put("displays.helm.screen", target)).toMatchObject({
      statusCode: 200,
    });
    expect(JSON.stringify(published.at(-1))).toContain(JSON.stringify(target));
    expect(await put("displays.helm.screen", "no-such")).toMatchObject({
      statusCode: 400,
    });
  });

  it("sends a chosen screen to the open pages", async () => {
    const res = new FakeRes();
    const h = routes.get("readonly GET /displays/:id/events");
    if (!h) throw new Error("no events route");
    await h(req({ id: "helm" }), res);
    const layout = await call(
      "readonly GET /displays/:id/layout",
      req({ id: "helm" }),
    );
    const first = (layout.body as { screens: { id: string }[] }).screens[0];
    await put("displays.helm.screen", first?.id);
    expect(res.written.join("")).toContain("event: screen");
  });

  it("shows a scene on its own displays and on panels that have it", async () => {
    panels = {
      "espos-cockpit-1a2b": { screens: { value: ["anchor", "nav"] } },
      other: { screens: { value: ["engine"] } },
    };
    expect(await put("displays.scene", "anchor")).toMatchObject({
      statusCode: 200,
    });
    expect(panelPuts).toEqual([
      ["displays.espos-cockpit-1a2b.screen", "anchor"],
    ]);
    expect(await put("displays.scene", "nowhere")).toMatchObject({
      statusCode: 400,
    });
  });

  it("goes on from the first screen before any choice", async () => {
    await call(
      "admin POST /displays/:id/layout",
      req(
        { id: "helm" },
        {
          schema: 1,
          name: "Three",
          screens: ["nav", "engine", "anchor"].map((id) => ({
            id,
            widgets: [],
          })),
        },
      ),
    );
    await put("displays.helm.screen", "next");
    expect(JSON.stringify(published.at(-1))).toContain('"engine"');
    await call(
      "admin POST /displays/:id/layout",
      req(
        { id: "helm" },
        {
          schema: 1,
          name: "Three again",
          screens: ["nav", "engine", "anchor"].map((id) => ({
            id,
            widgets: [],
          })),
        },
      ),
    );
    await put("displays.helm.screen", "prev");
    expect(JSON.stringify(published.at(-1))).toContain('"anchor"');
  });

  it("sends nothing for a screen only a same-name panel lists", async () => {
    panels = {
      helm: {
        screens: {
          values: { "espos-helm": { value: ["anchor"] } },
        },
      },
    };
    const r = await put("displays.scene", "anchor");
    expect(r.statusCode).toBe(400);
    expect(r.message).toContain("helm (another source writes its screens");
    expect(panelPuts).toEqual([]);
  });

  it("says a same-name panel may not have switched", async () => {
    await call(
      "admin POST /displays/:id/layout",
      req(
        { id: "helm" },
        {
          schema: 1,
          name: "Anchor",
          screens: [{ id: "anchor", widgets: [] }],
        },
      ),
    );
    panels = {
      helm: {
        screens: {
          values: { "espos-helm": { value: ["anchor"] } },
        },
      },
    };
    const r = await put("displays.scene", "anchor");
    expect(r.message).toContain(
      "helm (shown here, but another source writes its screens: a panel with the same name may not have switched)",
    );
  });

  it("waits for a panel's answer and reports one that refuses", async () => {
    panels = { "espos-cockpit-1a2b": { screens: { value: ["anchor"] } } };
    panelLater = true;
    expect(await put("displays.scene", "anchor")).toMatchObject({
      statusCode: 200,
    });
    panelAnswer = { state: "COMPLETED", statusCode: 405 };
    expect(await put("displays.scene", "anchor")).toMatchObject({
      statusCode: 502,
    });
    panelLater = false;
    expect(await put("displays.scene", "anchor")).toMatchObject({
      statusCode: 502,
    });
  });

  it("keeps the later scene when an earlier one answers last", async () => {
    panels = {
      "espos-cockpit-1a2b": { screens: { value: ["nav", "anchor"] } },
    };
    panelLater = true;
    const first = put("displays.scene", "nav");
    // Only once the first waits on its panel; before that, a later scene
    // overtakes it (409). The second scene's panel answers at once.
    while (panelPuts.length === 0) {
      await new Promise((r) => setTimeout(r, 1));
    }
    panelLater = false;
    expect(await put("displays.scene", "anchor")).toMatchObject({
      statusCode: 200,
    });
    expect(await first).toMatchObject({ statusCode: 200 });
    const scenes = published
      .flatMap(
        (u) =>
          (u as { values?: { path: string; value: unknown }[] }).values ?? [],
      )
      .filter((v) => v.path === "displays.scene")
      .map((v) => v.value);
    expect(scenes.at(-1)).toBe("anchor");
  });

  it("answers 409 when a layout changes while a panel answers", async () => {
    panels = {
      "espos-cockpit-1a2b": { screens: { value: ["anchor"] } },
      "espos-cockpit-3c4d": { screens: { value: ["anchor"] } },
    };
    panelAnswerFor = {
      "displays.espos-cockpit-3c4d.screen": {
        state: "COMPLETED",
        statusCode: 405,
      },
    };
    panelLater = true;
    const held: Array<() => void> = [];
    panelHeld = held;
    const scene = put("displays.scene", "anchor");
    while (panelPuts.length === 0) {
      await new Promise((r) => setTimeout(r, 1));
    }
    await call(
      "admin POST /displays/:id/layout",
      req(
        { id: "helm" },
        { schema: 1, name: "New", screens: [{ id: "nav", widgets: [] }] },
      ),
    );
    for (const answer of held) answer();
    const r = await scene;
    expect(r).toMatchObject({ statusCode: 409 });
    expect(r.message).toContain("shown on 1");
    expect(r.message).toContain("not on espos-cockpit-3c4d (refused)");
  });

  it("counts a rejected panel PUT as no answer yet", async () => {
    panels = {
      "espos-cockpit-1a2b": { screens: { value: ["anchor"] } },
      "espos-cockpit-3c4d": { screens: { value: ["anchor"] } },
    };
    panelReject = new Set(["displays.espos-cockpit-3c4d.screen"]);
    const r = await put("displays.scene", "anchor");
    expect(r).toMatchObject({ statusCode: 200 });
    expect(r.message).toBe("not shown on espos-cockpit-3c4d (no answer yet)");
  });

  it("counts a completed answer below 200 as refused", async () => {
    panels = {
      "espos-cockpit-1a2b": { screens: { value: ["anchor"] } },
      "espos-cockpit-3c4d": { screens: { value: ["anchor"] } },
    };
    panelAnswerFor = {
      "displays.espos-cockpit-3c4d.screen": {
        state: "COMPLETED",
        statusCode: 102,
      },
    };
    const r = await put("displays.scene", "anchor");
    expect(r).toMatchObject({ statusCode: 200 });
    expect(r.message).toBe("not shown on espos-cockpit-3c4d (refused)");
  });

  it("says when a restart came after the scene went out", async () => {
    panels = { "espos-cockpit-1a2b": { screens: { value: ["anchor"] } } };
    panelLater = true;
    const held: Array<() => void> = [];
    panelHeld = held;
    const scene = put("displays.scene", "anchor");
    while (held.length === 0) await new Promise((r) => setTimeout(r, 1));
    await plugin.stop();
    await plugin.start({}, () => undefined);
    for (const answer of held) answer();
    const r = await scene;
    expect(r).toMatchObject({ statusCode: 503 });
    expect(r.message).toContain("after the scene went out");
  });

  it("publishes an earlier scene when a later one failed everywhere", async () => {
    panels = {
      "espos-cockpit-1a2b": { screens: { value: ["anchor"] } },
      "espos-cockpit-3c4d": { screens: { value: ["sail"] } },
    };
    panelLater = true;
    const held: Array<() => void> = [];
    panelHeld = held;
    const anchor = put("displays.scene", "anchor");
    while (held.length < 1) await new Promise((r) => setTimeout(r, 1));
    panelAnswer = { state: "COMPLETED", statusCode: 405 };
    const sail = put("displays.scene", "sail");
    while (held.length < 2) await new Promise((r) => setTimeout(r, 1));
    held[1]?.();
    expect(await sail).toMatchObject({ statusCode: 502 });
    held[0]?.();
    expect(await anchor).toMatchObject({ statusCode: 200 });
    const scenes = published
      .flatMap(
        (u) =>
          (u as { values?: { path: string; value: unknown }[] }).values ?? [],
      )
      .filter((v) => v.path === "displays.scene")
      .map((v) => v.value);
    expect(scenes.at(-1)).toBe("anchor");
  });

  it("lets no scene with nowhere to go overtake one that has", async () => {
    panels = { "espos-cockpit-1a2b": { screens: { value: ["anchor"] } } };
    const first = put("displays.scene", "anchor");
    const nowhere = put("displays.scene", "nowhere");
    expect(await nowhere).toMatchObject({ statusCode: 400 });
    expect(await first).toMatchObject({ statusCode: 200 });
  });

  it("registers its PUT handlers again after a restart", async () => {
    await plugin.stop();
    puts.clear();
    await plugin.start({}, () => undefined);
    expect([...puts.keys()].sort()).toEqual([
      "displays.helm.screen",
      "displays.scene",
    ]);
  });

  it("drops a choice that a restart overtook", async () => {
    const h = puts.get("displays.helm.screen");
    if (!h) throw new Error("no handler");
    let answer: ActionResult | undefined;
    h("vessels.self", "displays.helm.screen", "next", (r) => {
      answer = r;
    });
    await plugin.stop();
    await plugin.start({}, () => undefined);
    await new Promise((r) => setTimeout(r, 20));
    expect(answer).toMatchObject({ statusCode: 503 });
  });
});
