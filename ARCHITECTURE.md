# kitshn-cms Architecture

`kitshn-cms` makes a kitshn v3 Active Site (`SiteDO` SQLite + R2 uploads) the single authoritative source of truth for site content and photos, while keeping static HTML fast and PR redesign previews isolated.

## Design principles

- **Zero build step for consumers, one lazy runtime dependency.** Everything in `src/` is standard ESM JavaScript paired with strict hand-authored `.d.ts` files (`test/exports.test.js` enforces 1:1 parity). Only `libheif-js` is in `dependencies`, imported dynamically in `src/client.js` on the first HEIC upload in a browser that cannot decode HEIC natively.
- **SiteDO + R2 as sole source of truth.** Production content lives in `cms`, staged changes live in `cms_drafts`, agent proposals live in `cms_submissions`, and photos live in R2 (`/_kitshn/uploads/<id>`). Static builds fetch live content via `kitshn-cms/fetch` rather than committing mutable content JSON into Git.
- **Atomic commits under kitshn's 256 KiB row limit.** Every section payload stays below `MAX_SECTION_BYTES` (240 KiB) and is written to an immutable row before swapping the manifest or draft metadata row with optimistic concurrency (`ifRevision`).

## Storage model

### 1. Live published store (`cms` collection, or legacy KV)
- **Manifest row `manifest`**: `{ version: number, updatedAt: string, sections: Record<sectionId, rowId> }`.
- **Section rows `sec-<sectionId>-<stamp>`**: `{ sectionId, value }`, create-only (`<= 64` char row ID, `<= 240 KiB`).
- **Publish sequence (`saveCmsSections`)**:
  1. Validate every changed section size before writing.
  2. Create new immutable `sec-*` rows.
  3. Swap `manifest` conditionally (`ifRevision` of read manifest, or create-only on first publish).
  4. Best-effort delete superseded `sec-*` rows. On a 4xx refusal in step 3, delete the newly created rows; on a lost reply (network/5xx), keep them because the manifest swap may have committed.

### 2. Versioned public drafts (`cms_drafts` collection)
- **Metadata row `draft-<slug>`** (slug matches `[a-z0-9][a-z0-9-]{0,39}`):
  ```json
  {
    "id": "spring-launch",
    "title": "Spring Launch",
    "baseRevision": "r...",
    "schemaVersion": 1,
    "code": { "branch": "redesign/spring", "pullRequest": 14, "previewUrl": "https://pr-14.example.com/" },
    "sections": { "small_section": { "...": "optional inline agent patch" } },
    "sectionKeys": { "home": "dsec-spring-launch-home-..." },
    "updatedAt": "2026-12-20T00:00:00.000Z"
  }
  ```
- **Section rows `dsec-<slug>-<sec>-<stamp>`**: `{ draftId, sectionId, value }`, immutable (`<= 64` char row ID, `<= 240 KiB`).
- **Hybrid read (`loadDraft`)**: Reads `draft-<slug>` and resolves both inline `sections` (1-call agent `site.rows_mutate` writes) and `sectionKeys` rows in parallel. `sectionKeys` wins if both name the same section.
- **Safe update (`saveDraft`)**: Writes `dsec-*` rows only for sections passed in `input.sections` (so metadata updates like attaching `code.previewUrl` rewrite zero section rows), patches `draft-<slug>` with `ifRevision`, clears any migrated inline keys, and best-effort retires superseded `dsec-*` rows.
- **Promotion (`publishDraft`)**: Loads current live `cms` and the draft. If `draft.baseRevision` differs from live `manifestRevision` and `force` is not set, returns `{ ok: false, reason: "base_changed", baseRevision, currentRevision }` without mutating live `cms`. Otherwise merges `draft.sections` over live `store`, promotes via `saveCmsSections`, and deletes the draft (unless `keepDraft: true`).

### 3. Agent draft submissions (`cms_submissions` collection)
- Agents without direct `control` write access to `cms_drafts` create a row in `cms_submissions`:
  `{ submissionId?, draftId, title?, baseRevision?, schemaVersion?, note?, sections: Record<sectionId, unknown> }`.
- Owners review pending rows in the Studio **Drafts** tab. `applySubmission` validates that every key in `sections` is a known section ID (when `config.sections` is configured), merges the patch into `draft-<draftId>` via `saveDraft`, and deletes the submission row.

### 4. Session cache invariant
- Live published overrides are cached per tab in `sessionStorage` (`kcms:cache:v1:col:<collection>` or `kcms:cache:v1:kv`) so repeat page loads paint immediately (`reason: "cache"`) and revalidate by reading only the manifest plus any section whose immutable key changed.
- When `?draft=<slug>` or `previewMode: true` is active, `hydrateCms` never reads from or writes to the live `sessionStorage` cache.

