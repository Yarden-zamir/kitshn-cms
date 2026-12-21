import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { setKitshnSdk } from "../src/client.js";
import { saveDraft } from "../src/drafts.js";
import { initCmsEditor, mountCmsStudio } from "../src/editor.js";
import { clearCmsCache } from "../src/hydrate.js";
import { canUndo, createBackup, isDirty } from "../src/state.js";
import { installTestDom } from "./helpers/interactive-dom.js";
import { createMockSdk, MockKitshnError, seedRow } from "./helpers/mock-sdk.js";

const OWNER = { signedIn: true, canView: true, canControl: true, name: "Owner", level: "control" };
const STORAGE = { kind: "collection", collection: "cms" };

let env = null;
const savedGlobals = {};

function setGlobal(name, value) {
  if (!(name in savedGlobals)) savedGlobals[name] = Object.getOwnPropertyDescriptor(globalThis, name) ?? null;
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function setupBrowserEnv(href = "https://site.example/admin/") {
  env = installTestDom();
  const url = new URL(href);
  const nav = [];
  const loc = {
    get href() {
      return url.href;
    },
    set href(v) {
      nav.push(["href", v]);
    },
    get origin() {
      return url.origin;
    },
    get pathname() {
      return url.pathname;
    },
    get search() {
      return url.search;
    },
    get hash() {
      return url.hash;
    },
    assign(v) {
      nav.push(["assign", v]);
      url.href = new URL(v, url).href;
    },
    reload() {
      nav.push(["reload"]);
    },
  };
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  env.win.innerWidth = 1280;
  env.win.innerHeight = 800;
  env.win.location = loc;
  setGlobal("location", loc);
  setGlobal("sessionStorage", storage);
  setGlobal("history", {
    replaceState(_s, _t, next) {
      url.href = new URL(next, url).href;
    },
  });
  return { nav, mem, url };
}

afterEach(() => {
  env?.restore();
  env = null;
  for (const [name, desc] of Object.entries(savedGlobals)) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else delete globalThis[name];
    delete savedGlobals[name];
  }
  setKitshnSdk(undefined);
  delete globalThis.__kitshnCms;
  clearCmsCache(STORAGE);
  clearCmsCache({ kind: "kv" });
});

const catalogConfig = {
  locale: "en",
  siteName: "MySite",
  storage: STORAGE,
  defaults: {
    catalog: {
      products: [
        { slug: "bowl", name: "Olive Bowl", price: 120 },
        { slug: "cup", name: "Clay Cup", price: 45 },
      ],
      heroImg: { src: "/hero.jpg", alt: "Hero" },
    },
    home: {
      title: "Welcome",
      intro: ["First paragraph", "Second paragraph"],
    },
  },
  sections: [
    {
      id: "catalog",
      label: "Catalog",
      fields: [
        {
          key: "products",
          type: "list",
          label: "Products",
          uniqueKey: "slug",
          itemLabel: "name",
          fields: [
            { key: "slug", type: "text", label: "Slug" },
            { key: "name", type: "text", label: "Name" },
            { key: "price", type: "number", label: "Price" },
          ],
        },
      ],
    },
    {
      id: "home",
      label: "Home",
      fields: [
        { key: "title", type: "text", label: "Title" },
        { key: "intro", type: "paragraphs", label: "Intro" },
      ],
    },
  ],
};

test("Studio focus on list[slug=...] renders structured renderFields (never [object Object]) and preserves focus.kind", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const sdk = createMockSdk({ me: OWNER });
  setKitshnSdk(sdk);
  const container = env.doc.createElement("div");
  env.doc.body.append(container);

  const ctrl = await mountCmsStudio(container, catalogConfig);
  await ctrl.openStudio({ focus: { sectionId: "catalog", path: "products[slug=bowl]" } });

  const inputs = container.querySelectorAll(".kcms-pane input");
  assert.equal(inputs.length, 3, "renders all 3 object child fields instead of one text box");
  assert.equal(
    inputs.some((i) => i.value === "[object Object]"),
    false,
    "never renders [object Object]",
  );
  const nameInput = inputs.find((i) => i.value === "Olive Bowl");
  assert.ok(nameInput);
  nameInput.value = "Carved Olive Bowl";
  nameInput.dispatchEvent({ type: "input" });
  assert.deepEqual(ctrl.session.state.current.catalog.products[0], {
    slug: "bowl",
    name: "Carved Olive Bowl",
    price: 120,
  });

  // Unschematized target with kind: "image" stays an image field, not a plain text input.
  await ctrl.openStudio({ focus: { sectionId: "catalog", path: "heroImg", kind: "image" } });
  assert.ok(container.querySelector(".kcms-pane .kcms-image"), "renders image widget for kind=image");
  ctrl.destroy();
});

