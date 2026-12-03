// Shared fakes for the auth-area bug properties (prop-auth*.test.mjs). Development only; nothing in the service imports it.
//
// The invariant agent's proof-auth-support.mjs replaces the in-page functions (surfaceFence, signinErrorDialog,
// dialogShape) with the enums their comments document. Most past sign-in bugs were wrong decisions INSIDE those functions,
// so this file adds a small synthetic DOM and runs the REAL in-page functions on it, in a node:vm context per document
// (the same technique auto-reconnect-routing.test.mjs uses for its renderer). On top of that DOM sits a Playwright-shaped
// page (locators, getByRole, getByText, evaluate, exposeBinding, click with capture listeners, popups, reload), so the
// real routeTaskSession / restartOwnSignIn / closeStaleSignInPopups run end to end with no browser.
//
// Fidelity limits (stated, not hidden): this DOM is not Chromium. innerText is approximated (block tags add line breaks,
// display:none/visibility:hidden text is skipped, shadow content is rendered in place of light children); computed style is
// what the test sets (visibility, display, -webkit-user-modify, ::before/::after content) with inheritance of user-modify
// along the flat tree; tabIndex follows the HTML defaults for the tags used here; there is no layout, no slots, no CSS
// cascade. A property proved here is a property of the real code over THIS model of the page.
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

export const HOME = 'https://lasapcpcnx.netsmartcloud.com/#/home';
export const NETSMART_URL = 'https://auth.netsmartcloud.com/oauth2/x';
export const MICROSOFT_URL = 'https://login.microsoftonline.com/common/x';
export const XHTML = 'http://www.w3.org/1999/xhtml', SVG = 'http://www.w3.org/2000/svg';

