// Compile-only checks: the package resolves through its own exports map and the declarations fit together.
import {
  checkPendingSubmission,
  CmsError,
  getMe,
  isHeicFile,
  isImageFile,
  kvGet,
  kvSet,
  listUploads,
  listUploadsDetailed,
  submitCollectionRow,
  uploadImage,
  type CollectionRow,
  type KitshnSdk,
  type SubmitResult,
} from "kitshn-cms/client";
import {
  applySubmission,
  collectReferencedUploadIds,
  deleteDraft,
  dismissSubmission,
  draftUrl,
  getActiveDraftId,
  listDrafts,
  listSubmissions,
  loadDraft,
  publishDraft,
  rewriteUploadUrls,
  sanitizePreviewUrl,
  saveDraft,
  slugifyDraftId,
  type CmsDraftRecord,
  type DraftsConfig,
} from "kitshn-cms/drafts";
import { createEmptyStore, fetchLiveCmsContent } from "kitshn-cms/fetch";
import { initCmsEditor, mountCmsStudio, type EditorConfig } from "kitshn-cms/editor";
import {
  applyCmsToDom,
  clearCmsCache,
  connectPreviewReceiver,
  hydrateCms,
  loadCmsStore,
  readCmsCache,
  sanitizeUrl,
  saveCmsSections,
  type CmsCacheEntry,
  type CmsConfig,
  type HydrateReason,
  type CmsSaveError,
  type CmsStorage,
} from "kitshn-cms/hydrate";
import { getByPath, setByPath } from "kitshn-cms/path";
import { foldText } from "kitshn-cms/inbox";
import { resolveSelectOptions, validateSchema, validateSection, type SectionSchema } from "kitshn-cms/schema";
import { changesForSave, createEditorStore } from "kitshn-cms/state";
import { initLightbox, initSlideshow, initYouTubeFacades } from "kitshn-cms/widgets";
import * as all from "kitshn-cms";

const sections: SectionSchema[] = [
  {
    id: "home",
    label: { en: "Home", he: "בית" },
    page: "/",
    fields: [
      { type: "bilingual", fields: [{ key: "welcomeTitle", type: "text" }, { key: "intro", type: "paragraphs" }] },
      { key: "hero", type: "gallery", captions: false, localizedAlt: true, captionLabel: { en: "Credit", he: "קרדיט" } },
      { key: "cover", type: "image", valueFormat: "object", localizedAlt: true },
      { key: "showBanner", type: "boolean" },
      { key: "email", type: "email" },
      { key: "phone", type: "phone" },
      { key: "video", type: "youtube" },
      { key: "tags", type: "list", of: { type: "text" } },
      { key: "layout", type: "select", options: ["grid", { value: "list", label: { en: "List", he: "רשימה", ar: "قائمة" } }] },
      { key: "dynCat", type: "select", optionsFrom: { section: "home", path: "tours", valueKey: "slug", labelKey: "{locale}.title" } },
      {
        key: "tours",
        type: "list",
        uniqueKey: "slug",
        filterBy: "category",
        itemLabel: "{locale}.title",
        itemImage: "photos[0]",
        defaultItem: () => ({ slug: "new-tour", en: { title: "" }, he: { title: "" }, photos: [] }),
        fields: [
          { key: "slug", type: "text", required: true, pattern: "^[a-z0-9-]+$" },
          { type: "bilingual", requiredLocales: ["en"], requireOneOf: ["en", "he"], fields: [{ key: "title", type: "text" }] },
          { key: "priceIls", type: "number", min: 0, unit: "₪" },
          { key: "photos", type: "gallery" },
          { key: "details", type: "object", fields: [{ key: "url", type: "url" }] },
          { key: "name", type: "bilingual", of: { type: "textarea" } },
        ],
      },
    ],
  },
];

const config: EditorConfig = {
  siteName: "Example",
  locale: "he",
  defaults: { home: { en: { welcomeTitle: "Hi" }, he: { welcomeTitle: "שלום" } } },
  sections,
  collections: [{ name: "inquiries", label: "Inquiries", emailField: "email", fields: [{ key: "message", format: "multiline" }] }],
  live: true,
  storage: { kind: "collection", collection: "cms" },
  authoritative: true,
  drafts: { collection: "cms_drafts", submissionsCollection: "cms_submissions", param: "draft", schemaVersion: 1 },
  trustedPreviewOrigins: ["https://site.example.com"],
  previewMode: false,
  previewPages: [{ path: "/", label: { en: "Home", he: "בית" } }],
  productionAdminUrl: "https://site.example.com/admin/",
  onHydrate(store, ctx) {
    const href: string | null = sanitizeUrl(store.site?.instagram, { allowMailTel: true });
    void href;
    const title: string | undefined = store.home?.en?.welcomeTitle;
    void title;
    void ctx.reason;
  },
  renderGallery(el, items) {
    el.setAttribute("data-count", String(items.length));
    return false;
  },
};
const asCms: CmsConfig = config;