test("break-coalesce on input blur does NOT replace Studio header buttons so Click #1 succeeds", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const sdk = createMockSdk({ me: OWNER });
  setKitshnSdk(sdk);
  const container = env.doc.createElement("div");
  env.doc.body.append(container);

  const ctrl = await mountCmsStudio(container, catalogConfig);
  await ctrl.openStudio({ section: "home" });

  const titleInput = container.querySelector('.kcms-pane input[type="text"]');
  const publishBtn = container.querySelector(".kcms-head-primary-btn");
  assert.ok(titleInput && publishBtn);
  assert.equal(publishBtn.disabled, true);

  // Type into input -> Publish enables on the EXACT SAME button DOM node!
  titleInput.value = "First Click Saved";
  titleInput.dispatchEvent({ type: "input" });
  assert.equal(container.querySelector(".kcms-head-primary-btn"), publishBtn, "same DOM node after input");
  assert.equal(publishBtn.disabled, false);

  // Blur input (fires endTyping -> break-coalesce) -> button MUST NOT be detached or recreated!
  titleInput.dispatchEvent({ type: "blur" });
  assert.equal(container.querySelector(".kcms-head-primary-btn"), publishBtn, "same DOM node after blur");
  assert.ok(container.contains(publishBtn), "button stayed attached in DOM");

  // Click #1 publishes immediately!
  publishBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(isDirty(ctrl.session.state), false, "Click #1 published cleanly");
  assert.equal(ctrl.session.state.base.home.title, "First Click Saved");
  ctrl.destroy();
});

test("Sign Out guards dirty edits before clearing cache or calling logout, and strips ?draft= on confirm", async () => {
  const { nav } = setupBrowserEnv("https://site.example/about?draft=spring#cms-edit");
  setGlobal("fetch", async () => new Response(null, { status: 204 }));
  const sdk = createMockSdk({ me: OWNER });
  // Create draft so session loads cleanly.
  setKitshnSdk(sdk);
  await saveDraft(catalogConfig, { id: "spring", title: "Spring", sections: { home: { title: "Spring Draft", intro: ["A"] } } });

  const ctrl = await initCmsEditor(catalogConfig);
  await ctrl.session.ensureLoaded();
  ctrl.session.set("home", "title", "Unsaved Edit");
  assert.equal(isDirty(ctrl.session.state), true);

  const signOutBtn = env.doc.querySelectorAll(".kcms-toolbar button").find((b) => b.textContent.includes("Sign Out"));
  assert.ok(signOutBtn);

  // 1. Click Sign Out -> opens confirmDialog; cancel leaves logout UNCALLED!
  const callsBefore = sdk.calls.length;
  signOutBtn.click();
  await new Promise((r) => setTimeout(r, 5));
  const cancelBtn = env.doc.querySelector(".kcms-dialog-actions button");
  assert.ok(cancelBtn, "dirty-state confirmation dialog opened");
  cancelBtn.click();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sdk.calls.length, callsBefore, "cancelling Sign Out never touches server logout");
  assert.equal(nav.length, 0);

  // 2. Click Sign Out again and confirm -> strips ?draft=spring from return URL!
  // Switch mock me() to signed-out after logout so logout() navigates cleanly via location.assign.
  sdk.me = async () => ({ signedIn: false, canView: true, canControl: false, level: "view" });
  signOutBtn.click();
  await new Promise((r) => setTimeout(r, 5));
  const dangerConfirm = env.doc.querySelector(".kcms-dialog-actions .kcms-btn-danger");
  assert.ok(dangerConfirm);
  dangerConfirm.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(nav, [["assign", "/about"]], "?draft= and #cms-edit stripped from sign-out return URL");
  ctrl.destroy();
});

