type MainWindow = _ZoteroTypes.MainWindow;

/** One registration per live window. A late asset load must not reattach
 * toolbar listeners to a window that has already closed or been reopened. */
export function createMainWindows(
  attach: (win: MainWindow, isCurrent: () => boolean) => Promise<void>,
  detach: (win: Window) => void,
) {
  const registrations = new Map<
    Window,
    { ready: Promise<void>; cancel: () => void }
  >();

  function load(win: MainWindow): Promise<void> {
    const current = registrations.get(win);
    if (current) return current.ready;
    if (win.closed) return Promise.resolve();
    const doc = win.document;
    const entry = { ready: Promise.resolve(), cancel: () => {} };
    const isCurrent = () => registrations.get(win) === entry && !win.closed;
    registrations.set(win, entry);
    const loaded = new Promise<void>((resolve) => {
      const finish = () => {
        doc.removeEventListener("readystatechange", check);
        resolve();
      };
      const check = () => {
        if (doc.readyState === "complete") finish();
      };
      entry.cancel = finish;
      doc.addEventListener("readystatechange", check);
      check();
    });
    entry.ready = loaded
      .then(async () => {
        if (isCurrent()) await attach(win, isCurrent);
      })
      .catch((error) => {
        if (isCurrent()) unload(win);
        throw error;
      });
    return entry.ready;
  }

  function unload(win: Window) {
    const entry = registrations.get(win);
    registrations.delete(win);
    entry?.cancel();
    detach(win);
  }

  function closeAll() {
    for (const win of registrations.keys()) unload(win);
  }

  return { load, unload, closeAll };
}
