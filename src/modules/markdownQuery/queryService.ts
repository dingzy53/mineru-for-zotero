import { collectionPaths } from "./collections";
import { resolveAttachment } from "./attachmentResolver";
import { stripInlineDataImages } from "../inlineImages";
import {
  parseHeadings,
  readSection,
  searchMarkdown,
  searchBoxes,
} from "./markdownParser";
import {
  AttachmentParseState,
  AttachmentSummary,
  CollectionStatus,
  CollectionSummary,
  ItemSearchInput,
  ItemSummary,
  LibrarySummary,
  MarkdownGranularity,
  MarkdownQueryError,
  ParseStatusReader,
  StatusAttachment,
  StatusItem,
  TagSummary,
  ZoteroItemsGateway,
  ZoteroItemLike,
} from "./types";
import { parseAttachment } from "../parseManager";
import { taskStore, type TaskRecord } from "../taskStore";
import { exportBibTeX } from "../agentSync";
import { extractItemYear } from "./itemYear";
import type { NormalizedBox } from "../domain";

/** Items whose parse status is read at once while filtering by parsedOnly. */
const PARSED_ONLY_SCAN_BATCH = 20;

/** Items summarized at once for a collection status report. */
const STATUS_SCAN_BATCH = 20;

/** Most BibTeX entries kept in memory for Markdown API responses. */
const BIBTEX_CACHE_LIMIT = 500;

/** Exported BibTeX per item, valid while the item's dateModified matches. */
const bibtexCache = new Map<string, { version: string; bibtex: string }>();

/**
 * BibTeX for an item, exported once per item revision.
 *
 * Running Zotero's BibTeX translator takes far longer than answering a
 * headings or search request, and agents query the same paper repeatedly.
 * Empty exports are not cached so a failed export is retried.
 */
async function readCachedBibTeX(
  item: ZoteroItemLike,
  exporter: (item: ZoteroItemLike) => Promise<string>,
): Promise<string> {
  const cacheKey = `${item.libraryID}-${item.key}`;
  const version = item.dateModified ?? "";
  const cached = bibtexCache.get(cacheKey);
  if (cached && cached.version === version) {
    return cached.bibtex;
  }

  const bibtex = await exporter(item);
  if (bibtex) {
    bibtexCache.delete(cacheKey);
    bibtexCache.set(cacheKey, { version, bibtex });
    if (bibtexCache.size > BIBTEX_CACHE_LIMIT) {
      // Maps iterate in insertion order: drop the least recently stored.
      bibtexCache.delete(bibtexCache.keys().next().value!);
    }
  }
  return bibtex;
}

/** Export BibTeX for the Zotero item behind a query result. */
async function exportZoteroItemBibTeX(item: ZoteroItemLike): Promise<string> {
  const zoteroItem = Zotero.Items.getByLibraryAndKey(item.libraryID, item.key);
  return zoteroItem ? exportBibTeX(zoteroItem) : "";
}

/** Modification time of the PDF behind an attachment, as Zotero reports it. */
async function readZoteroAttachmentMtime(
  attachment: ZoteroItemLike,
): Promise<number | undefined> {
  const item = Zotero.Items.getByLibraryAndKey(
    attachment.libraryID,
    attachment.key,
  );
  return item
    ? ((await item.attachmentModificationTime) ?? undefined)
    : undefined;
}

/**
 * Start a precise parse in Zotero without waiting for it: waiting would block
 * the HTTP response. `force` only keeps the parse non-interactive, because an
 * HTTP caller must never be able to open a modal reparse prompt in the Zotero
 * window; whether to parse at all is decided before this is called.
 */
function startZoteroParse(attachment: ZoteroItemLike, force?: boolean): void {
  void (async () => {
    const item =
      (await Zotero.Items.getByLibraryAndKeyAsync?.(
        attachment.libraryID,
        attachment.key,
      )) ||
      Zotero.Items.getByLibraryAndKey(attachment.libraryID, attachment.key);
    if (!item) {
      return;
    }
    await taskStore.waitUntilLoaded();
    const existing = taskStore.getTask(String(item.id));
    const resume =
      !force && Boolean(existing?.resume && existing.status === "failed");
    await parseAttachment(item, {
      force: true,
      resume,
      nonInteractive: true,
    });
  })().catch((e) => ztoolkit.log("API Trigger Parse Error", e));
}

