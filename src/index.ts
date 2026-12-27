import type {
  ActionResult,
  Path,
  Plugin,
  PluginRouter,
  ServerAPI,
} from "@signalk/server-api";
import type { Request, Response } from "express";
import { readFileSync } from "node:fs";

import {
  addressesMissing,
  applyDefaults,
  parseSettings,
  RESOLUTIONS,
  resolutionSize,
  schema,
  type DisplayProfile,
  type Settings,
} from "./config.js";
import { buildHello, type LayoutSource } from "./hello.js";
import { checkLayout, type Layout } from "./layout.js";
import { buildPlotterManifest, type PlotterManifest } from "./plotter.js";
import {
  panelScreens,
  pickScreen,
  sharedNames,
  SCENE_PATH,
  screenPath,
  screensPath,
} from "./screens.js";
import { findSwitches, findTanks, starterLayout } from "./starter.js";
import { LayoutStore } from "./store.js";

const PLUGIN_ID = "signalk-espos-hmi";
// How long a scene waits for a panel to answer its PUT.
const PANEL_PUT_MS = 10_000;

function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

interface Resolved {
  layout: Layout;
  source: LayoutSource;
}

export default function (app: ServerAPI): Plugin {
  const version = packageVersion();
  let settings: Settings = applyDefaults({});
  let brokenLinks: string[] = [];
  let store: LayoutStore | null = null;
  // Open webapp pages per display, told when a new layout arrives.
  const listeners = new Map<string, Set<Response>>();

  const display = (id: unknown): DisplayProfile | undefined =>
    settings.displays.find((d) => d.id === id);

  /** The display whose layout `d` shows: itself, or the one it follows. */
  const owner = (d: DisplayProfile): DisplayProfile =>
    (d.layoutFrom === undefined ? undefined : display(d.layoutFrom)) ?? d;

  const layoutStore = (): LayoutStore => {
    store ??= new LayoutStore(app.getDataDirPath());
    return store;
  };

  const resolve = async (shown: DisplayProfile): Promise<Resolved> => {
    const d = owner(shown);
    const stored = await layoutStore().read(d.id);
    if (stored) return { layout: stored, source: "stored" };
    const { w, h } = resolutionSize(d.resolution);
    return {
      layout: starterLayout(
        d.name,
        w,
        h,
        findSwitches(app.getSelfPath("electrical.switches")),
        findTanks(app.getSelfPath("tanks")),
      ),
      source: "starter",
    };
  };

  const pings = new Map<Response, NodeJS.Timeout>();

  // The server drops a plugin's providers when it stops it, so each start
  // registers again; a provider still asked while stopped answers nothing.
  let running = false;
  // Counts starts and stops, so work begun in one run cannot change the
  // state of a later one.
  let run = 0;
  // Numbers scenes as they come in; `acting` is the latest one that
  // switched anything, so a slow scene cannot undo a later one and a
  // scene with nowhere to go overtakes nothing.
  let scenes = 0;
  let acting = 0;
  // The latest scene published; one that failed everywhere publishes nothing.
  let published = 0;
  // Count layout pushes and settings saves: a screen looked up in a layout
  // that changed meanwhile may not be in the new one. Per display, so a
  // push to one does not drop the work of another; a scene looks at every
  // display, so `sceneRev` counts every change.
  let settingsRev = 0;
  let sceneRev = 0;
  const displayRevs = new Map<string, number>();
  const revOf = (id: string): string =>
    `${settingsRev}:${displayRevs.get(id) ?? 0}`;
  // Built per request: it lists the displays, which the settings change.
  const plotterManifest = (): PlotterManifest =>
    buildPlotterManifest(version, settings.displays);
  const registerPlotterExtension = (): void => {
    const refuse = (): Promise<never> =>
      Promise.reject(new Error(`${PLUGIN_ID} is read-only for chartplotters`));
    try {
      app.registerResourceProvider({
        type: "plotterExtensions",
        methods: {
          listResources: () =>
            Promise.resolve(running ? { [PLUGIN_ID]: plotterManifest() } : {}),
          getResource: (id: string) =>
            running && id === PLUGIN_ID
              ? Promise.resolve(plotterManifest())
              : Promise.reject(
                  new Error(`No such plotterExtensions resource: ${id}`),
                ),
          setResource: refuse,
          deleteResource: refuse,
        },
      });
    } catch (err) {
      app.error(`not offered to chartplotters: ${(err as Error).message}`);
    }
  };

  const send = (res: Response, text: string): void => {
    if (res.writableEnded) return;
    res.write(text);
    // Signal K compresses responses; without a flush an event can wait in
    // the compressor's buffer indefinitely.
    (res as Response & { flush?: () => void }).flush?.();
  };

  /** Tells the pages of `source` and of every display following it. */
  const notify = (source: DisplayProfile, name: string): void => {
    sceneRev++;
    for (const d of settings.displays) {
      if (owner(d).id !== source.id) continue;
      displayRevs.set(d.id, (displayRevs.get(d.id) ?? 0) + 1);
      chosen.delete(d.id);
      publishScreens(d).catch((err: unknown) => {
        app.error(`screens ${d.id}: ${(err as Error).message}`);
      });
      for (const res of listeners.get(d.id) ?? []) {
        send(res, `event: layout\ndata: ${JSON.stringify({ name })}\n\n`);
      }
    }
  };

  // The screen last chosen over Signal K for each display; a new layout
  // starts on its first screen again.
  const chosen = new Map<string, string>();
  // A plugin cannot take a PUT handler back, so each display gets one per
  // run and it looks the display up on every call.
  const handled = new Set<string>();

  const screenIds = async (d: DisplayProfile): Promise<string[]> =>
    (await resolve(d)).layout.screens.map((s) => s.id);

  const done = (statusCode: number, message?: string): ActionResult => ({
    state: "COMPLETED",
    statusCode,
    ...(message === undefined ? {} : { message }),
  });

  /** Publishes the screens of `d` and the one it shows. */
  const publishScreens = async (d: DisplayProfile): Promise<void> => {
    const began = run;
    const rev = revOf(d.id);
    const ids = await screenIds(d);
    // A layout that changed meanwhile is published by its own change.
    if (!running || began !== run || rev !== revOf(d.id)) return;
    app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          values: [
            { path: screensPath(d.id) as Path, value: ids },
            {
              path: screenPath(d.id) as Path,
              value: chosen.get(d.id) ?? ids[0] ?? null,
            },
          ],
        },
      ],
    });
  };

  const describeScreens = (): void => {
    const meta = settings.displays.flatMap((d) => [
      {
        path: screenPath(d.id) as Path,
        value: {
          description: `Screen shown on ${d.name}; PUT a screen id, "next" or "prev"`,
          // It changes only when someone chooses; silence is no failure.
          updateContract: "event" as const,
        },
      },
      {
        path: screensPath(d.id) as Path,
        value: {
          description: `Screens of ${d.name}'s layout`,
          updateContract: "event" as const,
        },
      },
    ]);
    meta.push({
      path: SCENE_PATH as Path,
      value: {
        description: "PUT a screen id to show it on every display that has it",
        updateContract: "event" as const,
      },
    });
    app.handleMessage(PLUGIN_ID, { updates: [{ meta }] });
  };

  /** Shows screen `id` on the open pages of `d`. */
  const showScreen = (d: DisplayProfile, id: string): void => {
    chosen.set(d.id, id);
    for (const res of listeners.get(d.id) ?? []) {
      send(res, `event: screen\ndata: ${JSON.stringify({ id })}\n\n`);
    }
    app.handleMessage(PLUGIN_ID, {
      updates: [{ values: [{ path: screenPath(d.id) as Path, value: id }] }],
    });
  };

  const registerScreenHandlers = (): void => {
    for (const d of settings.displays) {
      if (handled.has(d.id)) continue;
      handled.add(d.id);
      const id = d.id;
      app.registerPutHandler(
        "vessels.self",
        screenPath(id),
        (_context, _path, value, cb) => {
          const now = display(id);
          if (!running || !now) return done(404, "no such display");
          const began = run;
          const rev = revOf(id);
          screenIds(now)
            .then((ids) => {
              if (began !== run) {
                cb(done(503, "the plugin restarted"));
                return;
              }
              if (rev !== revOf(id)) {
                cb(done(409, "the layout changed; try again"));
                return;
              }
              // A tap and a page's ?screen= are not reported, so "next"
              // goes on from the published screen: the last choice, or
              // the first screen.
              const pick = pickScreen(ids, chosen.get(id) ?? ids[0], value);
              if (pick === null) {
                cb(done(400, `no screen ${JSON.stringify(value)}`));
                return;
              }
              showScreen(now, pick);
              cb(done(200));
            })
            .catch((err: unknown) => {
              app.error(`screen ${id}: ${(err as Error).message}`);
              cb(done(500, "could not read the layout"));
            });
          return { state: "PENDING" };
        },
        PLUGIN_ID,
      );
    }
  };

  /**
   * PUTs `value` to a panel's `path` and tells whether the panel took it,
   * refused it, or did not answer in time (and may still switch). The
   * server may answer PENDING first and the result later, or answer with
   * an error status instead of failing.
   */
  const putPanel = (
    path: string,
    value: string,
  ): Promise<"took" | "refused" | "silent"> =>
    new Promise((resolveTook) => {
      let settled = false;
      const settle = (r: "took" | "refused" | "silent"): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveTook(r);
      };
      const timer = setTimeout(() => settle("silent"), PANEL_PUT_MS);
      // The server's replies carry state and statusCode; its typings
      // give the update callback no argument.
      const final = (r: unknown): void => {
        const { state, statusCode } = (r ?? {}) as {
          state?: unknown;
          statusCode?: unknown;
        };
        if (state === "PENDING") return;
        settle(
          state === "COMPLETED" &&
            typeof statusCode === "number" &&
            statusCode >= 200 &&
            statusCode < 300
            ? "took"
            : "refused",
        );
      };
      const update = final as () => void;
      app
        .putSelfPath(path, value, update)
        .then(final)
        .catch((err: unknown) => {
          // The server can reject after the PUT went out (its PENDING
          // update failing), so the panel may still switch.
          app.error(`${path}: ${(err as Error).message}`);
          settle("silent");
        });
    });

  /**
   * Shows screen `id` on every display that has it. Returns the displays
   * that took it and the panels that did not, or what came in between: a
   * restart, a later scene, or a layout change before anything switched.
   * `changed` marks a layout change while the panels answered, `sent` a
   * restart after the scene went out. Each entry of `failed` says why.
   */
  const showScene = async (
    id: string,
    began: number,
    seq: number,
  ): Promise<
    | {
        shown: number;
        failed: string[];
        changed: boolean;
        // nothing went out, and no layout was left unread
        nowhere?: boolean;
      }
    | "restarted"
    | "sent"
    | "later"
    | "changed"
  > => {
    const rev = sceneRev;
    const mine: DisplayProfile[] = [];
    // One layout that cannot be read takes only its own display out.
    const unread: string[] = [];
    for (const d of settings.displays) {
      try {
        if ((await screenIds(d)).includes(id)) mine.push(d);
      } catch (err) {
        app.error(`scene ${d.id}: ${(err as Error).message}`);
        unread.push(`${d.id} (layout unreadable)`);
      }
    }
    if (began !== run) return "restarted";
    if (rev !== sceneRev) return "changed";
    const own = new Set(settings.displays.map((d) => d.id));
    const tree = app.getSelfPath("displays");
    const panels = panelScreens(tree, own).filter((p) =>
      p.screens.includes(id),
    );
    // A panel named like one of these displays shares its paths; it cannot
    // be told apart, so the answer names it instead of passing it over.
    // This plugin's own display of that name is still shown, so the answer
    // says the panel is the one that may have been passed over.
    const ours = new Set(mine.map((d) => d.id));
    const shared: string[] = [];
    for (const name of sharedNames(tree, own, id, PLUGIN_ID)) {
      shared.push(
        ours.has(name)
          ? `${name} (shown here, but another source writes its screens: a panel with the same name may not have switched)`
          : `${name} (another source writes its screens, likely a panel with the same name)`,
      );
    }
    if (mine.length === 0 && panels.length === 0) {
      return {
        shown: 0,
        failed: [...unread, ...shared],
        changed: false,
        nowhere: unread.length === 0,
      };
    }
    if (seq < acting) return "later";
    acting = seq;
    for (const d of mine) showScreen(d, id);
    const took = await Promise.all(
      panels.map((p) => putPanel(screenPath(p.id), id)),
    );
    if (began !== run) return "sent";
    const failed = panels.flatMap((p, i) =>
      took[i] === "took"
        ? []
        : [`${p.id} (${took[i] === "silent" ? "no answer yet" : "refused"})`],
    );
    return {
      shown: mine.length + took.filter((t) => t === "took").length,
      failed: [...unread, ...shared, ...failed],
      // The displays stay switched, but the layout they were picked from
      // is gone, so the scene does not count as shown.
      changed: rev !== sceneRev,
    };
  };

  const registerSceneHandler = (): void => {
    if (handled.has(SCENE_PATH)) return;
    handled.add(SCENE_PATH);
    app.registerPutHandler(
      "vessels.self",
      SCENE_PATH,
      (_context, _path, value, cb) => {
        if (!running) return done(404, "not running");
        if (typeof value !== "string" || value === "") {
          return done(400, "a screen id");
        }
        const began = run;
        const seq = ++scenes;
        showScene(value, began, seq)
          .then((r) => {
            if (r === "sent") {
              cb(
                done(
                  503,
                  "the plugin restarted after the scene went out; check the panels",
                ),
              );
              return;
            }
            if (r === "restarted" || began !== run) {
              cb(done(503, "the plugin restarted"));
              return;
            }
            if (r === "later") {
              cb(done(409, "a later scene came first"));
              return;
            }
            if (r === "changed") {
              cb(done(409, "a layout changed; try again"));
              return;
            }
            const { shown, failed, changed } = r;
            if (changed) {
              // Some displays may have switched; say which did not, so a
              // caller knows what to put right before trying again.
              const not = failed.length ? `; not on ${failed.join(", ")}` : "";
              cb(
                done(
                  409,
                  `a layout changed while the panels answered; shown on ${shown}${not}`,
                ),
              );
              return;
            }
            // Sent nowhere: a screen only another source lists is still
            // one this plugin has no display for.
            if (shown === 0 && (failed.length === 0 || r.nowhere === true)) {
              const why = failed.length ? `; ${failed.join(", ")}` : "";
              cb(
                done(
                  400,
                  `no display has screen ${JSON.stringify(value)}${why}`,
                ),
              );
              return;
            }
            if (shown === 0) {
              cb(done(502, `no display took it: ${failed.join(", ")}`));
              return;
            }
            // A later scene that answered sooner keeps the published name.
            if (seq > published) {
              published = seq;
              app.handleMessage(PLUGIN_ID, {
                updates: [{ values: [{ path: SCENE_PATH as Path, value }] }],
              });
            }
            // The displays that took it stay switched; the message names
            // the ones that did not.
            cb(
              failed.length === 0
                ? done(200)
                : done(200, `not shown on ${failed.join(", ")}`),
            );
          })
          .catch((err: unknown) => {
            app.error(`scene: ${(err as Error).message}`);
            cb(done(500, "could not read a layout"));
          });
        return { state: "PENDING" };
      },
      PLUGIN_ID,
    );
  };

  const announceScreens = (): void => {
    registerScreenHandlers();
    registerSceneHandler();
    describeScreens();
    for (const d of settings.displays) {
      publishScreens(d).catch((err: unknown) => {
        app.error(`screens ${d.id}: ${(err as Error).message}`);
      });
    }
  };

  /** Tells every open page to start again: its display may be gone. */
  const notifyAll = (): void => {
    for (const set of listeners.values()) {
      for (const res of set) send(res, "event: settings\ndata: {}\n\n");
    }
  };

  const showStatus = async (): Promise<void> => {
    const parts: string[] = [];
    for (const d of settings.displays) {
      const { w, h } = resolutionSize(d.resolution);
      const source = owner(d);
      if (source.id !== d.id) {
        parts.push(`${d.name} (${w}×${h}, shows ${source.name})`);
        continue;
      }
      let state = "starter layout";
      try {
        if (await layoutStore().read(d.id)) state = "own layout";
      } catch {
        state = "layout unreadable";
      }
      parts.push(`${d.name} (${w}×${h}, ${state})`);
    }
    if (brokenLinks.length > 0) {
      parts.push(
        `${brokenLinks.join(", ")}: the display to follow is gone, own layout shown`,
      );
    }
    app.setPluginStatus(parts.join("; "));
  };

  return {
    id: PLUGIN_ID,
    name: "espOS HMI",
    description:
      "Touchscreen helm display for layouts made in the espOS HMI designer",
    schema: () => schema,

    start: (raw: unknown) => {
      running = true;
      run++;
      registerPlotterExtension();
      const parsed = parseSettings(raw);
      ({ settings, brokenLinks } = parsed);
      // Layouts are stored by address. One made from the name would move
      // with a rename and orphan the layout, so the first one made is kept.
      if (addressesMissing(raw, settings)) {
        app.savePluginOptions(
          { ...(raw as object), ...parsed.toSave },
          (err) => {
            if (err) app.error(`saving display addresses: ${err.message}`);
          },
        );
      }
      showStatus().catch((err: unknown) => {
        app.setPluginError(`status: ${(err as Error).message}`);
      });
      announceScreens();
    },

    stop: () => {
      running = false;
      run++;
      chosen.clear();
      // The server drops a plugin's PUT handlers when it stops it, so the
      // next start registers them again.
      handled.clear();
      for (const ping of pings.values()) clearInterval(ping);
      pings.clear();
      for (const set of listeners.values()) {
        for (const res of set) res.end();
      }
      listeners.clear();
    },

    registerWithRouter(router: PluginRouter) {
      // Reading is for everyone who may read the server; pushing a layout
      // is the admin's, as on the designer. Servers before 2.34 have no
      // access() and gate no plugin route.
      const readable =
        typeof router.access === "function"
          ? router.access("readonly")
          : router;

      readable.get("/displays", (_req: Request, res: Response) => {
        res.json({
          displays: settings.displays.map((d) => ({
            ...d,
            ...resolutionSize(d.resolution),
          })),
        });
      });

      readable.get(
        "/displays/:id/hello",
        async (req: Request, res: Response) => {
          const d = display(req.params.id);
          if (!d) {
            res.status(404).json({ error: "no such display" });
            return;
          }
          try {
            const { layout, source } = await resolve(d);
            res.json(buildHello(d, version, layout.name, source));
          } catch (err) {
            app.error(`hello ${d.id}: ${(err as Error).message}`);
            res.status(500).json({ error: "could not read the layout" });
          }
        },
      );

      readable.get(
        "/displays/:id/layout",
        async (req: Request, res: Response) => {
          const d = display(req.params.id);
          if (!d) {
            res.status(404).json({ error: "no such display" });
            return;
          }
          try {
            const { layout, source } = await resolve(d);
            res.set("X-Layout-Source", source).json(layout);
          } catch (err) {
            app.error(`layout ${d.id}: ${(err as Error).message}`);
            res.status(500).json({ error: "could not read the layout" });
          }
        },
      );

      // Same answer shape as a panel's POST /layout, so the designer reads
      // both alike.
      router.post(
        "/displays/:id/layout",
        async (req: Request, res: Response) => {
          const d = display(req.params.id);
          if (!d) {
            res.status(404).json({ ok: false, err: "no such display" });
            return;
          }
          const source = owner(d);
          // Writing through to the source would change every display that
          // follows it; the designer pushes to the source on purpose.
          if (source.id !== d.id) {
            res.status(409).json({
              ok: false,
              err: `${d.name} shows ${source.name}'s layout`,
              layoutFrom: source.id,
            });
            return;
          }
          const check = checkLayout(req.body);
          if (!check.ok) {
            res.status(400).json({ ok: false, err: check.err });
            return;
          }
          const began = run;
          try {
            await layoutStore().write(d.id, check.layout);
          } catch (err) {
            app.error(`store ${d.id}: ${(err as Error).message}`);
            res
              .status(500)
              .json({ ok: false, err: "could not store the layout" });
            return;
          }
          // Stored either way; a restart meanwhile reads it afresh, and its
          // choices are not this push's to clear.
          if (began === run) notify(d, check.layout.name);
          void showStatus();
          res.json({
            ok: true,
            name: check.layout.name,
            screens: check.layout.screens.length,
            widgets: check.widgets,
          });
        },
      );

      router.get("/settings", (_req: Request, res: Response) => {
        res.json({ displays: settings.displays, resolutions: RESOLUTIONS });
      });

      router.put("/settings", (req: Request, res: Response) => {
        const body: unknown = req.body;
        if (
          typeof body !== "object" ||
          body === null ||
          !Array.isArray((body as { displays?: unknown }).displays)
        ) {
          res.status(400).json({ ok: false, err: "displays missing" });
          return;
        }
        const parsed = parseSettings(body);
        app.savePluginOptions(parsed.toSave, (err) => {
          if (err) {
            app.error(`saving settings: ${err.message}`);
            res
              .status(500)
              .json({ ok: false, err: "could not save the settings" });
            return;
          }
          ({ settings, brokenLinks } = parsed);
          settingsRev++;
          sceneRev++;
          chosen.clear();
          announceScreens();
          notifyAll();
          void showStatus();
          res.json({ ok: true, displays: settings.displays });
        });
      });

      readable.get("/displays/:id/events", (req: Request, res: Response) => {
        const d = display(req.params.id);
        if (!d) {
          res.status(404).end();
          return;
        }
        res.set({
          "Content-Type": "text/event-stream",
          // no-transform keeps the compression middleware off the stream.
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        // A comment line every 25 s keeps proxies from closing a quiet stream.
        pings.set(
          res,
          setInterval(() => send(res, ": ping\n\n"), 25000),
        );
        const set = listeners.get(d.id) ?? new Set<Response>();
        set.add(res);
        listeners.set(d.id, set);
        // A page that opens later shows what was chosen before it.
        const current = chosen.get(d.id);
        if (current !== undefined) {
          send(
            res,
            `event: screen\ndata: ${JSON.stringify({ id: current })}\n\n`,
          );
        }
        res.on("close", () => {
          clearInterval(pings.get(res));
          pings.delete(res);
          set.delete(res);
        });
      });
    },
  };
}
