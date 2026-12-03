// Auth bug properties, part 1: the in-page sign-in classifiers. The REAL surfaceFence and signinErrorDialog (captured
// from auth.mjs through a fake page, see prop-auth-support.mjs) run on a synthetic DOM in a node:vm realm. These are the
// decisions behind the Nov 13 stall (the fence did not recognise PCNX's Material waiting overlay; the expiry modal blocked
// every retry) and the 0.18.43 review rounds r7, r10, r11 and r12 (shadow roots, static waiting markup, CSS editability,
// classifier exceptions). Oracles are written from the generator's own choices, not from the code's regular expressions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, product } from './prop.mjs';
import { restartOwnSignIn } from './auth.mjs';
import { h, FakeContext, FakePage, HOME, inPageFunctions, matOverlay, errorModal, loginButton, chooser, spinner, runs } from './prop-auth-support.mjs';

const { surfaceFence, signinErrorDialog } = await inPageFunctions(restartOwnSignIn);
const pageWith = (body, url = HOME) => new FakePage(new FakeContext(), url, body);
const fence = async (body, arg) => pageWith(body).evaluate(surfaceFence, arg);

// ---- B-DOC-004 B-DOC-034: PCNX's sign-in waiting overlay -----------------------------------------------------------
const PHRASES = { enterprise: 'Enterprise authentication in progress', login: 'Logging you in' };
const casing = s => fc.constantFrom(s, s.toUpperCase(), s.toLowerCase(), s[0].toLowerCase() + s.slice(1));
// Text: a sign-in phrase (any case) + an ending. Valid endings are exactly "..." and "…"; near misses must be refused.
const overlayText = fc.record({
  kind: fc.constantFrom('enterprise', 'login'),
  phrase: fc.constantFrom('enterprise', 'login').chain(k => casing(PHRASES[k]).map(t => ({ k, t }))),
  ending: fc.constantFrom('...', '…', '', '.', '..', '....', '!', '...!', ' 1', ' 2...', ' now...', '... please wait'),
  heading: fc.boolean(), // an optional "Waiting" heading word in front (allowed by the documented grammar)
}).map(({ phrase, ending, heading }) => ({ kind: phrase.k, text: (heading ? 'Waiting ' : '') + phrase.t + ending, valid: ending === '...' || ending === '…' }));
// One structural mutation that must make the overlay non-benign (or none).
const MUTATIONS = {
  none: () => ({}),
  button: () => ({ inner: [h('button', {}, '')] }),
  input: () => ({ inner: [h('input', { type: 'text' })] }),
  link: () => ({ inner: [h('a', { href: '#' }, '')] }),
  editable: () => ({ inner: [h('span', { contenteditable: 'true' })] }),
  tabbable: () => ({ inner: [h('span', { tabindex: '0' })] }),
  roleButton: () => ({ inner: [h('span', { role: 'button' })] }),
  onclick: () => ({ inner: [h('span', { onclick: 'x()' })] }),
  iframe: () => ({ inner: [h('iframe', {})] }),
  hiddenButton: () => ({ inner: [h('button', { $style: { display: 'none' } }, '')] }),
  label: () => ({ attrs: { role: 'dialog', 'aria-label': 'Review' } }),
  role: () => ({ attrs: { role: 'alertdialog', 'aria-label': 'Waiting' } }),
  twoHosts: () => ({ hosts: 2 }),
};
const decoration = fc.constantFrom('plain', 'angularAttrs', 'ariaHiddenSpan', 'extraSpinner');
function overlay(text, mutation, deco) {
  const m = MUTATIONS[mutation]();
  const inner = [...(m.inner || [])];
  if (deco === 'ariaHiddenSpan') inner.push(h('span', { 'aria-hidden': 'true', class: 'cdk-visually-hidden' }));
  if (deco === 'extraSpinner') inner.push(h('div', { class: 'ring' }, spinner()));
  const o = matOverlay(text, { inner, hosts: m.hosts ?? 1, attrs: m.attrs });
  if (deco === 'angularAttrs') o.setAttribute('_ngcontent-ng-c45', '');
  return o;
}
test('B-DOC-004 B-DOC-034 | the sign-in fence accepts PCNX\'s Material waiting overlay exactly when its whole text is one of the two sign-in phrases (any case) ending in "..." or "…" and it holds nothing interactive, focusable or editable; any near-miss text, interactive descendant, other label or role, second host or second dialog is refused; the phrase probe reports the phrase by text alone', async () => {
  const second = fc.boolean();
  await fc.assert(fc.asyncProperty(overlayText, fc.constantFrom(...Object.keys(MUTATIONS)), decoration, second, async (t, mutation, deco, secondDialog) => {
    const body = [loginButton(), overlay(t.text, mutation, deco), ...(secondDialog ? [h('div', { role: 'dialog' }, 'Review changes')] : [])];
    const accepted = t.valid && mutation === 'none' && !secondDialog;
    assert.equal(await fence(body), accepted, JSON.stringify({ t, mutation, deco, secondDialog }));
    // The phrase probe looks at text only (the injected controls carry no text; two hosts double it); with a second
    // non-waiting dialog it is 'other'.
    const textOnly = t.valid && mutation !== 'twoHosts';
    const phrase = await fence(body, 'waiting_phrase');
    assert.equal(phrase, secondDialog || !textOnly ? 'other' : t.kind, JSON.stringify({ t, mutation, secondDialog, phrase }));
  }), { examples: [[{ kind: 'enterprise', text: 'Enterprise authentication in progress...', valid: true }, 'none', 'plain', false]] });
});

