// Field editors for the Content Studio and the inline popover. Each renderer reads its value through ctx.get and
// writes through ctx.set; composite fields redraw only themselves, so typing never loses focus.

import { isHeicFile, isImageFile } from "./client.js";
import { autosize, btn, confirmDialog, h, pickFiles, uiIcon } from "./dom.js";
import { cloneJson, getByPath, isPlainObject, joinPath } from "./path.js";
import { defaultItemFor, fieldLabel, itemLabel, labelOf, localesOf, validateValue } from "./schema.js";

let seq = 0;
const uid = (prefix = "kcms") => `${prefix}-${++seq}`;

const LOCALE_NAMES = { en: "English", he: "עברית", ar: "العربية", ru: "Русский", fr: "Français" };
const RTL_LOCALES = new Set(["he", "ar", "fa", "ur", "yi"]);
export const localeName = (loc) => LOCALE_NAMES[loc] ?? loc.toUpperCase();
export const localeDir = (loc) => (RTL_LOCALES.has(String(loc).slice(0, 2)) ? "rtl" : "ltr");

/** One editor for any field type. */
export function renderField(ctx, field, path) {
  const render = RENDERERS[field.type] ?? renderText;
  return render(ctx, field, path);
}

/** Editors for a list of fields under basePath. */
export function renderFields(ctx, fields, basePath) {
  return h("div", { class: "kcms-fields" }, fields.map((f) => renderField(ctx, f, joinPath(basePath, f.key))));
}

function shell(ctx, field, controlId, control, opts = {}) {
  const label = fieldLabel(field, ctx.locale);
  const help = labelOf(field.help, ctx.locale);
  const error = h("p", { class: "kcms-error", hidden: true, attrs: { "aria-live": "polite" } });
  const head = opts.group
    ? h("div", { class: "kcms-label", id: controlId ? `${controlId}-label` : undefined, text: label })
    : h("label", { class: "kcms-label", attrs: { for: controlId }, text: label });
  const el = h(
    "div",
    { class: ["kcms-field", `kcms-field-${field.type}`, opts.class], dataset: { kcmsPath: opts.path ?? "" } },
    label && head,
    help && h("p", { class: "kcms-help", text: help }),
    control,
    error,
  );
  el.showErrors = (problems) => {
    const first = problems[0];
    error.hidden = !first;
    error.textContent = first ? ctx.t(`invalid.${first.message}`) : "";
    el.classList.toggle("has-error", Boolean(first));
  };
  return el;
}

function checkValue(ctx, field, value, wrapper) {
  wrapper.showErrors(validateValue(field, value, "", ctx.config));
}

// ---------------------------------------------------------------------------------------------------------------
// Simple fields

function renderText(ctx, field, path) {
  const id = uid();
  const multiline = field.type === "textarea";
  const value = ctx.get(path);
  const input = multiline
    ? autosize(h("textarea", { id, class: "kcms-input kcms-textarea", rows: field.rows ?? 3, value: value ?? "" }))
    : h("input", {
        id,
        class: "kcms-input",
        type: field.type === "url" ? "url" : "text",
        value: value ?? "",
        attrs: { inputmode: field.type === "url" ? "url" : undefined, spellcheck: field.type === "url" ? "false" : undefined },
      });
  if (field.dir) input.setAttribute("dir", field.dir);
  if (field.maxLength) input.maxLength = field.maxLength;
  const placeholder = labelOf(field.placeholder, ctx.locale);
  if (placeholder) input.placeholder = placeholder;
  const el = shell(ctx, field, id, input, { path });
  input.addEventListener("input", () => {
    ctx.set(path, input.value, { coalesce: path });
    checkValue(ctx, field, input.value, el);
  });
  input.addEventListener("blur", () => ctx.endTyping());
  checkValue(ctx, field, value, el);
  return el;
}

function renderNumber(ctx, field, path) {
  const id = uid();
  const value = ctx.get(path);
  const input = h("input", {
    id,
    class: "kcms-input kcms-input-number",
    type: "number",
    value: value ?? "",
    attrs: { inputmode: "decimal", min: field.min, max: field.max, step: field.step ?? "any" },
  });
  const control = field.unit ? h("div", { class: "kcms-input-unit" }, input, h("span", { text: field.unit })) : input;
  const el = shell(ctx, field, id, control, { path });
  input.addEventListener("input", () => {
    const raw = input.value.trim();
    const num = raw === "" ? null : Number(raw);
    if (raw !== "" && !Number.isFinite(num)) return el.showErrors([{ message: "expected-number" }]);
    ctx.set(path, num, { coalesce: path });
    checkValue(ctx, field, num, el);
  });
  input.addEventListener("blur", () => ctx.endTyping());
  return el;
}