test("409 conflict banner confirms before reload, offers Save as New Draft, and keeps Draft Fork enabled", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const baseSdk = createMockSdk({ me: OWNER });
  let forceConflict = false;
  const conflictSdk = {
    ...baseSdk,
    collection(name) {
      const col = baseSdk.collection(name);
      return {
        ...col,
        async add(...args) {
          if (forceConflict) throw new MockKitshnError(409, "Revision conflict");
          return col.add(...args);
        },
        async patch(...args) {
          if (forceConflict) throw new MockKitshnError(409, "Revision conflict");
          return col.patch(...args);
        },
      };
    },
  };
  setKitshnSdk(conflictSdk);

  const container = env.doc.createElement("div");
  env.doc.body.append(container);
  const ctrl = await mountCmsStudio(container, catalogConfig);
  await ctrl.openStudio({ section: "home" });

  // Live 409 conflict -> banner has Reload (confirmDialog-guarded) + Save as New Draft!
  ctrl.session.set("home", "title", "Conflicting Live Edit");
  forceConflict = true;
  assert.equal(await ctrl.session.save(), false);
  assert.equal(ctrl.session.status.conflict, true);

  const bannerBtns = container.querySelectorAll(".kcms-studio-banners .kcms-banner-warn button");
  const reloadBtn = bannerBtns.find((b) => b.textContent.includes("Reload"));
  const forkBtn = bannerBtns.find((b) => b.textContent.includes("Save as New Draft"));
  assert.ok(reloadBtn, "Reload button in 409 banner");
  assert.ok(forkBtn, "Save as New Draft button in 409 banner");

  // Clicking Reload opens confirmDialog; cancelling preserves dirty edits!
  reloadBtn.click();
  await new Promise((r) => setTimeout(r, 5));
  const cancelReload = env.doc.querySelector(".kcms-dialog-actions button");
  assert.ok(cancelReload, "Reload on 409 requires confirmation");
  cancelReload.click();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctrl.session.state.current.home.title, "Conflicting Live Edit", "edits preserved on cancel");

  // Draft 409 conflict -> primary Save button stays ENABLED so user can Fork!
  forceConflict = false;
  await saveDraft(catalogConfig, { id: "spring", title: "Spring", sections: { home: { title: "Draft Base", intro: ["A"] } } });
  await ctrl.session.switchDraft("spring");
  ctrl.session.set("home", "title", "Conflicting Draft Edit");
  forceConflict = true;
  const upd = await ctrl.session.updateCurrentDraft();
  assert.equal(upd.ok, false);
  assert.equal(upd.isConflict, true);
  assert.equal(ctrl.session.status.conflict, true);

  const primaryBtn = container.querySelector(".kcms-head-primary-btn");
  assert.equal(primaryBtn.disabled, false, "Draft Save button stays enabled on 409 so Fork stays reachable");
  ctrl.destroy();
});

test("Cross-site and 0-section backup import protection in Settings", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const sdk = createMockSdk({ me: OWNER });
  setKitshnSdk(sdk);
  const container = env.doc.createElement("div");
  env.doc.body.append(container);

  const ctrl = await mountCmsStudio(container, catalogConfig);
  await ctrl.openStudio({ settings: true });

  // Helper to click "Import backup" and supply a mock File to the hidden <input type="file">.
  const triggerImport = async (jsonObj) => {
    const importBtn = container.querySelectorAll(".kcms-pane button").find((b) => b.textContent.includes("Import backup"));
    assert.ok(importBtn);
    importBtn.click();
    await new Promise((r) => setTimeout(r, 5));
    const fileInput = env.doc.body.querySelector('input[type="file"]');
    assert.ok(fileInput);
    const file = new File([JSON.stringify(jsonObj)], "backup.json", { type: "application/json" });
    fileInput.files = [file];
    fileInput.dispatchEvent({ type: "change" });
    await new Promise((r) => setTimeout(r, 15));
  };

  // 1. 0 matching sections -> error toast, NEVER success toast!
  await triggerImport(createBackup({ unrelated: { x: 1 } }, { siteName: "MySite" }));
  assert.ok(container.querySelector(".kcms-toast-error"), "0 matching sections shows error toast");
  assert.equal(container.querySelector(".kcms-toast-success"), null);

  // 2. Backup from a DIFFERENT site -> danger confirmDialog naming both sites!
  await triggerImport(createBackup({ home: { title: "Foreign Title", intro: ["X"] } }, { siteName: "OtherSite" }));
  const dlgText = env.doc.querySelector(".kcms-dialog-text")?.textContent ?? "";
  assert.ok(dlgText.includes("OtherSite") && dlgText.includes("MySite"), `dialog names both sites: ${dlgText}`);

  // Cancelling refuses import!
  env.doc.querySelector(".kcms-dialog-actions button").click();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctrl.session.state.current.home.title, "Welcome");

  // Confirming applies import!
  await triggerImport(createBackup({ home: { title: "Foreign Title", intro: ["X"] } }, { siteName: "OtherSite" }));
  env.doc.querySelector(".kcms-dialog-actions .kcms-btn-danger").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.session.state.current.home.title, "Foreign Title");
  ctrl.destroy();
});

