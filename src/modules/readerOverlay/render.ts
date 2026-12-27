import {
  formatBoxesForCopy,
  formatFormulaBoxForCopy,
  formatTableBoxForCopy,
} from "../copyFormatter";
import { getFormulaCopyAction } from "../../utils/prefs";
import { safeReaderOverlayCleanup } from "./diagnostics";
import { hasClassName, isInsideClassTarget } from "./dom";
import { readerOverlayString, showReaderOverlayNotice } from "./notice";
import { copyBoxImageFromStorage, copyText, isImageCopyBox } from "./copy";
import {
  setBoxSelectedClass,
  hasSelectionModifier,
  applyReaderOverlayBoxSelectionFromElement,
} from "./selection";
import type {
  NormalizedBox,
  OverlayMode,
  ReaderOverlayBoxStyle,
  ReaderOverlaySelectionOptions,
} from "./types";
import type { TableCopyFormat, TableCopyTextFormat } from "../domain";

const ACTIVE_BOX_ACTIONS_CLASS = "mineru-copy-box-actions-active";
const SELECT_PANEL_TOP_GUARD_PX = 80;
const VIEWPORT_EDGE_GUARD_PX = 8;
const HORIZONTAL_PLACEMENT_CLASSES = [
  "mineru-copy-toolbar-shift-right",
  "mineru-copy-toolbar-shift-left",
  "mineru-copy-select-panel-right",
  "mineru-copy-select-panel-left",
] as const;

/** Converts a normalized bbox into percentage positioning styles directly assignable to DOM style. */
export function computeBoxStyle(box: NormalizedBox): ReaderOverlayBoxStyle {
  return {
    left: `${formatPercent(box.bbox.x)}`,
    top: `${formatPercent(box.bbox.y)}`,
    width: `${formatPercent(box.bbox.width)}`,
    height: `${formatPercent(box.bbox.height)}`,
  };
}

