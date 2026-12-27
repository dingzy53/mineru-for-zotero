import { assert } from "chai";
import {
  openExternalURL,
  registerLocalApiTest,
  registerMcpSettings,
  registerPrefsScripts,
  registerPreferenceValueSync,
} from "../src/modules/preferenceScript";
import {
  getMarkdownApiEnabled,
  getMcpEnabled,
  getMcpToken,
  getLocalApiKey,
  setLocalApiKey,
  getLocalApiBaseURL,
  getLocalApiTimeoutMinutes,
  getOnlineApiTimeoutMinutes,
  getParseTier,
  getParseSource,
  getSaveImages,
  getFormulaCopyAction,
  setFormulaCopyAction,
  getStatusTagsEnabled,
  setMarkdownApiEnabled,
  setMcpEnabled,
  setMcpToken,
  setLocalApiBaseURL,
  setLocalApiTimeoutMinutes,
  setOnlineApiTimeoutMinutes,
  setParseTier,
  setParseSource,
  setSaveImages,
  setStatusTagsEnabled,
} from "../src/utils/prefs";

describe("preferenceScript", function () {
  it("groups preferences into API service, data storage, and about sections", async function () {
    const preferences = await fetchPreferencePanelMarkup();

    assertIncreasingIndexes(preferences, [
      'data-l10n-id="mineruForZotero-pref-api-service-title"',
      'id="zotero-prefpane-mineruForZotero-api-key"',
      'id="zotero-prefpane-mineruForZotero-online-api-timeout-minutes"',
      'id="zotero-prefpane-mineruForZotero-local-api-key"',
      'id="zotero-prefpane-mineruForZotero-local-api-base-url"',
      'id="zotero-prefpane-mineruForZotero-local-api-timeout-minutes"',
      'id="zotero-prefpane-mineruForZotero-parse-source"',
      'id="zotero-prefpane-mineruForZotero-parse-tier"',
      'id="zotero-prefpane-mineruForZotero-formula-copy-action"',
      'data-l10n-id="mineruForZotero-pref-data-storage-title"',
      'id="zotero-prefpane-mineruForZotero-save-images"',
      'id="zotero-prefpane-mineruForZotero-status-tags"',
      'id="mineruForZotero-open-data-folder"',
      'data-l10n-id="mineruForZotero-pref-about-title"',
    ]);
    assertAboutSectionInsideMainGroupbox(preferences);
    assertSectionHeadingLevels(preferences);
  });

  it("keeps the local API timeout input compact and left-aligned", async function () {
    const preferences = await fetchPreferencePanelMarkup();

    assert.include(
      preferences,
      'id="zotero-prefpane-mineruForZotero-local-api-timeout-minutes"',
    );
    assert.include(preferences, "width: 72px");
    assert.include(preferences, "text-align: left");
  });

  it("opens about links through Zotero's default browser launcher", function () {
    const opened: string[] = [];
    const launcher = {
      launchURL: (url: string) => {
        opened.push(url);
      },
    };

    openExternalURL("https://mineru.net/", launcher);

    assert.deepEqual(opened, ["https://mineru.net/"]);
  });

  it("enables saving MinerU images by default", function () {
    assert.isTrue(getSaveImages());
  });

  it("persists the save-images preference", function () {
    setSaveImages(false);
    assert.isFalse(getSaveImages());

    setSaveImages(true);
    assert.isTrue(getSaveImages());
  });

  it("initializes and persists save-images changes from a native checkbox", function () {
    const saveImages = fakePreferenceElement("false", "", "checkbox");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-save-images": saveImages,
    });

    try {
      setSaveImages(true);
      registerPreferenceValueSync(document);

      assert.isTrue(saveImages.checked);

      saveImages.checked = false;
      saveImages.emit("command");

      assert.isFalse(getSaveImages());
    } finally {
      setSaveImages(true);
    }
  });

  it("initializes and persists the status-tags checkbox", function () {
    const statusTags = fakePreferenceElement("true", "", "checkbox");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-status-tags": statusTags,
    });

    try {
      setStatusTagsEnabled(true);
      registerPreferenceValueSync(document);

      assert.isTrue(statusTags.checked);

      statusTags.checked = false;
      statusTags.emit("command");

      assert.isFalse(getStatusTagsEnabled());
    } finally {
      setStatusTagsEnabled(true);
    }
  });

  it("defaults parse source, parse tier, and local API URL", function () {
    assert.equal(getParseSource(), "online");
    assert.equal(getParseTier(), "standard");
    assert.equal(getLocalApiBaseURL(), "http://127.0.0.1:8000");
    assert.equal(getLocalApiTimeoutMinutes(), 30);
  });

  it("defaults the markdown query API to disabled", function () {
    assert.isFalse(getMarkdownApiEnabled());
  });

  it("round-trips parse source, parse tier, and local API URL", function () {
    try {
      setParseSource("local");
      setParseTier("advanced");
      setLocalApiBaseURL("http://127.0.0.1:9000/");
      setLocalApiTimeoutMinutes(45);

      assert.equal(getParseSource(), "local");
      assert.equal(getParseTier(), "advanced");
      assert.equal(getLocalApiBaseURL(), "http://127.0.0.1:9000/");
      assert.equal(getLocalApiTimeoutMinutes(), 45);
    } finally {
      setParseSource("online");
      setParseTier("standard");
      setLocalApiBaseURL("http://127.0.0.1:8000");
      setLocalApiTimeoutMinutes(30);
    }
  });

  it("falls back to the default local API timeout for invalid values", function () {
    try {
      setLocalApiTimeoutMinutes(0);
      assert.equal(getLocalApiTimeoutMinutes(), 30);

      setLocalApiTimeoutMinutes(Number.NaN);
      assert.equal(getLocalApiTimeoutMinutes(), 30);
    } finally {
      setLocalApiTimeoutMinutes(30);
    }
  });

  it("stores the local server token in its own preference", function () {
    const input = fakePreferenceElement("");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-local-api-key": input,
    });
    const previous = getLocalApiKey();
    try {
      registerPreferenceValueSync(document);
      input.value = " local-only ";
      input.emit("change");
      assert.equal(getLocalApiKey(), "local-only");
    } finally {
      setLocalApiKey(previous);
    }
  });

  it("persists the formula shortcut from its radio group and ignores unknown values", function () {
    const control = fakePreferenceElement("menu", "", "radiogroup");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-formula-copy-action": control,
    });
    const previous = getFormulaCopyAction();
    try {
      setFormulaCopyAction("menu");
      registerPreferenceValueSync(document);
      assert.equal(control.value, "menu");
      control.value = "without-dollar";
      control.emit("command");
      assert.equal(getFormulaCopyAction(), "without-dollar");
      control.value = "unrecognized";
      control.emit("change");
      assert.equal(getFormulaCopyAction(), "without-dollar");
    } finally {
      setFormulaCopyAction(previous);
    }
  });

  it("persists parse tier changes from the preferences UI immediately", function () {
    const parseTier = fakePreferenceElement("advanced");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-parse-tier": parseTier,
    });

    try {
      setParseTier("advanced");
      registerPreferenceValueSync(document);

      parseTier.value = "standard";
      parseTier.emit("change");

      assert.equal(getParseTier(), "standard");
    } finally {
      setParseTier("standard");
    }
  });

  it("persists parse source and tier changes from radiogroups immediately", function () {
    const parseSource = fakePreferenceElement("online", "", "radiogroup");
    const parseTier = fakePreferenceElement("standard", "", "radiogroup");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-parse-source": parseSource,
      "zotero-prefpane-mineruForZotero-parse-tier": parseTier,
    });

    try {
      setParseSource("online");
      setParseTier("standard");
      registerPreferenceValueSync(document);

      parseSource.value = "local";
      parseSource.emit("command");
      parseTier.value = "advanced";
      parseTier.emit("command");

      assert.equal(getParseSource(), "local");
      assert.equal(getParseTier(), "advanced");
    } finally {
      setParseSource("online");
      setParseTier("standard");
    }
  });

  it("shows local query API controls without a request example", async function () {
    const preferences = await fetchPreferencePanelMarkup();

    assertIncreasingIndexes(preferences, [
      'data-l10n-id="mineruForZotero-pref-query-api-title"',
      'id="zotero-prefpane-mineruForZotero-api-enabled"',
    ]);
    assert.notInclude(preferences, "mineruForZotero-api-require-token");
    assert.notInclude(preferences, "mineruForZotero-api-token");
    assert.notInclude(preferences, "mineruForZotero-api-regenerate-token");
    assert.notInclude(preferences, "Authorization: Bearer");
  });

  it("shows the MCP section before the local query API", async function () {
    const preferences = await fetchPreferencePanelMarkup();

    assertIncreasingIndexes(preferences, [
      'data-l10n-id="mineruForZotero-pref-mcp-title"',
      'id="zotero-prefpane-mineruForZotero-mcp-enabled"',
      'id="zotero-prefpane-mineruForZotero-mcp-endpoint"',
      'id="zotero-prefpane-mineruForZotero-mcp-token"',
      'id="zotero-prefpane-mineruForZotero-mcp-copy-token"',
      'id="zotero-prefpane-mineruForZotero-mcp-regenerate"',
      'id="zotero-prefpane-mineruForZotero-mcp-command-stdio"',
      'id="zotero-prefpane-mineruForZotero-mcp-command-http"',
      'data-l10n-id="mineruForZotero-pref-query-api-title"',
    ]);
  });

  it("persists the MCP server checkbox immediately", function () {
    const enabled = fakePreferenceElement("true", "", "checkbox");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-mcp-enabled": enabled,
    });

    try {
      registerPreferenceValueSync(document);
      assert.isTrue(enabled.checked);

      enabled.checked = false;
      enabled.emit("command");

      assert.isFalse(getMcpEnabled());
    } finally {
      setMcpEnabled(true);
    }
  });

  it("tests the local API URL in the field and shows the answer", async function () {
    const id = (suffix: string) =>
      `zotero-prefpane-mineruForZotero-local-api-${suffix}`;
    const button = fakePreferenceElement("");
    const input = fakePreferenceElement("http://127.0.0.1:9000");
    const result = fakePreferenceElement("");
    const document = fakePreferenceDocument({
      [id("test")]: button,
      [id("base-url")]: input,
      [id("test-result")]: result,
    });
    const probed: string[][] = [];
    const answers = [
      {
        ok: true as const,
        version: "4.2.3",
        protocol: "tasks" as const,
        tiers: ["flash", "standard"],
      },
      {
        ok: false as const,
        reason: "unreachable" as const,
        message: "connection refused",
      },
    ];
    registerLocalApiTest(fakePreferenceWindow(document), {
      probe: async (url, key) => {
        probed.push([url, key]);
        return answers.shift()!;
      },
      apiKey: () => "secret",
    });

    button.emit("click");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(probed, [["http://127.0.0.1:9000", "secret"]]);
    assert.include(
      result.textContent,
      "mineruForZotero-pref-local-api-test-ok ",
    );
    assert.include(result.textContent, '"tiers":"flash, standard"');
    assert.include(result.textContent, '"version":"4.2.3"');
    assert.isNull(button.getAttribute("disabled"));

    button.emit("click");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.include(
      result.textContent,
      "mineruForZotero-pref-local-api-test-unreachable",
    );
    assert.include(result.textContent, "connection refused");
  });

  it("renders the MCP endpoint, token and commands, and copies them", async function () {
    const id = (suffix: string) =>
      `zotero-prefpane-mineruForZotero-mcp-${suffix}`;
    const names = [
      "endpoint",
      "token",
      "command-stdio",
      "command-http",
      "copy-token",
      "copy-command-stdio",
      "copy-command-http",
      "regenerate",
    ];
    const elements = Object.fromEntries(
      names.map((name) => [name, fakePreferenceElement("")]),
    );
    const document = fakePreferenceDocument(
      Object.fromEntries(names.map((name) => [id(name), elements[name]])),
    );
    const copied: string[] = [];
    const endpoint = "http://127.0.0.1:24000/mineru-for-zotero/mcp";
    const savedToken = getMcpToken();

    try {
      setMcpToken("first-token");
      registerMcpSettings(fakePreferenceWindow(document), {
        endpoint: () => endpoint,
        bridgePath: () => "/data/mineru-mcp/mineru-for-zotero-mcp.mjs",
        copyText: (text) => copied.push(text),
        feedbackMs: 60,
      });

      assert.equal(elements.endpoint.value, endpoint);
      assert.equal(elements.token.value, "first-token");
      assert.equal(
        elements["command-http"].value,
        `claude mcp add --transport http mineru-for-zotero ${endpoint} --header 'Authorization: Bearer first-token'`,
      );
      assert.equal(
        elements["command-stdio"].value,
        `claude mcp add mineru-for-zotero -e MINERU_ZOTERO_TOKEN=first-token -e MINERU_ZOTERO_URL=${endpoint} -- node '/data/mineru-mcp/mineru-for-zotero-mcp.mjs'`,
      );

      elements["copy-token"].emit("click");
      elements["copy-command-stdio"].emit("click");
      assert.deepEqual(copied, [
        "first-token",
        elements["command-stdio"].value,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(
        elements["copy-token"].textContent,
        "mineruForZotero-pref-mcp-copied",
      );
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(
        elements["copy-token"].textContent,
        "mineruForZotero-pref-mcp-copy",
      );

      elements.regenerate.emit("click");
      const token = getMcpToken();
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.equal(elements.token.value, token);
      assert.include(elements["command-http"].value, `Bearer ${token}`);
      assert.include(
        elements["command-stdio"].value,
        `MINERU_ZOTERO_TOKEN=${token} `,
      );
      elements["copy-command-http"].emit("click");
      assert.equal(copied[2], elements["command-http"].value);
    } finally {
      setMcpToken(savedToken);
    }
  });

  it("persists markdown query API checkbox changes immediately", function () {
    const enabled = fakePreferenceElement("false", "", "checkbox");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-api-enabled": enabled,
    });

    try {
      setMarkdownApiEnabled(false);
      registerPreferenceValueSync(document);

      enabled.checked = true;
      enabled.emit("command");

      assert.isTrue(getMarkdownApiEnabled());
    } finally {
      setMarkdownApiEnabled(false);
    }
  });

  it("formats preference labels through the prefixed Fluent ids", async function () {
    const zotero = Zotero as any;
    const originalAddon = zotero.MinerUForZotero;
    const syncAll = fakePreferenceElement("");
    const dataFolder = fakePreferenceElement("");
    const document = fakePreferenceDocument({
      "mineruForZotero-sync-all": syncAll,
      "mineruForZotero-data-folder-path": dataFolder,
    });
    zotero.MinerUForZotero = {
      api: {
        syncAllToAgentFolder: async (
          _storage: unknown,
          onProgress: (synced: number, total: number) => void,
        ) => {
          onProgress(1, 2);
          onProgress(2, 2);
          return 2;
        },
      },
    };
    try {
      await registerPrefsScripts(fakePreferenceWindow(document));
      syncAll.emit("click");
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      zotero.MinerUForZotero = originalAddon;
    }

    assert.match(
      dataFolder.textContent,
      /^mineruForZotero-pref-data-folder-path /,
    );
    assert.equal(
      syncAll.textContent,
      'mineruForZotero-pref-sync-all-done {"count":2}',
    );
  });

  it("persists online API timeout changes from the preferences UI", function () {
    const timeout = fakePreferenceElement("6", "", "number");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-online-api-timeout-minutes": timeout,
    });

    try {
      setOnlineApiTimeoutMinutes(6);
      registerPreferenceValueSync(document);

      timeout.value = "20";
      timeout.emit("change");

      assert.equal(getOnlineApiTimeoutMinutes(), 20);
    } finally {
      setOnlineApiTimeoutMinutes(6);
    }
  });

  it("persists local API timeout changes from the preferences UI immediately", function () {
    const timeout = fakePreferenceElement("45", "", "number");
    const document = fakePreferenceDocument({
      "zotero-prefpane-mineruForZotero-local-api-timeout-minutes": timeout,
    });

    try {
      setLocalApiTimeoutMinutes(30);
      registerPreferenceValueSync(document);

      timeout.value = "45";
      timeout.emit("change");

      assert.equal(getLocalApiTimeoutMinutes(), 45);
    } finally {
      setLocalApiTimeoutMinutes(30);
    }
  });
});