// The opening-overlay probe (settleOpeningOverlay's read): on exact Home, a clearing overlay over a page with an edited
// control, a form, a Save/Submit button or verification wording is not "waiting", it is 'other' (needs review).
const HOME_EXTRAS = {
  none: () => [], neutralSearch: () => [h('input', { id: 'homeviewSearchText', type: 'text', 'aria-label': 'What can I help you find?', placeholder: 'What can I help you find?' })],
  editedSearch: () => [h('input', { id: 'homeviewSearchText', type: 'text', 'aria-label': 'What can I help you find?', placeholder: 'What can I help you find?', $value: 'x' })],
  form: () => [h('form', {}, h('div', {}, 'f'))], textbox: () => [h('div', { role: 'textbox' })], save: () => [h('button', {}, 'Save')], submit: () => [h('button', {}, 'Submit')],
  mfa: () => [h('div', {}, 'Verify your identity')], hiddenForm: () => [h('form', { $style: { display: 'none' } })],
};
test('B-DOC-034 | on exact PCNX Home the opening-overlay probe reports a waiting phrase only when nothing besides PCNX\'s neutral Home controls is present: any form, edited or other input, textbox, Save/Submit button or verification wording makes it \'other\'; a hidden form does not count', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...Object.keys(HOME_EXTRAS)), fc.constantFrom('none', 'enterprise', 'login'), fc.constantFrom(HOME, 'https://lasapcpcnx.netsmartcloud.com/#/clients'), async (extra, ov, url) => {
    const body = [...HOME_EXTRAS[extra](), h('div', {}, 'AVPM | DIVI'), ...(ov === 'none' ? [] : [matOverlay(PHRASES[ov] + '...')])];
    const got = await pageWith(body, url).evaluate(surfaceFence, { probe: 'opening_overlay', mfa: 'Verify your identity|Approve sign.in request' });
    const clean = ['none', 'neutralSearch', 'hiddenForm'].includes(extra) && url === HOME;
    assert.equal(got, clean ? ov : 'other', JSON.stringify({ extra, ov, url }));
  }), { numRuns: runs(150) });
});