/** Builds a complete overlay root according to current boxes and mode. */
export function buildReaderOverlayRoot(
  doc: Document,
  boxes: NormalizedBox[],
  mode: Exclude<OverlayMode, "off">,
  selectionOptions: ReaderOverlaySelectionOptions = {},
): { root: HTMLDivElement; cleanup: () => void } {
  const root = doc.createElement("div");
  root.className = `mineru-copy-overlay-root mineru-copy-mode-${mode}`;
  const selectable = new Set(selectionOptions.selectableRawIndexes);
  const rangeSelectable = new Set(selectionOptions.rangeSelectableRawIndexes);

  const IntersectionObserverClass =
    doc.defaultView?.IntersectionObserver ?? IntersectionObserver;
  const boxesByLayer = new WeakMap<HTMLDivElement, NormalizedBox[]>();
  let disposed = false;
  const observer = new IntersectionObserverClass(
    (entries: IntersectionObserverEntry[]) => {
      if (disposed) return;
      for (const entry of entries) {
        const layer = entry.target as HTMLDivElement;
        if (entry.isIntersecting) {
          if (!layer.dataset.rendered) {
            layer.dataset.rendered = "true";
            const pageBoxes = boxesByLayer.get(layer) || [];
            const fragment = doc.createDocumentFragment();
            for (const [index, box] of pageBoxes.entries()) {
              const element = createBoxElement(doc, box, selectionOptions);
              // One tab stop per page. Arrow keys move to the next box.
              element.tabIndex = index === 0 ? 0 : -1;
              fragment.append(element);
            }
            layer.append(fragment);
          }
        } else if (
          layer.dataset.rendered &&
          !layer.contains(doc.activeElement) &&
          !layer.querySelector(
            ".mineru-copy-select-panel-open, .mineru-copy-formula-menu-open",
          )
        ) {
          // The margin keeps adjacent pages warm. Selection lives in the
          // shared index set and is restored when the page comes back.
          layer.replaceChildren();
          delete layer.dataset.rendered;
        }
      }
    },
    { root: null, rootMargin: "1000px 0px 1000px 0px" },
  );

  for (const page of groupBoxesByPage(boxes)) {
    const layer = doc.createElement("div");
    layer.className = "mineru-copy-page-layer";
    layer.dataset.pageNumber = String(page.page);
    layer.addEventListener("keydown", (input) => {
      const event = input as KeyboardEvent;
      const current = event.target as HTMLElement;
      if (
        current?.parentElement !== layer ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const next =
        event.key === "ArrowDown"
          ? current.nextElementSibling
          : event.key === "ArrowUp"
            ? current.previousElementSibling
            : null;
      if (!next) return;
      stopOverlayActionEvent(event);
      current.tabIndex = -1;
      (next as HTMLElement).tabIndex = 0;
      (next as HTMLElement).focus();
    });

    const renderableBoxes = getRenderablePageBoxes(page.boxes);
    for (const box of renderableBoxes) {
      selectable.add(box.rawIndex);
      if (isRangeSelectableBox(box)) rangeSelectable.add(box.rawIndex);
    }
    boxesByLayer.set(layer, renderableBoxes);
    observer.observe(layer);
    root.append(layer);
  }
  const selectableRawIndexes = [...selectable];
  const rangeSelectableRawIndexes = [...rangeSelectable];
  selectionOptions.selectableRawIndexes = selectableRawIndexes;
  selectionOptions.rangeSelectableRawIndexes = rangeSelectableRawIndexes;
  root.dataset.selectableRawIndexes = selectableRawIndexes.join(",");
  root.dataset.rangeSelectableRawIndexes = rangeSelectableRawIndexes.join(",");

  const stopListening = listenForSelectPanelClose(doc, selectionOptions);
  return {
    root,
    cleanup: () => {
      if (disposed) return;
      disposed = true;
      stopListening();
      safeReaderOverlayCleanup(() => observer.disconnect());
    },
  };
}

/** Shift range selection skips page decoration boxes such as headers, footers, and page numbers by default. */
function isRangeSelectableBox(box: NormalizedBox): boolean {
  return !isPageDecorationBoxType(box.type);
}

function isPageDecorationBoxType(type: string): boolean {
  const normalizedType = type.trim().toLowerCase();
  return (
    normalizedType === "page_number" ||
    normalizedType === "page_header" ||
    normalizedType === "header" ||
    normalizedType === "page_footer" ||
    normalizedType === "footer"
  );
}

/** Safely removes the overlay root, accommodating dead object teardown. */
export function removeReaderOverlayRoot(root: Element | null): void {
  safeReaderOverlayCleanup(() => root?.remove());
}

/** Creates a DOM node for an individual box and attaches selection and copy interactions. */
export function createBoxElement(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLDivElement {
  const element = doc.createElement("div");
  element.className = "mineru-copy-box";
  element.dataset.rawIndex = String(box.rawIndex);
  element.dataset.mineruBoxType = box.type;
  element.setAttribute("role", "group");
  element.setAttribute(
    "aria-label",
    `${formatBoxTypeLabel(box.type)} ${getBoxIndexLabel(box)}`,
  );
  Object.assign(element.style, computeBoxStyle(box));
  setBoxSelectedClass(
    element,
    selectionOptions.selectedRawIndexes?.has(box.rawIndex) ?? false,
  );
  element.addEventListener("mousedown", (event) => {
    const mouseEvent = event as MouseEvent;
    if (!hasSelectionModifier(mouseEvent) || mouseEvent.button > 0) {
      return;
    }

    mouseEvent.preventDefault();
    mouseEvent.stopPropagation();
  });
  element.addEventListener("click", (event) => {
    const mouseEvent = event as MouseEvent;
    if (!hasSelectionModifier(mouseEvent) || mouseEvent.button > 0) {
      return;
    }

    mouseEvent.preventDefault();
    mouseEvent.stopPropagation();
    applyReaderOverlayBoxSelectionFromElement(
      element,
      mouseEvent.shiftKey,
      selectionOptions,
    );
  });
  element.append(
    createBoxLabel(doc, box),
    createBoxIndexBadge(doc, box),
    createBoxActions(doc, box, selectionOptions),
  );
  return element;
}

/** Renders the top label for a box. */
export function createBoxLabel(
  doc: Document,
  box: NormalizedBox,
): HTMLSpanElement {
  const label = doc.createElement("span");
  label.className = "mineru-copy-box-label";
  label.textContent = formatBoxTypeLabel(box.type);
  return label;
}

/** Renders the MinerU layout index badge in the top right corner of a box (corresponding to numbers in the official layout.pdf). */
export function createBoxIndexBadge(
  doc: Document,
  box: NormalizedBox,
): HTMLSpanElement {
  const badge = doc.createElement("span");
  badge.className = "mineru-copy-box-index";
  badge.textContent = String(getBoxIndexLabel(box));
  badge.setAttribute("aria-hidden", "true");
  return badge;
}

/** Computes the 1-based layout index in the style of the official layout.pdf. */
export function getBoxIndexLabel(box: NormalizedBox): number {
  const sourceIndex = box.sourceIndex;
  const index =
    typeof sourceIndex === "number" && Number.isFinite(sourceIndex)
      ? sourceIndex
      : box.rawIndex;
  return index + 1;
}

/** Renders the copy action area for a box, using different button sets for formulas versus regular text. */
export function createBoxActions(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions = {},
): HTMLDivElement {
  const actions = doc.createElement("div");
  actions.className =
    "mineru-copy-box-actions mineru-copy-toolbar-below mineru-copy-select-panel-above";
  actions.dataset.rawIndex = String(box.rawIndex);

  const toolbar = doc.createElement("div");
  toolbar.className = "mineru-copy-box-toolbar";
  toolbar.addEventListener("mousedown", stopOverlayActionEvent);
  toolbar.addEventListener("click", stopOverlayActionEvent);
  const copyControl = createToolbarCopyControl(doc, box, selectionOptions);
  bindCopyMenuActiveState(copyControl, doc, actions, box, selectionOptions);
  toolbar.append(
    copyControl,
    createToolbarDivider(doc),
    createToolbarButton(doc, {
      action: "select-copy",
      className: "mineru-copy-toolbar-button-select",
      label: readerOverlayString("reader-select-copy-box", "Select copy"),
      onClick: () => {
        if (!getSelectableBoxText(box).trim()) {
          showReaderOverlayNotice("reader-copy-text-missing");
          return;
        }
        closeOpenSelectPanels(doc, selectionOptions, false);
        clearBoxActionsActive(doc);
        actions.classList.add("mineru-copy-select-panel-open");
        syncSelectPanelActiveState(doc);
        selectionOptions.onSelectPanelActiveChange?.(true);
        setBoxActionsActive(actions, true);
        updateBoxActionPlacement(doc, actions);
      },
    }),
  );

  const panel = createSelectCopyPanel(doc, box);
  actions.append(toolbar, panel);
  actions.addEventListener("mouseenter", () => {
    if (
      (selectionOptions.isSelectPanelActive?.() ?? hasOpenSelectPanel(doc)) &&
      !isSelectPanelOpen(actions)
    ) {
      return;
    }
    setBoxActionsActive(actions, true);
    updateBoxActionPlacement(doc, actions);
  });
  actions.addEventListener("mouseleave", () => {
    if (
      !isSelectPanelOpen(actions) &&
      !hasClassName(actions, "mineru-copy-formula-menu-open")
    ) {
      setBoxActionsActive(actions, false);
    }
  });
  return actions;
}

/** Integrates the copy dropdown menu into the overlay active state to prevent boxes beneath the floating layer from receiving hover hits. */
function bindCopyMenuActiveState(
  copyControl: HTMLButtonElement | HTMLDivElement,
  doc: Document,
  actions: HTMLDivElement,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): void {
  if (!hasCopyMenu(box)) {
    return;
  }

  const trigger = copyControl.querySelectorAll(
    ".mineru-copy-toolbar-button",
  )[0] as HTMLButtonElement;
  const menu = copyControl.querySelectorAll(
    ".mineru-copy-menu",
  )[0] as HTMLElement;
  const items = Array.from(
    menu.querySelectorAll(".mineru-copy-menu-item"),
  ) as HTMLButtonElement[];
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", menu.title);
  let open = false;
  const display = (value: boolean) => {
    if (open === value) return;
    open = value;
    trigger.setAttribute("aria-expanded", String(open));
    setFormulaMenuActive(doc, actions, selectionOptions, open);
    if (open) updateBoxActionPlacement(doc, actions);
  };
  const focusItem = (index: number) => {
    display(true);
    items[(index + items.length) % items.length]?.focus();
  };
  copyControl.addEventListener("mouseenter", () => display(true));
  copyControl.addEventListener("mouseleave", () => {
    if (!menu.contains(doc.activeElement)) display(false);
  });
  copyControl.addEventListener("focusout", (event: Event) => {
    if (
      !copyControl.contains((event as FocusEvent).relatedTarget as Node | null)
    )
      display(false);
  });
  trigger.addEventListener("click", () => {
    if (isTableBox(box) || getFormulaCopyAction() === "menu") focusItem(0);
  });
  copyControl.addEventListener("keydown", (event: Event) => {
    const key = (event as KeyboardEvent).key;
    const current = items.indexOf(event.target as HTMLButtonElement);
    if (key === "Escape" && open) {
      display(false);
      trigger.focus();
    } else if (key === "ArrowDown" || key === "Home") {
      focusItem(key === "Home" ? 0 : current + 1);
    } else if (key === "ArrowUp" || key === "End") {
      focusItem(key === "End" || current < 0 ? -1 : current - 1);
    } else return;
    stopOverlayActionEvent(event);
  });
  for (const item of items) {
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.addEventListener("click", () => {
      const keyboard = doc.activeElement === item;
      display(false);
      if (keyboard) trigger.focus();
    });
  }
}

interface ToolbarButtonOptions {
  action?: string;
  className: string;
  label: string;
  onClick: () => void;
  showText?: boolean;
}

/** Creates a copy entry point for plain text or formulas. */
function createToolbarCopyControl(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLButtonElement | HTMLDivElement {
  if (!isFormulaBox(box)) {
    if (isTableBox(box)) {
      return createTableCopyControl(doc, box, selectionOptions);
    }

    return createToolbarButton(doc, {
      action: "copy",
      className: "mineru-copy-toolbar-button-copy",
      label: readerOverlayString("reader-copy-box", "Copy"),
      onClick: () => {
        if (isImageCopyBox(box)) {
          void copyBoxImageFromStorage(box, selectionOptions.attachment).then(
            (copied) => {
              if (!copied) {
                showReaderOverlayNotice("reader-copy-image-missing");
              }
            },
          );
          return;
        }
        copyText(formatBoxesForCopy([box]));
      },
    });
  }

  const group = doc.createElement("div");
  group.className = "mineru-copy-formula-copy-group mineru-copy-menu-group";
  const label = readerOverlayString(
    "reader-copy-formula-menu",
    "Formula copy options",
  );
  group.title = label;

  const trigger = createToolbarButton(doc, {
    action: "copy",
    className: "mineru-copy-toolbar-button-copy",
    label,
    onClick: () => {
      const action = getFormulaCopyAction();
      if (action !== "menu") copyText(formatFormulaBoxForCopy(box, action));
    },
  });
  const menu = doc.createElement("div");
  menu.className = "mineru-copy-formula-menu mineru-copy-menu";
  menu.title = label;
  menu.append(
    createCopyMenuItem(
      doc,
      readerOverlayString("reader-copy-formula-with-dollar", "Copy with $"),
      () => {
        copyText(formatFormulaBoxForCopy(box, "with-dollar"));
      },
    ),
    createCopyMenuItem(
      doc,
      readerOverlayString(
        "reader-copy-formula-without-dollar",
        "Copy without $",
      ),
      () => {
        copyText(formatFormulaBoxForCopy(box, "without-dollar"));
      },
    ),
  );
  group.append(trigger, menu);
  return group;
}

function createTableCopyControl(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLDivElement {
  const group = doc.createElement("div");
  group.className = "mineru-copy-table-copy-group mineru-copy-menu-group";
  const label = readerOverlayString(
    "reader-copy-table-menu",
    "Table copy options",
  );
  group.title = label;

  const trigger = createToolbarButton(doc, {
    action: "copy",
    className: "mineru-copy-toolbar-button-copy",
    label,
    onClick: () => {},
  });
  const menu = doc.createElement("div");
  menu.className = "mineru-copy-table-menu mineru-copy-menu";
  menu.title = label;
  menu.append(...createTableCopyMenuItems(doc, box, selectionOptions));
  group.append(trigger, menu);
  return group;
}

function createTableCopyMenuItems(
  doc: Document,
  box: NormalizedBox,
  selectionOptions: ReaderOverlaySelectionOptions,
): HTMLButtonElement[] {
  const formats: Array<{ format: TableCopyFormat; label: string }> = [
    {
      format: "latex",
      label: readerOverlayString("reader-copy-table-latex", "LaTeX"),
    },
    {
      format: "markdown",
      label: readerOverlayString("reader-copy-table-markdown", "Markdown"),
    },
    {
      format: "html",
      label: readerOverlayString("reader-copy-table-html", "HTML"),
    },
    {
      format: "tsv",
      label: readerOverlayString("reader-copy-table-tsv", "TSV"),
    },
    {
      format: "image",
      label: readerOverlayString("reader-copy-table-image", "Image"),
    },
  ];
  return formats.map(({ format, label }) =>
    createTableCopyMenuItem(doc, label, () => {
      copyTableBoxByFormat(box, format, selectionOptions);
    }),
  );
}

function copyTableBoxByFormat(
  box: NormalizedBox,
  format: TableCopyFormat,
  selectionOptions: ReaderOverlaySelectionOptions,
): void {
  if (format === "image") {
    void copyBoxImageFromStorage(box, selectionOptions.attachment).then(
      (copied) => {
        if (!copied) {
          showReaderOverlayNotice("reader-copy-image-missing");
        }
      },
    );
    return;
  }

  copyText(formatTableBoxForCopy(box, format as TableCopyTextFormat));
}

/** Creates a toolbar button and prevents events from continuing into PDF.js selection logic. */
function createToolbarButton(
  doc: Document,
  options: ToolbarButtonOptions,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = `mineru-copy-toolbar-button ${options.className}`;
  button.title = options.label;
  button.textContent = options.showText ? options.label : "";
  button.setAttribute("aria-label", options.label);
  if (options.action) {
    button.dataset.mineruAction = options.action;
  }
  button.addEventListener("click", (event) => {
    stopOverlayActionEvent(event);
    options.onClick();
  });
  return button;
}

/** Creates a toolbar divider. */
function createToolbarDivider(doc: Document): HTMLSpanElement {
  const divider = doc.createElement("span");
  divider.className = "mineru-copy-toolbar-divider";
  divider.setAttribute("aria-hidden", "true");
  return divider;
}

/** Creates a concrete copy action in the copy dropdown menu. */
function createCopyMenuItem(
  doc: Document,
  label: string,
  onCopy: () => void,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "mineru-copy-formula-menu-item mineru-copy-menu-item";
  button.textContent = label;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    stopOverlayActionEvent(event);
    onCopy();
  });
  return button;
}

function createTableCopyMenuItem(
  doc: Document,
  label: string,
  onCopy: () => void,
): HTMLButtonElement {
  const button = createCopyMenuItem(doc, label, onCopy);
  button.className = `${button.className} mineru-copy-table-menu-item`;
  return button;
}

/** Creates a readonly panel allowing text selection. */
function createSelectCopyPanel(
  doc: Document,
  box: NormalizedBox,
): HTMLDivElement {
  const panel = doc.createElement("div");
  panel.className = "mineru-copy-select-panel";

  const textarea = doc.createElement("textarea");
  textarea.className = "mineru-copy-select-panel-textarea";
  textarea.value = getSelectableBoxText(box);
  textarea.readOnly = true;
  textarea.rows = computeSelectPanelRows(textarea.value);
  textarea.setAttribute(
    "aria-label",
    readerOverlayString("reader-select-copy-box", "Select copy"),
  );
  for (const eventName of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "contextmenu",
  ]) {
    panel.addEventListener(eventName, stopSelectPanelPointerEvent);
    textarea.addEventListener(eventName, stopSelectPanelPointerEvent);
  }
  textarea.addEventListener("keydown", stopSelectPanelKeydownEvent);
  panel.append(textarea);
  return panel;
}

/** Retrieves text allowed for manual selection in the select-copy panel. */
export function getSelectableBoxText(box: NormalizedBox): string {
  if (isFormulaBox(box)) {
    return formatFormulaBoxForCopy(box, "with-dollar");
  }

  if (isTableBox(box)) {
    return formatTableBoxForCopy(box, "markdown");
  }

  return box.markdown || formatBoxesForCopy([box]);
}

/** Estimates initial textarea rows based on text length, preventing long content panels from defaulting to just two rows. */
export function computeSelectPanelRows(value: string): number {
  const minRows = 4;
  const maxRows = 12;
  const approximateColumns = 48;
  const rows = value.split(/\r?\n/).reduce((count, line) => {
    return count + Math.max(1, Math.ceil(line.length / approximateColumns));
  }, 0);
  return Math.max(minRows, Math.min(maxRows, rows));
}

/** Prevents overlay action events from triggering PDF.js or box selection. */
export function stopOverlayActionEvent(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

/** Isolates textarea keyboard events, allowing Ctrl/Cmd+C to directly copy selection and preventing the reader global copy handler from taking over. */
function stopSelectPanelKeydownEvent(this: EventTarget, event: Event): void {
  const textarea = findSelectPanelTextareaTarget(event.target ?? this);
  if (textarea && isSelectPanelCopyShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    copyText(getSelectedTextareaText(textarea));
    return;
  }

  event.stopPropagation();
}

/** Isolates panel pointer event bubbling while preserving textarea native selection, scrollbar, and resize behavior. */
function stopSelectPanelPointerEvent(this: EventTarget, event: Event): void {
  focusSelectPanelTextareaForPointerStart(event, this);
  event.stopPropagation();
  event.stopImmediatePropagation?.();
}

function isSelectPanelCopyShortcut(event: Event): boolean {
  const keyboardEvent = event as KeyboardEvent;
  return (
    event.type === "keydown" &&
    keyboardEvent.key?.toLowerCase() === "c" &&
    (keyboardEvent.ctrlKey || keyboardEvent.metaKey)
  );
}

function getSelectedTextareaText(textarea: HTMLTextAreaElement): string {
  const selectionStart = textarea.selectionStart;
  const selectionEnd = textarea.selectionEnd;
  if (selectionStart === null || selectionEnd === null) {
    return "";
  }

  const start = Math.min(selectionStart, selectionEnd);
  const end = Math.max(selectionStart, selectionEnd);
  return textarea.value.slice(start, end);
}

function focusSelectPanelTextareaForPointerStart(
  event: Event,
  currentTarget: EventTarget | null,
): void {
  if (event.type !== "pointerdown" && event.type !== "mousedown") {
    return;
  }

  const textarea = findSelectPanelTextareaTarget(event.target ?? currentTarget);
  if (!textarea) {
    return;
  }

  try {
    textarea.focus({ preventScroll: true });
  } catch {
    try {
      textarea.focus();
    } catch {
      // Focus diagnostics must not affect native textarea pointer behavior.
    }
  }
}

function findSelectPanelTextareaTarget(
  target: EventTarget | null,
): HTMLTextAreaElement | null {
  const element = target as HTMLElement | null;
  if (!element) {
    return null;
  }

  const closest = element.closest?.bind(element);
  if (closest) {
    try {
      return closest(
        ".mineru-copy-select-panel-textarea",
      ) as HTMLTextAreaElement | null;
    } catch {
      // Reader teardown can leave cross-window dead objects behind.
    }
  }

  let current: HTMLElement | null = element;
  while (current) {
    if (hasClassName(current, "mineru-copy-select-panel-textarea")) {
      return current as HTMLTextAreaElement;
    }
    current = current.parentElement as HTMLElement | null;
  }
  return null;
}

function closeOpenSelectPanels(
  doc: Document,
  selectionOptions: ReaderOverlaySelectionOptions = {},
  notifyActiveChange = true,
): void {
  safeReaderOverlayCleanup(() => {
    for (const actions of doc.querySelectorAll(
      ".mineru-copy-select-panel-open",
    )) {
      actions.classList.remove("mineru-copy-select-panel-open");
      setBoxActionsActive(actions as HTMLDivElement, false);
    }
    syncSelectPanelActiveState(doc);
    if (notifyActiveChange) {
      selectionOptions.onSelectPanelActiveChange?.(false);
    }
  });
}

function updateBoxActionPlacement(
  doc: Document,
  actions: HTMLDivElement,
): void {
  clearHorizontalPlacement(actions);
  const rect = actions.getBoundingClientRect();
  const viewportHeight = getViewportHeight(doc);
  const viewportWidth = getViewportWidth(doc);
  const toolbarAbove = viewportHeight > 0 && rect.bottom > viewportHeight;
  const panelBelow = rect.top < SELECT_PANEL_TOP_GUARD_PX;
  const shiftRight = viewportWidth > 0 && rect.left < VIEWPORT_EDGE_GUARD_PX;
  const shiftLeft =
    !shiftRight &&
    viewportWidth > 0 &&
    rect.right > viewportWidth - VIEWPORT_EDGE_GUARD_PX;

  actions.classList.toggle("mineru-copy-toolbar-above", toolbarAbove);
  actions.classList.toggle("mineru-copy-toolbar-below", !toolbarAbove);
  actions.classList.toggle("mineru-copy-select-panel-below", panelBelow);
  actions.classList.toggle("mineru-copy-select-panel-above", !panelBelow);
  actions.classList.toggle("mineru-copy-toolbar-shift-right", shiftRight);
  actions.classList.toggle("mineru-copy-toolbar-shift-left", shiftLeft);
  actions.classList.toggle("mineru-copy-select-panel-right", shiftRight);
  actions.classList.toggle("mineru-copy-select-panel-left", shiftLeft);
}

function clearHorizontalPlacement(actions: HTMLDivElement): void {
  actions.classList.remove(...HORIZONTAL_PLACEMENT_CLASSES);
}

function getViewportHeight(doc: Document): number {
  return (
    doc.defaultView?.innerHeight ??
    doc.documentElement?.clientHeight ??
    doc.body?.clientHeight ??
    0
  );
}

function getViewportWidth(doc: Document): number {
  return (
    doc.defaultView?.innerWidth ??
    doc.documentElement?.clientWidth ??
    doc.body?.clientWidth ??
    0
  );
}

function isInsideActions(target: EventTarget | null): boolean {
  return isInsideClassTarget(target, ".mineru-copy-box-actions", [
    "mineru-copy-box-actions",
  ]);
}

function setBoxActionsActive(actions: HTMLDivElement, active: boolean): void {
  actions.parentElement?.classList.toggle(ACTIVE_BOX_ACTIONS_CLASS, active);
  syncPageLayerActionsActiveState(actions);
}

function isSelectPanelOpen(actions: HTMLElement): boolean {
  return hasClassName(actions, "mineru-copy-select-panel-open");
}

function hasOpenSelectPanel(doc: Document): boolean {
  return doc.querySelectorAll(".mineru-copy-select-panel-open").length > 0;
}

function hasOpenFormulaMenu(doc: Document): boolean {
  return doc.querySelectorAll(".mineru-copy-formula-menu-open").length > 0;
}

function clearBoxActionsActive(doc: Document): void {
  for (const actions of doc.querySelectorAll(".mineru-copy-box-actions")) {
    setBoxActionsActive(actions as HTMLDivElement, false);
  }
}

function syncSelectPanelActiveState(doc: Document): void {
  const active = hasOpenSelectPanel(doc);
  for (const root of doc.querySelectorAll(".mineru-copy-overlay-root")) {
    root.classList.toggle("mineru-copy-select-panel-active", active);
  }
}

function setFormulaMenuActive(
  doc: Document,
  actions: HTMLDivElement,
  selectionOptions: ReaderOverlaySelectionOptions,
  active: boolean,
): void {
  actions.classList.toggle("mineru-copy-formula-menu-open", active);
  syncFormulaMenuActiveState(doc);
  selectionOptions.onFormulaMenuActiveChange?.(hasOpenFormulaMenu(doc));
  if (active) {
    setBoxActionsActive(actions, true);
  } else if (!isSelectPanelOpen(actions)) {
    setBoxActionsActive(actions, false);
  }
}

function syncFormulaMenuActiveState(doc: Document): void {
  const active = hasOpenFormulaMenu(doc);
  for (const root of doc.querySelectorAll(".mineru-copy-overlay-root")) {
    root.classList.toggle("mineru-copy-formula-menu-active", active);
  }
}

function syncPageLayerActionsActiveState(actions: HTMLElement): void {
  const pageLayer = findAncestorWithClass(actions, "mineru-copy-page-layer");
  if (!pageLayer) {
    return;
  }

  pageLayer.classList.toggle(
    "mineru-copy-page-layer-actions-active",
    pageLayer.querySelectorAll(".mineru-copy-box-actions-active").length > 0,
  );
}

function findAncestorWithClass(
  element: HTMLElement,
  className: string,
): HTMLElement | null {
  let current: HTMLElement | null = element;
  while (current) {
    if (hasClassName(current, className)) {
      return current;
    }
    current = current.parentElement as HTMLElement | null;
  }
  return null;
}

/** Each root owns its handlers, including a split view's second document. */
function listenForSelectPanelClose(
  doc: Document,
  selectionOptions: ReaderOverlaySelectionOptions,
): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") closeOpenSelectPanels(doc, selectionOptions);
  };
  const onMouse = (event: MouseEvent) => {
    if (!isInsideActions(event.target))
      closeOpenSelectPanels(doc, selectionOptions);
  };
  doc.addEventListener("keydown", onKey);
  doc.addEventListener("mousedown", onMouse, true);
  return () => {
    safeReaderOverlayCleanup(() => doc.removeEventListener("keydown", onKey));
    safeReaderOverlayCleanup(() =>
      doc.removeEventListener("mousedown", onMouse, true),
    );
  };
}

