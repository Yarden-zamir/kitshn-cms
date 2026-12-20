// Field editors for the Content Studio and the inline popover. Each renderer reads its value through ctx.get and
// writes through ctx.set; composite fields redraw only themselves, so typing never loses focus.

import { isHeicFile, isImageFile } from "./client.js";
import { autosize, btn, confirmDialog, h, pickFiles, toast, uiIcon } from "./dom.js";
import { foldText } from "./inbox.js";
import { cloneJson, getByPath, isPlainObject, joinPath } from "./path.js";
import { DEFAULT_LOCALES, defaultItemFor, fieldLabel, itemLabel, labelOf, localesOf, resolveSelectOptions, validateValue } from "./schema.js";
import { parseYouTubeId, youTubeThumbnailUrl } from "./widgets.js";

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
  const label = opts.hideLabel ? "" : fieldLabel(field, ctx.locale);
  const help = opts.hideLabel ? "" : labelOf(field.help, ctx.locale);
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

function validationConfig(ctx) {
  const store = typeof ctx.getStore === "function" ? ctx.getStore() : ctx.config?.defaults;
  return store ? { ...(ctx.config ?? {}), store } : ctx.config;
}

function checkValue(ctx, field, value, wrapper) {
  wrapper.showErrors(validateValue(field, value, "", validationConfig(ctx)));
}

// ---------------------------------------------------------------------------------------------------------------
// Simple fields

function renderText(ctx, field, path, opts = {}) {
  const id = uid();
  const multiline = field.type === "textarea";
  const value = ctx.get(path);
  const inputType =
    field.type === "url" ? "url" : field.type === "email" ? "email" : field.type === "phone" ? "tel" : "text";
  const inputMode =
    field.type === "url" ? "url" : field.type === "email" ? "email" : field.type === "phone" ? "tel" : undefined;
  const ltrDefault = field.type === "url" || field.type === "email" || field.type === "phone";
  const input = multiline
    ? autosize(h("textarea", { id, class: "kcms-input kcms-textarea", rows: field.rows ?? 3, value: value ?? "" }))
    : h("input", {
        id,
        class: "kcms-input",
        type: inputType,
        value: value ?? "",
        attrs: {
          inputmode: inputMode,
          spellcheck: ltrDefault ? "false" : undefined,
        },
      });
  if (field.dir) input.setAttribute("dir", field.dir);
  else if (ltrDefault) input.setAttribute("dir", "ltr");
  if (field.maxLength) input.maxLength = field.maxLength;
  const placeholder = labelOf(field.placeholder, ctx.locale);
  if (placeholder) input.placeholder = placeholder;
  const el = shell(ctx, field, id, input, { path, ...opts });
  input.addEventListener("input", () => {
    ctx.set(path, input.value, { coalesce: path });
    checkValue(ctx, field, input.value, el);
  });
  input.addEventListener("blur", () => ctx.endTyping());
  checkValue(ctx, field, value, el);
  return el;
}

function renderYouTube(ctx, field, path, opts = {}) {
  const id = uid();
  const value = ctx.get(path) ?? "";
  const input = h("input", {
    id,
    class: "kcms-input",
    type: "text",
    value,
    placeholder: labelOf(field.placeholder, ctx.locale) || ctx.t("youtubeHint"),
    attrs: { dir: "ltr", spellcheck: "false" },
  });
  const thumbImg = h("img", { alt: "", loading: "lazy", decoding: "async" });
  const idTag = h("span", { class: "kcms-yt-preview-id", dir: "ltr" });
  const preview = h("div", { class: "kcms-yt-preview", hidden: true }, thumbImg, idTag);
  const syncPreview = (raw) => {
    const ytId = parseYouTubeId(raw);
    preview.hidden = !ytId;
    if (ytId) {
      thumbImg.src = youTubeThumbnailUrl(ytId);
      idTag.textContent = ytId;
    } else {
      thumbImg.removeAttribute("src");
      idTag.textContent = "";
    }
  };
  const wrap = h("div", { class: "kcms-youtube-field" }, input, preview);
  const el = shell(ctx, field, id, wrap, { path, ...opts });
  input.addEventListener("input", () => {
    ctx.set(path, input.value, { coalesce: path });
    syncPreview(input.value);
    checkValue(ctx, field, input.value, el);
  });
  input.addEventListener("blur", () => ctx.endTyping());
  syncPreview(value);
  checkValue(ctx, field, value, el);
  return el;
}

function renderNumber(ctx, field, path, opts = {}) {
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
  const el = shell(ctx, field, id, control, { path, ...opts });
  input.addEventListener("input", () => {
    const raw = input.value.trim();
    const num = raw === "" ? null : Number(raw);
    if (raw !== "" && !Number.isFinite(num)) return el.showErrors([{ message: "expected-number" }]);
    ctx.set(path, num, { coalesce: path });
    checkValue(ctx, field, num, el);
  });
  input.addEventListener("blur", () => ctx.endTyping());
  checkValue(ctx, field, value, el);
  return el;
}

function renderBoolean(ctx, field, path, opts = {}) {
  const id = uid();
  const sw = h(
    "button",
    {
      id,
      type: "button",
      class: "kcms-switch",
      role: "switch",
      attrs: { "aria-checked": String(Boolean(ctx.get(path))) },
    },
    h("span", { class: "kcms-switch-knob" }),
    h("span", { class: "kcms-switch-text" }),
  );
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
  return shell(ctx, field, id, sw, { path, class: "kcms-field-inline", ...opts });
}

