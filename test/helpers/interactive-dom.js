// Minimal interactive DOM shim for testing dom.js and fields.js in Node with zero dependencies.

function parseCompound(sel) {
  const out = { tag: null, id: null, classes: [], attrs: [], nots: [] };
  let work = sel.replace(/:scope\s*>\s*/g, "");
  work = work.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
    out.nots.push(parseCompound(inner.trim()));
    return "";
  });
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([*^$]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m;
  while ((m = re.exec(work))) {
    if (m[1]) out.tag = m[1].toUpperCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4]) out.attrs.push([m[4], m[5] ?? null, m[6] ?? m[7] ?? m[8] ?? null]);
  }
  return out;
}

function matchesOne(el, c) {
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.getAttribute("id") !== c.id) return false;
  const cls = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  if (c.classes.some((x) => !cls.includes(x))) return false;
  for (const [name, op, value] of c.attrs) {
    if (name === "disabled") {
      if (!el.disabled) return false;
      continue;
    }
    if (name === "hidden") {
      if (!el.hidden && !el.hasAttribute("hidden")) return false;
      continue;
    }
    if (!el.hasAttribute(name)) return false;
    if (value !== null) {
      const actual = el.getAttribute(name) ?? "";
      if (op === "*=") {
        if (!actual.includes(value)) return false;
      } else if (actual !== value) {
        return false;
      }
    }
  }
  for (const notC of c.nots) {
    if (matchesOne(el, notC)) return false;
  }
  return true;
}