// ---- selector matching (the subset auth.mjs uses: lists, tag, *, #id, .class, [a], [a="v"], [a^="v"], [a="v" i], :not()) --
function splitTop(s, sep) {
  const out = []; let depth = 0, quote = null, cur = '';
  for (const ch of s) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur); return out.map(x => x.trim()).filter(Boolean);
}
const compoundCache = new Map();
function parseCompound(src) {
  if (compoundCache.has(src)) return compoundCache.get(src);
  const parts = []; let i = 0;
  const tag = /^([a-zA-Z][\w-]*|\*)/.exec(src);
  if (tag) { if (tag[1] !== '*') parts.push({ k: 'tag', v: tag[1].toLowerCase() }); i = tag[0].length; }
  while (i < src.length) {
    const rest = src.slice(i); let m;
    if ((m = /^#([\w-]+)/.exec(rest))) parts.push({ k: 'id', v: m[1] });
    else if ((m = /^\.([\w-]+)/.exec(rest))) parts.push({ k: 'class', v: m[1] });
    else if ((m = /^\[\s*([\w:-]+)\s*(?:(\^?=)\s*"([^"]*)"\s*(i)?\s*)?\]/.exec(rest))) parts.push({ k: 'attr', name: m[1].toLowerCase(), op: m[2] || null, v: m[3], ci: !!m[4] });
    else if ((m = /^:not\(/.exec(rest))) {
      let depth = 1, j = m[0].length;
      for (; j < rest.length && depth; j++) { if (rest[j] === '(') depth++; if (rest[j] === ')') depth--; }
      parts.push({ k: 'not', list: splitTop(rest.slice(m[0].length, j - 1), ',').map(parseCompound) }); m = [rest.slice(0, j)];
    } else throw new Error('fake DOM: unsupported selector ' + src);
    i += m[0].length;
  }
  compoundCache.set(src, parts); return parts;
}
function matchCompound(el, parts) {
  for (const p of parts) {
    if (p.k === 'tag' && el.localName !== p.v) return false;
    if (p.k === 'id' && el.getAttribute('id') !== p.v) return false;
    if (p.k === 'class' && !(el.getAttribute('class') || '').split(/\s+/).includes(p.v)) return false;
    if (p.k === 'attr') {
      if (!el.hasAttribute(p.name)) return false;
      if (p.op) { let a = el.getAttribute(p.name), b = p.v; if (p.ci) { a = a.toLowerCase(); b = b.toLowerCase(); } if (p.op === '=' ? a !== b : !a.startsWith(b)) return false; }
    }
    if (p.k === 'not' && p.list.some(c => matchCompound(el, c))) return false;
  }
  return true;
}
const listCache = new Map();
const parseList = s => { if (!listCache.has(s)) listCache.set(s, splitTop(s, ',').map(x => { if (/\s/.test(x.replace(/"[^"]*"/g, '').replace(/\s+i\]/g, ']'))) throw new Error('fake DOM: combinators unsupported ' + x); return parseCompound(x); })); return listCache.get(s); };

// ---- nodes -------------------------------------------------------------------------------------------------------
class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parentNode = null; }
  get parentElement() { return this.parentNode instanceof FakeElement ? this.parentNode : null; }
}
const BLOCK = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'dialog', 'form', 'li', 'ul', 'body', 'label', 'mat-dialog-container', 'app-waiting-dialog', 'app-error-dialog', 'mat-dialog-content', 'mat-dialog-actions']);
class Container {
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  querySelectorAll(sel) {
    const list = parseList(sel), out = [];
    const walk = n => { for (const c of n.childNodes) if (c.nodeType === 1) { if (list.some(p => matchCompound(c, p))) out.push(c); walk(c); } };
    walk(this); return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  append(...nodes) { for (const n of nodes) { const c = typeof n === 'string' ? new FakeText(n) : n; c.parentNode = this; this.childNodes.push(c); } return this; }
}
export class FakeElement extends Container {
  constructor(tag, attrs = {}, children = []) {
    super();
    this.nodeType = 1; this.localName = tag.toLowerCase(); this.namespaceURI = attrs.$ns ?? (['svg', 'circle', 'path', 'g', 'foreignobject'].includes(tag.toLowerCase()) ? SVG : XHTML);
    this.attrMap = new Map(); this.childNodes = []; this.parentNode = null; this.shadowRoot = null;
    this.style = { visibility: 'visible', display: tag === 'span' || tag === 'b' || tag === 'i' || tag === 'mat-icon' || tag === 'button' || tag === 'a' ? 'inline' : 'block', ...(attrs.$style || {}) };
    this.$hidden = !!attrs.$hidden; this.$throw = attrs.$throw || null; this.$onclick = attrs.$onclick || null; this.$value = attrs.$value;
    for (const [k, v] of Object.entries(attrs)) if (!k.startsWith('$')) this.attrMap.set(k, String(v));
    this.append(...children);
    if (attrs.$shadow) { this.shadowRoot = new FakeShadowRoot(this); this.shadowRoot.append(...attrs.$shadow); }
  }
  getAttribute(n) { return this.attrMap.has(n.toLowerCase()) ? this.attrMap.get(n.toLowerCase()) : null; }
  hasAttribute(n) { return this.attrMap.has(n.toLowerCase()); }
  setAttribute(n, v) { this.attrMap.set(n.toLowerCase(), String(v)); }
  removeAttribute(n) { this.attrMap.delete(n.toLowerCase()); }
  get attributes() { return [...this.attrMap].map(([name, value]) => ({ name, value, localName: name.includes(':') ? name.split(':').pop() : name })); }
  get id() { return this.getAttribute('id') ?? ''; }
  get parentElement() { return this.parentNode instanceof FakeElement ? this.parentNode : null; }
  get flatParent() { const p = this.parentNode; return p instanceof FakeShadowRoot ? p.host : p instanceof FakeElement ? p : null; }
  getRootNode() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
  get isConnected() { const r = this.getRootNode(); return r instanceof FakeDocument || (r instanceof FakeShadowRoot && r.host.isConnected); }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  matches(sel) { return parseList(sel).some(p => matchCompound(this, p)); }
  getClientRects() {
    if (this.$throw === 'rects') throw new Error('fake rects failure');
    for (let n = this; n; n = n.flatParent) if (n.$hidden || n.style.display === 'none') return [];
    return this.isConnected ? [{ width: 1, height: 1 }] : [];
  }
  get type() { const t = (this.getAttribute('type') || '').toLowerCase(); return this.localName === 'button' ? (t || 'submit') : (t || 'text'); }
  get value() { return this.$value ?? this.getAttribute('value') ?? ''; }
  set value(v) { this.$value = v; }
  get placeholder() { return this.getAttribute('placeholder') ?? ''; }
  get checked() { return this.hasAttribute('checked'); }
  get disabled() { return this.hasAttribute('disabled'); }
  get title() { return this.getAttribute('title') ?? ''; }
  get labels() { return undefined; }
  get editableAttr() { const v = this.getAttribute('contenteditable'); return v === null ? null : v === 'false' ? false : true; }
  get isContentEditable() {
    for (let n = this; n; n = n.flatParent) { const e = n.editableAttr; if (e !== null) return e; }
    return false;
  }
  get userModify() {
    for (let n = this; n; n = n.flatParent) {
      if (n.style.userModify) return n.style.userModify;
      const e = n.editableAttr; if (e !== null) return e ? (n.getAttribute('contenteditable') === 'plaintext-only' ? 'read-write-plaintext-only' : 'read-write') : 'read-only';
    }
    return 'read-only';
  }
  get tabIndex() {
    const t = this.getAttribute('tabindex');
    if (t !== null && /^-?\d+$/.test(t.trim())) return Number(t.trim());
    if (this.localName === 'a' && this.hasAttribute('href')) return 0;
    if (['button', 'select', 'textarea', 'summary', 'iframe'].includes(this.localName)) return 0;
    if (this.localName === 'input' && this.type !== 'hidden') return 0;
    if (this.editableAttr === true) return 0;
    return -1;
  }
  get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
  get innerText() { return renderText(this).replace(/^\n+|\n+$/g, ''); }
  // In-page element.click() (the Next step uses it): the same dispatch as a Playwright click.
  click() { const page = pageOf(this); if (page) page.dispatchClick(this); }
}
class FakeShadowRoot extends Container {
  constructor(host) { super(); this.host = host; this.childNodes = []; this.parentNode = null; this.nodeType = 11; }
  get innerText() { return this.childNodes.map(renderText).join(''); }
}
export class FakeDocument extends Container {
  constructor() { super(); this.nodeType = 9; this.childNodes = []; this.body = new FakeElement('body'); this.append(this.body); }
}
function renderText(n) {
  if (n.nodeType === 3) return n.textContent;
  if (n instanceof FakeShadowRoot) return n.childNodes.map(renderText).join('');
  if (n.$hidden || n.style.display === 'none' || n.style.visibility === 'hidden') return '';
  if (n.localName === 'input' || n.localName === 'style' || n.localName === 'script') return '';
  const inner = (n.shadowRoot ? n.shadowRoot.childNodes : n.childNodes).map(renderText).join('');
  if (n.localName === 'br') return '\n';
  return BLOCK.has(n.localName) ? '\n' + inner + '\n' : inner;
}
const styleOf = (el, pseudo) => {
  if (el?.$throw === 'style') throw new Error('fake style failure');
  if (!(el instanceof FakeElement)) throw new TypeError('getComputedStyle: not an element');
  return {
    visibility: el.style.visibility, display: el.style.display,
    content: pseudo ? (el.style[pseudo] ?? 'none') : 'normal',
    getPropertyValue: p => p === '-webkit-user-modify' ? (el.$throw === 'usermodify' ? '' : el.userModify) : '',
  };
};

// h('div', {attrs, $style, $shadow:[...], $hidden, $onclick, $throw}, ...children)
export const h = (tag, attrs = {}, ...children) => new FakeElement(tag, attrs, children.flat());

// ---- a document with its own vm realm ------------------------------------------------------------------------------
const pageByDoc = new WeakMap();
const pageOf = el => pageByDoc.get(el.getRootNode() instanceof FakeShadowRoot ? (() => { let r = el.getRootNode(); while (r instanceof FakeShadowRoot) r = r.host.getRootNode(); return r; })() : el.getRootNode());
export function makeRealm(url, bodyChildren = []) {
  const document = new FakeDocument();
  document.body.append(...bodyChildren);
  const captures = new Set();
  let parsed; try { parsed = new URL(url); } catch { parsed = { href: url, origin: 'null' }; }
  const sandbox = {
    document, Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 }, Element: FakeElement, location: { href: parsed.href, origin: parsed.origin },
    getComputedStyle: styleOf, crypto: { randomUUID },
    addEventListener: (t, fn) => { if (t === 'click') captures.add(fn); },
    removeEventListener: (t, fn) => { if (t === 'click') captures.delete(fn); },
  };
  const context = vm.createContext(sandbox);
  const compiled = new Map();
  const run = (fn, ...args) => {
    if (!compiled.has(fn)) compiled.set(fn, vm.runInContext('(' + fn.toString() + ')', context));
    return compiled.get(fn)(...args);
  };
  return { document, sandbox, context, captures, run, url };
}
// Run an in-page function on a body built from h() nodes, with no page around it.
export function runInPage(fn, bodyChildren, { url = HOME, args = [] } = {}) {
  const realm = makeRealm(url, bodyChildren);
  return realm.run(fn, ...args);
}

// ---- Playwright-shaped page over a realm -------------------------------------------------------------------------
const visibleEl = el => { try { return el.getClientRects().length > 0 && el.style.visibility !== 'hidden'; } catch { return false; } };
const ariaHidden = el => { for (let n = el; n; n = n.flatParent) if (n.getAttribute('aria-hidden') === 'true') return true; return false; };
const allDeep = (root, sel) => { const found = [...root.querySelectorAll(sel)]; for (const host of [root, ...root.querySelectorAll('*')]) if (host.shadowRoot) found.push(...allDeep(host.shadowRoot, sel)); return found; };
const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const accName = el => norm(el.getAttribute('aria-label') || (el.localName === 'input' ? (['button', 'submit', 'reset'].includes(el.type) ? el.value : el.placeholder || labelText(el)) : el.innerText));
const labelText = el => { for (let n = el.parentElement; n; n = n.parentElement) if (n.localName === 'label') return [...n.childNodes].filter(c => c.nodeType === 3).map(c => c.textContent).join(''); return ''; };
const ROLE_SELECTORS = { button: 'button,input[type="button"],input[type="submit"],input[type="reset"],[role="button"]', textbox: 'input,textarea,[role="textbox"]' };

export class FakeContext {
  constructor() { this.list = []; }
  pages() { return this.list.filter(p => !p.isClosed()); }
}
export class FakePage {
  constructor(ctx, url, bodyChildren = [], { opener = null, log = [] } = {}) {
    this.ctx = ctx; this.log = log; this.openerPage = opener; this.closed = false; this.listeners = { popup: new Set(), framenavigated: new Set() };
    this.bindings = new Map(); this.reloadBody = null; this.reloads = 0; this.load(url, bodyChildren); ctx.list.push(this);
  }
  load(url, bodyChildren) {
    this.realm = makeRealm(url, bodyChildren); pageByDoc.set(this.realm.document, this);
    for (const [name, fn] of this.bindings) this.realm.sandbox[name] = r => Promise.resolve(fn({ frame: this }, r));
    this.currentUrl = url;
  }
  navigate(url, bodyChildren) { this.load(url, bodyChildren); for (const fn of this.listeners.framenavigated) fn(this); }
  get document() { return this.realm.document; }
  url() { if (this.closed) throw new Error('Target page, context or browser has been closed'); return this.currentUrl; }
  isClosed() { return this.closed; }
  async close() { this.log.push(['close', this.currentUrl]); this.closed = true; }
  async reload() { this.log.push(['reload', this.currentUrl]); this.reloads++; this.navigate(this.currentUrl, this.reloadBody ? this.reloadBody() : []); }
  async opener() { return this.openerPage; }
  async bringToFront() {}
  on(ev, fn) { this.listeners[ev]?.add(fn); } off(ev, fn) { this.listeners[ev]?.delete(fn); }
  context() { return this.ctx; }
  mainFrame() { return this; }
  async exposeBinding(name, fn) { this.bindings.set(name, fn); this.realm.sandbox[name] = r => Promise.resolve(fn({ frame: this }, r)); }
  async evaluate(fn, arg) { if (this.closed) throw new Error('Target page, context or browser has been closed'); this.onRead?.(); return this.realm.run(fn, arg); }
  // A popup opened by this page. event: whether the 'popup' event fires (false = only listed in context.pages()).
  openPopup(url, bodyChildren, { event = true } = {}) { const p = new FakePage(this.ctx, url, bodyChildren, { opener: this, log: this.log }); if (event) for (const fn of this.listeners.popup) fn(p); return p; }
  dispatchClick(el) {
    let prevented = false, stopped = false;
    const path = []; for (let n = el; n; n = n.parentNode instanceof FakeShadowRoot ? n.parentNode.host : n.parentNode) path.push(n);
    const event = { type: 'click', composedPath: () => path, preventDefault() { prevented = true; }, stopImmediatePropagation() { stopped = true; } };
    for (const fn of [...this.realm.captures]) { fn(event); if (stopped) break; }
    this.log.push(['click', accName(el) || el.localName, this.currentUrl, prevented ? 'blocked' : 'delivered']);
    if (!prevented && el.$onclick) el.$onclick({ page: this, el });
  }
  // Playwright selector subset: comma lists of the compound selectors above, each part optionally ending in :visible.
  query(sel) {
    const parts = splitTop(sel, ','), out = new Set();
    for (const part of parts) { const vis = part.endsWith(':visible'), base = vis ? part.slice(0, -8) : part; for (const el of allDeep(this.document, base)) if (!vis || visibleEl(el)) out.add(el); }
    return [...out];
  }
  locator(sel) { return new FakeLocator(this, () => sel === 'body' ? [this.document.body] : this.query(sel), sel); }
  getByRole(role, { name, exact = false } = {}) {
    const sel = ROLE_SELECTORS[role]; if (!sel) throw new Error('fake page: role ' + role);
    return new FakeLocator(this, () => allDeep(this.document, sel).filter(el => !ariaHidden(el) && (role !== 'textbox' || !['button', 'submit', 'reset', 'checkbox', 'radio', 'hidden'].includes(el.type)) &&
      (name === undefined || (exact ? accName(el) === name : accName(el).toLowerCase().includes(String(name).toLowerCase())))), `${role}:${name}`);
  }
  getByText(t) {
    const m = s => t instanceof RegExp ? t.test(s) : norm(s).includes(t);
    return new FakeLocator(this, () => allDeep(this.document, '*').filter(el => m(norm(el.innerText)) && !el.children.some(c => m(norm(c.innerText)))), 'text:' + t);
  }
}
class FakeLocator {
  constructor(page, resolve, name) { this.page = page; this.resolve = resolve; this.name = name; }
  els() { if (this.page.closed) throw new Error('Target page, context or browser has been closed'); this.page.onRead?.(); return this.resolve(); }
  one() { const e = this.els()[0]; if (!e) throw Object.assign(new Error('fake locator: no element for ' + this.name), { name: 'TimeoutError' }); return e; }
  async count() { return this.els().length; }
  async isVisible() { const e = this.els()[0]; return !!e && visibleEl(e); }
  async isEnabled() { return !this.one().disabled; }
  async inputValue() { return this.one().value; }
  async innerText() { return this.one().innerText; }
  filter({ hasText } = {}) { return new FakeLocator(this.page, () => this.els().filter(e => !hasText || (hasText instanceof RegExp ? hasText.test(norm(e.innerText)) : norm(e.innerText).includes(hasText))), this.name + ' filtered'); }
  first() { return new FakeLocator(this.page, () => this.els().slice(0, 1), this.name); }
  last() { return new FakeLocator(this.page, () => this.els().slice(-1), this.name); }
  locator(s) { return new FakeLocator(this.page, () => this.els().flatMap(e => allDeep(e, s)), this.name + ' ' + s); }
  async waitFor() { this.one(); }
  // page.dispatching: true from the start of a click (or a dispatching evaluate) until its delivery, so a test can tell an
  // event that landed inside an action's own dispatch from one that landed before it.
  async click() { this.page.dispatching = true; try { this.page.dispatchClick(this.one()); } finally { this.page.dispatching = false; } }
  async fill(v) { const e = this.one(); this.page.log.push(['fill', accName(e), this.page.currentUrl]); e.value = v; }
  async type(v) { this.page.log.push(['type', this.name, this.page.currentUrl]); }
  async press(v) { this.page.log.push(['press', this.name, this.page.currentUrl]); }
  async evaluate(fn, arg) { const d = fn.name !== 'surfaceFence'; if (d) this.page.dispatching = true; try { return this.page.realm.run(fn, this.one(), arg); } finally { if (d) this.page.dispatching = false; } }
}

// ---- page bodies -----------------------------------------------------------------------------------------------------
export const ENTERPRISE_TEXT = 'Login with Enterprise Credentials';
export const DIVI_TEXT = 'DIVINE HEALTHCARE SERVICES, INC. (DIVI): Synthetic';
// PCNX's real Material waiting overlay, as the 0.18.49 fixture models it (signin-overlay.test.mjs realOverlay).
export const spinner = (extra = {}) => h('mat-spinner', { role: 'progressbar', tabindex: '-1', mode: 'indeterminate', 'aria-valuemin': '0', class: 'mat-spinner', ...extra },
  h('svg', { viewBox: '0 0 50 50', focusable: 'false' }, h('circle', { cx: '25', cy: '25', r: '20' })));
export const waitingHost = (phrase, inner = []) => h('app-waiting-dialog', { class: 'material-dialog' }, h('div', { class: 'waiting-container' }, spinner(), h('div', { class: 'waiting-text' }, h('span', {}, phrase), ...inner)));
export const matOverlay = (phrase, { inner = [], hosts = 1, attrs = { role: 'dialog', 'aria-label': 'Waiting' } } = {}) =>
  h('mat-dialog-container', { tabindex: '-1', class: 'mat-dialog-container', ...attrs }, ...Array.from({ length: hosts }, () => waitingHost(phrase, inner)));
export const errorModal = ({ title = 'Enterprise Login Error', message = 'Login session has expired.', icon = 'error', buttons = ['OK'] } = {}) =>
  h('mat-dialog-container', { role: 'dialog', tabindex: '-1' }, h('app-error-dialog', { class: 'material-dialog' },
    h('h1', { class: 'mat-dialog-title' }, ...(icon ? [h('mat-icon', { role: 'img', 'aria-hidden': 'true' }, icon), ' '] : []), title),
    h('div', { class: 'mat-dialog-content' }, message),
    h('div', { class: 'mat-dialog-actions' }, ...buttons.map(b => h('button', { class: 'mat-button', tabindex: '-1' }, h('span', { class: 'mat-button-wrapper' }, b))))));
export const loginButton = (onclick) => h('button', { id: 'app-login-niam-login-button', $onclick: onclick }, ENTERPRISE_TEXT);
export const chooser = (onclick) => h('div', {}, h('div', { id: 'niam-system-code-header' }, 'Select a system'), h('div', { class: 'choice', $onclick: onclick }, DIVI_TEXT));
export const homeBody = () => [h('div', {}, 'AVPM | DIVI | Synthetic provider'), h('button', {}, 'Logout')];
export const netsmartIdBody = (value, onNext) => [h('label', {}, 'Netsmart ID', h('input', { id: 'idp-discovery-username', $value: value })), h('button', { id: 'idp-discovery-submit', $onclick: onNext }, 'Next')];

// The in-page functions are private to auth.mjs. Every FakePage remembers each function it was asked to evaluate, so
// running the real restartOwnSignIn once over an error modal hands us the real surfaceFence, signinErrorDialog and
// dialogShape (no export added to auth.mjs).
export const evaluatedFunctions = new Map();
const realEvaluate = FakePage.prototype.evaluate;
FakePage.prototype.evaluate = function (fn, arg) { if (typeof fn === 'function' && fn.name) evaluatedFunctions.set(fn.name, fn); return realEvaluate.call(this, fn, arg); };
export async function inPageFunctions(restartOwnSignIn) {
  for (const message of ['Login session has expired.', 'Your licence is not valid.']) {
    const ctx = new FakeContext(), page = new FakePage(ctx, HOME, [errorModal({ message })]);
    await restartOwnSignIn({ page, ctx, isAuthenticated: async () => false, signInPopups: [], authStats: {} }, { now: () => 1 });
  }
  const out = {};
  for (const name of ['surfaceFence', 'signinErrorDialog', 'dialogShape']) { out[name] = evaluatedFunctions.get(name); if (typeof out[name] !== 'function') throw new Error('in-page function not captured: ' + name); }
  return out;
}

// ---- virtual time for the routing loops (Date.now + setTimeout only) -----------------------------------------------
// Every setTimeout advances the virtual clock by its delay and runs on the next turn (setImmediate). Sound for code that
// awaits one timer at a time (routeTaskSession and its delivery proof); NOT for code that races timers.
export async function withVirtualTime(fn, start = Date.parse('2026-11-07T18:00:00.000Z')) {
  const realNow = Date.now, realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  let now = start;
  Date.now = () => now;
  globalThis.setTimeout = (f, ms = 0, ...a) => { now += Math.max(0, Number(ms) || 0); const t = setImmediate(f, ...a); return { fake: t, unref() { return this; }, ref() { return this; }, hasRef: () => false }; };
  globalThis.clearTimeout = t => { if (t?.fake) clearImmediate(t.fake); else realClear(t); };
  const clock = { get now() { return now; }, elapsed: () => now - start, advance: ms => { now += ms; } };
  try { return await fn(clock); } finally { Date.now = realNow; globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
}

// Explicit per-property run counts keep the committed suite fast; a deep run (PCNX_PROP_RUNS set) uses that count.
export const runs = n => process.env.PCNX_PROP_RUNS ? Math.max(1, Number(process.env.PCNX_PROP_RUNS) || n) : n;
