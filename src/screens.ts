// Screens chosen over Signal K, as an espOS panel offers them: each display
// publishes displays.<id>.screens (its screen ids) and takes a PUT on
// displays.<id>.screen. displays.scene shows one screen id on every display
// that has it, panels included, so a scene such as "anchor" turns the whole
// helm at once.

/** Where a display's screen is chosen and its screens are listed. */
export const screenPath = (id: string): string => `displays.${id}.screen`;
export const screensPath = (id: string): string => `displays.${id}.screens`;
export const SCENE_PATH = "displays.scene";

/**
 * The screen a PUT of `value` asks for: an id of `screens`, or "next" and
 * "prev" from `current` (the first screen when there is none), wrapping
 * round. Null for anything else; an id wins over the words, so a screen
 * named "next" can still be chosen.
 */
export function pickScreen(
  screens: readonly string[],
  current: string | undefined,
  value: unknown,
): string | null {
  if (typeof value !== "string" || screens.length === 0) return null;
  if (screens.includes(value)) return value;
  if (value !== "next" && value !== "prev") return null;
  const at = current === undefined ? -1 : screens.indexOf(current);
  if (at < 0) return screens[0] ?? null;
  const step = value === "next" ? 1 : screens.length - 1;
  return screens[(at + step) % screens.length] ?? null;
}

/**
 * The other displays the server knows under displays.*: the espOS panels,
 * each with the screen ids it lists. `own` are this plugin's displays,
 * which it switches itself.
 */
export function panelScreens(
  tree: unknown,
  own: ReadonlySet<string>,
): Array<{ id: string; screens: string[] }> {
  if (typeof tree !== "object" || tree === null) return [];
  const out: Array<{ id: string; screens: string[] }> = [];
  for (const [id, node] of Object.entries(tree as Record<string, unknown>)) {
    if (own.has(id) || typeof node !== "object" || node === null) continue;
    const listed = (node as { screens?: { value?: unknown } }).screens?.value;
    if (!Array.isArray(listed)) continue;
    const screens = listed.filter((s): s is string => typeof s === "string");
    if (screens.length > 0) out.push({ id, screens });
  }
  return out;
}

/**
 * This plugin's displays whose screens path another source writes too
 * (an espOS panel whose hostname is the display's id) where some source
 * lists `screen`. The server keeps one entry per source under `values`
 * once there are two, and names the only one in `$source`; only another
 * source's list counts, so this plugin's own `selfSource` entry never
 * makes a display look shared.
 */
export function sharedNames(
  tree: unknown,
  own: ReadonlySet<string>,
  screen: string,
  selfSource: string,
): string[] {
  if (typeof tree !== "object" || tree === null) return [];
  const out: string[] = [];
  for (const [id, node] of Object.entries(tree as Record<string, unknown>)) {
    if (!own.has(id) || typeof node !== "object" || node === null) continue;
    const screens = (node as { screens?: unknown }).screens;
    if (typeof screens !== "object" || screens === null) continue;
    const { values, value, $source } = screens as {
      values?: unknown;
      value?: unknown;
      $source?: unknown;
    };
    // One writer has no `values`, only its `$source`: a panel alone when
    // this plugin could not publish the display's own list.
    const others =
      typeof values === "object" && values !== null
        ? Object.entries(values as Record<string, unknown>)
            .filter(([source]) => source !== selfSource)
            .map(([, v]) => (v as { value?: unknown } | null)?.value)
        : typeof $source === "string" && $source !== selfSource
          ? [value]
          : [];
    if (others.some((l) => Array.isArray(l) && l.includes(screen))) {
      out.push(id);
    }
  }
  return out;
}