function renderBoolean(ctx, field, path) {
  const id = uid();
  const sw = h("button", {
    id,
    type: "button",
    class: "kcms-switch",
    role: "switch",
    attrs: { "aria-checked": String(Boolean(ctx.get(path))) },
  }, h("span", { class: "kcms-switch-knob" }), h("span", { class: "kcms-switch-text" }));
  const sync = () => {
    const on = Boolean(ctx.get(path));
    sw.setAttribute("aria-checked", String(on));
    sw.lastChild.textContent = on ? ctx.t("on") : ctx.t("off");
  };
  sw.addEventListener("click", () => {
    ctx.set(path, !ctx.get(path));
    sync();
  });
  sync();
  return shell(ctx, field, id, sw, { path, class: "kcms-field-inline" });
}

function renderSelect(ctx, field, path) {
  const id = uid();
  const value = ctx.get(path);
  const select = h(
    "select",
    { id, class: "kcms-input kcms-select" },
    (field.options ?? []).map((o) => {
      const v = typeof o === "object" ? o.value : o;
      const label = typeof o === "object" ? labelOf(o.label, ctx.locale) || v : o;
      return h("option", { value: v, selected: v === value, text: label });
    }),
  );
  select.addEventListener("change", () => ctx.set(path, select.value));
  return shell(ctx, field, id, select, { path });
}

// ---------------------------------------------------------------------------------------------------------------
// Paragraphs

function renderParagraphs(ctx, field, path) {
  const box = h("div", { class: "kcms-paragraphs" });
  const list = () => {
    const v = ctx.get(path);
    if (Array.isArray(v)) return v.map((p) => (typeof p === "string" ? p : String(p ?? "")));
    if (typeof v === "string" && v) return v.split(/\n\s*\n/);
    return [];
  };
  const write = (next) => {
    ctx.set(path, next);
    draw();
  };
  function draw(focusIndex) {
    const items = list();
    box.replaceChildren(
      ...items.map((text, i) => {
        const area = autosize(
          h("textarea", {
            class: "kcms-input kcms-textarea",
            rows: 3,
            value: text,
            attrs: { "aria-label": ctx.t("paragraph", { n: i + 1 }), dir: field.dir },
          }),
        );
        area.addEventListener("input", () => ctx.set(joinPath(path, i), area.value, { coalesce: `${path}[${i}]` }));
        area.addEventListener("blur", () => ctx.endTyping());
        if (focusIndex === i) requestAnimationFrame(() => area.focus());
        const move = (d) => {
          const next = list();
          const j = i + d;
          if (j < 0 || j >= next.length) return;
          [next[i], next[j]] = [next[j], next[i]];
          write(next);
        };
        return h(
          "div",
          { class: "kcms-paragraph" },
          h("span", { class: "kcms-paragraph-n", text: String(i + 1) }),
          area,
          h(
            "div",
            { class: "kcms-row-actions" },
            btn(ctx.t("moveUp"), () => move(-1), { icon: "up", iconOnly: true, disabled: i === 0 }),
            btn(ctx.t("moveDown"), () => move(1), { icon: "down", iconOnly: true, disabled: i === items.length - 1 }),
            btn(ctx.t("remove"), () => write(list().filter((_, k) => k !== i)), { icon: "trash", iconOnly: true, variant: "danger" }),
          ),
        );
      }),
      btn(ctx.t("addParagraph"), () => {
        const next = [...list(), ""];
        ctx.set(path, next);
        draw(next.length - 1);
      }, { icon: "plus", variant: "ghost" }),
    );
  }
  draw();
  return shell(ctx, field, null, box, { path, group: true });
}

// ---------------------------------------------------------------------------------------------------------------
// Images

const imageValue = (v) => (typeof v === "string" ? { src: v, alt: "" } : isPlainObject(v) ? v : { src: "", alt: "" });

// Browsers leave HEIC/HEIF photos with an unknown type on most systems, so the picker names those extensions.
const IMAGE_ACCEPT = "image/*,.heic,.heif";

