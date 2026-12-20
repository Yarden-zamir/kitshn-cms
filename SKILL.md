---
name: kitshn-cms
description: Build, configure, update content, manage drafts/submissions, upload media and preview redesign PRs on a kitshn-cms Active Site backed by kitshn SiteDO + R2.
---

# kitshn-cms Agent Guide

Use this guide when building or operating a site powered by `kitshn-cms` on a kitshn v3 Active Site.
If the host or workspace does not have `kitshn` installed yet, follow the install guide at https://kitshn.com/install/ before running kitshn CLI or MCP operations.

## Core invariant

`SiteDO` (`cms` + `cms_drafts` + `cms_submissions`) and R2 (`/_kitshn/uploads/<id>`) are the single authoritative source of truth for site content and photos.
- Do not commit mutable site copy or uploaded photos into Git `src/data/*.json` once a site uses `authoritative: true`.
- Never write directly to live `cms` unless the user explicitly authorizes publishing live changes. Default to creating or updating a draft in `cms_drafts` (when you hold `control`) or submitting a proposal row to `cms_submissions` (when you hold `use` or want owner review).
- Never allow `"*"` in `trustedPreviewOrigins`. List exact production `https://...` origins only.

## 1. Site setup contract

Configure the Active Site collections in `kitshn.recipe.ts` without `createRateLimit` on `cms` or `cms_drafts`:

```ts
site({
  output: "dist",
  suggest: { room: "Public apps" },
  // Put PR previews in the same public Room so `/admin/` can iframe-preview them without a Cloudflare Access wall.
  previews: { suggest: { room: "Public apps" } },
  uploads: { enabled: true },
  collections: {
    cms: { rules: { read: "view", create: "control", update: "control", delete: "control" } },
    cms_drafts: { rules: { read: "view", create: "control", update: "control", delete: "control" } },
    cms_submissions: { rules: { read: "control", create: "use", update: "control", delete: "control" } },
  },
});
```

Configure `kitshn-cms` in the site:
- `storage: { kind: "collection", collection: "cms" }`
- `drafts: { collection: "cms_drafts", submissionsCollection: "cms_submissions", param: "draft", schemaVersion: 1 }`
- `authoritative: true` (hides destructive "Reset to built-in default" buttons)

For static builds (Astro, Vite, scripts), pull live content at build time using `kitshn-cms/fetch`:

```js
import { fetchLiveCmsContent } from "kitshn-cms/fetch";
const { content, manifestRevision } = await fetchLiveCmsContent({
  siteOrigin: process.env.CMS_SITE_ORIGIN,
  draftId: process.env.CMS_DRAFT_ID || null,
  rewriteUploadsOrigin: process.env.CMS_REWRITE_UPLOADS_ORIGIN || null,
  sections,
});
```

For fast public pages:
- Import `kitshn-cms/widgets.css` on public pages and load `kitshn-cms/styles.css` only with the editor. Under Vite or Astro, import it as `kitshn-cms/styles.css?url` and append a `<link rel="stylesheet">`; a plain dynamic CSS import is hoisted into the static page CSS.
- Pass the build's live `manifest` as `builtManifest` (and optionally `content` as `builtContent`) to `hydrateCms`, so an unchanged site costs one manifest read. Never pass a manifest from a build that used `draftId`, such as a PR preview: its HTML shows the draft, not the content the manifest names.

## 2. Choose how to propose or stage content changes

1. **You only have `use` (or the user asked for a reviewable proposal):** Write a row to `cms_submissions` with `site.rows_mutate`.
2. **You have `control` and want a shareable preview URL (`/?draft=<slug>`):** Write a `draft-<slug>` row to `cms_drafts` with `site.rows_mutate`.
3. **Only when explicitly authorized to publish live:** Either promote a reviewed draft via `publishDraft(config, draftId)` or have the owner click **Publish Draft** in the Studio. Do not mutate `cms/manifest` by hand without writing immutable `sec-<id>-<stamp>` rows first and passing `ifVersion: "<manifestRevision>"`.

Every kitshn row has a 256 KiB cap (stay under `240 KiB` per section) and row IDs match `[A-Za-z0-9_-]{1,64}`.

### Option A: Agent draft submission (`cms_submissions`, 1 call)

Call `site.rows_mutate` with `action: "create"` on `collection: "cms_submissions"`:

```json
{
  "cardId": "<site-card-id>",
  "collection": "cms_submissions",
  "action": "create",
  "data": {
    "draftId": "spring-launch",
    "title": "Spring Launch",
    "baseRevision": "<live-manifest-revision-or-null>",
    "schemaVersion": 1,
    "note": "Updated English and Hebrew homepage welcome copy for Spring Launch.",
    "sections": {
      "home": {
        "en": { "welcomeTitle": "Spring Open Studio" },
        "he": { "welcomeTitle": "סטודיו פתוח באביב" }
      }
    }
  }
}
```

