import { normalizeMinerUBoxes } from "./boxNormalizer";
import type { MinerUImageFile, NormalizedBox } from "./domain";

/** Raw result returned by a single MinerU chunk task. */
export interface MinerUChunkResult {
  rawResult?: unknown;
  markdown: string;
  images?: MinerUImageFile[];
  /** Page count recorded per chunk, used to offset merged box pages. */
  _chunkPageCount?: number;
}

/** Merge of one or more chunk results into the final parse result. */
export type MergedParseResult =
  | { kind: "lite"; markdown: string }
  | {
      kind: "precise";
      rawResult: unknown;
      markdown: string;
      images: MinerUImageFile[];
      chunkPageCounts?: number[];
      _mergedBoxes: NormalizedBox[];
    };

/**
 * Combine chunk results into a single parse result.
 *
 * Lite results only concatenate Markdown. Precise results either pass through
 * a single chunk or stitch multiple chunks together: image paths are namespaced
 * per part, box page numbers are offset by the preceding chunk page counts so
 * overlays keep pointing at the right page, and box `rawIndex` values are
 * offset by the preceding box counts so they stay unique. The overlay uses
 * `rawIndex` as the box identity for selection and copy.
 */
export function mergeChunkResults(
  results: MinerUChunkResult[],
  mode: "precise" | "lite",
): MergedParseResult {
  if (mode === "lite") {
    return {
      kind: "lite",
      markdown: results.map((result) => result.markdown).join("\n\n---\n\n"),
    };
  }

  if (results.length === 1) {
    const single = results[0];
    return {
      kind: "precise",
      rawResult: single.rawResult,
      markdown: single.markdown,
      images: single.images || [],
      _mergedBoxes: normalizeMinerUBoxes(single.rawResult),
    };
  }

  const rawResult = results.map((result) => result.rawResult);
  const chunkPageCounts = results.map((result) =>
    pageCount(result._chunkPageCount),
  );
  return {
    kind: "precise",
    rawResult,
    chunkPageCounts,
    markdown: results
      .map((result, index) => rewriteImageLinks(result.markdown, index))
      .join("\n\n---\n\n"),
    images: results.flatMap((result, index) =>
      (result.images ?? []).map((image) => ({
        ...image,
        path: partPath(image.path, index),
      })),
    ),
    _mergedBoxes: normalizeStoredBoxes(rawResult, chunkPageCounts),
  };
}

/** Older result folders always split after 200 pages. */
function pageCount(value?: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : 200;
}

function partPath(path: string, index: number): string {
  return `part${index}_${path.replace(/^(?:\.\/)?(?:images\/)?/, "")}`;
}

// Match image destinations once per chunk. Substring replacements corrupt
// unrelated files such as 11.jpg when the archive also includes 1.jpg.
function rewriteImageLinks(text: string, index: number): string {
  return text.replace(
    /(!\[[^\]\n]*\]\(\s*<?|<img\b[^>]*?\ssrc\s*=\s*["'])([^"'<>\s)]+)/gi,
    (match: string, prefix: string, path: string) =>
      /^(?:\.\/)?(?:images\/)?[^/:?#]+(?:\/[^/:?#]+)*\.(?:png|jpe?g|gif|webp|bmp|svg|tiff?)(?:[?#].*)?$/i.test(
        path,
      )
        ? `${prefix}images/${partPath(path, index)}`
        : match,
  );
}

/** Rebuild initial and cached boxes from the same unmodified chunk payloads. */
export function normalizeStoredBoxes(
  raw: unknown,
  chunkPageCounts?: number[],
): NormalizedBox[] {
  if (!Array.isArray(raw)) return normalizeMinerUBoxes(raw);
  const merged: NormalizedBox[] = [];
  let pageOffset = 0;
  for (const [index, chunk] of raw.entries()) {
    if (chunk != null) {
      for (const box of normalizeMinerUBoxes(chunk)) {
        box.page += pageOffset;
        box.rawIndex = merged.length;
        if (box.cropStem) box.cropStem = partPath(box.cropStem, index);
        if (box.imagePath) box.imagePath = partPath(box.imagePath, index);
        box.markdown = rewriteImageLinks(box.markdown, index);
        if (box.tableFormats) {
          for (const key of ["markdown", "html"] as const) {
            const text = box.tableFormats[key];
            if (text) box.tableFormats[key] = rewriteImageLinks(text, index);
          }
        }
        merged.push(box);
      }
    }
    pageOffset += pageCount(chunkPageCounts?.[index]);
  }
  return merged;
}
