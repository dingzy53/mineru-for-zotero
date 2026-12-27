import {
  authHeaders,
  jsonHeaders,
  requestJson,
  requestOk,
  resolveUploadURL,
  sameOriginUploadHeaders,
} from "./api";
import { zoteroDownloadFileBytes } from "./download";
import {
  describeMinerUFailure,
  MinerURequestError,
  MinerUTaskError,
  MinerUTaskFailedError,
  MinerUUnsupportedTierError,
} from "./errors";
import { readFileBytes, readPdfBytes } from "./file";
import {
  createDefaultRequest,
  errorMessage,
  fallbackDownloadBinary,
  fetchDownloadBinary,
  fetchUploadBinary,
  normalizeBinary,
  sha256Hex,
  xhrDownloadBinary,
  xhrUploadBinary,
} from "./http";
import type { MinerUImageFile } from "../domain";
import { basename, normalizeBaseURL } from "./path";
import {
  readImagesFromZip,
  readMarkdownFromZip,
  readRawResultFromZip,
} from "./result";
import type {
  MinerUClient,
  MinerUClientOptions,
  MinerUOutputFormat,
  MinerUParseResult,
  MinerUTier,
  FetchLike,
  V1ErrorDetail,
  V1Health,
  V1ParseJob,
  V1Task,
  V1TierList,
  V1Upload,
  ZipEntries,
} from "./types";
import { runUpload, type UploadProgress } from "./upload";
import { decodeText, readZipWithFileFallback } from "./zip";

const DEFAULT_BASE_URL = "https://mineru.net/api";
const DEFAULT_OUTPUT_FORMATS: MinerUOutputFormat[] = [
  "markdown",
  "middle_json",
  "zip",
];

export interface V1MinerUClientOptions extends MinerUClientOptions {
  tier?: MinerUTier;
  outputFormats?: MinerUOutputFormat[];
  /**
   * Directly reference local file paths when server /v1/health advertises `local` source support.
   * Allowed by default; explicitly setting to false forces the upload pipeline.
   */
  useLocalSource?: boolean;
}

/** Size and hash of a PDF sent through the 4.1+ tasks API. */
type PdfDigest = { filePath: string; bytes: number; sha256: string | null };

/** The local API a MinerU server speaks. */
export type V1Protocol = "tasks" | "jobs";

/**
 * Pick the protocol from `/v1/health`. MinerU 4.1+ serves `/v1/tasks` and
 * reports `features.task_output_formats`; 4.0.x serves `/v1/uploads` +
 * `/v1/parse/jobs` and reports `features.output_formats`. Without a health
 * answer the client never guesses; see `protocol()` in the client.
 */
export function detectV1Protocol(health: V1Health | null): V1Protocol {
  return Array.isArray(health?.features?.task_output_formats)
    ? "tasks"
    : "jobs";
}

/**
 * Read the tiers a server offers from `GET /v1/tiers` (the same shape in
 * MinerU 4.0.x and 4.1+). Returns null when the list can't be read, so callers
 * leave the check to the server instead of blocking a parse.
 */
export async function fetchV1Tiers(
  request: FetchLike,
  baseURL: string,
  apiKey: string,
): Promise<string[] | null> {
  try {
    const value = await requestJson<V1TierList>(
      request,
      `${normalizeBaseURL(baseURL)}/v1/tiers`,
      "tiers",
      { method: "GET", headers: authHeaders(apiKey) },
    );
    if (!Array.isArray(value.data)) {
      return null;
    }
    return value.data
      .map((tier) => tier?.id)
      .filter((id): id is string => typeof id === "string" && id !== "");
  } catch {
    return null;
  }
}

/**
 * Create a unified MinerU V1 API client for both official remote and local services.
 *
 * Official remote base URL is `https://mineru.net/api`, local service is
 * `http://127.0.0.1:8000`. Both the MinerU 4.0 parse jobs API and the 4.1+
 * tasks API are supported; `/v1/health` decides which one is used.
 */