/** One search hit: the item and the parse status of its PDF attachments. */
interface SearchCandidate {
  item: ItemSummary;
  attachments: AttachmentSummary[];
}

/**
 * Storage interface capable of reading preferred Markdown results and parse statuses.
 */
export interface PreferredMarkdownReader extends ParseStatusReader {
  readPreferredMarkdown(ref: {
    libraryID: number;
    key: string;
  }): Promise<string>;
  readBoxes(ref: { libraryID: number; key: string }): Promise<NormalizedBox[]>;
  /** Native path of the Markdown file behind `readPreferredMarkdown()`. */
  getPreferredMarkdownPath?(ref: {
    libraryID: number;
    key: string;
  }): Promise<string>;
  /** Manifest of the precise result, used to compare its PDF mtime. */
  readManifestSafe?(ref: {
    libraryID: number;
    key: string;
  }): Promise<{ pdfMtime?: number } | null>;
}

/**
 * Service interface exposed by the Markdown Query API.
 */
export interface MarkdownQueryService {
  searchByTitle(input: ItemSearchInput): Promise<{
    candidates: Array<{
      item: ItemSummary;
      attachments: AttachmentSummary[];
    }>;
  }>;
  queryMarkdown(input: {
    libraryID: number;
    key: string;
    attachmentKey?: string;
    granularity?: MarkdownGranularity;
    sectionPath?: string[] | string;
    includeSubsections?: boolean;
    q?: string;
    contextParagraphs?: number;
    /**
     * Add `result.file`, the path of the stored Markdown. Only for callers
     * that authenticate: the REST API does not disclose the data folder.
     */
    includeFilePath?: boolean;
    /** Defaults to true for the REST API. Plain-text readers can skip export. */
    includeBibTeX?: boolean;
  }): Promise<unknown>;
  triggerParse(input: {
    libraryID: number;
    key: string;
    attachmentKey?: string;
    /** Parse again even when a result for the current PDF exists. */
    force?: boolean;
  }): Promise<{
    status: "submitted" | "already-parsed" | "already-running";
    itemID: number;
    key: string;
    /** Time the parse was handed to Zotero; only for `submitted`. */
    submittedAt?: number;
  }>;
  getTasks(): Promise<unknown>;
  getCollectionStatus(input: {
    libraryID: number;
    collection: string;
    includeSubcollections?: boolean;
  }): Promise<CollectionStatus>;
  getLibraries(): Promise<{ libraries: LibrarySummary[] }>;
  getCollections(input: {
    libraryID: number;
    parentKey?: string;
  }): Promise<{ libraryID: number; collections: CollectionSummary[] }>;
  getTags(input: {
    libraryID: number;
    limit?: number;
  }): Promise<{ libraryID: number; tags: TagSummary[] }>;
}

/**
 * Create a query service responsible for title search and Markdown retrieval.
 */