// ---- B-DOC-005: the sign-in error modal grammar ---------------------------------------------------------------------
// Members are generated from the documented grammar's parts; a member keeps its validity under any letter case (the
// grammar is case-insensitive). Mutations make a non-member.
const SUBJ = ['Login', 'Sign-in', 'Sign in', 'Enterprise login', 'Authentication'], NOUN = ['', ' session', ' attempt', ' request', ' window', ' popup'];
const AUX = ['', ' has been', ' has', ' was'], VERB = ['expired', 'timed out', 'cancelled', 'canceled', 'closed'], BY = ['', ' by user', ' by the user'];
const member = fc.tuple(fc.constantFrom(...SUBJ), fc.constantFrom(...NOUN), fc.constantFrom(...AUX), fc.constantFrom(...VERB), fc.constantFrom(...BY), fc.boolean(), fc.constantFrom('same', 'upper', 'lower'))
  .map(([s, n, a, v, b, dot, c]) => { const m = `${s}${n}${a} ${v}${b}${dot ? '.' : ''}`; return c === 'upper' ? m.toUpperCase() : c === 'lower' ? m.toLowerCase() : m; });
const MESSAGE_MUTATIONS = [m => m, m => m + ' Contact support.', m => 'Your ' + m, m => m.replace(/\.?$/, ' for this account.'), m => m + '!', m => m + ' (code 000999)', m => 'Account locked.', m => 'Your licence has expired.', m => 'MFA ' + m];
const message = fc.tuple(member, fc.nat(MESSAGE_MUTATIONS.length - 1)).map(([m, i]) => ({ text: MESSAGE_MUTATIONS[i](m), member: i === 0 }));
const TITLES = { exact: 'Enterprise Login Error', lower: 'Enterprise login error', plural: 'Enterprise Login Errors', short: 'Login Error' };
const ICONS = { none: [null, true], word: ['error', true], underscore: ['warning_amber', true], bang: ['!', true], warn: ['⚠️', true], capital: ['Error', false], digit: ['error1', false] };
// okEmptyExtra: a second, empty, non-focusable control after OK (the text still ends in " OK"): only the one-control rule refuses it.
const BUTTONS = { ok: [['OK'], true], okCancel: [['OK', 'Cancel'], false], okEmptyExtra: [['OK', ''], false], none: [[], false], lowerOk: [['Ok'], false], okDots: [['OK.'], false] };
test('B-DOC-005 | the sign-in error classifier returns "expired" exactly for one visible dialog titled exactly "Enterprise Login Error" (optional icon token), a message from the expiry/cancel grammar (any case, at most 120 characters) and exactly one control named exactly OK; any other dialog under that title is "other" and any other title is null', async () => {
  await fc.assert(fc.asyncProperty(message, fc.constantFrom(...Object.keys(TITLES)), fc.constantFrom(...Object.keys(ICONS)), fc.constantFrom(...Object.keys(BUTTONS)), fc.constantFrom('', '  ', '\n'), async (msg, title, icon, buttons, ws) => {
    const [iconText, iconOk] = ICONS[icon], [labels, buttonsOk] = BUTTONS[buttons];
    const body = [errorModal({ title: TITLES[title], message: ws + msg.text + ws, icon: iconText, buttons: labels })];
    const got = await pageWith(body).evaluate(signinErrorDialog);
    // Titled = the exact title, optionally after an icon token (any token is a title prefix; only the lowercase word form
    // or the symbol form is accepted in the final grammar).
    const titled = title === 'exact';
    const want = !titled ? null : msg.member && iconOk && buttonsOk && msg.text.length <= 120 ? 'expired' : 'other';
    assert.equal(got, want, JSON.stringify({ msg, title, icon, buttons }));
  }), { examples: [[{ text: 'Login session has expired.', member: true }, 'exact', 'word', 'ok', '']] });
});
// The restart acts on that classification: reload iff "expired"; OK is never clicked; counters move with the branch.
test('B-DOC-005 | restartOwnSignIn on the connector\'s own signed-out Home reloads exactly when the error modal is the resettable expiry (never clicking OK); any other message under the title is held (signin_error_other) and counted; each branch moves its own counter by one', async () => {
  await fc.assert(fc.asyncProperty(message, fc.constantFrom('ok', 'okCancel'), async (msg, buttons) => {
    const ctx = new FakeContext(), page = new FakePage(ctx, HOME, [errorModal({ message: msg.text, buttons: BUTTONS[buttons][0] })]);
    const runner = { page, ctx, isAuthenticated: async () => false, signInPopups: [], authStats: {} };
    const out = await restartOwnSignIn(runner, { now: () => 10 * 60000 });
    const resettable = msg.member && buttons === 'ok';
    assert.equal(out.reloaded, resettable); assert.equal(out.outcome, resettable ? 'reloaded' : 'signin_error_other');
    assert.equal(page.log.filter(([k]) => k === 'click').length, 0, 'OK is never clicked');
    assert.equal(runner.authStats.signin_error_resets ?? 0, resettable ? 1 : 0);
    assert.equal(runner.authStats.signin_error_held ?? 0, resettable ? 0 : 1);
  }), { numRuns: runs(100) });
});

