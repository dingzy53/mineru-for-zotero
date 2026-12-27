import { getString, initLocale } from "./utils/locale";
import { registerItemMenu, registerToolsMenu } from "./modules/itemMenu";
import {
  registerMarkdownQueryApiEndpoint,
  unregisterMarkdownQueryApiEndpoint,
} from "./modules/markdownQuery/apiEndpoint";
import {
  registerItemTreeColumn,
  unregisterItemTreeColumn,
} from "./modules/itemTreeColumn";
import { registerPrefsScripts } from "./modules/preferenceScript";
import { destroyAllReaderOverlays } from "./modules/readerOverlay";
import {
  registerReaderToolbar,
  unregisterReaderToolbar,
} from "./modules/readerToolbar";
import { createMainWindows } from "./modules/mainWindows";
import { getAutoParsePageLimit } from "./utils/prefs";
import {
  isMinerUGeneratedAttachment,
  parseAttachment,
} from "./modules/parseManager";
import { getPdfPageCount } from "./modules/pdfPageCount";
import {
  ensureMcpToken,
  registerMcpEndpoint,
  unregisterMcpEndpoint,
} from "./modules/mcp/endpoint";
import { installBridge } from "./modules/mcp/bridge";
import { taskStore } from "./modules/taskStore";
import { removeOrphanResumeDirectories } from "./modules/taskResumeDirectory";
import { migrateResultStorage } from "./modules/storageLocation";

let notifierID: string | null = null;

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  if (!addon.data.alive) return;
  initLocale();

  // Before anything reads parse results (item column, query API, reader).
  try {
    const moved = await migrateResultStorage({
      log: (...args) => ztoolkit.log(...args),
    });
    if (moved > 0) {
      ztoolkit.log(`Moved ${moved} MinerU results into the data directory`);
    }
  } catch (error) {
    ztoolkit.log("MinerU result migration failed", error);
  }

  // Before anything can start a parse, which creates a resume directory.
  try {
    await taskStore.waitUntilLoaded();
    const { removed } = await removeOrphanResumeDirectories({
      hasTask: (taskID) => taskStore.getTask(taskID) !== undefined,
      log: (message) => ztoolkit.log(message),
    });
    if (removed.length > 0) {
      ztoolkit.log(`Removed ${removed.length} empty MinerU resume directories`);
    }
  } catch (error) {
    ztoolkit.log("MinerU resume cleanup failed", error);
  }

  if (!addon.data.alive) return;
  // Menus and the item tree column belong to Zotero, not a particular window.
  registerItemMenu();
  registerToolsMenu();
  await registerItemTreeColumn();
  if (!addon.data.alive) return;
  registerPreferencePane();
  registerMarkdownQueryApiEndpoint();
  ensureMcpToken();
  registerMcpEndpoint();
  // Only the stdio setup needs the file; the plugin works without it.
  installBridge().catch((error) => {
    ztoolkit.log(
      "MinerU MCP bridge install failed",
      error instanceof Error
        ? `${error.message}\n${error.stack ?? ""}`
        : String(error),
    );
    Zotero.logError(error as Error);
  });

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  if (!addon.data.alive) return;
  // Mark initialized as true to confirm plugin loading status
  // outside of the plugin (e.g. scaffold testing process)
  addon.data.initialized = true;

  notifierID = Zotero.Notifier.registerObserver(
    {
      notify: async (
        event: string,
        type: string,
        ids: Array<string | number>,
        _extraData: Record<string, any>,
      ) => {
        if (event === "add" && type === "item") {
          const limit = getAutoParsePageLimit();
          if (limit > 0) {
            const items = await Zotero.Items.getAsync(ids as number[]);
            for (const item of items) {
              if (item.isPDFAttachment()) {
                if (isMinerUGeneratedAttachment(item)) {
                  continue;
                }
                try {
                  let filePath =
                    (await item.getFilePathAsync?.()) || item.getFilePath?.();
                  if (!filePath) {
                    await Zotero.Promise.delay(800);
                    filePath =
                      (await item.getFilePathAsync?.()) || item.getFilePath?.();
                  }
                  if (!filePath) {
                    continue;
                  }
                  const pageCount = await getPdfPageCount(filePath);
                  if (!addon.data.alive) return;
                  if (pageCount > 0 && pageCount <= limit) {
                    parseAttachment(item).catch((e) =>
                      ztoolkit.log("Auto-parse failed", e),
                    );
                  }
                } catch (e) {
                  ztoolkit.log("Failed to check page count for auto-parse", e);
                }
              }
            }
          }
        }
      },
    },
    ["item"],
    "mineru-for-zotero",
  );
}

const mainWindows = createMainWindows(
  async (win, isCurrent) => {
    await Promise.all([
      Zotero.initializationPromise,
      Zotero.unlockPromise,
      Zotero.uiReadyPromise,
    ]);
    if (!isCurrent() || !addon.data.alive) return;
    win.MozXULElement.insertFTLIfNeeded(
      `${addon.data.config.addonRef}-mainWindow.ftl`,
    );
    insertMainWindowStylesheet(win);
    await registerReaderToolbar(win, isCurrent);
  },
  (win) => {
    unregisterReaderToolbar(win);
    removeMainWindowFTL(win);
    removeMainWindowStylesheet(win);
  },
);

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  if (addon.data.alive) await mainWindows.load(win);
}

function registerPreferencePane(): void {
  Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    src: rootURI + "content/preferences.xhtml",
    label: getString("prefs-title"),
    image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
  });
}

async function onMainWindowUnload(win: Window): Promise<void> {
  mainWindows.unload(win);
}

async function onAppShutdown(): Promise<void> {
  await taskStore.waitForPersistence();
}

async function onShutdown(): Promise<void> {
  addon.data.alive = false;
  mainWindows.closeAll();
  if (notifierID) {
    Zotero.Notifier.unregisterObserver(notifierID);
    notifierID = null;
  }
  unregisterReaderToolbar();
  unregisterMarkdownQueryApiEndpoint();
  unregisterMcpEndpoint();
  destroyAllReaderOverlays();
  unregisterItemTreeColumn();
  ztoolkit.unregisterAll();
  await onAppShutdown();
  // Remove addon object
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

function removeMainWindowFTL(win: Window): void {
  win.document
    .querySelector(`[href="${addon.data.config.addonRef}-mainWindow.ftl"]`)
    ?.remove();
}

function getMainWindowStylesheetHref(): string {
  return `chrome://${addon.data.config.addonRef}/content/zoteroPane.css`;
}

function insertMainWindowStylesheet(win: Window): void {
  const href = getMainWindowStylesheetHref();
  if (win.document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) {
    return;
  }

  const link = win.document.createElement("link");
  link.setAttribute("rel", "stylesheet");
  link.setAttribute("href", href);
  win.document.documentElement?.append(link);
}

function removeMainWindowStylesheet(win: Window): void {
  win.document
    .querySelector(
      `link[rel="stylesheet"][href="${getMainWindowStylesheetHref()}"]`,
    )
    ?.remove();
}

/**
 * Dispatches Preference UI events.
 * Keep the event-specific work in dedicated helpers to keep this function small.
 * @param type event type
 * @param data event data
 */
async function onPrefsEvent(type: string, data: { [key: string]: any }) {
  switch (type) {
    case "load":
      registerPrefsScripts(data.window);
      break;
    default:
      return;
  }
}

// Add your hooks here. For element click, etc.
// Keep in mind hooks only do dispatch. Don't add code that does real jobs in hooks.
// Otherwise the code would be hard to read and maintain.

export default {
  onStartup,
  onAppShutdown,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
