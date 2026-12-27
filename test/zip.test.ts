import {
  readRawResultFromZip,
  readMarkdownFromZip,
} from "../src/modules/mineruClient/result";
import { assert } from "chai";
import { inflateRaw, readZipFile } from "../src/modules/mineruClient/zip";

function fakeZip(
  sizes: Record<string, number>,
  iterable = true,
  length?: number,
) {
  const names = Object.keys(sizes);
  let index = 0;
  let left = 0;
  const reads: number[] = [];
  const closed: string[] = [];
  const reader = {
    open() {},
    findEntries: () =>
      iterable
        ? names
        : {
            hasMore: () => index < names.length,
            getNext: () => names[index++],
          },
    getEntry: (name: string) => ({ isDirectory: false, realSize: sizes[name] }),
    getInputStream(name: string) {
      left = length ?? sizes[name];
      return { close: () => closed.push(name) };
    },
    close: () => closed.push("archive"),
  };
  const binary = {
    setInputStream() {},
    available: () => left,
    readByteArray(n: number) {
      reads.push(n);
      left -= n;
      return new Uint8Array(n).fill(42);
    },
  };
  const xpcom = {
    interfaces: {},
    classes: {
      "@mozilla.org/file/local;1": {
        createInstance: () => ({ initWithPath() {} }),
      },
      "@mozilla.org/libjar/zip-reader;1": { createInstance: () => reader },
      "@mozilla.org/binaryinputstream;1": { createInstance: () => binary },
    },
  } as unknown as typeof Components;
  return { read: () => readZipFile("fixture.zip", xpcom), reads, closed };
}

describe("ZIP decompression", function () {
  // A raw deflate stream containing the UTF-8 string "MinerU data".
  const compressed = new Uint8Array([
    243, 205, 204, 75, 45, 10, 85, 72, 73, 44, 73, 4, 0,
  ]);

  it("uses a working window after a closed or incomplete one", async function () {
    const result = await inflateRaw(compressed, 11, [
      () => {
        throw Error("closed");
      },
      () => ({}),
      () => globalThis,
    ]);
    assert.equal(new TextDecoder().decode(result), "MinerU data");
  });

  it("detects size mismatches before accepting the output", async function () {
    for (const size of [0, 10, 12]) {
      const error = await inflateRaw(compressed, size).catch((e) => e);
      assert.match(error.message, /size mismatch/);
    }
  });

  it("prefers nested layout members, with legacy fallbacks when a member is unusable", function () {
    const json = (source: string) =>
      JSON.stringify({
        source,
        pages: [{ blocks: [null, { bbox: [0, 0, 1, 1] }] }],
      });
    const zip = new Map<string, { name: string; bytes: Uint8Array }>();
    const add = (name: string, content: string) =>
      zip.set(name, { name, bytes: new TextEncoder().encode(content) });
    add("content_list.json", json("other"));
    add("notes.md", "unrelated");
    add("result/main_middle.json", json("legacy"));
    add("result/layout.json", json("layout"));
    add("result\\middle_json.json", json("middle"));
    add("result/markdown.md", "article");
    assert.equal(readMarkdownFromZip(zip), "article");
    assert.deepEqual(readRawResultFromZip(zip), JSON.parse(json("middle")));
    add("result\\middle_json.json", "{");
    assert.deepEqual(readRawResultFromZip(zip), JSON.parse(json("layout")));
    add("result/layout.json", "{}");
    assert.deepEqual(readRawResultFromZip(zip), JSON.parse(json("legacy")));
  });

  it("reads iterable and legacy enumerators in 64 KiB blocks", function () {
    for (const iterable of [true, false]) {
      const z = fakeZip(
        { "original.pdf": 300 * 1024 * 1024, "layout.json": 131073 },
        iterable,
      );
      const entries = z.read()!;
      assert.deepEqual([...entries.keys()], ["layout.json"]);
      assert.deepEqual(z.reads, [65536, 65536, 1]);
      assert.equal(entries.get("layout.json")!.bytes[131072], 42);
      assert.deepEqual(z.closed, ["layout.json", "archive"]);
    }
  });

  it("enforces entry and total limits before reading streams", function () {
    const mb = 1024 * 1024;
    for (const sizes of [
      { "full.md": 257 * mb },
      { "full.md": 256 * mb, "layout.json": 256 * mb, "images/a.png": 1 },
    ]) {
      const z = fakeZip(sizes as Record<string, number>);
      assert.throws(z.read, /too large|supported size/);
      assert.deepEqual(z.reads, []);
      assert.deepEqual(z.closed, ["archive"]);
    }
  });

  it("rejects truncated and overlong streams and closes both resources", function () {
    for (const length of [2, 4]) {
      const z = fakeZip({ "full.md": 3 }, false, length);
      assert.throws(z.read, /size mismatch/);
      assert.deepEqual(z.closed, ["full.md", "archive"]);
    }
  });
});
