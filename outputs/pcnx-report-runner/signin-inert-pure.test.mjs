// Dec 8 2026 (signin_inert_recovery): the pure inert rule (signin-inert.mjs inertVerdict, inertPageHolds,
// inertFactsRecord). Every rule of the brief, each separately: one fact changed from the Dec 8 page makes it not inert.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { inertVerdict, inertFactsRecord, inertPageHolds, INERT_WHY, INERT_ACTION_QUIET_MS } from './signin-inert.mjs';

// The page as recorded on Dec 8 2026 1:29 AM (value-free): Enterprise present but disabled, chooser heading visible,
// dropdown trigger present with no size, no DIVI choice, no dialog, no form, no Logout, stylesheet link not loaded.
const DEC8_PAGE = Object.freeze({ read: true, fence_clear: true, login_overlay: false, home: true, enterprise_present: true, enterprise_visible: true, enterprise_enabled: false, enterprise_actionable: false, chooser_heading: true, chooser_in_dialog: false, dropdown_present: true, dropdown_sized: false, dropdown_visible: false, choice_visible: false, form: false, discard: false, logout_visible: false, dialogs: 0, stylesheets: 1, stylesheet_links: 1, stylesheet_links_unloaded: 0, stylesheet_links_unreadable: 1, stylesheet_links_empty: 0 });
// Pass 2 of that night: no action at all, 45 s. Pass 1: Enterprise and Next early, then nothing.
const PASS2 = Object.freeze({ route: 'main', reason: 'timeout', page: DEC8_PAGE, authenticated: false, own_popups_open: 0, other_pages: 0, challenge_seen: false, action_ms: [], end_ms: 45000 });
const PASS1 = Object.freeze({ ...PASS2, action_ms: [120, 6400] });

test('signin-inert pure | the Dec 8 page after a pass with no action, or with Enterprise and Next more than 15 s before the end, is inert', () => {
  assert.deepEqual(inertVerdict(PASS2), { inert: true, why: 'none' });
  assert.deepEqual(inertVerdict(PASS1), { inert: true, why: 'none' });
  assert.deepEqual(inertVerdict({ ...PASS1, action_ms: [120, 30000] }), { inert: true, why: 'none' }, 'exactly 15 s');
  // Follow-up 1: the chooser inside a dialog the fence accepts (alone, or beside an accepted waiting overlay).
  for (const dialogs of [1, 2]) assert.deepEqual(inertVerdict({ ...PASS2, page: { ...DEC8_PAGE, dialogs, chooser_in_dialog: true, fence_clear: true } }), { inert: true, why: 'none' }, `dialogs ${dialogs}`);
  assert.equal(inertPageHolds(DEC8_PAGE), true);
  assert.equal(INERT_ACTION_QUIET_MS, 15000);
});

test('signin-inert pure | not inert, each separately: propagation, other reasons, unreadable facts, not Home, authenticated or unknown, own popup open, other page, dialog or waiting overlay, form, Discard, challenge, no chooser, visible dropdown trigger, visible DIVI choice, enabled Enterprise, a last action 5 s before the end', () => {
  const cases = [
    ['route', { route: 'propagate' }], ['route', { route: undefined }],
    ...['authenticated', 'mfa_required', 'identity_unresolved', 'credentials_required', 'identifier_required', 'account_prompt', 'surface_changed', 'bootstrap_unavailable', 'popup_limit', 'ownership_changed', 'task_closed', 'latched'].map(reason => ['reason', { reason }]),
    ['facts', { page: null }], ['facts', { page: { ...DEC8_PAGE, read: false } }],
    ['home', { page: { ...DEC8_PAGE, home: false } }], ['home', { page: { ...DEC8_PAGE, home: null } }],
    ['authenticated', { authenticated: true }], ['authenticated', { authenticated: null }], ['authenticated', { page: { ...DEC8_PAGE, logout_visible: true } }], ['authenticated', { page: { ...DEC8_PAGE, logout_visible: null } }],
    ['popup', { own_popups_open: 1 }], ['popup', { own_popups_open: -1 }],
    ['other_page', { other_pages: 1 }],
    // Follow-up 1: a dialog blocks only when the routing fence refuses the page, or the fence is unknown or unreadable.
    ['dialog', { page: { ...DEC8_PAGE, dialogs: 1, fence_clear: false } }], ['dialog', { page: { ...DEC8_PAGE, dialogs: 1, fence_clear: null } }], ['dialog', { page: { ...DEC8_PAGE, dialogs: 2, fence_clear: undefined } }],
    ['dialog', { page: { ...DEC8_PAGE, dialogs: null } }], ['dialog', { page: { ...DEC8_PAGE, dialogs: null, fence_clear: true } }],
    ['login_overlay', { page: { ...DEC8_PAGE, dialogs: 2, chooser_in_dialog: true, login_overlay: true } }], ['login_overlay', { page: { ...DEC8_PAGE, login_overlay: null } }],
    ['form', { page: { ...DEC8_PAGE, form: true } }],
    ['discard', { page: { ...DEC8_PAGE, discard: true } }],
    ['challenge', { challenge_seen: true }], ['challenge', { challenge_seen: undefined }],
    ['chooser', { page: { ...DEC8_PAGE, chooser_heading: false } }],
    ['dropdown', { page: { ...DEC8_PAGE, dropdown_visible: true, dropdown_sized: true } }],
    ['choice', { page: { ...DEC8_PAGE, choice_visible: true } }],
    ['enterprise', { page: { ...DEC8_PAGE, enterprise_actionable: true, enterprise_enabled: true } }],
    ['recent_action', { action_ms: [120, 40000], end_ms: 45000 }],
    ['recent_action', { action_ms: [44999], end_ms: 45000 }],
    ['facts', { action_ms: null }], ['facts', { action_ms: [-1] }], ['facts', { end_ms: NaN }],
  ];
  for (const [why, change] of cases) {
    const v = inertVerdict({ ...PASS1, ...change });
    assert.deepEqual(v, { inert: false, why }, `${why}: ${JSON.stringify(change)}`);
    assert.ok(INERT_WHY.includes(v.why));
  }
  for (const k of ['home', 'logout_visible', 'login_overlay', 'form', 'discard', 'chooser_heading', 'dropdown_visible', 'choice_visible', 'enterprise_actionable', 'read'])
    assert.equal(inertPageHolds({ ...DEC8_PAGE, [k]: typeof DEC8_PAGE[k] === 'number' ? 1 : !DEC8_PAGE[k] }), false, k);
  assert.equal(inertPageHolds(null), false);
  for (const fence_clear of [false, null]) assert.equal(inertPageHolds({ ...DEC8_PAGE, dialogs: 1, fence_clear }), false, `a dialog with fence ${fence_clear}`);
});

