// The settings panel of a chartplotter tile: which display, which screen,
// and whether its switches work. Taps only, so it works without a keyboard.

import "./tile-config.css";

import { connectExtension } from "signalk-plotterext-bus/extension";

import type { Layout } from "../../src/layout.js";
import { parseTileConfig, type TileConfig } from "./tile-model.js";

const PLUGIN = "/plugins/signalk-espos-hmi";

interface DisplayInfo {
  id: string;
  name: string;
}

const root = document.getElementById("root") as HTMLElement;

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: "same-origin" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

function choices<T extends string | boolean>(
  group: string,
  items: { value: T; label: string }[],
  selected: T,
  pick: (v: T) => void,
): HTMLElement {
  return el(
    "div",
    { className: "choices" },
    ...items.map((item) => {
      const b = el("button", {
        id: `${group}-${item.value}`,
        type: "button",
        className: "choice",
        textContent: item.label,
      });
      b.setAttribute("aria-pressed", String(item.value === selected));
      b.addEventListener("click", () => pick(item.value));
      return b;
    }),
  );
}

async function main(): Promise<void> {
  const client = await connectExtension();
  const draft: TileConfig = parseTileConfig(await client.state.get());
  const { displays } = await json<{ displays: DisplayInfo[] }>(
    `${PLUGIN}/displays`,
  );
  if (!displays.some((d) => d.id === draft.display)) {
    draft.display = displays[0]?.id ?? "";
    draft.screen = "";
  }
  let layout: Layout | null = null;
  let layoutError: string | null = null;
  let loading = false;
  let saveError: string | null = null;

  const loadLayout = async (): Promise<void> => {
    const display = draft.display;
    layout = null;
    layoutError = null;
    if (display === "") return;
    loading = true;
    try {
      const read = await json<Layout>(
        `${PLUGIN}/displays/${encodeURIComponent(display)}/layout`,
      );
      // A later tap on another display wins over a slower answer.
      if (display === draft.display) layout = read;
    } catch (err) {
      if (display === draft.display) layoutError = (err as Error).message;
    }
    if (display === draft.display) loading = false;
  };

  const render = (): void => {
    const parts: HTMLElement[] = [];
    if (displays.length > 1) {
      parts.push(
        el("h2", { textContent: "Display" }),
        choices(
          "display",
          displays.map((d) => ({ value: d.id, label: d.name })),
          draft.display,
          (id) => {
            draft.display = id;
            draft.screen = "";
            const read = loadLayout();
            render();
            void read.then(render);
          },
        ),
      );
    }
    parts.push(el("h2", { textContent: "Screen" }));
    if (layout) {
      const screens = layout.screens;
      const current = screens.some((s) => s.id === draft.screen)
        ? draft.screen
        : (screens[0]?.id ?? "");
      parts.push(
        choices(
          "screen",
          screens.map((s) => ({
            value: s.id,
            label: `${s.title ?? s.id} · ${s.widgets.length}`,
          })),
          current,
          (id) => {
            draft.screen = id;
            render();
          },
        ),
        el("p", {
          className: "hint",
          textContent:
            "The tile shows the widgets of this screen, cut to their own size. A screen made for the chart with one to four widgets fits best.",
        }),
      );
    } else {
      parts.push(
        el("p", {
          className: "hint",
          textContent: loading
            ? "Reading the layout…"
            : layoutError
              ? `The layout could not be read: ${layoutError}`
              : "No display is set up in espOS HMI.",
        }),
      );
    }
    parts.push(
      el("h2", { textContent: "Switches" }),
      choices(
        "switches",
        [
          { value: false, label: "Show values only" },
          { value: true, label: "Switch from the chart" },
        ],
        draft.interactive,
        (on) => {
          draft.interactive = on;
          render();
        },
      ),
      el("h2", { textContent: "Background" }),
      choices(
        "background",
        [
          { value: false, label: "See-through" },
          { value: true, label: "Solid" },
        ],
        draft.solid,
        (on) => {
          draft.solid = on;
          render();
        },
      ),
      el("p", {
        className: "hint",
        textContent:
          "See-through suits the chart, solid is easier to read in a side panel.",
      }),
    );
    const save = el("button", {
      id: "save",
      type: "button",
      className: "save",
      textContent: "Save",
    });
    save.disabled = !layout;
    save.addEventListener("click", () => {
      if (!layout) return;
      saveError = null;
      const screen =
        layout?.screens.find((s) => s.id === draft.screen)?.id ??
        layout?.screens[0]?.id ??
        "";
      client.state
        .set({
          display: draft.display,
          screen,
          interactive: draft.interactive,
          solid: draft.solid,
        })
        .then(() => client.call("ui.closePanel"))
        .catch((err: unknown) => {
          saveError = (err as Error).message;
          render();
        });
    });
    const cancel = el("button", { type: "button", textContent: "Cancel" });
    cancel.addEventListener("click", () => {
      client.call("ui.closePanel").catch(() => undefined);
    });
    if (saveError !== null) {
      parts.push(
        el("p", {
          className: "hint error",
          textContent: `Not saved: ${saveError}`,
        }),
      );
    }
    parts.push(el("div", { className: "actions" }, cancel, save));
    // The buttons are made anew, so the one in use hands its focus on: a
    // keyboard user would otherwise start again from the top.
    const focused = document.activeElement?.id;
    root.replaceChildren(...parts);
    if (focused) document.getElementById(focused)?.focus();
  };

  await loadLayout();
  render();
}

main().catch((err: unknown) => {
  root.textContent = `Not connected to the chartplotter: ${(err as Error).message}`;
});