### 5. Build match (`builtManifest`)
- A build that bakes live content into the HTML passes the live manifest it read as `builtManifest`, and optionally the content as `builtContent`. When the live manifest names exactly those immutable keys, `loadCmsStore` returns `builtMatch: true` after one manifest read and `hydrateCms` patches nothing.
- The page must actually show the baked content. A session cache that painted another publish, an active `?draft=`, `previewMode` and `runtime.refresh()` therefore always take the normal read. `cache: false` does not disable the match.
- Without `builtContent`, a matched result's `store` holds only the defaults, so a match never patches the page from it. A PR preview built with `draftId` must not pass its manifest: its HTML shows the draft.
- On a non-`authoritative` site, a section named in `builtManifest` but no longer published is patched back to its defaults.

## Trusted-editor → cross-origin PR preview bridge

PR preview deployments run on separate isolated hosts with no production `SiteDO` and no production session cookies:

```
┌───────────────────────────────────────────┐      postMessage (exact targetOrigin)      ┌──────────────────────────────────────────┐
│ Production Studio (https://prod.example)  │ ─── { type: "kcms:preview-apply",     ───► │ PR Preview Iframe (https://pr-7.example) │
│ • Authenticated owner (`control`)         │       data, baseOrigin, draftId }          │ • previewMode: true                      │
│ • Reads/writes production SiteDO + R2     │                                            │ • trustedPreviewOrigins: [prod origin]   │
│ • Verifies event.origin === targetOrigin  │ ◄── { type: "kcms:preview-ready",     ──── │ • Verifies origin ∈ trusted AND          │
│   AND event.source === iframe.contentWin  │       path, schemaVersion, title? }        │   event.source === window.parent         │
└───────────────────────────────────────────┘                                            │ • Rewrites /_kitshn/uploads/... -> prod  │
                                                                                         └──────────────────────────────────────────┘
```

- Neither side ever passes `"*"` to `postMessage` or trusts `"*"` in `trustedPreviewOrigins`.
- `sanitizePreviewUrl` and `sanitizeOrigin` accept only `https://` or local `http://127.0.0.1` / `http://localhost`.
- Opening `/?draft=<slug>` for a draft with a valid `code.previewUrl` automatically mounts the redesign preview in a full-viewport iframe (for both owners and anonymous visitors) and streams live content via `kcms:preview-apply`. Owners can also enable **Edit Page** inline editing (`kcms:preview-inline` → `kcms:preview-pick`), editing in a parent-window popover while keystrokes stream back to the preview iframe with zero credentials exposed.
- Same-origin Live Preview frames receive `kcms_preview=1` and accept `kcms:preview-apply` from their own `location.origin`, while `initCmsEditor` suppresses toolbar/banner/pill inside embedded Studio previews so recursive Studio-in-Studio cannot occur.
- If a PR preview host is opened standalone outside an iframe, `initCmsEditor` and `mountCmsStudio` skip touching `SiteDO` and show a banner/gate linking to `productionAdminUrl`.

## Build-time fetch (`kitshn-cms/fetch`)

`src/fetch.js` uses only standard Web `fetch` and relative imports (zero browser globals, zero Node-only imports):
- `fetchLiveCmsContent` reads `GET /_kitshn/data/<collection>/manifest`, fetches all named section rows in parallel (re-reading the manifest once if a section row was retired mid-fetch), optionally overlays a draft from `cms_drafts`, and optionally rewrites `/_kitshn/uploads/<id>` strings to `rewriteUploadsOrigin`.
- `createEmptyStore(sections)` derives clean structural defaults from `SectionSchema[]` via `defaultsForFields` when no baseline JSON files exist in Git.

## Media lifecycle

- Uploads go through `uploadImage` (resize to `<= 1600 px`, WebP/JPEG conversion, lazy HEIC conversion via `libheif-js`) to `/_kitshn/uploads/<id>`.
- `listUploadsDetailed()` distinguishes unsupported upload listing (`{ supported: false, uploads: [] }` on 404/405) from an empty list (`{ supported: true, uploads: [] }`); `listUploads()` stays backwards compatible returning `UploadedImage[]`.
- Settings **Clean unused uploads** scans `listUploadsDetailed()` against `collectReferencedUploadIds([live.store, live.overrides, ...allDrafts, ...allSubmissions, currentSession])`, aborting safely if live reads or any draft/submission load fails before deleting unreferenced uploads.

## Package exports

- `.` (`src/index.js`) — full runtime bundle (excluding `./fetch`)
- `./client` (`src/client.js`) — SDK bridge, uploads, collections, KV, recoverable submissions
- `./hydrate` (`src/hydrate.js`) — DOM hydrator, storage backend, session cache, `connectPreviewReceiver`
- `./drafts` (`src/drafts.js`) — versioned drafts, publishing, submissions, URL & upload helpers
- `./fetch` (`src/fetch.js`) — build-time live/draft fetcher & `createEmptyStore`
- `./editor` (`src/editor.js`) — inline editing, Draft Banner, Save Clarification modals, Studio, Live Preview split pane
- `./widgets`, `./path`, `./schema`, `./state`, `./inbox`
- `./styles.css` — every `.kcms-*` style, editor and Studio included. Load it lazily with the editor; under Vite or Astro import it as `?url` and inject a `<link>`, since the bundler hoists dynamic CSS imports into the static page CSS
- `./widgets.css` — the public subset: slideshow, lightbox (with `html.kcms-lb-open` scroll lock) and YouTube facades
