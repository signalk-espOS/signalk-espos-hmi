import type { Plugin, PluginRouter, ServerAPI } from "@signalk/server-api";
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
import { buildPlotterManifest } from "./plotter.js";
import { findSwitches, findTanks, starterLayout } from "./starter.js";
import { LayoutStore } from "./store.js";

const PLUGIN_ID = "signalk-espos-hmi";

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

  // The server keeps a provider for its lifetime and has no way to remove
  // one, so it is registered once and answers nothing while stopped.
  let running = false;
  let providerRegistered = false;
  const plotterManifest = buildPlotterManifest(version);
  const registerPlotterTiles = (): void => {
    if (providerRegistered) return;
    providerRegistered = true;
    const refuse = (): Promise<never> =>
      Promise.reject(new Error(`${PLUGIN_ID} tiles are read-only`));
    try {
      app.registerResourceProvider({
        type: "plotterExtensions",
        methods: {
          listResources: () =>
            Promise.resolve(running ? { [PLUGIN_ID]: plotterManifest } : {}),
          getResource: (id: string) =>
            running && id === PLUGIN_ID
              ? Promise.resolve(plotterManifest)
              : Promise.reject(
                  new Error(`No such plotterExtensions resource: ${id}`),
                ),
          setResource: refuse,
          deleteResource: refuse,
        },
      });
    } catch (err) {
      app.error(`chartplotter tiles not offered: ${(err as Error).message}`);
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
    for (const d of settings.displays) {
      if (owner(d).id !== source.id) continue;
      for (const res of listeners.get(d.id) ?? []) {
        send(res, `event: layout\ndata: ${JSON.stringify({ name })}\n\n`);
      }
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
      registerPlotterTiles();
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
    },

    stop: () => {
      running = false;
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
          try {
            await layoutStore().write(d.id, check.layout);
          } catch (err) {
            app.error(`store ${d.id}: ${(err as Error).message}`);
            res
              .status(500)
              .json({ ok: false, err: "could not store the layout" });
            return;
          }
          notify(d, check.layout.name);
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
        res.on("close", () => {
          clearInterval(pings.get(res));
          pings.delete(res);
          set.delete(res);
        });
      });
    },
  };
}
