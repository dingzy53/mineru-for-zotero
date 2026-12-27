import { assert } from "chai";
import {
  createMinerUClientForSettings,
  createV1MinerUClient,
  createV4MinerUClient,
  MinerURequestError,
  MinerUTaskError,
  MinerUTaskFailedError,
  MinerUUnsupportedTierError,
} from "../src/modules/mineruClient";
import {
  fallbackDownloadBinary,
  normalizeResponseStatus,
} from "../src/modules/mineruClient/http";
import { requestJson, requestOk } from "../src/modules/mineruClient/api";
import {
  detectV1Protocol,
  extractJobError,
  mapTaskStatus,
  taskFileName,
} from "../src/modules/mineruClient/v1";
import { createFallbackUpload } from "../src/modules/mineruClient/v4";
import { readZip } from "../src/modules/mineruClient/zip";
import { probeLocalMinerU } from "../src/modules/mineruClient/probe";
import { isRetryableNetworkError } from "../src/modules/parseNetwork";

const ONLINE_BASE = "https://mineru.net/api";
const LOCAL_BASE = "http://127.0.0.1:8000";

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function recordCall(
  calls: RecordedCall[],
  url: string | URL | Request,
  init: RequestInit | undefined,
): RecordedCall {
  const call: RecordedCall = {
    method: init?.method ?? "GET",
    url: typeof url === "object" && "url" in url ? url.url : String(url),
    headers: toHeaderRecord(init?.headers),
    body: init?.body,
  };
  calls.push(call);
  return call;
}

function toHeaderRecord(
  headers: HeadersInit | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return { ...(headers as Record<string, string>) };
}

function healthResponse(sources: string[]): Response {
  return jsonResponse({
    status: "ok",
    features: {
      webhook: false,
      sources,
      output_formats: ["markdown", "middle_json", "structured_content", "zip"],
    },
  });
}

