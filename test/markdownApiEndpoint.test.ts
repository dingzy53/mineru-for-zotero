import { assert } from "chai";
import { ensureServerStatusText } from "../src/modules/serverStatus";
import { version } from "../package.json";
import {
  createMarkdownQueryEndpoint,
  createMarkdownQueryEndpointClass,
  itemMatchesYear,
  filterByPdf,
  MARKDOWN_API_VERSION,
  MARKDOWN_ENDPOINT_PATHS,
  resolveSearchCollection,
} from "../src/modules/markdownQuery/apiEndpoint";
import { MarkdownQueryError } from "../src/modules/markdownQuery/types";
import type { ZoteroItemLike } from "../src/modules/markdownQuery/types";
import { setMarkdownApiEnabled } from "../src/utils/prefs";

describe("markdownApiEndpoint", function () {
  afterEach(function () {
    setMarkdownApiEnabled(false);
  });

  it("returns api-disabled when the API is off", async function () {
    setMarkdownApiEnabled(false);
    const endpoint = createMarkdownQueryEndpoint(fakeService());
    const response = await endpoint.init(
      request("/mineru-for-zotero/markdown"),
    );

    assert.deepEqual(response, [
      403,
      "application/json",
      JSON.stringify({
        error: "api-disabled",
        message: "Markdown query API is disabled",
        pluginVersion: version,
        apiVersion: MARKDOWN_API_VERSION,
      }),
    ]);
  });

  it("reports the plugin and API versions in successful responses", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint(fakeService());

    const response = await endpoint.init(
      request("/mineru-for-zotero/libraries"),
    );

    assert.equal(response[0], 200);
    assert.deepEqual(JSON.parse(String(response[2])), {
      libraries: [],
      pluginVersion: version,
      apiVersion: MARKDOWN_API_VERSION,
    });
  });

  it("forwards creator, year, tag, and limit search parameters", async function () {
    setMarkdownApiEnabled(true);
    const searches: unknown[] = [];
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async searchByTitle(input) {
        searches.push(input);
        return { candidates: [] };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/search", {
        query: {
          libraryID: "1",
          creator: "Chen",
          year: "2022",
          tag: "scheduling",
          limit: "5",
        },
      }),
    );

    assert.equal(response[0], 200);
    assert.deepEqual(searches[0], {
      libraryID: 1,
      creator: "Chen",
      year: "2022",
      tag: "scheduling",
      limit: 5,
    });
  });

  it("rejects malformed year parameters", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint(fakeService());

    const response = await endpoint.init(
      request("/mineru-for-zotero/search", {
        query: { libraryID: "1", title: "Doc", year: "22" },
      }),
    );

    assert.equal(response[0], 400);
    assert.include(String(response[2]), "invalid-request");
    assert.include(String(response[2]), "Invalid year parameter");
  });

  it("rejects non-positive limit parameters", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint(fakeService());

    const response = await endpoint.init(
      request("/mineru-for-zotero/search", {
        query: { libraryID: "1", title: "Doc", limit: "0" },
      }),
    );

    assert.equal(response[0], 400);
    assert.include(String(response[2]), "invalid-request");
  });

  it("surfaces the title-or-creator requirement from the service", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async searchByTitle() {
        throw new MarkdownQueryError(
          "invalid-request",
          400,
          "Missing title or creator",
        );
      },
      async queryMarkdown() {
        return { granularity: "full", content: "# Body" };
      },
      async triggerParse() {
        return { status: "submitted" as const, itemID: 1, key: "PDF1" };
      },
      async getTasks() {
        return { tasks: [] };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/search", {
        query: { libraryID: "1" },
      }),
    );

    assert.equal(response[0], 400);
    assert.include(String(response[2]), "Missing title or creator");
  });

  it("forwards includeSubsections to markdown queries", async function () {
    setMarkdownApiEnabled(true);
    const queries: unknown[] = [];
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async queryMarkdown(input) {
        queries.push(input);
        return { granularity: "section", content: "# Body" };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/markdown", {
        query: {
          libraryID: "1",
          key: "PDF1",
          granularity: "section",
          sectionPath: "Doc/A",
          includeSubsections: "true",
        },
      }),
    );

    assert.equal(response[0], 200);
    const query = queries[0] as { includeSubsections?: boolean };
    assert.equal(query.includeSubsections, true);
  });

  it("creates a constructible Zotero endpoint class", async function () {
    setMarkdownApiEnabled(true);
    const EndpointClass = createMarkdownQueryEndpointClass(fakeService());
    const endpoint = new EndpointClass();

    const response = await endpoint.init(
      runtimeRequest("/mineru-for-zotero/markdown", {
        searchParams: new URLSearchParams({ libraryID: "1", key: "PDF1" }),
      }),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), "# Body");
  });

  it("reads query parameters from Zotero runtime searchParams", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint(fakeService());

    const response = await endpoint.init(
      runtimeRequest("/mineru-for-zotero/search", {
        searchParams: new URLSearchParams({ libraryID: "1", title: "Doc" }),
      }),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"candidates":[]');
  });

  it("uses a generic internal-error message for unexpected errors", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async searchByTitle() {
        return { candidates: [] };
      },
      async queryMarkdown() {
        throw new Error("database path C:\\Users\\secret\\profile.sqlite");
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/markdown", {
        query: { libraryID: "1", key: "PDF1" },
      }),
    );
    const payload = JSON.parse(String(response[2])) as {
      error: string;
      message: string;
    };

    assert.equal(response[0], 500);
    assert.equal(payload.error, "internal-error");
    assert.equal(payload.message, "Unexpected internal error");
    assert.notInclude(String(response[2]), "profile.sqlite");
  });

  it("registers the expected endpoint paths", function () {
    assert.deepEqual(MARKDOWN_ENDPOINT_PATHS, [
      "/mineru-for-zotero/search",
      "/mineru-for-zotero/markdown",
      "/mineru-for-zotero/parse",
      "/mineru-for-zotero/tasks",
      "/mineru-for-zotero/status",
      "/mineru-for-zotero/libraries",
      "/mineru-for-zotero/collections",
      "/mineru-for-zotero/tags",
    ]);
  });

  it("returns libraries through the libraries endpoint", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async getLibraries() {
        return {
          libraries: [{ libraryID: 1, name: "My Library", type: "user" }],
        };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/libraries"),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"libraries":');
    assert.include(String(response[2]), "My Library");
  });

  it("returns collections through the collections endpoint", async function () {
    setMarkdownApiEnabled(true);
    let captured: unknown;
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async getCollections(input) {
        captured = input;
        return {
          libraryID: 1,
          collections: [{ id: 10, key: "COL1", name: "AI", libraryID: 1 }],
        };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/collections", {
        query: { libraryID: "1", parentKey: "PARENT1" },
      }),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"collections":');
    assert.include(String(response[2]), "COL1");
    assert.deepEqual(captured, { libraryID: 1, parentKey: "PARENT1" });
  });

  it("returns tags through the tags endpoint", async function () {
    setMarkdownApiEnabled(true);
    let captured: unknown;
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async getTags(input) {
        captured = input;
        return {
          libraryID: 1,
          tags: [{ tag: "deep-learning", numItems: 5 }],
        };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/tags", {
        query: { libraryID: "1", limit: "10" },
      }),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"tags":');
    assert.include(String(response[2]), "deep-learning");
    assert.deepEqual(captured, { libraryID: 1, limit: 10 });
  });

  it("forwards enhanced search parameters to service", async function () {
    setMarkdownApiEnabled(true);
    const searches: unknown[] = [];
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async searchByTitle(input) {
        searches.push(input);
        return { candidates: [] };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/search", {
        query: {
          libraryID: "1",
          collection: "AI",
          abstract: "transformer",
          publication: "NeurIPS",
          citekey: "vaswani2017",
          doi: "10.1000/182",
          itemType: "journalArticle",
          since: "2026-01-01",
          hasPdf: "true",
          parsedOnly: "1",
          sortBy: "dateAdded",
          sortOrder: "desc",
          limit: "10",
        },
      }),
    );

    assert.equal(response[0], 200);
    assert.deepEqual(searches[0], {
      libraryID: 1,
      collection: "AI",
      abstract: "transformer",
      publication: "NeurIPS",
      citekey: "vaswani2017",
      doi: "10.1000/182",
      itemType: "journalArticle",
      since: "2026-01-01",
      hasPdf: true,
      parsedOnly: true,
      sortBy: "dateAdded",
      sortOrder: "desc",
      limit: 10,
    });
  });

  it("rejects invalid sortBy parameters", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint(fakeService());

    const response = await endpoint.init(
      request("/mineru-for-zotero/search", {
        query: { libraryID: "1", title: "Doc", sortBy: "invalidField" },
      }),
    );

    assert.equal(response[0], 400);
    assert.include(String(response[2]), "Invalid sortBy parameter");
  });

  it("returns task records through the tasks endpoint", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async getTasks() {
        return { tasks: [{ id: "1", status: "running" }] };
      },
    });

    const response = await endpoint.init(request("/mineru-for-zotero/tasks"));

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"tasks":');
  });

  it("forwards status requests and requires a collection", async function () {
    setMarkdownApiEnabled(true);
    const requests: unknown[] = [];
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async getCollectionStatus(input) {
        requests.push(input);
        return emptyStatus();
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/status", {
        query: {
          libraryID: "1",
          collection: "UGRP",
          includeSubcollections: "true",
        },
      }),
    );
    const missing = await endpoint.init(
      request("/mineru-for-zotero/status", { query: { libraryID: "1" } }),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"totals":');
    assert.deepEqual(requests, [
      { libraryID: 1, collection: "UGRP", includeSubcollections: true },
    ]);
    assert.equal(missing[0], 400);
    assert.include(
      String(missing[2]),
      "Missing required parameter: collection",
    );
  });

  it("fills HTTP reason phrases without replacing host definitions", function () {
    const codes: Record<number, string> = { 401: "Native" };
    ensureServerStatusText(codes);
    ensureServerStatusText(codes);
    assert.equal(codes[401], "Native");
    assert.equal(codes[405], "Method Not Allowed");
    assert.equal(codes[202], "Accepted");
  });

  it("rejects non-POST parse triggers", async function () {
    setMarkdownApiEnabled(true);
    const endpoint = createMarkdownQueryEndpoint(fakeService());

    const response = await endpoint.init(
      request("/mineru-for-zotero/parse", {
        query: { libraryID: "1", key: "PDF1" },
      }),
    );

    assert.equal(response[0], 405);
    assert.include(String(response[2]), "invalid-request");
  });

  it("submits parse tasks through the parse endpoint", async function () {
    setMarkdownApiEnabled(true);
    let submitted: unknown;
    const endpoint = createMarkdownQueryEndpoint({
      ...fakeService(),
      async triggerParse(input) {
        submitted = input;
        return { status: "submitted" as const, itemID: 1, key: "PDF1" };
      },
    });

    const response = await endpoint.init(
      request("/mineru-for-zotero/parse", {
        method: "POST",
        query: { libraryID: "1", key: "ABC1" },
      }),
    );

    assert.equal(response[0], 200);
    assert.include(String(response[2]), '"submitted"');
    assert.deepEqual(submitted, {
      libraryID: 1,
      key: "ABC1",
      attachmentKey: undefined,
      force: undefined,
    });

    await endpoint.init(
      request("/mineru-for-zotero/parse", {
        method: "POST",
        query: { libraryID: "1", key: "ABC1", force: "true" },
      }),
    );
    assert.propertyVal(submitted, "force", true);
  });

  it("batches child lookups for positive and negative PDF searches", async function () {
    const item = (id: number, children?: number[], pdf = false) => ({
      id,
      isPDFAttachment: () => pdf,
      isRegularItem: () => !!children,
      getAttachments: () => {
        if (!children) throw new Error("Not a parent");
        return children;
      },
    });
    const items = [
      item(1, [10, 11]),
      item(2, []),
      item(3, undefined, true),
      item(4, [11]),
      item(5),
    ];
    const batches: number[][] = [];
    const lookup = async (ids: number[]) => {
      batches.push(ids);
      return [item(10, undefined, true), item(11)];
    };
    assert.deepEqual(
      (await filterByPdf(items, true, lookup)).map((i) => i.id),
      [1, 3],
    );
    assert.deepEqual(
      (await filterByPdf(items, false, lookup)).map((i) => i.id),
      [2, 4, 5],
    );
    assert.deepEqual(batches, [
      [10, 11],
      [10, 11],
    ]);
  });

  describe("collection filter", function () {
    const collections = {
      getByLibraryAndKey: (libraryID: number, key: string) =>
        libraryID === 1 && key === "COL1"
          ? { id: 10, key: "COL1", name: "Root" }
          : false,
      getByLibrary: () => [
        { id: 10, key: "COL1", name: "Root" },
        { id: 11, key: "COL2", name: "Reading List" },
      ],
    };

    it("resolves a collection by key or by case-insensitive name", function () {
      assert.equal(resolveSearchCollection(1, "COL1", collections).id, 10);
      assert.equal(
        resolveSearchCollection(1, "reading list", collections).id,
        11,
      );
    });

    it("accepts paths from a recursive listing with either kind of parent reference", function () {
      const tree = {
        getByLibrary(library: number, recursive?: boolean) {
          assert.equal(library, 1);
          assert.isTrue(recursive);
          return [
            { id: 1, key: "TOP", name: "Research" },
            { id: 2, key: "SUB", name: "Reading", parentKey: "TOP" },
            { id: 3, key: "SUB2", name: "Reading", parentID: 2 },
          ];
        },
      };
      assert.equal(resolveSearchCollection(1, "research/READING", tree).id, 2);
      assert.equal(
        resolveSearchCollection(1, "Research/Reading/Reading", tree).id,
        3,
      );
      assert.equal(resolveSearchCollection(1, "sub2", tree).id, 3);
      assert.throws(
        () => resolveSearchCollection(1, "Reading", tree),
        MarkdownQueryError,
        /Several collections/,
      );
    });

    it("rejects an unknown collection instead of searching the whole library", function () {
      let error: unknown;
      try {
        resolveSearchCollection(1, "Missing", collections);
      } catch (caught) {
        error = caught;
      }

      assert.instanceOf(error, MarkdownQueryError);
      assert.equal((error as MarkdownQueryError).code, "collection-not-found");
      assert.equal((error as MarkdownQueryError).status, 404);
    });
  });

  describe("year matching", function () {
    function item(fields: Record<string, string>): ZoteroItemLike {
      return {
        getField: (name: string) => fields[name] ?? "",
      } as unknown as ZoteroItemLike;
    }

    it("matches a non-ISO date through Zotero's derived year field", function () {
      const march = item({ year: "2021", date: "March 4, 2021" });

      assert.isTrue(itemMatchesYear(march, "2021"));
      assert.isFalse(itemMatchesYear(march, "2020"));
    });

    it("falls back to scanning the date string when no year is derived", function () {
      assert.isTrue(itemMatchesYear(item({ date: "12 Jan 2019" }), "2019"));
      assert.isTrue(itemMatchesYear(item({ date: "Spring 2021" }), "2021"));
      assert.isFalse(itemMatchesYear(item({ date: "Spring 2021" }), "2020"));
      assert.isFalse(itemMatchesYear(item({ date: "" }), "2021"));
    });
  });
});