test('signin-inert pure | facts that are inert only when every rule holds; anything malformed is not inert and never throws', () => {
  const arbBool = fc.constantFrom(true, false, null, undefined, 'true', 1);
  fc.assert(fc.property(fc.record({
    route: fc.constantFrom('main', 'propagate', 'x'), reason: fc.constantFrom('timeout', 'authenticated', 'mfa_required'),
    authenticated: arbBool, own_popups_open: fc.constantFrom(0, 1, -1, '0'), other_pages: fc.constantFrom(0, 2, null), challenge_seen: arbBool,
    action_ms: fc.oneof(fc.array(fc.integer({ min: 0, max: 45000 }), { maxLength: 4 }), fc.constant(null)), end_ms: fc.integer({ min: 0, max: 45000 }),
    page: fc.option(fc.record({ read: arbBool, home: arbBool, logout_visible: arbBool, dialogs: fc.constantFrom(0, 1, 2, null), fence_clear: arbBool, login_overlay: arbBool, form: arbBool, discard: arbBool, chooser_heading: arbBool, dropdown_visible: arbBool, choice_visible: arbBool, enterprise_actionable: arbBool }), { nil: null }),
  }), f => {
    const v = inertVerdict(f);
    const p = f.page, acts = f.action_ms;
    const expected = f.route === 'main' && f.reason === 'timeout' && !!p && p.read === true && p.home === true && f.authenticated === false && p.logout_visible === false && f.own_popups_open === 0 && f.other_pages === 0 &&
      (p.dialogs === 0 || (Number.isInteger(p.dialogs) && p.dialogs >= 0 && p.fence_clear === true)) && p.login_overlay === false && p.form === false && p.discard === false && f.challenge_seen === false && p.chooser_heading === true && p.dropdown_visible === false && p.choice_visible === false && p.enterprise_actionable === false &&
      Array.isArray(acts) && (!acts.length || f.end_ms - Math.max(...acts) >= 15000);
    assert.equal(v.inert, expected);
    assert.equal(v.why === 'none', expected);
  }));
  assert.deepEqual(inertVerdict(undefined), { inert: false, why: 'route' });
  assert.deepEqual(inertVerdict({ get route() { throw new Error('x'); } }), { inert: false, why: 'facts' });
});

test('signin-inert pure | the sanitizer lets only booleans and capped counts through: no text, value, label, URL or name', () => {
  const raw = { ...DEC8_PAGE, fence_clear: 'yes', home: 'https://lasapcpcnx.netsmartcloud.com/#/home', chooser_heading: 'System Code', dialogs: 400, stylesheets: 1000, stylesheet_links: -3, extra: 'DIVINE HEALTHCARE SERVICES', label: 'Select System Code' };
  const r = inertFactsRecord(raw, true);
  assert.equal(r.fence_clear, true);
  for (const fence of [undefined, null, 'true', 1]) assert.equal(inertFactsRecord(raw, fence).fence_clear, null, String(fence));
  assert.equal(inertFactsRecord({ ...raw, read: false }, true).fence_clear, null, 'unreadable page: fence unknown');
  assert.deepEqual(Object.keys(r).sort(), ['read', 'fence_clear', 'login_overlay', 'home', 'enterprise_present', 'enterprise_visible', 'enterprise_enabled', 'enterprise_actionable', 'chooser_heading', 'chooser_in_dialog', 'dropdown_present', 'dropdown_sized', 'dropdown_visible', 'choice_visible', 'form', 'discard', 'logout_visible', 'dialogs', 'stylesheets', 'stylesheet_links', 'stylesheet_links_unloaded', 'stylesheet_links_unreadable', 'stylesheet_links_empty'].sort());
  assert.equal(r.home, null); assert.equal(r.chooser_heading, null); assert.equal(r.dialogs, 9); assert.equal(r.stylesheets, 99); assert.equal(r.stylesheet_links, null);
  for (const v of Object.values(r)) assert.ok(v === null || typeof v === 'boolean' || (Number.isInteger(v) && v >= 0 && v <= 99));
  assert.ok(!/DIVINE|Select|https|System Code/.test(JSON.stringify(r)));
  assert.deepEqual(inertFactsRecord(null), { ...Object.fromEntries(Object.keys(r).map(k => [k, null])), read: false });
  assert.equal(inertFactsRecord({ ...DEC8_PAGE, read: 'true' }).read, false);
});