function renderSelect(ctx, field, path, opts = {}) {
  const id = uid();
  const value = ctx.get(path);
  const storeData = typeof ctx.getStore === "function" ? ctx.getStore() : ctx.config?.defaults;
  const normalized = resolveSelectOptions(field, storeData, ctx.config, ctx.locale);
  const known = normalized.some((o) => o.value === value);
  const fallbackOption = !known
    ? value === undefined || value === null || value === ""
      ? h("option", { value: "", selected: true, disabled: Boolean(field.required), text: ctx.t("selectPlaceholder") })
      : h("option", { value: String(value), selected: true, text: String(value) })
    : null;
  const select = h(
    "select",
    { id, class: "kcms-input kcms-select" },
    fallbackOption,
    normalized.map((o) => h("option", { value: o.value, selected: o.value === value, text: o.label })),
  );
  const el = shell(ctx, field, id, select, { path, ...opts });
  select.addEventListener("change", () => {
    ctx.set(path, select.value);
    checkValue(ctx, field, select.value, el);
  });
  checkValue(ctx, field, value, el);
  return el;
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
        area.addEventListener("input", () => {
          const raw = ctx.get(path);
          if (!Array.isArray(raw)) {
            const next = list();
            next[i] = area.value;
            ctx.set(path, next, { coalesce: `${path}[${i}]` });
          } else {
            ctx.set(joinPath(path, i), area.value, { coalesce: `${path}[${i}]` });
          }
        });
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
// Images & Gallery

const imageValue = (v) => (typeof v === "string" ? { src: v, alt: "" } : isPlainObject(v) ? v : { src: "", alt: "" });

// Browsers leave HEIC/HEIF photos with an unknown type on most systems, so the picker names those extensions.
const IMAGE_ACCEPT = "image/*,.heic,.heif,.hif";

function uploadErrorMessage(ctx, error, file) {
  if (error?.code === "unsupported_image") return ctx.t("unsupportedPhoto", { name: file?.name || "image" });
  return error?.message ?? String(error);
}

function uploadStatus(ctx) {
  const bar = h(
    "div",
    { class: "kcms-progress", hidden: true, role: "status" },
    h("div", { class: "kcms-progress-track" }, h("div", { class: "kcms-progress-fill" })),
    h("span", { class: "kcms-progress-text" }),
  );
  return {
    el: bar,
    preparing(done, total) {
      bar.hidden = false;
      bar.classList.remove("is-error");
      bar.querySelector(".kcms-progress-fill").style.width = `${Math.round(((done + 0.25) / total) * 100)}%`;
      bar.querySelector(".kcms-progress-text").textContent = ctx.t("preparingPhoto", { done: done + 1, total });
    },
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

function previewImg(src, ctx, extraProps = {}) {
  const broken = h("div", { class: "kcms-image-empty kcms-image-broken", hidden: true }, uiIcon("image", 24), h("span", { text: ctx.t("imageLoadError") }));
  const img = h("img", {
    src,
    alt: "",
    loading: "lazy",
    decoding: "async",
    ...extraProps,
    onError: () => {
      img.hidden = true;
      broken.hidden = false;
    },
    onLoad: () => {
      img.hidden = false;
      broken.hidden = true;
    },
  });
  return [img, broken];
}

function clearedImageMeta(cur) {
  const next = { ...cur, src: "" };
  delete next.width;
  delete next.height;
  delete next.uploadId;
  return next;
}

/**
 * Renders either a plain string input or per-locale inputs when `value` is a localized `{ en, he, ar }` object
 * (or when `forceLocalized` is true), preserving sibling locales on every edit.
 */
function localizedTextInput(ctx, { value, label, compact = false, showCompactLabel = false, forceLocalized = false, getLatest, onWrite, coalesceBase }) {
  if (isPlainObject(value) || forceLocalized) {
    const obj = isPlainObject(value) ? value : typeof value === "string" && value ? { [ctx.locale]: value } : {};
    const locales = [...new Set([...(ctx.config?.locales ?? DEFAULT_LOCALES), ...Object.keys(obj)])].filter(Boolean);
    return h(
      "div",
      { class: ["kcms-loc-inputs", compact && "is-compact"] },
      compact ? showCompactLabel && h("div", { class: "kcms-gallery-field-label", text: label }) : h("div", { class: "kcms-sublabel", text: label }),
      locales.map((loc) => {
        const inpId = uid();
        const inp = h("input", {
          id: inpId,
          class: ["kcms-input", compact && "kcms-input-sm"],
          type: "text",
          value: typeof obj[loc] === "string" ? obj[loc] : "",
          placeholder: compact ? `${label} (${loc.toUpperCase()})` : "",
          attrs: { lang: loc, dir: localeDir(loc), "aria-label": `${label} (${localeName(loc)})` },
        });
        inp.addEventListener("input", () => {
          const latest = getLatest();
          const base = isPlainObject(latest) ? latest : typeof latest === "string" && latest ? { [ctx.locale]: latest } : {};
          onWrite({ ...base, [loc]: inp.value }, `${coalesceBase}.${loc}`);
        });
        inp.addEventListener("blur", () => ctx.endTyping());
        return h(
          "div",
          { class: "kcms-loc-input-row" },
          h("label", { class: "kcms-loc-badge", attrs: { for: inpId }, text: loc.toUpperCase(), title: localeName(loc) }),
          inp,
        );
      }),
    );
  }
  const inpId = uid();
  const inp = h("input", {
    id: inpId,
    class: ["kcms-input", compact && "kcms-input-sm"],
    type: "text",
    value: typeof value === "string" ? value : "",
    placeholder: compact ? label : undefined,
    attrs: { "aria-label": compact && !showCompactLabel ? label : undefined },
  });
  inp.addEventListener("input", () => onWrite(inp.value, coalesceBase));
  inp.addEventListener("blur", () => ctx.endTyping());
  if (compact && !showCompactLabel) return inp;
  if (compact && showCompactLabel) {
    return h("div", { class: "kcms-gallery-field" }, h("label", { class: "kcms-gallery-field-label", attrs: { for: inpId }, text: label }), inp);
  }
  return h("div", { class: "kcms-img-text-group" }, h("label", { class: "kcms-sublabel", attrs: { for: inpId }, text: label }), inp);
}

function renderImage(ctx, field, path) {
  const srcOnly = field.valueFormat === "src";
  const box = h("div", { class: "kcms-image" });
  const status = uploadStatus(ctx);
  let busy = false;
  const write = (next) => {
    ctx.set(path, srcOnly ? next.src : next);
    draw();
  };
  async function uploadSingle(file) {
    if (!file || busy) return;
    busy = true;
    draw();
    status.preparing(0, 1);
    try {
      if (!(isImageFile(file) || (await isHeicFile(file)))) {
        status.hide();
        toast(ctx.host, ctx.t("noSupportedPhotos"), "error");
        return;
      }
      const up = await ctx.upload(file, field, {
        onStage: (stage) => {
          if (stage === "preparing") status.preparing(0, 1);
          else if (stage === "uploading") status.show(0, 1);
        },
      });
      const cur = imageValue(ctx.get(path));
      write({ ...cur, src: up.src, width: up.width ?? undefined, height: up.height ?? undefined, uploadId: up.id });
      status.hide();
    } catch (error) {
      status.error(uploadErrorMessage(ctx, error, file));
    } finally {
      busy = false;
      draw();
    }
  }
  box.addEventListener("dragover", (e) => {
    if (busy) return;
    e.preventDefault();
    box.classList.add("is-over");
  });
  box.addEventListener("dragleave", (e) => {
    if (!box.contains(e.relatedTarget)) box.classList.remove("is-over");
  });
  box.addEventListener("drop", (e) => {
    e.preventDefault();
    box.classList.remove("is-over");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) uploadSingle(files[0]);
  });

  function draw() {
    const v = imageValue(ctx.get(path));
    const urlId = uid();
    const url = h("input", { id: urlId, class: "kcms-input", type: "url", value: v.src ?? "", attrs: { spellcheck: "false", dir: "ltr" } });
    url.addEventListener("change", () => {
      const nextSrc = url.value.trim();
      const cur = clearedImageMeta(imageValue(ctx.get(path)));
      write({ ...cur, src: nextSrc });
    });
    const urlDetailsKey = `details:${path}:url`;
    const urlDetails = h("details", { class: "kcms-details", open: Boolean(ctx.ui.get(urlDetailsKey)) }, h("summary", { text: ctx.t("imageUrl") }), url);
    urlDetails.addEventListener("toggle", () => ctx.ui.set(urlDetailsKey, urlDetails.open));
    const altControl = !srcOnly
      ? localizedTextInput(ctx, {
          value: v.alt,
          label: ctx.t("altText"),
          forceLocalized: Boolean(field.localizedAlt),
          getLatest: () => imageValue(ctx.get(path)).alt,
          onWrite: (nextAlt, coalesce) => {
            ctx.set(path, { ...imageValue(ctx.get(path)), alt: nextAlt }, { coalesce });
          },
          coalesceBase: `${path}.alt`,
        })
      : null;
    box.replaceChildren(
      h(
        "div",
        { class: "kcms-image-preview" },
        v.src
          ? previewImg(v.src, ctx)
          : h("div", { class: "kcms-image-empty" }, uiIcon("image", 28), h("span", { text: ctx.t("noPhoto") })),
      ),
      h(
        "div",
        { class: "kcms-image-controls" },
        h(
          "div",
          { class: "kcms-row-actions kcms-wrap" },
          btn(
            v.src ? ctx.t("replacePhoto") : ctx.t("uploadPhoto"),
            async () => {
              const [file] = await pickFiles({ accept: IMAGE_ACCEPT });
              if (file) await uploadSingle(file);
            },
            { icon: "upload", variant: "primary", disabled: busy },
          ),
          v.src &&
            btn(ctx.t("removePhoto"), () => write(clearedImageMeta(imageValue(ctx.get(path)))), {
              icon: "trash",
              variant: "danger",
              disabled: busy,
            }),
        ),
        status.el,
        altControl,
        urlDetails,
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
  const captionLabelText = labelOf(field.captionLabel, ctx.locale) || ctx.t("caption");
  let busy = false;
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
    if (!files.length || busy) return;
    busy = true;
    draw();
    status.preparing(0, files.length);
    const failed = [];
    try {
      const images = [];
      for (const f of files) if (isImageFile(f) || (await isHeicFile(f))) images.push(f);
      if (!images.length) {
        status.hide();
        toast(ctx.host, ctx.t("noSupportedPhotos"), "error");
        return;
      }
      for (let i = 0; i < images.length; i++) {
        status.preparing(i, images.length);
        try {
          const up = await ctx.upload(images[i], field, {
            onStage: (stage) => {
              if (stage === "preparing") status.preparing(i, images.length);
              else if (stage === "uploading") status.show(i, images.length);
            },
          });
          const item = { src: up.src, alt: "", width: up.width ?? undefined, height: up.height ?? undefined, uploadId: up.id };
          if (captions) item.caption = "";
          write([...list(), item]);
        } catch (error) {
          failed.push({ name: images[i]?.name || `#${i + 1}`, message: uploadErrorMessage(ctx, error, images[i]) });
        }
      }
      if (failed.length === 1) {
        status.error(failed[0].message);
      } else if (failed.length > 1) {
        const msg = ctx.t("uploadPartialFailed", { names: failed.map((f) => f.name).join(", ") });
        status.error(msg);
        toast(ctx.host, msg, "error", 6000);
      } else {
        status.hide();
      }
    } finally {
      busy = false;
      draw();
    }
  }
  async function replaceAt(index) {
    if (busy) return;
    const [file] = await pickFiles({ accept: IMAGE_ACCEPT, multiple: false });
    if (!file) return;
    busy = true;
    draw();
    status.preparing(0, 1);
    try {
      if (!(isImageFile(file) || (await isHeicFile(file)))) {
        status.hide();
        toast(ctx.host, ctx.t("noSupportedPhotos"), "error");
        return;
      }
      const up = await ctx.upload(file, field, {
        onStage: (stage) => {
          if (stage === "preparing") status.preparing(0, 1);
          else if (stage === "uploading") status.show(0, 1);
        },
      });
      const next = list();
      if (index >= 0 && index < next.length) {
        next[index] = { ...next[index], src: up.src, width: up.width ?? undefined, height: up.height ?? undefined, uploadId: up.id };
        write(next);
      }
      status.hide();
    } catch (error) {
      status.error(uploadErrorMessage(ctx, error, file));
    } finally {
      busy = false;
      draw();
    }
  }

  let dragFrom = null;
  function clearDragVisuals() {
    for (const el of box.querySelectorAll(".is-drop-target, .is-dragging")) {
      el.classList.remove("is-drop-target", "is-dragging");
    }
  }

  function draw() {
    const items = list();
    const cards = items.map((item, i) => {
      const altControl = localizedTextInput(ctx, {
        value: item.alt,
        label: ctx.t("altText"),
        compact: true,
        showCompactLabel: true,
        forceLocalized: Boolean(field.localizedAlt),
        getLatest: () => list()[i]?.alt,
        onWrite: (nextAlt, coalesce) => {
          const cur = list()[i];
          if (cur) ctx.set(joinPath(path, i), { ...cur, alt: nextAlt }, { coalesce });
        },
        coalesceBase: `${path}[${i}].alt`,
      });
      const captionControl = captions
        ? localizedTextInput(ctx, {
            value: item.caption,
            label: captionLabelText,
            compact: true,
            showCompactLabel: true,
            forceLocalized: Boolean(field.localizedCaption),
            getLatest: () => list()[i]?.caption,
            onWrite: (nextCap, coalesce) => {
              const cur = list()[i];
              if (cur) ctx.set(joinPath(path, i), { ...cur, caption: nextCap }, { coalesce });
            },
            coalesceBase: `${path}[${i}].caption`,
          })
        : null;
      const card = h(
        "div",
        { class: ["kcms-gallery-card", i === 0 && "is-cover"], draggable: true, dataset: { index: String(i) } },
        h(
          "div",
          { class: "kcms-gallery-thumb" },
          previewImg(item.src, ctx, { draggable: false }),
          i === 0 && h("span", { class: "kcms-badge kcms-badge-cover", text: ctx.t("cover") }),
          h("span", { class: "kcms-gallery-n", text: String(i + 1) }),
        ),
        altControl,
        captionControl,
        h(
          "div",
          { class: "kcms-row-actions" },
          btn(ctx.t("moveEarlier"), () => move(i, i - 1), { icon: "start", iconOnly: true, disabled: i === 0, class: "kcms-flip-rtl kcms-gallery-move" }),
          btn(ctx.t("moveLater"), () => move(i, i + 1), { icon: "end", iconOnly: true, disabled: i === items.length - 1, class: "kcms-flip-rtl kcms-gallery-move" }),
          btn(ctx.t("replacePhoto"), () => replaceAt(i), { icon: "upload", iconOnly: true, disabled: busy }),
          btn(ctx.t("setCover"), () => move(i, 0), { icon: "star", iconOnly: true, disabled: i === 0 }),
          btn(
            ctx.t("remove"),
            () => {
              const prev = list();
              write(prev.filter((_, k) => k !== i));
              toast(ctx.host, ctx.t("photoRemoved"), "info", 5000, {
                label: ctx.t("undo"),
                onClick: () => write(prev),
              });
            },
            { icon: "trash", iconOnly: true, variant: "danger", disabled: busy },
          ),
        ),
      );
      // Prevent text selection inside alt/caption inputs from starting a card drag.
      const interactive = (node) => Boolean(node && typeof node.closest === "function" && node.closest("input, textarea, button, select, a"));
      card.addEventListener("pointerdown", (e) => {
        card.draggable = !interactive(e.target);
      });
      card.addEventListener("pointerup", () => {
        card.draggable = true;
      });
      card.addEventListener("dragstart", (e) => {
        if (interactive(e.target)) {
          e.preventDefault();
          return;
        }
        dragFrom = i;
        card.classList.add("is-dragging");
        e.dataTransfer?.setData("text/plain", String(i));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      });
      card.addEventListener("dragend", () => {
        dragFrom = null;
        card.draggable = true;
        clearDragVisuals();
      });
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
        clearDragVisuals();
        move(from, i);
      });
      return card;
    });
    const drop = h(
      "div",
      { class: "kcms-dropzone" },
      uiIcon("upload", 22),
      h("span", { class: "kcms-dropzone-hint", text: ctx.t("dropPhotos") }),
      btn(ctx.t("chooseFiles"), async () => uploadMany(await pickFiles({ accept: IMAGE_ACCEPT, multiple: true })), { variant: "ghost", disabled: busy }),
    );
    drop.addEventListener("dragover", (e) => {
      if (dragFrom !== null || busy) return;
      e.preventDefault();
      drop.classList.add("is-over");
    });
    drop.addEventListener("dragleave", () => drop.classList.remove("is-over"));
    drop.addEventListener("drop", (e) => {
      if (dragFrom !== null || busy) return;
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
  const uiKey = `details:${path}`;
  const isOpen = ctx.ui.has(uiKey) ? Boolean(ctx.ui.get(uiKey)) : !field.collapsed;
  const el = h(
    "details",
    { class: "kcms-object kcms-field", open: isOpen, dataset: { kcmsPath: path } },
    h("summary", { class: "kcms-object-title", text: label }),
    labelOf(field.help, ctx.locale) && h("p", { class: "kcms-help", text: labelOf(field.help, ctx.locale) }),
    body,
  );
  el.addEventListener("toggle", () => ctx.ui.set(uiKey, el.open));
  return el;
}

function stripFieldRequired(fields) {
  return (fields ?? []).map((f) => {
    const next = f.required ? { ...f, required: false } : { ...f };
    if (next.fields) next.fields = stripFieldRequired(next.fields);
    return next;
  });
}

function renderBilingual(ctx, field, path) {
  const locales = localesOf(field, ctx.config);
  const uiKey = `bilingual:${path}`;
  let active = ctx.ui.get(uiKey) ?? (locales.includes(ctx.locale) ? ctx.locale : locales[0]);
  const reqLocales = Array.isArray(field.requiredLocales) ? field.requiredLocales : null;
  const relaxPerLocale = Boolean(field.requireOneOf);
  const columns = locales.map((loc) => {
    const locPath = joinPath(path, loc);
    const locRequired = !relaxPerLocale && (!reqLocales || reqLocales.includes(loc));
    const inner = field.fields
      ? renderFields(ctx, locRequired ? field.fields : stripFieldRequired(field.fields), locPath)
      : renderField(ctx, { ...(field.of ?? { type: "text" }), key: loc, label: localeName(loc), required: Boolean(field.required && locRequired) }, locPath);
    return h(
      "div",
      { class: ["kcms-locale", loc === active && "is-active"], lang: loc, dir: localeDir(loc), dataset: { locale: loc } },
      field.fields && h("div", { class: "kcms-locale-name", text: localeName(loc) }),
      inner,
    );
  });
  const tabMap = new Map();
  const tabs = h(
    "div",
    { class: "kcms-tabs", role: "tablist" },
    locales.map((loc) => {
      const errDot = h("span", { class: "kcms-tab-error-dot", hidden: true, attrs: { "aria-hidden": "true" } });
      const tab = h(
        "button",
        {
          type: "button",
          role: "tab",
          class: "kcms-tab",
          dataset: { locale: loc },
          attrs: { "aria-selected": String(loc === active) },
          onClick: () => {
            active = loc;
            ctx.ui.set(uiKey, loc);
            for (const [k, btnEl] of tabMap) btnEl.setAttribute("aria-selected", String(k === loc));
            for (const col of columns) col.classList.toggle("is-active", col.dataset.locale === loc);
            syncTabErrors();
          },
        },
        h("span", { text: localeName(loc) }),
        errDot,
      );
      tabMap.set(loc, tab);
      return tab;
    }),
  );
  const syncTabErrors = () => {
    columns.forEach((col, idx) => {
      const loc = locales[idx];
      const tab = tabMap.get(loc);
      if (!tab) return;
      const hasErr = Boolean(col.querySelector(".has-error"));
      tab.classList.toggle("has-error", hasErr);
      const dot = tab.querySelector(".kcms-tab-error-dot");
      if (dot) dot.hidden = !hasErr;
    });
  };
  const localesEl = h("div", { class: "kcms-locales" }, columns);
  localesEl.addEventListener("input", syncTabErrors);
  localesEl.addEventListener("change", syncTabErrors);
  syncTabErrors();

  const label = fieldLabel(field, ctx.locale);
  return h(
    "div",
    { class: ["kcms-field", "kcms-bilingual", `kcms-bilingual-${field.layout ?? "columns"}`], dataset: { kcmsPath: path } },
    label && h("div", { class: "kcms-label", text: label }),
    labelOf(field.help, ctx.locale) && h("p", { class: "kcms-help", text: labelOf(field.help, ctx.locale) }),
    tabs,
    localesEl,
  );
}

/** A copy of an item for "Duplicate", with a unique slug/id when the list uses one. */
export function duplicateItem(field, items, index) {
  const copy = cloneJson(items[index]);
  const key = field.uniqueKey ?? (isPlainObject(copy) ? ["slug", "id"].find((k) => typeof copy[k] === "string") : undefined);
  if (key && isPlainObject(copy) && typeof copy[key] === "string") {
    const taken = new Set(items.map((it) => (isPlainObject(it) ? it[key] : undefined)).filter(Boolean));
    const base = copy[key].trim() || "item";
    let n = 1;
    let candidate = `${base}-copy`;
    while (taken.has(candidate)) candidate = `${base}-copy-${++n}`;
    copy[key] = candidate;
  }
  return copy;
}

function deduplicateAddedItem(field, items, item) {
  const key = field.uniqueKey ?? (isPlainObject(item) ? ["slug", "id"].find((k) => typeof item[k] === "string") : undefined);
  if (!key || !isPlainObject(item) || typeof item[key] !== "string") return item;
  const raw = item[key].trim();
  if (!raw) return item;
  const taken = new Set(items.map((it) => (isPlainObject(it) ? it[key] : undefined)).filter(Boolean));
  if (!taken.has(raw)) return item;
  let n = 2;
  let candidate = `${raw}-${n}`;
  while (taken.has(candidate)) candidate = `${raw}-${++n}`;
  return { ...item, [key]: candidate };
}

const SKIP_SEARCH_KEYS = new Set(["src", "width", "height", "uploadId"]);

function collectValues(node, out, digitOut) {
  if (typeof node === "string") {
    out.push(node);
    const d = node.replace(/\D+/g, "");
    if (d.length >= 6) digitOut.push(d);
    return;
  }
  if (typeof node === "number") {
    out.push(String(node));
    return;
  }
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectValues(item, out, digitOut);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (SKIP_SEARCH_KEYS.has(k)) continue;
    collectValues(v, out, digitOut);
  }
}

function itemSearchData(item) {
  const parts = [];
  const digits = [];
  collectValues(item, parts, digits);
  return { text: foldText(parts.join(" ")), digits: digits.join(" ") };
}

function findFieldByKey(fields, key) {
  for (const f of fields ?? []) {
    if (f.key === key) return f;
    if (!f.key && f.fields) {
      const nested = findFieldByKey(f.fields, key);
      if (nested) return nested;
    }
  }
  return null;
}

function renderPrimitiveList(ctx, field, path) {
  const box = h("div", { class: "kcms-prim-list" });
  const noun = labelOf(field.itemNoun, ctx.locale) || ctx.t("item");
  const innerField = { ...field.of, key: undefined, label: undefined };
  const list = () => (Array.isArray(ctx.get(path)) ? ctx.get(path) : []);
  const write = (next, focusIndex) => {
    ctx.set(path, next);
    draw(focusIndex);
  };
  function draw(focusIndex) {
    const items = list();
    box.replaceChildren(
      ...(items.length
        ? items.map((_item, i) => {
            const itemPath = joinPath(path, i);
            const control = renderField(ctx, innerField, itemPath);
            if (focusIndex === i) requestAnimationFrame(() => control.querySelector("input, textarea, select, button")?.focus());
            const move = (d) => {
              const next = [...list()];
              const j = i + d;
              if (j < 0 || j >= next.length) return;
              [next[i], next[j]] = [next[j], next[i]];
              write(next);
            };
            return h(
              "div",
              { class: "kcms-prim-row" },
              h("span", { class: "kcms-paragraph-n", text: String(i + 1) }),
              h("div", { class: "kcms-prim-control" }, control),
              h(
                "div",
                { class: "kcms-row-actions" },
                btn(ctx.t("moveUp"), () => move(-1), { icon: "up", iconOnly: true, disabled: i === 0 }),
                btn(ctx.t("moveDown"), () => move(1), { icon: "down", iconOnly: true, disabled: i === items.length - 1 }),
                btn(ctx.t("remove"), () => write(list().filter((_, k) => k !== i)), { icon: "trash", iconOnly: true, variant: "danger" }),
              ),
            );
          })
        : [h("p", { class: "kcms-empty", text: ctx.t("noItems") })]),
      btn(
        ctx.t("addItem", { noun }),
        () => {
          const next = [...list(), defaultItemFor(field, ctx.config)];
          write(next, next.length - 1);
        },
        { icon: "plus", variant: "ghost" },
      ),
    );
  }
  draw();
  return shell(ctx, field, null, box, { path, group: true });
}

function renderList(ctx, field, path) {
  if (field.of && !field.fields) return renderPrimitiveList(ctx, field, path);
  const uiKey = `list:${path}`;
  const state = ctx.ui.get(uiKey) ?? { selected: 0, query: "", filter: "", mobileDetail: false };
  if (state.filter === undefined) state.filter = "";
  if (state.mobileDetail === undefined) state.mobileDetail = false;
  ctx.ui.set(uiKey, state);

  const noun = labelOf(field.itemNoun, ctx.locale) || ctx.t("item");
  const box = h("div", { class: ["kcms-list", state.mobileDetail && "is-detail-mobile"] });
  const items = () => (Array.isArray(ctx.get(path)) ? ctx.get(path) : []);
  const labelFor = (item, i) => itemLabel(field, item, i, ctx.locale);
  const isFiltered = () => Boolean(state.query.trim() || state.filter);

  // Mount persistent master controls ONCE so typing never loses focus, IME, or scroll position.
  const searchInput = h("input", {
    class: "kcms-input kcms-search",
    type: "search",
    value: state.query,
    placeholder: ctx.t("search"),
    attrs: { "aria-label": ctx.t("search") },
  });
  const countBadge = h("span", { class: "kcms-list-count" });
  const searchWrap = h("div", { class: "kcms-list-search-wrap" }, searchInput, countBadge);
  const filterWrap = field.filterBy ? h("div", { class: "kcms-list-filters", role: "tablist" }) : null;
  const itemsBox = h("div", { class: "kcms-list-items", role: "listbox", attrs: { "aria-label": fieldLabel(field, ctx.locale) } });
  const addBtn = btn(
    ctx.t("addItem", { noun }),
    () => {
      const all = items();
      const added = deduplicateAddedItem(field, all, defaultItemFor(field, ctx.config));
      if (field.filterBy && state.filter && isPlainObject(added)) {
        added[field.filterBy] = state.filter;
      }
      state.query = "";
      state.filter = "";
      searchInput.value = "";
      state.mobileDetail = true;
      write([...all, added], all.length);
    },
    { icon: "plus", variant: "ghost" },
  );
  const master = h("div", { class: "kcms-list-master" }, searchWrap, filterWrap, itemsBox, addBtn);
  const detailHost = h("div", { class: "kcms-list-detail" });
  box.append(master, detailHost);

  let masterButtons = [];
  let upBtn = null;
  let downBtn = null;
  let reorderHintEl = null;

  const syncReorderButtons = () => {
    const all = items();
    const filtered = isFiltered();
    const i = state.selected;
    if (upBtn) {
      upBtn.disabled = filtered || i <= 0;
      upBtn.title = filtered ? ctx.t("reorderDisabledFiltered") : ctx.t("moveUp");
    }
    if (downBtn) {
      downBtn.disabled = filtered || i >= all.length - 1;
      downBtn.title = filtered ? ctx.t("reorderDisabledFiltered") : ctx.t("moveDown");
    }
    if (reorderHintEl) reorderHintEl.hidden = !filtered;
  };

  searchInput.addEventListener("input", () => {
    state.query = searchInput.value;
    const prevSel = state.selected;
    drawMaster({ autoSelect: true });
    if (state.selected !== prevSel) drawDetail();
    syncReorderButtons();
  });

  function write(next, selected) {
    ctx.set(path, next);
    if (selected !== undefined) state.selected = selected;
    drawMaster();
    drawDetail();
  }

  function filterOptions(all) {
    if (!field.filterBy) return [];
    const seen = new Map();
    const schemaField = findFieldByKey(field.fields, field.filterBy);
    if (schemaField && schemaField.type === "select") {
      const storeData = typeof ctx.getStore === "function" ? ctx.getStore() : ctx.config?.defaults;
      for (const opt of resolveSelectOptions(schemaField, storeData, ctx.config, ctx.locale)) {
        if (opt.value !== "" && !seen.has(opt.value)) seen.set(opt.value, opt.label);
      }
    }
    for (const item of all) {
      let val;
      try {
        val = getByPath(item, field.filterBy);
      } catch {
        val = undefined;
      }
      if (typeof val === "string" && val.trim() && !seen.has(val)) seen.set(val, val);
    }
    return [...seen.entries()].map(([value, label]) => ({ value, label }));
  }

  function scrollPaneTop() {
    const paneEl = typeof box.closest === "function" ? box.closest(".kcms-pane") : null;
    if (paneEl) paneEl.scrollTop = 0;
  }

  function drawMaster({ autoSelect = false, focusFilterValue = null, focusSelectedItem = false } = {}) {
    const all = items();
    if (state.selected >= all.length) state.selected = all.length - 1;
    if (all.length === 0) state.mobileDetail = false;
    box.classList.toggle("is-detail-mobile", Boolean(state.mobileDetail && all.length > 0));

    searchWrap.hidden = !(all.length > 5 || state.query);
    if (searchInput.value !== state.query) searchInput.value = state.query;

    const q = foldText(state.query).trim();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const activeFilter = state.filter;
    let visible = all
      .map((item, i) => ({ item, i, rank: 2 }))
      .filter((entry) => {
        const { item, i } = entry;
        if (field.filterBy && activeFilter) {
          let fv;
          try {
            fv = getByPath(item, field.filterBy);
          } catch {
            fv = undefined;
          }
          if (String(fv ?? "") !== activeFilter) return false;
        }
        if (!terms.length) return true;
        const data = itemSearchData(item);
        const matches = terms.every((term) => {
          if (data.text.includes(term)) return true;
          const td = term.replace(/\D+/g, "");
          return td.length >= 4 && data.digits.includes(td);
        });
        if (!matches) return false;
        const lbl = foldText(labelFor(item, i));
        if (lbl.startsWith(q)) entry.rank = 0;
        else if (terms.every((term) => lbl.includes(term))) entry.rank = 1;
        return true;
      });

    if (terms.length) {
      visible.sort((a, b) => a.rank - b.rank || a.i - b.i);
    }

    if (autoSelect && visible.length > 0 && !visible.some((v) => v.i === state.selected)) {
      state.selected = visible[0].i;
    }

    countBadge.textContent = ctx.t("matchCount", { shown: visible.length, total: all.length });
    countBadge.hidden = !all.length;

    if (filterWrap) {
      const opts = filterOptions(all);
      if (state.filter && !opts.some((o) => o.value === state.filter)) state.filter = "";
      filterWrap.hidden = opts.length === 0;
      filterWrap.classList.toggle("is-scroll", opts.length > 5);
      if (opts.length > 0) {
        const counts = new Map();
        for (const item of all) {
          let fv;
          try {
            fv = getByPath(item, field.filterBy);
          } catch {
            fv = undefined;
          }
          if (typeof fv === "string" && fv) counts.set(fv, (counts.get(fv) ?? 0) + 1);
        }
        const activateFilter = (nextVal) => {
          const prevSel = state.selected;
          state.filter = nextVal;
          drawMaster({ autoSelect: true, focusFilterValue: nextVal });
          if (state.selected !== prevSel) drawDetail();
          syncReorderButtons();
        };
        const chipButtons = [
          h(
            "button",
            {
              type: "button",
              role: "tab",
              class: "kcms-pill kcms-pill-sm",
              dataset: { filterVal: "" },
              attrs: { "aria-selected": String(!state.filter) },
              onClick: () => activateFilter(""),
            },
            h("span", { text: ctx.t("all") }),
            h("span", { class: "kcms-pill-count", text: String(all.length) }),
          ),
          ...opts.map((opt) =>
            h(
              "button",
              {
                type: "button",
                role: "tab",
                class: "kcms-pill kcms-pill-sm",
                dataset: { filterVal: opt.value },
                attrs: { "aria-selected": String(state.filter === opt.value) },
                onClick: () => activateFilter(state.filter === opt.value ? "" : opt.value),
              },
              h("span", { text: opt.label }),
              h("span", { class: "kcms-pill-count", text: String(counts.get(opt.value) ?? 0) }),
            ),
          ),
        ];
        filterWrap.replaceChildren(...chipButtons);
        if (focusFilterValue !== null) {
          const targetChip = chipButtons.find((b) => b.dataset.filterVal === focusFilterValue);
          targetChip?.focus?.({ preventScroll: true });
        }
      }
    }

    const prevScroll = itemsBox.scrollTop;
    masterButtons = [];
    itemsBox.replaceChildren(
      ...(visible.length
        ? visible.map(({ item, i }) => {
            const thumb = field.itemImage ? imageValue(getByPath(item, field.itemImage)).src : null;
            const b = h(
              "button",
              {
                type: "button",
                role: "option",
                class: ["kcms-list-item", i === state.selected && "is-selected"],
                attrs: { "aria-selected": String(i === state.selected) },
                onClick: () => {
                  const wasMobileMaster = !state.mobileDetail;
                  state.selected = i;
                  state.mobileDetail = true;
                  drawMaster({ focusSelectedItem: true });
                  drawDetail();
                  if (wasMobileMaster) scrollPaneTop();
                },
              },
              thumb ? h("img", { src: thumb, alt: "", loading: "lazy" }) : h("span", { class: "kcms-list-n", text: String(i + 1) }),
              h("span", { class: "kcms-list-label", text: labelFor(item, i) }),
            );
            masterButtons[i] = b;
            return b;
          })
        : [h("p", { class: "kcms-empty", text: all.length ? ctx.t("noResults") : ctx.t("noItems") })]),
    );
    itemsBox.scrollTop = prevScroll;
    if (focusSelectedItem && masterButtons[state.selected]) {
      masterButtons[state.selected].focus?.({ preventScroll: true });
    }
  }

  function drawDetail() {
    const all = items();
    if (state.selected >= all.length) state.selected = all.length - 1;
    const i = state.selected;
    upBtn = null;
    downBtn = null;
    reorderHintEl = null;
    box.classList.toggle("is-detail-mobile", Boolean(state.mobileDetail && all.length > 0));
    if (i >= 0 && i < all.length) {
      detailHost.classList.remove("kcms-empty");
      const name = labelFor(all[i], i);
      const titleEl = h("strong", { class: "kcms-list-title", text: name });
      const backBtn = btn(
        ctx.t("backToList"),
        () => {
          state.mobileDetail = false;
          box.classList.remove("is-detail-mobile");
        },
        { icon: "start", variant: "ghost", class: "kcms-list-back kcms-flip-rtl" },
      );
      upBtn = btn(
        ctx.t("moveUp"),
        () => {
          if (isFiltered() || i <= 0) return;
          const next = [...items()];
          [next[i - 1], next[i]] = [next[i], next[i - 1]];
          write(next, i - 1);
        },
        { icon: "up", iconOnly: true, disabled: isFiltered() || i === 0 },
      );
      downBtn = btn(
        ctx.t("moveDown"),
        () => {
          if (isFiltered() || i >= items().length - 1) return;
          const next = [...items()];
          [next[i + 1], next[i]] = [next[i], next[i + 1]];
          write(next, i + 1);
        },
        { icon: "down", iconOnly: true, disabled: isFiltered() || i === all.length - 1 },
      );
      reorderHintEl = h("p", { class: "kcms-help kcms-reorder-hint", hidden: !isFiltered(), text: ctx.t("reorderDisabledFiltered") });
      syncReorderButtons();
      const detailCtx = {
        ...ctx,
        set: (p, v, o) => {
          state.mobileDetail = true;
          ctx.set(p, v, o);
          const updated = items()[i];
          const nextName = labelFor(updated, i);
          titleEl.textContent = nextName;
          const b = masterButtons[i];
          if (b) {
            const lbl = b.querySelector(".kcms-list-label");
            if (lbl) lbl.textContent = nextName;
            if (field.itemImage) {
              const nextThumb = imageValue(getByPath(updated, field.itemImage)).src;
              const curImg = b.querySelector("img");
              const curNum = b.querySelector(".kcms-list-n");
              if (nextThumb) {
                if (curImg) {
                  if (curImg.getAttribute("src") !== nextThumb) curImg.src = nextThumb;
                } else if (curNum) {
                  curNum.replaceWith(h("img", { src: nextThumb, alt: "", loading: "lazy" }));
                }
              } else if (curImg) {
                curImg.replaceWith(h("span", { class: "kcms-list-n", text: String(i + 1) }));
              }
            }
          }
          if (field.filterBy && (p === joinPath(joinPath(path, i), field.filterBy) || p.endsWith(`.${field.filterBy}`))) {
            drawMaster();
          }
          if (field.uniqueKey && p === joinPath(joinPath(path, i), field.uniqueKey)) {
            const curVal = typeof v === "string" ? v.trim() : "";
            const dup = Boolean(
              curVal &&
                items().some((other, idx) => idx !== i && isPlainObject(other) && typeof other[field.uniqueKey] === "string" && other[field.uniqueKey].trim() === curVal),
            );
            const fieldEl = detailHost.querySelector(`[data-kcms-path="${p}"]`);
            if (fieldEl && typeof fieldEl.showErrors === "function" && dup) {
              fieldEl.showErrors([{ message: "duplicate-key" }]);
            }
          }
        },
      };
      detailHost.replaceChildren(
        backBtn,
        h(
          "div",
          { class: "kcms-list-toolbar" },
          titleEl,
          h(
            "div",
            { class: "kcms-row-actions" },
            upBtn,
            downBtn,
            btn(
              ctx.t("duplicate"),
              () => {
                const next = [...items()];
                next.splice(i + 1, 0, duplicateItem(field, next, i));
                write(next, i + 1);
              },
              { icon: "copy", iconOnly: true },
            ),
            btn(
              ctx.t("delete"),
              async () => {
                const curName = labelFor(items()[i], i);
                const ok = await confirmDialog(ctx.host, {
                  message: ctx.t("deleteItemConfirm", { name: curName }),
                  cancelLabel: ctx.t("cancel"),
                  choices: [{ label: ctx.t("delete"), value: true, variant: "danger" }],
                });
                if (ok) write(items().filter((_, k) => k !== i), Math.max(0, i - 1));
              },
              { icon: "trash", iconOnly: true, variant: "danger" },
            ),
          ),
        ),
        reorderHintEl,
        renderFields(detailCtx, field.fields ?? [], joinPath(path, i)),
      );
    } else {
      detailHost.classList.add("kcms-empty");
      detailHost.replaceChildren(all.length ? ctx.t("selectItem") : ctx.t("noItems"));
    }
  }

  drawMaster();
  drawDetail();
  return shell(ctx, field, null, box, { path, group: true });
}

const RENDERERS = {
  text: renderText,
  textarea: renderText,
  url: renderText,
  email: renderText,
  phone: renderText,
  youtube: renderYouTube,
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
