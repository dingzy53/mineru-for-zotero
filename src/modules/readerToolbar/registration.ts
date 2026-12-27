import {
  destroyReaderOverlaysByReaderID,
  readerOverlayNeedsWindowSync,
  renderReaderOverlayForReader,
} from "../readerOverlay";
import { ensureReaderToolbarAssetsLoaded } from "./assets";
import {
  cleanupWindowBindings,
  destroyButtonBinding,
  ensureButtonBinding,
  getButtonBindingsSnapshot,
  getWindowReaders,
} from "./binding";
import { createReaderToolbarPanelStore } from "./store";
import type {
  ReaderToolbarPanelStore,
  ReaderToolbarRegistration,
  WindowToolbarRegistration,
} from "./types";

const panelStore = createReaderToolbarPanelStore();

/** Registers MinerU toolbar button integration for a Zotero main window. */
export async function registerReaderToolbar(
  win: _ZoteroTypes.MainWindow,
  isCurrent: () => boolean = () => !win.closed,
): Promise<void> {
  await ensureReaderToolbarAssetsLoaded();
  if (!isCurrent()) return;

  addon.data.readerToolbar ??= {
    windows: new WeakMap<Window, WindowToolbarRegistration>(),
    registeredWindows: new Set<Window>(),
  };

  if (addon.data.readerToolbar.registeredWindows.has(win)) {
    return;
  }

  const registration = registerReaderToolbarWindow(win, panelStore);
  addon.data.readerToolbar.windows.set(win, registration);
  addon.data.readerToolbar.registeredWindows.add(win);
}

/** Unregisters toolbar integration for a single window or all registered windows. */
export function unregisterReaderToolbar(win?: Window): void {
  const registration = addon.data.readerToolbar;
  if (!registration) {
    return;
  }

  if (win && registration.registeredWindows.has(win)) {
    registration.windows.get(win)?.cleanup();
    registration.windows.delete(win);
    registration.registeredWindows.delete(win);
  }

  if (!win) {
    for (const registeredWindow of registration.registeredWindows) {
      registration.windows.get(registeredWindow)?.cleanup();
    }
    registration.registeredWindows.clear();
  }

  if (!win || registration.registeredWindows.size === 0) {
    addon.data.readerToolbar = undefined;
    for (const [readerInstanceID] of getButtonBindingsSnapshot()) {
      destroyButtonBinding(readerInstanceID);
    }
    panelStore.clear();
  }
}

/** Starts observer- and timer-based toolbar synchronization for a Zotero main window. */
export function registerReaderToolbarWindow(
  win: _ZoteroTypes.MainWindow,
  store: ReaderToolbarPanelStore = panelStore,
): WindowToolbarRegistration {
  let timer = 0;
  let pending: number | undefined;
  let destroyed = false;
  const sync = () => {
    if (pending !== undefined) {
      win.clearTimeout(pending);
      pending = undefined;
    }
    if (!destroyed) syncWindowToolbar(win, store);
  };
  // Zotero mutates the main document for item lists and sidebars too. Bound
  // the scan rate without postponing it indefinitely during continuous edits.
  const observer = new win.MutationObserver(() => {
    if (!destroyed && pending === undefined)
      pending = win.setTimeout(sync, 100);
  });

  /** Observes reader DOM mutations to identify toolbar insertion anchors. */
  const start = () => {
    if (destroyed) {
      return;
    }
    observer.observe(win.document.documentElement, {
      childList: true,
      subtree: true,
    });
    syncWindowToolbar(win, store);
    // Iframe changes can be invisible to the main document's observer.
    timer = win.setInterval(sync, 1000);
  };

  /** Stops observers, timers, and bindings held for this window. */
  const stop = () => {
    destroyed = true;
    observer.disconnect();
    if (pending !== undefined) {
      win.clearTimeout(pending);
      pending = undefined;
    }
    if (timer) {
      win.clearInterval(timer);
      timer = 0;
    }
    cleanupWindowBindings(win, store);
  };

  start();
  return { cleanup: stop };
}

/** Synchronizes toolbar bindings with currently open PDF readers in the window. */
export function syncWindowToolbar(
  win: _ZoteroTypes.MainWindow,
  store: ReaderToolbarPanelStore = panelStore,
): void {
  const readers = getWindowReaders(win);
  const activeIDs = new Set<string>();

  for (const reader of readers) {
    const binding = ensureButtonBinding(win, reader, store);
    if (binding) {
      activeIDs.add(reader._instanceID);
      if (readerOverlayNeedsWindowSync(reader)) {
        void renderReaderOverlayForReader(reader);
      }
    }
  }

  for (const [readerInstanceID, binding] of getButtonBindingsSnapshot()) {
    if (binding.win !== win) {
      continue;
    }
    if (!activeIDs.has(readerInstanceID)) {
      destroyButtonBinding(readerInstanceID);
      destroyReaderOverlaysByReaderID(readerInstanceID);
      store.delete(readerInstanceID);
    }
  }
}