function uploadErrorMessage(ctx, error, file) {
  if (error?.code === "unsupported_image") return ctx.t("unsupportedPhoto", { name: file?.name || "image" });
  return error?.message ?? String(error);
}

function uploadStatus(ctx) {
  const bar = h("div", { class: "kcms-progress", hidden: true, role: "status" },
    h("div", { class: "kcms-progress-track" }, h("div", { class: "kcms-progress-fill" })),
    h("span", { class: "kcms-progress-text" }));
  return {
    el: bar,
    show(done, total) {
      bar.hidden = false;
      bar.classList.remove("is-error");
      bar.querySelector(".kcms-progress-fill").style.width = `${Math.round(((done + 0.5) / total) * 100)}%`;
      bar.querySelector(".kcms-progress-text").textContent = ctx.t("uploading", { done: done + 1, total });
    },
    error(message) {
      bar.hidden = false;
      bar.classList.add("is-error");
      bar.querySelector(".kcms-progress-fill").style.width = "100%";
      bar.querySelector(".kcms-progress-text").textContent = ctx.t("uploadFailed", { message });
    },
    hide() {
      bar.hidden = true;
    },
  };
}

function renderImage(ctx, field, path) {
  const srcOnly = field.valueFormat === "src";
  const box = h("div", { class: "kcms-image" });
  const status = uploadStatus(ctx);
  const write = (next) => {
    ctx.set(path, srcOnly ? next.src : next);
    draw();
  };
  function draw() {
    const v = imageValue(ctx.get(path));
    const urlId = uid();
    const altId = uid();
    const url = h("input", { id: urlId, class: "kcms-input", type: "url", value: v.src ?? "", attrs: { spellcheck: "false", dir: "ltr" } });
    url.addEventListener("change", () => write({ ...imageValue(ctx.get(path)), src: url.value.trim() }));
    const alt = h("input", { id: altId, class: "kcms-input", type: "text", value: typeof v.alt === "string" ? v.alt : "" });
    alt.addEventListener("input", () => {
      if (srcOnly) return;
      ctx.set(path, { ...imageValue(ctx.get(path)), alt: alt.value }, { coalesce: `${path}.alt` });
    });
    alt.addEventListener("blur", () => ctx.endTyping());
    box.replaceChildren(
      h("div", { class: "kcms-image-preview" },
        v.src ? h("img", { src: v.src, alt: "", loading: "lazy", decoding: "async" }) : h("div", { class: "kcms-image-empty" }, uiIcon("image", 28), h("span", { text: ctx.t("noPhoto") }))),
      h("div", { class: "kcms-image-controls" },
        btn(v.src ? ctx.t("replacePhoto") : ctx.t("uploadPhoto"), async () => {
          const [file] = await pickFiles({ accept: IMAGE_ACCEPT });
          if (!file) return;
          status.show(0, 1);
          try {
            const up = await ctx.upload(file, field);
            const cur = imageValue(ctx.get(path));
            write({ ...cur, src: up.src, width: up.width ?? undefined, height: up.height ?? undefined, uploadId: up.id });
            status.hide();
          } catch (error) {
            status.error(uploadErrorMessage(ctx, error, file));
          }
        }, { icon: "upload", variant: "primary" }),
        status.el,
        !srcOnly && h("label", { class: "kcms-sublabel", attrs: { for: altId }, text: ctx.t("altText") }),
        !srcOnly && alt,
        h("details", { class: "kcms-details" }, h("summary", { text: ctx.t("imageUrl") }), url),
      ),
    );
  }
  draw();
  return shell(ctx, field, null, box, { path, group: true });
}

