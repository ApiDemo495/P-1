/**
 * LoopClear — test-only DOM harness (NOT shipped to any desk).
 *
 * Provides just enough of the DOM, Window, Storage, fetch and crypto surfaces
 * for the real `shared-ui/*.js` modules to boot and render inside Node, so the
 * consent flow, renderers, modal, focus trap and storage namespacing can be
 * *executed* rather than only pattern-matched.
 *
 * Hardening the harness adds on top of a normal browser:
 *   - setting innerHTML / outerHTML / insertAdjacentHTML throws
 *   - setting a style attribute or touching element.style throws
 *   - every fetch() is recorded with its exact RequestInit
 *   - unknown element IDs resolved through getElementById throw
 *     (so a renderer can never silently write into a missing container)
 */

/* ------------------------------------------------------------------ */
/* nodes                                                               */
/* ------------------------------------------------------------------ */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

// Boolean content attributes that reflect to an IDL property in browsers.
const REFLECTED = new Set(['id', 'title', 'type', 'disabled', 'checked', 'role', 'hidden', 'autofocus', 'required', 'multiple', 'selected']);

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

class LCEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.key = init.key;
    this.shiftKey = Boolean(init.shiftKey);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.target = init.target || null;
    this.defaultPrevented = false;
    this.propagationStopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

class LCClassList {
  constructor(element) { this.element = element; }
  _tokens() {
    const value = this.element.getAttribute('class');
    return value ? value.split(/\s+/).filter(Boolean) : [];
  }
  _write(tokens) { this.element.setAttribute('class', tokens.join(' ')); }
  add(...names) {
    const tokens = this._tokens();
    for (const name of names) if (name && !tokens.includes(name)) tokens.push(name);
    this._write(tokens);
  }
  remove(...names) { this._write(this._tokens().filter((t) => !names.includes(t))); }
  contains(name) { return this._tokens().includes(name); }
  toggle(name, force) {
    const has = this.contains(name);
    const want = force === undefined ? !has : Boolean(force);
    if (want) this.add(name); else this.remove(name);
    return want;
  }
  get length() { return this._tokens().length; }
  toString() { return this._tokens().join(' '); }
}

class LCNode {
  constructor(document) {
    this.ownerDocument = document;
    this.childNodes = [];
    this.parentNode = null;
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  appendChild(child) {
    if (!child) throw new Error('appendChild called with ' + child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!child) throw new Error('insertBefore called with ' + child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    if (index < 0) throw new Error('insertBefore: reference node is not a child');
    this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    for (const node of nodes) this.appendChild(node);
  }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value !== '' && value !== null && value !== undefined) {
      this.appendChild(new LCTextNode(this.ownerDocument, String(value)));
    }
  }
  _descendants(out = []) {
    for (const child of this.childNodes) {
      out.push(child);
      if (child.nodeType === 1) child._descendants(out);
    }
    return out;
  }
}

class LCTextNode extends LCNode {
  constructor(document, data) {
    super(document);
    this.nodeType = 3;
    this.data = String(data);
  }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
}

class LCElement extends LCNode {
  constructor(document, tagName, namespace) {
    super(document);
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.localName = tagName.toLowerCase();
    this.namespaceURI = namespace || 'http://www.w3.org/1999/xhtml';
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = new LCClassList(this);
    // IDL-only slots (do not reflect)
    this._value = '';
    this._checked = false;
    this.autocomplete = '';
    this.inputMode = '';
  }