test("Agent submissions render diff preview, malformed cards, and never discard dirty edits if apply fails", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const baseSdk = createMockSdk({ me: OWNER });
  seedRow(baseSdk, "cms_submissions", "sub-malformed", {
    draftId: "השקת אביב",
    title: "השקת אביב",
    sections: { home: { title: "Bad" } },
  });
  seedRow(baseSdk, "cms_submissions", "sub-valid", {
    draftId: "spring-sub",
    title: "Spring Update",
    note: "Updates welcome title and products array",
    sections: {
      home: { title: "Agent Welcome" },
      catalog: { products: [{ slug: "new", name: "New Item", price: 99 }] },
    },
  });

  let failDraftWrite = false;
  const sdk = {
    ...baseSdk,
    collection(name) {
      const col = baseSdk.collection(name);
      if (name === "cms_drafts") {
        return {
          ...col,
          async add(...args) {
            if (failDraftWrite) throw new MockKitshnError(500, "Draft write failed");
            return col.add(...args);
          },
          async patch(...args) {
            if (failDraftWrite) throw new MockKitshnError(500, "Draft write failed");
            return col.patch(...args);
          },
        };
      }
      return col;
    },
  };
  setKitshnSdk(sdk);
  const container = env.doc.createElement("div");
  env.doc.body.append(container);

  const ctrl = await mountCmsStudio(container, catalogConfig);
  await ctrl.openStudio({ drafts: true });
  await new Promise((r) => setTimeout(r, 15));

  // Malformed card is visibly rendered with Dismiss button!
  const malformedCard = container.querySelector(".kcms-submission-card.is-malformed");
  assert.ok(malformedCard, "malformed Hebrew draftId submission is shown");
  assert.ok(malformedCard.textContent.includes("השקת אביב"));

  // Valid submission renders expandable diff with old -> new values AND array replacement warning!
  const diffDetails = container.querySelector(".kcms-submission-diff");
  assert.ok(diffDetails, "diff preview rendered");
  assert.ok(diffDetails.textContent.includes("Welcome") && diffDetails.textContent.includes("Agent Welcome"));
  assert.ok(diffDetails.querySelector(".kcms-diff-warn"), "array replacement warning shown");

  // Make dirty edits, fail draft save, click Apply & confirm discard -> dirty edits MUST remain intact!
  ctrl.session.set("home", "title", "My Unsaved Work");
  failDraftWrite = true;
  const validCard = container.querySelectorAll(".kcms-submission-card").find((c) => !c.classList.contains("is-malformed"));
  const applyBtn = validCard.querySelector(".kcms-btn-primary");
  applyBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  const confirmDiscardBtn = env.doc.querySelector(".kcms-dialog-actions .kcms-btn-danger");
  assert.ok(confirmDiscardBtn, "confirms before discarding dirty edits");
  confirmDiscardBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl.session.state.current.home.title, "My Unsaved Work", "dirty edits NOT lost when applySubmission fails");
  ctrl.destroy();
});