function emptyStatus() {
  return {
    libraryID: 1,
    collection: "UGRP",
    includeSubcollections: false,
    totals: { items: 0, parsed: 0, notParsed: 0, noPdf: 0 },
    items: [],
  };
}

function fakeService() {
  return {
    async searchByTitle() {
      return { candidates: [] };
    },
    async queryMarkdown() {
      return { granularity: "full", content: "# Body" };
    },
    async triggerParse() {
      return { status: "submitted" as const, itemID: 1, key: "PDF1" };
    },
    async getTasks() {
      return { tasks: [] };
    },
    async getCollectionStatus() {
      return emptyStatus();
    },
    async getLibraries() {
      return { libraries: [] };
    },
    async getCollections() {
      return { libraryID: 1, collections: [] };
    },
    async getTags() {
      return { libraryID: 1, tags: [] };
    },
  };
}

function runtimeRequest(
  pathname: string,
  overrides: Partial<{
    method: "GET" | "POST";
    searchParams: URLSearchParams;
    headers: Record<string, string>;
  }> = {},
) {
  return {
    method: overrides.method ?? "GET",
    pathname,
    pathParams: {},
    searchParams: overrides.searchParams ?? new URLSearchParams(),
    headers: overrides.headers ?? {},
    data: undefined,
  };
}

function request(
  pathname: string,
  overrides: Partial<{
    method: "GET" | "POST";
    query: Record<string, string>;
    headers: Record<string, string>;
  }> = {},
) {
  return {
    method: overrides.method ?? "GET",
    pathname,
    query: overrides.query ?? {},
    headers: overrides.headers ?? {},
    data: undefined,
  };
}
