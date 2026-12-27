import { assert } from "chai";
import { readDirectoryEntries } from "../src/modules/storageFs";

describe("storageFs", function () {
  it("includes files as well as directories and closes the iterator", async function () {
    let closed = 0;
    const names = await readDirectoryEntries({
      async forEach(visit: (entry: { isDir: boolean; name: string }) => void) {
        visit({ isDir: false, name: "chart.png" });
        visit({ isDir: true, name: "part0" });
      },
      close() {
        closed++;
      },
    });
    assert.deepEqual(names, ["chart.png", "part0"]);
    assert.equal(closed, 1);
  });

  it("closes the iterator when a directory read fails", async function () {
    let closed = 0;
    const error = await readDirectoryEntries({
      async forEach() {
        throw new Error("Missing folder");
      },
      close() {
        closed++;
      },
    }).catch((e: Error) => e.message);
    assert.equal(error, "Missing folder");
    assert.equal(closed, 1);
  });
});