function renderGallery(ctx, field, path) {
  const box = h("div", { class: "kcms-gallery" });
  const status = uploadStatus(ctx);
  const captions = field.captions !== false;
  const list = () => (Array.isArray(ctx.get(path)) ? ctx.get(path).map(imageValue) : []);
  const write = (next) => {
    ctx.set(path, next);
    draw();
  };
  const move = (from, to) => {
    const next = list();
    if (to < 0 || to >= next.length || from === to) return;
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    write(next);
  };
  async function uploadMany(files) {
    const images = [];
    for (const f of files) if (isImageFile(f) || (await isHeicFile(f))) images.push(f);
    for (let i = 0; i < images.length; i++) {
      status.show(i, images.length);
      try {
        const up = await ctx.upload(images[i], field);
        const item = { src: up.src, alt: "", width: up.width ?? undefined, height: up.height ?? undefined, uploadId: up.id };
        if (captions) item.caption = "";
        write([...list(), item]);
      } catch (error) {
        status.error(uploadErrorMessage(ctx, error, images[i]));
        return;
      }
    }
    status.hide();
  }
  let dragFrom = null;
  function draw() {
    const items = list();
    const cards = items.map((item, i) => {
      const alt = h("input", { class: "kcms-input kcms-input-sm", type: "text", value: typeof item.alt === "string" ? item.alt : "", placeholder: ctx.t("altText"), attrs: { "aria-label": ctx.t("altText") } });
      alt.addEventListener("input", () => ctx.set(joinPath(path, i), { ...list()[i], alt: alt.value }, { coalesce: `${path}[${i}].alt` }));
      alt.addEventListener("blur", () => ctx.endTyping());
      let caption = null;
      if (captions) {
        caption = h("input", { class: "kcms-input kcms-input-sm", type: "text", value: typeof item.caption === "string" ? item.caption : "", placeholder: ctx.t("caption"), attrs: { "aria-label": ctx.t("caption") } });
        caption.addEventListener("input", () => ctx.set(joinPath(path, i), { ...list()[i], caption: caption.value }, { coalesce: `${path}[${i}].caption` }));
        caption.addEventListener("blur", () => ctx.endTyping());
      }
      const card = h(
        "div",
        { class: ["kcms-gallery-card", i === 0 && "is-cover"], draggable: true, dataset: { index: String(i) } },
        h("div", { class: "kcms-gallery-thumb" },
          h("img", { src: item.src, alt: "", loading: "lazy", decoding: "async", draggable: false }),
          i === 0 && h("span", { class: "kcms-badge kcms-badge-cover", text: ctx.t("cover") }),
          h("span", { class: "kcms-gallery-n", text: String(i + 1) })),
        alt,
        caption,
        h("div", { class: "kcms-row-actions" },
          btn(ctx.t("moveEarlier"), () => move(i, i - 1), { icon: "start", iconOnly: true, disabled: i === 0, class: "kcms-flip-rtl" }),
          btn(ctx.t("moveLater"), () => move(i, i + 1), { icon: "end", iconOnly: true, disabled: i === items.length - 1, class: "kcms-flip-rtl" }),
          btn(ctx.t("setCover"), () => move(i, 0), { icon: "star", iconOnly: true, disabled: i === 0 }),
          btn(ctx.t("remove"), () => write(list().filter((_, k) => k !== i)), { icon: "trash", iconOnly: true, variant: "danger" })),
      );
      card.addEventListener("dragstart", (e) => {
        dragFrom = i;
        card.classList.add("is-dragging");
        e.dataTransfer?.setData("text/plain", String(i));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      });
      card.addEventListener("dragend", () => card.classList.remove("is-dragging"));
      card.addEventListener("dragover", (e) => {
        if (dragFrom === null) return;
        e.preventDefault();
        card.classList.add("is-drop-target");
      });
      card.addEventListener("dragleave", () => card.classList.remove("is-drop-target"));
      card.addEventListener("drop", (e) => {
        if (dragFrom === null) return;
        e.preventDefault();
        e.stopPropagation();
        const from = dragFrom;
        dragFrom = null;
        move(from, i);
      });
      return card;
    });
    const drop = h(
      "div",
      { class: "kcms-dropzone" },
      uiIcon("upload", 22),
      h("span", { text: ctx.t("dropPhotos") }),
      btn(ctx.t("chooseFiles"), async () => uploadMany(await pickFiles({ accept: IMAGE_ACCEPT, multiple: true })), { variant: "ghost" }),
    );
    drop.addEventListener("dragover", (e) => {
      if (dragFrom !== null) return;
      e.preventDefault();
      drop.classList.add("is-over");
    });
    drop.addEventListener("dragleave", () => drop.classList.remove("is-over"));
    drop.addEventListener("drop", (e) => {
      if (dragFrom !== null) return;
      e.preventDefault();
      drop.classList.remove("is-over");
      uploadMany([...(e.dataTransfer?.files ?? [])]);
    });
    box.replaceChildren(
      h("div", { class: "kcms-gallery-meta", text: ctx.t("photos", { n: items.length }) }),
      h("div", { class: "kcms-gallery-grid" }, cards),
      status.el,
      drop,
    );
  }
  draw();
  return shell(ctx, field, null, box, { path, group: true });
}

