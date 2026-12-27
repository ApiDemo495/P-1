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

/* ------------------------------------------------------------------ */
/* banned-write policy                                                 */
/*                                                                     */
/* The project bans innerHTML, style writes and insertAdjacentHTML, and  */
/* by default this harness throws on them so that ban is enforced while  */
/* our code runs. The vendored agent runtime is different: it is         */
/* upstream code, checked by checksum rather than by our style rules, and*/
/* it is only reachable by booting the assistant, which is exactly the    */
/* thing worth executing. So a test may open a narrow exemption - but the */
/* exemption is granted per call site, from the stack, and only for files */
/* inside a listed folder. Our own modules cannot borrow it, and every    */
/* exempted write is recorded so a test can assert the exemption was used */
/* rather than silently unused.                                          */
/* ------------------------------------------------------------------ */

const POLICY = { exemptFolders: [], writes: [] };

function callerFrame() {
  const lines = String(new Error().stack || '').split('\n').slice(2);
  for (const line of lines) {
    const match = /\(?((?:file|node):[^)\s]+)/.exec(line);
    if (!match) continue;
    const file = match[1];
    if (file.startsWith('node:') || file.includes('/tests/dom-harness.mjs')) continue;
    return file;
  }
  return '';
}

function allowBannedWrite(kind, node) {
  if (POLICY.exemptFolders.length === 0) return false;
  const frame = callerFrame();
  if (!frame || !POLICY.exemptFolders.some((folder) => frame.includes(folder))) return false;
  POLICY.writes.push({ kind, frame, tag: node && node.localName ? node.localName : '' });
  return true;
}

/** Set (or clear) which folders may use the banned sinks. Returns the prior policy. */
export function setBannedWritePolicy(folders) {
  const previous = [...POLICY.exemptFolders];
  POLICY.exemptFolders = Array.isArray(folders) ? [...folders] : [];
  return previous;
}

/** Every write that used an exemption, in order. */
export function bannedWrites() {
  return [...POLICY.writes];
}

/** Forget recorded exempt writes (call when installing a harness). */
export function resetBannedWrites() {
  POLICY.writes = [];
}

/**
 * Parse a markup fragment into detached element nodes.
 *
 * :param object document: The document that owns the created nodes.
 * :param string markup: The fragment, as an exempted runtime write supplied it.
 * :return: Array of the parsed child nodes.
 */
