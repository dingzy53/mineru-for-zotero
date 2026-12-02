import { createAbortController } from "./abort";
import { MinerURequestError } from "./errors";

/**
 * What an upload transport may receive besides the URL, body and headers.
 * Both fields are optional: a transport that can't abort or report progress
 * simply ignores them, and the guard below still bounds its time.
 */
export interface UploadControl {
  signal?: AbortSignal;
  onProgress?(sent: number, total: number): void;
}

/** Upload progress callback the parse pipeline passes to `submitPdf()`. */
export type UploadProgress = (sent: number, total: number) => void;

/** Diagnostic logger; defaults to `Zotero.debug`. */
export type UploadLog = (message: string) => void;

/**
 * Upload time limits. A slow connection is fine as long as it keeps moving:
 * once the transport reports progress, only a stall (no progress for
 * `UPLOAD_STALL_MS`) stops it. Transports without progress events (fetch)
 * get a total limit scaled to the file size, with a floor for small files.
 * Measured on a slow network: 1.1 MB took ~4 min and 3.9 MB ~7 min.
 */
export const UPLOAD_STALL_MS = 3 * 60_000;
export const UPLOAD_MIN_TIMEOUT_MS = 30 * 60_000;
export const UPLOAD_MIN_BYTES_PER_SECOND = 4 * 1024;

export function uploadTimeoutMs(bytes: number): number {
  return Math.max(
    UPLOAD_MIN_TIMEOUT_MS,
    Math.ceil(bytes / UPLOAD_MIN_BYTES_PER_SECOND) * 1000,
  );
}

/**
 * An upload that took too long. HTTP 408 keeps it apart from a refused
 * connection (status 0); the "upload" stage is never retried automatically,
 * so Resume starts the upload again only when the user asks.
 */
export class MinerUUploadTimeoutError extends MinerURequestError {
  constructor(detail: string) {
    super("upload", 408, detail);
    this.name = "MinerUUploadTimeoutError";
  }
}

export interface RunUploadOptions {
  onProgress?: UploadProgress;
  log?: UploadLog;
  /** Overrides `uploadTimeoutMs(bytes)`; tests use small values. */
  timeoutMs?: number;
  /** Overrides `UPLOAD_STALL_MS`. */
  stallMs?: number;
}

/**
 * Run one upload under a time limit, abort the transport when it is reached,
 * pass progress on, and log start, end and failure. The log names only the
 * origin and path: a pre-signed URL's query string is a credential.
 */
export async function runUpload(
  upload: (control: UploadControl) => Promise<Response>,
  target: { url: string; bytes: number },
  options: RunUploadOptions = {},
): Promise<Response> {
  const log = options.log ?? debugLog;
  const where = describeURL(target.url);
  const limitMs = options.timeoutMs ?? uploadTimeoutMs(target.bytes);
  const stallMs = options.stallMs ?? UPLOAD_STALL_MS;
  // The plugin sandbox has no AbortController of its own (see abort.ts).
  // Without one the transport can't be stopped, but the limit still ends
  // the wait.
  const controller = createAbortController();
  const started = Date.now();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout: (error: Error) => void = () => {};
  const timeout = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const arm = (ms: number, reason: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Settle with the timeout first: aborting makes the transport reject too
      rejectTimeout(new MinerUUploadTimeoutError(`${reason} (${where})`));
      try {
        controller?.abort();
      } catch {
        // A controller borrowed from a window that has since closed
      }
    }, ms);
  };
  arm(limitMs, `upload did not finish within ${formatDuration(limitMs)}`);

  log(
    `MinerU upload started: ${where}, ${target.bytes} bytes${
      controller ? "" : " (no AbortController: the transport can't be stopped)"
    }`,
  );
  const attempt = upload({
    signal: controller?.signal,
    onProgress: (sent, total) => {
      arm(stallMs, `upload made no progress for ${formatDuration(stallMs)}`);
      options.onProgress?.(sent, total);
    },
  });
  // The transport rejects after an abort; the timeout error is the answer
  attempt.catch(() => {});

  try {
    const response = await Promise.race([attempt, timeout]);
    log(
      `MinerU upload finished: ${where}, status ${response.status}, ${Date.now() - started} ms`,
    );
    return response;
  } catch (error) {
    log(
      `MinerU upload failed: ${where}, after ${Date.now() - started} ms: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Origin and path of a URL, without the query string or fragment. */
export function describeURL(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

function formatDuration(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0
    ? `${ms / 60_000} min`
    : `${Math.round(ms / 1000)} s`;
}

function debugLog(message: string): void {
  try {
    Zotero.debug(`[MinerU for Zotero] ${message}`);
  } catch {
    // Zotero.debug is absent in isolated test runtimes
  }
}
