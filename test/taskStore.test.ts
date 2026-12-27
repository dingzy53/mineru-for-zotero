import { assert } from "chai";
import {
  getTaskStoreFilePath,
  TaskManagerStore,
  taskStore,
  type TaskRecord,
} from "../src/modules/taskStore";

describe("taskStore", function () {
  afterEach(async function () {
    await taskStore.clearHistory();
  });

  it("recovers pending and running tasks before applying early mutations", async function () {
    const file = getTaskStoreFilePath() + ".startup-test";
    const pending = {
      ...taskRecord("8101"),
      status: "pending",
      resume: { chunks: [{ taskID: "saved" }] },
    };
    await IOUtils.writeUTF8(
      file,
      JSON.stringify([pending, taskRecord("8102"), taskRecord("8103")]),
    );
    let paths = 0;
    const store = new TaskManagerStore(async () => {
      paths++;
      return file;
    });
    assert.equal(paths, 0);
    try {
      const write = store.upsertTask({
        ...taskRecord("8103"),
        title: "New session",
      });
      const flush = store.waitForPersistence();
      await flush;
      const stored = JSON.parse(await IOUtils.readUTF8(file)) as TaskRecord[];
      assert.equal(paths, 1);
      assert.deepEqual(
        stored.map((task) => task.status),
        ["failed", "failed", "running"],
      );
      assert.include(stored[0].detail, "Resume");
      assert.equal(stored[0].resume?.chunks[0].taskID, "saved");
      assert.include(stored[1].detail, "Retry");
      assert.equal(stored[2].title, "New session");
      await write;
    } finally {
      await IOUtils.remove(file, { ignoreAbsent: true });
    }
  });

  it("applies early history cleanup after reading saved records", async function () {
    const file = getTaskStoreFilePath() + ".clear-test";
    await IOUtils.writeUTF8(file, JSON.stringify([taskRecord("8201")]));
    const store = new TaskManagerStore(async () => file);
    try {
      await store.clearHistory();
      assert.deepEqual(store.getTasks(), []);
      assert.deepEqual(JSON.parse(await IOUtils.readUTF8(file)), []);
    } finally {
      await IOUtils.remove(file, { ignoreAbsent: true });
    }
  });

  it("keeps notifying and saving when a listener throws", async function () {
    await taskStore.waitUntilLoaded();
    const notified: string[] = [];
    const unsubscribeBroken = taskStore.subscribe(() => {
      throw new Error("listener of a closed window");
    });
    const unsubscribeLive = taskStore.subscribe(() => {
      notified.push("live");
    });

    try {
      await taskStore.upsertTask(taskRecord("7301"));
      await taskStore.updateTaskStatus("7301", "failed", "network error");
      await taskStore.waitForPersistence();
    } finally {
      unsubscribeBroken();
      unsubscribeLive();
    }

    assert.equal(taskStore.getTask("7301")?.status, "failed");
    assert.lengthOf(notified, 2);
    const saved = JSON.parse(
      await IOUtils.readUTF8(getTaskStoreFilePath()),
    ) as TaskRecord[];
    assert.equal(saved.find((task) => task.id === "7301")?.status, "failed");
  });

  it("stops notifying a listener after it unsubscribes", async function () {
    await taskStore.waitUntilLoaded();
    let calls = 0;
    const unsubscribe = taskStore.subscribe(() => {
      calls += 1;
    });

    await taskStore.upsertTask(taskRecord("7302"));
    unsubscribe();
    await taskStore.updateTaskStatus("7302", "succeeded");

    assert.equal(calls, 1);
  });

  it("clears stale detail on terminal status and lists running tasks first", async function () {
    await taskStore.waitUntilLoaded();
    await taskStore.upsertTask({
      ...taskRecord("7303"),
      detail: "MinerU connection interrupted; reconnecting (attempt 2, in 6s)",
      createdAt: 1000,
    });
    await taskStore.updateTaskStatus("7303", "failed", "server stopped");
    assert.isUndefined(taskStore.getTask("7303")?.detail);
    assert.equal(taskStore.getTask("7303")?.error, "server stopped");

    await taskStore.upsertTask({
      ...taskRecord("7304"),
      status: "running",
      createdAt: 500,
    });
    await taskStore.upsertTask({
      ...taskRecord("7305"),
      status: "succeeded",
      createdAt: 2000,
    });
    const ids = taskStore.getTasks().map((t) => t.id);
    assert.equal(ids[0], "7304");
  });
});

function taskRecord(id: string): TaskRecord {
  return {
    id,
    attachment: {
      id: Number(id),
      key: `TASK${id}`,
      libraryID: 1,
      fileName: "a.pdf",
      filePath: "/tmp/a.pdf",
      mtime: 1,
    },
    title: "Task store test",
    status: "running",
    progress: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}