export function createMarkdownQueryService(deps: {
  items: ZoteroItemsGateway;
  storage: PreferredMarkdownReader;
  searchItems(input: ItemSearchInput): Promise<ZoteroItemLike[]>;
  getLibraries?(): Promise<LibrarySummary[]> | LibrarySummary[];
  getCollections?(
    libraryID: number,
  ): Promise<CollectionSummary[]> | CollectionSummary[];
  getTags?(
    libraryID: number,
    limit?: number,
  ): Promise<TagSummary[]> | TagSummary[];
  /** BibTeX exporter; defaults to Zotero's BibTeX translator. */
  exportBibTeX?(item: ZoteroItemLike): Promise<string>;
  /** Parse task records; defaults to the task store. */
  getTasks?(): TaskRecord[];
  /** Modification time of an attachment's PDF; defaults to Zotero's. */
  getAttachmentMtime?(attachment: ZoteroItemLike): Promise<number | undefined>;
  /** Start a precise parse without waiting for it; defaults to Zotero's. */
  startParse?(attachment: ZoteroItemLike): void;
}): MarkdownQueryService {
  const getTaskRecords = () => deps.getTasks?.() ?? taskStore.getTasks();

  /**
   * Whether a ready precise result was made from the PDF as it is now. When
   * either modification time is unknown, the stored result counts as current.
   */
  const hasCurrentPreciseResult = async (
    attachment: ZoteroItemLike,
  ): Promise<boolean> => {
    const ref = { libraryID: attachment.libraryID, key: attachment.key };
    if (!(await deps.storage.readParseStatus(ref)).preciseReady) {
      return false;
    }
    const parsedMtime = (await deps.storage.readManifestSafe?.(ref))?.pdfMtime;
    const currentMtime = await (
      deps.getAttachmentMtime ?? readZoteroAttachmentMtime
    )(attachment);
    return !parsedMtime || !currentMtime || parsedMtime === currentMtime;
  };

  return {
    async getLibraries() {
      if (deps.getLibraries) {
        const libraries = await deps.getLibraries();
        return { libraries };
      }
      if (typeof Zotero !== "undefined" && (Zotero as any).Libraries?.getAll) {
        const libs = (Zotero as any).Libraries.getAll();
        const libraries: LibrarySummary[] = libs.map((lib: any) => ({
          libraryID: Number(lib.id ?? lib.libraryID),
          name: lib.name || (lib.id === 1 ? "My Library" : `Group ${lib.id}`),
          type:
            lib.libraryType === "user" ? "user" : ("group" as "user" | "group"),
        }));
        return { libraries };
      }
      return {
        libraries: [{ libraryID: 1, name: "My Library", type: "user" }],
      };
    },

    async getCollections(input) {
      if (deps.getCollections) {
        let collections = await deps.getCollections(input.libraryID);
        if (input.parentKey) {
          collections = collections.filter(
            (col) => col.parentKey === input.parentKey,
          );
        }
        return { libraryID: input.libraryID, collections };
      }
      if (
        typeof Zotero !== "undefined" &&
        (Zotero as any).Collections?.getByLibrary
      ) {
        const rawCols = (Zotero as any).Collections.getByLibrary(
          input.libraryID,
          true,
        );
        let collections: CollectionSummary[] = rawCols.map((col: any) => ({
          id: Number(col.id),
          key: String(col.key),
          name: String(col.name),
          libraryID: Number(col.libraryID ?? input.libraryID),
          parentKey: col.parentKey || undefined,
          parentID: col.parentID || undefined,
        }));
        if (input.parentKey) {
          collections = collections.filter(
            (col) => col.parentKey === input.parentKey,
          );
        }
        return { libraryID: input.libraryID, collections };
      }
      return { libraryID: input.libraryID, collections: [] };
    },

    async getTags(input) {
      if (deps.getTags) {
        const tags = await deps.getTags(input.libraryID, input.limit);
        return { libraryID: input.libraryID, tags };
      }
      if (typeof Zotero !== "undefined" && (Zotero as any).Tags?.getAll) {
        // Zotero.Tags.getAll is asynchronous (it queries the database).
        const rawTags: unknown = await (Zotero as any).Tags.getAll(
          input.libraryID,
        );
        let tags = summarizeTags(Array.isArray(rawTags) ? rawTags : []);
        if (input.limit !== undefined && input.limit > 0) {
          tags = tags.slice(0, input.limit);
        }
        return { libraryID: input.libraryID, tags };
      }
      return { libraryID: input.libraryID, tags: [] };
    },

    async getTasks() {
      return { tasks: getTaskRecords().map(summarizeTask) };
    },

    async getCollectionStatus(input) {
      const includeSubcollections = input.includeSubcollections === true;
      const found = await deps.searchItems({
        libraryID: input.libraryID,
        collection: input.collection,
        includeSubcollections,
      });
      // Regular items and standalone PDFs; notes and child items are not
      // papers of their own.
      const entries = found.filter(
        (item) =>
          item.isRegularItem() ||
          (item.isPDFAttachment() && !item.parentItemID),
      );
      const taskStates = new Map(
        getTaskRecords().map((task) => [
          `${task.attachment.libraryID}-${task.attachment.key}`,
          task.status,
        ]),
      );

      const describeAttachment = async (
        attachment: ZoteroItemLike,
      ): Promise<StatusAttachment> => {
        const ref = { libraryID: attachment.libraryID, key: attachment.key };
        const status = await deps.storage.readParseStatus(ref);
        const taskStatus = taskStates.get(`${ref.libraryID}-${ref.key}`);
        const state: AttachmentParseState = status.preciseReady
          ? "precise"
          : status.liteReady
            ? "lite"
            : taskStatus === "running" || taskStatus === "pending"
              ? "running"
              : taskStatus === "failed"
                ? "failed"
                : "none";
        const summary: StatusAttachment = {
          key: attachment.key,
          fileName:
            attachment.attachmentFilename || attachment.getDisplayTitle(),
          state,
        };
        if (state === "precise" || state === "lite") {
          try {
            summary.words = countWords(
              await deps.storage.readPreferredMarkdown(ref),
            );
          } catch {
            // The word count is a convenience; the state already says ready.
          }
        }
        return summary;
      };

      const describeItem = async (
        item: ZoteroItemLike,
      ): Promise<StatusItem> => {
        const summary = summarizeItem(item);
        const pdfs = item.isRegularItem()
          ? (await deps.items.getAsync(item.getAttachments(false))).filter(
              (candidate) => candidate.isPDFAttachment(),
            )
          : [item];
        const status: StatusItem = {
          key: summary.key,
          title: summary.title,
          attachments: await Promise.all(pdfs.map(describeAttachment)),
        };
        if (summary.year) {
          status.year = summary.year;
        }
        if (summary.creators?.[0]) {
          status.firstCreator = summary.creators[0];
        }
        return status;
      };

      const items: StatusItem[] = [];
      for (let start = 0; start < entries.length; start += STATUS_SCAN_BATCH) {
        items.push(
          ...(await Promise.all(
            entries.slice(start, start + STATUS_SCAN_BATCH).map(describeItem),
          )),
        );
      }

      const noPdf = items.filter((item) => item.attachments.length === 0);
      const parsed = items.filter((item) =>
        item.attachments.some(isReadableAttachment),
      );
      const resolvedCol = await resolveCollectionMeta(
        input.libraryID,
        input.collection,
        deps.getCollections,
      );
      return {
        libraryID: input.libraryID,
        collection: input.collection,
        ...(resolvedCol
          ? {
              collectionKey: resolvedCol.key,
              collectionName: resolvedCol.name,
            }
          : {}),
        includeSubcollections,
        totals: {
          items: items.length,
          parsed: parsed.length,
          notParsed: items.length - parsed.length - noPdf.length,
          noPdf: noPdf.length,
        },
        items,
      };
    },
    async triggerParse(input) {
      const resolved = await resolveAttachment({
        libraryID: input.libraryID,
        key: input.key,
        attachmentKey: input.attachmentKey,
        items: deps.items,
        storage: deps.storage,
      });
      const attachment = resolved.attachment;
      const target = { itemID: attachment.id, key: attachment.key };

      const activeTask = getTaskRecords().find(
        (task) =>
          task.attachment.libraryID === attachment.libraryID &&
          task.attachment.key === attachment.key &&
          (task.status === "running" || task.status === "pending"),
      );
      if (activeTask) {
        // The parse manager ignores a second parse of a running attachment.
        return { status: "already-running", ...target };
      }

      // Any local process can call this endpoint, so it must not spend MinerU
      // quota on a PDF that is already parsed unless the caller says so.
      if (input.force !== true && (await hasCurrentPreciseResult(attachment))) {
        return { status: "already-parsed", ...target };
      }

      const submittedAt = Date.now();
      if (deps.startParse) {
        deps.startParse(attachment);
      } else {
        startZoteroParse(attachment, input.force);
      }
      return { status: "submitted", ...target, submittedAt };
    },
    async searchByTitle(input) {
      const hasFilter = Boolean(
        input.title?.trim() ||
        input.creator?.trim() ||
        input.collection?.trim() ||
        input.tag?.trim() ||
        input.abstract?.trim() ||
        input.publication?.trim() ||
        input.citekey?.trim() ||
        input.doi?.trim() ||
        input.itemType?.trim() ||
        input.since?.trim() ||
        input.year?.trim() ||
        input.hasPdf !== undefined ||
        input.parsedOnly ||
        input.limit !== undefined ||
        input.sortBy,
      );

      if (!hasFilter) {
        throw new MarkdownQueryError(
          "invalid-request",
          400,
          "Missing title or creator",
        );
      }

      const summarizeCandidate = async (
        item: ZoteroItemLike,
      ): Promise<SearchCandidate> => ({
        item: summarizeItem(item),
        attachments:
          input.hasPdf === false
            ? []
            : item.isRegularItem()
              ? await summarizeAttachments(item, deps.items, deps.storage)
              : item.isPDFAttachment()
                ? [await summarizeAttachment(item, deps.storage)]
                : [],
      });

      if (!input.parsedOnly) {
        const items = await deps.searchItems(input);
        return { candidates: await Promise.all(items.map(summarizeCandidate)) };
      }

      // `limit` counts parsed candidates, so it is applied after the parse
      // status filter instead of cutting the item search short. Items are
      // checked in small batches so a small limit stops the scan early.
      const items = await deps.searchItems({ ...input, limit: undefined });
      const candidates: SearchCandidate[] = [];
      for (
        let start = 0;
        start < items.length &&
        (input.limit === undefined || candidates.length < input.limit);
        start += PARSED_ONLY_SCAN_BATCH
      ) {
        const batch = await Promise.all(
          items
            .slice(start, start + PARSED_ONLY_SCAN_BATCH)
            .map(summarizeCandidate),
        );
        candidates.push(
          ...batch.filter((candidate) =>
            candidate.attachments.some(
              (att) => att.preciseReady || att.liteReady,
            ),
          ),
        );
      }

      return {
        candidates:
          input.limit === undefined
            ? candidates
            : candidates.slice(0, input.limit),
      };
    },

    async queryMarkdown(input) {
      const resolved = await resolveAttachment({
        libraryID: input.libraryID,
        key: input.key,
        attachmentKey: input.attachmentKey,
        items: deps.items,
        storage: deps.storage,
      });
      const parseStatus = await deps.storage.readParseStatus({
        libraryID: resolved.attachment.libraryID,
        key: resolved.attachment.key,
      });

      let markdown: string;
      try {
        markdown = await deps.storage.readPreferredMarkdown({
          libraryID: resolved.attachment.libraryID,
          key: resolved.attachment.key,
        });
      } catch (error) {
        if (!parseStatus.preciseReady && !parseStatus.liteReady) {
          throw new MarkdownQueryError(
            "parse-result-not-found",
            404,
            "Target PDF has no available parse result",
          );
        }

        throw error;
      }

      const attachment = {
        itemID: resolved.attachment.id,
        libraryID: resolved.attachment.libraryID,
        key: resolved.attachment.key,
        fileName:
          resolved.attachment.attachmentFilename ||
          resolved.attachment.getDisplayTitle(),
        preciseReady: parseStatus.preciseReady,
        liteReady: parseStatus.liteReady,
      };

      const base = {
        item: summarizeItem(resolved.item),
        attachment,
        result: {
          mode: parseStatus.preciseReady ? "precise" : ("lite" as const),
          source: "preferred" as const,
        },
      };

      if (input.includeFilePath && deps.storage.getPreferredMarkdownPath) {
        (base.result as { file?: string }).file =
          await deps.storage.getPreferredMarkdownPath({
            libraryID: resolved.attachment.libraryID,
            key: resolved.attachment.key,
          });
      }

      if (input.includeBibTeX !== false) {
        try {
          const bibtex = await readCachedBibTeX(
            resolved.item,
            deps.exportBibTeX ?? exportZoteroItemBibTeX,
          );
          if (bibtex) {
            (base as any).bibtex = bibtex;
          }
        } catch (e) {
          // Citations are optional when translation is unavailable.
        }
      }
      const granularity = input.granularity ?? "full";

      if (granularity === "full") {
        return { ...base, granularity, content: markdown };
      }
      if (granularity === "headings") {
        return { ...base, granularity, headings: parseHeadings(markdown) };
      }
      if (granularity === "section") {
        const section = readSection(markdown, input.sectionPath ?? [], {
          includeSubsections: input.includeSubsections,
        });
        return { ...base, granularity, ...section };
      }
      if (granularity === "search") {
        return {
          ...base,
          granularity,
          query: input.q ?? "",
          matches: searchMarkdown(
            markdown,
            input.q ?? "",
            input.contextParagraphs,
          ),
        };
      }
      if (granularity === "locate") {
        if (!parseStatus.preciseReady) {
          throw new MarkdownQueryError(
            "invalid-request",
            400,
            "Locate granularity is only available for precise parse results",
          );
        }
        const boxes = await deps.storage.readBoxes({
          libraryID: resolved.attachment.libraryID,
          key: resolved.attachment.key,
        });
        return {
          ...base,
          granularity,
          query: input.q ?? "",
          matches: searchBoxes(boxes, input.q ?? "", input.contextParagraphs),
        };
      }

      throw new MarkdownQueryError(
        "invalid-request",
        400,
        "Invalid granularity",
      );
    },
  };
}