describe("mineruClient (V1)", function () {
  it("uses the official v4 API for online parsing", async function () {
    const calls: RecordedCall[] = [];
    const client = createMinerUClientForSettings({
      source: "online",
      apiKey: "secret-token",
      tier: "standard",
      readBinary: async () => new Uint8Array([37, 80, 68, 70]),
      fetch: async (url, init) => {
        const call = recordCall(calls, url, init);
        if (call.url.endsWith("/v4/file-urls/batch")) {
          return jsonResponse({
            code: 0,
            data: {
              batch_id: "batch-1",
              file_urls: ["https://oss.example/upload/1.pdf"],
            },
          });
        }
        if (call.url === "https://oss.example/upload/1.pdf") {
          return new Response("", { status: 200 });
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      },
    });

    const result = await client.submitPdf("C:/tmp/a.pdf");

    assert.deepEqual(result, { taskID: "batch-1" });
    const createUpload = calls.find((call) =>
      call.url.endsWith("/v4/file-urls/batch"),
    );
    assert.isDefined(createUpload);
    assert.equal(createUpload!.method, "POST");
    assert.equal(createUpload!.headers.Authorization, "Bearer secret-token");
    const uploadBody = JSON.parse(String(createUpload!.body));
    assert.equal(uploadBody.model_version, "vlm");
    assert.deepEqual(uploadBody.files, [{ name: "a.pdf" }]);

    const upload = calls.find(
      (call) => call.url === "https://oss.example/upload/1.pdf",
    );
    assert.isDefined(upload);
    assert.equal(upload!.method, "PUT");
    // Pre-signed object storage: the API key must not leak and, per the
    // official docs, the upload must not set a Content-Type header.
    assert.isUndefined(upload!.headers.Authorization);
    assert.isUndefined(upload!.headers["Content-Type"]);
  });

  it("rejects a result entry that declares an oversized payload", async function () {
    const zip = createStoredZipBytes({ "full.md": "# Title" });
    patchCentralUncompressedSize(zip, "full.md", 300 * 1024 * 1024);

    let error: unknown;
    try {
      await readZip(zip.buffer as ArrayBuffer);
    } catch (caught) {
      error = caught;
    }

    assert.instanceOf(error, MinerUTaskError);
    assert.include(String((error as Error).message), "too large");
  });

  it("rejects a stored entry with a different uncompressed size", async function () {
    const zip = createStoredZipBytes({ "full.md": "# Title" });
    patchCentralUncompressedSize(zip, "full.md", 1);
    const error = await readZip(zip.buffer as ArrayBuffer).catch((e) => e);
    assert.match(error.message, /size mismatch/);
  });

  it("skips a non-result entry before applying the size cap", async function () {
    const zip = createStoredZipBytes({
      "full.md": "# Title",
      "notes.txt": "ignored",
      "original.pdf": "skip the source PDF",
    });
    patchCentralUncompressedSize(zip, "notes.txt", 300 * 1024 * 1024);

    const entries = await readZip(zip.buffer as ArrayBuffer);

    assert.deepEqual([...entries.keys()], ["full.md"]);
  });

  it("downloads and parses the v4 full_zip_url result", async function () {
    const zip = createStoredZipBytes({
      "full.md": "# Title",
      "layout.json": JSON.stringify({
        pdf_info: [{ para_blocks: [{ type: "text", bbox: [0, 0, 1, 1] }] }],
      }),
      "images/pic.png": new Uint8Array([137, 80, 78, 71]),
    });
    const client = createV4MinerUClient({
      apiKey: "k",
      baseURL: ONLINE_BASE,
      fetch: async (url) => {
        const value = String(url);
        if (value.endsWith("/v4/extract-results/batch/batch-1")) {
          return jsonResponse({
            code: 0,
            data: {
              batch_id: "batch-1",
              extract_result: [
                { state: "done", full_zip_url: "https://cdn.example/r.zip" },
              ],
            },
          });
        }
        if (value === "https://cdn.example/r.zip") {
          return new Response(zip, { status: 200 });
        }
        throw new Error(`unexpected ${value}`);
      },
    });

    const result = await client.downloadResult("batch-1");

    assert.equal(result.kind, "precise");
    if (result.kind !== "precise") {
      return;
    }
    assert.equal(result.markdown, "# Title");
    assert.deepEqual(result.images, [
      { path: "pic.png", bytes: new Uint8Array([137, 80, 78, 71]) },
    ]);
    assert.isObject(result.rawResult);
  });

  it("reports the MinerU error code of a failed v4 task", async function () {
    const client = v4ClientAnswering(() =>
      jsonResponse({
        code: 0,
        msg: "ok",
        trace_id: "trace-1",
        data: {
          batch_id: "batch-1",
          extract_result: [
            {
              file_name: "a.pdf",
              state: "failed",
              err_code: -60010,
              err_msg: "parsing failed, please try again later",
            },
          ],
        },
      }),
    );

    assert.deepEqual(await client.pollTask("batch-1"), {
      status: "failed",
      error: "parsing failed, please try again later (code -60010)",
    });
  });

  it("names the batch when a failed v4 task carries no error code", async function () {
    const expected =
      "parsing failed, please try again later " +
      "(no error code returned by MinerU; batch batch-1)";
    for (const errCode of [null, undefined, 0, ""]) {
      const client = v4ClientAnswering(() =>
        jsonResponse({
          code: 0,
          msg: "ok",
          data: {
            batch_id: "batch-1",
            extract_result: [
              {
                state: "failed",
                err_code: errCode,
                err_msg: "parsing failed, please try again later",
              },
            ],
          },
        }),
      );

      assert.deepEqual(await client.pollTask("batch-1"), {
        status: "failed",
        error: expected,
      });
      const error = await rejectionOf(client.downloadResult("batch-1"));
      assert.instanceOf(error, MinerUTaskFailedError);
      assert.equal((error as Error).message, expected);
    }
  });

  it("keeps the error code of a v4 request MinerU rejects", async function () {
    const client = createV4MinerUClient({
      apiKey: "k",
      baseURL: ONLINE_BASE,
      readBinary: async () => new Uint8Array([37, 80, 68, 70]),
      fetch: async () =>
        jsonResponse({
          code: -60018,
          msg: "daily extract task limit reached",
          trace_id: "trace-2",
        }),
    });

    const error = await rejectionOf(client.submitPdf("C:/tmp/a.pdf"));

    assert.instanceOf(error, MinerUTaskError);
    assert.notInstanceOf(error, MinerUTaskFailedError);
    assert.equal(
      (error as Error).message,
      "daily extract task limit reached (code -60018)",
    );
  });

  it("names the request when a rejected v4 request carries no code", async function () {
    const client = v4ClientAnswering(() =>
      jsonResponse({ msg: "service busy", trace_id: "trace-3" }),
    );

    const error = await rejectionOf(client.pollTask("batch-1"));

    assert.equal(
      (error as Error).message,
      "service busy (no error code returned by MinerU; trace_id trace-3)",
    );
  });

  it("reports the code of the v4 gateway envelope for an invalid token", async function () {
    // The body mineru.net answers with for a token it does not accept.
    const client = v4ClientAnswering(() =>
      jsonResponse(
        {
          traceId: "34a472fa1263",
          msgCode: "A0202",
          msg: "user authenticate failed",
          data: null,
          success: false,
          total: 0,
        },
        401,
      ),
    );

    const error = await rejectionOf(client.pollTask("batch-1"));

    assert.instanceOf(error, MinerURequestError);
    assert.equal((error as MinerURequestError).status, 401);
    assert.equal(
      (error as Error).message,
      "MinerU poll request failed: status 401; A0202: user authenticate failed",
    );
  });

  it("uses the local source without uploading when health advertises it", async function () {
    const calls: RecordedCall[] = [];
    const client = createMinerUClientForSettings({
      source: "local",
      apiKey: "",
      tier: "basic",
      localApiBaseURL: LOCAL_BASE,
      readBinary: async () => new Uint8Array([37, 80, 68, 70]),
      fetch: async (url, init) => {
        const call = recordCall(calls, url, init);
        if (call.url.endsWith("/v1/health")) {
          return healthResponse(["file_id", "local"]);
        }
        if (call.url.endsWith("/v1/parse/jobs")) {
          return jsonResponse({ job_id: "job-local" }, 202);
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      },
    });

    const result = await client.submitPdf("C:/tmp/a.pdf", {
      pageRange: "1-100",
    });

    assert.deepEqual(result, { taskID: "job-local" });
    assert.isEmpty(calls.filter((call) => call.url.includes("/v1/uploads")));
    const job = calls.find((call) => call.url.endsWith("/v1/parse/jobs"));
    const jobBody = JSON.parse(String(job!.body));
    assert.deepEqual(jobBody.files, [
      { source: { type: "local", path: "C:/tmp/a.pdf" }, page_range: "1-100" },
    ]);
    assert.equal(jobBody.tier, "basic");
  });

  it("adds auth to same-origin uploads only", async function () {
    const calls: RecordedCall[] = [];
    const client = createMinerUClientForSettings({
      source: "local",
      apiKey: "local-key",
      tier: "standard",
      localApiBaseURL: LOCAL_BASE,
      readBinary: async () => new Uint8Array([37, 80, 68, 70]),
      fetch: async (url, init) => {
        const call = recordCall(calls, url, init);
        if (call.url.endsWith("/v1/health")) {
          return healthResponse(["file_id"]);
        }
        if (call.url.endsWith("/v1/uploads")) {
          return jsonResponse({
            id: "upload_2",
            status: "pending",
            upload_url: "/v1/uploads/upload_2/content",
            upload_method: "PUT",
            upload_headers: { "Content-Type": "application/pdf" },
          });
        }
        if (call.url.endsWith("/v1/uploads/upload_2/content")) {
          return new Response("", { status: 200 });
        }
        if (call.url.endsWith("/v1/uploads/upload_2/complete")) {
          return jsonResponse({ file: { id: "file-2" } });
        }
        if (call.url.endsWith("/v1/parse/jobs")) {
          return jsonResponse({ job_id: "job-2" }, 202);
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      },
    });

    await client.submitPdf("C:/tmp/a.pdf");

    const upload = calls.find((call) =>
      call.url.endsWith("/v1/uploads/upload_2/content"),
    );
    assert.isDefined(upload);
    assert.equal(upload!.url, `${LOCAL_BASE}/v1/uploads/upload_2/content`);
    assert.equal(upload!.headers.Authorization, "Bearer local-key");
  });

  it("reuses a deduplicated file without re-uploading", async function () {
    const calls: RecordedCall[] = [];
    const client = createMinerUClientForSettings({
      source: "local",
      apiKey: "local-key",
      tier: "standard",
      localApiBaseURL: LOCAL_BASE,
      readBinary: async () => new Uint8Array([37, 80, 68, 70]),
      fetch: async (url, init) => {
        const call = recordCall(calls, url, init);
        if (call.url.endsWith("/v1/health")) {
          return healthResponse(["file_id"]);
        }
        if (call.url.endsWith("/v1/uploads")) {
          return jsonResponse({
            status: "completed",
            file: {
              id:
                JSON.parse(String(call.body)).filename === "b.pdf"
                  ? "file-b"
                  : "file-dedup",
            },
          });
        }
        if (call.url.endsWith("/v1/parse/jobs")) {
          return jsonResponse({ job_id: "job-3" }, 202);
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      },
    });

    await client.submitPdf("C:/tmp/a.pdf");

    assert.isEmpty(
      calls.filter(
        (call) => call.method === "PUT" || call.url.includes("/complete"),
      ),
    );
    const job = calls.find((call) => call.url.endsWith("/v1/parse/jobs"));
    const jobBody = JSON.parse(String(job!.body));
    assert.deepEqual(jobBody.files, [
      { source: { type: "file_id", file_id: "file-dedup" } },
    ]);
    await client.submitPdf("C:/tmp/a.pdf");
    await client.submitPdf("C:/tmp/b.pdf");
    assert.lengthOf(
      calls.filter((call) => call.url.endsWith("/v1/uploads")),
      2,
    );
    const jobs = calls.filter((call) => call.url.endsWith("/v1/parse/jobs"));
    assert.deepEqual(
      jobs.map((call) => JSON.parse(String(call.body)).files[0].source.file_id),
      ["file-dedup", "file-dedup", "file-b"],
    );
  });

  it("maps V1 job statuses to plugin statuses", async function () {
    const statuses: string[] = [];
    const client = createV1MinerUClient({
      apiKey: "k",
      baseURL: ONLINE_BASE,
      fetch: async (url, init) => {
        const value = String(url);
        if (value.endsWith("/v1/health")) {
          return healthResponse(["file_id"]);
        }
        if (value.endsWith("/v1/parse/jobs/job-x")) {
          const status = statuses.shift();
          if (status === "failed" || status === "partial") {
            return jsonResponse({
              status,
              files: [{ status: "failed", error: { message: "boom" } }],
            });
          }
          return jsonResponse({ status });
        }
        throw new Error(`unexpected ${String(url)}`);
      },
    });

    statuses.push("queued");
    assert.deepEqual(await client.pollTask("job-x"), { status: "running" });

    statuses.push("running");
    assert.deepEqual(await client.pollTask("job-x"), { status: "running" });

    statuses.push("completed");
    assert.deepEqual(await client.pollTask("job-x"), { status: "succeeded" });

    statuses.push("partial");
    assert.deepEqual(await client.pollTask("job-x"), {
      status: "failed",
      error: "boom (no error code returned by MinerU)",
    });
  });

  it("surfaces the MinerU job error code together with the message", function () {
    assert.equal(
      extractJobError({
        status: "failed",
        error: {
          code: "-60015",
          message: "convert failed, please try again later",
        },
      }),
      "convert failed, please try again later (code -60015)",
    );
  });

  it("surfaces the file-level error code of a self-hosted V1 job", function () {
    // A self-hosted server reports failures per file, never on the job.
    assert.equal(
      extractJobError({
        job_id: "job-1",
        status: "failed",
        files: [
          {
            status: "failed",
            error: {
              type: "engine_error",
              code: "parse_failed",
              message: "PDF is encrypted",
            },
          },
        ],
      }),
      "PDF is encrypted (code parse_failed)",
    );
  });

  it("names the job when a failed V1 job carries no error code", function () {
    assert.equal(
      extractJobError({ job_id: "job-1", status: "canceled" }),
      "MinerU job ended with status canceled " +
        "(no error code returned by MinerU; job job-1)",
    );
  });

  it("forwards authorization headers through the download fallback wrapper", async function () {
    const primaryCalls: Array<{
      url: string;
      headers?: Record<string, string>;
    }> = [];
    const fallbackCalls: Array<{
      url: string;
      headers?: Record<string, string>;
    }> = [];
    const downloadBinary = fallbackDownloadBinary(
      async (url, headers) => {
        primaryCalls.push({ url, headers });
        return new Response(new Uint8Array([1]), { status: 200 });
      },
      async (url, headers) => {
        fallbackCalls.push({ url, headers });
        return new Response(new Uint8Array([2]), { status: 200 });
      },
    );

    await downloadBinary("https://mineru.net/api/v1/files/md/content", {
      Authorization: "Bearer secret",
    });

    assert.deepEqual(primaryCalls, [
      {
        url: "https://mineru.net/api/v1/files/md/content",
        headers: { Authorization: "Bearer secret" },
      },
    ]);
    assert.lengthOf(fallbackCalls, 0);
  });

  it("forwards authorization headers to the fallback downloader too", async function () {
    const fallbackCalls: Array<{
      url: string;
      headers?: Record<string, string>;
    }> = [];
    const downloadBinary = fallbackDownloadBinary(
      async () => {
        throw new Error("primary failed");
      },
      async (url, headers) => {
        fallbackCalls.push({ url, headers });
        return new Response(new Uint8Array([2]), { status: 200 });
      },
    );

    await downloadBinary("https://mineru.net/api/v1/files/md/content", {
      Authorization: "Bearer secret",
    });

    assert.deepEqual(fallbackCalls, [
      {
        url: "https://mineru.net/api/v1/files/md/content",
        headers: { Authorization: "Bearer secret" },
      },
    ]);
  });

  it("downloads markdown, middle json, and zip images for precise results", async function () {
    const middleJson = {
      schema: "docvortex.middle",
      schema_version: "2.0",
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "image",
              index: 0,
              bbox: [0, 0, 0.5, 0.5],
              content: [
                {
                  type: "image_body",
                  index: 0,
                  bbox: [0, 0, 0.5, 0.5],
                  content: "",
                  image_path: "page_0_image_0.png",
                },
              ],
            },
          ],
        },
      ],
    };
    const zip = createStoredZipBytes({
      "markdown.md": "# Title",
      "middle_json.json": JSON.stringify(middleJson),
      "images/page_0_image_0.png": new Uint8Array([137, 80, 78, 71]),
    });

    const client = createV1MinerUClient({
      apiKey: "k",
      baseURL: ONLINE_BASE,
      fetch: async (url, init) => {
        const value = String(url);
        if (value.endsWith("/v1/health")) {
          return healthResponse(["file_id"]);
        }
        if (value.endsWith("/v1/parse/jobs/job-4")) {
          return jsonResponse({
            status: "completed",
            files: [
              {
                status: "completed",
                output_files: {
                  markdown: { file_id: "md" },
                  middle_json: { file_id: "mj" },
                  zip: { file_id: "zip" },
                },
              },
            ],
          });
        }
        if (value.endsWith("/v1/files/md/content")) {
          return new Response("# Title from API", { status: 200 });
        }
        if (value.endsWith("/v1/files/mj/content")) {
          return new Response(JSON.stringify(middleJson), { status: 200 });
        }
        if (value.endsWith("/v1/files/zip/content")) {
          return new Response(zip, { status: 200 });
        }
        throw new Error(`unexpected ${String(url)}`);
      },
    });

    const result = await client.downloadResult("job-4");

    assert.equal(result.kind, "precise");
    if (result.kind !== "precise") {
      return;
    }
    assert.equal(result.markdown, "# Title from API");
    assert.deepEqual(result.rawResult, middleJson);
    assert.deepEqual(result.images, [
      { path: "page_0_image_0.png", bytes: new Uint8Array([137, 80, 78, 71]) },
    ]);
  });

  it("returns a lite result when only markdown is available", async function () {
    const client = createV1MinerUClient({
      apiKey: "k",
      baseURL: ONLINE_BASE,
      fetch: async (url) => {
        const value = String(url);
        if (value.endsWith("/v1/health")) {
          return healthResponse(["file_id"]);
        }
        if (value.endsWith("/v1/parse/jobs/job-5")) {
          return jsonResponse({
            status: "completed",
            files: [
              {
                status: "completed",
                output_files: { markdown: { file_id: "md" } },
              },
            ],
          });
        }
        if (value.endsWith("/v1/files/md/content")) {
          return new Response("# Only markdown", { status: 200 });
        }
        throw new Error(`unexpected ${String(url)}`);
      },
    });

    const result = await client.downloadResult("job-5");

    assert.deepEqual(result, { kind: "lite", markdown: "# Only markdown" });
  });

  it("throws a task error when the job fails to submit", async function () {
    const client = createV1MinerUClient({
      apiKey: "k",
      baseURL: ONLINE_BASE,
      readBinary: async () => new Uint8Array([1]),
      fetch: async (url) => {
        const value = String(url);
        if (value.endsWith("/v1/health")) {
          return healthResponse(["file_id"]);
        }
        if (value.endsWith("/v1/uploads")) {
          return jsonResponse({ status: "completed", file: { id: "f" } });
        }
        if (value.endsWith("/v1/parse/jobs")) {
          return jsonResponse({ status: "queued" }, 202);
        }
        throw new Error(`unexpected ${String(url)}`);
      },
    });

    let error: unknown;
    try {
      await client.submitPdf("C:/tmp/a.pdf");
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, MinerUTaskError);
    assert.match((error as Error).message, /missing job_id/);
  });

  describe("V4 upload fallback", function () {
    const pdf = new Uint8Array([37, 80, 68, 70]);
    const transport =
      (calls: string[], name: string, result: Response | Error) => async () => {
        calls.push(name);
        if (result instanceof Error) {
          throw result;
        }
        return result;
      };

    it("does not resend the PDF after a definitive 4xx answer", async function () {
      const calls: string[] = [];
      const upload = createFallbackUpload([
        transport(
          calls,
          "fetch",
          new Response("SignatureDoesNotMatch", { status: 403 }),
        ),
        transport(calls, "xhr", new Response(null, { status: 200 })),
      ]);

      const response = await upload("https://oss.example/put", pdf);

      assert.equal(response.status, 403);
      assert.deepEqual(calls, ["fetch"]);
    });

    it("tries the next transport when one throws", async function () {
      const calls: string[] = [];
      const upload = createFallbackUpload([
        transport(calls, "fetch", new TypeError("NetworkError")),
        transport(calls, "xhr", new Response(null, { status: 200 })),
      ]);

      const response = await upload("https://oss.example/put", pdf);

      assert.equal(response.status, 200);
      assert.deepEqual(calls, ["fetch", "xhr"]);
    });

    it("tries the next transport after a 5xx and reports the last answer", async function () {
      const calls: string[] = [];
      const upload = createFallbackUpload([
        transport(calls, "fetch", new Response(null, { status: 503 })),
        transport(calls, "xhr", new Response(null, { status: 502 })),
      ]);

      const response = await upload("https://oss.example/put", pdf);

      assert.equal(response.status, 502);
      assert.deepEqual(calls, ["fetch", "xhr"]);
    });

    it("rethrows the last error when no transport got an answer", async function () {
      const upload = createFallbackUpload([
        transport([], "fetch", new TypeError("first")),
        transport([], "xhr", new TypeError("second")),
      ]);

      let error: unknown;
      try {
        await upload("https://oss.example/put", pdf);
      } catch (caught) {
        error = caught;
      }

      assert.equal((error as Error).message, "second");
    });

    it("treats XHR status 0 with an empty ArrayBuffer as a connection failure, not 200 OK", async function () {
      assert.equal(normalizeResponseStatus(0, null), 500);
      assert.equal(normalizeResponseStatus(0, ""), 500);
      assert.equal(normalizeResponseStatus(0, new ArrayBuffer(0)), 500);
      assert.equal(normalizeResponseStatus(0, new Uint8Array(0)), 500);
      assert.equal(normalizeResponseStatus(0, new Uint8Array([1]).buffer), 200);

      const emptyError = await rejectionOf(
        requestJson(
          async () => new Response("", { status: 200 }),
          `${LOCAL_BASE}/v1/uploads`,
          "upload",
          { method: "POST" },
        ),
      );
      assert.instanceOf(emptyError, MinerURequestError);
      assert.equal((emptyError as MinerURequestError).status, 0);
      assert.match((emptyError as Error).message, /Empty response/);
    });
  });

  describe("mineruClient (V1 tasks API, MinerU 4.1+)", function () {
    // Shapes copied from MinerU 4.2.3 (`mineru/tasks/contracts.py`,
    // `mineru/parser/api_server.py`).
    function tasksHealthResponse(): Response {
      return jsonResponse({
        status: "ok",
        version: "4.2.3",
        features: {
          task_output_formats: ["default", "docx", "html", "latex"],
          sources: ["upload", "url"],
        },
      });
    }

    function tasksClient(
      handler: (call: RecordedCall) => Response | Promise<Response>,
      calls: RecordedCall[],
      extra: { readBinary?: (path: string) => Promise<Uint8Array> } = {},
    ) {
      return createMinerUClientForSettings({
        source: "local",
        apiKey: "local-key",
        tier: "standard",
        localApiBaseURL: LOCAL_BASE,
        readBinary:
          extra.readBinary ?? (async () => new Uint8Array([37, 80, 68, 70])),
        fetch: async (url, init) => {
          const call = recordCall(calls, url, init);
          if (call.url.endsWith("/v1/health")) {
            return tasksHealthResponse();
          }
          return handler(call);
        },
      });
    }

    it("detects the protocol from /v1/health", function () {
      assert.equal(
        detectV1Protocol({
          features: { task_output_formats: ["default"], sources: ["upload"] },
        }),
        "tasks",
      );
      assert.equal(
        detectV1Protocol({
          features: { output_formats: ["markdown"], sources: ["file_id"] },
        }),
        "jobs",
      );
      assert.equal(detectV1Protocol(null), "jobs");
    });

    it("names the file with a .pdf extension", function () {
      assert.equal(taskFileName("C:/tmp/a.pdf"), "a.pdf");
      assert.equal(taskFileName("/tmp/Paper.PDF"), "Paper.PDF");
      assert.equal(taskFileName("/tmp/noext"), "noext.pdf");
    });

    it("creates a task and uploads the same bytes that were hashed", async function () {
      const calls: RecordedCall[] = [];
      let reads = 0;
      const client = tasksClient(
        (call) => {
          if (call.method === "POST" && call.url.endsWith("/v1/tasks")) {
            return jsonResponse(
              {
                task_id: "task-1",
                status: "waiting-file",
                files: [
                  {
                    file_id: "file-1",
                    file_name: "a.pdf",
                    status: "waiting-file",
                    upload: {
                      url: `${LOCAL_BASE}/v1/tasks/task-1/uploads/file-1`,
                      headers: { "Content-Type": "application/octet-stream" },
                      expires_at: 1,
                    },
                  },
                ],
              },
              202,
            );
          }
          if (call.method === "PUT" && call.url.endsWith("/uploads/file-1")) {
            return jsonResponse({
              task_id: "task-1",
              file_id: "file-1",
              status: "pending",
            });
          }
          throw new Error(`unexpected ${call.method} ${call.url}`);
        },
        calls,
        {
          readBinary: async () => {
            reads++;
            return new Uint8Array([37, 80, 68, 70]);
          },
        },
      );

      const result = await client.submitPdf("C:/tmp/a.pdf", {
        pageRange: "1-200",
      });

      assert.equal(reads, 1);
      assert.deepEqual(result, { taskID: "task-1" });
      assert.isEmpty(
        calls.filter(
          (call) =>
            call.url.includes("/v1/uploads") ||
            call.url.includes("/parse/jobs"),
        ),
      );
      const create = calls.find((call) => call.url.endsWith("/v1/tasks"));
      const body = JSON.parse(String(create!.body));
      assert.deepEqual(Object.keys(body).sort(), [
        "files",
        "output_formats",
        "tier",
      ]);
      assert.deepEqual(body.output_formats, ["default"]);
      assert.equal(body.tier, "standard");
      assert.lengthOf(body.files, 1);
      assert.equal(body.files[0].file_name, "a.pdf");
      assert.equal(body.files[0].bytes, 4);
      assert.equal(body.files[0].page_range, "1-200");
      assert.match(body.files[0].sha256sum, /^[a-f0-9]{64}$/);
      assert.notProperty(body.files[0], "source");

      const put = calls.find((call) => call.method === "PUT");
      assert.equal(put!.headers["Content-Type"], "application/octet-stream");
      assert.equal(put!.headers.Authorization, "Bearer local-key");
    });

    it("skips the upload when the server already has the bytes", async function () {
      const calls: RecordedCall[] = [];
      let reads = 0;
      let created = 0;
      const client = tasksClient(
        (call) => {
          if (call.method === "POST" && call.url.endsWith("/v1/tasks")) {
            created++;
            return jsonResponse(
              {
                task_id: `task-${created}`,
                status: "pending",
                files: [{ file_id: `file-${created}`, status: "pending" }],
              },
              202,
            );
          }
          throw new Error(`unexpected ${call.method} ${call.url}`);
        },
        calls,
        {
          readBinary: async () => {
            reads++;
            return new Uint8Array([37, 80, 68, 70]);
          },
        },
      );

      await client.submitPdf("C:/tmp/a.pdf", { pageRange: "1-200" });
      await client.submitPdf("C:/tmp/a.pdf", { pageRange: "201-400" });

      assert.equal(created, 2);
      assert.isEmpty(calls.filter((call) => call.method === "PUT"));
      // The hash is computed once for all chunks of one PDF
      assert.equal(reads, 1);
    });

    it("cancels the task when its upload fails", async function () {
      const calls: RecordedCall[] = [];
      const client = tasksClient((call) => {
        if (call.method === "POST" && call.url.endsWith("/v1/tasks")) {
          return jsonResponse(
            {
              task_id: "task-9",
              status: "waiting-file",
              files: [
                {
                  file_id: "file-9",
                  status: "waiting-file",
                  upload: {
                    url: "/v1/tasks/task-9/uploads/file-9",
                    headers: {},
                  },
                },
              ],
            },
            202,
          );
        }
        if (call.method === "PUT") {
          return jsonResponse(
            {
              error: {
                code: "upload_interrupted",
                message: "Upload interrupted; retry this file on the same task",
              },
            },
            400,
          );
        }
        if (call.url.endsWith("/v1/tasks/task-9/cancel")) {
          return jsonResponse({ task_id: "task-9", status: "canceled" });
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      }, calls);

      let error: unknown;
      try {
        await client.submitPdf("C:/tmp/a.pdf");
      } catch (caught) {
        error = caught;
      }

      assert.instanceOf(error, MinerURequestError);
      assert.equal((error as MinerURequestError).stage, "upload");
      assert.isDefined(
        calls.find((call) => call.url.endsWith("/v1/tasks/task-9/cancel")),
      );
    });

    it("maps task statuses to plugin statuses", function () {
      for (const status of ["waiting-file", "pending", "running"]) {
        assert.deepEqual(mapTaskStatus({ status }), { status: "running" });
      }
      assert.deepEqual(mapTaskStatus({ status: "completed" }), {
        status: "succeeded",
      });
      const failed = mapTaskStatus({
        task_id: "task-3",
        status: "failed",
        files: [
          {
            status: "failed",
            error: { code: "parse_failed", message: "PDF is encrypted" },
          },
        ],
      });
      assert.equal(failed.status, "failed");
      assert.include(failed.error!, "PDF is encrypted");
      assert.include(failed.error!, "parse_failed");
      assert.equal(mapTaskStatus({ status: "canceled" }).status, "failed");
      assert.include(
        mapTaskStatus({ task_id: "task-4", status: "failed" }).error!,
        "task task-4",
      );
    });

    it("polls the task and reports a lost task as a 404 request error", async function () {
      const calls: RecordedCall[] = [];
      const client = tasksClient((call) => {
        if (call.url.endsWith("/v1/tasks/task-1")) {
          return jsonResponse({
            task_id: "task-1",
            status: "running",
            files: [{ file_id: "file-1", status: "running" }],
          });
        }
        if (call.url.endsWith("/v1/tasks/gone")) {
          return jsonResponse(
            {
              error: { code: "task_not_found", message: "Task gone not found" },
            },
            404,
          );
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      }, calls);

      assert.deepEqual(await client.pollTask("task-1"), { status: "running" });
      let error: unknown;
      try {
        await client.pollTask("gone");
      } catch (caught) {
        error = caught;
      }
      assert.instanceOf(error, MinerURequestError);
      assert.equal((error as MinerURequestError).status, 404);
      assert.equal((error as MinerURequestError).stage, "poll");
    });

    it("downloads the default zip output as a precise result", async function () {
      const middleJson = {
        schema: "docvortex.middle",
        schema_version: "2.0",
        pages: [{ page_idx: 0, blocks: [] }],
      };
      const zip = createStoredZipBytes({
        "markdown.md": "# Title",
        "middle_json.json": JSON.stringify(middleJson),
        "structured_content.json": "{}",
        "images/page_0_image_0.png": new Uint8Array([137, 80, 78, 71]),
      });
      const calls: RecordedCall[] = [];
      const client = tasksClient((call) => {
        if (call.url.endsWith("/v1/tasks/task-1")) {
          return jsonResponse({
            task_id: "task-1",
            status: "completed",
            files: [
              {
                file_id: "file-1",
                status: "completed",
                result_url: `${LOCAL_BASE}/v1/files/file-1/content`,
              },
            ],
          });
        }
        if (call.url.endsWith("/v1/files/file-1/content")) {
          return new Response(zip, { status: 200 });
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      }, calls);

      const result = await client.downloadResult("task-1");

      assert.equal(result.kind, "precise");
      if (result.kind !== "precise") {
        return;
      }
      assert.equal(result.markdown, "# Title");
      assert.deepEqual(result.rawResult, middleJson);
      assert.deepEqual(result.images, [
        {
          path: "page_0_image_0.png",
          bytes: new Uint8Array([137, 80, 78, 71]),
        },
      ]);
      const download = calls.find((call) => call.url.includes("/v1/files/"));
      assert.equal(download!.headers.Authorization, "Bearer local-key");
    });

    it("waits for a loading server instead of guessing its API", async function () {
      const calls: RecordedCall[] = [];
      let healthAnswers = 0;
      const client = createMinerUClientForSettings({
        source: "local",
        apiKey: "",
        localApiBaseURL: LOCAL_BASE,
        readBinary: async () => new Uint8Array([37, 80, 68, 70]),
        fetch: async (url, init) => {
          const call = recordCall(calls, url, init);
          if (call.url.endsWith("/v1/health")) {
            healthAnswers++;
            // 4.2.3 answers 503 while its models load
            return healthAnswers === 1
              ? jsonResponse(
                  {
                    error: {
                      code: "model_preload_pending",
                      message: "Models are loading",
                    },
                  },
                  503,
                )
              : tasksHealthResponse();
          }
          if (call.method === "POST" && call.url.endsWith("/v1/tasks")) {
            return jsonResponse(
              {
                task_id: "task-1",
                status: "pending",
                files: [{ file_id: "file-1", status: "pending" }],
              },
              202,
            );
          }
          if (call.url.endsWith("/v1/tasks/task-1")) {
            return jsonResponse({ task_id: "task-1", status: "running" });
          }
          throw new Error(`unexpected ${call.method} ${call.url}`);
        },
      });

      const first = await rejectionOf(client.submitPdf("C:/tmp/a.pdf"));
      assert.instanceOf(first, MinerURequestError);
      assert.equal((first as MinerURequestError).stage, "submit");
      assert.equal((first as MinerURequestError).status, 503);
      assert.include((first as Error).message, "Models are loading");
      assert.isEmpty(calls.filter((call) => call.url.includes("/parse/jobs")));

      assert.deepEqual(await client.submitPdf("C:/tmp/a.pdf"), {
        taskID: "task-1",
      });
      assert.deepEqual(await client.pollTask("task-1"), { status: "running" });
      assert.equal(healthAnswers, 2);
    });

    it("reports a health failure while polling under the poll stage", async function () {
      const client = createMinerUClientForSettings({
        source: "local",
        apiKey: "",
        localApiBaseURL: LOCAL_BASE,
        fetch: async () => jsonResponse({}, 503),
      });
      const error = await rejectionOf(client.pollTask("task-1"));
      assert.instanceOf(error, MinerURequestError);
      // poll + 5xx is what the parse manager reconnects on
      assert.equal((error as MinerURequestError).stage, "poll");
      assert.equal((error as MinerURequestError).status, 503);
    });

    it("fails before upload when the server does not list the tier", async function () {
      const calls: RecordedCall[] = [];
      const client = tasksClient((call) => {
        if (call.url.endsWith("/v1/tiers")) {
          return jsonResponse({
            object: "list",
            data: [
              { id: "flash", description: "Flash" },
              { id: "basic", description: "Basic" },
            ],
          });
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      }, calls);

      let error: unknown;
      try {
        await client.submitPdf("C:/tmp/a.pdf");
      } catch (caught) {
        error = caught;
      }

      assert.instanceOf(error, MinerUUnsupportedTierError);
      assert.equal((error as MinerUUnsupportedTierError).tier, "standard");
      assert.deepEqual((error as MinerUUnsupportedTierError).offered, [
        "flash",
        "basic",
      ]);
      assert.isEmpty(
        calls.filter((call) => call.method === "POST" || call.method === "PUT"),
      );
    });

    it("submits when the tier is listed, and when the list can't be read", async function () {
      for (const tiersResponse of [
        () =>
          jsonResponse({
            object: "list",
            data: [{ id: "standard", description: "Standard" }],
          }),
        () => new Response("", { status: 404 }),
      ]) {
        const calls: RecordedCall[] = [];
        const client = tasksClient((call) => {
          if (call.url.endsWith("/v1/tiers")) {
            return tiersResponse();
          }
          if (call.method === "POST" && call.url.endsWith("/v1/tasks")) {
            return jsonResponse(
              {
                task_id: "task-1",
                status: "pending",
                files: [{ file_id: "file-1", status: "pending" }],
              },
              202,
            );
          }
          throw new Error(`unexpected ${call.method} ${call.url}`);
        }, calls);

        assert.deepEqual(await client.submitPdf("C:/tmp/a.pdf"), {
          taskID: "task-1",
        });
        await client.submitPdf("C:/tmp/a.pdf");
        // A list that was read is kept; one that couldn't be read is retried
        assert.lengthOf(
          calls.filter((call) => call.url.endsWith("/v1/tiers")),
          tiersResponse().ok ? 1 : 2,
        );
      }
    });

    it("probes a local server with read-only requests", async function () {
      const calls: RecordedCall[] = [];
      const request = (async (url: string, init?: RequestInit) => {
        const call = recordCall(calls, url, init);
        if (call.url.endsWith("/v1/health")) {
          return tasksHealthResponse();
        }
        if (call.url.endsWith("/v1/tiers")) {
          return jsonResponse({
            object: "list",
            data: [{ id: "flash" }, { id: "standard" }],
          });
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      }) as typeof fetch;

      const result = await probeLocalMinerU(`${LOCAL_BASE}/`, "k", request);

      assert.deepEqual(result, {
        ok: true,
        version: "4.2.3",
        protocol: "tasks",
        tiers: ["flash", "standard"],
      });
      assert.isTrue(calls.every((call) => call.method === "GET"));
      assert.equal(calls[0].url, `${LOCAL_BASE}/v1/health`);
      assert.equal(calls[0].headers.Authorization, "Bearer k");
    });

    it("tells unreachable, non-MinerU and failing servers apart", async function () {
      const probe = (answer: () => Response | Promise<Response>) =>
        probeLocalMinerU(LOCAL_BASE, "", (async () => answer()) as any);

      const refused = await probe(() => {
        throw new TypeError("NetworkError when attempting to fetch resource.");
      });
      assert.deepInclude(refused, { ok: false, reason: "unreachable" });

      const notFound = await probe(() => new Response("", { status: 404 }));
      assert.deepInclude(notFound, { ok: false, reason: "unsupported" });

      const noFeatures = await probe(() => jsonResponse({ status: "ok" }));
      assert.deepInclude(noFeatures, { ok: false, reason: "unsupported" });

      const loading = await probe(() =>
        jsonResponse(
          {
            error: {
              code: "model_preload_pending",
              message: "Models are loading",
            },
          },
          503,
        ),
      );
      assert.deepInclude(loading, { ok: false, reason: "error" });
      assert.include((loading as { message: string }).message, "loading");
    });

    it("throws MinerUTaskFailedError when the task failed", async function () {
      const client = tasksClient((call) => {
        if (call.url.endsWith("/v1/tasks/task-1")) {
          return jsonResponse({
            task_id: "task-1",
            status: "failed",
            files: [
              {
                file_id: "file-1",
                status: "failed",
                error: { code: "parse_failed", message: "boom" },
              },
            ],
          });
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      }, []);

      let error: unknown;
      try {
        await client.downloadResult("task-1");
      } catch (caught) {
        error = caught;
      }
      assert.instanceOf(error, MinerUTaskFailedError);
      assert.include((error as Error).message, "boom");
    });
  });

  describe("requestOk", function () {
    const init = { method: "PUT" };

    it("reports a network failure as status 0", async function () {
      try {
        await requestOk(
          async () => {
            throw new TypeError(
              "NetworkError when attempting to fetch resource.",
            );
          },
          "http://127.0.0.1:8000/upload",
          "upload",
          init,
        );
        assert.fail("expected a rejection");
      } catch (error) {
        assert.instanceOf(error, MinerURequestError);
        assert.equal((error as MinerURequestError).status, 0);
      }
    });

    it("passes a ReferenceError through instead of calling it a network failure", async function () {
      const bug = new ReferenceError("AbortController is not defined");
      try {
        await requestOk(
          async () => {
            throw bug;
          },
          "http://127.0.0.1:8000/upload",
          "upload",
          init,
        );
        assert.fail("expected a rejection");
      } catch (error) {
        assert.strictEqual(error, bug);
        assert.isFalse(isRetryableNetworkError(error, "local"));
      }
    });
  });
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A v4 client whose every API request gets the given answer. */
function v4ClientAnswering(answer: () => Response) {
  return createV4MinerUClient({
    apiKey: "k",
    baseURL: ONLINE_BASE,
    fetch: async () => answer(),
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected the promise to reject");
}

function createStoredZipBytes(
  files: Record<string, string | Uint8Array>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const contentBytes =
      typeof content === "string" ? encoder.encode(content) : content;
    const crc = crc32(contentBytes);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const local = new DataView(localHeader.buffer);
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(8, 0, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, contentBytes.length, true);
    local.setUint32(22, contentBytes.length, true);
    local.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const central = new DataView(centralHeader.buffer);
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(10, 0, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, contentBytes.length, true);
    central.setUint32(24, contentBytes.length, true);
    central.setUint16(28, nameBytes.length, true);
    central.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, contentBytes);
    centralParts.push(centralHeader);
    offset += localHeader.length + contentBytes.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, Object.keys(files).length, true);
  endView.setUint16(10, Object.keys(files).length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, centralOffset, true);

  return concatBytes([...localParts, ...centralParts, end]);
}

/**
 * Overwrite the declared uncompressed size of one central-directory entry, to
 * simulate a ZIP that claims to expand far beyond the reader's size cap.
 */
function patchCentralUncompressedSize(
  zip: Uint8Array,
  name: string,
  size: number,
): void {
  const nameBytes = new TextEncoder().encode(name);
  for (let offset = 0; offset + 46 <= zip.length; offset += 1) {
    if (readUint32Le(zip, offset) !== 0x02014b50) {
      continue;
    }
    const nameLength = zip[offset + 28] | (zip[offset + 29] << 8);
    const candidate = zip.slice(offset + 46, offset + 46 + nameLength);
    if (
      candidate.length === nameBytes.length &&
      candidate.every((byte, index) => byte === nameBytes[index])
    ) {
      new DataView(zip.buffer, zip.byteOffset + offset, 46).setUint32(
        24,
        size,
        true,
      );
      return;
    }
  }
  throw new Error(`central directory entry not found: ${name}`);
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(
    0,
    true,
  );
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
