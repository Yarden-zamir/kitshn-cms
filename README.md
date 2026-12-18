# kitshn-cms

A content editor, live content hydrator, owner inbox and shared widgets for static sites that run as [kitshn](https://kitshn.com) Active Sites. Plain ES modules with hand-written TypeScript declarations and no runtime dependencies.

```json
"dependencies": { "kitshn-cms": "github:Yarden-zamir/kitshn-cms#<sha>" }
```

`npm ci && npm run build` in the site needs no extra step: the package ships its source as-is.

## What a site gets

- **Published edits on every page.** The site's own data files stay the defaults. Edits live in kitshn KV and patch the page after load through `data-cms-*` attributes. A page without edits makes one small request.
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
  live: true, // needs `live: true` on the site recipe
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

The site recipe needs `kv: true`, plus `live: true` for live updates, `uploads` for photos and a `collections` entry per inbox. Give owners a `control` Wire.

### Attributes

Each value is `sectionId:path`. Paths use dots, `[n]` and `[key=value]`: `galleries:items[slug=wooden-bathtubs].en.title`. A `{ en, he }` value resolves to the element's closest `lang`. When a value is missing, the element keeps its built-in content.

| Attribute | Effect |
| --- | --- |
| `data-cms-text` | Sets `textContent`. |
| `data-cms-paragraphs` | Rebuilds `<p>` children from an array, copying the first `<p>`'s attributes. |
| `data-cms-image` | Sets `src` and `alt` on the `<img>` (or its child), and `width`/`height` where the markup already declares them. Drops a stale `srcset` and `<source>`. |
| `data-cms-href` | Sets `href` on the `<a>` (or its child). |
| `data-cms-gallery` | Re-renders items by cloning the first child (or `[data-cms-gallery-item]`) as a template, or calls `config.renderGallery`. |
| `data-cms-show` | Toggles `hidden` from a boolean. |
| `data-cms-list` + `data-cms-renderer="name"` | Calls `config.renderers[name](el, value)`. |

### Schema

```js
export const sections = [
  {
    id: "galleries", // stored as KV key cms-sec-galleries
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

| KV key | Holds |
| --- | --- |
| `cms-manifest` | `{ version, updatedAt, sections: [ids] }` |
| `cms-sec-<id>` | The full data of one edited section, below 240 KiB (kitshn allows 256 KiB per key). |

Public pages read the manifest and only the sections it lists. *Save & Publish* writes each changed section with its read revision (`ifRevision`, or `ifVersion: 0` for a new key), then writes the manifest last. Public pages switch only after every section is stored. A stale revision stops the publish with a conflict banner; the draft stays until the owner exports it or reloads. *Reset to site defaults* deletes the section's key. An override merges over the defaults: objects merge key by key, arrays replace.

Photos go through `kitshn.upload` after the browser resizes them to at most 1600 px and re-encodes them as WebP (JPEG where WebP encoding is missing). GIF and SVG upload unchanged.

## Modules

| Import | Main exports |
| --- | --- |
| `kitshn-cms/client` | `loadKitshnSdk`, `getMe`, `login`, `logout`, `kvGet`, `kvSet`, `kvDelete`, `subscribeKv`, `uploadImage`, `deleteUpload`, `submitCollectionRow`, `listCollectionRows`, `patchCollectionRow`, `deleteCollectionRow`, `setKitshnSdk` |
| `kitshn-cms/hydrate` | `hydrateCms`, `loadCmsStore`, `applyCmsToDom`, `saveCmsSections` |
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