/** Whether an attachment has a parse result that can be read now. */
function isReadableAttachment(attachment: StatusAttachment): boolean {
  return attachment.state === "precise" || attachment.state === "lite";
}

async function resolveCollectionMeta(
  libraryID: number,
  collectionParam: string,
  getCollections?: (
    libraryID: number,
  ) => Promise<CollectionSummary[]> | CollectionSummary[],
): Promise<{ key: string; name: string } | undefined> {
  try {
    let list: CollectionSummary[] = [];
    if (getCollections) {
      list = await getCollections(libraryID);
    } else if (
      typeof Zotero !== "undefined" &&
      (Zotero as any).Collections?.getByLibrary
    ) {
      list = (Zotero as any).Collections.getByLibrary(libraryID, true) ?? [];
    }
    const target = collectionParam.trim().toLowerCase();
    const pathOf = collectionPaths(list);
    const match =
      list.find((col) => col.key.toLowerCase() === target) ??
      list.find(
        (col) =>
          col.name.toLowerCase() === target ||
          pathOf(col).toLowerCase() === target,
      );
    if (match && match.key && match.name) {
      return { key: String(match.key), name: String(match.name) };
    }
  } catch {
    // Best-effort metadata lookup.
  }
  return undefined;
}

/** Count whitespace-separated words of a Markdown document. */
function countWords(markdown: string): number {
  return stripInlineDataImages(markdown).split(/\s+/).filter(Boolean).length;
}

