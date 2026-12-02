import { assert } from "chai";
import { createMinerUClientForSettings } from "../src/modules/mineruClient";
import {
  describeURL,
  MinerUUploadTimeoutError,
  runUpload,
  uploadTimeoutMs,
  UPLOAD_MIN_TIMEOUT_MS,
  type UploadControl,
} from "../src/modules/mineruClient/upload";
import { createAbortController } from "../src/modules/mineruClient/abort";
import { createFallbackUpload } from "../src/modules/mineruClient/v4";
import { createUploadProgressReporter } from "../src/modules/parseManager";

const PRESIGNED =
  "https://bucket.example.com/upload/a.pdf?X-Signature=secret&Expires=1";

/** A transport that never answers on its own and rejects when aborted. */
function hangingUpload(control: UploadControl): Promise<Response> {
  return new Promise((_, reject) => {
    control.signal?.addEventListener("abort", () =>
      reject(new Error("Upload aborted")),
    );
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("upload guard", function () {
  it("scales the time limit with the file size, with a floor", function () {
    assert.equal(uploadTimeoutMs(1024), UPLOAD_MIN_TIMEOUT_MS);
    assert.isAbove(uploadTimeoutMs(200 * 1024 * 1024), UPLOAD_MIN_TIMEOUT_MS);
  });

  it("aborts a stalled upload and reports a timeout", async function () {
    let signal: AbortSignal | undefined;
    const logs: string[] = [];
    const error = await rejectionOf(
      runUpload(
        (control) => {
          signal = control.signal;
          return hangingUpload(control);
        },
        { url: PRESIGNED, bytes: 4 },
        { timeoutMs: 20, log: (message) => logs.push(message) },
      ),
    );

    assert.instanceOf(error, MinerUUploadTimeoutError);
    assert.equal((error as MinerUUploadTimeoutError).status, 408);
    assert.equal((error as MinerUUploadTimeoutError).stage, "upload");
    assert.isTrue(signal?.aborted);
    // The pre-signed query string is a credential: never in the log
    assert.isTrue(logs.some((line) => line.includes("upload started")));
    assert.isTrue(logs.some((line) => line.includes("upload failed")));
    assert.isTrue(logs.every((line) => !line.includes("secret")));
  });

  it("keeps a slow upload alive while it reports progress", async function () {
    const seen: number[] = [];
    const response = await runUpload(
      (control) =>
        new Promise<Response>((resolve) => {
          let sent = 0;
          const tick = setInterval(() => {
            sent += 1;
            control.onProgress?.(sent, 6);
            if (sent === 6) {
              clearInterval(tick);
              resolve(new Response("", { status: 200 }));
            }
          }, 20);
        }),
      { url: PRESIGNED, bytes: 6 },
      // The total limit alone would stop it; progress switches to the stall limit
      {
        timeoutMs: 100,
        stallMs: 400,
        onProgress: (sent) => seen.push(sent),
        log: () => {},
      },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
  });

  it("stops when progress stops", async function () {
    const error = await rejectionOf(
      runUpload(
        (control) => {
          setTimeout(() => control.onProgress?.(1, 10), 5);
          return hangingUpload(control);
        },
        { url: PRESIGNED, bytes: 10 },
        { timeoutMs: 10_000, stallMs: 30, log: () => {} },
      ),
    );
    assert.instanceOf(error, MinerUUploadTimeoutError);
    assert.include((error as Error).message, "no progress");
  });

  it("describes a URL without its query string", function () {
    assert.equal(
      describeURL(PRESIGNED),
      "https://bucket.example.com/upload/a.pdf",
    );
  });

  it("tries no further v4 transport once the upload was aborted", async function () {
    let second = 0;
    const upload = createFallbackUpload([
      async () => {
        throw new Error("first transport failed");
      },
      async () => {
        second++;
        return new Response("", { status: 200 });
      },
    ]);
    const controller = new AbortController();
    controller.abort();

    await rejectionOf(
      upload(PRESIGNED, new Uint8Array([1]), { signal: controller.signal }),
    );
    assert.equal(second, 0);
  });

  it("passes upload progress from the transport to submitPdf's caller", async function () {
    const progress: Array<[number, number]> = [];
    const client = createMinerUClientForSettings({
      source: "local",
      apiKey: "",
      localApiBaseURL: "http://127.0.0.1:8000",
      readBinary: async () => new Uint8Array([37, 80, 68, 70]),
      uploadBinary: async (_url, body, _headers, control) => {
        control?.onProgress?.(body.byteLength, body.byteLength);
        return new Response("{}", { status: 200 });
      },
      log: () => {},
      fetch: async (url, init) => {
        const value = String(url);
        if (value.endsWith("/v1/health")) {
          return Response.json({
            features: { task_output_formats: ["default"] },
          });
        }
        if (value.endsWith("/v1/tasks") && init?.method === "POST") {
          return Response.json(
            {
              task_id: "task-1",
              status: "waiting-file",
              files: [
                {
                  file_id: "file-1",
                  status: "waiting-file",
                  upload: { url: "/v1/tasks/task-1/uploads/file-1" },
                },
              ],
            },
            { status: 202 },
          );
        }
        throw new Error(`unexpected ${init?.method} ${value}`);
      },
    });

    await client.submitPdf("/tmp/a.pdf", {
      onUploadProgress: (sent, total) => progress.push([sent, total]),
    });
    assert.deepEqual(progress, [[4, 4]]);
  });

  it("reports whole-percent progress at most once a second, and 100%", function () {
    let clock = 0;
    const reports: string[] = [];
    const report = createUploadProgressReporter(
      (detail) => reports.push(detail),
      () => clock,
    );

    report(10, 100); // 10%: reported
    clock = 200;
    report(20, 100); // within a second: skipped
    clock = 1300;
    report(20, 100); // 20%: reported
    report(20, 100); // same percent: skipped
    clock = 1400;
    report(100, 100); // 100%: always reported
    report(5, 0); // unknown total: ignored

    assert.lengthOf(reports, 3);
  });

  describe("createAbortController", function () {
    it("uses the global AbortController when there is one", function () {
      const controller = createAbortController([
        () => {
          throw new Error("no window needed");
        },
      ]);
      assert.instanceOf(controller, AbortController);
    });

    it("borrows the constructor from a window in the plugin sandbox", async function () {
      await withoutGlobalAbortController((Saved) => {
        const controller = createAbortController([
          () => {
            throw new Error("no hidden window here");
          },
          () => null,
          () => ({ AbortController: Saved }),
        ]);
        assert.instanceOf(controller, Saved);
        controller?.abort();
        assert.isTrue(controller?.signal.aborted);
      });
    });

    it("returns undefined when no window offers one", async function () {
      await withoutGlobalAbortController(() => {
        assert.isUndefined(createAbortController([() => null, () => ({})]));
      });
    });

    it("still times out an upload when no AbortController can be found", async function () {
      await withoutGlobalAbortController(async () => {
        const logs: string[] = [];
        const error = await rejectionOf(
          runUpload(
            () => new Promise<Response>(() => {}),
            { url: PRESIGNED, bytes: 4 },
            { timeoutMs: 20, log: (message) => logs.push(message) },
          ),
        );
        assert.instanceOf(error, MinerUUploadTimeoutError);
        assert.isTrue(logs.some((line) => line.includes("upload started")));
      });
    });
  });
});

/**
 * Zotero's plugin sandbox has no AbortController; tests run where one exists.
 * Hide the global for the duration of `run`.
 */
async function withoutGlobalAbortController<T>(
  run: (Saved: typeof AbortController) => Promise<T> | T,
): Promise<T> {
  const globals = globalThis as { AbortController?: typeof AbortController };
  const Saved = globals.AbortController as typeof AbortController;
  globals.AbortController = undefined;
  try {
    return await run(Saved);
  } finally {
    globals.AbortController = Saved;
  }
}