// ---------------------------------------------------------------------------------------------------------------
// Containers

function renderObject(ctx, field, path) {
  const label = fieldLabel(field, ctx.locale);
  const body = renderFields(ctx, field.fields ?? [], path);
  if (!label) return h("div", { class: "kcms-object" }, body);
  return h(
    "details",
    { class: "kcms-object kcms-field", open: !field.collapsed, dataset: { kcmsPath: path } },
    h("summary", { class: "kcms-object-title", text: label }),
    labelOf(field.help, ctx.locale) && h("p", { class: "kcms-help", text: labelOf(field.help, ctx.locale) }),
    body,
  );
}

function renderBilingual(ctx, field, path) {
  const locales = localesOf(field, ctx.config);
  const uiKey = `bilingual:${path}`;
  const active = ctx.ui.get(uiKey) ?? (locales.includes(ctx.locale) ? ctx.locale : locales[0]);
  const columns = locales.map((loc) => {
    const locPath = joinPath(path, loc);
    const inner = field.fields
      ? renderFields(ctx, field.fields, locPath)
      : renderField(ctx, { ...(field.of ?? { type: "text" }), key: loc, label: localeName(loc), required: field.required }, locPath);
    return h(
      "div",
      { class: ["kcms-locale", loc === active && "is-active"], lang: loc, dir: localeDir(loc), dataset: { locale: loc } },
      field.fields && h("div", { class: "kcms-locale-name", text: localeName(loc) }),
      inner,
    );
  });
  const tabs = h(
    "div",
    { class: "kcms-tabs", role: "tablist" },
    locales.map((loc) =>
      h("button", {
        type: "button",
        role: "tab",
        class: "kcms-tab",
        attrs: { "aria-selected": String(loc === active) },
        text: localeName(loc),
        onClick: () => {
          ctx.ui.set(uiKey, loc);
          for (const tab of tabs.children) tab.setAttribute("aria-selected", String(tab.textContent === localeName(loc)));
          for (const col of columns) col.classList.toggle("is-active", col.dataset.locale === loc);
        },
      }),
    ),
  );
  const label = fieldLabel(field, ctx.locale);
  return h(
    "div",
    { class: ["kcms-field", "kcms-bilingual", `kcms-bilingual-${field.layout ?? "columns"}`], dataset: { kcmsPath: path } },
    label && h("div", { class: "kcms-label", text: label }),
    labelOf(field.help, ctx.locale) && h("p", { class: "kcms-help", text: labelOf(field.help, ctx.locale) }),
    tabs,
    h("div", { class: "kcms-locales" }, columns),
  );
}

/** A copy of an item for "Duplicate", with a unique slug/id when the list uses one. */
export function duplicateItem(field, items, index) {
  const copy = cloneJson(items[index]);
  const key = field.uniqueKey ?? (isPlainObject(copy) ? ["slug", "id"].find((k) => typeof copy[k] === "string") : undefined);
  if (key && isPlainObject(copy) && typeof copy[key] === "string") {
    const taken = new Set(items.map((it) => (isPlainObject(it) ? it[key] : undefined)));
    let n = 1;
    let candidate = `${copy[key]}-copy`;
    while (taken.has(candidate)) candidate = `${copy[key]}-copy-${++n}`;
    copy[key] = candidate;
  }
  return copy;
}

