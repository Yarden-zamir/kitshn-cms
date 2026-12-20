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
