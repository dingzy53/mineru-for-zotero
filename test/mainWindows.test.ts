import { assert } from "chai";
import { createMainWindows } from "../src/modules/mainWindows";

function fakeWindow(ready = true) {
  const listeners = new Set<() => void>();
  const win = {
    document: {
      readyState: ready ? "complete" : "loading",
      addEventListener(_name: string, fn: () => void) {
        listeners.add(fn);
      },
      removeEventListener(_name: string, fn: () => void) {
        listeners.delete(fn);
      },
    },
  } as unknown as _ZoteroTypes.MainWindow;
  return { win, listeners };
}

describe("main windows", function () {
  it("attaches once and keeps the first window when closing the second", async function () {
    const first = fakeWindow().win;
    const second = fakeWindow().win;
    const live: Window[] = [];
    const windows = createMainWindows(
      async (win) => {
        live.push(win);
      },
      (win) => {
        live.splice(live.indexOf(win), 1);
      },
    );
    await Promise.all([
      windows.load(first),
      windows.load(first),
      windows.load(second),
    ]);
    assert.deepEqual(live, [first, second]);
    windows.unload(second);
    assert.deepEqual(live, [first]);
    windows.closeAll();
    assert.isEmpty(live);
  });

  it("retires a pending window even when it never becomes ready", async function () {
    const { win, listeners } = fakeWindow(false);
    let count = 0;
    const windows = createMainWindows(
      async () => {
        count++;
      },
      () => {},
    );
    const loading = windows.load(win);
    assert.equal(listeners.size, 1);
    windows.closeAll();
    await loading;
    assert.equal(count, 0);
    assert.equal(listeners.size, 0);
  });

  it("ignores late toolbar assets after unload and reload", async function () {
    const { win } = fakeWindow();
    let release!: () => void;
    const assets = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    const windows = createMainWindows(
      async (_win, current) => {
        await assets;
        if (current()) count++;
      },
      () => {},
    );
    const loading = windows.load(win);
    await Promise.resolve();
    windows.unload(win);
    const reopened = windows.load(win);
    release();
    await Promise.all([loading, reopened]);
    assert.equal(count, 1);
    windows.closeAll();
  });
});