function parseFragment(document, markup) {
  const holder = parseHtml(document, `<div>${String(markup)}</div>`).querySelector('div');
  return holder ? [...holder.childNodes] : [];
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
  get parentElement() {
    // The runtime scrolls a row's container as it renders, and reads parentElement to find it. Browsers
    // answer null when the parent is not an element, so that is what this says, not undefined.
    const parent = this.parentNode;
    return parent && parent.nodeType === 1 ? parent : null;
  }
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
  /** Accept a string where a browser accepts a text node. */
  _node(value) {
    return typeof value === 'string' || typeof value === 'number'
      ? new LCTextNode(this.ownerDocument, String(value))
      : value;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(this._node(node)); }
  prepend(...nodes) {
    for (const node of nodes) {
      const child = this._node(node);
      if (this.firstChild) this.insertBefore(child, this.firstChild); else this.appendChild(child);
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    this._innerHTML = '';
    this.append(...nodes);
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
    if (key === 'style' && !allowBannedWrite('style-attribute', this)) {
      throw new Error('Harness violation: style attribute set on <' + this.localName + '>');
    }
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

  /**
   * element.dataset, reflected to data-* attributes the way browsers do it.
   *
   * The desk pages set data-* through setAttribute and never read it back, so this was not needed
   * until the agent runtime started marking its own panels (nsLayout, turnActive, statusType) - and
   * those marks are what its CSS and its event handlers key off, so a mount without them is not a
   * mount.
   */
  get dataset() {
    if (!this._dataset) {
      const element = this;
      const toAttr = (key) => 'data-' + String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      this._dataset = new Proxy({}, {
        get(_target, key) {
          if (typeof key !== 'string') return undefined;
          const value = element.getAttribute(toAttr(key));
          return value === null ? undefined : value;
        },
        set(_target, key, value) { element.setAttribute(toAttr(key), String(value)); return true; },
        has(_target, key) { return element.hasAttribute(toAttr(key)); },
        deleteProperty(_target, key) { element.removeAttribute(toAttr(key)); return true; },
        ownKeys() {
          return [...element.attributes.keys()]
            .filter((name) => name.startsWith('data-'))
            .map((name) => name.slice(5).replace(/-(\w)/g, (_m, c) => c.toUpperCase()));
        },
        getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; },
      });
    }
    return this._dataset;
  }

  /* ---- layout: this harness does not lay anything out, and says so with zeros ---- */
  /*
   * Reading undefined instead of a number would break any test that drives the interface, and inventing
   * sizes would be worse: it would claim the page scrolled to a place that was never measured. Every
   * metric is therefore 0 and scrollTop is a plain stored number. Layout, focus and visible scroll
   * position stay a browser's job, which is said in AGENTIC.md rather than faked here.
   */
  get scrollHeight() { return 0; }
  get scrollWidth() { return 0; }
  get clientHeight() { return 0; }
  get clientWidth() { return 0; }
  get offsetHeight() { return 0; }
  get offsetWidth() { return 0; }
  get offsetTop() { return 0; }
  get scrollTop() { return this._scrollTop || 0; }
  set scrollTop(value) { this._scrollTop = Number(value) || 0; }
  get scrollLeft() { return this._scrollLeft || 0; }
  set scrollLeft(value) { this._scrollLeft = Number(value) || 0; }
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }

  /* ---- style is banned by the project rules; make that loud ---- */
  get style() {
    if (!allowBannedWrite('.style', this)) {
      throw new Error('Harness violation: .style used on <' + this.localName + '> (use CSS classes)');
    }
    // Only a runtime file gets here; give it an object with the properties browsers carry, so an
    // upstream style write behaves as it would in a browser instead of throwing at a getter.
    if (!this._style) {
      const element = this;
      this._style = {
        cssText: '',
        setProperty(name, value) { this.cssText += `${name}: ${value};`; element.dispatchEvent(new LCEvent('stylechange')); },
        removeProperty() { this.cssText = ''; },
        getPropertyValue(name) { const m = new RegExp(name + ':\\s*([^;]+)').exec(this.cssText); return m ? m[1].trim() : ''; },
      };
    }
    return this._style;
  }

  /* ---- XSS sinks are banned; make those loud too ---- */
  set innerHTML(v) {
    if (!allowBannedWrite('innerHTML', this)) throw new Error('Harness violation: innerHTML assignment');
    // Parsed into real nodes, and only for an exempted runtime write. The agent runtime builds its
    // whole interface from a template string and then reaches back for #ns-input and friends, so
    // storing the text without building elements would leave every later querySelector null and the
    // mount could never be run. Our own modules still cannot get here at all.
    const markup = String(v);
    this._innerHTML = markup;
    for (const child of [...this.childNodes]) { child.parentNode = null; }
    this.childNodes = [];
    for (const child of parseFragment(this.ownerDocument, markup)) this.appendChild(child);
  }
  get innerHTML() {
    if (!allowBannedWrite('innerHTML-read', this)) throw new Error('Harness violation: innerHTML read');
    return this._innerHTML || '';
  }
  set outerHTML(v) {
    if (!allowBannedWrite('outerHTML', this)) throw new Error('Harness violation: outerHTML assignment');
    // Replace this node with what the markup parses to, as a browser would.
    const parent = this.parentNode;
    const nodes = parseFragment(this.ownerDocument, String(v));
    if (!parent) { this._innerHTML = String(v); return; }
    const index = parent.childNodes.indexOf(this);
    this.parentNode = null;
    parent.childNodes.splice(index, 1, ...nodes);
    for (const node of nodes) node.parentNode = parent;
  }
  insertAdjacentHTML(position, html) {
    if (!allowBannedWrite('insertAdjacentHTML', this)) throw new Error('Harness violation: insertAdjacentHTML');
    const nodes = parseFragment(this.ownerDocument, String(html));
    const place = String(position || 'beforeend').toLowerCase();
    if (place === 'beforeend') { for (const node of nodes) this.appendChild(node); return; }
    if (place === 'afterbegin') { for (const node of nodes.reverse()) this.insertBefore(node, this.firstChild); return; }
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (place === 'beforebegin') { parent.childNodes.splice(index, 0, ...nodes); }
    else { parent.childNodes.splice(index + 1, 0, ...nodes); }
    for (const node of nodes) node.parentNode = parent;
  }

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
  // document.head is where the agent runtime injects its stylesheet. The desk pages never asked for
  // it - they link their CSS from the markup - so it is created on first read rather than always, and
  // a document that declares a <head> keeps the one it declared.
  let head = root.querySelector('head');
  Object.defineProperty(document, 'head', {
    configurable: true,
    get() {
      if (!head) head = root.insertBefore(document.createElement('head'), body);
      return head;
    },
  });
  document.activeElement = body;
  // document.querySelector must see <head> too, so search from the root element.
  function bodyOrRoot() { return root; }

  const url = options.url || 'http://127.0.0.1:4101/index.html';
  const parsed = new URL(url);
  // document.URL is what page code reads for the address it was loaded at; the desk pages ask
  // window.location instead, so this only became necessary once the agent runtime was booted.
  document.URL = url;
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
    // The agent runtime reads these the way a page does: it cleans a key out of the address with
    // history.replaceState, and it asks matchMedia about reduced motion. They were not needed by the
    // desk pages, which is why they are added now rather than having been missing before.
    history: {
      entries: [],
      replaceState(state, title, to) { this.entries.push(['replace', String(to)]); },
      pushState(state, title, to) { this.entries.push(['push', String(to)]); },
      back() {}, forward() {}, go() {},
    },
    open(target, name) { window.opened.push(String(target)); return null; },
    opened: [],
    getComputedStyle: () => ({ getPropertyValue: () => '', paddingLeft: '0px' }),
    navigator: { userAgent: 'LoopClear test harness', clipboard: { writeText: async () => {} }, share: undefined, maxTouchPoints: 0 },
    requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  const globals = {
    window,
    document,
    localStorage,
    sessionStorage,
    fetch: fetchSpy,
    LCEvent,
    // Bare globals, because browser code writes `location.search` and not `window.location.search`.
    // The runtime reads `location` unqualified and threw on import until these were defined here.
    location,
    history: window.history,
    matchMedia: window.matchMedia,
    navigator: window.navigator,
    requestAnimationFrame: window.requestAnimationFrame,
    getComputedStyle: window.getComputedStyle,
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
    // Real Response objects carry json(); code that reads a body as JSON (the agent runtime does)
    // should not have to special-case the harness, and a stub without it hides a live path.
    json: async () => JSON.parse(text),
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
    // A browser rejects here rather than returning null, and callers that do `await resp.json()` on an
    // error should see that in the harness too.
    json: async () => { throw new TypeError('Unexpected end of JSON input'); },
  };
}

export { LCEvent };
