// Shared interactive widgets: a crossfade slideshow, an accessible photo lightbox and YouTube facades.
// Each works with plain markup and the `.kcms-*` rules in styles.css; none needs a framework.

import { translator } from "./i18n.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  prev: "M15 5l-7 7 7 7",
  next: "M9 5l7 7-7 7",
  close: "M6 6l12 12M18 6L6 18",
  zoomIn: "M10.5 4a6.5 6.5 0 104.2 11.5L20 20.8M10.5 7.5v6M7.5 10.5h6",
  zoomOut: "M10.5 4a6.5 6.5 0 104.2 11.5L20 20.8M7.5 10.5h6",
  play: "M8 5.5v13l11-6.5z",
};

/** An inline SVG icon (stroke style; "play" is filled). */
export function icon(doc, name, size = 22) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICONS[name] ?? name);
  if (name === "play") path.setAttribute("fill", "currentColor");
  else {
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
  }
  svg.appendChild(path);
  return svg;
}

const prefersReducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** "rtl" when the element (or the page) reads right to left. */
export function directionOf(el) {
  const holder = el && typeof el.closest === "function" ? el.closest("[dir]") : null;
  const dir = holder?.getAttribute("dir") ?? (typeof document !== "undefined" ? document.documentElement.getAttribute("dir") : null);
  return dir === "rtl" ? "rtl" : "ltr";
}

const pageT = (el) => {
  const lang = (el && el.closest && el.closest("[lang]")?.getAttribute("lang")) || undefined;
  return translator(lang);
};

function button(doc, className, label, iconName) {
  const b = doc.createElement("button");
  b.type = "button";
  b.className = className;
  b.setAttribute("aria-label", label);
  b.title = label;
  if (iconName) b.appendChild(icon(doc, iconName));
  return b;
}

// ---------------------------------------------------------------------------------------------------------------
// Slideshow

/**
 * Promotes deferred `img[data-src]` on a slide into `src`, so hidden slides never compete with the initial paint. A
 * `src` already set (by hydration, say) wins: the deferred source may name an older photo.
 */
function promoteSlide(slide) {
  if (!slide || typeof slide.querySelectorAll !== "function") return;
  for (const img of slide.querySelectorAll("img[data-src]")) {
    const deferred = img.getAttribute("data-src");
    if (deferred && !img.getAttribute("src")) img.setAttribute("src", deferred);
    img.removeAttribute("data-src");
  }
}

/**
 * A crossfade slideshow over `[data-slide]` children of root. Reuses `[data-slide-prev]`, `[data-slide-next]` and
 * `[data-slide-dots]` when present, otherwise creates them. `data-interval` (ms) and `data-autoplay="false"` on root
 * configure it, as do the options.
 */
