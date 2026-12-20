import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BACKUP_FORMAT,
  canRedo,
  canUndo,
  changeCount,
  changesForSave,
  createBackup,
  createEditorState,
  createEditorStore,
  dirtySections,
  editorReducer,
  HISTORY_LIMIT,
  isDirty,
  parseBackup,
} from "../src/state.js";

const defaults = { home: { title: "Built-in", body: ["a"] }, site: { phone: "1" } };
const base = { home: { title: "Published", body: ["a"] }, site: { phone: "1" } };
const reduce = (state, ...actions) => actions.reduce(editorReducer, state);

test("set edits the draft immutably and marks the section dirty", () => {
  const s0 = createEditorState({ base, defaults });
  assert.equal(isDirty(s0), false);
  const s1 = editorReducer(s0, { type: "set", sectionId: "home", path: "title", value: "Draft" });
  assert.equal(s1.current.home.title, "Draft");
  assert.equal(s0.current.home.title, "Published");
  assert.equal(s1.current.site, s0.current.site, "untouched sections shared");
  assert.deepEqual(dirtySections(s1), ["home"]);
  assert.equal(changeCount(s1), 1);
  assert.ok(canUndo(s1));
  assert.ok(!canRedo(s1));
  assert.equal(editorReducer(s1, { type: "set", sectionId: "home", path: "title", value: "Draft" }), s1, "same value is a no-op");
});

test("undo and redo walk history; a new edit clears redo", () => {
  let s = createEditorState({ base, defaults });
  s = reduce(s, { type: "set", sectionId: "home", path: "title", value: "A" }, { type: "set", sectionId: "home", path: "body[1]", value: "b" });
  assert.deepEqual(s.current.home.body, ["a", "b"]);
  s = editorReducer(s, { type: "undo" });
  assert.deepEqual(s.current.home.body, ["a"]);
  assert.equal(s.current.home.title, "A");
  s = editorReducer(s, { type: "undo" });
  assert.equal(s.current.home.title, "Published");
  assert.equal(isDirty(s), false, "undo back to published is clean");
  assert.ok(!canUndo(s));
  s = editorReducer(s, { type: "redo" });
  assert.equal(s.current.home.title, "A");
  s = editorReducer(s, { type: "set", sectionId: "site", path: "phone", value: "2" });
  assert.ok(!canRedo(s));
  assert.equal(editorReducer(createEditorState({ base }), { type: "undo" }).past.length, 0);
});

test("typing with one coalesce key is one undo step; break-coalesce starts a new one", () => {
  let s = createEditorState({ base, defaults });
  for (const v of ["P", "Pu", "Pub"]) s = editorReducer(s, { type: "set", sectionId: "home", path: "title", value: v, coalesceKey: "home:title" });
  assert.equal(s.past.length, 1);
  s = editorReducer(s, { type: "break-coalesce" });
  s = editorReducer(s, { type: "set", sectionId: "home", path: "title", value: "Pubs", coalesceKey: "home:title" });
  assert.equal(s.past.length, 2);
  s = editorReducer(s, { type: "undo" });
  assert.equal(s.current.home.title, "Pub");
});

test("history is capped", () => {
  let s = createEditorState({ base, defaults });
  for (let i = 0; i < HISTORY_LIMIT + 20; i++) s = editorReducer(s, { type: "set", sectionId: "site", path: "phone", value: String(i) });
  assert.equal(s.past.length, HISTORY_LIMIT);
});

test("reset-section restores defaults and deletes the stored override on save", () => {
  let s = createEditorState({ base, defaults });
  s = editorReducer(s, { type: "reset-section", sectionId: "home" });
  assert.deepEqual(s.current.home, defaults.home);
  assert.notEqual(s.current.home, defaults.home, "defaults are copied");
  assert.deepEqual(changesForSave(s), [{ sectionId: "home", reset: true }]);
  assert.equal(changeCount(s), 1);

  // Editing after a reset stores the edit instead.
  const edited = editorReducer(s, { type: "set", sectionId: "home", path: "title", value: "X" });
  assert.deepEqual(changesForSave(edited), [{ sectionId: "home", value: { title: "X", body: ["a"] } }]);

  // Undo brings back the published value and cancels the reset.
  const undone = editorReducer(s, { type: "undo" });
  assert.deepEqual(changesForSave(undone), []);

  // A section with no stored override only edits the draft.
  const plain = editorReducer(createEditorState({ base, defaults }), { type: "reset-section", sectionId: "home", hasOverride: false });
  assert.deepEqual(plain.resets, []);
  assert.deepEqual(changesForSave(plain), [{ sectionId: "home", value: defaults.home }]);
});

