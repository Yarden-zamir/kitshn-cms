// The editor's draft: a pure reducer with undo/redo, dirty tracking and reset-to-defaults. No DOM, no network.

import { cloneJson, countChanges, deepEqual, isPlainObject, setByPath } from "./path.js";

export const HISTORY_LIMIT = 100;

/**
 * @param {{ base: Record<string, any>, defaults?: Record<string, any> }} init
 *   `base` is the published content (defaults merged with overrides); `defaults` the site's built-in content.
 */
export function createEditorState({ base, defaults = {} }) {
  return { base, current: base, defaults, resets: [], past: [], future: [], lastKey: null };
}

function commit(state, current, resets, coalesceKey) {
  if (current === state.current && resets === state.resets) return state;
  const coalesce = coalesceKey !== undefined && coalesceKey !== null && coalesceKey === state.lastKey;
  const past = coalesce ? state.past : [...state.past, { current: state.current, resets: state.resets }].slice(-HISTORY_LIMIT);
  return { ...state, current, resets, past, future: [], lastKey: coalesceKey ?? null };
}

const without = (list, id) => (list.includes(id) ? list.filter((x) => x !== id) : list);

/** Applies one editor action and returns the next state; the input state is never changed. */
export function editorReducer(state, action) {
  switch (action.type) {
    case "set": {
      const section = state.current[action.sectionId];
      const nextSection = action.path ? setByPath(section ?? {}, action.path, action.value) : action.value;
      if (deepEqual(nextSection, section)) {
        const key = action.coalesceKey ?? null;
        return state.lastKey === key ? state : { ...state, lastKey: key };
      }
      const current = { ...state.current, [action.sectionId]: nextSection };
      return commit(state, current, without(state.resets, action.sectionId), action.coalesceKey);
    }
    case "replace-section": {
      const current = { ...state.current, [action.sectionId]: action.value };
      return commit(state, current, without(state.resets, action.sectionId));
    }
    case "revert-section": {
      // Restores a pre-popover section snapshot without pushing a new undo entry onto past.
      const current = { ...state.current, [action.sectionId]: action.value };
      const resets = Array.isArray(action.resets) ? action.resets : without(state.resets, action.sectionId);
      const past = Array.isArray(action.past) ? action.past : state.past;
      const future = Array.isArray(action.future) ? action.future : state.future;
      return { ...state, current, resets, past, future, lastKey: null };
    }
    case "import": {
      const current = { ...state.current };
      let resets = state.resets;
      for (const [id, value] of Object.entries(action.sections ?? {})) {
        current[id] = value;
        resets = without(resets, id);
      }
      return commit(state, current, resets);
    }
    case "reset-section": {
      const id = action.sectionId;
      const value = state.defaults[id] === undefined ? undefined : cloneJson(state.defaults[id]);
      const current = { ...state.current, [id]: value };
      // Without a stored override there is nothing to delete: the reset is an ordinary edit back to defaults.
      let resets = without(state.resets, id);
      if (action.hasOverride !== false) resets = [...resets, id];
      return commit(state, current, resets);
    }
    case "undo": {
      if (!state.past.length) return state;
      const prev = state.past[state.past.length - 1];
      return {
        ...state,
        current: prev.current,
        resets: prev.resets,
        past: state.past.slice(0, -1),
        future: [{ current: state.current, resets: state.resets }, ...state.future],
        lastKey: null,
      };
    }
    case "redo": {
      if (!state.future.length) return state;
      const [next, ...future] = state.future;
      return {
        ...state,
        current: next.current,
        resets: next.resets,
        past: [...state.past, { current: state.current, resets: state.resets }],
        future,
        lastKey: null,
      };
    }
    case "discard":
      return { ...state, current: state.base, resets: [], past: [], future: [], lastKey: null };
    case "load":
      return createEditorState({ base: action.base, defaults: action.defaults ?? state.defaults });
    case "saved": {
      // The published content is now the draft (for the saved sections).
      const ids = action.sectionIds ?? Object.keys(state.current);
      const base = { ...state.base };
      for (const id of ids) base[id] = state.current[id];
      const resets = state.resets.filter((id) => !ids.includes(id));
      return { ...state, base, resets, past: [], future: [], lastKey: null };
    }
    case "break-coalesce":
      return state.lastKey === null ? state : { ...state, lastKey: null };
    default:
      return state;
  }
}

/** Section ids whose draft differs from the published content, or that wait for a reset. */
export function dirtySections(state) {
  const ids = new Set([...Object.keys(state.base), ...Object.keys(state.current)]);
  return [...ids].filter((id) => state.resets.includes(id) || !deepEqual(state.base[id], state.current[id]));
}

export const isDirty = (state) => dirtySections(state).length > 0;

/** The number of changed values in the draft (each pending reset counts at least once). */
export function changeCount(state) {
  let n = 0;
  for (const id of dirtySections(state)) n += Math.max(countChanges(state.base[id], state.current[id]), state.resets.includes(id) ? 1 : 0);
  return n;
}

export const canUndo = (state) => state.past.length > 0;
export const canRedo = (state) => state.future.length > 0;

/** The writes that publish the draft: a reset section that still equals its defaults deletes its override. */
export function changesForSave(state) {
  return dirtySections(state).map((id) =>
    state.resets.includes(id) && deepEqual(state.current[id], state.defaults[id])
      ? { sectionId: id, reset: true }
      : { sectionId: id, value: state.current[id] },
  );
}

/** A small observable wrapper around the reducer. */
export function createEditorStore(init) {
  let state = createEditorState(init);
  const listeners = new Set();
  return {
    getState: () => state,
    dispatch(action) {
      const prev = state;
      state = editorReducer(state, action);
      if (state !== prev) for (const fn of [...listeners]) fn(state, action, prev);
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export const BACKUP_FORMAT = "kitshn-cms-backup";

/** A JSON-ready backup of every section. */
export function createBackup(store, info = {}) {
  return {
    format: BACKUP_FORMAT,
    version: 1,
    site: info.siteName ?? null,
    exportedAt: new Date().toISOString(),
    sections: cloneJson(store),
  };
}

const FORBIDDEN_BACKUP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Reads a backup (text or object). Returns the sections this site knows and the ids it ignored.
 * Throws an Error with `code: "invalid-backup"` for anything else.
 */
export function parseBackup(input, config = {}) {
  let data = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      throw Object.assign(new Error("This file is not valid JSON."), { code: "invalid-backup" });
    }
  }
  if (!isPlainObject(data) || data.format !== BACKUP_FORMAT || data.version !== 1 || !isPlainObject(data.sections))
    throw Object.assign(new Error("This file is not a supported kitshn-cms backup."), { code: "invalid-backup" });
  const known = new Set([...(config.sections ?? []).map((s) => s.id), ...Object.keys(config.defaults ?? {})]);
  const sections = {};
  const ignored = [];
  for (const [id, value] of Object.entries(data.sections)) {
    if (FORBIDDEN_BACKUP_KEYS.has(id)) {
      ignored.push(id);
      continue;
    }
    if (!isPlainObject(value))
      throw Object.assign(new Error(`Backup section "${id}" must be an object.`), { code: "invalid-backup" });
    if (known.size === 0 || known.has(id)) sections[id] = value;
    else ignored.push(id);
  }
  return {
    sections,
    ignored,
    exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : null,
    site: typeof data.site === "string" ? data.site : null,
  };
}
