/**
 * The way back in when a plugin breaks this window: paused, this tab runs no plugin code until its
 * person turns plugins back on in Settings → Plugins. The crash screen's button pauses them, as do
 * Ctrl+Alt+Shift+P, `?plugins=off` in the address, and reloading a tab that froze as they started.
 */
const PAUSED_KEY = "t3code:plugins-paused";
const STARTING_KEY = "t3code:plugins-starting";
const PARAM = "plugins";

let paused = false;

/** Whether this window started without its plugins. */
export const pluginsPaused = (): boolean => paused;

function addressWith(param: "off" | null): string {
  const url = new URL(window.location.href);
  if (param === null) url.searchParams.delete(PARAM);
  else url.searchParams.set(PARAM, param);
  return url.href;
}

/** Reads the pause once at startup, before any plugin code runs and before the router starts. */
export function readPluginsPause(): boolean {
  const asked = new URLSearchParams(window.location.search).get(PARAM) === "off";
  paused = asked;
  try {
    paused ||=
      sessionStorage.getItem(PAUSED_KEY) !== null || sessionStorage.getItem(STARTING_KEY) !== null;
    sessionStorage.removeItem(STARTING_KEY);
    if (paused) sessionStorage.setItem(PAUSED_KEY, "1");
    // The tab remembers it from here. Left in the address, it would pause plugins again whenever
    // the person comes back to this page through the tab's history.
    if (asked) window.history.replaceState(window.history.state, "", addressWith(null));
  } catch {
    // Without storage the address alone decides.
  }
  // A plugin can hide even the crash screen, and the desktop app shows no address to change.
  window.addEventListener("keydown", pauseByKeys, true);
  return paused;
}

/** The app rendered with its plugins, or the page is left in good order. */
export function pluginsStarted(): void {
  try {
    sessionStorage.removeItem(STARTING_KEY);
  } catch {
    // Then nothing was marked either.
  }
}

/** Marks this tab until `pluginsStarted`. A page that freezes before never gets to remove it. */
export function pluginsStarting(): void {
  try {
    sessionStorage.setItem(STARTING_KEY, "1");
    window.addEventListener("pagehide", pluginsStarted, { once: true });
  } catch {
    // Without storage a frozen start is not noticed; the address still pauses plugins.
  }
}

function reloadAt(address: string): void {
  // Assigning the address the window already has would not load it again.
  if (address === window.location.href) window.location.reload();
  else window.location.replace(address);
}

export function pausePlugins(): void {
  try {
    sessionStorage.setItem(PAUSED_KEY, "1");
    reloadAt(window.location.href);
  } catch {
    reloadAt(addressWith("off"));
  }
}

function pauseByKeys(event: KeyboardEvent): void {
  const { altKey, code, ctrlKey, metaKey, shiftKey } = event;
  if (code !== "KeyP" || !altKey || !shiftKey || !(ctrlKey || metaKey)) return;
  event.preventDefault();
  pausePlugins();
}

export function resumePlugins(): void {
  try {
    sessionStorage.removeItem(PAUSED_KEY);
  } catch {
    // Nothing was kept.
  }
  reloadAt(addressWith(null));
}