  /* ---- attributes ---- */
  /**
   * Raw write used only by the HTML parser: loading a document that happens to
   * contain a style attribute is data, not app behaviour. Shipped code always
   * goes through setAttribute(), which is guarded.
   */
  _setRaw(name, value) {
    const key = String(name).toLowerCase();
    this.attributes.set(key, String(value));
    if (key === 'checked') this._checked = value !== 'false';
    if (key === 'disabled') this._disabled = value !== 'false';
  }
  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    if (key === 'style') throw new Error('Harness violation: style attribute set on <' + this.localName + '>');
    this._setRaw(key, value);
    if (key === 'checked') this._checked = value !== 'false';
    if (key === 'disabled') this._disabled = value !== 'false';
  }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }
  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this.attributes.delete(key);
    // Browsers reset the reflected IDL property when the content attribute goes away.
    if (key === 'disabled') this._disabled = false;
    if (key === 'checked') this._checked = false;
  }
  hasAttribute(name) { return this.attributes.has(String(name).toLowerCase()); }

  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get title() { return this.getAttribute('title') || ''; }
  set title(v) { this.setAttribute('title', v); }
  get role() { return this.getAttribute('role') || ''; }
  set role(v) { this.setAttribute('role', v); }
  get type() { return this.getAttribute('type') || (this.localName === 'input' ? 'text' : ''); }
  set type(v) { this.setAttribute('type', v); }
  get disabled() { return Boolean(this._disabled); }
  set disabled(v) { if (v) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
  get checked() { return this._checked; }
  set checked(v) { this._checked = Boolean(v); }
  get value() { return this._value; }
  set value(v) { this._value = String(v); }
  get href() { return this.getAttribute('href') || ''; }
  set href(v) { this.setAttribute('href', v); }
  get content() { return this.getAttribute('content') || ''; }
  set content(v) { this.setAttribute('content', v); }
  get rel() { return this.getAttribute('rel') || ''; }
  set rel(v) { this.setAttribute('rel', v); }
  get src() { return this.getAttribute('src') || ''; }
  set src(v) { this.setAttribute('src', v); }

  /* ---- style is banned by the project rules; make that loud ---- */
  get style() { throw new Error('Harness violation: .style used on <' + this.localName + '> (use CSS classes)'); }

  /* ---- XSS sinks are banned; make those loud too ---- */
  set innerHTML(_v) { throw new Error('Harness violation: innerHTML assignment'); }
  get innerHTML() { throw new Error('Harness violation: innerHTML read'); }
  set outerHTML(_v) { throw new Error('Harness violation: outerHTML assignment'); }
  insertAdjacentHTML() { throw new Error('Harness violation: insertAdjacentHTML'); }

  /* ---- events ---- */
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    const list = this.listeners.get(event.type) || [];
    for (const fn of [...list]) fn.call(this, event);
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return false;
    this.dispatchEvent(new LCEvent('click', { target: this }));
    return true;
  }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }

  /* ---- traversal / selectors ---- */
  matches(selector) { return matchesSelector(this, selector); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const out = [];
    for (const node of this._descendants()) {
      if (node.nodeType === 1 && matchesCommaSelector(node, selector)) out.push(node);
    }
    return out;
  }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (matchesCommaSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  contains(other) {
    let node = other;
    while (node) {
      if (node === this) return true;
      node = node.parentNode;
    }
    return false;
  }
  /* Serialisation used by assertions only (never by shipped code). */
  get outerText() { return this.textContent; }
}

/* ------------------------------------------------------------------ */
/* selectors                                                           */
/* ------------------------------------------------------------------ */