export function initSlideshow(root, options = {}) {
  const noop = { destroy() {}, goTo() {}, next() {}, prev() {}, get index() { return 0; } };
  if (!root) return noop;
  if (root.__kcmsSlideshow) root.__kcmsSlideshow.destroy();
  const doc = root.ownerDocument;
  const slides = [...root.querySelectorAll("[data-slide]")];
  if (!slides.length) return noop;
  const t = pageT(root);
  const interval = options.interval ?? (Number(root.getAttribute("data-interval")) || 6000);
  const reduced = prefersReducedMotion();
  const autoplay = !reduced && (options.autoplay ?? root.getAttribute("data-autoplay") !== "false") && slides.length > 1;
  const created = [];
  const cleanups = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  root.classList.add("kcms-slideshow");
  if (!root.hasAttribute("role")) root.setAttribute("role", "region");
  root.setAttribute("aria-roledescription", "carousel");
  slides.forEach((slide, i) => {
    slide.classList.add("kcms-slide");
    slide.setAttribute("role", "group");
    slide.setAttribute("aria-roledescription", "slide");
    if (!slide.hasAttribute("aria-label")) slide.setAttribute("aria-label", `${i + 1} / ${slides.length}`);
  });

  let prevBtn = root.querySelector("[data-slide-prev]");
  let nextBtn = root.querySelector("[data-slide-next]");
  let dots = root.querySelector("[data-slide-dots]");
  if (slides.length > 1) {
    if (!prevBtn) {
      prevBtn = button(doc, "kcms-slideshow-arrow kcms-slideshow-prev", t("previous"), "prev");
      root.appendChild(prevBtn);
      created.push(prevBtn);
    }
    if (!nextBtn) {
      nextBtn = button(doc, "kcms-slideshow-arrow kcms-slideshow-next", t("next"), "next");
      root.appendChild(nextBtn);
      created.push(nextBtn);
    }
    if (!dots) {
      dots = doc.createElement("div");
      dots.className = "kcms-slideshow-dots";
      root.appendChild(dots);
      created.push(dots);
    }
    dots.replaceChildren(
      ...slides.map((_, i) => {
        const dot = button(doc, "kcms-slideshow-dot", t("slide", { n: i + 1 }));
        // Warm the target slide before the click, so a jump past the neighbors shows no pop-in.
        const warm = () => promoteSlide(slides[i]);
        dot.addEventListener("pointerenter", warm);
        dot.addEventListener("focus", warm);
        dot.addEventListener("click", () => {
          goTo(i);
          restart();
        });
        return dot;
      }),
    );
  }

  let index = Math.max(0, slides.findIndex((s) => s.classList.contains("is-active")));
  let timer = null;
  let preloadTimer = null;
  let paused = false;

  function scheduleNextPreload() {
    if (preloadTimer) clearTimeout(preloadTimer);
    if (slides.length <= 1) return;
    const delay = Math.max(250, Math.min(2000, Math.floor(interval / 3)));
    preloadTimer = setTimeout(() => {
      preloadTimer = null;
      promoteSlide(slides[(index + 1) % slides.length]);
    }, delay);
  }

  function goTo(i, isInit = false) {
    index = ((i % slides.length) + slides.length) % slides.length;
    promoteSlide(slides[index]);
    if (!isInit && slides.length > 1) promoteSlide(slides[(index + 1) % slides.length]);
    slides.forEach((slide, k) => {
      const active = k === index;
      slide.classList.toggle("is-active", active);
      slide.setAttribute("aria-hidden", active ? "false" : "true");
      if ("inert" in slide) slide.inert = !active;
    });
    if (dots) [...dots.children].forEach((dot, k) => dot.setAttribute("aria-current", k === index ? "true" : "false"));
    root.dispatchEvent(new CustomEvent("kcms:slide", { detail: { index } }));
  }
  const next = () => goTo(index + 1);
  const prev = () => goTo(index - 1);
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (preloadTimer) clearTimeout(preloadTimer);
    preloadTimer = null;
  }
  function restart() {
    stop();
    if (autoplay && !paused && !(doc.hidden ?? false)) {
      scheduleNextPreload();
      timer = setInterval(next, interval);
    }
  }

  const warmNeighbors = () => {
    if (slides.length <= 1) return;
    promoteSlide(slides[(index + 1) % slides.length]);
    promoteSlide(slides[(index - 1 + slides.length) % slides.length]);
  };
  if (prevBtn) {
    on(prevBtn, "pointerenter", warmNeighbors);
    on(prevBtn, "click", () => (prev(), restart()));
  }
  if (nextBtn) {
    on(nextBtn, "pointerenter", warmNeighbors);
    on(nextBtn, "click", () => (next(), restart()));
  }
  on(root, "pointerenter", () => ((paused = true), stop(), warmNeighbors()));
  on(root, "pointerleave", () => ((paused = false), restart()));
  on(root, "focusin", () => ((paused = true), stop(), warmNeighbors()));
  on(root, "focusout", (e) => {
    if (!root.contains(e.relatedTarget)) (paused = false), restart();
  });
  on(doc, "visibilitychange", restart);
  on(root, "keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const forward = (e.key === "ArrowRight") === (directionOf(root) === "ltr");
    forward ? next() : prev();
    e.preventDefault();
  });
  let startX = null;
  let startY = null;
  on(root, "touchstart", (e) => {
    warmNeighbors();
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
  }, { passive: true });
  on(root, "touchend", (e) => {
    if (startX === null) return;
    const dx = e.changedTouches[0].clientX - startX;
    const dy = e.changedTouches[0].clientY - startY;
    startX = null;
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
    const forward = dx < 0 === (directionOf(root) === "ltr");
    forward ? next() : prev();
    restart();
  }, { passive: true });

  goTo(index, true);
  restart();

  const handle = {
    destroy() {
      stop();
      for (const fn of cleanups.splice(0)) fn();
      for (const el of created) el.remove();
      if (dots && !created.includes(dots)) dots.replaceChildren();
      delete root.__kcmsSlideshow;
    },
    goTo,
    next,
    prev,
    get index() {
      return index;
    },
  };
  root.__kcmsSlideshow = handle;
  return handle;
}

// ---------------------------------------------------------------------------------------------------------------
// Lightbox

let lightboxApi = null;

