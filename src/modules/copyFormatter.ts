/*
 * Adapted from obsidian-mineru-view (src/copy/copyFormatter.ts), AGPL-3.0-or-later.
 * Copyright (C) Asianfleet; Copyright (C) 2026 Ding Zheng Yuan.
 * Modified by Ding Zheng Yuan, 2026.
 * https://github.com/dingzy53/obsidian-mineru-view
 */
import type {
  FormulaCopyMode,
  NormalizedBox,
  TableCopyTextFormat,
} from "./domain";

export function formatBoxesForCopy(boxes: NormalizedBox[]): string {
  return [...boxes]
    .sort((a, b) => a.rawIndex - b.rawIndex)
    .map(formatBoxForCopy)
    .filter(Boolean)
    .join("\n\n");
}

export function formatBoxForCopy(box: NormalizedBox): string {
  if (isDisplayFormulaBox(box)) {
    return formatFormulaBoxForCopy(box, "with-dollar");
  }

  if (isInlineFormulaBox(box) && !hasDollarWrappedFormula(box.markdown)) {
    return formatFormulaBoxForCopy(box, "with-dollar");
  }

  if (["table", "table_body"].includes(normalizeBoxType(box.type))) {
    const text = box.markdown.trim();
    const html = scanHtmlTable(text).html;
    // Keep captions and footnotes when copying a whole selection.
    const markdown = formatTableBoxForCopy(box, "markdown");
    return html ? text.replace(html, () => markdown || html) : markdown || text;
  }
  return box.markdown.trim();
}

export function formatFormulaBoxForCopy(
  box: NormalizedBox,
  mode: FormulaCopyMode,
): string {
  const formula = (box.formula || box.markdown).trim();
  const bare = stripOuterDollars(formula);
  if (
    !bare ||
    mode === "without-dollar" ||
    (bare === formula && hasDollarWrappedFormula(formula))
  )
    return bare;
  return isDisplayFormulaBox(box) ? `$$\n${bare}\n$$` : `$${bare}$`;
}

export function formatFormulaForCopy(
  formula: string,
  mode: FormulaCopyMode,
): string {
  const value =
    mode === "with-dollar" ? stripOuterDollars(formula) : formula.trim();
  return mode === "with-dollar" && value && !hasDollarWrappedFormula(value)
    ? `$${value}$`
    : value;
}

export function formatTableBoxForCopy(
  box: NormalizedBox,
  format: TableCopyTextFormat,
): string {
  const supplied = box.tableFormats?.[format]?.trim();
  // Older normalized boxes stored identical HTML in both fields.
  if (supplied && !(format === "markdown" && /<table\b/i.test(supplied)))
    return supplied;
  const markdown = box.tableFormats?.markdown?.trim() || box.markdown.trim();
  if (format === "markdown" && markdown && !/<table\b/i.test(markdown))
    return markdown;
  const source = scanHtmlTable(box.tableFormats?.html?.trim() || markdown);
  if (format === "html") return source.html;
  if (!source.html) {
    if (format === "tsv") return markdownTableToTsv(markdown);
    return format === "markdown" ? markdown : "";
  }
  const grid = parseHtmlTableRows(source.rows);
  if (format === "markdown") return htmlTableToMarkdown(grid);
  return format === "tsv" ? htmlTableToTsv(grid) : htmlTableToLatex(grid);
}

function isDisplayFormulaBox(box: NormalizedBox): boolean {
  // "equation" is the display-formula block of Middle JSON 2.0.
  return [
    "interline_equation",
    "equation_interline",
    "equation",
    "formula",
  ].includes(normalizeBoxType(box.type));
}

function isInlineFormulaBox(box: NormalizedBox): boolean {
  return ["inline_equation", "equation_inline"].includes(
    normalizeBoxType(box.type),
  );
}

function hasDollarWrappedFormula(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length >= 2 && trimmed.startsWith("$") && trimmed.endsWith("$")
  );
}

function stripOuterDollars(value: string): string {
  const text = value.trim();
  if (!hasDollarWrappedFormula(text)) return text;
  const width =
    text.length >= 4 && text.startsWith("$$") && text.endsWith("$$") ? 2 : 1;
  // A dollar inside the pair belongs to a different expression. Skip
  // escaped characters so a literal \$ inside a formula is allowed.
  for (let i = width; i < text.length - width; i++) {
    if (text[i] === "$") return text;
    if (text[i] === "\\" && ++i === text.length - width) return text;
  }
  return text.slice(width, -width).trim();
}

function normalizeBoxType(type: string): string {
  return type.trim().toLowerCase();
}

interface SourceRow {
  group: number;
  cells: { attributes: string; content: string }[];
}

