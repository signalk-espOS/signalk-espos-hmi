// The chartplotter around a page of this plugin (Plotter Extensions host,
// such as Freeboard-SK): the look it has, for a renderer to follow.

import type { ExtensionClient } from "signalk-plotterext-bus/extension";

export type ColorScheme = "light" | "dark" | null;
export type Theme = "auto" | "day" | "dark" | "night";

/** The light or dark theme in a host's `display` state, if it says. */
export function colorScheme(state: unknown): ColorScheme {
  const s = (state as { colorScheme?: unknown } | null)?.colorScheme;
  return s === "dark" || s === "light" ? s : null;
}

/** Night first, then the chartplotter's light or dark theme. */
export function hostTheme(night: boolean, scheme: ColorScheme): Theme {
  if (night) return "night";
  if (scheme === null) return "auto";
  return scheme === "dark" ? "dark" : "day";
}

/**
 * Reports the chartplotter's night mode, null while it has none to follow,
 * and its color scheme, now and on every change. Each is read on its own:
 * one the host fails to answer leaves the other followed. A host with
 * neither reports nothing, and the page keeps its own look.
 */
export async function followLook(
  client: ExtensionClient,
  onLook: (night: boolean | null, scheme: ColorScheme) => void,
): Promise<void> {
  let night: boolean | null = null;
  let scheme: ColorScheme = null;
  const setNight = (state: unknown): void => {
    night = (state as { enabled?: unknown } | null)?.enabled === true;
    onLook(night, scheme);
  };
  const setScheme = (state: unknown): void => {
    scheme = colorScheme(state);
    onLook(night, scheme);
  };
  const followNight = async (): Promise<void> => {
    await client.subscribe(["nightMode.changed"], (_n, p) => setNight(p));
    setNight(await client.nightMode.get());
  };
  const followScheme = async (): Promise<void> => {
    await client.subscribe(["display.changed"], (_n, p) => setScheme(p));
    setScheme(await client.display.get());
  };
  await Promise.allSettled([
    client.hasCapability("nightMode") ? followNight() : undefined,
    client.hasCapability("display") ? followScheme() : undefined,
  ]);
}
