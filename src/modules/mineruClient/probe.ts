import { authHeaders, requestJson } from "./api";
import { MinerURequestError } from "./errors";
import { createDefaultRequest, errorMessage } from "./http";
import { normalizeBaseURL } from "./path";
import type { FetchLike, V1Health } from "./types";
import { detectV1Protocol, fetchV1Tiers, type V1Protocol } from "./v1";

/** What the settings Test button learned about a local MinerU server. */
export type LocalProbeResult =
  | {
      ok: true;
      version: string | null;
      protocol: V1Protocol;
      /** null when the server's tier list couldn't be read. */
      tiers: string[] | null;
    }
  | { ok: false; reason: "unreachable"; message: string }
  | { ok: false; reason: "unsupported"; message: string }
  | { ok: false; reason: "error"; message: string };

/**
 * Check a local MinerU server without parsing anything: `GET /v1/health`,
 * then `GET /v1/tiers`. Both are read-only, so the check costs nothing.
 */
export async function probeLocalMinerU(
  baseURL: string,
  apiKey: string,
  request: FetchLike = createDefaultRequest(),
): Promise<LocalProbeResult> {
  const base = normalizeBaseURL(baseURL);
  let health: V1Health;
  try {
    health = await requestJson<V1Health>(
      request,
      `${base}/v1/health`,
      "health",
      {
        method: "GET",
        headers: authHeaders(apiKey),
      },
    );
  } catch (error) {
    if (error instanceof MinerURequestError) {
      if (error.status === 0) {
        return { ok: false, reason: "unreachable", message: error.message };
      }
      if (error.status === 404) {
        return { ok: false, reason: "unsupported", message: error.message };
      }
    }
    return { ok: false, reason: "error", message: errorMessage(error) };
  }
  if (!health || typeof health !== "object" || !health.features) {
    return {
      ok: false,
      reason: "unsupported",
      message: "/v1/health did not report MinerU features",
    };
  }
  return {
    ok: true,
    version: typeof health.version === "string" ? health.version : null,
    protocol: detectV1Protocol(health),
    tiers: await fetchV1Tiers(request, base, apiKey),
  };
}