/** Tokenize the first complete table. Nested tables stay inside their cell. */
function scanHtmlTable(value: string): { html: string; rows: SourceRow[] } {
  const rows: SourceRow[] = [];
  let depth = 0;
  let start = 0;
  let group = 0;
  let row: SourceRow | undefined;
  let cell: { start: number; attributes: string } | undefined;
  // Skip comments and whole formulas. Quoted attributes can contain ">".
  const tags =
    /<!--[\s\S]*?-->|<eq\b[^>]*>[\s\S]*?<\/eq\s*>|<(\/?)([a-z][\w:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  for (const match of value.matchAll(tags)) {
    if (!match[2]) continue;
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (tag === "table") {
      if (!closing) {
        if (depth++ === 0) start = match.index;
      } else if (depth > 0 && --depth === 0) {
        return {
          html: value.slice(start, match.index + match[0].length),
          rows,
        };
      }
      continue;
    }
    if (depth !== 1) continue;
    if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
      group++;
      row = cell = undefined;
    } else if (tag === "tr") {
      if (closing && row) rows.push(row);
      row = closing ? undefined : { group, cells: [] };
      cell = undefined;
    } else if (row && (tag === "td" || tag === "th")) {
      if (closing && cell) {
        row.cells.push({
          attributes: cell.attributes,
          content: value.slice(cell.start, match.index),
        });
      }
      cell = closing
        ? undefined
        : { start: match.index + match[0].length, attributes: match[3] };
    }
  }
  return { html: "", rows: [] };
}

function markdownTableToTsv(value: string): string {
  const rows = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"))
    .map(parseMarkdownTableRow)
    .filter((cells) => !isMarkdownSeparatorRow(cells));

  return rows.map((cells) => cells.join("\t")).join("\n");
}

function parseMarkdownTableRow(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let slashes = 0;
  for (const char of line.slice(1, -1)) {
    if (char === "\\") {
      slashes++;
      continue;
    }
    if (char === "|" && slashes % 2 === 0) {
      cells.push((cell + "\\".repeat(slashes)).trim());
      cell = "";
    } else {
      cell += "\\".repeat(char === "|" ? (slashes - 1) / 2 : slashes) + char;
    }
    slashes = 0;
  }
  cells.push((cell + "\\".repeat(slashes)).trim());
  return cells;
}

function isMarkdownSeparatorRow(cells: string[]): boolean {
  return cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function htmlTableToMarkdown(rows: TableCell[][]): string {
  if (rows.length === 0) {
    return "";
  }

  const columnCount = countColumns(rows);
  const normalizedRows = rows.map((row) =>
    padCells(row, columnCount).map((cell) => formatMarkdownCell(cell.text)),
  );
  const separator = Array.from({ length: columnCount }, () => "---");
  return [normalizedRows[0], separator, ...normalizedRows.slice(1)]
    .map(formatMarkdownRow)
    .join("\n");
}

function htmlTableToTsv(rows: TableCell[][]): string {
  return rows
    .map((row) => row.map((cell) => formatTsvCell(cell.text)).join("\t"))
    .join("\n");
}

function htmlTableToLatex(rows: TableCell[][]): string {
  if (rows.length === 0) {
    return "";
  }

  const columnCount = countColumns(rows);
  const columns = "c".repeat(columnCount);
  const body = rows
    .map((row) => formatLatexRow(padCells(row, columnCount)))
    .join(" \\\\\n");
  return `\\begin{tabular}{${columns}}\n${body}\n\\end{tabular}`;
}

interface TableCell {
  text: CellText;
  /** Columns the cell covers; empty cells hold the positions after the first. */
  colspan: number;
}

/** Bounds on the grid, so absurd spans cannot blow it up. */
const MAX_COLSPAN = 1000;
const MAX_SPANNED_POSITIONS = 100_000;

/**
 * The rows of a table as a grid: a merged cell has its text at the top left,
 * and empty cells at the other positions it covers. Rows can differ in length.
 */
function parseHtmlTableRows(source: SourceRow[]): TableCell[][] {
  const rows: TableCell[][] = [];
  // Spans count only up to this column; the cells after it are still kept.
  const maxColumn = Math.min(
    MAX_COLSPAN,
    Math.ceil(MAX_SPANNED_POSITIONS / source.length),
  );
  // Per column, the index of the first row below the cell that covers it.
  const coveredUntil: number[] = [];

  source.forEach(({ group, cells }, rowIndex) => {
    if (source[rowIndex - 1]?.group !== group) coveredUntil.length = 0;
    const row: TableCell[] = [];
    const isCovered = (column: number): boolean =>
      coveredUntil[column] > rowIndex;
    const fillTo = (column: number): void => {
      while (row.length < column) {
        row.push({ text: "", colspan: 1 });
      }
    };

    for (const { attributes, content } of cells) {
      while (isCovered(row.length)) {
        fillTo(row.length + 1);
      }
      const start = row.length;
      const canSpan = start < maxColumn;
      const colspan = canSpan
        ? Math.min(readSpan(attributes, "colspan") || 1, maxColumn - start)
        : 1;
      // rowspan="0" reaches down to the last row in this group.
      const rowspan = canSpan ? readSpan(attributes, "rowspan") || Infinity : 1;
      row.push({ text: normalizeHtmlCellText(content), colspan });
      fillTo(start + colspan);
      for (let column = start; column < row.length; column++) {
        coveredUntil[column] = Math.max(
          coveredUntil[column] ?? 0,
          rowIndex + rowspan,
        );
      }
    }
    for (let column = row.length; column < coveredUntil.length; column++) {
      if (isCovered(column)) {
        fillTo(column + 1);
      }
    }
    if (row.length > 0) {
      rows.push(row);
    }
  });
  return rows;
}

/** A span attribute of a cell's opening tag; 1 when missing or not a number. */
function readSpan(attributes: string, name: "colspan" | "rowspan"): number {
  const tokens =
    /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  for (const match of attributes.matchAll(tokens)) {
    if (match[1].toLowerCase() !== name) continue;
    const value = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    return /^\d+$/.test(value) ? Number(value) : 1;
  }
  return 1;
}

function countColumns(rows: TableCell[][]): number {
  return rows.reduce((count, row) => Math.max(count, row.length), 0);
}

// Keep formulas separate from prose. Stripping tags across an inequality
// like <eq>a < b</eq> can swallow the closing tag and the following text.
type CellText = string | { text: string; math: boolean }[];

function renderCell(
  cell: CellText,
  escapeText: (text: string) => string,
): string {
  if (typeof cell === "string") return escapeText(cell);
  return cell
    .map(({ text, math }) => (math ? `$${text}$` : escapeText(text)))
    .join("");
}

function normalizeHtmlCellText(value: string): CellText {
  const clean = (text: string): string =>
    decodeHtmlEntities(text).replace(/\s+/g, " ");
  const prose = (text: string): string =>
    clean(
      text
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<\/?(?:br|tr|td|th|table)\b[^>]*>/gi, " ")
        .replace(/<\/?[a-z][^>]*>/gi, ""),
    );
  const parts: { text: string; math: boolean }[] = [];
  let last = 0;
  for (const match of value.matchAll(/<eq\b[^>]*>([\s\S]*?)<\/eq\s*>/gi)) {
    const text = prose(value.slice(last, match.index));
    parts.push({ text: last === 0 ? text.trimStart() : text, math: false });
    parts.push({ text: clean(match[1]).trim(), math: true });
    last = match.index + match[0].length;
  }
  if (!parts.length) return prose(value).trim();
  parts.push({ text: prose(value.slice(last)).trimEnd(), math: false });
  return parts;
}

function decodeHtmlEntities(value: string): string {
  const namedEntities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    const key = String(body).toLowerCase();
    if (key.startsWith("#x")) {
      return decodeCodePoint(entity, parseInt(key.slice(2), 16));
    }
    if (key.startsWith("#")) {
      return decodeCodePoint(entity, parseInt(key.slice(1), 10));
    }
    return Object.hasOwn(namedEntities, key) ? namedEntities[key] : entity;
  });
}