/** An isolated `<bdi>` run, so neighbouring text cannot reorder it. */
function bidi(doc, text, dir) {
  const el = doc.createElement("bdi");
  el.className = dir === "ltr" ? "kcms-lb-count" : "kcms-lb-serial";
  if (dir) el.setAttribute("dir", dir);
  el.textContent = text;
  return el;
}

/** The photo, caption and serial of one `[data-lightbox-item]`. */
export function lightboxEntry(el) {
  const img = el.tagName === "IMG" ? el : el.querySelector("img");
  const src =
    el.getAttribute("data-lightbox-src") ||
    (el.tagName === "A" ? el.getAttribute("href") : null) ||
    img?.currentSrc ||
    img?.getAttribute("src") ||
    // A slide not shown yet keeps its photo deferred.
    img?.getAttribute("data-src") ||
    "";
  const caption = el.getAttribute("data-caption") ?? img?.getAttribute("alt") ?? "";
  return { src, caption, alt: img?.getAttribute("alt") || caption, serial: el.getAttribute("data-serial") ?? null, el };
}

/** The items that share a group with `item`, in page order. */
export function lightboxGroupOf(item, doc = item.ownerDocument) {
  const named = item.getAttribute("data-lightbox-group");
  if (named) return [...doc.querySelectorAll(`[data-lightbox-item][data-lightbox-group="${CSS.escape(named)}"]`)];
  const container = item.closest("[data-lightbox-group]");
  if (container) return [...container.querySelectorAll("[data-lightbox-item]")].filter((el) => !el.closest("[hidden]"));
  return [item];
}

/**
 * Opens `[data-lightbox-item]` clicks in a full-screen viewer. One delegated listener on the document handles items
 * added later (live CMS edits) without re-binding. Returns the same API on repeated calls.
 */