Requirements for `cms_submissions` rows:
- `draftId` must be a valid slug matching `[a-z0-9][a-z0-9-]{0,39}`.
- Every key in `sections` must match a declared `section.id` in the site's `config.sections` (unknown section IDs are rejected on apply).
- Partial section objects are safe: `applySubmission` deep-merges objects over the existing draft while replacing arrays and scalars.
- Tell the owner to open `/admin/#drafts` and click **Apply to Draft**.

### Option B: Direct public draft (`cms_drafts`, 1 call for small sections)

For small section payloads (combined row JSON well below 240 KiB), create or patch `draft-<slug>` directly with inline `sections`:

```json
{
  "cardId": "<site-card-id>",
  "collection": "cms_drafts",
  "action": "create",
  "id": "draft-spring-launch",
  "data": {
    "id": "spring-launch",
    "title": "Spring Launch",
    "baseRevision": "<live-manifest-revision-or-null>",
    "schemaVersion": 1,
    "code": {
      "branch": "redesign/spring",
      "pullRequest": 14,
      "previewUrl": "https://pr-14.example.com/"
    },
    "sections": {
      "home": { "en": { "welcomeTitle": "Spring Open Studio" } }
    },
    "updatedAt": "2026-12-20T00:00:00.000Z"
  }
}
```

For large sections (or multiple large sections whose combined size could exceed 240 KiB):
1. Create one immutable row per section in `cms_drafts` with ID `dsec-<slug>-<sec>-<stamp>` (<= 64 chars) and data `{ "draftId": "<slug>", "sectionId": "<sec>", "value": { ... } }`.
2. Reference those row IDs in `draft-<slug>` under `"sectionKeys": { "<sec>": "dsec-..." }` instead of inline `"sections"`.
3. When patching an existing `draft-<slug>`, pass `ifVersion: "<current-revision>"` to prevent clobbering concurrent browser edits.

Verify the draft by opening `<siteOrigin>/?draft=<slug>` or calling `fetchLiveCmsContent({ siteOrigin, draftId: "<slug>" })`.

## 3. Image upload flow

1. Convert non-web formats (such as HEIC/TIFF) to WebP or JPEG before uploading; keep longest edge <= 1600 px.
2. Upload to the production Active Site via `POST /_kitshn/uploads` (with `content-type`, `content-length`, `x-kitshn-filename`, and `x-kitshn-requested: 1`) or `uploadImage(file)` in the browser.
3. Store the returned relative URL `"/_kitshn/uploads/<id>"` (plus `alt`, `width`, `height`, `uploadId`) in the section data — never hardcode the production hostname inside stored CMS content so domain moves and preview rewriting stay clean.
4. To reclaim storage after deleting or replacing photos, use **Settings → Clean unused uploads** (which scans live `cms` plus every draft in `cms_drafts` before deleting unreferenced uploads).

## 4. Redesign PR preview workflow

When building a PR that changes site layout/CSS/templates without changing production content:
1. Build the PR preview with `fetchLiveCmsContent({ siteOrigin: PROD_ORIGIN, draftId: DRAFT_ID, rewriteUploadsOrigin: PROD_ORIGIN, sections })` so initial HTML renders real production (or draft) content and photos.
2. Configure the preview bundle with:
   - `previewMode: true`
   - `trustedPreviewOrigins: ["https://<production-origin>"]` (exact origin; never `"*"`)
   - `productionAdminUrl: "https://<production-origin>/admin/"`
3. Attach the PR preview URL to a draft's `code` field (`{ branch, pullRequest, previewUrl }`) via `site.rows_mutate` (`action: "patch"`, `id: "draft-<slug>"`, `ifVersion: "<revision>"`) or the Studio **Draft details** modal.
4. Verify in a real browser that:
   - Opening the PR preview URL standalone shows the quiet preview banner linking to `productionAdminUrl` and does not touch `SiteDO`.
   - Opening `<siteOrigin>/?draft=<slug>` automatically mounts the linked PR preview iframe, streams the draft content live, and lets the owner edit inline or in Studio.
   - Opening **Live Redesign Preview** in the production Studio updates text and uploaded photos live inside the cross-origin iframe with zero console errors.

## 5. Verification before reporting done

- Confirm `cms` live content is untouched unless live publication was explicitly requested.
- Verify the target draft renders at `/?draft=<slug>` (or the submission appears in `/admin/#drafts`).
- Confirm every referenced `/_kitshn/uploads/<id>` returns HTTP 200 and loads cleanly (`naturalWidth > 0`).
- Confirm zero `javascript:`/`data:` URLs and zero `"*"` origins in `trustedPreviewOrigins`.
