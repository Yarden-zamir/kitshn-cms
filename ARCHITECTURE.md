# kitshn-cms — Shared Core System & Full-Featured Content Editor for kitshn Active Sites

A lightweight, zero-dependency, schema-driven CMS core and interactive site runtime designed for static sites (Astro, Vite, plain HTML) deployed as **kitshn v3 Active Sites** (`place-edge` Cloudflare R2 + `SiteDO` SQLite).

## Goals

- **Zero external runtime dependencies**: Pure modern ESM JavaScript (`.js`) with complete hand-authored TypeScript declarations (`.d.ts`) so consumer repos can install directly via `"kitshn-cms": "github:Yarden-zamir/kitshn-cms#<sha>"` and run `npm ci && npm run build` with zero post-install build step.
- **Same core system across every site**:
  1. `kitshn-cms/client` — Runtime bridge to `/_kitshn/sdk.js` (`getMe`, `login`, `logout`, KV `get/set/delete` with `ifRevision` optimistic concurrency, R2 `uploadImage` with client-side resize/WebP compression, `collection` submit/list/patch/delete with 429 rate-limit handling, and graceful offline/preview fallback).
  2. `kitshn-cms/widgets` — Shared zero-dependency interactive UI primitives:
     - `initSlideshow(root)` — Crossfade hero slideshow with arrows, dots, swipe, pause-on-hover, keyboard, `prefers-reduced-motion`.
     - `initLightbox(options)` — Full-screen accessible photo lightbox with keyboard nav (`←`/`→`/`Esc`), touch swipe, zoom toggle (great for scanned letters & craftsmanship details), image counter, captions, and dynamic re-binding after live CMS edits.
     - `initYouTubeFacades(root)` — Lazy YouTube thumbnail cards that hydrate `youtube-nocookie.com` iframes only on click.
  3. `kitshn-cms/hydrate` — Live Content Hydrator (`hydrateCms(config)`):
     - Loads published overrides from kitshn KV (`cms-manifest` + per-section keys `cms-sec-<sectionId>`, keeping every key well below kitshn's 256 KiB KV limit).
     - Merges overrides over the site's static baseline data (`deepMerge`: objects merge, arrays replace) and patches the live DOM cleanly via declarative attributes (`data-cms-text`, `data-cms-paragraphs`, `data-cms-image`, `data-cms-href`, `data-cms-gallery`, `data-cms-show`, `data-cms-list` with `data-cms-renderer`) plus optional callbacks (`onHydrate`, `renderGallery`, `renderers`) for complex structures (e.g., Shop products, Home cards, Tour lists, FAQs).
     - Subscribes to `/_kitshn/live` when enabled so published edits reflect automatically across open tabs.
  4. `kitshn-cms/editor` — Full-Featured Content Editor, Inline Page Editor, Footer Login Trigger & Owner Inbox (`initCmsEditor(config)`):
     - **Discreet Footer Auth Slot**: Mounts a subtle `"Owner Login"` / `"כניסת מנהל"` button inside `[data-cms-auth-slot]` (at the bottom of each site's footer). Never clutters the public visual design.
     - **Auth Gate**: Calls `kitshn.me()`. When anonymous or lacking `control`, clicking the footer button triggers `kitshn.login()` (`/_kitshn/login`). When signed in with `control` (`me.canControl`), replaces the footer link with a subtle `"Edit Site"` / `"עריכת אתר"` trigger AND shows a compact floating bottom-corner Owner Bar (`Edit This Page`, `Content Studio`, `Inbox`, `Sign Out`).
     - **Inline On-Page Edit Mode**: Toggling `"Edit This Page"` highlights editable elements on the current page (`[data-cms-text]`, `[data-cms-paragraphs]`, `[data-cms-gallery]`, `[data-cms-image]`). Clicking any highlighted text opens a clean inline popover/editor right over the page; clicking a gallery opens the quick photo manager (upload/reorder/caption/delete); changes preview live on the page immediately and save atomically with `"Save & Publish"` or revert with `"Discard"`.
     - **Full-Featured Schema-Driven Content Studio**: Opens as a clean full-screen overlay modal (from the bottom toolbar on ANY page) OR mounts full-page at `/admin/`!
       - Renders a sidebar of all site **Sections** declared in `config.sections` PLUS **Collections / Inbox** tabs (`inquiries`, `orders`, etc.) declared in `config.collections`.
       - Supports rich field schemas:
         - `text`, `textarea`, `paragraphs` (multi-paragraph list with add/up/down/delete), `number`, `boolean`, `url`, `select`
         - `image` (preview + replace via `kitshn.upload` with client-side WebP compression + alt text)
         - `gallery` (visual thumbnail grid, drag/button reorder, multi-file upload via `kitshn.upload`, edit caption/alt, set cover, delete photo)
         - `bilingual` (EN + HE side-by-side or tabbed fields for multilingual sites)
         - `collection-items` / `array` (manage dynamic lists of items like Galleries, Tours, Products, FAQs, Videos, Home Cards, Press articles — with search, add new item, duplicate, reorder, delete!)
       - **Pro Studio Features**:
         - Full English (`en`) and Hebrew (`he`, RTL) editor UI localization!
         - CSS custom property theming (`--cms-accent`, `--cms-accent-2`, `--cms-surface`) so each site keeps its own brand warmth in the editor.
         - Undo / Redo stack per editing session + unsaved-changes confirmation guard.
         - Optimistic concurrency (`ifRevision`) on KV writes with clear conflict recovery prompt.
         - Full JSON Export / Import backup & per-section `"Reset to site defaults"` button.
         - **Unified Owner Inbox**: View, search, filter by status (`all` / `new` / `replied` / `archived`), update status (`ifRevision`), delete, and reply via Email or WhatsApp for every configured Active Site collection (`inquiries`, `orders`).

## KV Storage Layout (Within kitshn Limits)

- Each section stores its data under its own KV key `cms-sec-<sectionId>` (e.g., `cms-sec-site`, `cms-sec-pages`, `cms-sec-galleries`, `cms-sec-products`, `cms-sec-tours`, `cms-sec-jewelry`), staying well under the 256 KiB per-key limit.
- `cms-manifest` stores `{ version: number, updatedAt: string, sections: string[] }` so public page loads can check in **1 single small request** which sections have live overrides (0 extra fetches when no overrides exist!).
- Uploaded photos are stored via `kitshn.upload(file)` in R2 and referenced by their returned `/_kitshn/uploads/<id>` URL along with `width`, `height`, `alt`, and `uploadId`.

## Package Exports (`package.json`)

```json
{
  "name": "kitshn-cms",
  "version": "1.0.0",
  "type": "module",
  "exports": {
    ".": { "types": "./src/index.d.ts", "import": "./src/index.js" },
    "./client": { "types": "./src/client.d.ts", "import": "./src/client.js" },
    "./hydrate": { "types": "./src/hydrate.d.ts", "import": "./src/hydrate.js" },
    "./editor": { "types": "./src/editor.d.ts", "import": "./src/editor.js" },
    "./widgets": { "types": "./src/widgets.d.ts", "import": "./src/widgets.js" },
    "./styles.css": "./src/styles.css"
  }
}
```