/** Determines whether the current box belongs to a formula category. */
export function isFormulaBox(box: NormalizedBox): boolean {
  return [
    "formula",
    "interline_equation",
    "equation_interline",
    "inline_equation",
    "equation_inline",
    "equation",
  ].includes(box.type);
}

function isTableBox(box: NormalizedBox): boolean {
  return ["table", "table_body"].includes(normalizeBoxType(box.type));
}

function hasCopyMenu(box: NormalizedBox): boolean {
  return isFormulaBox(box) || isTableBox(box);
}

/** Filters out the set of boxes that genuinely need to be rendered for the current page. */
export function getRenderablePageBoxes(
  boxes: NormalizedBox[],
): NormalizedBox[] {
  return boxes.filter((box) => !isStructuralReferenceContainerBox(box, boxes));
}

/** Determines whether a list container is merely a structural wrapper around reference boxes. */
export function isStructuralReferenceContainerBox(
  box: NormalizedBox,
  boxes: NormalizedBox[],
): boolean {
  return (
    normalizeBoxType(box.type) === "list" &&
    boxes.some(
      (candidate) =>
        candidate !== box &&
        isReferenceBoxType(candidate.type) &&
        containsBox(box, candidate),
    )
  );
}

/** Determines whether child is completely contained inside container. */
export function containsBox(
  container: NormalizedBox,
  child: NormalizedBox,
): boolean {
  if (container.page !== child.page) {
    return false;
  }

  const epsilon = 0.0001;
  const containerRight = container.bbox.x + container.bbox.width;
  const containerBottom = container.bbox.y + container.bbox.height;
  const childRight = child.bbox.x + child.bbox.width;
  const childBottom = child.bbox.y + child.bbox.height;

  return (
    child.bbox.x + epsilon >= container.bbox.x &&
    child.bbox.y + epsilon >= container.bbox.y &&
    childRight <= containerRight + epsilon &&
    childBottom <= containerBottom + epsilon
  );
}