test("Keyboard shortcuts match e.code (KeyS/KeyZ/KeyY) on Hebrew keyboard layouts", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const sdk = createMockSdk({ me: OWNER });
  setKitshnSdk(sdk);
  const container = env.doc.createElement("div");
  env.doc.body.append(container);

  const ctrl = await mountCmsStudio(container, catalogConfig);
  await ctrl.openStudio({ section: "home" });

  ctrl.session.set("home", "title", "Hebrew Shortcut Edit");
  assert.equal(ctrl.session.state.current.home.title, "Hebrew Shortcut Edit");

  // Ctrl+KeyZ with Hebrew key "ז" -> Undo!
  env.doc.dispatchKeydown("ז", { ctrlKey: true, code: "KeyZ", target: env.doc.body });
  assert.equal(ctrl.session.state.current.home.title, "Welcome");

  // Ctrl+KeyY with Hebrew key "ט" -> Redo!
  env.doc.dispatchKeydown("ט", { ctrlKey: true, code: "KeyY", target: env.doc.body });
  assert.equal(ctrl.session.state.current.home.title, "Hebrew Shortcut Edit");

  // Ctrl+KeyS with Hebrew key "ד" -> Save!
  env.doc.dispatchKeydown("ד", { ctrlKey: true, code: "KeyS", target: env.doc.body });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(isDirty(ctrl.session.state), false, "Ctrl+KeyS saved on Hebrew layout");
  ctrl.destroy();
});

test("Inline popover Cancel reverts without Undo history, prefers paragraphs over list, and handles PR-only / malformed remote picks", async () => {
  setupBrowserEnv("https://site.example/");
  const sdk = createMockSdk({ me: OWNER });
  setKitshnSdk(sdk);

  const h1 = env.doc.createElement("h1");
  h1.setAttribute("data-cms-text", "home:title");
  h1.textContent = "Welcome";
  h1.getBoundingClientRect = () => ({ top: 20, left: 20, right: 200, bottom: 50, width: 180, height: 30 });

  const paraList = env.doc.createElement("div");
  paraList.setAttribute("data-cms-paragraphs", "home:intro");
  paraList.setAttribute("data-cms-list", "home:intro");
  paraList.getBoundingClientRect = () => ({ top: 60, left: 20, right: 200, bottom: 100, width: 180, height: 40 });

  env.doc.body.append(h1, paraList);

  const ctrl = await initCmsEditor(catalogConfig);
  await ctrl.toggleEditMode(true);

  // 1. Click h1 -> edit inside popover -> click Cancel -> value reverted AND Undo cannot resurrect it!
  h1.click();
  const popInput = env.doc.querySelector(".kcms-popover input");
  assert.ok(popInput);
  popInput.value = "Cancelled Text";
  popInput.dispatchEvent({ type: "input" });
  assert.equal(ctrl.session.state.current.home.title, "Cancelled Text");

  const cancelPopBtn = env.doc.querySelectorAll(".kcms-popover-foot button").find((b) => b.textContent === "Cancel");
  cancelPopBtn.click();
  assert.equal(ctrl.session.state.current.home.title, "Welcome");
  assert.equal(canUndo(ctrl.session.state), false, "cancelled edit was NOT pushed onto Undo stack");

  // 2. Clicking element with both data-cms-paragraphs and data-cms-list opens inline paragraphs popover (not Studio!).
  paraList.click();
  assert.ok(env.doc.querySelector(".kcms-popover .kcms-paragraphs"), "paragraphs preferred over list");
  assert.equal(env.doc.querySelector(".kcms-studio-overlay")?.hidden ?? true, true);
  ctrl.destroy();
});

test("Inbox formats YYYY-MM-DD date-only strings without clock time and skips empty itemsJson tables", async () => {
  setupBrowserEnv("https://site.example/admin/");
  const sdk = createMockSdk({ me: OWNER });
  seedRow(sdk, "inquiries", "row-1", {
    name: "Dana",
    tourDate: "2026-06-15",
    itemsJson: "[]",
    status: "new",
  });
  setKitshnSdk(sdk);
  const container = env.doc.createElement("div");
  env.doc.body.append(container);

  const ctrl = await mountCmsStudio(container, {
    ...catalogConfig,
    collections: [
      {
        name: "inquiries",
        label: "Inquiries",
        fields: [
          { key: "tourDate", label: "Tour date", format: "date" },
          { key: "itemsJson", label: "Items", format: "items" },
        ],
      },
    ],
  });
  await ctrl.openStudio({ collection: "inquiries" });
  await new Promise((r) => setTimeout(r, 15));

  const card = container.querySelector(".kcms-row-card");
  assert.ok(card, "inquiry row rendered");
  const dds = card.querySelectorAll(".kcms-row-fields dd");
  const dateText = dds[0]?.textContent ?? "";
  assert.ok(dateText.includes("15") && dateText.includes("2026"), `renders exact calendar date: ${dateText}`);
  assert.equal(dateText.includes(":"), false, `date-only string must not include clock time: ${dateText}`);
  assert.equal(card.querySelector(".kcms-items"), null, "empty itemsJson array does not render an empty table");
  ctrl.destroy();
});