test("discard, saved, load and import", () => {
  let s = createEditorState({ base, defaults });
  s = editorReducer(s, { type: "set", sectionId: "home", path: "title", value: "Draft" });
  const discarded = editorReducer(s, { type: "discard" });
  assert.equal(discarded.current, base);
  assert.equal(isDirty(discarded), false);

  s = editorReducer(s, { type: "set", sectionId: "site", path: "phone", value: "9" });
  const saved = editorReducer(s, { type: "saved", sectionIds: ["home"] });
  assert.deepEqual(dirtySections(saved), ["site"]);
  assert.equal(saved.base.home.title, "Draft");
  assert.equal(saved.past.length, 0);

  const loaded = editorReducer(saved, { type: "load", base: { home: { title: "Remote" } } });
  assert.equal(loaded.current.home.title, "Remote");
  assert.equal(isDirty(loaded), false);

  const imported = editorReducer(createEditorState({ base, defaults }), { type: "import", sections: { home: { title: "Imported" }, site: { phone: "1" } } });
  assert.deepEqual(dirtySections(imported), ["home"]);
  assert.equal(editorReducer(imported, { type: "undo" }).current.home.title, "Published");
});

test("createEditorStore notifies subscribers only on change", () => {
  const store = createEditorStore({ base, defaults });
  const seen = [];
  const stop = store.subscribe((state, action) => seen.push(action.type));
  store.dispatch({ type: "undo" });
  store.dispatch({ type: "set", sectionId: "home", path: "title", value: "X" });
  store.dispatch({ type: "unknown" });
  stop();
  store.dispatch({ type: "undo" });
  assert.deepEqual(seen, ["set"]);
  assert.equal(store.getState().current.home.title, "Published");
});

test("backups round-trip and reject other files", () => {
  const backup = createBackup(base, { siteName: "Noam" });
  assert.equal(backup.format, BACKUP_FORMAT);
  assert.equal(backup.site, "Noam");
  const text = JSON.stringify({ ...backup, sections: { ...backup.sections, stranger: {} } });
  const parsed = parseBackup(text, { defaults });
  assert.deepEqual(parsed.sections, base);
  assert.deepEqual(parsed.ignored, ["stranger"]);
  assert.equal(parsed.site, "Noam");
  assert.throws(() => parseBackup("{nope", {}), (e) => e.code === "invalid-backup");
  assert.throws(() => parseBackup({ format: "other", sections: {} }), (e) => e.code === "invalid-backup");
});

test("parseBackup rejects unsupported versions, non-plain-object sections and forbidden prototype keys", () => {
  assert.throws(
    () => parseBackup({ format: BACKUP_FORMAT, version: 2, sections: { home: { title: "X" } } }, { defaults }),
    (e) => e.code === "invalid-backup",
    "rejects future/unsupported backup version",
  );
  assert.throws(
    () => parseBackup({ format: BACKUP_FORMAT, version: 1, sections: { home: "not-an-object" } }, { defaults }),
    (e) => e.code === "invalid-backup",
    "rejects non-plain-object section value",
  );
  assert.throws(
    () => parseBackup({ format: BACKUP_FORMAT, version: 1, sections: { home: ["array"] } }, { defaults }),
    (e) => e.code === "invalid-backup",
    "rejects array section value",
  );
  // Even when config has no known sections (known.size === 0), prototype keys MUST be filtered out!
  const raw = `{"format":${JSON.stringify(BACKUP_FORMAT)},"version":1,"site":"OtherSite","sections":{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":{"title":"OK"}}}`;
  const parsed = parseBackup(raw, {});
  assert.equal(parsed.site, "OtherSite");
  assert.deepEqual(Object.keys(parsed.sections), ["safe"]);
  assert.equal(Object.hasOwn(parsed.sections, "__proto__"), false);
  assert.equal(Object.hasOwn(parsed.sections, "constructor"), false);
  assert.equal(Object.hasOwn(parsed.sections, "prototype"), false);
  assert.deepEqual(parsed.ignored.sort(), ["__proto__", "constructor", "prototype"]);
});

test("revert-section restores pre-popover snapshot without pushing onto Undo history", () => {
  let s = createEditorState({ base, defaults });
  s = editorReducer(s, { type: "set", sectionId: "site", path: "phone", value: "2" });
  const prePast = s.past;
  const preFuture = s.future;
  const preResets = s.resets;
  const snap = structuredClone(s.current.home);

  // User types inside inline popover, then cancels.
  s = editorReducer(s, { type: "set", sectionId: "home", path: "title", value: "Temp Edit" });
  assert.equal(s.current.home.title, "Temp Edit");
  assert.equal(s.past.length, 2);

  s = editorReducer(s, { type: "revert-section", sectionId: "home", value: snap, past: prePast, future: preFuture, resets: preResets });
  assert.equal(s.current.home.title, "Published");
  assert.equal(s.past.length, 1, "cancelled edit was not pushed onto past");
  assert.equal(s.future.length, 0);

  // Undo reverts the earlier site.phone change, NEVER resurrecting "Temp Edit"!
  s = editorReducer(s, { type: "undo" });
  assert.equal(s.current.home.title, "Published");
  assert.equal(s.current.site.phone, "1");
  assert.equal(canUndo(s), false);
});