interface FakePreferenceElement {
  checked: boolean;
  name: string;
  textContent: string;
  type: string;
  value: string;
  addEventListener(type: string, listener: EventListener): void;
  emit(type: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  setAttribute(name: string, value: string): void;
}

function fakePreferenceElement(
  value: string,
  name = "",
  type = "text",
): FakePreferenceElement {
  const listeners = new Map<string, EventListener[]>();
  const attributes = new Map<string, string>([
    ["type", type],
    ["value", value],
  ]);
  return {
    checked: value === "true",
    name,
    textContent: "",
    type,
    value,
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    emit(type) {
      for (const listener of listeners.get(type) ?? []) {
        if (typeof listener === "function") listener({ type } as Event);
        else listener.handleEvent({ type } as Event);
      }
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    setAttribute(name, value) {
      attributes.set(name, value);
      if (name === "value") {
        this.value = value;
      }
    },
  };
}

function fakePreferenceDocument(
  elements: Record<string, FakePreferenceElement>,
): Document {
  return {
    getElementById(id: string) {
      return elements[id] ?? null;
    },
    getElementsByName() {
      return [] as unknown as NodeListOf<Element>;
    },
  } as unknown as Document;
}

/** A window whose Fluent echoes the requested id and arguments. */
function fakePreferenceWindow(document: Document): Window {
  return {
    document: Object.assign(document, {
      l10n: {
        formatValue: async (id: string, args?: Record<string, unknown>) =>
          args ? `${id} ${JSON.stringify(args)}` : id,
      },
    }),
  } as unknown as Window;
}

function assertIncreasingIndexes(source: string, snippets: string[]): void {
  let previousIndex = -1;
  for (const snippet of snippets) {
    const index = source.indexOf(snippet);
    assert.isAtLeast(index, 0, `missing snippet: ${snippet}`);
    assert.isAbove(index, previousIndex, `out-of-order snippet: ${snippet}`);
    previousIndex = index;
  }
}

function assertAboutSectionInsideMainGroupbox(source: string): void {
  const aboutIndex = source.indexOf(
    'data-l10n-id="mineruForZotero-pref-about-title"',
  );
  const groupboxEndIndex = source.lastIndexOf("</groupbox>");
  assert.isAtLeast(aboutIndex, 0, "missing about section heading");
  assert.isAbove(
    groupboxEndIndex,
    aboutIndex,
    "about section is outside groupbox",
  );
}

function assertSectionHeadingLevels(source: string): void {
  for (const id of [
    "mineruForZotero-pref-api-service-title",
    "mineruForZotero-pref-data-storage-title",
    "mineruForZotero-pref-about-title",
  ]) {
    assert.include(source, `<html:h2 data-l10n-id="${id}"></html:h2>`);
  }
}

async function fetchPreferencePanelMarkup(): Promise<string> {
  return fetchText("chrome://mineruForZotero/content/preferences.xhtml");
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status}`);
  }
  return response.text();
}
