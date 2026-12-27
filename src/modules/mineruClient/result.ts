import type { MinerUImageFile } from "../domain";
import { isSafeRelativePath } from "./path";
import type { ZipEntries } from "./types";
import { decodeText } from "./zip";

/**
 * Known middle JSON file names in ZIP archives, ordered by priority.
 */
const MIDDLE_JSON_NAMES = ["middle_json.json", "layout.json"];

/**
 * Read the most appropriate raw JSON result from a MinerU result ZIP.
 */
export function readRawResultFromZip(zip: ZipEntries): unknown | null {
  let firstJson: unknown | null = null;
  const priority = (name: string) => {
    const base = name.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
    const rank = MIDDLE_JSON_NAMES.indexOf(base);
    if (rank !== -1) return rank;
    return base.endsWith("_middle.json")
      ? MIDDLE_JSON_NAMES.length
      : MIDDLE_JSON_NAMES.length + 1;
  };
  const candidates = [...zip.entries()]
    .filter(([name]) => /\.json$/i.test(name))
    .map(([name, entry]) => ({ entry, rank: priority(name) }))
    .sort((a, b) => a.rank - b.rank);
  for (const { entry } of candidates) {
    try {
      const parsed = JSON.parse(decodeText(entry.bytes)) as unknown;
      if (!parsed || typeof parsed !== "object") continue;
      firstJson ??= parsed;
      if (hasPageBoxData(parsed)) return parsed;
    } catch {
      // A damaged preferred member must not hide usable legacy data.
    }
  }

  return firstJson;
}

/**
 * Extract saveable image assets from a MinerU result ZIP.
 */
export function readImagesFromZip(
  zip: ZipEntries,
): MinerUImageFile[] | undefined {
  const images: MinerUImageFile[] = [];
  for (const [name, entry] of zip) {
    const imagePath = getZipImagePath(name);
    if (!imagePath) {
      continue;
    }
    images.push({ path: imagePath, bytes: entry.bytes });
  }
  return images.length > 0 ? images : undefined;
}

/**
 * Read Markdown content from the result ZIP (new member `markdown.md`, legacy `full.md`).
 */
export function readMarkdownFromZip(zip: ZipEntries): string {
  const entry =
    zip.get("markdown.md") ??
    zip.get("full.md") ??
    [...zip.values()].find(({ name }) =>
      /(?:^|[\\/])markdown\.md$/i.test(name),
    ) ??
    [...zip.values()].find(({ name }) => /(?:^|[\\/])full\.md$/i.test(name)) ??
    [...zip.values()].find(({ name }) => /\.md$/i.test(name));
  return entry ? decodeText(entry.bytes) : "";
}

/**
 * Convert an in-ZIP image entry into a relative image path for storage.
 */
export function getZipImagePath(name: string): string | null {
  const normalized = name.replace(/\\/g, "/");
  const match = normalized.match(/(?:^|\/)images\/(.+)$/);
  if (!match) {
    return null;
  }
  const relative = match[1];
  if (!isSafeRelativePath(relative)) {
    return null;
  }
  return relative;
}

/**
 * Determine whether raw MinerU JSON contains normalizable page box data.
 */
export function hasPageBoxData(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const raw = value as { pages?: unknown; pdf_info?: unknown };
  const pages = Array.isArray(raw.pages)
    ? raw.pages
    : Array.isArray(raw.pdf_info)
      ? raw.pdf_info
      : [];
  return pages.some((page) => {
    if (!page || typeof page !== "object") {
      return false;
    }
    if (Array.isArray((page as { blocks?: unknown }).blocks)) {
      return (page as { blocks: unknown[] }).blocks.some(hasBlockGeometry);
    }
    const rawPage = page as {
      para_blocks?: unknown;
      layout_dets?: unknown;
    };
    return [rawPage.para_blocks, rawPage.layout_dets].some(
      (blocks) => Array.isArray(blocks) && blocks.some(hasBlockGeometry),
    );
  });
}

/**
 * Determine whether a single block carries bbox or poly geometry information.
 */
export function hasBlockGeometry(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const block = value as { bbox?: unknown; poly?: unknown };
  return (
    (Array.isArray(block.bbox) && block.bbox.length >= 4) ||
    (Array.isArray(block.poly) && block.poly.length >= 4)
  );
}