function splitSelectorTokens(sel) {
  const tokens = [];
  let buf = "";
  let bracket = 0;
  let paren = 0;
  let quote = null;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (ch === "[") {
      bracket++;
      buf += ch;
    } else if (ch === "]") {
      bracket--;
      buf += ch;
    } else if (ch === "(") {
      paren++;
      buf += ch;
    } else if (ch === ")") {
      paren--;
      buf += ch;
    } else if (bracket === 0 && paren === 0 && (ch === ">" || /\s/.test(ch))) {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      if (ch === ">") tokens.push(">");
    } else {
      buf += ch;
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

function matchesSelector(el, sel) {
  const tokens = splitSelectorTokens(sel.trim());
  if (!tokens.length) return false;
  let idx = tokens.length - 1;
  if (!matchesOne(el, parseCompound(tokens[idx]))) return false;
  idx--;
  let cur = el.parentElement;
  while (idx >= 0) {
    let direct = false;
    if (tokens[idx] === ">") {
      direct = true;
      idx--;
    }
    if (idx < 0) break;
    const c = parseCompound(tokens[idx]);
    if (direct) {
      if (!cur || !matchesOne(cur, c)) return false;
      cur = cur.parentElement;
    } else {
      while (cur && !matchesOne(cur, c)) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    idx--;
  }
  return true;
}

class SimpleClassList {
  constructor(el) {
    this.el = el;
  }
  _list() {
    return (this.el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }
  _save(list) {
    this.el.setAttribute("class", [...new Set(list)].join(" "));
  }
  add(...names) {
    this._save([...this._list(), ...names.filter(Boolean)]);
  }
  remove(...names) {
    this._save(this._list().filter((n) => !names.includes(n)));
  }
  contains(name) {
    return this._list().includes(name);
  }
  toggle(name, force) {
    const has = this.contains(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
}

export class TestNode {}

export class TestElement extends TestNode {
  constructor(tag, doc) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this._text = "";
    this._value = "";
    this._hidden = false;
    this._disabled = false;
    this.selected = false;
    this.draggable = false;
    this.scrollTop = 0;
    this.scrollHeight = 40;
    this.offsetParent = {};
    this.style = {
      _props: new Map(),
      setProperty(name, value) {
        this._props.set(name, String(value));
      },
      removeProperty(name) {
        this._props.delete(name);
      },
      getPropertyValue(name) {
        return this._props.get(name) ?? "";
      },
    };
    this.dataset = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (typeof prop !== "string") return undefined;
          const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          return this.getAttribute(attr) ?? undefined;
        },
        set: (_t, prop, value) => {
          if (typeof prop === "string") {
            const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this.setAttribute(attr, String(value));
          }
          return true;
        },
      },
    );
    this.files = [];
    this.classList = new SimpleClassList(this);
    this._listeners = new Map();
    this.clicked = false;
  }
  get value() {
    if (this.tagName === "SELECT") {
      const sel = this.children.find((c) => c.selected);
      return sel ? sel.value : this._value;
    }
    return this._value;
  }
  set value(v) {
    this._value = String(v);
    if (this.tagName === "SELECT") {
      for (const c of this.children) c.selected = c.value === this._value;
    }
  }
  get hidden() {
    return this._hidden;
  }
  set hidden(v) {
    this._hidden = Boolean(v);
    if (this._hidden) this.attributes.set("hidden", "");
    else this.attributes.delete("hidden");
  }
  get disabled() {
    return this._disabled;
  }
  set disabled(v) {
    this._disabled = Boolean(v);
    if (this._disabled) this.attributes.set("disabled", "");
    else this.attributes.delete("disabled");
  }
  get src() {
    return this.getAttribute("src") ?? "";
  }
  set src(v) {
    this.setAttribute("src", v);
  }
  get id() {
    return this.getAttribute("id") ?? "";
  }
  set id(v) {
    this.setAttribute("id", v);
  }
  get title() {
    return this.getAttribute("title") ?? "";
  }
  set title(v) {
    this.setAttribute("title", v);
  }
  get placeholder() {
    return this.getAttribute("placeholder") ?? "";
  }
  set placeholder(v) {
    this.setAttribute("placeholder", v);
  }
  get className() {
    return this.getAttribute("class") ?? "";
  }
  set className(v) {
    this.setAttribute("class", v);
  }
  get lastChild() {
    return this.children[this.children.length - 1] ?? null;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get textContent() {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text;
  }
  set textContent(v) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this._text = String(v);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "hidden") this._hidden = true;
    if (name === "disabled") this._disabled = true;
    if (name === "value") this._value = String(value);
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "hidden") this._hidden = false;
    if (name === "disabled") this._disabled = false;
  }
  appendChild(child) {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...children) {
    for (const c of children) {
      if (typeof c === "string") {
        const node = new TestElement("#text", this.ownerDocument);
        node._text = c;
        this.appendChild(node);
      } else if (c) {
        this.appendChild(c);
      }
    }
  }
  prepend(...children) {
    for (const c of [...children].reverse()) {
      const node = typeof c === "string" ? Object.assign(new TestElement("#text", this.ownerDocument), { _text: c }) : c;
      node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  replaceChildren(...children) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this._text = "";
    this.append(...children);
  }
  replaceWith(node) {
    if (!this.parentElement) return;
    const p = this.parentElement;
    const idx = p.children.indexOf(this);
    if (idx >= 0) {
      node.remove();
      node.parentElement = p;
      p.children[idx] = node;
      this.parentElement = null;
    }
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    if (idx >= 0) siblings.splice(idx, 1);
    this.parentElement = null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    const ev = {
      defaultPrevented: false,
      propagationStopped: false,
      target: event.target ?? this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      ...event,
    };
    const doc = this.ownerDocument;
    if (doc?._dispatchCapture) doc._dispatchCapture(ev);
    let cur = this;
    while (cur && !ev.propagationStopped) {
      for (const fn of [...(cur._listeners.get(ev.type) ?? [])]) fn(ev);
      if (ev.bubbles === false) break;
      cur = cur.parentElement;
    }
    if (!ev.propagationStopped && ev.bubbles !== false && doc?._dispatchBubble) doc._dispatchBubble(ev);
    return !ev.defaultPrevented;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 200, bottom: 40, width: 200, height: 40 };
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  click() {
    this.clicked = true;
    this.dispatchEvent({ type: "click" });
  }
  matches(selector) {
    return selector.split(",").some((s) => matchesSelector(this, s.trim()));
  }
  closest(selector) {
    for (let el = this; el; el = el.parentElement) if (el.matches(selector)) return el;
    return null;
  }
  *descendants() {
    for (const c of this.children) {
      yield c;
      yield* c.descendants();
    }
  }
  querySelectorAll(selector) {
    if (selector.startsWith(":scope >")) {
      const sub = selector.replace(/^:scope\s*>\s*/, "");
      return this.children.filter((el) => el.matches(sub));
    }
    return [...this.descendants()].filter((el) => el.matches(selector));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  contains(other) {
    for (let el = other; el; el = el.parentElement) if (el === this) return true;
    return false;
  }
}

export function installTestDom() {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    Node: globalThis.Node,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const docCaptureListeners = new Map();
  const docBubbleListeners = new Map();
  const winListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new TestElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new TestElement(tag, doc);
    },
    addEventListener(type, fn, opts) {
      const cap = opts === true || (typeof opts === "object" && Boolean(opts?.capture));
      const map = cap ? docCaptureListeners : docBubbleListeners;
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn, opts) {
      const cap = opts === true || (typeof opts === "object" && Boolean(opts?.capture));
      const map = cap ? docCaptureListeners : docBubbleListeners;
      map.get(type)?.delete(fn);
    },
    _dispatchCapture(ev) {
      for (const fn of [...(docCaptureListeners.get(ev.type) ?? [])]) {
        if (ev.propagationStopped) break;
        fn(ev);
      }
    },
    _dispatchBubble(ev) {
      for (const fn of [...(docBubbleListeners.get(ev.type) ?? [])]) {
        if (ev.propagationStopped) break;
        fn(ev);
      }
    },
    dispatchKeydown(key, extra = {}) {
      const ev = {
        type: "keydown",
        key,
        shiftKey: false,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...extra,
      };
      for (const fn of [...(docCaptureListeners.get("keydown") ?? [])]) fn(ev);
      for (const fn of [...(docBubbleListeners.get("keydown") ?? [])]) fn(ev);
      return ev;
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
  };
  doc.documentElement = new TestElement("html", doc);
  doc.body = new TestElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
    },
    listeners: winListeners,
  };

  globalThis.Node = TestNode;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 1;
  };

  return {
    doc,
    win,
    restore() {
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.Node = prev.Node;
      globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    },
  };
}