function parseCompound(text) {
  const parts = [];
  const re = /(\*)|([a-zA-Z][\w-]*)|(#[-\w]+)|(\.[-\w]+)|(\[[\w-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\]]+))?\])|(:not\(([^)]*)\))/g;
  let match;
  while ((match = re.exec(text))) {
    if (match[1]) parts.push({ kind: 'any' });
    else if (match[2]) parts.push({ kind: 'tag', value: match[2].toLowerCase() });
    else if (match[3]) parts.push({ kind: 'id', value: match[3].slice(1) });
    else if (match[4]) parts.push({ kind: 'class', value: match[4].slice(1) });
    else if (match[5]) {
      const inner = match[5].slice(1, -1);
      const eq = /^(?:\s*)([\w-]+)\s*=\s*(.+?)\s*$/.exec(inner);
      if (eq) parts.push({ kind: 'attrValue', name: eq[1].toLowerCase(), value: eq[2].replace(/^["']|["']$/g, '') });
      else parts.push({ kind: 'attr', name: inner.trim().toLowerCase() });
    } else if (match[6]) parts.push({ kind: 'not', value: match[7].trim() });
  }
  return parts;
}

function matchesSelector(element, compound) {
  const parts = parseCompound(compound);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part.kind === 'any') continue;
    if (part.kind === 'tag') {
      if (element.localName !== part.value) return false;
    } else if (part.kind === 'id') {
      if (element.id !== part.value) return false;
    } else if (part.kind === 'class') {
      if (!element.classList.contains(part.value)) return false;
    } else if (part.kind === 'attr') {
      if (!element.hasAttribute(part.name)) return false;
    } else if (part.kind === 'attrValue') {
      if (element.getAttribute(part.name) !== part.value) return false;
    } else if (part.kind === 'not') {
      if (matchesSelector(element, part.value)) return false;
    }
  }
  return true;
}

function matchesCommaSelector(element, selector) {
  return selector.split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
    // Support descendant chains: "a b" -> b must have an ancestor a.
    const chain = part.split(/\s+/);
    if (!matchesSelector(element, chain[chain.length - 1])) return false;
    let node = element.parentNode;
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      let matched = false;
      while (node && node.nodeType === 1) {
        if (matchesSelector(node, chain[i])) { matched = true; node = node.parentNode; break; }
        node = node.parentNode;
      }
      if (!matched) return false;
    }
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* tiny HTML parser (enough for the shipped, well-formed desk pages)   */
/* ------------------------------------------------------------------ */

function parseHtml(document, html) {
  const stack = [];
  let cursor = 0;
  const root = document.createElement('html');
  let parent = root;
  const attrRe = /([-\w:@]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

  while (cursor < html.length) {
    const next = html.indexOf('<', cursor);
    if (next === -1) {
      addText(html.slice(cursor));
      break;
    }
    if (next > cursor) addText(html.slice(cursor, next));

    if (html.startsWith('<!--', next)) {
      const end = html.indexOf('-->', next);
      cursor = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', next)) {
      const end = html.indexOf('>', next);
      cursor = end === -1 ? html.length : end + 1;
      continue;
    }
    const close = /^<\/\s*([a-zA-Z][-\w]*)\s*>/.exec(html.slice(next));
    if (close) {
      const name = close[1].toLowerCase();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].localName === name) {
          stack.length = i;
          parent = i === 0 ? root : stack[i - 1];
          break;
        }
      }
      cursor = next + close[0].length;
      continue;
    }
    const open = /^<\s*([a-zA-Z][-\w]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)\s*>/.exec(html.slice(next));
    if (!open) { cursor = next + 1; continue; }

    const name = open[1].toLowerCase();
    // The document's root element already is <html>; reuse it instead of nesting
    // a second one when the markup spells the tag out.
    const isRoot = name === 'html' && root.localName === 'html' && root.childNodes.length === 0;
    const element = isRoot ? root : document.createElement(name);
    attrRe.lastIndex = 0;
    let attr;
    while ((attr = attrRe.exec(open[2]))) {
      const value = attr[2] !== undefined ? attr[2] : attr[3] !== undefined ? attr[3] : attr[4] !== undefined ? attr[4] : '';
      const key = attr[1].toLowerCase();
      if (key === 'checked' || key === 'disabled') {
        element._setRaw(key, '');
        if (key === 'checked') element.checked = true;
        if (key === 'disabled') element.disabled = true;
      } else {
        // Parser writes bypass the runtime guard: markup is data, app code is behaviour.
        element._setRaw(key, decodeEntities(value));
      }
    }
    if (!isRoot) parent.appendChild(element);
    if (!VOID_TAGS.has(name) && open[3] !== '/') {
      stack.push(element);
      parent = element;
    }
    cursor = next + open[0].length;
  }
  return root;

  function addText(text) {
    const clean = decodeEntities(text);
    if (clean.trim() === '') {
      if (/\n/.test(clean) || clean === '') return;
    }
    parent.appendChild(new LCTextNode(document, clean));
  }
}


/* ------------------------------------------------------------------ */
/* storage                                                             */
/* ------------------------------------------------------------------ */

class LCStorage {
  constructor(label) { this.label = label; this.map = new Map(); }
  get length() { return this.map.size; }
  key(i) { return [...this.map.keys()][i] ?? null; }
  getItem(k) { return this.map.has(String(k)) ? this.map.get(String(k)) : null; }
  setItem(k, v) { this.map.set(String(k), String(v)); }
  removeItem(k) { this.map.delete(String(k)); }
  clear() { this.map.clear(); }
  keys() { return [...this.map.keys()]; }
}

/* ------------------------------------------------------------------ */
/* document / window construction                                      */
/* ------------------------------------------------------------------ */

export function createDom(options = {}) {
  const document = {
    nodeType: 9,
    readyState: 'complete',
    listeners: new Map(),
    activeElement: null,
    getElementById(id) {
      const found = root.querySelectorAll('#' + id);
      if (found.length === 0) {
        const error = new Error(`Harness: no element with id "${id}" exists in the page`);
        error.missingId = id;
        throw error;
      }
      return found[0];
    },
    querySelector(selector) {
      const found = matchesSelector(bodyOrRoot(), selector) ? [bodyOrRoot()] : [];
      return [...found, ...bodyOrRoot().querySelectorAll(selector)][0] || null;
    },
    querySelectorAll(selector) { return bodyOrRoot().querySelectorAll(selector); },
    createElement(tag) { return new LCElement(document, tag); },
    createElementNS(ns, tag) { return new LCElement(document, tag, ns); },
    createTextNode(text) { return new LCTextNode(document, text); },
    createDocumentFragment() { return new LCElement(document, 'fragment'); },
    addEventListener(type, fn) {
      if (!document.listeners.has(type)) document.listeners.set(type, []);
      document.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = document.listeners.get(type);
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(event) {
      const list = document.listeners.get(event.type) || [];
      for (const fn of [...list]) fn.call(document, event);
      return !event.defaultPrevented;
    },
  };

  const root = parseHtml(document, options.html || '<html><body></body></html>');
  const body = root.querySelector('body') || root.appendChild(document.createElement('body'));
  document.documentElement = root;
  document.body = body;
  document.activeElement = body;
  // document.querySelector must see <head> too, so search from the root element.
  function bodyOrRoot() { return root; }

  const url = options.url || 'http://127.0.0.1:4101/index.html';
  const parsed = new URL(url);
  const location = {
    href: url,
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    host: parsed.host,
    port: parsed.port,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };

  const fetchLog = [];
  const fetchImpl = options.fetchImpl || (async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => '' }));
  const fetchSpy = async (input, init = {}) => {
    const target = String(typeof input === 'string' ? input : input.url);
    const resolved = new URL(target, url).href;
    fetchLog.push({ target, resolved, init, signal: init.signal });
    return fetchImpl(resolved, init, fetchLog.length - 1);
  };

  const localStorage = new LCStorage('localStorage');
  const sessionStorage = new LCStorage('sessionStorage');
  const calls = { print: 0, confirm: [], alerts: [] };
  const window = {
    location,
    document,
    localStorage,
    sessionStorage,
    fetch: fetchSpy,
    matchMedia: (query) => ({
      matches: Boolean(options.reducedMotion) && /prefers-reduced-motion/.test(query),
      media: query,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }),
    print: () => {
      calls.print += 1;
      // Some browsers refuse to print (blocked popup, sandboxed frame, headless kiosk)
      // and window.print() throws; tests need to exercise that path.
      if (options.printThrows) {
        throw new Error(options.printThrows === true ? 'Printing is blocked by this browser' : String(options.printThrows));
      }
    },
    alert: (message) => { calls.alerts.push(message); },
    confirm: (message) => {
      calls.confirm.push(message);
      const answers = options.confirmAnswers || [true];
      return answers[Math.min(calls.confirm.length - 1, answers.length - 1)] !== false;
    },
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
  };

  const globals = {
    window,
    document,
    localStorage,
    sessionStorage,
    fetch: fetchSpy,
    LCEvent,
  };

  return {
    window,
    document,
    root,
    body,
    localStorage,
    sessionStorage,
    fetchLog,
    calls,
    globals,
    LCEvent,
    text(selector) {
      const node = selector.startsWith('#') ? document.getElementById(selector.slice(1)) : document.querySelector(selector);
      return node ? node.textContent : null;
    },
    ids() {
      return root.querySelectorAll('[id]').map((node) => node.getAttribute('id'));
    },
    dump(selector) {
      const node = typeof selector === 'string' ? (selector.startsWith('#') ? document.getElementById(selector.slice(1)) : document.querySelector(selector)) : selector;
      if (!node) return '(missing)';
      return node.textContent.replace(/\s+/g, ' ').trim().slice(0, 4000);
    },
    async flush(ticks = 30) {
      for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

/* ------------------------------------------------------------------ */
/* install / teardown of the harness globals                           */
/* ------------------------------------------------------------------ */

export function install(dom) {
  const previous = new Map();
  const names = Object.keys(dom.globals);
  for (const name of names) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value: dom.globals[name], writable: true, configurable: true });
  }
  return () => {
    for (const name of names) {
      const descriptor = previous.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

/** Build a Response-like object good enough for fetchOwnJson + fetchPeerManifest. */
export function jsonResponse(body, options = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  const contentType = options.contentType ?? 'application/json; charset=utf-8';
  const streaming = options.streaming !== false;
  return {
    ok: options.ok !== false,
    status: options.status ?? 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    body: streaming
      ? {
          getReader() {
            let offset = 0;
            const chunkSize = options.chunkSize || 512;
            return {
              read() {
                if (offset >= bytes.length) return Promise.resolve({ done: true, value: undefined });
                const chunk = bytes.subarray(offset, offset + chunkSize);
                offset += chunk.length;
                return Promise.resolve({ done: false, value: chunk });
              },
              cancel: () => Promise.resolve(),
            };
          },
        }
      : null,
    text: () => Promise.resolve(text),
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
  };
}

export function errorResponse(status = 404) {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    body: null,
    text: () => Promise.resolve(''),
  };
}

export { LCEvent };
