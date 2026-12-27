import { config } from "../../package.json";
import {
  getLocalApiKey,
  setLocalApiKey,
  getLocalApiBaseURL,
  getMarkdownApiEnabled,
  getMcpEnabled,
  getMcpToken,
  getSaveImages,
  getFormulaCopyAction,
  setFormulaCopyAction,
  type FormulaCopyAction,
  getLocalApiTimeoutMinutes,
  getOnlineApiTimeoutMinutes,
  getParseTier,
  getParseSource,
  setMarkdownApiEnabled,
  setMcpEnabled,
  setMcpToken,
  setApiKey,
  setLocalApiBaseURL,
  setLocalApiTimeoutMinutes,
  setOnlineApiTimeoutMinutes,
  setParseTier,
  setParseSource,
  setSaveImages,
  getStatusTagsEnabled,
  setStatusTagsEnabled,
  getSyncFolder,
  setSyncFolder,
  getAutoParsePageLimit,
  setAutoParsePageLimit,
  type ParseSource,
  type ParseTier,
} from "../utils/prefs";
import { bridgeCommand, bridgePath, httpCommand } from "./mcp/bridge";
import { probeLocalMinerU, type LocalProbeResult } from "./mineruClient/probe";
import { generateToken, mcpEndpointURL } from "./mcp/endpoint";
import { createStorage } from "./storage";
import { getMinerUStorageRoot } from "./storageLocation";

interface ZoteroURLLauncher {
  launchURL(url: string): void;
}

interface ChoicePreferenceElement extends Element {
  value?: string;
}

interface CheckboxPreferenceElement extends Element {
  checked?: boolean;
}

export async function registerPrefsScripts(_window: Window) {
  const storageRoot = getMinerUStorageRoot();
  const storage = createStorage(storageRoot);
  const document = _window.document;

  registerPreferenceValueSync(document);
  registerMcpSettings(_window);
  registerLocalApiTest(_window);

  setText(
    document,
    `${config.addonRef}-data-folder-path`,
    await formatL10n(_window, "pref-data-folder-path", { path: storageRoot }),
  );

  void updateParsedCount(_window, storage);

  document
    .getElementById(`${config.addonRef}-open-data-folder`)
    ?.addEventListener("click", () => {
      void storage.openDataFolder();
    });

  const syncAllButton = document.getElementById(`${config.addonRef}-sync-all`);
  if (syncAllButton) {
    // Labels are formatted asynchronously; only the latest request may land,
    // so a late progress label never overwrites the final one.
    let labelRequest = 0;
    const setSyncLabel = (
      id: string,
      args?: Record<string, string | number>,
    ): Promise<void> => {
      const request = ++labelRequest;
      return formatL10n(_window, id, args).then((label) => {
        if (request === labelRequest) {
          syncAllButton.textContent = label;
        }
      });
    };
    syncAllButton.addEventListener("click", async () => {
      syncAllButton.setAttribute("disabled", "true");
      void setSyncLabel("pref-sync-all-syncing");
      try {
        const addonObj = (Zotero as any).MinerUForZotero;
        if (addonObj?.api?.syncAllToAgentFolder) {
          const syncedCount = await addonObj.api.syncAllToAgentFolder(
            storage,
            (synced: number, total: number) => {
              void setSyncLabel("pref-sync-all-progress", { synced, total });
            },
          );
          await setSyncLabel("pref-sync-all-done", { count: syncedCount });
        }
      } catch (e) {
        await setSyncLabel("pref-sync-all-error");
      }
      setTimeout(() => {
        syncAllButton.removeAttribute("disabled");
        void setSyncLabel("pref-sync-all-button");
      }, 3000);
    });
  }

  registerExternalLink(
    document,
    `${config.addonRef}-github-link`,
    "https://github.com/dingzy53/mineru-for-zotero",
  );
  registerExternalLink(
    document,
    `${config.addonRef}-mineru-link`,
    "https://mineru.net/",
  );
}

export { getMinerUStorageRoot };

