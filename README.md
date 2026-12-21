# kitshn-cms

A schema-driven CMS, live content hydrator, versioned drafts engine, owner inbox and shared widgets for static sites running as [kitshn](https://kitshn.com) Active Sites. Plain ES modules with hand-written TypeScript declarations. The single runtime dependency (`libheif-js`) loads only when an editor uploads a HEIC photo that the browser cannot decode.

```json
"dependencies": { "kitshn-cms": "github:Yarden-zamir/kitshn-cms#<sha>" }
```

`npm ci && npm run build` needs no extra build step: the package ships its source as-is.

## What a site gets

- **Single authoritative source of truth (`SiteDO` + R2).** Store live site content in the `control`-only `cms` collection (`storage: { kind: "collection", collection: "cms" }`) and uploaded photos in R2 (`/_kitshn/uploads/<id>`). Set `authoritative: true` when `SiteDO` is the sole source of truth so Settings hides destructive "Reset to built-in default" controls while keeping JSON backup/restore.
- **Versioned public drafts (`cms_drafts`).** Stage edits without touching the live site, share `/?draft=<slug>` with anyone (anonymous visitors see a clean draft pill they can tuck into a small edge tab; owners see the slim Draft Banner alongside the bottom floating toolbar), and promote atomically to live `cms` with `baseRevision` conflict protection. Drafts linked to a PR redesign `code.previewUrl` automatically mount the redesign host in a full-viewport iframe on `/?draft=<slug>` and stream edits — including cross-origin inline **Edit Page** — over `postMessage`.
- **Clarified save workflow.** Editing live content offers **Publish Live** and **Save as New Draft…**. Editing an existing draft opens a 3-choice dialog: **Update draft**, **Save as a new draft…**, or **Publish draft to live site**.
- **Agent draft submissions (`cms_submissions`).** External tools or agents propose section updates into `cms_submissions`; owners review and **Apply to Draft** or **Dismiss** in the Studio's Drafts tab.
- **Trusted-editor cross-origin PR preview bridge.** Link a PR redesign preview URL (`code.previewUrl`) to a draft to preview it both on `/?draft=<slug>` and inside Studio's split-screen **Live Preview**. Edits and inline-edit selections cross the iframe boundary strictly over exact-origin `postMessage` (`trustedPreviewOrigins`, never `"*"`), rewriting `/_kitshn/uploads/...` to the production origin so uploaded photos render live in the redesigned layout.
- **Build-time live content fetch (`kitshn-cms/fetch`).** Pull live `cms` (plus an optional `draftId` overlay, `locales`, and upload URL rewriting) directly during static builds (`Astro`, `Vite`, scripts) with zero browser globals, and derive empty structural defaults from `SectionSchema[]` via `createEmptyStore`.
- **Inline editing, Content Studio, Owner Inbox & Media cleanup.** Discreet footer login slot, on-page and cross-origin inline editing, full-page `/admin/` Studio, built-in EN + HE (RTL) + AR (RTL) UI, undo/redo, JSON backup/import, **Clean unused uploads** across live `cms`, `cms_drafts` and `cms_submissions`, plus slideshow, lightbox and YouTube facade widgets.

## Use it

```js
// src/cms.js — shared by every public page
import { hydrateCms } from "kitshn-cms/hydrate";
import { initCmsEditor } from "kitshn-cms/editor";
import { initLightbox, initSlideshow, initYouTubeFacades } from "kitshn-cms/widgets";
import "kitshn-cms/styles.css";
import { defaults, sections, collections } from "./cms-config.js";

const config = {
  siteName: "Demo Woodshop",
  locale: document.documentElement.lang, // "en" or "he"
  defaults, // static defaults or createEmptyStore(sections)
  sections,
  collections,
  storage: { kind: "collection", collection: "cms" },
  drafts: { collection: "cms_drafts", submissionsCollection: "cms_submissions", param: "draft", schemaVersion: 1 },
  authoritative: true,
  live: true, // editors only; needs `live: true` on the site recipe
  onHydrate(store) {
    // Re-render components that attributes cannot express: slideshows, grids, lists.
  },
};

initLightbox();
initSlideshow(document.querySelector("[data-slideshow]"));
initYouTubeFacades(document);
await hydrateCms(config);
await initCmsEditor(config);
```

### Lighter public pages

`kitshn-cms/widgets.css` holds only the slideshow, lightbox and YouTube facade styles. Import it on public pages and
load `kitshn-cms/styles.css` with the editor, only for a signed-in editor or a `?draft=` view. Vite and Astro hoist
even a dynamic CSS import into the page's static CSS, so import the stylesheet as `?url` and inject the `<link>`:

```js
import "kitshn-cms/widgets.css";

async function loadEditor(config) {
  const { default: href } = await import("kitshn-cms/styles.css?url");
  const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href });
  document.head.append(link);
  const { initCmsEditor } = await import("kitshn-cms/editor");
  await initCmsEditor(config);
}
```

A slideshow can defer its hidden photos: give each hidden slide's `<img>` a `data-src` and no `src`. The slideshow
promotes the active slide, the next one and any slide whose dot or arrow is hovered or focused. A `src` already set
always wins over `data-src`, and hydration drops `data-src` whenever it sets or clears a photo.

### Skip the reads the build already did

When the build bakes live content into the HTML with `fetchLiveCmsContent`, pass its `manifest` as `builtManifest`.
If the live manifest still names the same immutable sections, `hydrateCms` reads only the manifest and patches
nothing (`runtime.builtMatch` and the `kcms:hydrated` detail's `builtMatch` are true). This works with `cache: false`.
It does not apply to a `?draft=` view, `previewMode`, a tab whose session cache painted another publish, or
`runtime.refresh()`, which always read the sections.

```js
await hydrateCms({ ...config, builtManifest: build.manifest, builtContent: build.content });
```

`builtContent` (the build's `content`) is optional. With it, `runtime.store` holds the live content on a build
match. Without it, which keeps the JSON out of client JS, `runtime.store` holds only the defaults while the page
keeps the baked content, so code that needs the values must read them from the page or wait for a refresh. Never
pass the manifest of a build that baked a draft, such as a PR preview built with `draftId`. Its HTML differs from
the live content that manifest names.

On a site that is not `authoritative`, a section the build baked and an editor has since reset is patched back to
its defaults.

For a full-page Studio, add `/admin/index.html`:

```js
import { mountCmsStudio } from "kitshn-cms/editor";
mountCmsStudio(document.querySelector("#studio"), config);
```

### Active Site recipe

Configure `cms`, `cms_drafts`, `cms_submissions`, `uploads` and any inbox collections in `kitshn.recipe.ts`. Give owners a `control` Wire.

```ts
site({
  output: "public",
  live: true,
  uploads: { enabled: true },
  collections: {
    // Live published content. Everyone may read; only `control` may write.
    cms: { rules: { read: "view", create: "control", update: "control", delete: "control" } },
    // Public shareable drafts (`draft-<slug>` metadata + `dsec-*` section rows).
    cms_drafts: { rules: { read: "view", create: "control", update: "control", delete: "control" } },
    // Agent draft submissions reviewed by owners in the Studio Drafts tab.
    cms_submissions: { rules: { read: "control", create: "use", update: "control", delete: "control" } },
    inquiries: {
      rules: { create: "view", read: "control", update: "control", delete: "control" },
      createRateLimit: { max: 3, windowSec: 60 },
    },
  },
});
```

Leave `createRateLimit` off `cms` and `cms_drafts`: one publish or draft save writes one row per changed section.

## Build-time fetch (`kitshn-cms/fetch`)

Use `kitshn-cms/fetch` in static site generators (such as Astro or Vite) so builds read live content directly from the production Active Site without committing content JSON to Git.

```js
import { createEmptyStore, fetchLiveCmsContent } from "kitshn-cms/fetch";
import { sections } from "./src/cms-config.js";

const { content, manifestRevision } = await fetchLiveCmsContent({
  siteOrigin: "https://site.example.com",
  collection: "cms",
  draftId: process.env.CMS_DRAFT_ID || null,
  rewriteUploadsOrigin: process.env.PREVIEW_MODE ? "https://site.example.com" : null,
  sections, // fallback structure from createEmptyStore(sections)
});
```

## Cross-origin PR redesign preview

On an isolated PR preview host (which has no production `SiteDO`), set `previewMode: true`, `trustedPreviewOrigins` (explicit production origins, never `"*"`), and `productionAdminUrl`:

```js
const previewConfig = {
  siteName: "Demo Woodshop",
  defaults: fetchedContent,
  sections,
  previewMode: true,
  trustedPreviewOrigins: ["https://site.example.com"],
  productionAdminUrl: "https://site.example.com/admin/",
};

await hydrateCms(previewConfig);
await initCmsEditor(previewConfig);
```

- **Standalone visit:** Shows a quiet banner linking back to `productionAdminUrl` and skips editing the preview card's empty `SiteDO`.
- **Embedded in production Studio:** `connectPreviewReceiver` sends `{ type: "kcms:preview-ready", path, schemaVersion, title? }` to the trusted origin (`title` is the page title when it has one; a `?draft=` host mirrors it into its tab title) and applies incoming `{ type: "kcms:preview-apply", data, baseOrigin }` messages live, rewriting relative `/_kitshn/uploads/...` URLs to `baseOrigin` so uploaded photos load directly from production R2.

## Attributes

Each value is `sectionId:path`. Paths use dots, `[n]` and `[key=value]`: `galleries:items[slug=wooden-bathtubs].en.title`. A `{ en, he }` value resolves to the element's closest `lang`. Missing values leave the element's existing markup intact.

| Attribute | Effect |
| --- | --- |
| `data-cms-text` | Sets `textContent`. |
| `data-cms-lines` | Renders newline-separated plain text with safe `<br>` elements (never `innerHTML`). |
| `data-cms-paragraphs` | Rebuilds `<p>` children from an array, reusing the cached first `<p>` template. |
| `data-cms-image` | Sets `src` and `alt` on `<img>` (explicit `""` clears `src`), and `width`/`height` where already declared. Drops stale `srcset`/`<source>`. Refuses unsafe URLs. |
| `data-cms-bg` | Sets CSS `background-image: url(...)` from a safe URL or `ImageValue` (explicit `""` clears it). |
| `data-cms-href` | Sets `href` on `<a>` (explicit `""` removes `href`). Refuses unsafe URLs; allows `mailto:` and `tel:`. |
| `data-cms-tel` | Derives a safe `tel:` `href` on `<a>` from a raw phone string. |
| `data-cms-mailto` | Derives a safe `mailto:` `href` on `<a>` from a raw email string. |
| `data-cms-gallery` | Clones the first child (or `[data-cms-gallery-item]`) as a template, or calls `config.renderGallery`. |
| `data-cms-show` | Toggles `hidden` from a boolean or truthy value (hides on `false`, `""`, `null` or `undefined`). |
| `data-cms-list` + `data-cms-renderer="name"` | Calls `config.renderers[name](el, value)`. |

## Field types

`text`, `textarea`, `paragraphs`, `number`, `boolean`, `url`, `email`, `phone`, `youtube`, `select`, `image`, `gallery`, `object`, `bilingual`, and `list` (with `fields` for object lists plus optional `filterBy`, or `of` for primitive lists such as string arrays).

## Storage & caching

- **Live store (`cms`):** One `manifest` row (`{ version, updatedAt, sections: { <sectionId>: <rowId> } }`) plus immutable `sec-<sectionId>-<stamp>` rows (`<= 240 KiB` each, under kitshn's 256 KiB row limit). Publishes write new rows create-only, swap `manifest` with `ifRevision`, then delete superseded rows.
- **Draft store (`cms_drafts`):** One metadata row `draft-<slug>` (`{ id, title, baseRevision, schemaVersion, code?, sections?, sectionKeys?, updatedAt }`) plus immutable `dsec-<slug>-<sec>-<stamp>` rows (`<= 240 KiB`). `loadDraft` resolves both `sectionKeys` (browser/large-safe writes) and inline `sections` (1-call agent writes), with `sectionKeys` taking precedence. `publishDraft` refuses with `{ ok: false, reason: "base_changed" }` if live `cms` changed since `baseRevision` unless `{ force: true }` is passed.
- **Session cache:** Tabs cache published live overrides in `sessionStorage` (`kcms:cache:v1:col:<collection>` or `kcms:cache:v1:kv`) for instant paint before manifest revalidation. Active drafts (`?draft=<slug>`) and `previewMode` never read or write the live cache.
- **Build match:** With `builtManifest`, an unchanged live manifest costs one manifest read and no section reads or patches. A cached paint of another publish falls back to the normal read, so the page never shows stale or empty content.
- **Images & HEIC:** Browser uploads resize to at most 1600 px and encode to WebP (or JPEG). HEIC/HEIF photos decode natively on Safari or lazily via `libheif-js` WASM on Chrome/Firefox/Android. Use **Settings → Clean unused uploads** to delete R2 uploads not referenced by live `cms` or any draft.

## Security

- **Access control:** Collection rules enforce `control` on every `cms` and `cms_drafts` write in kitshn itself; `me.canControl` is only a UI gate.
- **URL sanitization:** `sanitizeUrl` allows only `/path` (not `//host`), `./`, `../`, `#`, `https://`, `http://`, plus `mailto:`/`tel:` on links. `sanitizePreviewUrl` and `sanitizeOrigin` allow only `https://` or local `http://127.0.0.1` / `http://localhost` (never `"*"`).
- **Cross-origin preview isolation:** Both Studio and `connectPreviewReceiver` check exact `event.origin` and `event.source` (`iframe.contentWindow` / `window.parent`). Preview hosts never receive auth cookies or write access to production `SiteDO`.
- **Live sockets & sign-out:** Public pages open no `/_kitshn/live` socket (`live: true` subscribes only for `control` editors). *Sign Out* clears kitshn and Access cookies in place, forgets the session cache, and returns to the site.

## Modules

| Import | Main exports |
| --- | --- |
| `kitshn-cms/client` | `loadKitshnSdk`, `getMe`, `login`, `logout`, `kvGet`, `kvSet`, `kvDelete`, `subscribeKv`, `uploadImage`, `listUploads`, `listUploadsDetailed`, `deleteUpload`, `prepareImage`, `isImageFile`, `isHeicFile`, `submitCollectionRow`, `checkPendingSubmission`, `forgetPendingSubmission`, `getCollectionRow`, `addCollectionRow`, `listCollectionRows`, `patchCollectionRow`, `deleteCollectionRow`, `setKitshnSdk` |
| `kitshn-cms/hydrate` | `hydrateCms`, `connectPreviewReceiver`, `loadCmsStore`, `applyCmsToDom`, `saveCmsSections`, `sanitizeUrl`, `resolveStorage`, `readCmsCache`, `clearCmsCache` |
| `kitshn-cms/drafts` | `slugifyDraftId`, `isValidDraftId`, `draftRowId`, `newDraftSectionKey`, `sanitizePreviewUrl`, `sanitizeOrigin`, `getActiveDraftId`, `draftUrl`, `rewriteUploadUrls`, `collectReferencedUploadIds`, `listDrafts`, `loadDraft`, `saveDraft`, `deleteDraft`, `publishDraft`, `listSubmissions`, `applySubmission`, `dismissSubmission` |
| `kitshn-cms/fetch` | `fetchLiveCmsContent`, `createEmptyStore` |
| `kitshn-cms/editor` | `initCmsEditor`, `mountCmsStudio`, `createCmsSession` |
| `kitshn-cms/widgets` | `initSlideshow`, `initLightbox`, `initYouTubeFacades`, `parseYouTubeId` |
| `kitshn-cms/path` | `getByPath`, `setByPath`, `deleteByPath`, `cloneJson`, `deepMerge` |
| `kitshn-cms/schema` | `validateSchema`, `validateValue`, `fieldAtPath`, `defaultItemFor`, `defaultsForFields` |
| `kitshn-cms/state` | `editorReducer`, `createEditorStore`, `changesForSave`, `createBackup`, `parseBackup` |
| `kitshn-cms/inbox` | `whatsappUrl`, `mailtoUrl`, `parseItems`, `filterRows`, `foldText` |
| `kitshn-cms` | Everything above except `kitshn-cms/fetch` |
| `kitshn-cms/styles.css` | Scoped `.kcms-*` styles; brand them with `--cms-accent` and `--cms-accent-2` |
| `kitshn-cms/widgets.css` | The public widget subset of `styles.css`: slideshow, lightbox (with its scroll lock) and YouTube facades |

For agent workflows (`site.rows_mutate`, `cms_submissions`, uploads and PR preview links), read [SKILL.md](./SKILL.md).

## Develop

```sh
npm install         # TypeScript only, for declaration checks
npm run check       # tsc over .d.ts files, then node --test
npm run demo        # main demo on http://127.0.0.1:4321/examples/ + PR preview host on http://127.0.0.1:4322/
```

In the demo, add `?anon` for an anonymous visitor, `?lang=he` for Hebrew RTL, `?lang=ar` for Arabic RTL, `?authoritative=1` for authoritative mode, `?draft=<slug>` for a draft preview, or open `/examples/admin/` for the full-page Studio.

## License

MIT