/** Normalizes an internal box type into a reader UI display label. */
export function formatBoxTypeLabel(type: string): string {
  const normalized = normalizeBoxType(type);
  const labels: Record<string, { id: string; fallback: string }> = {
    text: { id: "reader-box-type-text", fallback: "Text" },
    paragraph: { id: "reader-box-type-text", fallback: "Text" },
    title: { id: "reader-box-type-title", fallback: "Title" },
    list: { id: "reader-box-type-list", fallback: "List" },
    table: { id: "reader-box-type-table", fallback: "Table" },
    table_body: { id: "reader-box-type-table", fallback: "Table" },
    chart: { id: "reader-box-type-chart", fallback: "Chart" },
    chart_body: { id: "reader-box-type-chart", fallback: "Chart" },
    figure: { id: "reader-box-type-image", fallback: "Image" },
    image: { id: "reader-box-type-image", fallback: "Image" },
    image_body: { id: "reader-box-type-image", fallback: "Image" },
    image_caption: {
      id: "reader-box-type-image-caption",
      fallback: "Image caption",
    },
    table_caption: {
      id: "reader-box-type-table-caption",
      fallback: "Table caption",
    },
    chart_caption: {
      id: "reader-box-type-chart-caption",
      fallback: "Chart caption",
    },
    image_footnote: {
      id: "reader-box-type-image-footnote",
      fallback: "Image footnote",
    },
    table_footnote: {
      id: "reader-box-type-table-footnote",
      fallback: "Table footnote",
    },
    chart_footnote: {
      id: "reader-box-type-chart-footnote",
      fallback: "Chart footnote",
    },
    page_header: { id: "reader-box-type-page-header", fallback: "Header" },
    header: { id: "reader-box-type-page-header", fallback: "Header" },
    page_footer: { id: "reader-box-type-page-footer", fallback: "Footer" },
    footer: { id: "reader-box-type-page-footer", fallback: "Footer" },
    page_footnote: { id: "reader-box-type-footnote", fallback: "Footnote" },
    footnote: { id: "reader-box-type-footnote", fallback: "Footnote" },
    page_number: { id: "reader-box-type-page-number", fallback: "Page number" },
    ref_text: { id: "reader-box-type-reference", fallback: "Reference" },
    reference: { id: "reader-box-type-reference", fallback: "Reference" },
    citation: { id: "reader-box-type-reference", fallback: "Reference" },
    bibliography: { id: "reader-box-type-reference", fallback: "Reference" },
    formula: { id: "reader-box-type-formula", fallback: "Formula" },
    interline_equation: { id: "reader-box-type-formula", fallback: "Formula" },
    equation_interline: { id: "reader-box-type-formula", fallback: "Formula" },
    inline_equation: { id: "reader-box-type-formula", fallback: "Formula" },
    equation_inline: { id: "reader-box-type-formula", fallback: "Formula" },
    equation: { id: "reader-box-type-formula", fallback: "Formula" },
    index: { id: "reader-box-type-index", fallback: "Index" },
    phonetic: { id: "reader-box-type-phonetic", fallback: "Phonetic" },
    code: { id: "reader-box-type-code", fallback: "Code" },
    algorithm: { id: "reader-box-type-algorithm", fallback: "Algorithm" },
    code_caption: {
      id: "reader-box-type-code-caption",
      fallback: "Code caption",
    },
    code_body: {
      id: "reader-box-type-code-body",
      fallback: "Algorithm description",
    },
    code_footnote: {
      id: "reader-box-type-code-footnote",
      fallback: "Code footnote",
    },
    aside_text: { id: "reader-box-type-aside", fallback: "Aside" },
    page_aside_text: { id: "reader-box-type-aside", fallback: "Aside" },
    unknown: { id: "reader-box-type-unknown", fallback: "Unknown" },
  };
  const label = labels[normalized];
  return label
    ? readerOverlayString(label.id as never, label.fallback)
    : normalized;
}