/**
 * Turn Zotero tag records into unique tag summaries.
 *
 * Zotero lists a tag once per type (manual and automatic), so names are
 * de-duplicated. Item counts are only reported when Zotero provides them.
 */
function summarizeTags(rawTags: unknown[]): TagSummary[] {
  const seen = new Set<string>();
  const tags: TagSummary[] = [];
  for (const raw of rawTags) {
    const record =
      raw && typeof raw === "object"
        ? (raw as { tag?: unknown; name?: unknown; numItems?: unknown })
        : undefined;
    const tag = record
      ? String(record.tag || record.name || "")
      : typeof raw === "string"
        ? raw
        : "";
    if (!tag || seen.has(tag)) {
      continue;
    }
    seen.add(tag);
    const numItems = Number(record?.numItems);
    tags.push(Number.isFinite(numItems) ? { tag, numItems } : { tag });
  }
  return tags;
}

/**
 * Extract a stable item summary for return results, including year, creator info, and academic metadata.
 */
function summarizeItem(item: ZoteroItemLike): ItemSummary {
  const summary: ItemSummary = {
    itemID: item.id,
    libraryID: item.libraryID,
    key: item.key,
    type: item.isPDFAttachment() ? "attachment" : "regular",
    title: item.getDisplayTitle() || item.getField("title"),
  };

  const year = extractYear(item);
  if (year) {
    summary.year = year;
  }
  const creators = extractCreators(item);
  if (creators.length > 0) {
    summary.creators = creators;
  }
  const itemType = extractItemType(item);
  if (itemType) {
    summary.itemType = itemType;
  }
  const publication = extractPublication(item);
  if (publication) {
    summary.publication = publication;
  }
  const citekey = extractCitekey(item);
  if (citekey) {
    summary.citekey = citekey;
  }
  const doi = extractDoi(item);
  if (doi) {
    summary.doi = doi;
  }
  return summary;
}

