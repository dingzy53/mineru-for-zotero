import type { MinerUImageFile } from "../domain";
import type { UploadControl, UploadLog, UploadProgress } from "./upload";

export type MinerUParseSource = "online" | "local";
export type MinerUParseMode = "precise" | "lite";

/** MinerU 4 parse quality tiers. */
export type MinerUTier = "flash" | "basic" | "standard" | "advanced";

/** Supported V1 parse job output formats. */
export type MinerUOutputFormat =
  | "markdown"
  | "middle_json"
  | "structured_content"
  | "zip";

export type MinerUPreciseResult = {
  kind: "precise";
  rawResult: unknown;
  markdown: string;
  images?: MinerUImageFile[];
};

export type MinerULiteResult = {
  kind: "lite";
  markdown: string;
};

export type MinerUParseResult = MinerUPreciseResult | MinerULiteResult;

export interface MinerUSubmitOptions {
  pageRange?: string;
  /** Bytes sent so far, from transports that report upload progress. */
  onUploadProgress?: UploadProgress;
}

export interface MinerUClient {
  submitPdf(
    filePath: string,
    options?: MinerUSubmitOptions,
  ): Promise<{ taskID: string }>;
  pollTask(taskID: string): Promise<{
    status: "running" | "succeeded" | "failed";
    error?: string;
  }>;
  downloadResult(taskID: string): Promise<MinerUParseResult>;
}

export interface MinerUClientOptions {
  apiKey: string;
  baseURL?: string;
  fetch?: typeof fetch;
  readBinary?: (filePath: string) => Promise<Uint8Array>;
  uploadBinary?: (
    url: string,
    body: Uint8Array,
    headers?: Record<string, string>,
    control?: UploadControl,
  ) => Promise<Response>;
  /** Upload time limits; tests use small values. */
  uploadLimits?: { timeoutMs?: number; stallMs?: number };
  /** Diagnostic logger for uploads; defaults to `Zotero.debug`. */
  log?: UploadLog;
  downloadBinary?: (
    url: string,
    headers?: Record<string, string>,
  ) => Promise<Response>;
  downloadFileBytes?: (url: string) => Promise<Uint8Array | ZipEntries>;
  downloadRetryDelayMs?: number;
  maxDownloadAttempts?: number;
}

export interface MinerUClientFactoryOptions extends MinerUClientOptions {
  source: MinerUParseSource;
  tier?: MinerUTier;
  localApiBaseURL?: string;
  saveImages?: boolean;
}

export type FetchLike = typeof fetch;

// ── MinerU V1 API models ────────────────────────────────────────────

export interface V1Health {
  status?: string;
  version?: string;
  features?: {
    webhook?: boolean;
    /** MinerU 4.0.x parse jobs API. */
    output_formats?: string[];
    /** MinerU 4.1+ tasks API. */
    task_output_formats?: string[];
    sources?: string[];
  };
}

export interface V1FileObject {
  id?: string;
  object?: string;
  bytes?: number;
  filename?: string;
  purpose?: string;
  [key: string]: unknown;
}

export interface V1Upload {
  id?: string;
  object?: string;
  status?: string;
  upload_url?: string | null;
  upload_method?: string;
  upload_headers?: Record<string, string>;
  file?: V1FileObject;
  [key: string]: unknown;
}

export interface V1OutputFileRef {
  file_id?: string;
  bytes?: number;
}

export type V1OutputFiles = Partial<
  Record<MinerUOutputFormat, V1OutputFileRef>
>;

export interface V1ErrorDetail {
  type?: string;
  code?: string;
  message?: string;
  param?: string | null;
}

export interface V1JobFile {
  file_id?: string | null;
  name?: string;
  page_range?: string;
  status?: string;
  output_files?: V1OutputFiles;
  error?: V1ErrorDetail;
}

export interface V1ParseJob {
  job_id?: string;
  status?: string;
  output_formats?: string[];
  error?: V1ErrorDetail;
  files?: V1JobFile[];
  [key: string]: unknown;
}

// MinerU 4.1+ tasks API (`/v1/tasks`). The models are strict
// (`extra="forbid"`), so requests send only the documented fields.

export interface V1TaskUploadLink {
  url?: string;
  headers?: Record<string, string>;
  expires_at?: number;
}

export interface V1TaskFile {
  file_id?: string;
  file_name?: string;
  status?: string;
  upload?: V1TaskUploadLink | null;
  result_url?: string | null;
  error?: V1ErrorDetail;
}

export interface V1Task {
  task_id?: string;
  status?: string;
  files?: V1TaskFile[];
  error?: V1ErrorDetail;
  [key: string]: unknown;
}

export interface V1TierList {
  object?: string;
  data?: { id?: string; description?: string; current_model?: string | null }[];
}

export interface V1ErrorEnvelope {
  error?: V1ErrorDetail;
}

export type ZipEntry = {
  name: string;
  bytes: Uint8Array;
};

export type ZipEntries = Map<string, ZipEntry>;
