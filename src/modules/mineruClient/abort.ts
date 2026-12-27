/**
 * Zotero's plugin sandbox (`chrome/content/zotero/xpcom/plugins.js`) gets
 * `fetch` and `XMLHttpRequest` but no `AbortController`, so a bare
 * `new AbortController()` throws a ReferenceError there. Tests run in a
 * window, which has one, so only a real install shows the difference.
 *
 * This borrows the constructor from a chrome window when the global is
 * missing. Like Zotero itself: the hidden window first on macOS, where the
 * main window can be closed while Zotero keeps running, and the main window
 * first elsewhere.
 */
export type WindowSource = () => unknown;

type AbortControllerConstructor = new () => AbortController;

export function createAbortController(
  windows: WindowSource[] = defaultWindowSources(),
): AbortController | undefined {
  if (typeof AbortController === "function") {
    // eslint-disable-next-line no-restricted-syntax -- guarded by typeof
    return new AbortController();
  }
  for (const getWindow of windows) {
    try {
      const Ctor = (
        getWindow() as { AbortController?: AbortControllerConstructor } | null
      )?.AbortController;
      if (typeof Ctor === "function") {
        return new Ctor();
      }
    } catch {
      // No such window here (no hidden window off macOS, no main window
      // while it is closed on macOS): try the next one
    }
  }
  return undefined;
}

export function defaultWindowSources(): WindowSource[] {
  const hidden: WindowSource = () => Services.appShell.hiddenDOMWindow;
  const main: WindowSource = () => Zotero.getMainWindow();
  let isMac = false;
  try {
    isMac = Boolean(Zotero.isMac);
  } catch {
    // Outside Zotero (unit tests): order doesn't matter
  }
  return isMac ? [hidden, main] : [main, hidden];
}