/** What the MCP settings section needs from outside; tests replace it. */
export interface McpSettingsDeps {
  /** URL of the MCP endpoint on this computer. */
  endpoint(): string;
  /** Path of the installed stdio bridge. */
  bridgePath(): string;
  copyText(text: string): void;
  /** How long a button says "Copied" before its label returns. */
  feedbackMs: number;
}

const defaultMcpSettingsDeps: McpSettingsDeps = {
  endpoint: mcpEndpointURL,
  bridgePath: () => bridgePath(),
  copyText: (text) => {
    new ztoolkit.Clipboard().addText(text, "text/unicode").copy();
  },
  feedbackMs: 1200,
};

/**
 * Fill the MCP section: the endpoint, the token and the two commands a user
 * pastes into a terminal, with their Copy buttons and Regenerate.
 */
export function registerMcpSettings(
  _window: Window,
  deps: McpSettingsDeps = defaultMcpSettingsDeps,
): void {
  const document = _window.document;
  const element = (suffix: string) =>
    document.getElementById(
      `zotero-prefpane-${config.addonRef}-mcp-${suffix}`,
    ) as HTMLInputElement | null;

  const commands = {
    stdio: () =>
      bridgeCommand(getMcpToken(), deps.endpoint(), deps.bridgePath()),
    http: () => httpCommand(getMcpToken(), deps.endpoint()),
  };
  const render = () => {
    const values: Record<string, string> = {
      endpoint: deps.endpoint(),
      token: getMcpToken(),
      "command-stdio": commands.stdio(),
      "command-http": commands.http(),
    };
    for (const [suffix, value] of Object.entries(values)) {
      const input = element(suffix);
      if (input) {
        input.value = value;
      }
    }
  };
  render();

  const onCopy = (suffix: string, text: () => string) => {
    const button = element(suffix);
    let resetTimer: ReturnType<typeof setTimeout> | undefined;
    button?.addEventListener("click", () => {
      deps.copyText(text());
      clearTimeout(resetTimer);
      void formatL10n(_window, "pref-mcp-copied").then((label) => {
        button.textContent = label;
      });
      resetTimer = setTimeout(() => {
        void formatL10n(_window, "pref-mcp-copy").then((label) => {
          button.textContent = label;
        });
      }, deps.feedbackMs);
    });
  };
  onCopy("copy-token", getMcpToken);
  onCopy("copy-command-stdio", commands.stdio);
  onCopy("copy-command-http", commands.http);

  element("regenerate")?.addEventListener("click", () => {
    setMcpToken(generateToken());
    render();
  });
}

/** What the local API Test button needs from outside; tests replace it. */
export interface LocalApiTestDeps {
  probe(baseURL: string, apiKey: string): Promise<LocalProbeResult>;
  apiKey(): string;
}

const defaultLocalApiTestDeps: LocalApiTestDeps = {
  probe: (baseURL, apiKey) => probeLocalMinerU(baseURL, apiKey),
  apiKey: getLocalApiKey,
};

/**
 * The Test button next to Local API URL: checks the address in the field
 * (saved or not) with read-only requests and shows the answer below it.
 */