const ANON = { signedIn: false, canView: true, canControl: false, level: "view" };

test("anonymous ?draft= pill hides into an edge tab and comes back, so the live-site link is always reachable", async () => {
  const { mem } = setupBrowserEnv("https://site.example/?draft=spring");
  env.doc.body.append(env.doc.createElement("main"));
  setKitshnSdk(createMockSdk({ me: ANON }));
  await saveDraft(catalogConfig, { id: "spring", title: "Spring", sections: { home: { title: "Spring Draft" } } });

  const ctrl = await initCmsEditor(catalogConfig);
  const pill = env.doc.querySelector(".kcms-public-draft-pill");
  const chip = env.doc.querySelector(".kcms-public-pill-chip");
  assert.ok(pill && chip);
  assert.equal(pill.hidden, false);
  assert.equal(chip.hidden, true);
  assert.ok(pill.querySelector(".kcms-public-pill-link"), "the pill links back to the live site");

  pill.querySelector(".kcms-public-pill-close").click();
  assert.equal(pill.hidden, true, "hiding keeps the pill in the page");
  assert.equal(chip.hidden, false);
  assert.equal(chip.textContent, "Draft");
  assert.equal(chip.getAttribute("aria-label"), "Draft — Show banner", "the tab says what it does");
  assert.equal(chip.getAttribute("aria-expanded"), "false");
  assert.ok(pill.id, "the pill has an id for aria-controls");
  assert.equal(chip.getAttribute("aria-controls"), pill.id);
  assert.equal(pill.querySelector(".kcms-public-pill-close").getAttribute("aria-controls"), pill.id);
  assert.equal(env.doc.activeElement, chip, "focus moves to the tab that restores it");
  assert.equal(mem.get("kcms:pill-collapsed:draft:spring"), "1");

  chip.click();
  assert.equal(pill.hidden, false);
  assert.equal(chip.hidden, true);
  assert.equal(chip.getAttribute("aria-expanded"), "true");
  assert.equal(pill.querySelector(".kcms-public-pill-close").getAttribute("aria-expanded"), "true");
  assert.equal(mem.has("kcms:pill-collapsed:draft:spring"), false);
  ctrl.destroy();
});

test("previewMode banner on a PR preview host can be hidden and restored, and stays hidden for the tab session", async () => {
  const { mem } = setupBrowserEnv("https://pr-4.example.com/");
  const config = { ...catalogConfig, locale: "he", previewMode: true, productionAdminUrl: "https://site.example/admin/" };
  const first = await initCmsEditor(config);
  const pill = env.doc.querySelector(".kcms-preview-mode-pill");
  assert.ok(pill);
  assert.equal(pill.querySelector(".kcms-public-pill-text").textContent, "תצוגת עיצוב · עריכת תוכן מתבצעת בסטודיו החי");
  const hide = pill.querySelector(".kcms-public-pill-close");
  assert.equal(hide.getAttribute("aria-label"), "הסתרת הבאנר");
  hide.click();
  assert.equal(pill.hidden, true);
  assert.equal(env.doc.querySelector(".kcms-public-pill-chip").hidden, false);
  first.destroy();

  // The next page in the same tab starts collapsed.
  assert.equal(mem.get("kcms:pill-collapsed:preview"), "1");
  const second = await initCmsEditor(config);
  assert.equal(env.doc.querySelector(".kcms-preview-mode-pill").hidden, true);
  assert.equal(env.doc.querySelector(".kcms-public-pill-chip").hidden, false);
  second.destroy();
});

