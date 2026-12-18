import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { logout, setKitshnSdk } from "../src/client.js";
import { mountCmsStudio } from "../src/editor.js";
import { createMockSdk } from "./helpers/mock-sdk.js";

const SIGNED_OUT = { signedIn: false, canView: true, canControl: false, level: "view" };
const OWNER = { signedIn: true, canView: true, canControl: true, name: "Noam", level: "control" };
const saved = {};

/** Puts this test in a browser tab at `href`: `location` and `fetch` record into `sdk.calls` and the returned `nav`. */
function inBrowser(href, sdk, fetchImpl = async () => new Response(null, { status: 204 })) {
  for (const name of ["location", "fetch"]) if (!(name in saved)) saved[name] = Object.getOwnPropertyDescriptor(globalThis, name) ?? null;
  const url = new URL(href);
  const nav = [];
  const location = {
    get href() {
      return url.href;
    },
    set href(value) {
      nav.push(["href", value]);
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
    assign(value) {
      nav.push(["assign", value]);
      url.href = new URL(value, url).href;
    },
    reload() {
      nav.push(["reload"]);
    },
  };
  const fetch = async (path, init) => {
    sdk.calls.push(["fetch", path, init]);
    return fetchImpl(path, init);
  };
  Object.defineProperty(globalThis, "location", { value: location, configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", { value: fetch, configurable: true, writable: true });
  setKitshnSdk(sdk);
  return nav;
}

afterEach(() => {
  for (const [name, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
    delete saved[name];
  }
  setKitshnSdk(undefined);
});

const LOGOUT_REQUEST = { method: "GET", credentials: "include", redirect: "manual", cache: "no-store" };

test("logout clears the kitshn and Access cookies in place, confirms with me() and opens returnTo", async () => {
  const sdk = createMockSdk({ me: SIGNED_OUT });
  const nav = inBrowser("https://site.example/admin/#settings", sdk);
  await logout("/menu?lang=he");
  assert.deepEqual(sdk.calls, [
    ["fetch", "/_kitshn/logout", LOGOUT_REQUEST],
    ["fetch", "/cdn-cgi/access/logout", LOGOUT_REQUEST],
    ["me"],
  ]);
  assert.deepEqual(nav, [["assign", "/menu?lang=he"]]);
});

test("logout without returnTo loads this page again, hash included", async () => {
  const plain = createMockSdk({ me: SIGNED_OUT });
  const navPlain = inBrowser("https://site.example/about?x=1", plain);
  await logout();
  assert.deepEqual(navPlain, [["reload"]]);

  const hashed = createMockSdk({ me: SIGNED_OUT });
  const navHashed = inBrowser("https://site.example/about#team", hashed);
  await logout();
  assert.deepEqual(navHashed, [["reload"]], "a same-hash assign would not reload");
});

test("a returnTo that differs from this page only by its hash still reloads", async () => {
  const toHash = createMockSdk({ me: SIGNED_OUT });
  const navToHash = inBrowser("https://site.example/about", toHash);
  await logout("/about#team");
  assert.deepEqual(navToHash, [["assign", "/about#team"], ["reload"]]);

  const dropHash = createMockSdk({ me: SIGNED_OUT });
  const navDropHash = inBrowser("https://site.example/about#cms-studio", dropHash);
  await logout("/about");
  assert.deepEqual(navDropHash, [["assign", "/about"]], "dropping the hash is a full navigation already");
});

test("a session that survives the in-place sign-out falls back to the full kitshn logout", async () => {
  const sdk = createMockSdk({ me: OWNER });
  const nav = inBrowser("https://site.example/admin/", sdk);
  await logout("/");
  assert.deepEqual(sdk.calls.map((c) => c[0]), ["fetch", "fetch", "me", "logout"]);
  assert.deepEqual(sdk.calls.at(-1), ["logout", "/"]);
  assert.deepEqual(nav, []);
});

test("an unanswered me() or failing requests never count as signed out", async () => {
  const sdk = createMockSdk({ meError: new Error("offline") });
  const nav = inBrowser("https://site.example/", sdk, async () => {
    throw new TypeError("Failed to fetch");
  });
  await logout("/menu");
  assert.deepEqual(sdk.calls.map((c) => c[0]), ["fetch", "fetch", "me", "logout"]);
  assert.deepEqual(nav, []);
});

test("logout follows only same-origin paths and returns anywhere else to /", async () => {
  const unsafe = [
    "https://evil.example/",
    "javascript:alert(1)",
    "//evil.example/x",
    "/\\evil.example",
    "data:text/html,hi",
    "/a\nb",
    42,
  ];
  for (const returnTo of unsafe) {
    const sdk = createMockSdk({ me: SIGNED_OUT });
    const nav = inBrowser("https://site.example/admin/", sdk);
    await logout(/** @type {any} */ (returnTo));
    assert.deepEqual(nav, [["assign", "/"]], String(returnTo));
  }
  const sdk = createMockSdk({ me: SIGNED_OUT });
  const nav = inBrowser("https://site.example/admin/", sdk);
  await logout("https://site.example/menu?a=1#b");
  assert.deepEqual(nav, [["assign", "/menu?a=1#b"]], "a same-origin URL becomes its path");
});

test("outside a browser a stand-in SDK signs out with the checked returnTo", async () => {
  const sdk = createMockSdk({ me: SIGNED_OUT });
  setKitshnSdk(sdk);
  await logout("/menu");
  await logout("https://evil.example/");
  await logout();
  assert.deepEqual(sdk.calls, [["logout", "/menu"], ["logout", "/"], ["logout", undefined]]);
});

// The smallest DOM the /admin/ gate renders into.
class TestNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.className = "";
    this.textContent = "";
    this.classList = { add: (...names) => (this.className = [this.className, ...names].filter(Boolean).join(" ")) };
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  addEventListener(type, fn) {
    this.listeners.set(type, fn);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  appendChild(node) {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  *walk() {
    yield this;
    for (const c of this.children) if (c instanceof TestNode) yield* c.walk();
  }
  get label() {
    return [...this.walk()].map((n) => n.textContent).join("");
  }
}

function withDom() {
  for (const name of ["document", "Node", "sessionStorage"])
    if (!(name in saved)) saved[name] = Object.getOwnPropertyDescriptor(globalThis, name) ?? null;
  const removed = [];
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("Node", TestNode);
  define("document", { createElement: (tag) => new TestNode(tag), createElementNS: (_ns, tag) => new TestNode(tag) });
  define("sessionStorage", { getItem: () => null, setItem() {}, removeItem: (key) => removed.push(key) });
  return removed;
}

async function signOutFromAdminGate(config) {
  const sdk = createMockSdk({ me: { signedIn: true, canView: true, canControl: false, name: "Guest", level: "view" } });
  setKitshnSdk(sdk);
  const removed = withDom();
  const container = new TestNode("div");
  await mountCmsStudio(/** @type {any} */ (container), { locale: "en", ...config });
  const button = [...container.walk()].find((n) => n.tagName === "BUTTON" && n.label === "Sign Out");
  assert.ok(button, "the gate offers Sign Out to a signed-in caller without control");
  await button.listeners.get("click")();
  return { sdk, removed };
}

test("signing out at the /admin/ gate returns to the site, not the gate, and forgets the content cache", async () => {
  const home = await signOutFromAdminGate({});
  assert.deepEqual(home.sdk.calls.at(-1), ["logout", "/"]);
  assert.deepEqual(home.removed, ["kcms:cache:v1:kv"]);

  const site = await signOutFromAdminGate({ siteUrl: "/examples/", storage: { kind: "collection", collection: "cms" } });
  assert.deepEqual(site.sdk.calls.at(-1), ["logout", "/examples/"]);
  assert.deepEqual(site.removed, ["kcms:cache:v1:col:cms"]);
});