export function registerLocalApiTest(
  _window: Window,
  deps: LocalApiTestDeps = defaultLocalApiTestDeps,
): void {
  const document = _window.document;
  const prefix = `zotero-prefpane-${config.addonRef}-local-api`;
  const button = document.getElementById(`${prefix}-test`);
  const input = document.getElementById(
    `${prefix}-base-url`,
  ) as HTMLInputElement | null;
  const output = `${prefix}-test-result`;
  if (!button) {
    return;
  }
  // Only the latest click may write its answer
  let run = 0;
  button.addEventListener("click", async () => {
    const current = ++run;
    const url = input?.value?.trim() || getLocalApiBaseURL();
    const show = async (id: string, args?: Record<string, string>) => {
      const text = await formatL10n(_window, id, args);
      if (current === run) {
        setText(document, output, text);
      }
    };
    button.setAttribute("disabled", "true");
    await show("pref-local-api-testing", { url });
    try {
      const result = await deps.probe(url, deps.apiKey());
      if (result.ok) {
        const version =
          result.version ??
          (await formatL10n(_window, "pref-local-api-test-unknown-version"));
        const api = await formatL10n(
          _window,
          `pref-local-api-test-api-${result.protocol}`,
        );
        await (result.tiers && result.tiers.length > 0
          ? show("pref-local-api-test-ok", {
              url,
              version,
              api,
              tiers: result.tiers.join(", "),
            })
          : show("pref-local-api-test-ok-no-tiers", { url, version, api }));
      } else {
        await show(`pref-local-api-test-${result.reason}`, {
          url,
          message: result.message,
        });
      }
    } catch (error) {
      await show("pref-local-api-test-error", {
        url,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (current === run) {
        button.removeAttribute("disabled");
      }
    }
  });
}

/**
 * Explicitly synchronize preferences.xhtml control values to prevent stale preferences before Zotero restarts.
 */
export function registerPreferenceValueSync(document: Document): void {
  registerTextPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-api-key`,
    setApiKey,
  );
  registerTextPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-local-api-key`,
    setLocalApiKey,
  );
  registerChoicePreferenceSync<ParseSource>(
    document,
    `zotero-prefpane-${config.addonRef}-parse-source`,
    ["online", "local"],
    getParseSource,
    setParseSource,
  );
  registerChoicePreferenceSync<FormulaCopyAction>(
    document,
    `zotero-prefpane-${config.addonRef}-formula-copy-action`,
    ["menu", "with-dollar", "without-dollar"],
    getFormulaCopyAction,
    setFormulaCopyAction,
  );
  registerChoicePreferenceSync<ParseTier>(
    document,
    `zotero-prefpane-${config.addonRef}-parse-tier`,
    ["flash", "basic", "standard", "advanced"],
    getParseTier,
    setParseTier,
  );
  registerTextPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-local-api-base-url`,
    setLocalApiBaseURL,
  );
  registerNumberPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-online-api-timeout-minutes`,
    getOnlineApiTimeoutMinutes,
    setOnlineApiTimeoutMinutes,
  );
  registerNumberPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-local-api-timeout-minutes`,
    getLocalApiTimeoutMinutes,
    setLocalApiTimeoutMinutes,
  );
  registerCheckboxPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-api-enabled`,
    getMarkdownApiEnabled,
    setMarkdownApiEnabled,
  );
  registerCheckboxPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-mcp-enabled`,
    getMcpEnabled,
    setMcpEnabled,
  );
  registerCheckboxPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-save-images`,
    getSaveImages,
    setSaveImages,
  );
  registerCheckboxPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-status-tags`,
    getStatusTagsEnabled,
    setStatusTagsEnabled,
  );
  registerTextPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-sync-folder`,
    setSyncFolder,
  );
  registerNumberPreferenceSync(
    document,
    `zotero-prefpane-${config.addonRef}-auto-parse-page-limit`,
    getAutoParsePageLimit,
    setAutoParsePageLimit,
  );
}

export function openExternalURL(
  url: string,
  launcher: ZoteroURLLauncher = Zotero as unknown as ZoteroURLLauncher,
): void {
  launcher.launchURL(url);
}

function registerExternalLink(
  document: Document,
  id: string,
  url: string,
): void {
  const link = document.getElementById(id);
  link?.addEventListener("click", (event: Event) => {
    event.preventDefault();
    openExternalURL(url);
  });
}

/**
 * Register preference persistence logic for text input controls.
 */
function registerTextPreferenceSync(
  document: Document,
  id: string,
  persist: (value: string) => void,
): void {
  const element = document.getElementById(id) as HTMLInputElement | null;
  element?.addEventListener("change", () => {
    persist(element.value);
  });
}

/**
 * Register preference persistence logic for numeric input controls, ignoring unparseable values.
 */
function registerNumberPreferenceSync(
  document: Document,
  id: string,
  read: () => number,
  persist: (value: number) => void,
): void {
  const element = document.getElementById(id) as HTMLInputElement | null;
  if (!element) {
    return;
  }

  element.value = String(read());
  element.setAttribute("value", element.value);
  element.addEventListener("change", () => {
    const value = Number(element.value);
    if (Number.isFinite(value)) {
      persist(value);
    }
  });
}