export function createV1MinerUClient(
  options: V1MinerUClientOptions,
): MinerUClient {
  const baseURL = normalizeBaseURL(options.baseURL ?? DEFAULT_BASE_URL);
  const request = options.fetch ?? createDefaultRequest();
  const readBinary = options.readBinary ?? readFileBytes;
  const uploadBinary =
    options.uploadBinary ??
    (options.fetch ? fetchUploadBinary(request) : xhrUploadBinary);
  const downloadBinary =
    options.downloadBinary ??
    (options.fetch
      ? fetchDownloadBinary(request)
      : fallbackDownloadBinary(
          xhrDownloadBinary,
          fetchDownloadBinary(request),
        ));
  const downloadFileBytes =
    options.downloadFileBytes ?? zoteroDownloadFileBytes;
  const requestedFormats = options.outputFormats ?? DEFAULT_OUTPUT_FORMATS;
  const useLocalSource = options.useLocalSource !== false;

  // Only a successful answer is kept: a server still loading its models
  // answers 503, and remembering that would pick the wrong protocol for the
  // lifetime of this client.
  let health: V1Health | undefined;
  let cachedUpload: { filePath: string; fileID: string } | null = null;
  // Tasks API: the size and hash of the PDF, so later chunks of the same PDF
  // neither reread it nor upload it again (the server reuses bytes it already
  // has for a known sha256sum).
  let cachedDigest: PdfDigest | null = null;
  let tiers: string[] | null = null;

  const readHealth = async (): Promise<V1Health> => {
    health ??= await requestJson<V1Health>(
      request,
      `${baseURL}/v1/health`,
      "health",
      { method: "GET", headers: authHeaders(options.apiKey) },
    );
    return health;
  };

  const getHealth = async (): Promise<V1Health | null> => {
    try {
      return await readHealth();
    } catch {
      return null;
    }
  };

  const effectiveOutputFormats = (value: V1Health | null) => {
    const supported = value?.features?.output_formats;
    if (!Array.isArray(supported)) {
      return requestedFormats;
    }
    const filtered = requestedFormats.filter((format) =>
      supported.includes(format),
    );
    return filtered.length > 0
      ? filtered
      : (["markdown"] as MinerUOutputFormat[]);
  };

  /** PUT the PDF under the upload time limit, with progress and logging. */
  const putPdf = (
    url: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    onProgress?: UploadProgress,
  ) =>
    requestOk(
      () =>
        runUpload(
          (control) => uploadBinary(url, bytes, headers, control),
          { url, bytes: bytes.byteLength },
          { onProgress, log: options.log, ...options.uploadLimits },
        ),
      url,
      "upload",
      { method: "PUT" },
    );

  const ensureUploaded = async (
    filePath: string,
    onProgress?: UploadProgress,
  ): Promise<string> => {
    if (cachedUpload?.filePath === filePath) {
      return cachedUpload.fileID;
    }
    const bytes = normalizeBinary(await readPdfBytes(readBinary, filePath));
    const digest = await sha256Hex(bytes);
    const response = await requestJson<V1Upload>(
      request,
      `${baseURL}/v1/uploads`,
      "upload",
      {
        method: "POST",
        headers: jsonHeaders(options.apiKey),
        body: JSON.stringify({
          filename: basename(filePath),
          bytes: bytes.byteLength,
          mime_type: "application/pdf",
          purpose: "parse",
          ...(digest ? { sha256sum: digest } : {}),
        }),
      },
    );

    if (response.status === "completed" && response.file?.id) {
      cachedUpload = { filePath, fileID: response.file.id };
      return response.file.id;
    }

    const uploadURL = response.upload_url;
    if (!uploadURL || !response.id) {
      throw new MinerUTaskError("MinerU upload response missing upload_url");
    }

    const resolvedURL = resolveUploadURL(baseURL, uploadURL);
    const headers = sameOriginUploadHeaders(
      baseURL,
      resolvedURL,
      response.upload_headers,
      options.apiKey,
    );
    await putPdf(resolvedURL, bytes, headers, onProgress);

    const completed = await requestJson<V1Upload>(
      request,
      `${baseURL}/v1/uploads/${encodeURIComponent(response.id)}/complete`,
      "upload",
      {
        method: "POST",
        headers: jsonHeaders(options.apiKey),
        body: JSON.stringify({}),
      },
    );
    const fileID = completed.file?.id;
    if (!fileID) {
      throw new MinerUTaskError(
        "MinerU upload completion response missing file id",
      );
    }
    cachedUpload = { filePath, fileID };
    return fileID;
  };

  const resolveSource = async (
    filePath: string,
    onProgress?: UploadProgress,
  ) => {
    const value = await getHealth();
    const sources = value?.features?.sources;
    if (useLocalSource && Array.isArray(sources) && sources.includes("local")) {
      return { type: "local", path: filePath };
    }
    const fileID = await ensureUploaded(filePath, onProgress);
    return { type: "file_id", file_id: fileID };
  };

  const fetchJob = (taskID: string, stage: string) =>
    requestJson<V1ParseJob>(
      request,
      `${baseURL}/v1/parse/jobs/${encodeURIComponent(taskID)}`,
      stage,
      { method: "GET", headers: authHeaders(options.apiKey) },
    );

  const downloadOutputBytes = async (
    fileID: string,
    stage: string,
  ): Promise<Uint8Array> => {
    const url = `${baseURL}/v1/files/${encodeURIComponent(fileID)}/content`;
    let primaryError: unknown;
    try {
      const response = await requestOk(
        () => downloadBinary(url, authHeaders(options.apiKey)),
        url,
        stage,
        { method: "GET" },
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > 0) {
        return bytes;
      }
      primaryError = new MinerUTaskError(
        "MinerU output download returned an empty response",
      );
    } catch (error) {
      primaryError = error;
    }

    try {
      const result = await downloadFileBytes(url);
      if (result instanceof Map) {
        throw new MinerUTaskError("Unexpected ZIP response for text output");
      }
      if (result.byteLength > 0) {
        return result;
      }
    } catch (fallbackError) {
      throw new MinerUTaskError(
        `${errorMessage(primaryError)}; fallback failed: ${errorMessage(fallbackError)}`,
        { cause: primaryError },
      );
    }

    throw primaryError instanceof Error
      ? primaryError
      : new MinerUTaskError("MinerU output download failed");
  };

  const downloadZip = async (fileID: string): Promise<ZipEntries> => {
    const url = `${baseURL}/v1/files/${encodeURIComponent(fileID)}/content`;
    let primaryError: unknown;
    try {
      const response = await requestOk(
        () => downloadBinary(url, authHeaders(options.apiKey)),
        url,
        "download",
        { method: "GET" },
      );
      return await readZipWithFileFallback(
        await response.arrayBuffer(),
        "mineru-v1-result.zip",
      );
    } catch (error) {
      primaryError = error;
    }

    try {
      const result = await downloadFileBytes(url);
      if (result instanceof Map) {
        return result;
      }
      return await readZipWithFileFallback(
        toArrayBuffer(result),
        "mineru-v1-result.zip",
      );
    } catch (fallbackError) {
      throw new MinerUTaskError(
        `${errorMessage(primaryError)}; fallback failed: ${errorMessage(fallbackError)}`,
        { cause: primaryError },
      );
    }
  };

  const downloadText = async (fileID: string, stage: string) =>
    decodeText(await downloadOutputBytes(fileID, stage));

  /** Fails before any upload when the server doesn't list the chosen tier. */
  const checkTier = async (): Promise<void> => {
    if (!options.tier) {
      return;
    }
    // A list that couldn't be read is asked for again next time
    tiers ??= await fetchV1Tiers(request, baseURL, options.apiKey);
    if (tiers && tiers.length > 0 && !tiers.includes(options.tier)) {
      throw new MinerUUnsupportedTierError(options.tier, tiers);
    }
  };

  /**
   * Which API to use. A server without `/v1/health` (any 4xx) keeps the 4.0
   * jobs API. A server that is loading its models (503) or can't be reached
   * is reported under the caller's stage instead of guessed: polling then
   * reconnects with backoff, and a submit fails with the server's answer.
   */
  const protocol = async (stage: string): Promise<V1Protocol> => {
    try {
      return detectV1Protocol(await readHealth());
    } catch (error) {
      if (!(error instanceof MinerURequestError)) {
        throw error;
      }
      if (error.status >= 400 && error.status < 500) {
        return "jobs";
      }
      throw new MinerURequestError(stage, error.status, error.message);
    }
  };

  // Hold the initial bytes only until this task's PUT finishes. Keeping the
  // full PDF in the digest cache would retain up to 200 MB during polling.
  const describePdf = async (
    filePath: string,
  ): Promise<{ digest: PdfDigest; data?: Uint8Array }> => {
    if (cachedDigest?.filePath === filePath) {
      return { digest: cachedDigest };
    }
    const bytes = normalizeBinary(await readPdfBytes(readBinary, filePath));
    const digest: PdfDigest = {
      filePath,
      bytes: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    };
    cachedDigest = digest;
    return { digest, data: bytes };
  };

  const fetchTask = (taskID: string, stage: string) =>
    requestJson<V1Task>(
      request,
      `${baseURL}/v1/tasks/${encodeURIComponent(taskID)}`,
      stage,
      { method: "GET", headers: authHeaders(options.apiKey) },
    );

  /** Best effort: frees a task whose upload failed. */
  const cancelTask = async (taskID: string) => {
    try {
      await requestOk(
        request,
        `${baseURL}/v1/tasks/${encodeURIComponent(taskID)}/cancel`,
        "cancel",
        { method: "POST", headers: authHeaders(options.apiKey) },
      );
    } catch {
      // The server drops a task that never got its file once the link expires
    }
  };

  const submitTask = async (
    filePath: string,
    pageRange?: string,
    onProgress?: UploadProgress,
  ): Promise<{ taskID: string }> => {
    const { digest: pdf, data } = await describePdf(filePath);
    const file: Record<string, unknown> = {
      file_name: taskFileName(filePath),
      bytes: pdf.bytes,
    };
    if (pdf.sha256) {
      file.sha256sum = pdf.sha256;
    }
    if (pageRange) {
      file.page_range = pageRange;
    }
    const payload: Record<string, unknown> = {
      files: [file],
      output_formats: ["default"],
    };
    if (options.tier) {
      payload.tier = options.tier;
    }
    const created = await requestJson<V1Task>(
      request,
      `${baseURL}/v1/tasks`,
      "submit",
      {
        method: "POST",
        headers: jsonHeaders(options.apiKey),
        body: JSON.stringify(payload),
      },
    );
    const taskID = created.task_id;
    if (!taskID) {
      throw new MinerUTaskError("MinerU task response missing task_id");
    }

    // No upload link: the server already has these bytes and started the file
    const upload = created.files?.[0]?.upload;
    if (upload?.url) {
      try {
        const bytes =
          data ?? normalizeBinary(await readPdfBytes(readBinary, filePath));
        const resolvedURL = resolveUploadURL(baseURL, upload.url);
        const headers = sameOriginUploadHeaders(
          baseURL,
          resolvedURL,
          upload.headers,
          options.apiKey,
        );
        await putPdf(resolvedURL, bytes, headers, onProgress);
      } catch (error) {
        await cancelTask(taskID);
        throw error;
      }
    }
    return { taskID };
  };

  const downloadTaskResult = async (
    taskID: string,
  ): Promise<MinerUParseResult> => {
    const task = await fetchTask(taskID, "download");
    const status = mapTaskStatus(task);
    if (status.status === "failed") {
      throw new MinerUTaskFailedError(status.error || "MinerU task failed");
    }
    const file =
      task.files?.find((entry) => entry.status === "completed") ??
      task.files?.[0];
    if (!file?.file_id) {
      throw new MinerUTaskError("MinerU task response missing file_id");
    }
    // The "default" output is one zip: markdown.md, middle_json.json, images/
    const zip = await downloadZip(file.file_id);
    const rawResult = readRawResultFromZip(zip);
    const markdown = readMarkdownFromZip(zip);
    if (rawResult == null || typeof rawResult !== "object") {
      return { kind: "lite", markdown };
    }
    return {
      kind: "precise",
      rawResult,
      markdown,
      images: readImagesFromZip(zip),
    };
  };

  return {
    async submitPdf(filePath, submitOptions) {
      await checkTier();
      if ((await protocol("submit")) === "tasks") {
        return submitTask(
          filePath,
          submitOptions?.pageRange,
          submitOptions?.onUploadProgress,
        );
      }
      const source = await resolveSource(
        filePath,
        submitOptions?.onUploadProgress,
      );
      const value = await getHealth();
      const fileEntry: Record<string, unknown> = { source };
      if (submitOptions?.pageRange) {
        fileEntry.page_range = submitOptions.pageRange;
      }
      const payload: Record<string, unknown> = {
        files: [fileEntry],
        output_formats: effectiveOutputFormats(value),
      };
      if (options.tier) {
        payload.tier = options.tier;
      }
      const response = await requestJson<V1ParseJob>(
        request,
        `${baseURL}/v1/parse/jobs`,
        "submit",
        {
          method: "POST",
          headers: jsonHeaders(options.apiKey),
          body: JSON.stringify(payload),
        },
      );
      if (!response.job_id) {
        throw new MinerUTaskError("MinerU parse job response missing job_id");
      }
      return { taskID: response.job_id };
    },

    async pollTask(taskID) {
      if ((await protocol("poll")) === "tasks") {
        return mapTaskStatus(await fetchTask(taskID, "poll"));
      }
      const job = await fetchJob(taskID, "poll");
      return mapJobStatus(job);
    },

    async downloadResult(taskID) {
      if ((await protocol("download")) === "tasks") {
        return downloadTaskResult(taskID);
      }
      const job = await fetchJob(taskID, "download");
      const status = mapJobStatus(job);
      if (status.status === "failed") {
        throw new MinerUTaskFailedError(status.error || "MinerU task failed");
      }
      const outputs = job.files?.[0]?.output_files ?? {};
      const markdownRef = outputs.markdown?.file_id;
      const middleRef = outputs.middle_json?.file_id;
      const zipRef = outputs.zip?.file_id;

      let markdown = markdownRef
        ? await downloadText(markdownRef, "download")
        : "";
      let rawResult: unknown = null;
      let images: MinerUImageFile[] | undefined;

      if (zipRef) {
        const zip = await downloadZip(zipRef);
        rawResult = readRawResultFromZip(zip);
        images = readImagesFromZip(zip);
        if (!markdown) {
          markdown = readMarkdownFromZip(zip);
        }
      }

      if (middleRef) {
        const parsed = parseJson(await downloadText(middleRef, "download"));
        rawResult = parsed ?? rawResult;
      }

      if (rawResult == null || typeof rawResult !== "object") {
        return { kind: "lite", markdown };
      }

      return { kind: "precise", rawResult, markdown, images };
    },
  };
}

