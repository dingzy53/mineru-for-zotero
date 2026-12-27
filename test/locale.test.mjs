import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the combined Fluent bundle contains each message once, including all column labels", () => {
  const messages = new Map();
  for (const file of ["addon", "mainWindow"]) {
    const ftl = readFileSync(
      new URL(`../addon/locale/en-US/${file}.ftl`, import.meta.url),
      "utf8",
    );
    for (const [, key] of ftl.matchAll(/^([\w-]+)\s*=/gm)) {
      assert.ok(!messages.has(key), `Duplicate Fluent key ${key} in ${file}`);
      messages.set(key, file);
    }
  }
  for (const suffix of ["", "-precise", "-lite", "-running", "-unparsed"]) {
    const key = `item-tree-column-mineru-parse${suffix}`;
    assert.equal(messages.get(key), "mainWindow", key);
  }

  const dialog = readFileSync(
    new URL("../addon/content/taskManager.html", import.meta.url),
    "utf8",
  );
  for (const [, key] of dialog.matchAll(/["'](task-manager-[\w-]+)["']/g))
    assert.ok(messages.has(key), `Missing dialog text ${key}`);
});