function extractItemType(item: ZoteroItemLike): string | undefined {
  const type =
    item.itemType ||
    (typeof item.getField === "function" ? item.getField("itemType") : "");
  return type && type !== "attachment" ? type : undefined;
}

function extractPublication(item: ZoteroItemLike): string | undefined {
  if (typeof item.getField !== "function") return undefined;
  const pub =
    item.getField("publicationTitle") || item.getField("proceedingsTitle");
  return pub ? pub.trim() : undefined;
}

function extractCitekey(item: ZoteroItemLike): string | undefined {
  if (typeof item.getField !== "function") return undefined;
  const extra = item.getField("extra") || "";
  const match = /Citation Key:\s*([^\s\n]+)/i.exec(extra);
  if (match?.[1]) {
    return match[1].trim();
  }
  try {
    const directKey = item.getField("citationKey");
    if (directKey) return directKey.trim();
  } catch {
    // ignore
  }
  return undefined;
}

function extractDoi(item: ZoteroItemLike): string | undefined {
  if (typeof item.getField !== "function") return undefined;
  const doi = item.getField("DOI");
  return doi ? doi.trim() : undefined;
}

/**
 * Extract a four-digit year from the item.
 */
function extractYear(item: ZoteroItemLike): string | undefined {
  return extractItemYear(item);
}