/** Determines whether the current type belongs to a reference category box. */
export function isReferenceBoxType(type: string): boolean {
  return ["ref_text", "reference", "citation", "bibliography"].includes(
    normalizeBoxType(type),
  );
}

/** Normalizes box type casing and whitespace for subsequent checks. */
export function normalizeBoxType(type: string): string {
  return type.trim().toLowerCase();
}

/** Groups boxes by page and maintains ascending page order. */
export function groupBoxesByPage(
  boxes: NormalizedBox[],
): Array<{ page: number; boxes: NormalizedBox[] }> {
  const pages = new Map<number, NormalizedBox[]>();
  for (const box of boxes) {
    const page = Number.isFinite(box.page) ? box.page : 1;
    const pageBoxes = pages.get(page);
    if (pageBoxes) {
      pageBoxes.push(box);
    } else {
      pages.set(page, [box]);
    }
  }
  return [...pages]
    .sort(([a], [b]) => a - b)
    .map(([page, pageBoxes]) => ({ page, boxes: pageBoxes }));
}

/** Formats a 0-1 range value as a percentage string with up to four decimal places. */
export function formatPercent(value: number): string {
  const percent = clamp01(value) * 100;
  return `${Number(percent.toFixed(4))}%`;
}

/** Clamps invalid or out-of-bounds numbers to the 0-1 interval. */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}
