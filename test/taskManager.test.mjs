import { test } from "node:test";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const html = readFileSync(
  new URL("../addon/content/taskManager.html", import.meta.url),
  "utf8",
);

async function dialog(t, overrides = {}) {
  const deleted = [];
  const service = {
    async scan() {
      return [1, 2].map((libraryID) => ({
        libraryID,
        key: "SHARED",
        isOrphan: true,
        parentTitle: "Example " + libraryID,
        fileName: "paper.pdf",
        hasPrecise: true,
      }));
    },
    async deleteResult(entry, options) {
      deleted.push([entry.libraryID, { ...options }]);
    },
    ...overrides,
  };
  const dom = new JSDOM(html, {
    runScripts: "outside-only",
    url: "https://example.invalid/taskManager.html",
  });
  const { window } = dom;
  t.after(() => window.close());
  window.arguments = [
    {
      service,
      initialTab: "results",
      taskStore: { getTasks: () => [], subscribe: () => () => {} },
    },
  ];
  const doc = window.document;
  window.eval(doc.querySelector("script").textContent);
  await setImmediate();
  const byId = (id) => doc.getElementById(id);
  const cards = [...doc.querySelectorAll(".result-card")];
  const escape = () =>
    doc.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  return { doc, byId, cards, deleted, escape };
}

test("bulk deletion tracks the library and resets orphan options", async (t) => {
  const { byId, cards, deleted } = await dialog(t);
  cards[0].querySelector("input").click();
  byId("btnBatchDelete").click();
  assert.equal(byId("delItemTitle").textContent, "Example 1");
  byId("delConfirmBtn").click();
  await setImmediate();
  assert.deepEqual(deleted, [
    [1, { removeTags: false, removeLayoutAttachment: false }],
  ]);
});

test("all-orphan selections hide attachment actions and dismiss safely", async (t) => {
  const { doc, byId, deleted, escape } = await dialog(t);
  byId("selectAllCb").click();
  const button = byId("btnBatchDelete");
  button.focus();
  button.click();
  assert.equal(byId("delOptions").style.display, "none");
  assert.equal(doc.activeElement, byId("delCancelBtn"));
  assert.equal(doc.querySelector(".tabs-nav").inert, true);
  escape();
  assert.equal(doc.activeElement, button);
  assert.equal(byId("delModal").style.display, "none");
  button.click();
  byId("delTitle").click();
  assert.equal(byId("delModal").style.display, "flex");
  byId("delModal").click();
  assert.equal(byId("delModal").style.display, "none");
  assert.equal(doc.querySelector(".tabs-nav").inert, false);
  assert.deepEqual(deleted, []);
});

test("a late preview cannot replace a newly opened document", async (t) => {
  const reads = [Promise.withResolvers(), Promise.withResolvers()];
  const { byId, cards, escape } = await dialog(t, {
    readMarkdown: (entry) => reads[entry.libraryID - 1].promise,
  });
  const preview = (i) =>
    [...cards[i].querySelectorAll("button")]
      .find((button) => button.textContent.includes("Preview"))
      .click();
  preview(0);
  escape();
  preview(1);
  assert.equal(byId("mdCopyBtn").disabled, true);
  reads[1].resolve("second");
  await setImmediate();
  reads[0].resolve("first");
  await setImmediate();
  assert.equal(byId("mdContent").textContent, "second");
  assert.equal(byId("mdCopyBtn").disabled, false);
  byId("mdModal").click();
  assert.equal(byId("mdModal").style.display, "none");
  assert.equal(byId("mdContent").textContent, "");
});

test("cleaning orphans requires confirmation and reports progress inline", async (t) => {
  const clean = [];
  const { byId, escape } = await dialog(t, {
    async cleanOrphans(entries) {
      clean.push(entries.length);
      return { count: 1, freedBytes: 45 };
    },
  });
  byId("btnScanOrphans").click();
  escape();
  assert.deepEqual(clean, []);
  byId("btnScanOrphans").click();
  byId("delConfirmBtn").click();
  await setImmediate();
  assert.deepEqual(clean, [2]);
  assert.match(byId("resultNotice").textContent, /Cleaned 1/);
});