// ---- B-DOC-020: open shadow roots are transparent to the fence -----------------------------------------------------
// Surfaces from a small grammar; a wrapping moves chosen elements into the open shadow root of a new plain <div> host
// placed where the element was (no slots: the host has no light children, so rendering and text are unchanged).
// Elements inside buttons are never wrapped (button naming has its own, stricter rules: B-DOC-021).
const SURFACE_PARTS = {
  overlay: () => matOverlay('Enterprise authentication in progress...'), staticWaiting: () => h('div', { role: 'dialog' }, 'Logging you in...'),
  form: () => h('div', { id: 'nxSubmitButton_7' }, 'Save'), dialog: () => h('div', { role: 'dialog' }, h('p', {}, 'Review the record')),
  discard: () => h('button', {}, 'Discard'), chooser: () => chooser(), overlayWithButton: () => matOverlay('Logging you in...', { inner: [h('button', {}, '')] }),
  editableInOverlay: () => matOverlay('Logging you in...', { inner: [h('span', { contenteditable: 'true' })] }),
};
function wrapAt(root, choose) {
  // Collect candidate elements (not the body, not inside a button), choose some, and wrap each in a shadow host.
  const cands = [];
  const walk = (n, inButton) => { for (const c of [...n.childNodes]) if (c.nodeType === 1) { const ib = inButton || c.localName === 'button'; if (!inButton) cands.push(c); walk(c.shadowRoot ?? c, ib); } };
  walk(root, false);
  for (const [i, el] of cands.entries()) if (choose(i)) {
    const parent = el.parentNode, idx = parent.childNodes.indexOf(el), host = h('div', {});
    host.parentNode = parent; parent.childNodes[idx] = host;
    host.shadowRoot = makeShadow(host); host.shadowRoot.append(el);
  }
}
// FakeShadowRoot is internal to the support file; build one through h()'s $shadow option and steal it.
const makeShadow = host => { const tmp = h('div', { $shadow: [] }); const sr = tmp.shadowRoot; sr.host = host; return sr; };
test('B-DOC-020 | metamorphic: moving any parts of a sign-in surface into nested open shadow roots never changes the fence verdict (forms, dialogs, Discard, waiting overlays, the chooser and interactive descendants are seen through every open root)', async () => {
  const parts = fc.uniqueArray(fc.constantFrom(...Object.keys(SURFACE_PARTS)), { minLength: 0, maxLength: 3 });
  await fc.assert(fc.asyncProperty(parts, fc.array(fc.boolean(), { minLength: 1, maxLength: 40 }), fc.nat(3), async (chosen, mask, rounds) => {
    const build = () => [loginButton(), ...chosen.map(k => SURFACE_PARTS[k]())];
    const plain = pageWith(build()), wrapped = pageWith(build());
    for (let r = 0; r <= rounds; r++) wrapAt(wrapped.document.body, i => mask[(i + r) % mask.length]);
    assert.equal(await wrapped.evaluate(surfaceFence), await plain.evaluate(surfaceFence), JSON.stringify({ chosen, mask, rounds }));
  }), { examples: [[['form'], [true], 0], [['overlayWithButton'], [false, false, true, true], 1]] });
});