test("linked draft preview: kcms:preview-ready cancels the slow hint before it shows and hides a hint already shown", async (t) => {
  setupBrowserEnv("https://site.example/?draft=spring");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  env.win.parent = env.win;
  setKitshnSdk(createMockSdk({ me: ANON }));
  await saveDraft(catalogConfig, { id: "spring", title: "Spring", code: { previewUrl: "https://pr-4.example.com/" } });

  const ctrl = await initCmsEditor(catalogConfig);
  const doc = env.doc;
  const frame = doc.querySelector(".kcms-draft-preview-frame");
  const hint = doc.querySelector(".kcms-preview-hint");
  frame.contentWindow = { postMessage() {} };
  const ready = () => env.win.dispatchEvent({ type: "message", origin: "https://pr-4.example.com", source: frame.contentWindow, data: { type: "kcms:preview-ready", path: "/" } });

  frame.dispatchEvent({ type: "load", bubbles: false });
  ready();
  assert.equal(doc.querySelector(".kcms-draft-preview-loading").hidden, true);
  t.mock.timers.tick(10000);
  assert.equal(hint.hidden, true, "ready cancels the slow hint");

  // A late ready also hides a hint that already appeared.
  hint.hidden = false;
  ready();
  assert.equal(hint.hidden, true);
  ctrl.destroy();
});

test("linked draft preview: load lifts only the cover, the slow hint waits for ready, the live page behind is inert, and the title follows the frame", async (t) => {
  setupBrowserEnv("https://site.example/?draft=spring");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  env.win.parent = env.win;
  const doc = env.doc;
  doc.title = "Live site";
  const siteMain = doc.createElement("main");
  const alreadyInert = doc.createElement("aside");
  alreadyInert.setAttribute("inert", "");
  doc.body.append(siteMain, alreadyInert);
  setKitshnSdk(createMockSdk({ me: ANON }));
  await saveDraft(catalogConfig, { id: "spring", title: "Spring", code: { previewUrl: "https://pr-4.example.com/" } });

  const ctrl = await initCmsEditor(catalogConfig);
  const frame = doc.querySelector(".kcms-draft-preview-frame");
  assert.ok(frame, "the linked preview mounts");
  const wrapHost = frame.closest(".kcms-root");
  assert.equal(siteMain.hasAttribute("inert"), true, "Tab cannot reach the live page behind the frame");
  assert.equal(wrapHost.hasAttribute("inert"), false, "the frame and pill stay reachable");

  const hint = doc.querySelector(".kcms-preview-hint");
  const cover = doc.querySelector(".kcms-draft-preview-loading");
  assert.equal(hint.textContent.includes("longer than usual to load"), true, "the hint never mentions sign-in");
  assert.equal(hint.hidden, true);
  assert.equal(cover.hidden, false);

  // Blocked framing, network errors and an Access sign-in page all fire load too, so load must not disarm the hint.
  frame.dispatchEvent({ type: "load", bubbles: false });
  assert.equal(cover.hidden, true, "a loaded frame lifts the cover");
  assert.equal(hint.hidden, true, "the hint waits for its threshold");
  t.mock.timers.tick(6999);
  assert.equal(hint.hidden, true);
  t.mock.timers.tick(1);
  assert.equal(hint.hidden, false, "without kcms:preview-ready the hint still appears after load");
  const direct = hint.querySelector("a");
  assert.equal(direct.getAttribute("href"), "https://pr-4.example.com/", "the hint offers Open directly");
  assert.equal(direct.getAttribute("target"), "_blank");

  // An older preview build that loaded but never sends ready: the visitor dismisses the hint.
  const dismiss = hint.querySelector(".kcms-preview-hint-close");
  assert.equal(dismiss.getAttribute("aria-label"), "Close");
  dismiss.click();
  assert.equal(hint.hidden, true, "the dismiss button hides the hint");

  const posted = [];
  frame.contentWindow = { postMessage: (msg, origin) => posted.push([msg.type, origin]) };
  env.win.dispatchEvent({ type: "message", origin: "https://pr-4.example.com", source: frame.contentWindow, data: { type: "kcms:preview-ready", path: "/about/", title: "About\n · Spring" } });
  assert.equal(doc.title, "About · Spring");
  assert.deepEqual(posted[0], ["kcms:preview-apply", "https://pr-4.example.com"]);
  env.win.dispatchEvent({ type: "message", origin: "https://pr-4.example.com", source: frame.contentWindow, data: { type: "kcms:preview-ready", path: "/" } });
  assert.equal(doc.title, "About · Spring", "an older preview build without a title leaves it alone");
  assert.equal(hint.hidden, true);

  ctrl.destroy();
  assert.equal(siteMain.hasAttribute("inert"), false, "teardown restores the live page");
  assert.equal(alreadyInert.hasAttribute("inert"), true, "teardown keeps inert the page set itself");
  assert.equal(doc.title, "Live site");
});