/**
 * Register preference synchronization logic for choice/enum controls, ignoring unknown values.
 */
function registerChoicePreferenceSync<T extends string>(
  document: Document,
  id: string,
  allowedValues: readonly T[],
  read: () => T,
  persist: (value: T) => void,
): void {
  const element = document.getElementById(id) as ChoicePreferenceElement | null;
  if (!element) {
    return;
  }

  setChoiceValue(element, read());
  const syncValue = () => {
    const value = getChoiceValue(element);
    if (allowedValues.includes(value as T)) {
      persist(value as T);
    }
  };

  element.addEventListener("command", syncValue);
  element.addEventListener("change", syncValue);
}

function getChoiceValue(element: ChoicePreferenceElement): string {
  return element.value ?? element.getAttribute("value") ?? "";
}

function setChoiceValue(element: ChoicePreferenceElement, value: string): void {
  element.value = value;
  element.setAttribute("value", value);
}

/**
 * Register preference persistence logic for checkbox controls.
 */
function registerCheckboxPreferenceSync(
  document: Document,
  id: string,
  read: () => boolean,
  persist: (value: boolean) => void,
): void {
  const element = document.getElementById(
    id,
  ) as CheckboxPreferenceElement | null;
  if (!element) {
    return;
  }

  setCheckboxChecked(element, read());
  const syncChecked = () => {
    persist(getCheckboxChecked(element));
  };

  element.addEventListener("command", syncChecked);
  element.addEventListener("change", syncChecked);
}

function getCheckboxChecked(element: CheckboxPreferenceElement): boolean {
  if (typeof element.checked === "boolean") {
    return element.checked;
  }
  return element.getAttribute("checked") === "true";
}

function setCheckboxChecked(
  element: CheckboxPreferenceElement,
  checked: boolean,
): void {
  element.checked = checked;
  element.setAttribute("checked", String(checked));
}

async function updateParsedCount(
  _window: Window,
  storage: ReturnType<typeof createStorage>,
): Promise<void> {
  try {
    const count = await storage.countReadyResults();
    setText(
      _window.document,
      `${config.addonRef}-parsed-count`,
      await formatL10n(_window, "pref-parsed-count", { count }),
    );
  } catch {
    setText(
      _window.document,
      `${config.addonRef}-parsed-count`,
      await formatL10n(_window, "pref-parsed-count-error"),
    );
  }
}

/** English text used when Fluent cannot format a preferences string. */
const L10N_FALLBACKS: Record<string, string> = {
  "pref-mcp-copy": "Copy",
  "pref-mcp-copied": "Copied",
  "pref-data-folder-path": "Data folder: { $path }",
  "pref-parsed-count": "Parsed PDFs: { $count }",
  "pref-parsed-count-error": "Parsed PDFs: failed to read",
  "pref-sync-all-button": "Sync All Results Now",
  "pref-sync-all-syncing": "Syncing...",
  "pref-sync-all-progress": "Syncing... ({ $synced }/{ $total })",
  "pref-sync-all-done": "Done ({ $count })",
  "pref-sync-all-error": "Sync failed",
  "pref-local-api-testing": "Testing { $url }…",
  "pref-local-api-test-error":
    "The server at { $url } answered with an error: { $message }",
};

/**
 * Format a preferences string. `id` is the key as written in
 * `preferences.ftl`; the build prefixes every message id with the addon ref,
 * so the lookup uses the prefixed id.
 */
async function formatL10n(
  _window: Window,
  id: string,
  args?: Record<string, string | number>,
): Promise<string> {
  const l10n = _window.document.l10n;
  if (l10n?.formatValue) {
    try {
      const value = await l10n.formatValue(`${config.addonRef}-${id}`, args);
      if (value) {
        return value;
      }
    } catch {
      // Fall back to the English text below.
    }
  }

  return (L10N_FALLBACKS[id] ?? id).replace(
    /\{\s*\$(\w+)\s*\}/g,
    (_, name: string) => String(args?.[name] ?? ""),
  );
}

function setText(document: Document, id: string, value: string): void {
  const element = document.getElementById(id);
  if (element) {
    element.textContent = value;
  }
}
