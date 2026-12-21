import assert from "node:assert/strict";
import { test } from "node:test";

import { applyCmsToDom, connectPreviewReceiver } from "../src/hydrate.js";
import { el, FakeDocument } from "./helpers/fake-dom.js";

function createFakeWindow({ referrer = "", pathname = "/" } = {}) {
  const listeners = new Set();
  const posted = [];
  const parent = {
    postMessage(msg, targetOrigin) {
      posted.push({ msg, targetOrigin });
    },
  };
  const win = {
    parent,
    location: { pathname },
    addEventListener(type, fn) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") listeners.delete(fn);
    },
    dispatchMessage(event) {
      for (const fn of [...listeners]) fn(event);
    },
  };
  const doc = new FakeDocument();
  doc.referrer = referrer;
  doc.documentElement.setAttribute("lang", "en");
  return { win, doc, parent, posted, listeners };
}

test("connectPreviewReceiver validates exact origin and window.parent, rewrites upload URLs and rejects untrusted messages", () => {
  const { win, doc, parent, posted, listeners } = createFakeWindow({
    referrer: "http://127.0.0.1:4173/examples/admin/",
    pathname: "/preview/",
  });
  const h1 = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Initial");
  const img = el(doc, "img", { "data-cms-image": "home:cover", src: "/fallback.jpg", alt: "" });
  doc.body.append(h1, img);

  const config = {
    previewMode: true,
    defaults: { home: { en: { welcomeTitle: "Default" }, cover: { src: "/fallback.jpg", alt: "" } } },
    trustedPreviewOrigins: ["*", "http://evil.example", "http://127.0.0.1:4173", "https://prod.example.com"],
    drafts: { schemaVersion: 2 },
  };
  const applied = [];
  const runtime = {
    config,
    store: config.defaults,
    previewEmbedded: false,
    apply(store, reason) {
      runtime.store = store;
      applied.push(reason);
      return applyCmsToDom(store, config, doc, reason);
    },
  };

  const stop = connectPreviewReceiver(runtime, { window: win, document: doc });

  // Sent ready handshake ONLY to matching referrer origin (never "*").
  assert.deepEqual(posted, [
    {
      msg: { type: "kcms:preview-ready", path: "/preview/", schemaVersion: 2 },
      targetOrigin: "http://127.0.0.1:4173",
    },
  ]);

  // 1. Untrusted origin with parent source -> REJECTED.
  win.dispatchMessage({
    origin: "https://attacker.example",
    source: parent,
    data: { type: "kcms:preview-apply", data: { home: { en: { welcomeTitle: "Hacked" } } }, baseOrigin: "https://attacker.example" },
  });
  assert.equal(h1.textContent, "Initial");
  assert.equal(runtime.previewEmbedded, false);

  // 2. Trusted origin with non-parent source -> REJECTED.
  win.dispatchMessage({
    origin: "http://127.0.0.1:4173",
    source: {},
    data: { type: "kcms:preview-apply", data: { home: { en: { welcomeTitle: "Spoofed Source" } } }, baseOrigin: "http://127.0.0.1:4173" },
  });
  assert.equal(h1.textContent, "Initial");

  // 3. Trusted origin + window.parent + safe baseOrigin -> ACCEPTED and upload URLs rewritten!
  win.dispatchMessage({
    origin: "http://127.0.0.1:4173",
    source: parent,
    data: {
      type: "kcms:preview-apply",
      baseOrigin: "http://127.0.0.1:4173",
      draftId: "spring-launch",
      data: {
        home: {
          en: { welcomeTitle: "Live Redesign Headline" },
          cover: { src: "/_kitshn/uploads/photo-99", alt: "Uploaded" },
        },
      },
    },
  });
  assert.equal(runtime.previewEmbedded, true);
  assert.equal(h1.textContent, "Live Redesign Headline");
  assert.equal(img.getAttribute("src"), "http://127.0.0.1:4173/_kitshn/uploads/photo-99");
  assert.equal(img.getAttribute("alt"), "Uploaded");
  assert.deepEqual(applied, ["preview"]);

  // 4. Unsafe image URL (javascript:) is still refused by sanitizeUrl.
  win.dispatchMessage({
    origin: "http://127.0.0.1:4173",
    source: parent,
    data: {
      type: "kcms:preview-apply",
      baseOrigin: "javascript:alert(1)",
      data: {
        home: {
          en: { welcomeTitle: "Second Update" },
          cover: { src: "javascript:alert(1)", alt: "Bad" },
        },
      },
    },
  });
  assert.equal(h1.textContent, "Second Update");
  assert.equal(img.getAttribute("src"), "http://127.0.0.1:4173/_kitshn/uploads/photo-99", "unsafe src refused");

  // 5. Cleanup detaches message listener.
  stop();
  assert.equal(listeners.size, 0);
  win.dispatchMessage({
    origin: "http://127.0.0.1:4173",
    source: parent,
    data: { type: "kcms:preview-apply", data: { home: { en: { welcomeTitle: "After Stop" } } } },
  });
  assert.equal(h1.textContent, "Second Update");
});

