# PLAN: 2026-11-27 Zotero 10 review and backlog triage (mineru-for-zotero)

> Branch: `refactor/zotero10-review` (from `main` at `193388b`, after PR #3) · Date: 2026-11-27 · Status: **items 1–6 implemented; the in-Zotero suite passes in CI (Zotero 10.0.8). The Mac UAT (2026-12-02) found an upload blocker, now fixed; the upload checks need a Mac re-test**. Earlier plans are kept below the separator.

## Context

Baseline on Fedora (2026-11-27), all passing:

- `npm ci`, `npm run lint:check`, `npm run build`;
- `npm run test:bridge`: 11/11.

The in-Zotero suite did not run here. The agent's sandbox blocked launching the downloaded Zotero 10.0.8 binary, so the owner runs it (see Verification).

GitHub: issues are disabled and there are no open PRs. The `AGENTS.md` invariants still hold:

- `ParseManagerDependencies` DI;
- the v4 (online) / v1 (local) split;
- the window-realm `pdf.mjs` load;
- `apiEnabled` off by default.

I checked the open items from the 2026-11-15 findings against `main` with targeted greps and reads. **All of them are still open**, except #12, which is partly done: `wait: false` exists, but the default still waits. One correction to those notes: #14 says the plugin "already calls `GET /v1/tiers`", but no code does.

## Status

Proposed for this branch (P1):

- [x] 1. Local API: support MinerU ≥ 4.1 (`/v1/tasks`) (#13)
- [x] 2. Local API: offer only the tiers the server lists (#14)
- [x] 3. Settings: Test button for the selected API type (#5, owner request)
- [x] 4. Upload: timeout, progress and debug logging (#10, #11)
- [x] 5. CI: pin the Zotero release the tests run against
- [x] 6. Dependencies: scaffold 0.8 → 0.9, `zotero-types` beta → 4.1.3

Proposed for a follow-up branch (P2 and P3): see the backlog table at the end.

---

## 1. Local API: support MinerU ≥ 4.1 (`/v1/tasks`) (#13)

**Problem:** the README's local setup (`mineru-kit api-server …`) installs the current MinerU, which was 4.2.3 on PyPI on 2026-11-27. The local client `mineruClient/v1.ts` calls `POST /v1/uploads`, `/v1/uploads/{id}/complete` and `/v1/parse/jobs` (lines 132, 173, 204, 308). Only MinerU 4.0.x has those routes, so every local parse on 4.1+ fails with 404.

**The 4.2.3 API**, read from the wheel (`mineru/tasks/http.py`, `contracts.py`, `task_types.py`, `parser/api_server.py`):

| Step   | Request                                                                                                                                                                                                                                               | Notes                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Health | `GET /v1/health` → `{ version, features: { task_output_formats, sources: ["upload","url"] }, runtime }`                                                                                                                                               | 4.0 has `features.output_formats` and a `local` source instead.                                                                  |
| Tiers  | `GET /v1/tiers` → `{ data: [TierInfo…] }`                                                                                                                                                                                                             |                                                                                                                                  |
| Create | `POST /v1/tasks`, JSON only: `{ files: [{ file_name, bytes, sha256sum?, page_range? }], tier?, ocr_mode?, page_range?, output_formats: ["default"] }` → 202 `{ task_id, status, files: [{ file_id, status, upload: { url, headers, expires_at } }] }` | `extra="forbid"`: unknown fields are rejected.                                                                                   |
| Upload | `PUT upload.url` with `upload.headers` (`Content-Type: application/octet-stream`)                                                                                                                                                                     | One link per file. The file starts once it arrives.                                                                              |
| Poll   | `GET /v1/tasks/{task_id}` → `status` ∈ `waiting-file`/`pending`/`running`/`completed`/`partial`/`failed`/`canceled`, plus `files[].result_url` and `files[].error {code,message,param}`                                                               |                                                                                                                                  |
| Result | `GET /v1/files/{file_id}/content`                                                                                                                                                                                                                     | A zip with `markdown.md`, `middle_json.json`, `structured_content.json`, `images/…`. The zip reader already handles these names. |
| Cancel | `POST /v1/tasks/{task_id}/cancel`                                                                                                                                                                                                                     | Wire it to Stop in the Task Manager.                                                                                             |

**Fix:**

- In `v1.ts`, pick the protocol from `/v1/health`. Checked in the wheels:
  - 4.1.0 and 4.2.3 have `features.task_output_formats` and serve `/v1/tasks`;
  - 4.0.12 has `features.output_formats` and serves `/v1/uploads` and `/v1/parse/jobs`.
  - So: `task_output_formats` present → tasks API; otherwise → the 4.0 jobs API, unchanged.
  - Keep the detection in one function that takes the health JSON, so it can be tested on its own.
- Create sends `bytes` (required when there is no `url`) and `sha256sum`; the client already computes `sha256Hex`. The contract forbids unknown fields, so don't send 4.0's `source`.
- **Chunked PDFs:** each file entry in a task gets its own upload link, and 4.1+ has no `local` source. One task per chunk would therefore upload the whole PDF once per chunk. 4.0 uploads once and reuses `cachedFileID`. Proposed: put all chunks of one PDF in one task, as N file entries with their own `page_range`. That is still N uploads of the same bytes, because 4.1+ has no shared file id. Confirm whether the server deduplicates by `sha256sum` before choosing.
- **Resume after the link expires:** a task left in `waiting-file` keeps its upload link only until `expires_at` (`TASK_UPLOAD_TTL` = 3600 s). Resume after that must create a new task instead of reconnecting. This is a new case for the "create and upload never retry" invariant. Allow it only on an explicit Resume, never in an automatic retry loop. Local parsing has no quota, but it does repeat the work.
- Reuse what exists:
  - `requestJson`, `extractJsonError` and `describeMinerUFailure`, so errors keep the code MinerU returned;
  - the same-origin Bearer rule for upload URLs;
  - page-range chunking (`files[].page_range`);
  - the resume and reconnect rules: retry only idempotent GETs; never retry create or upload.
- Map the task statuses onto the existing `pollTask` result. `partial` counts as failed for a single-file task.

**Tests:** extend `test/mineruClient.test.ts` with stub responses copied from the 4.2.3 contracts:

- happy path;
- page-range chunk;
- per-file error;
- `canceled`;
- the 4.0 detection fallback.

**Docs:** update the "V1 Parsing Flow (local)" section of `AGENTS.md` with both protocols. In the README local setup: Say that 4.0.x and 4.1+ both work. Mention `MINERU_DEVICE_MODE=cpu` for the macOS 14 MPS crash (#20). Drop the pinned 4.0.12 workaround (#20f).

## 2. Local API: offer only the tiers the server lists (#14)

**Problem:** `preferenceScript.ts:223` always offers `flash, basic, standard, advanced`. MinerU 4.0.x rejects `advanced`.

**Fix:**

- Read `GET /v1/tiers` once per client.
- If the configured tier isn't listed, fail before upload with a clear message that names the tiers the server offers. Don't silently downgrade, because the user chose the tier.
- Settings: the Test button (item 3) shows the server's tiers.

## 3. Settings: Test button for the selected API type (#5)

Owner request, 2026-11-15. Put it next to the token and the local URL, and show the result inline, like zotero-S2.

- **Local:** `GET <url>/v1/health`, then `/v1/tiers`. Report one of:
  - "reachable, MinerU <version>, tiers …";
  - "connection refused at <url>";
  - "unsupported server".
- **Online:** an authenticated v4 request that spends no quota. Report "OK", "invalid token" (gateway `A0202` / 401) or the HTTP error.
  - **Before coding:** check the v4 docs for a read-only endpoint. A `GET /v4/extract-results/batch/<nonexistent id>` that answers "not found" with a valid token and 401 without one would do.
  - If no such request exists, test the local API only and say so in settings.

Strings go in `preferences.ftl`. Tests go in `test/preferenceScript.test.ts`, with a stub client.

## 4. Upload: timeout, progress and debug logging (#10, #11)

**Problem:** `xhrUploadBinary` (`mineruClient/http.ts:85`) has no `timeout`, `ontimeout` or `upload.onprogress`. A stalled upload hangs forever, and the "Online API timeout" covers polling only. The v4 upload tries `fetch` first (`v4.ts:94-111`), which has no progress either.

**Fix:**

- Give every upload path an upload timeout, scaled to the file size with a floor. Use `AbortController` for `fetch` and `xhr.timeout` for XHR. On timeout, raise a clear "upload timed out" error, so Resume can retry the upload.
- Report XHR `upload.onprogress` to the task detail as "Uploading… N%".
- Log upload start, end, size, status and duration with `Zotero.debug`. Never log the pre-signed URL's query string.
- Settings text: say what each timeout covers.

---

## 5. CI: pin the Zotero release the tests run against

**Problem:** the `test` job runs `npm run test` with no `ZOTERO_PLUGIN_ZOTERO_BIN_PATH`, so scaffold downloads Zotero's **beta** channel (zotero-S2 `AGENTS.md`, "toolchain gotchas"). A beta regression would turn this repo's CI red with no change here.

**Fix:** install a pinned release tarball the way zotero-S2's `ci.yml` does. Use `ZOTERO_VERSION` set to the latest 10.0.x and set `ZOTERO_PLUGIN_ZOTERO_BIN_PATH`. Keep the `pretest` scripts.

## 6. Dependencies

`npm outdated`:

- `zotero-plugin-scaffold` 0.8.2 (0.9.4 available);
- `zotero-types` 4.1.0-beta.4 (4.1.3 available);
- `prettier` 3.7.4 → 3.10.1;
- `@zotero-plugin/eslint-config` 0.6.7 → 0.6.10.

**Fix:** move to the versions zotero-S2 uses: `^0.9.x` scaffold, `^4.1.3` types.

- Rebuild, so the generated `typings/*.d.ts` files may change.
- Fix any new type errors with `@ts-expect-error` only where `zotero-types` is wrong.
- Check that scaffold 0.9 still honors the test port 23124 and `fix-test-profile.mjs`.
- Separate commit, so it can be reverted alone.

---

## Backlog for a follow-up branch (all still open on `main`)

| #   | Item                                                                                                                          | Where                                            | Priority |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------- |
| 12  | `mineru_parse_pdf` holds the call ~46 s by default (`wait: false` exists); default to answering once queued, with the task id | `mcp/tools.ts`                                   | P2       |
| 6   | Parse menu on regular items, multi-select and collections, skipping parsed PDFs                                               | `itemMenu.ts` (`isPDFAttachment` gate, line 128) | P2       |
| 18  | Item-tree column: roll the best PDF state up to the parent row                                                                | `itemTreeColumn.ts`                              | P2       |
| 19  | Result actions in menus: open Markdown, show in Parsed Results, re-parse                                                      | `itemMenu.ts`                                    | P2       |
| 7   | Search normalization: digits and formula spacing, thousands separators, ligature-dropped variants                             | `markdownQuery/`                                 | P3       |
| 8   | Unwrap `<sup>fi</sup>`-style ligature artifacts                                                                               | `markdownParser.ts` or on write                  | P3       |
| 20e | De-duplicate doubled heading text in the outline                                                                              | `markdownParser.ts`                              | P3       |
| 9   | Render Markdown in the Parsed Results preview                                                                                 | `taskManager.html`                               | P3       |
| 4   | Import results from a Sync-folder export                                                                                      | new                                              | P3       |
| —   | `copyBoxImageFromStorage`: `images/page_<n>_<type>_<i>.jpg` fallback (open question from the 2026-11-20 plan)                 | `readerOverlay/copy.ts`                          | P3       |

## Implementation notes (2026-11-27)

- **Item 1, chunks:** one task per chunk, as before. MinerU 4.1+ reuses bytes it already holds for a `sha256sum` and then returns no upload link (`TaskStore.create` → `find_upload`, checked in the 4.2.3 wheel). An uploaded file is registered under its hash (`retain_upload` → `register_source_file`) and kept for the server's retention period. Chunks run one after another, so chunks after the first don't upload again while the server keeps the first one. The client hashes the PDF once.
- **Item 1, health:** only a successful `/v1/health` answer is cached. A 503 during model loading is reported, not guessed; guessing would pick the 4.0 API and turn a valid 4.2 task into a "lost" 404.
- **Item 1, expired upload links:** they can't strand a task. `submitPdf()` returns a task ID only after its upload finished; a failed upload cancels the task, so Resume creates a new one. Remote cancel on Stop is not wired up; that was out of scope for the client interface.
- **Item 3:** the v4 docs (mineru.net/apiManage/docs, /doc/docs) list no zero-quota call that checks a token. Per decision 3, Test covers the local API only, and a note under the token says why.
- **Item 4, still open:** online uploads show no progress, because the first v4 transport is privileged `fetch`. Only their time limit is new.
- **Item 4:** limits are `uploadTimeoutMs(bytes)` (at least 30 min, 4 KiB/s) until the first progress event, then 3 min without progress. XHR reports progress; `fetch` and `Zotero.HTTP` can only be aborted.
- **Item 6:** the new lint config flagged six spots (missing `cause`, unread assignments); they are fixed in the same commit.
- **Tests:** new tests in `test/mineruClient.test.ts`, `test/upload.test.ts` and `test/preferenceScript.test.ts`.
  - The first two pass in plain Node (esbuild + mocha).
  - So does the new Test-button case.
  - The in-Zotero suite didn't run here: the sandbox blocks the downloaded Zotero binary.

## Decisions (owner, 2026-11-27)

1. **Scope:** P1 items 1–6 on this branch; the backlog goes on a later one.
2. **Item 2:** an unlisted tier fails before upload with a clear message. No silent fallback.
3. **Item 3:** if v4 has no quota-free authenticated request, the Test button covers the local API only, and settings says why.

## Verification

- After each commit: `npm run lint:check && npm run build && npm run test:bridge`.
- In-Zotero suite (owner, here on the official tarball or on the Mac):
  `ZOTERO_PLUGIN_ZOTERO_BIN_PATH=<tarball>/zotero npm test -- --no-watch --exit-on-finish`.
  `pretest` only writes `.scaffold/test/profile/user.js` (port 23124) and seeds `.scaffold/cache/chai.js` inside the repo.
- Mac UAT (handover Prompt 2):
  - a local parse on MinerU 4.2.x and on 4.0.x;
  - Test button for both API types;
  - a stalled-upload timeout, by throttling or cutting the network mid-upload.
- The real profile keeps port 23119.

## Mac UAT (2026-12-02, Zotero 10.0.9, macOS 14 arm64)

Passed: Test button (4.2.3, 4.0.12, server down, online note), tier check before upload, Task Manager (existing result, Stop keeps resume data), sync folder, reader overlay and copy, MCP over HTTP and the bridge (including Zotero quit), main-window close/reopen ×3.

**Blocker, fixed:** every upload failed with `AbortController is not defined`, on local 4.2.3, local 4.0.12 and online. Zotero's plugin sandbox (`xpcom/plugins.js`) has `fetch` and `XMLHttpRequest` but no `AbortController`. The tests run in a window, so CI passed.

- `mineruClient/abort.ts` takes the constructor from a window: the hidden window first on macOS, the main window first elsewhere. Without either, the upload runs without a signal and the time limit still ends it.
- A startup test checks this in the real plugin sandbox. A lint rule bans `new AbortController()` and other window-only globals in `src`.
- `requestOk` no longer wraps a `ReferenceError` as status 0, which the local API reported as "Cannot reach the local MinerU server".
- The task card showed `MinerUUnsupportedTierError: …`; it now shows the localized tier message.

**Still to re-test on the Mac:** a local parse through the real upload on 4.2.x and 4.0.x (not `--allow-local-source`), one online parse, and the stalled-upload timeout. The 503 warm-up path wasn't reached (neither server answered 503); unit tests cover it.

**Backlog from the UAT** (not regressions from this branch):

- Reader: Cmd-click doesn't multi-select on macOS (only Shift/Ctrl; `metaKey` unhandled).
- Copy: a display formula "with $" uses single `$…\tag{5}$`; should be `$$…$$`.
- MCP: `mineru_collection_status` rejects a slash path like `UAT/Demo` (zotero-S2 accepts it); the key works.
- Startup: `uncaught exception: undefined` once or twice, unattributed, just after the item-tree column and notifier register; and `ItemTreeColumnManager` deprecation warnings for `defaultIn`/`disableIn`.

## Commits

One per item, in order. Run `npx prettier --write PLAN.md` before the plan commit.

---

# PLAN: 2026-11-20 test report fixes (legacy base64 images, attachment-key parent title, reader Esc)

> Branch: `fix/legacy-base64-images` (from `main` at `8f927e2`, tag `v0.12.0`) · Date: 2026-11-20 · Status: Steps 1–4 implemented on this branch, one commit each. Still open: the in-Zotero checks under Verification (the unit tests run only inside Zotero via `npm test`) and the open question below.
>
> Earlier plans and deferred testing notes (including why `strict_max_version` is kept at `"10.*"`) are preserved below the separator.

## Context

In the 2026-11-20 hands-on test report on macOS 14 (Zotero 10.0.9):

- Zotero's built-in auto-updater updated `0.11.0` → `0.12.0` cleanly and reinstalled the stdio bridge; the MinerU column/tag, "Use existing / Reparse" dialog, reader overlay boxes/copy, Task Manager, all 11 MCP tools, and HTTP 401/403 checks **passed**.
- Three issues were reported:
  1. **Old stored results still contain inline base64 images:** 4 of 53 stored `content.md` files (e.g. `1-GGMIDBGT/content.md`, 420 KB) still have `data:image/...;base64,...`, so **Task Manager → Parsed Results → Preview** shows a wall of base64 (while the MCP tools strip it).
  2. **Minor:** `mineru_read_markdown` called with an attachment key titles the result with the PDF attachment's title (`"Si et al. - 2010 - …"`) instead of the parent item's title.
  3. **Minor:** the reader's mode popover doesn't close on `Esc`.

---

## 1. Old stored `content.md` files still contain inline `data:image/...;base64` images

### Symptom

For results parsed by a local MinerU 4.0.x server before `0.12.0` (4 of 53 items on the test machine), `content.md` on disk still embeds `![](data:image/...;base64,...)`.

- **Task Manager → Parsed Results → Preview** (`addon/content/taskManager.html:1964-1968`) displays raw `content.md`, producing a 420 KB wall of base64.
- **Reader → Copy Full Markdown** (`src/modules/readerOverlay/copy.ts:22`) copies raw `storage.readPreferredMarkdown(attachment)` with the base64 wall.
- **Agent Sync folder** (`src/modules/agentSync.ts:101-133`) copies the un-migrated `content.md` into `<syncFolder>/`.
- Only the MCP tools (`src/modules/mcp/tools.ts:284, 322, 361, 442`) and `countWords` (`src/modules/markdownQuery/queryService.ts:717`) call `stripInlineDataImages()`.

### Cause (verified in `src/modules/storage.ts:163-172, 224-250, 427-437`)

In `0.12.0`, `extractInlineImages(input.markdown, input.images ?? [])` (`src/modules/inlineImages.ts:77-138`) was wired only into `storage.writeResult()` (`src/modules/storage.ts:225`) and `stripInlineDataImages()` into `storage.writeLiteResult()` (`src/modules/storage.ts:275`).
Results already on disk under `<storageRoot>/attachments/<libraryID>-<key>/content.md` (and `lite-content.md`) are read directly by `readReadyMarkdown()` (`src/modules/storage.ts:436`) without migration or stripping.

### Fix

1. **Lazy, idempotent on-read migration in `storage.ts` (`readReadyMarkdown` and `readReadyLiteMarkdown`):**
   - Just like `storage.readBoxes()` (`src/modules/storage.ts:195-210`) already self-heals stale `boxes.normalized.json` on first read and writes the repaired file back on a best-effort basis:
   - In `readReadyMarkdown(root, ref)` (`src/modules/storage.ts:427-437`):
     - Read `const raw = await readText(joinPath(dir, CONTENT_FILE))`.
     - Fast check: `if (!/data:image\//i.test(raw)) return raw;` (zero overhead for the 49/53 already-clean results!).
     - When `data:image/` is present, read existing files in `joinPath(dir, IMAGES_DIR)` (if any) into `existingImages: MinerUImageFile[]`, run `const normalized = extractInlineImages(raw, existingImages)`, write any newly decoded `inline-N.<ext>` images to `joinPath(dir, IMAGES_DIR)` and write `normalized.markdown` back to `joinPath(dir, CONTENT_FILE)` (best-effort `try/catch`), then return `stripInlineDataImages(normalized.markdown)`.
   - In `readReadyLiteMarkdown(root, ref)` (`src/modules/storage.ts:498-507`):
     - If `/data:image\//i.test(raw)`, run `const cleaned = stripInlineDataImages(raw)`, write it back to `LITE_CONTENT_FILE` (best-effort), and return `cleaned`.

2. **Batch migration during `scanAllResults()` / "Scan & Clean Orphans" (`src/modules/resultsManager.ts:79-166`):**
   - In `scanAllResults()` (which already runs when opening the **Task Manager → Parsed Results** tab or clicking **Refresh** / **Scan & Clean Orphans**), or inside a helper called by `scanAllResults()`, touch `storage.readPreferredMarkdown(ref)` (or a dedicated `storage.migrateInlineImagesIfNeeded(ref)`) before computing `sizeBytes = await deps.storage.getAttachmentDirSize(ref)` and `readResultContentFlags(ref)`.
   - Consequence: opening **Task Manager → Parsed Results** (or clicking **Refresh** / **Scan & Clean Orphans**) automatically migrates all 4 legacy `content.md` files on disk, updates their `hasImages` badge and disk size, and ensures **Preview**, **Copy Full Markdown**, **Sync to Agent Folder**, and direct file reads of `content.md` by subagents never see base64 walls again!

---

## 2. `mineru_read_markdown` with an attachment key uses the attachment title instead of the parent item title

### Symptom

Calling `mineru_read_markdown` (or `mineru_get_outline`, `mineru_read_section`, `mineru_search_in_paper`, `mineru_locate_in_pdf`) with `key` set to a child PDF attachment's key (e.g. from `mineru_collection_status`) formats the paper header with the attachment's display title (`"Si et al. - 2010 - ….pdf"`) and omits the parent item's authors, year, DOI, citekey, and BibTeX.

### Cause (verified in `src/modules/markdownQuery/attachmentResolver.ts:27-37`)

```ts
const item = await input.items.getByLibraryAndKeyAsync(
  input.libraryID,
  input.key,
);
if (!item) {
  throw new MarkdownQueryError("item-not-found", 404, "Item was not found");
}

if (item.isPDFAttachment()) {
  return { item, attachment: item };
}
```

When `input.key` is a PDF attachment, `resolveAttachment` returns `{ item, attachment: item }` even when `item.parentItemID` is set!
Then `queryService.ts:596` calls `summarizeItem(resolved.item)`, which summarizes the attachment object (`type: "attachment"`, `title: item.getDisplayTitle()`) instead of its parent regular item.

### Fix

In `resolveAttachment()` (`src/modules/markdownQuery/attachmentResolver.ts:35-37`):

```ts
if (item.isPDFAttachment()) {
  if (item.parentItemID) {
    const [parent] = await input.items.getAsync([item.parentItemID]);
    if (parent && parent.isRegularItem()) {
      return { item: parent, attachment: item };
    }
  }
  return { item, attachment: item };
}
```

- If the PDF attachment has a parent regular item, `resolved.item` becomes that parent item while `resolved.attachment` remains the requested PDF attachment.
- If it is a standalone PDF attachment (no `parentItemID`), `resolved.item` remains `item` as before.

---

## 3. Reader's mode popover doesn't close on `Esc`

### Symptom

In Zotero's PDF reader, clicking the MinerU toolbar icon opens the mode popover (`All` / `Hover` / `Off`, selection count, copy/clear buttons), and pressing `Escape` does not close it (only clicking outside or clicking the toolbar icon again closes it).

### Cause (verified in `src/modules/readerToolbar/binding.ts:122-172`)

`ensureButtonBinding()` registers outside-click listeners:

```ts
doc.addEventListener("pointerdown", onDocumentPointerDown, true);
win.document.addEventListener("pointerdown", onMainWindowPointerDown, true);
```

but never registers a `keydown` listener for `event.key === "Escape"` on `doc` or `win.document`!

### Fix

In `ensureButtonBinding()` (`src/modules/readerToolbar/binding.ts:122-172`):

- Add `onKeyDown`:
  ```ts
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && menuState.isOpen()) {
      event.preventDefault();
      event.stopPropagation();
      menuState.close();
      sync();
    }
  };
  ```
- Register `doc.addEventListener("keydown", onKeyDown, true)` and `win.document.addEventListener("keydown", onKeyDown, true)` (and remove both in `cleanup()`).

---

## Order of work

1. Done: `Migrate inline base64 images in legacy stored content.md files on read and scan` (`src/modules/storage.ts`, `src/modules/resultsManager.ts`, `test/storage.test.ts`, `test/resultsManager.test.ts`).
2. Done: `Resolve the parent item when an MCP tool is called with a child attachment key` (`src/modules/markdownQuery/attachmentResolver.ts`, `test/attachmentResolver.test.ts`; the end-to-end test went into `test/markdownQueryService.test.ts`, since `mcpTools` tests stub the query service).
3. Done: `Close the reader toolbar popover on Escape` (`src/modules/readerToolbar/binding.ts`, `test/readerToolbar.test.ts`).
4. Done: `npx prettier --write .`, `npm run lint:check` and `npm run build` pass.

Implementation notes:

- Storage adds `migrateInlineImages(ref)`, which reads the ready precise and lite Markdown (reading migrates). `scanAllResults()` calls it for every ready result before `getAttachmentDirSize()` and `readResultContentFlags()`.
- A failed write-back leaves `content.md` unchanged and returns the original Markdown with inline images stripped, so no link points at a missing file.
- Inline formats `extractInlineImages()` does not decode (for example SVG) stay in `content.md` and are stripped on every read; such a file is re-checked on each read.

## Verification

- `npm run build`, `npm run lint:check`, `npx prettier --check .`.
- Pure unit tests for storage on-read migration, `attachmentResolver` parent lookup, and reader toolbar `Escape` key handling.
- In Zotero 10.0.9 on macOS: open **Task Manager → Parsed Results**, click **Preview** on `1-GGMIDBGT` → base64 is externalized into `images/inline-*.jpg` (or matched to existing `images/page_*`) and Preview shows clean Markdown; call `mineru_read_markdown` with an attachment key → header shows the parent paper title; press `Esc` with the reader mode popover open → popover closes.

## Open questions for the owner

1. Should we also add the `images/page_${page - 1}_${type}_${sourceIndex}.jpg` fallback to `copyBoxImageFromStorage` in `src/modules/readerOverlay/copy.ts` (matching the fix planned for `obsidian-mineru-view`)?

---

# PLAN: replace the companion skill with an MCP server

> Branch `feat/mcp-server`, from `fix/agent-usage-findings`. Written 2026-11-14. Steps 0 to 6 are implemented, one commit each, plus review fixes (pagination header budget, strict HTML tag matching, non-interactive parse pre-flight handling, bridge hardening, and tests). Still open: the real-client and bridge-by-hand checks under Verification, and the owner's steps there (release, run the command from settings, delete the installed skill copies).
>
> This replaces the "fix what agents ran into when reading parsed papers" plan, which is implemented in `dd6b016`…`53bf371` (see git history for its text).

## Context

Agents reach parsed papers today through a skill (`mineru-for-zotero-cli/SKILL.md`) that teaches them to run a Node CLI against the plugin's REST API. The transcript review behind the previous plan showed why that is fragile: the skill is a hand-installed copy that goes stale, agents often never load it (and read `~/Zotero/mineru-copy/` or `zotero.sqlite` instead), and every fix needs two things updated on the user's machine.

zotero-S2 (`../zotero-S2`) solves the same problem differently: the plugin itself serves MCP on Zotero's local HTTP server, so the tools ship with the plugin, are listed to the agent at session start, and update with the plugin. This plan does the same here.

Decisions already made by the owner:

- **Scope:** delete the skill, the CLI, their tests and the installer. Keep the REST endpoints under `/mineru-for-zotero/*` unchanged for curl and scripts.
- **Access:** bearer token like zotero-S2, server on by default, requests with an `Origin` header rejected. The REST API keeps its own no-token `apiEnabled` switch.

Outcome: one `claude mcp add …` command copied from the settings pane gives any MCP client 11 `mineru_*` tools; nothing else is installed by hand.

## What the Zotero docs and source say (checked 2026-11-14)

Sources: [Zotero 10 for Developers](https://www.zotero.org/support/dev/zotero_10_for_developers), [Zotero 11 for Developers](https://www.zotero.org/support/dev/zotero_11_for_developers), [Local API](https://www.zotero.org/support/dev/web_api/v3/local_api), and `chrome/content/zotero/xpcom/server/server.js` on `main`.

| Fact                                                                                                                                                                                                                                                                                  | Consequence for this plan                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zotero 10 rejects any request whose `Host` is not `localhost`, `127.0.0.1` or `[::1]` (400).                                                                                                                                                                                          | Generated commands use `http://127.0.0.1:<port>`. No code needed; it replaces the DNS-rebinding argument in `apiEndpoint.ts`.                                                                                 |
| Zotero 10 silently drops requests with `User-Agent: Mozilla/…` or any `Origin`, for every content type, unless the endpoint sets `allowRequestsFromUnsafeWebContent = true` or the client sends `Zotero-Allowed-Request`. In Zotero 9 this applied only to CORS-simple content types. | Set the flag and reject `Origin` ourselves with a readable 403, as zotero-S2 does. Behaviour is then the same on 9 and 10, and an MCP client with a browser-like user agent is not dropped without an answer. |
| A one-argument `init(req)` gets `{method, pathname, pathParams, searchParams, headers, data}` and returns `[status, headersObject, body]`. Header names are lower-cased; `application/json` bodies arrive parsed.                                                                     | Same endpoint shape as zotero-S2 and as this repo's `apiEndpoint.ts`.                                                                                                                                         |
| `supportedDataTypes` is compared with the Content-Type before `;`, case-sensitively. POST needs `Content-Length`.                                                                                                                                                                     | `supportedDataTypes = ["application/json"]`.                                                                                                                                                                  |
| `Zotero.Server.responseCodes` lacks 202, 401 and 405; an unknown code is sent as `HTTP/1.0 401 undefined`.                                                                                                                                                                            | Add the three reason phrases at registration (`??=`).                                                                                                                                                         |
| Responses are one buffered `HTTP/1.0` message. No chunking, no SSE.                                                                                                                                                                                                                   | Streamable HTTP with JSON responses only; `GET` answers 405. Long work (a parse) must return within a time budget.                                                                                            |
| Header values are RFC 2047-decoded.                                                                                                                                                                                                                                                   | The MCP `=?base64?…?=` form of `Mcp-Name` does not match that pattern and still arrives raw.                                                                                                                  |
| Zotero 10 uses the same Firefox 140 base as Zotero 9.                                                                                                                                                                                                                                 | The server code needs nothing version-specific; keep `strict_min_version` 9.0.                                                                                                                                |
| Zotero 11 (dev builds only, Firefox 153) lists no server change and says not to declare compatibility yet.                                                                                                                                                                            | Keep `strict_max_version: "10.*"`. Keep the MCP modules free of XUL and sandbox tricks so 11 needs no rework.                                                                                                 |
| Zotero's own local API (`/api/`) now supports writes behind a per-app key. No official MCP server or tool API exists.                                                                                                                                                                 | Nothing to build on; custom endpoints stay the way to do this.                                                                                                                                                |

## Design

### Endpoint and protocol

- `POST /mineru-for-zotero/mcp`, registered next to the existing paths.
- Dispatcher copied from `../zotero-S2/src/mcp/server.ts` (commit `c5370a1`): stateless 2026-07-28 requests and the `initialize`-based 2025-03-26 … 2025-11-25 revisions, no session id, notifications → 202, `GET`/`DELETE` → 405. Before copying, check modelcontextprotocol.io for a revision newer than 2026-07-28 and add it to the version list if there is one.
- One change to the copy: a tool returns **text**, not a JSON value. Parsed papers are Markdown, and JSON-escaping them wastes tokens and reads badly. `tools/call` answers `content: [{ type: "text", text }]` with no `structuredContent`.
- `serverInfo` carries `name`, `version` and `buildTime` (new `src/utils/build.ts`, same as zotero-S2; `buildTime` is already defined in `zotero-plugin.config.ts`).

### Access control (`checkAccess`, before every request)

1. `mcpEnabled` pref off → 503.
2. `Origin` header present → 403.
3. `Authorization: Bearer <mcpToken>` missing or wrong (constant-time compare) → 401 with `WWW-Authenticate: Bearer`.

New prefs in `addon/prefs.js`: `mcpEnabled` (default `true`) and `mcpToken` (default `""`, generated at startup by `ensureToken()` from `crypto.getRandomValues`).

### Tools

All in one list (`TOOLS`); adding a tool is appending a `ToolDef`. Names are `snake_case` with a `mineru_` prefix. Every tool takes an optional `library_id` (except `mineru_list_tasks`). Each handler calls the existing `MarkdownQueryService` (`src/modules/markdownQuery/queryService.ts`); no second query path.

| Tool                       | Replaces CLI                      | Service call                     | Notes                                                                                                                                                                 |
| -------------------------- | --------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mineru_list_collections`  | `libraries`, `collections`        | `getLibraries`, `getCollections` | Libraries plus the collection tree as `A/B/C` paths with keys.                                                                                                        |
| `mineru_list_tags`         | `tags`                            | `getTags`                        | `limit` default 100.                                                                                                                                                  |
| `mineru_collection_status` | `status`                          | `getCollectionStatus`            | One line per item, grouped parsed / not parsed / no PDF.                                                                                                              |
| `mineru_search_items`      | `search`                          | `searchByTitle`                  | Same filters; `limit` default 20, max 100.                                                                                                                            |
| `mineru_get_outline`       | `markdown --granularity headings` | `queryMarkdown`                  | Heading paths, parse mode, word count, path of the stored Markdown file.                                                                                              |
| `mineru_read_section`      | `… section`                       | `queryMarkdown`                  | `section_path` is an array copied from the outline; `include_subsections`.                                                                                            |
| `mineru_search_in_paper`   | `… search`                        | `queryMarkdown`                  | `query`, `context_paragraphs` (0–5), `max_matches` (default 20).                                                                                                      |
| `mineru_locate_in_pdf`     | `… locate`                        | `queryMarkdown`                  | Physical page numbers; precise results only.                                                                                                                          |
| `mineru_read_markdown`     | `… full`, `--output`              | `queryMarkdown`                  | Paged: `offset`, `max_chars` (default 40 000, max 80 000), cut at a paragraph boundary, answers `next_offset`. Also returns the file path, which replaces `--output`. |
| `mineru_parse_pdf`         | `parse [--force] [--wait]`        | `triggerParse`, `getTasks`       | `wait` default true: polls the task until done or the call's deadline, then answers the task state.                                                                   |
| `mineru_list_tasks`        | `tasks`                           | `getTasks`                       |                                                                                                                                                                       |

Details:

- **`plain` argument** on the three Markdown reading tools (`mineru_read_section`, `mineru_search_in_paper`, `mineru_read_markdown`) strips inline tags (`<sub>`, `<sup>`, …). Default false, because `10<sup>3</sup>` → `103` changes meaning. The strip moves from the CLI into `markdownParser.ts` as `stripInlineTags()` next to the existing `INLINE_HTML_TAG`.
- **Output cap:** any tool result longer than 80 000 characters is cut with a closing line that says so and how to narrow the request. MCP clients reject or truncate large results on their own otherwise.
- **Time budget:** `TOOL_BUDGET_MS = 50_000` in `runTool.ts`, below the ~60 s at which MCP clients give up (zotero-S2 finding 3). Only `mineru_parse_pdf` waits; at the deadline it answers `running` and points to `mineru_list_tasks`.
- **Errors:** `runTool()` never throws. A `MarkdownQueryError` becomes an `isError` result with its message plus the next step (the hint table now in the CLI's `hintForError()`); `ambiguous-attachment` lists the candidate keys. Anything else is a bug and also goes to `Zotero.logError`.
- **Annotations:** reading tools `readOnlyHint: true, openWorldHint: false`. `mineru_parse_pdf` is `readOnlyHint: false`, `destructiveHint: true` (with `force` it replaces a result, and every parse spends quota), `openWorldHint: true`.
- **File path:** new `getPreferredMarkdownPath(ref)` on the storage adapter (`content.md`, or `lite-content.md` for lite-only), exposed through `PreferredMarkdownReader`.
- **Server `instructions`:** when to use the server ("parsed in Zotero", MinerU, read/summarize/cite a paper or collection in Zotero), the reading order (status → outline → section or search → full text only if needed), "do not read `mineru-copy/` or `zotero.sqlite`", the quota rule for parsing (ask before parsing more than a few), and that item keys from zotero-S2's tools work here.

### Stdio bridge

HTTP MCP clients connect once at session start; if Zotero is not running then, the tools are missing for the whole session (zotero-S2 finding 2; it happened in this very session to `zotero-s2`). The bridge is a zero-dependency Node script the client starts itself. It forwards each JSON-RPC line to the HTTP endpoint and, while Zotero is down, answers the handshake and `tools/list` from a saved copy and tool calls with "start Zotero and retry".

- Copy `../zotero-S2/addon/content/bridge/zotero-s2-mcp.mjs` to `addon/content/bridge/mineru-for-zotero-mcp.mjs`; rename the env vars (`MINERU_ZOTERO_TOKEN`, `MINERU_ZOTERO_URL`, `MINERU_ZOTERO_CACHE`), default URL, cache folder and message texts.
- At startup `installBridge()` writes it to `<Zotero data dir>/mineru-mcp/mineru-for-zotero-mcp.mjs` unless that copy is current. Build the path with `joinNativePath()` (repo rule for Windows).
- The file must not contain `__name__`-style tokens: scaffold substitutes them in assets.

### Settings pane

New section "MCP server (for AI agents)" above "Local Query API": enable checkbox, read-only endpoint URL, token (password field, **Copy**, **Regenerate**), and two read-only commands with **Copy**:

```
claude mcp add --transport http mineru-for-zotero http://127.0.0.1:23119/mineru-for-zotero/mcp --header "Authorization: Bearer <token>"
claude mcp add mineru-for-zotero -e MINERU_ZOTERO_TOKEN=<token> -- node "<data dir>/mineru-mcp/mineru-for-zotero-mcp.mjs"
```

The stdio one is labelled as the recommended one. Strings go in `addon/locale/en-US/preferences.ftl`; a build regenerates `typings/i10n.d.ts` and `typings/prefs.d.ts`.

## Files

New (all under this repo):

| File                                             | Content                                                                                                     | Source                                                                                                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/modules/mcp/errors.ts`                      | `ToolError`, `errorMessage`                                                                                 | copy of zotero-S2                                                                                                                                                                                                |
| `src/modules/mcp/schema.ts`                      | `JSONSchema`, `prepareArgs()`                                                                               | copy of zotero-S2                                                                                                                                                                                                |
| `src/modules/mcp/server.ts`                      | `createMcpHandler()`                                                                                        | copy, text results                                                                                                                                                                                               |
| `src/modules/mcp/runTool.ts`                     | validate, deadline, error mapping                                                                           | rewritten (no S2 client)                                                                                                                                                                                         |
| `src/modules/mcp/tools.ts`                       | the 11 `ToolDef`s                                                                                           | new                                                                                                                                                                                                              |
| `src/modules/mcp/format.ts`                      | text formatters                                                                                             | ported from `query-markdown.mjs` (`formatStatusText`, `formatSearchText`, `formatHeadings`, `formatSection`, `formatSearchMatches`, `formatLocateMatches`, `formatParseText`, `formatTasksText`, `hintForError`) |
| `src/modules/mcp/endpoint.ts`                    | `checkAccess`, `registerMcpEndpoint`, `unregisterMcpEndpoint`, `ensureToken`, `generateToken`, `serverPort` | adapted from zotero-S2 `http/endpoints.ts`                                                                                                                                                                       |
| `src/modules/mcp/bridge.ts`                      | `bridgePath`, `installBridge`, `bridgeCommand`                                                              | adapted from zotero-S2                                                                                                                                                                                           |
| `src/utils/build.ts`                             | `BUILD`                                                                                                     | copy                                                                                                                                                                                                             |
| `addon/content/bridge/mineru-for-zotero-mcp.mjs` | stdio bridge                                                                                                | copy, renamed                                                                                                                                                                                                    |

Changed:

- `src/modules/markdownQuery/apiEndpoint.ts`: export the service factory so REST and MCP share one `MarkdownQueryService` instance (`getMarkdownQueryService()`); reword comments that mention the CLI. `pluginVersion`/`apiVersion` stay in REST responses.
- `src/modules/markdownQuery/markdownParser.ts`: `stripInlineTags()`.
- `src/modules/markdownQuery/queryService.ts`, `src/modules/storage.ts`: `getPreferredMarkdownPath`.
- `src/hooks.ts`: `ensureToken()`, `registerMcpEndpoint()`, `installBridge()` (not awaited, errors logged) at startup; `unregisterMcpEndpoint()` at shutdown.
- `src/utils/prefs.ts`, `addon/prefs.js`: the two prefs and typed getters/setters.
- `addon/content/preferences.xhtml`, `addon/locale/en-US/preferences.ftl`, `src/modules/preferenceScript.ts`: the settings section.
- `eslint.config.mjs`: Node globals for `addon/content/bridge/**/*.mjs` and `test/**/*.mjs`.
- `.github/workflows/ci.yml`, `package.json`: the `node --test` line and scripts.
- `README.md`, `AGENTS.md`, `PLAN.md`.

Deleted: `mineru-for-zotero-cli/` (skill and CLI), `test/queryMarkdownCli.test.mjs`, `scripts/install-skill.mjs`, `scripts/install-skill.test.mjs`, the `skill:install` script.

## Steps

Branch `feat/mcp-server` from `fix/agent-usage-findings` (it needs that branch's `status`, non-forcing `parse` and plain-text matching). One commit per step, each with its tests; `npm run lint:check` before every commit.

0. **Plan.** Replace `PLAN.md` with this plan (`docs:` commit).
1. **MCP core.** `errors.ts`, `schema.ts`, `server.ts`, `src/utils/build.ts`. Tests: `test/mcpServer.test.ts` (port of zotero-S2 `test/mcp.test.ts`: legacy `initialize`, modern header checks and `-32020`/`-32022`, `tools/list`, `tools/call` ok and `isError`, 202 for notifications, 405 for GET) and `test/mcpSchema.test.ts`.
2. **Tools.** `runTool.ts`, `format.ts`, `tools.ts`, `stripInlineTags()`, `getPreferredMarkdownPath`. Tests: `test/mcpTools.test.ts` with the `fakeDeps`/`fakeItem` helpers pattern from `test/markdownQueryService.test.ts`: one test per tool's text output, paging and `next_offset`, the 80 000-character cap, every `MarkdownQueryError` code → `isError` text with its hint, `mineru_parse_pdf` answering `already-parsed`, `succeeded`, `failed` and `running` at the deadline (injected clock and task list). Extend `markdownParser.test.ts` and `storage.test.ts`.
3. **Endpoint.** Prefs, `endpoint.ts`, hooks. Tests: `test/mcpEndpoint.test.ts` calling the endpoint class's `init()` for 503 / 403 / 401 / 200, plus one real round trip through Zotero's server with `Zotero.HTTP.request` on the test port (as zotero-S2 `test/http.test.ts`), with the token set in `before` and restored in `after`.
4. **Bridge.** The `.mjs`, `bridge.ts`, startup install, eslint override. Tests: `test/mcpBridge.test.mjs` (port of zotero-S2 `bridge/bridge.test.mjs`, plain Node with a stub server); `npm run test:bridge`; CI runs it in the `node-tests` job.
5. **Settings pane.** XHTML, FTL, `preferenceScript.ts`. Tests in `test/preferenceScript.test.ts`: rendered endpoint/token/commands, Regenerate changes the token and both commands, a non-default port appears in the commands.
6. **Remove the skill.** Delete the files listed above. README: replace "AI agent integration (companion skill)" and "Example agent workflow" with an "MCP server" section (setup from the settings pane, the tool table, the stdio bridge, the 401/403/503 table, a note for people who installed the skill: delete `mineru-for-zotero-cli` from their agent's skill folder). AGENTS.md: replace the "CLI Tool" section with "MCP server" (layout, the invariants above: text results, one tool list, never throw from `runTool`, one-argument `init`, do not loosen `checkAccess`, bridge stays one dependency-free file, add new status codes to the reason-phrase table) and mention the endpoint under `markdownQuery/`.

Not in this plan: bumping the version. The owner runs `npm run release`; the MCP server only reaches the everyday Zotero through a version higher than the installed one.

## Verification

- After each step: `npm run build`, `npm run lint:check`, `node --test test/mcpBridge.test.mjs scripts/*.test.mjs` (from step 4).
- Scaffold suite: `ZOTERO_PLUGIN_ZOTERO_BIN_PATH=<tarball>/zotero npx zotero-plugin test --exit-on-finish`. This machine has only the Flatpak Zotero, so first unpack the official Linux tarball into the scratch directory (outside the repo). Until then, the pure suites (`mcpServer`, `mcpSchema`, `mcpTools`) run with the esbuild + standalone Mocha harness used for the previous plan.
- Real client, against the scaffold test profile (port 23124), never the everyday profile:
  1. Keep a watch-mode test Zotero running.
  2. `claude mcp add --scope local --transport http mineru-test http://127.0.0.1:23124/mineru-for-zotero/mcp --header "Authorization: Bearer <test token>"`.
  3. In a new session: the 11 tools are listed; `mineru_list_collections` answers; a wrong token gives 401; `curl -H "Origin: http://x"` gives 403.
  4. `claude mcp remove mineru-test -s local`.
- Bridge by hand: start it with Zotero closed (handshake and saved tool list answer; a tool call says to start Zotero), start Zotero, call again without reconnecting.
- Owner, in the everyday Zotero after installing the release: copy the stdio command from settings, run it, then delete `~/.claude/skills/mineru-for-zotero-cli` and `~/.pi/agent/skills/mineru-for-zotero-cli`. Ask an agent for "the papers in UGRP are parsed in Zotero, which ones mention X": it should call `mineru_collection_status` first and never touch `~/Zotero/mineru-copy/`.

## Out of scope

- A REST mirror of the tools (`/tools/<name>`), which zotero-S2 has: the existing REST endpoints already cover scripts.
- An activity log in the settings pane like zotero-S2's.
- Searching text across a whole collection in one call. Worth adding as a twelfth tool once the single-paper tools are in use.
- Sharing the MCP core between the two plugins as a package. The four copied files are small; each names its zotero-S2 source commit in a header comment.

## Bug: the stdio bridge is never installed from a packed .xpi (found 2026-11-15, fixed on this branch)

> Fixed in `src/modules/mcp/bridge.ts` (`Zotero.File.getResourceAsync`) and `src/hooks.ts` (full error message/stack + `Zotero.logError`), with a direct `installBridge({ dataDirectory })` test in `test/mcpBridgeInstall.test.ts`.

**Symptom.** After installing the built `mineru-for-zotero.xpi` (0.11.0) in Zotero 10.0.9 and restarting, `<data dir>/mineru-mcp/mineru-for-zotero-mcp.mjs` does not exist, so the stdio command from the settings pane points at a missing file. The debug log (`zotero -ZoteroDebugText`) shows only `[MinerU for Zotero] MinerU MCP bridge install failed {}`: the error object is logged as `{}`, which hides the cause.

**Cause.** `installBridge()` in `src/modules/mcp/bridge.ts` reads the packaged script with `Zotero.File.getContentsFromURLAsync(`${rootURI}content/bridge/${FILE}`)`. That goes through `Zotero.HTTP.request` → `_parseURI`, which reads `uri.username`. For an installed plugin `rootURI` is `jar:file://…/mineru-for-zotero@dingzy53.github.io.xpi!/`, and `nsIURI.username` throws `NS_ERROR_FAILURE` on a `jar:` URI. zotero-S2 has the identical bug and its log shows the full stack (`_parseURI@chrome://zotero/content/xpcom/http.js:33` ← `getContentsFromURLAsync@…/file.js:383` ← `installBridge`). The scaffold test profile loads the plugin unpacked (`file://` rootURI), which is presumably why `test/mcpBridgeInstall.test.ts` and the suite stay green (it also injects `readSource`, so the real read is never exercised).

**Fix (planned).**

1. Read the source with `Zotero.File.getResourceAsync(url)` (opens a channel with the system principal, no HTTP layer; works for `jar:` and `file:`).
2. Log the failure so the cause is visible: `ztoolkit.log("MinerU MCP bridge install failed", String(error), error?.stack)` or `Zotero.logError(error)`.
3. Test: a case that calls `installBridge()` without `readSource` and asserts the file is written; and a manual check with the built .xpi installed in a normal profile (delete `<data dir>/mineru-mcp/`, restart, confirm the file is recreated and identical to `addon/content/bridge/mineru-for-zotero-mcp.mjs`).

**Workaround in use.** The bridge was copied by hand from `addon/content/bridge/` to `~/Zotero/mineru-mcp/`. Until the fix ships, that copy is not refreshed on plugin updates.

## Findings from install, human and agent testing (2026-11-15)

> Critical bugs fixed on this branch: #1 & #16 (local server down / crashed connection handling instead of `JSON.parse: unexpected end of data`, plus local-API-aware error/quota hints), #2 (`resultsManager` resolves `attachmentID` from `libraryID` + `key` before manifest `attachmentID`), #3 (`mineru_parse_pdf` returns `isError: true` on terminal failure), #15 & #20c (non-blocking `Zotero.ProgressWindow` instead of modal `mainWin.alert()`), #17 (`taskStore` clears stale `detail` when a task reaches a terminal state), #19b (Locate preserves the current collection), #20b (`triggerParse` resumes/restarts failed tasks and `mineru_parse_pdf` reports `not-started` as a tool error if no current task appears), #20d (inline `data:image/...;base64,...` URIs rewritten to saved `images/...` files on write and stripped in MCP output/word counts), #21 & #22 (unknown-argument errors list valid argument names and closest match; `year` also accepts integers), #23 (`mineru_read_section` accepts unique leaf headings, lists closest headings, and avoids repeated `section-not-found: section-not-found`), #24 (source-aware quota wording for local vs online API), #25 (`taskStore` and `mineru_list_tasks` list running/pending tasks first), #26 (`mineru_collection_status` prints the resolved collection's stored name and key).
>
> Remaining larger features and polish items (#4, #5, #6, #7, #8, #9, #10–12, #13–14, #18–19, #20, #20e–20f) are tracked below for follow-up PRs.

Tested with the 0.11.0 build in Zotero 10.0.9 on macOS: a 58-item collection imported from RIS, 49 results restored from a Sync-folder export, the MCP tools driven through the stdio bridge and over HTTP, and the GUI driven by hand. Screenshots are in `.screenshots/` (untracked, listed in `.git/info/exclude`).

### Bugs

1. **Local server down → misleading error, and wrong advice to agents.** With API type "Local API" and nothing listening on `http://127.0.0.1:8000`, `mineru_parse_pdf` fails with `JSON.parse: unexpected end of data at line 1 column 1 of the JSON data`. The MCP text then says "the error above is MinerU's … a retry spends quota again" (`src/modules/mcp/format.ts:319`), which is wrong on both counts: MinerU was never reached, and local parsing has no quota. The Task Manager shows the same raw error and keeps the stale step text "Uploading full document (40 pages)…" on the failed task (`.screenshots/02-task-failed-local-server-down-json-parse.jpg`). Expected: "Can't reach the local MinerU server at http://127.0.0.1:8000 (connection refused). Start it or switch to Online API in settings." Probably the empty response body reaches `JSON.parse` in `mineruClient/http.ts:395` or `v1.ts:410` without checking the status or the body length; the fetch error (refused connection) should be caught and named. The hint should only mention quota for the online API, and only when MinerU itself returned the error.
2. **`attachmentID` in `manifest.json` overrides the key.** `resultsManager.ts:106` takes `manifest.attachmentID` before looking the item up by key. Item IDs are local to one Zotero database, while result folders are named by the synced attachment key, which the README presents as portable across devices. A `mineru-copy` folder copied or synced from another computer therefore carries IDs that point at unrelated items, and Results Manager actions such as tag removal (`resultsManager.ts:218-226`) act on the wrong item. Fix: resolve by `libraryID` + key first, and use the stored ID only if it still has the same key. (To restore the Sync export safely, the field had to be deleted from every manifest.)
3. **A failed parse is not an MCP error.** `mineru_parse_pdf` returns `isError: false` with `Status: failed`. Agents that only branch on `isError` treat it as success. Consider `isError: true` for a terminal failure.

### Missing features and improvements

4. **No way to restore results from a Sync-folder export.** The Sync folder holds `<[year] - title>/` directories with the full result plus `manifest.json` and `metadata.bib`, which is everything needed to rebuild `mineru-copy/attachments/<lib>-<key>/` — but there is no import. Restoring one collection on a new machine took a script: match `manifest.fileName` to the newly imported attachments, copy the directory under the new key, rewrite `attachmentKey`/`fileName`/`pdfMtime`, drop `attachmentID` and `metadata.bib`, then add the "MinerU: Precise ✅" tag from Run JavaScript. Suggest **Settings → Import results from folder…**: match by attachment key, then by file name + size/hash, then by DOI or title from `metadata.bib`; show a preview of matched, unmatched and ambiguous entries; set status tags.
5. **Add a Test button for the API (owner request, 2026-11-15).** Zotero S2 has a Test button next to its API key; MinerU has none for the token or the local URL (`.screenshots/01-settings-no-token-local-api-no-test-button.jpg`). Add one next to "MinerU API Token" / "Local API URL" that tests whichever API Type is selected: for the online API, an authenticated request that spends no quota, reporting "OK", "invalid token" or the HTTP error; for the local API, `GET <local URL>/docs` (or a health endpoint), reporting "reachable" or "connection refused at <URL>". Show the result inline under the field, as zotero-S2 does. This would have caught both the missing token and the stopped local server before any parse.
6. **The parse menu exists only on PDF attachments.** Right-clicking a regular item, several items, or a collection offers no MinerU entry (`.screenshots/05-parent-item-menu-no-parse.jpg` vs `06-attachment-menu-parse.jpg`). Users select papers, not attachments. Suggest "Parse PDFs with MinerU" on regular items (their PDF attachments), on a multi-selection and on collections, skipping items that are already parsed.
7. **Search misses numbers that agents will search for.** Checking a synthesis table with `mineru_search_in_paper` showed:
   - inline LaTeX is stored with spaced tokens (`$M = 4 1 . 4 6 \mathrm{km}$`), so `41.46` never matches;
   - `1.2%` does not find `1.2 %`, and `4,355` does not find `4355` (and vice versa);
   - PDFs whose fi/fl ligatures were dropped give `signifcant`, `defned`, `Te` (for The), so `significant` finds nothing (Jin et al. 2024); other papers have `in<sup>fl</sup>uencing`.
     Suggest normalising the search index: collapse spaces between digits and around `.`/`%` inside formulas and text, ignore thousands separators, and try a ligature-dropped variant of the query (`fi`→`f`, `fl`→`f`) when there are no matches. The tool description could also tell agents to search for words rather than numbers.
8. **Ligature and table artefacts in the Markdown.** `<sup>fl</sup>`, `<sup>fi</sup>` and `<sup>–</sup>` appear inside words (Khazaei 2021 title in Preview, `.screenshots/04-preview-raw-markdown-sup-ligatures.jpg`), and for Franke & Krems 2013 only the caption of Table 1 survived ("Table 1 Descriptive statistics for comfortable range variables."), not its body. A post-processing pass that unwraps `<sup>` around `fi`/`fl`/`ff`/`ffi`/`–` would fix the first; the second is MinerU's, but `mineru_get_outline` could flag tables with a caption and no content.
9. **Preview shows raw Markdown.** The Results Manager Preview is a monospace dump including image links and HTML tags. Rendering it (or at least hiding `<sup>` and image hashes) would make spot-checks easier.

### With the online API (token set, 2026-11-15)

10. **Upload has no progress, no timeout and is not covered by the online timeout.** `xhrUploadBinary` (`mineruClient/http.ts:85-100`) is a bare `XMLHttpRequest` PUT with no `timeout`, `ontimeout`, `onabort` or `upload.onprogress`. On this network the PUT to the pre-signed URL took ~4 min for a 1.1 MB PDF and ~7 min for a 3.9 MB PDF; during that time the task, the Task Manager and `mineru_list_tasks` showed "Uploading full document (N pages)… 0%" and nothing changed. Wang 2024's upload ran past the 6-minute "Online API timeout" without being stopped, because that setting only bounds polling (`prefs.ts` "polling timeout"). A stalled upload would hang forever. Suggest: report upload progress (bytes sent / total) in the task detail and MCP output, add an upload timeout (or apply the online timeout to the whole job), and say in settings what the timeout covers. MinerU's own parse took under a minute once uploaded.
11. **The PUT is invisible in the Zotero debug log.** The batch request and the polls go through `Zotero.HTTP` and are logged, but the upload is a raw XHR and is not, so a slow or failing upload leaves no trace. Log start, end, size and status of the upload.
12. **MCP calls block ~46 s while the upload has not even started to report.** `mineru_parse_pdf` held each call for ~46 s, then returned "running, 0%, Uploading…". For agents, returning immediately with the task ID once the job is queued (and letting `mineru_list_tasks` report progress) would be cheaper; or report upload progress in that answer.

## Findings round 2: local MinerU server, GUI and MCP errors (2026-11-15, not fixed)

Local server set up with `uv tool install "mineru>=4.0,<5"` on an M1 / 8 GB / macOS 14.8. Screenshots `07`–`11` in `.screenshots/`.

### Bugs

13. **Local API is incompatible with MinerU ≥ 4.1 (the current release).** The README's own setup (`mineru-kit api-server …`) installs MinerU 4.2.2, whose API is `/v1/tasks`, `PUT /v1/tasks/{id}/uploads/{file_id}`, … The plugin's local client (`mineruClient/v1.ts`) calls `POST /v1/uploads`, `/v1/uploads/{id}/complete`, `/v1/parse/jobs`, which exist only in MinerU 4.0.x (checked in the wheels: 4.0.0 has `/v1/parse/jobs` and `/v1/uploads`; 4.1.0, 4.2.0 and 4.2.2 have only `/v1/tasks`). Every local parse fails with `MinerU upload request failed: status 404; {"detail":"Not Found"}` (`.screenshots/07-resume-404-mineru-4.2-js-alert.jpg`). With `mineru==4.0.12` the same parse is accepted. Fix: support the 4.1+ `/v1/tasks` API (detect it from `/openapi.json` or the `/v1/health` version), or at least pin and document `mineru>=4.0,<4.1` in the README and check the server version on Test (item 5).
14. **The "Advanced" tier is offered to servers that cannot run it.** MinerU 4.0.x servers only accept `flash`, `basic`, `standard` (`mineru-kit api-server --tier advanced` → "Unsupported server tier 'advanced'"). The plugin already calls `GET /v1/tiers` before each job; it should grey out tiers the server does not list, and fall back or warn instead of submitting.
15. **Background failures pop up as raw modal alerts over unrelated windows.** A failed local parse showed a "[JavaScript Application]" alert ("Local API service is unavailable: MinerU upload request failed: status 404 …") and, when the MinerU server crashed mid-job, another one ("MinerU parsing failed: JSON.parse: unexpected end of data …") on top of the Zotero S2 search window (`.screenshots/09-server-crash-alert-over-s2-window.jpg`). Use Zotero's progress window / a notification in the Task Manager instead of `alert()`, and phrase it for people ("The MinerU server stopped while parsing <title>. Restart it and click Resume.").
16. **Server crash → again `JSON.parse: unexpected end of data`.** Same root cause as item 1: an empty or aborted response body reaches `JSON.parse`. Detect connection loss and say so.
17. **Failed task still says it is reconnecting.** After the crash, the task card showed status FAILED with the detail line "MinerU connection interrupted; reconnecting (attempt 2, in 6s)" (`.screenshots/10-failed-but-reconnecting-detail.jpg`). Clear or replace the detail when the task reaches a terminal state.

### Improvements

18. **"MinerU Parse" column only fills attachment rows.** The column (off by default) shows "Precise" on the PDF row but nothing on the parent item row (`.screenshots/11-column-only-on-attachment-rows.jpg`); with items collapsed, which is the normal view, it is empty. Roll the best state of the item's PDFs up to the parent row (Precise / Lite / Running / Failed / none), and consider enabling the column by default.
19. **No result actions on items.** The only MinerU context-menu entry is "Parse PDF with MinerU" on PDF attachments. Opening, previewing, re-parsing or deleting a result needs the Task Manager → Parsed Results tab and a search there. Add "Open parsed Markdown", "Show in Parsed Results" and "Re-parse" to the item and attachment menus, or an item-pane section.
20. **MinerU on macOS 14 with PyTorch 2.15 crashes on MPS.** `-[MPSNDArray arrayViewWithShape:strides:]: unrecognized selector` (a macOS 15 API) aborts the server; `MINERU_DEVICE_MODE=cpu` avoids it. Not the plugin's bug, but the README's local-setup section could mention it.

19b. **Locate switches the collection.** Parsed Results → Locate selected the item but moved the main window from the open collection (MIMMC) to My Library. Keep the current collection when the item is in it, as Zotero's own "Show in Library" does.

20d. **Local results embed every image as base64 in `content.md`.** The successful local parse of Muzir 2022 (MinerU 4.0.12, standard, CPU) wrote 25 `![](data:image/jpeg;base64,…)` images into `content.md` (3.27 M characters for 23 k words; single lines up to 274 kB), although the same images were also saved as `images/page_0_image_11.jpg` etc. Online results link `images/<hash>.jpg` instead. Consequences: `mineru_read_markdown {"max_chars": 3000}` returns almost only base64 to the agent, the Preview and Sync folder carry megabytes of text, and search and word counts run over image data. Rewrite `data:` URIs to the saved image files when storing a local result (and strip them in MCP output as a safety net).
20e. **Local parse quality on 4.0.12: merged and doubled headings.** The outline of the same paper has headings such as "2.2. Literature Review Process2.2. Literature Review Process", "3. The Electrical3.1. Electric Vehicle" and "3.2. Prospect of Electric Vehicl3.2. Prospect of Electric Vehicle". This is MinerU's output, but `mineru_get_outline` passes it on; a de-duplication of repeated heading text would make section paths usable.
20f. **What it took to get one local parse.** MinerU 4.2.2 (current) → 404 (item 13). MinerU 4.0.12 → server crash on MPS (item 20), then with `MINERU_DEVICE_MODE=cpu` a parse failure inside MinerU (`TypeError: argument 'private_ranges': 'int' object is not an instance of 'tuple'`), because 4.0.12 does not pin its native dependency and pulls `docvortex` 0.6.22 (released a month later). Working combination on macOS 14 / M1: `uv tool install --python 3.12 "mineru==4.0.12" --with "docvortex==0.5.16"`, `mineru-kit models download --tier standard`, `MINERU_DEVICE_MODE=cpu mineru-kit api-server --tier standard`; the plugin set to Local API, Standard, timeout raised to 120 min. The 40-page review then parsed in ~7 min. The README should either document such a pinned setup or support MinerU 4.1+.

### MCP errors an agent hits

20b. **`mineru_parse_pdf` on a failed PDF says "running" but starts nothing.** For a PDF whose last task failed (Muzir 2022, `BGZ6DZN3`), `mineru_parse_pdf {"key": …}` waited ~45 s and answered `Status: running … The parse continues in Zotero; check it with mineru_list_tasks, do not submit it again.` No request reached the MinerU server, and `mineru_list_tasks` kept showing the old failed task. The handler (`mcp/tools.ts`, `mineru_parse_pdf`) treats the stale failed record as "not current" and falls through to "running" at the deadline; the parse manager apparently does not restart a failed task without Resume. The agent is told to wait for a parse that will never run, and not to retry. Fix: have `triggerParse` resume or restart a failed task (as the Task Manager's Resume does), and if no current task record appears, answer "not started" with the reason instead of "running". The Task Manager's Resume then started a real job at once.
20c. **A stale alert pops up later.** Around the same call, the old error ("MinerU parsing failed: argument 'private_ranges' …") appeared again as a modal alert over the main window, blocking the Tools menu until dismissed — another reason to drop `alert()` (item 15).

21. **`mineru_search_items` has no free-text argument.** An agent's first call is `{"query": "range anxiety"}` → `Unknown argument "query"`. The tool takes `title`, `creator`, `doi`, `tag`, … Add a `query` that searches title, creators, abstract and DOI, or make the error list the accepted arguments.
22. **Unknown-argument errors do not say what is allowed.** `Unknown argument "query"` (and the same in zotero-S2) gives no list of valid names; agents guess again. Include the accepted argument names, and the closest match.
23. **`mineru_read_section` needs the full heading path.** `{"section_path": ["Introduction"]}` → `section-not-found: section-not-found …` (the code is repeated as the message). Agents naturally pass the heading alone; accept a unique last-component match, and say which headings are closest.
24. **Quota wording for local parsing.** `mineru_read_markdown` on an unparsed PDF says `mineru_parse_pdf … spends the user's MinerU quota`; with the local API there is no quota. Word it by API type.
25. **`mineru_list_tasks` ordering hides running tasks.** With `limit: 1` it returned a finished task while a resumed task was running: "newest" means newest-created, and Resume does not move a task up. List running/pending first.
26. **`mineru_collection_status` echoes the input.** `{"collection": "mimmc"}` works (case-insensitive) but prints `Collection: mimmc`; print the stored name and key so the agent can reuse them.