export function initLightbox(options = {}) {
  if (lightboxApi) return lightboxApi;
  const doc = options.document ?? document;
  const t = options.t ?? pageT(doc.documentElement);
  const ignore = options.ignore ?? (() => doc.documentElement.getAttribute("data-cms-editing") === "true");
  let entries = [];
  let index = 0;
  let opener = null;
  let zoomed = false;

  const lb = doc.createElement("div");
  lb.className = "kcms-lb";
  lb.hidden = true;
  lb.setAttribute("role", "dialog");
  lb.setAttribute("aria-modal", "true");
  lb.setAttribute("aria-label", t("lightbox"));
  const stage = doc.createElement("div");
  stage.className = "kcms-lb-stage";
  stage.setAttribute("dir", "ltr");
  const img = doc.createElement("img");
  img.className = "kcms-lb-img";
  img.alt = "";
  img.decoding = "async";
  stage.appendChild(img);
  const top = doc.createElement("div");
  top.className = "kcms-lb-top";
  const counter = doc.createElement("span");
  counter.className = "kcms-lb-counter";
  counter.setAttribute("aria-live", "polite");
  const zoomBtn = button(doc, "kcms-lb-btn kcms-lb-zoom", t("zoomIn"), "zoomIn");
  const closeBtn = button(doc, "kcms-lb-btn kcms-lb-close", t("close"), "close");
  top.append(counter, zoomBtn, closeBtn);
  const prevBtn = button(doc, "kcms-lb-btn kcms-lb-nav kcms-lb-prev", t("previous"), "prev");
  const nextBtn = button(doc, "kcms-lb-btn kcms-lb-nav kcms-lb-next", t("next"), "next");
  // The caption box lets taps through (CSS); only its text takes them, so the arrows over its padding stay tappable.
  const caption = doc.createElement("div");
  caption.className = "kcms-lb-caption";
  const captionText = doc.createElement("span");
  captionText.className = "kcms-lb-caption-text";
  caption.appendChild(captionText);
  lb.append(stage, top, prevBtn, nextBtn, caption);
  doc.body.appendChild(lb);

  function setZoom(on, event) {
    zoomed = on && Boolean(img.naturalWidth);
    lb.classList.toggle("is-zoomed", zoomed);
    zoomBtn.replaceChildren(icon(doc, zoomed ? "zoomOut" : "zoomIn"));
    zoomBtn.setAttribute("aria-label", t(zoomed ? "zoomOut" : "zoomIn"));
    zoomBtn.title = t(zoomed ? "zoomOut" : "zoomIn");
    zoomBtn.setAttribute("aria-pressed", String(zoomed));
    if (!zoomed) {
      img.style.width = "";
      return;
    }
    const rect = img.getBoundingClientRect();
    const target = Math.max(img.naturalWidth, rect.width * 2);
    const rx = event && rect.width ? (event.clientX - rect.left) / rect.width : 0.5;
    const ry = event && rect.height ? (event.clientY - rect.top) / rect.height : 0.5;
    img.style.width = `${Math.round(target)}px`;
    requestAnimationFrame(() => {
      stage.scrollLeft = rx * img.offsetWidth - stage.clientWidth / 2;
      stage.scrollTop = ry * img.offsetHeight - stage.clientHeight / 2;
    });
  }

  function show(i) {
    if (!entries.length) return;
    index = ((i % entries.length) + entries.length) % entries.length;
    const entry = entries[index];
    setZoom(false);
    lb.classList.add("is-loading");
    img.onload = () => lb.classList.remove("is-loading");
    img.onerror = () => lb.classList.remove("is-loading");
    img.src = entry.src;
    img.alt = entry.alt || "";
    const multi = entries.length > 1;
    // Each part is its own bidi island and the count always reads LTR, so photo 1 of 4 shows "1 / 4" on RTL pages too.
    const parts = [];
    if (entry.serial) parts.push(bidi(doc, entry.serial, null));
    if (multi) parts.push(bidi(doc, t("counter", { index: index + 1, total: entries.length }), "ltr"));
    counter.replaceChildren(...parts.flatMap((part, i) => (i ? [" · ", part] : [part])));
    captionText.textContent = entry.caption || "";
    caption.hidden = !entry.caption;
    prevBtn.hidden = !multi;
    nextBtn.hidden = !multi;
    for (const k of [index - 1, index + 1]) {
      const near = entries[(k + entries.length) % entries.length];
      if (multi && near && typeof Image === "function") new Image().src = near.src;
    }
  }

  const rtl = () => lb.getAttribute("dir") === "rtl";
  const forward = () => show(index + 1);
  const back = () => show(index - 1);

  function open(items, start = 0, from = null) {
    entries = items.map((it) => (it && typeof it.getAttribute === "function" ? lightboxEntry(it) : it)).filter((e) => e && e.src);
    if (!entries.length) return;
    opener = from ?? doc.activeElement;
    lb.setAttribute("dir", directionOf(from ?? doc.documentElement));
    lb.hidden = false;
    doc.documentElement.classList.add("kcms-lb-open");
    show(start);
    closeBtn.focus();
    doc.addEventListener("keydown", onKey, true);
  }

  function close() {
    if (lb.hidden) return;
    setZoom(false);
    lb.hidden = true;
    img.removeAttribute("src");
    doc.documentElement.classList.remove("kcms-lb-open");
    doc.removeEventListener("keydown", onKey, true);
    if (opener && typeof opener.focus === "function") opener.focus();
    opener = null;
  }

  function onKey(e) {
    if (lb.hidden) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (zoomed) setZoom(false);
      else close();
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      if (zoomed) return;
      e.preventDefault();
      const goesForward = (e.key === "ArrowRight") !== rtl();
      goesForward ? forward() : back();
    } else if (e.key === "+" || e.key === "=" || e.key === "-" || e.key.toLowerCase() === "z") {
      e.preventDefault();
      setZoom(e.key === "-" ? false : e.key === "+" || e.key === "=" ? true : !zoomed);
    } else if (e.key === "Tab") {
      const focusable = [...lb.querySelectorAll("button")].filter((b) => !b.hidden);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!lb.contains(doc.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && doc.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && doc.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function onDocClick(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const item = e.target && typeof e.target.closest === "function" ? e.target.closest("[data-lightbox-item]") : null;
    if (!item || lb.contains(item) || ignore(item)) return;
    const group = lightboxGroupOf(item, doc);
    e.preventDefault();
    open(group, Math.max(0, group.indexOf(item)), item);
  }

  // The buttons sit at the inline start and end (CSS), so "previous" stays on the reading side it names.
  prevBtn.addEventListener("click", back);
  nextBtn.addEventListener("click", forward);
  closeBtn.addEventListener("click", close);
  zoomBtn.addEventListener("click", () => setZoom(!zoomed));
  img.addEventListener("click", (e) => {
    e.stopPropagation();
    setZoom(!zoomed, e);
  });
  stage.addEventListener("click", (e) => {
    if (e.target === stage && !zoomed) close();
  });
  let sx = null;
  let sy = null;
  stage.addEventListener("touchstart", (e) => {
    if (zoomed || e.touches.length !== 1) return (sx = null);
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
  }, { passive: true });
  stage.addEventListener("touchend", (e) => {
    if (sx === null || zoomed) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) return close();
    if (Math.abs(dx) < 45 || Math.abs(dx) < Math.abs(dy)) return;
    // A swipe drags the photo: toward the start of the reading direction shows the next one.
    const goesForward = (dx < 0) !== rtl();
    goesForward ? forward() : back();
  }, { passive: true });
  doc.addEventListener("click", onDocClick);

  lightboxApi = {
    open: (items, start = 0) => open(items, start),
    close,
    next: forward,
    prev: back,
    zoom: (on = !zoomed) => setZoom(on),
    get isOpen() {
      return !lb.hidden;
    },
    get index() {
      return index;
    },
    destroy() {
      close();
      doc.removeEventListener("click", onDocClick);
      lb.remove();
      lightboxApi = null;
    },
  };
  return lightboxApi;
}

// ---------------------------------------------------------------------------------------------------------------
// YouTube

/** The 11-character id from an id, a watch/shorts/embed URL or a youtu.be link; null otherwise. */
export function parseYouTubeId(input) {
  if (!input) return null;
  const text = String(input).trim();
  if (/^[\w-]{11}$/.test(text)) return text;
  const m = text.match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/|\/v\/)([\w-]{11})/);
  return m ? m[1] : null;
}