test("connectPreviewReceiver ignores wildcard-only trustedPreviewOrigins and non-embedded windows", () => {
  const { win, doc, posted, listeners } = createFakeWindow();
  const runtime = { config: { trustedPreviewOrigins: ["*", "http://remote.example"] }, store: {}, apply: () => 0 };
  const stop = connectPreviewReceiver(runtime, { window: win, document: doc });
  assert.equal(posted.length, 0);
  assert.equal(listeners.size, 0);
  stop();

  // Standalone window (window.parent === window) does not listen or post.
  const standalone = { parent: null, addEventListener: () => assert.fail("should not listen") };
  standalone.parent = standalone;
  const stop2 = connectPreviewReceiver(
    { config: { trustedPreviewOrigins: ["https://site.example.com"] }, store: {}, apply: () => 0 },
    { window: standalone, document: doc },
  );
  stop2();
});

test("connectPreviewReceiver accepts own location.origin when embedded and supports cross-origin inline editing", () => {
  const docListeners = new Map();
  const posted = [];
  const parent = {
    postMessage(msg, targetOrigin) {
      posted.push({ msg, targetOrigin });
    },
  };
  const winListeners = new Map();
  const win = {
    parent,
    innerWidth: 1280,
    location: { origin: "https://site.example.com", pathname: "/about/" },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchMessage(event) {
      for (const fn of [...(winListeners.get("message") ?? [])]) fn(event);
    },
  };
  const doc = new FakeDocument();
  doc.referrer = "https://site.example.com/admin/";
  doc.documentElement.setAttribute("lang", "en");
  doc.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  doc.removeEventListener = (type, fn) => {
    docListeners.get(type)?.delete(fn);
  };
  const h1 = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Hello");
  h1.classList = {
    add: (c) => h1.setAttribute("class", `${h1.className} ${c}`.trim()),
    remove: (c) => h1.setAttribute("class", h1.className.split(/\s+/).filter((x) => x !== c).join(" ")),
  };
  h1.getBoundingClientRect = () => ({ top: 20, left: 30, right: 230, bottom: 60, width: 200, height: 40 });
  doc.body.append(h1);

  // Notice trustedPreviewOrigins is NOT configured: own location.origin is still trusted when embedded!
  const runtime = {
    config: { defaults: { home: { en: { welcomeTitle: "Hello" } } } },
    store: { home: { en: { welcomeTitle: "Hello" } } },
    previewEmbedded: false,
    apply(store, reason) {
      runtime.store = store;
      return applyCmsToDom(store, runtime.config, doc, reason);
    },
  };

  const stop = connectPreviewReceiver(runtime, { window: win, document: doc });
  assert.deepEqual(posted, [
    {
      msg: { type: "kcms:preview-ready", path: "/about/", schemaVersion: 1 },
      targetOrigin: "https://site.example.com",
    },
  ]);

  // Same-origin kcms:preview-apply works immediately.
  win.dispatchMessage({
    origin: "https://site.example.com",
    source: parent,
    data: { type: "kcms:preview-apply", data: { home: { en: { welcomeTitle: "Updated Live" } } }, baseOrigin: "https://site.example.com" },
  });
  assert.equal(h1.textContent, "Updated Live");

  // Enable inline mode from trusted parent -> sets data-cms-editing="true" and tabindex="0".
  win.dispatchMessage({
    origin: "https://site.example.com",
    source: parent,
    data: { type: "kcms:preview-inline", enabled: true },
  });
  assert.equal(doc.documentElement.getAttribute("data-cms-editing"), "true");
  assert.equal(h1.getAttribute("tabindex"), "0");

  // Untrusted origin cannot disable or hijack inline mode.
  win.dispatchMessage({
    origin: "https://evil.example",
    source: parent,
    data: { type: "kcms:preview-inline", enabled: false },
  });
  assert.equal(doc.documentElement.getAttribute("data-cms-editing"), "true");

  // Clicking editable element posts kcms:preview-pick back to exact parent origin!
  let prevented = false;
  let stopped = false;
  for (const fn of docListeners.get("click") ?? []) {
    fn({
      target: h1,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    });
  }
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.ok(h1.className.includes("kcms-editing-target"));
  const pick = posted.at(-1);
  assert.equal(pick.targetOrigin, "https://site.example.com");
  assert.equal(pick.msg.type, "kcms:preview-pick");
  assert.equal(pick.msg.ref, "home:en.welcomeTitle");
  assert.equal(pick.msg.kind, "text");
  assert.deepEqual(pick.msg.rect, { top: 20, left: 30, right: 230, bottom: 60, width: 200, height: 40 });

  // Clear picked highlight.
  win.dispatchMessage({
    origin: "https://site.example.com",
    source: parent,
    data: { type: "kcms:preview-inline-clear" },
  });
  assert.equal(h1.className.includes("kcms-editing-target"), false);

  // Stop cleans up inline mode and listeners.
  stop();
  assert.equal(doc.documentElement.hasAttribute("data-cms-editing"), false);
  assert.equal(h1.hasAttribute("tabindex"), false);
});

