# kitshn-cms

A content editor, live content hydrator, owner inbox and shared widgets for static sites that run as [kitshn](https://kitshn.com) Active Sites. Plain ES modules with hand-written TypeScript declarations. The one runtime dependency, the `libheif-js` HEIC decoder, loads only when an editor uploads a HEIC photo the browser cannot decode.

```json
"dependencies": { "kitshn-cms": "github:Yarden-zamir/kitshn-cms#<sha>" }
```

`npm ci && npm run build` in the site needs no extra step: the package ships its source as-is.

## What a site gets

- **Published edits on every page.** The site's own data files stay the defaults. Edits live in kitshn (a `control`-only collection or KV) and patch the page after load through `data-cms-*` attributes. A page without edits makes one small request. Each publish switches every page at once.
- **A quiet owner login** in the footer. Owners with `control` get a floating toolbar: *Edit Page*, *Content Studio*, *Inbox*, *Sign Out*.
- **Inline editing.** *Edit Page* outlines every editable element. Text and paragraphs open a popover with a live preview; photos and galleries open the Studio on that field. A save bar offers Undo, Discard and *Save & Publish*.
- **The Content Studio**, a modal on any page or a full page at `/admin/`. It renders forms from a schema: text, textarea, paragraphs, number, boolean, url, select, image, gallery, object, bilingual and list. It has undo/redo, conflict detection, JSON export/import and per-section reset.
- **An owner inbox** for Active Site collections such as `inquiries` and `orders`: search, status filters, status changes, delete, and email or WhatsApp replies.
- **Widgets**: a crossfade slideshow, an accessible lightbox with zoom, and YouTube facades.
- **English and Hebrew** editor UI, right-to-left aware throughout.

## Use it

```js
// src/cms.js — shared by every page
import { hydrateCms } from "kitshn-cms/hydrate";
import { initCmsEditor } from "kitshn-cms/editor";
import { initLightbox, initSlideshow, initYouTubeFacades } from "kitshn-cms/widgets";
import "kitshn-cms/styles.css";
import { defaults, sections, collections } from "./cms-config.js";

const config = {
  siteName: "Noam Zamir",
  locale: document.documentElement.lang, // "en" or "he": the editor UI language
  defaults, // { home: {...}, galleries: {...} } from the site's data files
  sections,
  collections,
  storage: { kind: "collection", collection: "cms" }, // recommended; omit for KV
  live: true, // editors only; needs `live: true` on the site recipe
  onHydrate(store) {
    // Re-render what attributes cannot express: slideshows, product grids, FAQ lists.
  },
};

initLightbox();
initSlideshow(document.querySelector("[data-slideshow]"));
initYouTubeFacades(document);
await hydrateCms(config);
await initCmsEditor(config);
```

```html
<h1 data-cms-text="home:en.welcomeTitle">Handmade wood, built to last</h1>
<div data-cms-paragraphs="home:en.intro"><p class="lead">First paragraph.</p></div>
<img data-cms-image="home:cover" src="/img/cover.jpg" alt="" />
<a data-cms-href="site:instagram" href="https://instagram.com/…">Instagram</a>
<div data-cms-gallery="galleries:items[slug=wooden-bathtubs].photos" data-lightbox-group="tubs">
  <figure><a data-lightbox-item href="/img/1.jpg"><img src="/img/1.jpg" alt="" /></a><figcaption></figcaption></figure>
</div>
<footer>… <div data-cms-auth-slot></div></footer>
```

For a full-page Studio, add `/admin/index.html`:

```js
import { mountCmsStudio } from "kitshn-cms/editor";
mountCmsStudio(document.querySelector("#studio"), config);
```

*Sign Out* clears the kitshn and Access cookies of the site in place, then opens the page the owner was on, or `siteUrl` (default `/`) from the full-page Studio, signed out. It also forgets the cached published content of the tab. If the session survives, it falls back to kitshn's full logout page. Call `logout(returnTo)` from `kitshn-cms/client` to do the same from your own button.

The site recipe needs a `cms` collection that only `control` can write (or `kv: true` for KV storage), plus `live: true` for live updates, `uploads` for photos and a `collections` entry per inbox. Give owners a `control` Wire.

```ts
site({
  output: "public",
  live: true,
  uploads: { enabled: true },
  collections: {
    // Published content. Everyone may read it; kitshn refuses every write that lacks control.
    cms: { rules: { read: "view", create: "control", update: "control", delete: "control" } },
    inquiries: {
      rules: { create: "view", read: "control", update: "control", delete: "control" },
      createRateLimit: { max: 3, windowSec: 60 },
    },
  },
});
```

Leave `createRateLimit` off the `cms` collection: one publish creates one row per changed section.

### Attributes

Each value is `sectionId:path`. Paths use dots, `[n]` and `[key=value]`: `galleries:items[slug=wooden-bathtubs].en.title`. A `{ en, he }` value resolves to the element's closest `lang`. When a value is missing, the element keeps its built-in content.

| Attribute | Effect |
| --- | --- |
| `data-cms-text` | Sets `textContent`. |
| `data-cms-paragraphs` | Rebuilds `<p>` children from an array, copying the first `<p>`'s attributes. |
| `data-cms-image` | Sets `src` and `alt` on the `<img>` (or its child), and `width`/`height` where the markup already declares them. Drops a stale `srcset` and `<source>`. Ignores an unsafe `src` (see [Security](#security)). |
| `data-cms-href` | Sets `href` on the `<a>` (or its child). Ignores an unsafe URL; allows `mailto:` and `tel:`. |
| `data-cms-gallery` | Re-renders items by cloning the first child (or `[data-cms-gallery-item]`) as a template, or calls `config.renderGallery`. |
| `data-cms-show` | Toggles `hidden` from a boolean. |
| `data-cms-list` + `data-cms-renderer="name"` | Calls `config.renderers[name](el, value)`. |

### Schema

```js
export const sections = [
  {
    id: "galleries", // the manifest maps "galleries" to its published entry
    label: { en: "Galleries", he: "גלריות" },
    page: "/galleries/",
    fields: [
      {
        key: "items",
        type: "list",
        itemLabel: "{locale}.title",
        itemImage: "photos[0]",
        defaultItem: { slug: "new", en: { title: "" }, he: { title: "" }, photos: [] },
        fields: [
          { key: "slug", type: "text", required: true },
          { type: "bilingual", fields: [{ key: "title", type: "text" }] }, // en.title, he.title
          { key: "photos", type: "gallery" },
        ],
      },
    ],
  },
];

export const collections = [{ name: "inquiries", label: { en: "Inquiries", he: "פניות" } }];
```

`src/schema.d.ts` documents every field option. `validateSchema(config)` lists configuration problems; the editor logs them on start.

## Storage

Choose the backend with `config.storage`. Both hold the same layout.

| `storage` | Manifest | Section entries | Who can publish |
| --- | --- | --- | --- |
| `{ kind: "collection", collection: "cms" }` | row `manifest` | rows `sec-<sectionId>-<stamp>`, data `{ sectionId, value }` | Callers with `control`. kitshn enforces the collection rules on every write. |
| `{ kind: "kv" }` (default) | key `cms-manifest` | keys `cms-sec-<sectionId>-<stamp>` | Any Member with `use`. kitshn allows `use` to write shared KV, so the editor's `control` check is only a UI gate. |

Use the collection backend for new sites. KV remains the default so existing sites keep working without a recipe change. Switching backends starts from an empty store: export a backup in the Studio before you switch, then import it.

The manifest is `{ version, updatedAt, sections: { <sectionId>: <entry key> } }`. Each section entry is immutable and stays below 240 KiB (kitshn allows 256 KiB per value). Public pages read the manifest and only the entries it names.

### Session cache

Each tab keeps the published overrides it last read in sessionStorage, under `kcms:cache:v1:kv` or `kcms:cache:v1:col:<collection>`. On the next page, `hydrateCms` paints them before it sends any request (`reason: "cache"`), then revalidates:

- It always reads the manifest.
- Entry keys are immutable, so it reuses every cached section whose key the manifest still names and fetches only the others. An unchanged manifest costs one request and patches nothing twice.
- A legacy `cms-sec-<id>` key can change in place, so it is always fetched.
- When the server no longer overrides a cached section, the section goes back to its defaults and the entry is removed. A field without a default keeps the cached value until the next page load.
- If the manifest read fails, the cached content stays on the page.

`onHydrate`, `renderGallery` and named renderers first run with `reason: "cache"`. They run again with `"load"` only for sections that changed. `kcms:hydrated` fires for both reasons.

*Save & Publish* writes the new manifest and values through to the cache. If the cache lacks an unchanged section, the publish removes the entry instead, and the next page reads everything again. The cache holds only published content, never drafts, inbox rows or `kitshn.me()`. A missing, full or throwing sessionStorage only loses the cache. Set `cache: false` to turn it off, and call `clearCmsCache(storage)` to forget it. *Sign Out* in the editor already does.

*Save & Publish* runs in three steps:

1. Write each changed section to a new entry. The write is create-only, so a published entry never changes.
2. Swap the manifest with one conditional write: `ifRevision` of the manifest that was read, or `ifVersion: 0` for the first publish.
3. Delete the entries the previous manifest named and the new one does not.

Readers see either the whole previous version or the whole new one. If step 1 or 2 fails, the published manifest is unchanged and the publish deletes its new entries. After a lost reply in step 2, it keeps them, because the manifest may name them. If another editor published first, step 2 fails with a conflict; the draft stays until the owner exports it or reloads. A failed delete in step 3 does not fail the publish; the result lists it in `cleanupFailed`. *Reset to site defaults* removes the section from the manifest in step 2 and deletes its entry in step 3. An override merges over the defaults: objects merge key by key, arrays replace.

A KV manifest from an earlier version stores `sections` as a list of ids. It still reads: each id maps to its old key `cms-sec-<id>`. The next publish writes the new format and deletes the old keys it replaces.

Photos go through `kitshn.upload` after the browser resizes them to at most 1600 px and re-encodes them as WebP (JPEG where WebP encoding is missing). GIF and SVG upload unchanged.

iPhone photos often arrive as HEIC, which only Safari can show. Safari converts them with its own decoder. Chrome, Firefox and Android browsers load the `libheif-js` WASM decoder (about 730 KB gzipped) on the first HEIC upload and convert the photo to WebP or JPEG. Visitors and other uploads never load it. `isHeicFile` recognizes HEIC by MIME type, by `.heic`/`.heif`/`.hif` extension or by the file's `ftyp` brand. A photo that is not JPEG, PNG, WebP or AVIF and cannot be converted, such as a damaged HEIC, TIFF outside Safari or camera RAW, fails with `CmsError` code `unsupported_image` and is never uploaded.

Vite and Astro put the decoder in its own chunk and warn that it is larger than 500 kB. Raise `build.chunkSizeWarningLimit` to silence the warning. Pages that load these modules without a bundler need an import map entry for `libheif-js/`, as in `examples/`.

## Security

- **URLs.** Before it sets an `href`, an image `src` or a gallery link, the hydrator passes the value through `sanitizeUrl`. It allows `/path` (not `//host`), `./`, `../`, `#fragment`, `https://` and `http://`. Links may also use `mailto:` and `tel:`. It refuses `javascript:`, `data:`, `blob:`, `vbscript:`, other schemes, protocol-relative URLs and control characters. The element then keeps its built-in value. Call `sanitizeUrl(url, { allowMailTel })` in `onHydrate` and renderers too.
- **Live updates.** `hydrateCms` opens no `/_kitshn/live` socket by default. A live socket shares the names of signed-in visitors through presence and counts toward the Site's anonymous socket limit. With `live: true`, only a caller with `control` subscribes, so editors still see other editors' publishes and conflicts. Other visitors see new content on their next page load. A page can still opt a visitor in with `runtime.startLive()`.
- **Form submissions.** `submitCollectionRow` uses kitshn's recoverable create when `kitshn.me()` offers `recovery` (HTTPS, or a signed-in caller). It stores the `prepareAdd()` handle in sessionStorage before it sends any data. It stores a SHA-256 digest of the data, never the data itself. If the reply is lost, the result has `pending: true`. The same call with the same data then returns the original row id instead of adding a second order. `checkPendingSubmission(collection)` asks kitshn what happened after a reload. A refused first attempt (4xx or paused) clears the handle. On plain HTTP, with an older SDK or with `{ recoverable: false }`, it falls back to `add()`.

## Modules

| Import | Main exports |
| --- | --- |
| `kitshn-cms/client` | `loadKitshnSdk`, `getMe`, `login`, `logout`, `kvGet`, `kvSet`, `kvDelete`, `subscribeKv`, `uploadImage`, `prepareImage`, `isImageFile`, `isHeicFile`, `deleteUpload`, `submitCollectionRow`, `checkPendingSubmission`, `forgetPendingSubmission`, `getCollectionRow`, `addCollectionRow`, `listCollectionRows`, `patchCollectionRow`, `deleteCollectionRow`, `setKitshnSdk` |
| `kitshn-cms/hydrate` | `hydrateCms`, `loadCmsStore`, `applyCmsToDom`, `saveCmsSections`, `sanitizeUrl`, `resolveStorage`, `readCmsCache`, `clearCmsCache` |
| `kitshn-cms/editor` | `initCmsEditor`, `mountCmsStudio`, `createCmsSession` |
| `kitshn-cms/widgets` | `initSlideshow`, `initLightbox`, `initYouTubeFacades`, `parseYouTubeId` |
| `kitshn-cms/path` | `getByPath`, `setByPath`, `deleteByPath`, `cloneJson`, `deepMerge` |
| `kitshn-cms/schema` | `validateSchema`, `validateValue`, `fieldAtPath`, `defaultItemFor` |
| `kitshn-cms/state` | `editorReducer`, `createEditorStore`, `changesForSave`, `createBackup`, `parseBackup` |
| `kitshn-cms/inbox` | `whatsappUrl`, `mailtoUrl`, `parseItems`, `filterRows` |
| `kitshn-cms` | Everything above |
| `kitshn-cms/styles.css` | Scoped `.kcms-*` styles; brand them with `--cms-accent` and `--cms-accent-2` |

Outside a kitshn host (a static preview, SSR or tests), `/_kitshn/sdk.js` fails to load and every helper falls back: `getMe()` reports `available: false`, reads return the defaults, and `submitCollectionRow` resolves `{ ok: false, reason: "unavailable" }`.

## Develop

```sh
npm install         # TypeScript only, for the declaration check
npm run check       # tsc over the .d.ts files, then node --test
npm run demo        # http://localhost:4321/examples/ with a mock /_kitshn/sdk.js
```

In the demo, add `?anon` to be a visitor, `?lang=he` for Hebrew, `#cms-studio` or `#cms-edit` to open the editor, and use `/examples/admin/` for the full-page Studio.

## License

MIT
