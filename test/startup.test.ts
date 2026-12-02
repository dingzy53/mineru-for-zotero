import { config } from "../package.json";
import { assert } from "chai";

describe("startup", function () {
  it("should have plugin instance defined", function () {
    assert.isNotEmpty(Zotero[config.addonInstance]);
  });

  // The plugin's code runs in Zotero's plugin sandbox, not in this test
  // window: a bare `new AbortController()` passed every test here and failed
  // every upload in a real install. Check the fallback where the code runs.
  it("gets a working AbortController in the plugin sandbox", async function () {
    const Cu = Components.utils as unknown as {
      getGlobalForObject(object: object): object;
      evalInSandbox(source: string, sandbox: object): unknown;
    };
    const sandbox = Cu.getGlobalForObject(
      Zotero[config.addonInstance].hooks as object,
    );
    // Same lookup as src/modules/mineruClient/abort.ts
    const result = await (Cu.evalInSandbox(
      `(async () => {
        const windows = Zotero.isMac
          ? [() => Services.appShell.hiddenDOMWindow, () => Zotero.getMainWindow()]
          : [() => Zotero.getMainWindow(), () => Services.appShell.hiddenDOMWindow];
        let Ctor = typeof AbortController === "function" ? AbortController : undefined;
        for (const getWindow of windows) {
          if (Ctor) break;
          try { Ctor = getWindow()?.AbortController; } catch {}
        }
        if (typeof Ctor !== "function") return "no AbortController";
        const controller = new Ctor();
        let heard = false;
        controller.signal.addEventListener("abort", () => { heard = true; }, { once: true });
        controller.abort();
        try {
          await fetch("data:text/plain,x", { signal: controller.signal });
          return "fetch ignored the signal";
        } catch (error) {
          return heard ? error.name : "listener not called";
        }
      })()`,
      sandbox,
    ) as Promise<string>);
    assert.equal(result, "AbortError");
  });

  it("does not inject the legacy item-context DOM menu", function () {
    const doc = Zotero.getMainWindow().document;

    assert.isNull(doc.getElementById("zotero-itemmenu-mineru-parse-pdf"));
    assert.isNull(
      doc.getElementById("zotero-itemmenu-mineru-parse-pdf-submenu"),
    );
  });

  it("registers the MinerU parse status item tree column after main window load", async function () {
    await waitForPluginInitialization();
    const win = Zotero.getMainWindow();

    await Zotero[config.addonInstance].hooks.onMainWindowLoad(win);
    const registeredDataKey =
      Zotero[config.addonInstance].data.itemTreeColumn?.registeredDataKey;

    try {
      assert.isString(registeredDataKey);
      assert.isTrue(
        Zotero.ItemTreeManager.isCustomColumn(registeredDataKey),
        "stored registered data key should be a custom column",
      );
    } finally {
      await Zotero[config.addonInstance].hooks.onMainWindowUnload(win);
    }
  });

  it("removes the main-window Fluent resource on window unload", async function () {
    const win = Zotero.getMainWindow();
    const href = `${config.addonRef}-mainWindow.ftl`;

    win.MozXULElement.insertFTLIfNeeded(href);
    assert.isNotNull(win.document.querySelector(`[href="${href}"]`));

    await Zotero[config.addonInstance].hooks.onMainWindowUnload(win);

    assert.isNull(win.document.querySelector(`[href="${href}"]`));
  });

  it("loads and removes the main-window stylesheet", async function () {
    await waitForPluginInitialization();
    const win = Zotero.getMainWindow();
    const href = `chrome://${config.addonRef}/content/zoteroPane.css`;

    await Zotero[config.addonInstance].hooks.onMainWindowLoad(win);

    try {
      assert.isNotNull(
        win.document.querySelector(`link[rel="stylesheet"][href="${href}"]`),
      );
    } finally {
      await Zotero[config.addonInstance].hooks.onMainWindowUnload(win);
    }

    assert.isNull(
      win.document.querySelector(`link[rel="stylesheet"][href="${href}"]`),
    );
  });
});

async function waitForPluginInitialization(): Promise<void> {
  const addonInstance = Zotero[config.addonInstance] as
    { data?: { initialized?: boolean } } | undefined;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (addonInstance?.data?.initialized) {
      return;
    }
    await Zotero.Promise.delay(20);
  }

  assert.fail("plugin did not finish initialization before timeout");
}