test("connectPreviewReceiver blocks cross-origin trustedPreviewOrigins when previewMode is not true", () => {
  const { win, doc, parent, posted } = createFakeWindow({
    referrer: "http://127.0.0.1:4173/admin/",
    pathname: "/",
  });
  win.location.origin = "https://live.example.com";
  const h1 = el(doc, "h1", { "data-cms-text": "home:en.welcomeTitle" }, "Live Original");
  doc.body.append(h1);

  const config = {
    // previewMode intentionally omitted (live production site!)
    defaults: { home: { en: { welcomeTitle: "Live Original" } } },
    trustedPreviewOrigins: ["http://127.0.0.1:4173", "https://attacker-preview.example"],
  };
  const runtime = {
    config,
    store: config.defaults,
    previewEmbedded: false,
    apply(store, reason) {
      runtime.store = store;
      return applyCmsToDom(store, config, doc, reason);
    },
  };

  const stop = connectPreviewReceiver(runtime, { window: win, document: doc });
  // Must NOT post ready handshake to cross-origin referrer on a live site (only own origin is trusted).
  assert.deepEqual(posted, [
    { msg: { type: "kcms:preview-ready", path: "/", schemaVersion: 1 }, targetOrigin: "https://live.example.com" },
  ]);

  // Cross-origin kcms:preview-apply MUST be rejected even though listed in trustedPreviewOrigins!
  win.dispatchMessage({
    origin: "http://127.0.0.1:4173",
    source: parent,
    data: { type: "kcms:preview-apply", data: { home: { en: { welcomeTitle: "Cross-Origin Spoof" } } } },
  });
  assert.equal(h1.textContent, "Live Original");
  assert.equal(runtime.previewEmbedded, false);

  // Exact own origin (Studio Live Preview pane) still works cleanly.
  win.dispatchMessage({
    origin: "https://live.example.com",
    source: parent,
    data: { type: "kcms:preview-apply", data: { home: { en: { welcomeTitle: "Studio Live Edit" } } } },
  });
  assert.equal(h1.textContent, "Studio Live Edit");
  stop();
});

test("connectPreviewReceiver ignores ownOrigin referrer on subpage navigation and remembers verified parent origin in sessionStorage", () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const mem = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
  });

  try {
    // Page 1: initial load from production parent origin -> verifies and persists parent origin.
    const page1 = createFakeWindow({ referrer: "https://prod.example.com/?draft=redesign", pathname: "/" });
    page1.win.location.origin = "https://pr-99.pages.dev";
    const config = {
      previewMode: true,
      defaults: { home: { en: { title: "Default" } } },
      trustedPreviewOrigins: ["https://other.example.com", "https://prod.example.com"],
    };
    const rt1 = { config, store: config.defaults, previewEmbedded: false, apply: () => 0 };
    const stop1 = connectPreviewReceiver(rt1, { window: page1.win, document: page1.doc });
    assert.deepEqual(page1.posted, [
      { msg: { type: "kcms:preview-ready", path: "/", schemaVersion: 1 }, targetOrigin: "https://prod.example.com" },
    ]);
    page1.win.dispatchMessage({
      origin: "https://prod.example.com",
      source: page1.parent,
      data: { type: "kcms:preview-apply", data: { home: { en: { title: "Applied" } } } },
    });
    stop1();

    // Page 2: user clicks an internal link inside the PR iframe -> document.referrer is now ownOrigin!
    const page2 = createFakeWindow({ referrer: "https://pr-99.pages.dev/", pathname: "/gallery/" });
    page2.win.location.origin = "https://pr-99.pages.dev";
    const rt2 = { config, store: config.defaults, previewEmbedded: false, apply: () => 0 };
    const stop2 = connectPreviewReceiver(rt2, { window: page2.win, document: page2.doc });
    // Must post ready ONLY to the remembered production parent, NEVER to ownOrigin (https://pr-99.pages.dev)!
    assert.deepEqual(page2.posted, [
      { msg: { type: "kcms:preview-ready", path: "/gallery/", schemaVersion: 1 }, targetOrigin: "https://prod.example.com" },
    ]);
    stop2();
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "sessionStorage", prevStorage);
    else delete globalThis.sessionStorage;
  }
});

test("connectPreviewReceiver sends the page title with kcms:preview-ready only when the page has one", () => {
  const config = { previewMode: true, defaults: {}, trustedPreviewOrigins: ["https://prod.example.com"] };
  const runtime = { config, store: {}, previewEmbedded: false, apply() {} };
  const titled = createFakeWindow({ referrer: "https://prod.example.com/admin/", pathname: "/about/" });
  titled.doc.title = "About · Studio";
  const stopTitled = connectPreviewReceiver(runtime, { window: titled.win, document: titled.doc });
  assert.equal(titled.posted[0].msg.title, "About · Studio");
  stopTitled();

  const untitled = createFakeWindow({ referrer: "https://prod.example.com/admin/" });
  untitled.doc.title = "   ";
  const stopUntitled = connectPreviewReceiver(runtime, { window: untitled.win, document: untitled.doc });
  assert.equal("title" in untitled.posted[0].msg, false);
  stopUntitled();
});