function renderList(ctx, field, path) {
  const uiKey = `list:${path}`;
  const state = ctx.ui.get(uiKey) ?? { selected: 0, query: "" };
  ctx.ui.set(uiKey, state);
  const noun = labelOf(field.itemNoun, ctx.locale) || ctx.t("item");
  const box = h("div", { class: "kcms-list" });
  const items = () => (Array.isArray(ctx.get(path)) ? ctx.get(path) : []);
  const write = (next, selected) => {
    ctx.set(path, next);
    if (selected !== undefined) state.selected = selected;
    draw();
  };
  const labelFor = (item, i) => itemLabel(field, item, i, ctx.locale);
  let masterButtons = [];

  function draw() {
    const all = items();
    if (state.selected >= all.length) state.selected = all.length - 1;
    const q = state.query.trim().toLowerCase();
    const visible = all.map((item, i) => ({ item, i })).filter(({ item }) => !q || JSON.stringify(item ?? "").toLowerCase().includes(q));
    const search = h("input", { class: "kcms-input kcms-search", type: "search", value: state.query, placeholder: ctx.t("search"), attrs: { "aria-label": ctx.t("search") } });
    search.addEventListener("input", () => {
      state.query = search.value;
      const pos = search.selectionStart;
      draw();
      const again = box.querySelector(".kcms-search");
      again.focus();
      again.setSelectionRange(pos, pos);
    });
    masterButtons = [];
    const master = h(
      "div",
      { class: "kcms-list-master" },
      all.length > 5 && search,
      h("div", { class: "kcms-list-items", role: "listbox", attrs: { "aria-label": fieldLabel(field, ctx.locale) } },
        visible.length
          ? visible.map(({ item, i }) => {
              const thumb = field.itemImage ? imageValue(getByPath(item, field.itemImage)).src : null;
              const b = h("button", {
                type: "button",
                role: "option",
                class: ["kcms-list-item", i === state.selected && "is-selected"],
                attrs: { "aria-selected": String(i === state.selected) },
                onClick: () => {
                  state.selected = i;
                  draw();
                },
              },
              thumb ? h("img", { src: thumb, alt: "", loading: "lazy" }) : h("span", { class: "kcms-list-n", text: String(i + 1) }),
              h("span", { class: "kcms-list-label", text: labelFor(item, i) }));
              masterButtons[i] = b;
              return b;
            })
          : h("p", { class: "kcms-empty", text: all.length ? ctx.t("noResults") : ctx.t("noItems") })),
      btn(ctx.t("addItem", { noun }), () => write([...all, defaultItemFor(field, ctx.config)], all.length), { icon: "plus", variant: "ghost" }),
    );
    let detail;
    const i = state.selected;
    if (i >= 0 && i < all.length) {
      const name = labelFor(all[i], i);
      const detailCtx = {
        ...ctx,
        set: (p, v, o) => {
          ctx.set(p, v, o);
          const b = masterButtons[i];
          if (b) b.querySelector(".kcms-list-label").textContent = labelFor(items()[i], i);
        },
      };
      detail = h(
        "div",
        { class: "kcms-list-detail" },
        h("div", { class: "kcms-list-toolbar" },
          h("strong", { class: "kcms-list-title", text: name }),
          h("div", { class: "kcms-row-actions" },
            btn(ctx.t("moveUp"), () => {
              const next = [...items()];
              [next[i - 1], next[i]] = [next[i], next[i - 1]];
              write(next, i - 1);
            }, { icon: "up", iconOnly: true, disabled: i === 0 }),
            btn(ctx.t("moveDown"), () => {
              const next = [...items()];
              [next[i + 1], next[i]] = [next[i], next[i + 1]];
              write(next, i + 1);
            }, { icon: "down", iconOnly: true, disabled: i === all.length - 1 }),
            btn(ctx.t("duplicate"), () => {
              const next = [...items()];
              next.splice(i + 1, 0, duplicateItem(field, next, i));
              write(next, i + 1);
            }, { icon: "copy", iconOnly: true }),
            btn(ctx.t("delete"), async () => {
              const ok = await confirmDialog(ctx.host, {
                message: ctx.t("deleteItemConfirm", { name }),
                cancelLabel: ctx.t("cancel"),
                choices: [{ label: ctx.t("delete"), value: true, variant: "danger" }],
              });
              if (ok) write(items().filter((_, k) => k !== i), Math.max(0, i - 1));
            }, { icon: "trash", iconOnly: true, variant: "danger" }))),
        renderFields(detailCtx, field.fields ?? [], joinPath(path, i)),
      );
    } else {
      detail = h("div", { class: "kcms-list-detail kcms-empty", text: all.length ? ctx.t("selectItem") : ctx.t("noItems") });
    }
    box.replaceChildren(master, detail);
  }
  draw();
  return shell(ctx, field, null, box, { path, group: true });
}

const RENDERERS = {
  text: renderText,
  textarea: renderText,
  url: renderText,
  number: renderNumber,
  boolean: renderBoolean,
  select: renderSelect,
  paragraphs: renderParagraphs,
  image: renderImage,
  gallery: renderGallery,
  object: renderObject,
  bilingual: renderBilingual,
  list: renderList,
};