// ---- B-DOC-023 B-DOC-024: only static, control-free, read-only waiting markup is benign -----------------------------
// A plain waiting dialog (static HTML) or the Material overlay, then at most one injected hazard at a random depth.
const HAZARDS = {
  none: null, button: () => h('button', {}, ''), input: () => h('input', {}), select: () => h('select', {}), textarea: () => h('textarea', {}), link: () => h('a', { href: '#' }),
  tabbable: () => h('span', { tabindex: '0' }), roleButton: () => h('span', { role: 'button' }), ariaPressed: () => h('span', { 'aria-pressed': 'true' }),
  summary: () => h('details', {}, h('summary', {})), hiddenInput: () => h('input', { $style: { display: 'none' } }), editableChild: () => h('span', { contenteditable: 'true' }),
  plaintextOnly: () => h('span', { contenteditable: 'plaintext-only' }),
};
const STYLES = ['read-only', 'read-write', 'read-write-plaintext-only', ''];
// Builds the dialog inside an open shadow host. slots: computed -webkit-user-modify of [host, dialog, inner wrapper, leaf]
// ('unset' = inherited); editableAncestor: contenteditable on the body or on the host.
function waitingCase(kind, hazard, depth, slots, editableAncestor) {
  const leaf = h('span', {}, kind === 'static' ? 'Logging you in...' : '');
  const holder = h('span', {});
  const injected = HAZARDS[hazard]?.();
  if (injected) (depth === 1 ? leaf : holder).append(injected);
  let dialog;
  if (kind === 'static') dialog = h('div', { role: 'dialog' }, h('div', {}, leaf, holder));
  else { holder.append(leaf); dialog = matOverlay('Logging you in...', { inner: [holder] }); }
  const inner = kind === 'static' ? dialog.childNodes[0] : holder;
  const host = h('div', { $shadow: [dialog], ...(editableAncestor === 'host' ? { contenteditable: 'true' } : {}) });
  const nodes = [host, dialog, inner, leaf];
  slots.forEach((s, i) => { if (s !== 'unset') nodes[i].style.userModify = s || ' '; });
  const page = pageWith([loginButton(), host]);
  if (editableAncestor === 'body') page.document.body.setAttribute('contenteditable', 'true');
  // Oracle (the documented conservative rule): a node is read-only only when it is NOT contenteditable (nearest explicit
  // contenteditable on the flat ancestry is absent or "false") AND its computed -webkit-user-modify (nearest explicit
  // value on the flat ancestry, contenteditable mapping to read-write, default read-only) is exactly read-only. Either
  // signal alone refuses: CSS read-only does not override contenteditable (deep run, seed 996742481, corrected oracle).
  const userModify = n => { for (let x = n; x; x = x.flatParent) { if (x.style.userModify) return x.style.userModify; const e = x.getAttribute('contenteditable'); if (e !== null) return e === 'false' ? 'read-only' : 'read-write'; } return 'read-only'; };
  const editableAttr = n => { for (let x = n; x; x = x.flatParent) { const e = x.getAttribute('contenteditable'); if (e !== null) return e !== 'false'; } return false; };
  const subtree = [dialog]; const collect = n => { for (const c of (n.shadowRoot ?? n).childNodes) if (c.nodeType === 1) { subtree.push(c); collect(c); } }; collect(dialog);
  const ancestry = []; for (let x = dialog.flatParent; x; x = x.flatParent) ancestry.push(x);
  return { page, readOnly: [...subtree, ...ancestry].every(n => !editableAttr(n) && userModify(n) === 'read-only') };
}
// Exhaustive: 2 kinds x 13 hazards x 2 depths (inside the leaf text node's wrapper or beside it) = 52 cases.
test('B-DOC-023 | a static or Material waiting dialog is benign only when nothing in it, hidden or not, is interactive, focusable or editable: any one injected control, tabbable element, role, ARIA state or editable element at any depth makes it non-benign', async () => {
  let n = 0;
  for (const [kind, hazard, depth] of product(['static', 'material'], Object.keys(HAZARDS), [0, 1])) {
    const { page } = waitingCase(kind, hazard, depth, ['unset', 'unset', 'unset', 'unset'], 'none');
    assert.equal(await page.evaluate(surfaceFence), hazard === 'none', JSON.stringify({ kind, hazard, depth }));
    n++;
  }
  assert.equal(n, 2 * Object.keys(HAZARDS).length * 2);
});
test('B-DOC-024 | a waiting dialog is benign exactly when every node in it and on its ancestry (through shadow hosts) is effectively read-only by computed CSS (-webkit-user-modify, contenteditable on an ancestor or host); an unknown computed value counts as editable', async () => {
  const styleSlots = fc.array(fc.constantFrom(...STYLES, 'unset', 'unset', 'unset'), { minLength: 4, maxLength: 4 });
  await fc.assert(fc.asyncProperty(fc.constantFrom('static', 'material'), styleSlots, fc.constantFrom('none', 'body', 'host'), async (kind, slots, editableAncestor) => {
    const { page, readOnly } = waitingCase(kind, 'none', 0, slots, editableAncestor);
    assert.equal(await page.evaluate(surfaceFence), readOnly, JSON.stringify({ kind, slots, editableAncestor }));
  }), { examples: [['material', ['unset', 'unset', 'unset', 'unset'], 'none'], ['static', ['read-write', 'unset', 'read-only', 'unset'], 'none'], ['static', ['read-only', 'read-only', 'read-only', 'read-only'], 'host']] });
});