function decodeCodePoint(fallback: string, codePoint: number): string {
  return Number.isInteger(codePoint) &&
    codePoint >= 0 &&
    codePoint <= 0x10ffff &&
    !(codePoint >= 0xd800 && codePoint <= 0xdfff)
    ? String.fromCodePoint(codePoint)
    : fallback;
}

function padCells(row: TableCell[], columnCount: number): TableCell[] {
  return [
    ...row,
    ...Array.from({ length: columnCount - row.length }, () => ({
      text: "",
      colspan: 1,
    })),
  ];
}

function formatMarkdownRow(row: string[]): string {
  return `| ${row.join(" | ")} |`;
}

/** Escape the delimiter and any literal backslashes immediately before it. */
function formatMarkdownCell(value: CellText): string {
  return renderCell(value, (text) => text).replace(
    /(\\*)\|/g,
    (_match, slashes: string) => slashes.repeat(2) + "\\|",
  );
}

function formatTsvCell(value: CellText): string {
  return renderCell(value, (text) => text)
    .replace(/\t/g, " ")
    .replace(/\r?\n/g, " ");
}

/** A merged cell's `\multicolumn` stands for all the columns it covers. */
function formatLatexRow(row: TableCell[]): string {
  const cells: string[] = [];
  for (let column = 0; column < row.length; column += row[column].colspan) {
    const { text, colspan } = row[column];
    const value = formatLatexCell(text);
    cells.push(colspan > 1 ? `\\multicolumn{${colspan}}{c}{${value}}` : value);
  }
  return cells.join(" & ");
}

function formatLatexCell(value: CellText): string {
  return renderCell(value, escapeLatexCell);
}

function escapeLatexCell(value: string): string {
  return value.replace(/[\\{}$&#_%^~]/g, (char) => {
    switch (char) {
      case "\\":
        return "\\textbackslash{}";
      case "{":
        return "\\{";
      case "}":
        return "\\}";
      case "$":
        return "\\$";
      case "&":
        return "\\&";
      case "#":
        return "\\#";
      case "_":
        return "\\_";
      case "%":
        return "\\%";
      case "^":
        return "\\textasciicircum{}";
      case "~":
        return "\\textasciitilde{}";
      default:
        return char;
    }
  });
}