/**
 * Map V1 job status to plugin internal status.
 */
export function mapJobStatus(job: V1ParseJob): V1MappedStatus {
  return mapStatus(job, () => extractJobError(job));
}

/**
 * Map a MinerU 4.1+ task status to plugin internal status. `waiting-file`,
 * `pending` and `running` all mean the task is still going.
 */
export function mapTaskStatus(task: V1Task): V1MappedStatus {
  return mapStatus(task, () => extractTaskError(task));
}

type V1MappedStatus = {
  status: "running" | "succeeded" | "failed";
  error?: string;
};

type V1StatusShape = {
  status?: string;
  error?: V1ErrorDetail;
  files?: { status?: string; error?: V1ErrorDetail }[];
};

function mapStatus(
  value: V1StatusShape,
  describeError: () => string,
): V1MappedStatus {
  const status = String(value.status ?? "").toLowerCase();
  if (status === "completed") {
    return { status: "succeeded" };
  }
  if (status === "partial") {
    return value.files?.some((file) => file.status === "completed")
      ? { status: "succeeded" }
      : { status: "failed", error: describeError() };
  }
  if (status === "failed" || status === "canceled") {
    return { status: "failed", error: describeError() };
  }
  return { status: "running" };
}

/**
 * Extract a readable message from job-level or file-level errors.
 */
export function extractJobError(job: V1ParseJob): string {
  return describeStatusError(
    job,
    "job",
    job.job_id ? `job ${job.job_id}` : undefined,
  );
}

/**
 * Extract a readable message from a 4.1+ task's file-level or task-level error.
 */
export function extractTaskError(task: V1Task): string {
  return describeStatusError(
    task,
    "task",
    task.task_id ? `task ${task.task_id}` : undefined,
  );
}

function describeStatusError(
  value: V1StatusShape,
  kind: string,
  reference: string | undefined,
): string {
  const fileError = value.files?.find((file) => file.error)?.error;
  const error = value.error ?? fileError;
  return describeMinerUFailure(
    error?.message ||
      `MinerU ${kind} ended with status ${value.status ?? "unknown"}`,
    error?.code,
    reference,
  );
}

/**
 * The 4.1+ server picks the parser from the file name's extension, so make
 * sure the name sent for a PDF ends in `.pdf`.
 */
export function taskFileName(filePath: string): string {
  const name = basename(filePath) || "document.pdf";
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

/**
 * Parse JSON text, returning null on failure.
 */
function parseJson(text: string): unknown {
  if (!text.trim()) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Create an independent ArrayBuffer for ZIP fallback decoding.
 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