async function main(): Promise<void> {
  const me = await getMe();
  if (me.canControl) {
    const ed = await initCmsEditor(config);
    await ed.openStudio({ focus: { sectionId: "home", path: "cover", kind: "image" } });
  }
  const admin = document.querySelector<HTMLElement>("#admin");
  if (admin) await mountCmsStudio(admin, config);
  const entry = await kvGet<{ version: number }>("cms-manifest");
  if (entry) await kvSet("cms-manifest", entry.value, { ifRevision: entry.revision ?? undefined });
  const result: SubmitResult = await submitCollectionRow("inquiries", { name: "A", email: "a@example.com" });
  if (!result.ok && result.reason === "rate_limited") void result.retryAfterSec;
  const order = await submitCollectionRow("orders", { item: "bowl" }, { recoverable: true, pendingKey: "shop.pending" });
  if (!order.ok && order.pending) {
    const status = await checkPendingSubmission("orders", { pendingKey: "shop.pending" });
    if (status.status === "committed") void status.id;
  }
  const file = new File([], "a.jpg", { type: "image/jpeg" });
  const up = await uploadImage(file, { maxDim: 1200, onStage: (s) => void s });
  const heic: boolean = isImageFile(file) && (await isHeicFile(file));
  void heic;
  const unsupported = new CmsError("x", { code: "unsupported_image" });
  void unsupported;
  const src: string = up.src;
  void src;
  const loaded = await loadCmsStore(asCms, { allSections: true });
  const store = createEditorStore({ base: loaded.store, defaults: loaded.defaults });
  store.dispatch({ type: "set", sectionId: "home", path: "tours[slug=ramadan-nights].priceIls", value: 120 });
  store.dispatch({ type: "revert-section", sectionId: "home", value: loaded.store.home });
  const kvStorage: CmsStorage = { kind: "kv" };
  try {
    const saved = await saveCmsSections(changesForSave(store.getState()), loaded, { storage: kvStorage });
    const key: string | undefined = saved.manifest.sections["home"];
    const retired: string[] = saved.retired;
    void key;
    void retired;
  } catch (error) {
    const e = error as CmsSaveError;
    if (e.isConflict) void e.savedMeta?.manifestRevision;
  }
  applyCmsToDom(loaded.store, asCms, document);
  const runtime = await hydrateCms({ ...asCms, cache: false });
  runtime.startLive();
  const cached: CmsCacheEntry | null = readCmsCache(asCms.storage);
  if (cached) await loadCmsStore(asCms, { cached });
  const reason: HydrateReason = "cache";
  void reason;
  clearCmsCache();
  runtime.stop();
  const title = getByPath<string>(loaded.store, "home.en.welcomeTitle");
  const next = setByPath(loaded.store, ["home", "en", "welcomeTitle"], title ?? "");
  void next;
  const problems: string[] = validateSchema({ sections });
  const secProblems = validateSection(sections[0], loaded.store.home, asCms, loaded.store);
  const dynOpts = resolveSelectOptions({ optionsFrom: { section: "home", path: "tours", valueKey: "slug", labelKey: "{locale}.title" } }, loaded.store, asCms, "he");
  void [problems, secProblems, dynOpts];
  const show = initSlideshow(document.querySelector("[data-slideshow]"), { interval: 5000 });
  show.goTo(1);
  const lb = initLightbox();
  lb.open([{ src: "/a.jpg", caption: "A" }]);
  initYouTubeFacades(document).refresh();
  const row: CollectionRow = { id: "x", data: {}, version: 1, createdAt: 0, updatedAt: 0 };
  void row;
  const uploads = await listUploads();
  const detailedUploads = await listUploadsDetailed();
  const folded: string = foldText("שָׁלוֹם");
  void [uploads, detailedUploads, folded];
  const draftCfg: DraftsConfig = { collection: "cms_drafts" };
  void draftCfg;
  const slug: string = slugifyDraftId("Spring Launch");
  const active: string | null = getActiveDraftId("?draft=spring-launch");
  const url: string = draftUrl(slug, "https://site.example.com/");
  const safePrev: string | null = sanitizePreviewUrl("https://pr-1.example.com/");
  const rewritten = rewriteUploadUrls({ img: "/_kitshn/uploads/u1" }, "https://site.example.com");
  const refs: Set<string> = collectReferencedUploadIds([rewritten]);
  const drafts = await listDrafts(asCms);
  const loadedDraft = await loadDraft(asCms, slug);
  const savedDraft = await saveDraft(asCms, { id: slug, title: "Spring Launch", sections: { home: {} } });
  const pubRes = await publishDraft(asCms, slug, { force: false, keepDraft: true, clearPromoted: true });
  if (!pubRes.ok && pubRes.reason === "base_changed") void pubRes.currentRevision;
  await deleteDraft(asCms, slug);
  const subs = await listSubmissions(asCms);
  if (subs[0]) {
    await applySubmission(asCms, subs[0].rowId);
    await dismissSubmission(asCms, subs[0].rowId);
  }
  const emptyStore = createEmptyStore(sections);
  const fetched = await fetchLiveCmsContent({
    siteOrigin: "https://site.example.com",
    draftId: active,
    locales: ["he", "ar"],
    rewriteUploadsOrigin: "https://site.example.com",
  });
  const stopPreview = connectPreviewReceiver(runtime);
  stopPreview();
  const sampleDraft: CmsDraftRecord = { id: slug, title: "Spring", baseRevision: null, schemaVersion: 1, updatedAt: "" };
  void [url, safePrev, refs, drafts, loadedDraft, savedDraft, emptyStore, fetched, sampleDraft];
  const sdk: KitshnSdk | null = await all.loadKitshnSdk();
  void sdk;
}
void main;
