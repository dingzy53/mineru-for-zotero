# PLAN: open backlog (mineru-for-zotero)

Completed plans were removed on 2026-12-02 after the Zotero 10 review branch passed CI and the Mac UAT. They're in git history: `git log -p -- PLAN.md`.

Numbers are the original finding numbers (from the 2026-11-15 testing notes), not GitHub issues.

| #   | Item                                                                                                                                                                             | Where                                  | Priority |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | -------- |
| 12  | `mineru_parse_pdf` holds the call ~46 s by default (`wait: false` exists); default to answering once queued, with the task id                                                    | `mcp/tools.ts`                         | P2       |
| 6   | Parse menu on regular items, multi-select and collections, skipping parsed PDFs                                                                                                  | `itemMenu.ts` (`isPDFAttachment` gate) | P2       |
| 18  | Item-tree column: roll the best PDF state up to the parent row                                                                                                                   | `itemTreeColumn.ts`                    | P2       |
| 19  | Result actions in menus: open Markdown, show in Parsed Results, re-parse                                                                                                         | `itemMenu.ts`                          | P2       |
| —   | Reader: Cmd-click doesn't multi-select on macOS (only Shift/Ctrl; `metaKey` unhandled)                                                                                           | `readerOverlay/`                       | P2       |
| 7   | Search normalization (see below)                                                                                                                                                 | `markdownQuery/`                       | P3       |
| 8   | Unwrap `<sup>fi</sup>`-style ligature artifacts                                                                                                                                  | `markdownParser.ts` or on write        | P3       |
| 20e | De-duplicate doubled heading text in the outline                                                                                                                                 | `markdownParser.ts`                    | P3       |
| 9   | Render Markdown in the Parsed Results preview                                                                                                                                    | `taskManager.html`                     | P3       |
| 4   | Import results from a Sync-folder export                                                                                                                                         | new                                    | P3       |
| —   | `copyBoxImageFromStorage`: `images/page_<n>_<type>_<i>.jpg` fallback, matching obsidian-mineru-view                                                                              | `readerOverlay/copy.ts`                | P3       |
| —   | Copy: a display formula "with $" uses single `$…\tag{5}$`; should be `$$…$$`                                                                                                     | `copyFormatter.ts`                     | P3       |
| —   | MCP: `mineru_collection_status` rejects a slash path like `UAT/Demo` (zotero-S2 accepts it); the key works                                                                       | `mcp/tools.ts`                         | P3       |
| —   | Upload errors repeat a prefix: "MinerU upload failed: MinerU upload request failed: …"                                                                                           | `parseManager.ts` / `mainWindow.ftl`   | P3       |
| —   | Startup: `uncaught exception: undefined` (unattributed, right after the item-tree column and notifier register); `ItemTreeColumnManager` deprecation for `defaultIn`/`disableIn` | `itemTreeColumn.ts`                    | P3       |

## 7. Search normalization

Checking a synthesis table with `mineru_search_in_paper` showed:

- inline LaTeX is stored with spaced tokens (`$M = 4 1 . 4 6 \mathrm{km}$`), so `41.46` never matches;
- `1.2%` does not find `1.2 %`, and `4,355` does not find `4355` (and vice versa);
- PDFs whose fi/fl ligatures were dropped give `signifcant`, `defned`, `Te` (for The), so `significant` finds nothing; other papers have `in<sup>fl</sup>uencing`.

Suggestion: collapse spaces between digits and around `.`/`%` inside formulas and text, ignore thousands separators, and try a ligature-dropped variant of the query (`fi`→`f`, `fl`→`f`) when there are no matches. The tool description could also tell agents to search for words rather than numbers.