export const youTubeEmbedUrl = (id) => `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0`;
export const youTubeThumbnailUrl = (id) => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`;

function facadeId(el) {
  return parseYouTubeId(el.getAttribute("data-yt-id") || el.getAttribute("data-yt-facade") || el.getAttribute("href"));
}

/**
 * Turns `[data-yt-facade]` elements under root into lightweight thumbnails that load the youtube-nocookie player
 * only on click. The id comes from `data-yt-id`, the attribute value or `href`. Delegated, so new facades work too.
 */
export function initYouTubeFacades(root = document) {
  const doc = root.ownerDocument ?? root;
  const t = pageT(root.documentElement ?? root);

  function enhance(el) {
    if (el.__kcmsYt) return;
    const id = facadeId(el);
    if (!id) return;
    el.__kcmsYt = true;
    el.classList.add("kcms-yt");
    const title = el.getAttribute("data-yt-title") || el.getAttribute("title") || "YouTube";
    if (!el.hasAttribute("aria-label")) el.setAttribute("aria-label", t("playVideo", { title }));
    if (el.tagName !== "BUTTON" && el.tagName !== "A") {
      el.setAttribute("role", "button");
      if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "0");
    }
    if (!el.querySelector("img")) {
      const thumb = doc.createElement("img");
      thumb.className = "kcms-yt-thumb";
      thumb.src = youTubeThumbnailUrl(id);
      thumb.alt = "";
      thumb.loading = "lazy";
      thumb.decoding = "async";
      el.prepend(thumb);
    }
    if (!el.querySelector("[data-yt-play], .kcms-yt-play")) {
      const play = doc.createElement("span");
      play.className = "kcms-yt-play";
      play.appendChild(icon(doc, "play", 30));
      el.appendChild(play);
    }
  }

  function activate(el) {
    const id = facadeId(el);
    if (!id) return;
    const iframe = doc.createElement("iframe");
    iframe.src = youTubeEmbedUrl(id);
    iframe.title = el.getAttribute("data-yt-title") || el.getAttribute("title") || "YouTube video";
    iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
    iframe.allowFullscreen = true;
    iframe.referrerPolicy = "strict-origin-when-cross-origin";
    iframe.className = "kcms-yt-frame";
    const wrap = doc.createElement("div");
    wrap.className = `${el.className} kcms-yt-player`.replace("kcms-yt ", "").trim();
    wrap.appendChild(iframe);
    el.replaceWith(wrap);
    iframe.focus();
  }

  const scan = () => {
    for (const el of root.querySelectorAll("[data-yt-facade]")) enhance(el);
  };
  const onClick = (e) => {
    const el = e.target && e.target.closest ? e.target.closest("[data-yt-facade]") : null;
    if (!el || !root.contains(el)) return;
    if (doc.documentElement.getAttribute("data-cms-editing") === "true") return;
    e.preventDefault();
    activate(el);
  };
  const onKey = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if (doc.documentElement.getAttribute("data-cms-editing") === "true") return;
    const el = e.target && e.target.closest ? e.target.closest("[data-yt-facade][role=button]") : null;
    if (!el || !root.contains(el)) return;
    e.preventDefault();
    activate(el);
  };
  scan();
  root.addEventListener("click", onClick);
  root.addEventListener("keydown", onKey);
  return {
    refresh: scan,
    destroy() {
      root.removeEventListener("click", onClick);
      root.removeEventListener("keydown", onKey);
    },
  };
}