/**
 * Reduce a task record to the fields an HTTP client needs.
 *
 * Absolute PDF paths and per-chunk resume bookkeeping stay local: any process
 * on the machine can reach this endpoint, so it must not disclose more of the
 * library layout than necessary.
 */
function summarizeTask(task: TaskRecord) {
  return {
    id: task.id,
    attachmentID: task.attachment.id,
    libraryID: task.attachment.libraryID,
    key: task.attachment.key,
    fileName: task.attachment.fileName,
    title: task.title,
    status: task.status,
    progress: task.progress,
    detail: task.detail,
    error: task.error,
    resumeAvailable: Boolean(task.resume),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/**
 * Format Zotero creators into "Last, First" or single-name representation.
 */
function extractCreators(item: ZoteroItemLike): string[] {
  if (typeof item.getCreators !== "function") {
    return [];
  }
  return item
    .getCreators()
    .map((creator) =>
      creator.name
        ? creator.name
        : [creator.lastName, creator.firstName]
            .filter((part): part is string => Boolean(part && part.trim()))
            .map((part) => part.trim())
            .join(", "),
    )
    .filter(Boolean);
}

/**
 * Generate a summary list of PDF attachments under a regular item.
 */
async function summarizeAttachments(
  item: ZoteroItemLike,
  items: ZoteroItemsGateway,
  storage: ParseStatusReader,
): Promise<AttachmentSummary[]> {
  const attachments = (await items.getAsync(item.getAttachments(false))).filter(
    (candidate) => candidate.isPDFAttachment(),
  );

  return Promise.all(
    attachments.map((attachment) => summarizeAttachment(attachment, storage)),
  );
}

/**
 * Generate a summary for a single PDF attachment, including its parse status.
 */
async function summarizeAttachment(
  attachment: ZoteroItemLike,
  storage: ParseStatusReader,
): Promise<AttachmentSummary> {
  const status = await storage.readParseStatus({
    libraryID: attachment.libraryID,
    key: attachment.key,
  });

  return {
    itemID: attachment.id,
    libraryID: attachment.libraryID,
    key: attachment.key,
    fileName: attachment.attachmentFilename || attachment.getDisplayTitle(),
    preciseReady: status.preciseReady,
    liteReady: status.liteReady,
  };
}
