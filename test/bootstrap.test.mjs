import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

function loadBootstrap(hooks) {
  const source = readFileSync(
    new URL("../addon/bootstrap.js", import.meta.url),
    "utf8",
  );
  const context = {
    APP_SHUTDOWN: 2,
    Zotero: { __addonInstance__: hooks ? { hooks } : undefined },
  };
  runInNewContext(source, context);
  return context.shutdown;
}

test("quitting waits for the task queue without tearing down windows", async () => {
  const events = [];
  const { promise, resolve } = Promise.withResolvers();
  const shutdown = loadBootstrap({
    onAppShutdown: async () => {
      events.push("flush");
      await promise;
      events.push("flushed");
    },
    onShutdown: () => events.push("teardown"),
  });
  const finished = shutdown({}, 2).then(() => events.push("finished"));
  await Promise.resolve();
  assert.deepEqual(events, ["flush"]);
  resolve();
  await finished;
  assert.deepEqual(events, ["flush", "flushed", "finished"]);
});

test("disabling still runs full teardown, and partial startup can quit", async () => {
  const events = [];
  await loadBootstrap({
    onAppShutdown: () => events.push("flush"),
    onShutdown: () => events.push("teardown"),
  })({}, 4);
  assert.deepEqual(events, ["teardown"]);
  await loadBootstrap()({}, 2);
});