// ---- B-DOC-025: classifier exceptions fail closed ------------------------------------------------------------------
test('B-DOC-025 | whenever any style, visibility or geometry read throws while the fence classifies a surface, the verdict is "not safe"; with no fault the same surface is safe', async () => {
  const surfaces = fc.constantFrom('overlay', 'staticWaiting', 'chooser', 'plain');
  await fc.assert(fc.asyncProperty(surfaces, fc.nat(60), fc.constantFrom('style', 'rects', 'usermodify'), async (kind, at, fault) => {
    const extra = kind === 'overlay' ? [matOverlay('Logging you in...')] : kind === 'staticWaiting' ? [h('div', { role: 'dialog' }, 'Logging you in...')] : kind === 'chooser' ? [chooser()] : [];
    const page = pageWith([loginButton(), h('div', {}, 'AVPM'), ...extra]);
    assert.equal(await page.evaluate(surfaceFence), true, 'baseline is safe');
    const all = []; const walk = n => { for (const c of (n.shadowRoot ?? n).childNodes) if (c.nodeType === 1) { all.push(c); walk(c); } }; walk(page.document.body);
    const target = all[at % all.length];
    let threw = false;
    const orig = target.getClientRects.bind(target);
    target.$throw = fault;
    // Count whether the fault was actually reached.
    target.getClientRects = () => { if (fault === 'rects') threw = true; return orig(); };
    const style = page.realm.sandbox.getComputedStyle;
    page.realm.sandbox.getComputedStyle = (el, p) => { if (el === target && fault === 'style') threw = true; const s = style(el, p); if (el === target && fault === 'usermodify') { const g = s.getPropertyValue; s.getPropertyValue = q => { if (q === '-webkit-user-modify') threw = true; return g(q); }; } return s; };
    const verdict = await page.evaluate(surfaceFence);
    if (threw) assert.equal(verdict, false, JSON.stringify({ kind, at: target.localName, fault }));
  }), { numRuns: runs(300) });
});
