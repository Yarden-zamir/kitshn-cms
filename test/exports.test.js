// Contract checks: every module has declarations that match its runtime exports, the exports map points at real
// files, and the only runtime dependency is the HEIC decoder that client.js loads lazily.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function declaredNames(file, seen = new Set()) {
  const text = readFileSync(file, "utf8");
  const names = new Set();
  for (const m of text.matchAll(/^export declare (?:function|const|class|let) ([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of text.matchAll(/^export \* from "\.\/([\w-]+)\.js";/gm)) {
    const target = join(src, `${m[1]}.d.ts`);
    if (seen.has(target)) continue;
    seen.add(target);
    for (const n of declaredNames(target, seen)) names.add(n);
  }
  return names;
}

test("package.json: ESM, only the lazy HEIC decoder as a runtime dependency, required subpaths", () => {
  assert.equal(pkg.name, "kitshn-cms");
  assert.equal(pkg.version, "1.0.0");
  assert.equal(pkg.type, "module");
  assert.deepEqual(Object.keys(pkg.dependencies), ["libheif-js"]);
  for (const sub of [".", "./client", "./hydrate", "./drafts", "./fetch", "./editor", "./widgets", "./styles.css", "./widgets.css"]) assert.ok(pkg.exports[sub], sub);
  for (const [sub, target] of Object.entries(pkg.exports)) {
    const files = typeof target === "string" ? [target] : Object.values(target);
    for (const f of files) assert.ok(existsSync(join(root, f)), `${sub} → ${f}`);
  }
});

const modules = readdirSync(src).filter((f) => f.endsWith(".js"));

test("every src module has a .d.ts", () => {
  assert.ok(modules.length >= 10);
  for (const f of modules) assert.ok(existsSync(join(src, f.replace(/\.js$/, ".d.ts"))), `${f} has no declarations`);
});

for (const f of modules) {
  test(`declarations of ${f} match its runtime exports`, async () => {
    const mod = await import(join(src, f));
    const runtime = new Set(Object.keys(mod));
    const declared = declaredNames(join(src, f.replace(/\.js$/, ".d.ts")));
    assert.deepEqual([...runtime].filter((n) => !declared.has(n)).sort(), [], "exported but not declared");
    assert.deepEqual([...declared].filter((n) => !runtime.has(n)).sort(), [], "declared but not exported");
  });
}

test("runtime code imports only relative modules; libheif-js loads only through one dynamic import", () => {
  for (const f of modules) {
    const text = readFileSync(join(src, f), "utf8");
    for (const m of text.matchAll(/^\s*(?:import|export)[^"']*from\s+["']([^"']+)["']/gm))
      assert.ok(m[1].startsWith("./"), `${f} imports ${m[1]}`);
    const dynamic = [...text.matchAll(/\bimport\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(dynamic, f === "client.js" ? ["libheif-js/libheif-wasm/libheif-bundle.mjs"] : [], f);
  }
});

function splitTopLevel(group) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of group) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

test("styles.css and widgets.css stay scoped to kcms classes and data-cms attributes", () => {
  for (const file of ["styles.css", "widgets.css"]) {
    const css = readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...css.matchAll(/(^|[{};])\s*([^{}@;]+)\{/g)].map((m) => m[2].trim()).filter((s) => s && !/^(from|to|\d+%)$/.test(s));
    for (const group of selectors)
      for (const sel of splitTopLevel(group))
        assert.ok(/kcms|data-cms/.test(sel), `${file} unscoped selector: ${sel}`);
  }
});

test("widgets.css carries the lightbox scroll lock, so public pages without styles.css still lock scrolling", () => {
  const strip = (file) => readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const lock = /(^|[},])\s*html\.kcms-lb-open\s*[,{][^}]*overflow:\s*hidden/;
  assert.match(strip("styles.css"), lock);
  assert.match(strip("widgets.css"), lock);
});

/** Declarations of every rule (top level or inside @media) whose selector list is exactly selector. */
function cssRules(css, selector) {
  const out = [];
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const m of css.matchAll(new RegExp(`(?:^|[{}])\\s*${esc}\\s*\\{([^}]*)\\}`, "g"))) out.push(m[1]);
  return out;
}

function prop(decls, name) {
  const m = decls.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`));
  return m ? m[1].trim() : null;
}

test("lightbox arrows stack above the caption, which keeps its own taps, in both stylesheets", () => {
  for (const file of ["styles.css", "widgets.css"]) {
    const css = readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const zOf = (sel) => cssRules(css, sel).map((d) => prop(d, "z-index")).filter(Boolean).map(Number);
    const nav = zOf(".kcms-lb-nav");
    const caption = zOf(".kcms-lb-caption");
    assert.ok(nav.length && caption.length, file);
    assert.ok(Math.min(...nav) > Math.max(...caption), `${file}: .kcms-lb-nav z-index ${nav} must exceed .kcms-lb-caption ${caption}`);
    assert.doesNotMatch(css, /\.kcms-lb-caption[^{]*\{[^}]*pointer-events:\s*none/, `${file}: the caption keeps its taps, so near misses never fall through and close the lightbox`);
    assert.equal(prop(cssRules(css, ".kcms-lb-count")[0] ?? "", "direction"), "ltr", `${file}: count reads LTR`);
    assert.match(css, /\.kcms-lb-count,\s*\.kcms-lb-serial\s*\{[^}]*unicode-bidi:\s*isolate/, `${file}: count and serial are isolated`);
  }
});

test("the collapsed pill tab sits low on the edge, clear of mid-height lightbox arrows and bottom bars", () => {
  const css = readFileSync(join(src, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const [chip] = cssRules(css, ".kcms-root .kcms-public-pill-chip");
  assert.ok(chip);
  assert.equal(prop(chip, "top"), "auto");
  assert.equal(prop(chip, "bottom"), "calc(88px + env(safe-area-inset-bottom))");
  assert.equal(prop(chip, "transform"), "none");
});
