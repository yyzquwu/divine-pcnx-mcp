// Auth bug properties, part 3: unattended saved-session routing (routeTaskSession through bootstrapTaskSession and
// autoSignIn), end to end with no browser. The pages are synthetic DOMs (prop-auth-support.mjs); the REAL surfaceFence
// arms the in-page capture listener, the REAL Next function runs in the popup's realm, receipts travel through the real
// exposeBinding callback, and a real AutoReconnect guard (in-memory fs) reserves and settles each attempt. Time is virtual
// (Date.now and setTimeout), so a 45-second pass costs milliseconds. The click's own DOM task is modelled by the fake
// page: Playwright's click -> capture listeners -> the element's effect, with nothing in between (see the B-DOC-018 note).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fc, product, RUNS } from './prop.mjs';
import { autoSignIn, bootstrapTaskSession, ENTERPRISE_SETTLE_MS, EXTRA_SIGNIN_HOSTS } from './auth.mjs';
import { REASON_STOP_CODES, noteRoutingFailure, CODES } from './auto-reconnect.mjs';
import { memFs, fakeClock, openGuard } from './proof-auth-support.mjs';
import { h, FakeContext, FakePage, HOME, NETSMART_URL, MICROSOFT_URL, matOverlay, loginButton, chooser, homeBody, netsmartIdBody, withVirtualTime, runs } from './prop-auth-support.mjs';

const PINNED = 'user000999@example.test', HASH = createHash('sha256').update(PINNED).digest('hex');
const SECRET = 'S3cr3t000999';

// ---- the synthetic world -------------------------------------------------------------------------------------------
// Scheduled events (popup arrival, popup close, Home painting, a stop) run whenever the code reads anything at or after
// their virtual time. w.reads counts asynchronous reads, so a hazard can be injected exactly before read i.
function world() {
  const w = { events: [], reads: 0, onRead: [], signed: false, delivered: [] };
  class WorldContext extends FakeContext { pages() { w.sync(); return super.pages(); } }
  w.ctx = new WorldContext();
  w.at = (dt, fn) => { w.events.push({ at: Date.now() + dt, fn }); };
  w.sync = () => { for (let i = 0; i < w.events.length; i++) { const e = w.events[i]; if (e.at <= Date.now()) { w.events.splice(i--, 1); e.fn(); } } };
  w.read = () => { for (const fn of w.onRead) fn(w.reads); w.reads++; w.sync(); };
  w.page = (url, body, opts) => { const p = new FakePage(w.ctx, url, body, opts); w.attach(p); return p; };
  w.attach = p => {
    p.onRead = w.read;
    const dispatch = p.dispatchClick.bind(p);
    p.dispatchClick = el => { const n = p.log.length; dispatch(el); const e = p.log[n]; if (e) w.delivered.push({ page: p, name: e[1], state: e[3], read: w.reads }); };
    const open = p.openPopup.bind(p);
    p.openPopup = (...a) => { const q = open(...a); w.attach(q); return q; };
  };
  w.ready = async () => { w.read(); return w.signed; };
  // Home paints over the sign-in surface; injected hazards (data-hazard) stay, as a form opened meanwhile would.
  w.home = main => { const keep = main.document.body.childNodes.filter(n => n.getAttribute?.('data-hazard') !== null && n.getAttribute?.('data-hazard') !== undefined); main.document.body.childNodes = []; main.document.body.append(...homeBody(), ...keep); w.signed = true; };
  return w;
}
const deliveredNamed = (w, name) => w.delivered.filter(d => d.state === 'delivered' && d.name.startsWith(name));
// Flow N (the Nov 13 shape): Enterprise opens the owned Netsmart popup at the pinned-ID step and the main page shows the
// waiting overlay; Next sends the ID; then either Home paints (popup closes) or the popup moves to `after`.
function flowN(w, { overlay = matOverlay('Enterprise authentication in progress...'), idValue = PINNED, after = null, popupEvent = true } = {}) {
  const app = h('div', { id: 'app' });
  const main = w.page(HOME, [app]);
  let popup = null;
  app.append(loginButton(() => {
    app.setAttribute('aria-hidden', 'true');
    if (overlay) main.document.body.append(overlay);
    popup = main.openPopup(NETSMART_URL, netsmartIdBody(idValue, () => {
      // As in the real flow, the popup posts back, the main page paints Home and the popup closes itself a moment later.
      if (after) w.at(50, () => popup.navigate(after.url, after.body()));
      else { w.home(main); w.at(50, () => { popup.closed = true; }); }
    }), { event: popupEvent });
  }));
  return { main, popup: () => popup };
}
// Flow C: Enterprise opens an owned silent-SSO popup after `popupDelay` (or never), which closes `popupLife` later (or
// never); the main page shows the Divine system chooser after `chooserDelay`; DIVI signs in.
function flowC(w, { popupDelay = 0, popupLife = 200, popupEvent = true, chooserDelay = 0, popupUrl = MICROSOFT_URL, onDivi = null } = {}) {
  const app = h('div', { id: 'app' });
  const main = w.page(HOME, [app]);
  w.openAtChoice = [];
  app.append(loginButton(() => {
    if (popupDelay !== null) w.at(popupDelay, () => {
      const popup = main.openPopup(popupUrl, [h('div', {}, '')], { event: popupEvent });
      if (popupLife !== null) w.at(popupLife, () => { popup.closed = true; });
    });
    w.at(chooserDelay, () => { app.childNodes = []; app.append(chooser(() => {
      w.openAtChoice.push(w.ctx.list.some(p => p !== main && !p.isClosed()));
      if (onDivi) onDivi(main); else w.home(main);
    })); });
  }));
  return { main };
}
async function route(w, main, { timeout = 3000, propagate = false, guard } = {}) {
  const fs = memFs(), c = fakeClock(), g = guard ?? await openGuard({ fs, c });
  const r = await bootstrapTaskSession(main, w.ready, { runner: { autoReconnect: g }, timeout, identifierHash: HASH, propagate });
  return { r, g, s: g.snapshot() };
}
const succeeded = ({ r, s }) => r.ready === true && r.clean !== false && s.consecutive_failures === 0;

// ---- B-DOC-004: the Nov 13 route end to end -------------------------------------------------------------------------
const PHRASE_VARIANTS = [['Enterprise authentication in progress...', true], ['Enterprise authentication in progress…', true], ['ENTERPRISE AUTHENTICATION IN PROGRESS...', true], ['Logging you in...', true],
  ['Enterprise authentication in progress..', false], ['Enterprise authentication in progress 2...', false], ['Enterprise authentication still in progress...', false], ['Please wait...', false]];
const OVERLAY_EXTRAS = [['none', true], ['ariaHidden', true], ['button', false], ['input', false], ['tabbable', false]];
test('B-DOC-004 | with PCNX\'s waiting overlay on the main page while the owned popup waits at the pinned Netsmart ID, the unattended route sends Next exactly once and ends at clean Home when the overlay is the real one (any phrase variant, inert decoration); any other text or an interactive descendant stops the route before Next with surface_changed and a value-free dialog shape', async () => {
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom(...PHRASE_VARIANTS), fc.constantFrom(...OVERLAY_EXTRAS), async ([phrase, phraseOk], [extra, extraOk]) => {
      const w = world();
      const inner = extra === 'ariaHidden' ? [h('span', { 'aria-hidden': 'true' })] : extra === 'button' ? [h('button', {}, '')] : extra === 'input' ? [h('input', {})] : extra === 'tabbable' ? [h('span', { tabindex: '0' })] : [];
      const { main } = flowN(w, { overlay: matOverlay(phrase, { inner }) });
      const out = await route(w, main);
      const ok = phraseOk && extraOk;
      assert.equal(deliveredNamed(w, 'Next').length, ok ? 1 : 0, JSON.stringify({ phrase, extra }));
      assert.equal(succeeded(out), ok);
      if (!ok) {
        assert.equal(out.r.reason, 'surface_changed');
        assert.equal(out.r.diagnostics.surface?.check, 'dialog');
        assert.ok(!/authentication|Logging you|Please/i.test(JSON.stringify(out.r.diagnostics)), 'no page text in diagnostics');
      }
    }), { numRuns: runs(60), examples: [[PHRASE_VARIANTS[0], OVERLAY_EXTRAS[0]]] });
  });
});

// ---- B-DOC-014 B-DOC-015 B-DOC-016 B-HIST-071: the system choice waits for owned popups -----------------------------
// Schedules: popup arrival delay (or never), lifetime (or never), whether the popup event fires (or the popup is only
// listed in context.pages() with an owned opener: B-DOC-016), chooser delay. Biased to the settle window edges.
const delay = fc.oneof(fc.constantFrom(0, 1, ENTERPRISE_SETTLE_MS - 1, ENTERPRISE_SETTLE_MS, ENTERPRISE_SETTLE_MS + 1), fc.integer({ min: 0, max: 2500 }));
test('B-DOC-014 B-DOC-015 B-DOC-016 B-HIST-071 | in one routed pass Enterprise is clicked exactly once and the Divine system choice at most once, never while an owned sign-in popup is open, whether or not that popup\'s popup event fired (ownership through the opener); a popup that resolves lets DIVI proceed to a clean Home; one that never resolves means DIVI is never chosen and the pass is one failure', async () => {
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.option(delay, { nil: null }), fc.option(fc.integer({ min: 1, max: 1500 }), { nil: null }), fc.boolean(), delay, async (popupDelay, popupLife, popupEvent, chooserDelay) => {
      const w = world();
      const { main } = flowC(w, { popupDelay, popupLife, popupEvent, chooserDelay });
      const out = await route(w, main, { timeout: 5000 });
      const facts = JSON.stringify({ popupDelay, popupLife, popupEvent, chooserDelay, reason: out.r.reason });
      assert.equal(deliveredNamed(w, 'Login with Enterprise').length, 1, facts);
      const divi = deliveredNamed(w, 'DIVINE').length;
      assert.ok(divi <= 1, facts);
      assert.ok(!w.openAtChoice.some(Boolean), 'DIVI chosen beside an open owned popup: ' + facts);
      assert.ok(out.s.consecutive_failures <= 1);
      if (popupDelay === null || popupLife !== null) { assert.equal(divi, 1, facts); assert.ok(succeeded(out), facts); }
      if (popupDelay !== null && popupLife === null && popupDelay < ENTERPRISE_SETTLE_MS) { assert.equal(divi, 0, facts); assert.equal(out.s.consecutive_failures, 1, facts); }
    }), { numRuns: runs(120), examples: [[0, null, false, 0], [0, 300, false, 0], [ENTERPRISE_SETTLE_MS - 1, 300, true, 0]] });
  });
});

// ---- B-DOC-017 B-DOC-018: a form, dialog, Discard, foreign page or stop at any point of the route -------------------
// The clean run of each flow is replayed with one hazard injected immediately before read i, for every i (exhaustive
// over the clean run's reads). Oracles: (1) a hazard on the clicked page's own document blocks every later click on that
// document in the click's own task; a stop blocks every later click unless it landed inside that click's dispatch;
// (2) a hazard present before the final clean-Home proof begins, or a stop at any time, means the attempt is a failure.
const HAZARD = {
  form: (w, main) => main.document.body.append(h('div', { id: 'nxSubmitButton_9', 'data-hazard': '' }, 'Save')),
  dialog: (w, main) => main.document.body.append(h('div', { role: 'dialog', 'data-hazard': '' }, 'Review the record')),
  discard: (w, main) => main.document.body.append(h('button', { 'data-hazard': '' }, 'Discard')),
  foreign: w => { w.page(HOME, [h('div', {}, 'another tab')]); },
  stop: () => noteRoutingFailure('surface_changed'),
};
async function hazardRun(flow, kind, at) {
  const w = world();
  const { main } = flow === 'N' ? flowN(w) : flowC(w, { popupDelay: 0, popupLife: 200 });
  let injected = null;
  if (kind) w.onRead.push(i => { if (i === at) { HAZARD[kind](w, main); injected = { read: i, deliveredBefore: w.delivered.length, inDispatch: w.ctx.list.some(p => p.dispatching) }; } });
  const out = await route(w, main);
  return { w, main, out, injected };
}
test('B-DOC-017 B-DOC-018 | a form, a dialog, Discard or a foreign page appearing at any read of an unattended route blocks every later click on its own document and, unless it appeared after the final clean-Home proof began, fails the attempt; a stop recorded at any read fails the attempt and blocks every click not already being dispatched', async () => {
  await withVirtualTime(async () => {
    let cases = 0;
    for (const flow of ['N', 'C']) {
      const clean = await hazardRun(flow, null, -1);
      assert.ok(succeeded(clean.out), 'the clean ' + flow + ' route succeeds');
      const R = clean.w.reads, proofStart = R - 7; // ready(), 3 reads of the final fence, 3 diagnostic reads
      // Exhaustive over read indices in a deep run (PCNX_PROP_RUNS >= 2000); otherwise every third index (a fixed stride).
      const stride = RUNS >= 2000 ? 1 : 3;
      for (const [kind, at] of product(Object.keys(HAZARD), [...Array(R).keys()].filter(i => i % stride === 0 || i >= R - 8))) {
        const { w, main, out, injected } = await hazardRun(flow, kind, at);
        if (!injected) continue;
        const later = w.delivered.slice(injected.deliveredBefore).filter(d => d.state === 'delivered');
        const facts = JSON.stringify({ flow, kind, at, R, reason: out.r.reason, later: later.map(d => d.name) });
        if (kind === 'stop') assert.ok(later.length === 0 || (injected.inDispatch && later.length === 1), facts); // only the click already being dispatched
        else if (kind !== 'foreign') assert.ok(later.every(d => d.page !== main), facts);
        if (kind === 'stop' || at < proofStart) assert.equal(succeeded(out), false, facts);
        cases++;
      }
    }
    assert.ok(cases > 60, String(cases));
  });
});
// A stopped route leaves its flags in the page; the next route on the same page must not be blocked by them.
test('B-DOC-018 | flags left in a page by an earlier stopped route never block the next route on that page', async () => {
  await withVirtualTime(async () => {
    const clean = await hazardRun('C', null, -1), R = clean.w.reads;
    for (let at = 0; at < R; at++) {
      const w = world(); const { main } = flowC(w, { popupDelay: 0, popupLife: 200 });
      w.onRead.push(i => { if (i === at) noteRoutingFailure('surface_changed'); });
      await route(w, main);
      // Same page, fresh guard: reset the page to its signed-out login state and route again.
      w.onRead.length = 0; w.signed = false; main.document.body.childNodes = [];
      const app = h('div', { id: 'app' }); main.document.body.append(app);
      app.append(loginButton(() => { w.at(0, () => { app.childNodes = []; app.append(chooser(() => w.home(main))); }); }));
      const again = await route(w, main);
      assert.ok(succeeded(again), JSON.stringify({ at, reason: again.r.reason }));
    }
  });
});

// ---- B-DOC-019: a delivered click whose response was lost ---------------------------------------------------------
// DIVI is delivered, then the click call throws (transport error). Timeline relative to the click: Home paints at h (or
// never); the click opens an owned popup that shows a verification prompt from c and closes at p (or never); a stop lands
// at s (or never). The proof polls every 100 ms up to 6 s. Model: success at the first poll time t with no stop by t, no
// challenge on an open popup at any poll up to t, Home painted by t and the popup closed by t.
test('B-DOC-019 | after a delivered click with a lost response the attempt succeeds exactly when a fresh clean-Home proof with no prompt, no open owned popup and no stop arrives within the proof bound; a challenge seen first dominates; the click is never repeated', async () => {
  const t = fc.option(fc.oneof(fc.integer({ min: 0, max: 7000 }), fc.constantFrom(0, 100, 5999, 6000, 6001)), { nil: null });
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(t, fc.boolean(), t, t, t, async (homeAt, withPopup, challengeAt, popupClose, stopAt) => {
      const w = world();
      let threw = false;
      const { main } = flowC(w, { popupDelay: null, onDivi: m => {
        if (homeAt !== null) w.at(homeAt, () => w.home(m));
        if (withPopup) {
          const popup = m.openPopup(MICROSOFT_URL, [h('div', {}, '')]), closeAt = popupClose === null ? null : Date.now() + popupClose;
          popup.isClosed = () => popup.closed || (closeAt !== null && Date.now() >= closeAt); // closes exactly at its time
          if (challengeAt !== null) w.at(challengeAt, () => { popup.document.body.childNodes = []; popup.document.body.append(h('div', {}, 'Approve sign in request')); });
        }
        if (stopAt !== null) w.at(stopAt, () => noteRoutingFailure('surface_changed'));
        threw = true;
      } });
      const dispatch = main.dispatchClick.bind(main);
      main.dispatchClick = el => { dispatch(el); if (threw) { threw = false; throw new Error('Protocol error: Target closed'); } };
      const out = await route(w, main, { timeout: 20000 });
      // Model.
      let want = false;
      for (let k = 0; k <= 60; k++) {
        const tk = 100 * k, popupOpen = withPopup && (popupClose === null || tk < popupClose);
        if (stopAt !== null && stopAt <= tk) break;
        if (popupOpen && challengeAt !== null && challengeAt <= tk) break;
        if (homeAt !== null && homeAt <= tk && !popupOpen) { want = true; break; }
      }
      const facts = JSON.stringify({ homeAt, withPopup, challengeAt, popupClose, stopAt, reason: out.r.reason });
      assert.equal(deliveredNamed(w, 'DIVINE').length, 1, facts);
      assert.equal(succeeded(out), want, facts);
      if (want) assert.equal(out.r.diagnostics.delivery_error_recovered, true);
    }), { numRuns: runs(150), examples: [[100, false, null, null, null], [null, false, null, null, null], [200, true, 100, 300, null]] });
  });
});

// ---- B-DOC-022: receipts and markers ----------------------------------------------------------------------------------
// Just before the DIVI click is dispatched, a page script tampers with the capture protocol in the page's own realm:
// forged receipts through the binding (wrong id, control or document, a non-final state, or a matching "blocked"), a
// replaced public marker, the blocked flag, a dropped binding (the receipt is then read back from the document), or a
// full navigation with no acknowledgement. Only the genuine receipt of the current arm may count as delivery, a blocked
// signal always wins, and an action whose receipt was lost cannot borrow the Home that follows.
const TAMPER = {
  none: [() => {}, true],
  wrongId: [rt => rt.forge({ id: 'forged-000999' }), true],
  wrongControl: [rt => rt.forge({ control: 'Enterprise' }), true],
  wrongDocument: [rt => rt.forge({ documentId: 'forged-doc' }), true],
  nonFinalState: [rt => rt.forge({ state: 'armed' }), true],
  matchingBlocked: [rt => rt.forge({ state: 'blocked' }), false],
  replacedMarker: [rt => rt.run(() => { const real = globalThis.__pcnxRoutingAction.read(); globalThis.__pcnxRoutingAction = { read: () => ({ ...real, state: 'delivered' }) }; }), false],
  blockedFlag: [rt => rt.run(() => { globalThis.__pcnxRoutingBlocked = true; }), false],
  droppedBinding: [rt => rt.drop(), true],
  navigationWithoutAck: [rt => { rt.drop(); rt.navigateOnClick(); }, false],
};
test('B-DOC-022 | whatever a page script does to the capture protocol before the click (forged receipts with a wrong id, control, document or state, a replaced marker, the blocked flag, a dropped binding, a navigation with no acknowledgement), the action counts as delivered only on the genuine receipt of the current arm, a blocked signal always fails the attempt, and a lost receipt cannot borrow the Home that follows', async () => {
  await withVirtualTime(async () => {
    for (const [name, [tamper, ok]] of Object.entries(TAMPER)) {
      const w = world();
      let navigate = false, done = false;
      const { main } = flowC(w, { popupDelay: null, onDivi: m => { if (navigate) m.navigate(HOME, homeBody()); else w.home(m); w.signed = true; } });
      const dispatch = main.dispatchClick.bind(main);
      main.dispatchClick = el => {
        if (!done && el.innerText.startsWith('DIVINE')) {
          done = true;
          const sb = main.realm.sandbox, channel = Object.keys(sb).find(k => k.startsWith('__pcnxCapture_'));
          const rt = {
            run: fn => main.realm.run(fn),
            forge: fields => { const real = main.realm.run(() => globalThis.__pcnxRoutingAction.read()); sb[channel]({ ...real, state: 'delivered', ...fields }); },
            drop: () => { sb[channel] = () => {}; },
            navigateOnClick: () => { navigate = true; },
          };
          tamper(rt);
        }
        dispatch(el);
      };
      const out = await route(w, main);
      const facts = JSON.stringify({ name, reason: out.r.reason, unavailable: out.r.diagnostics.unavailable });
      assert.equal(succeeded(out), ok, facts);
      assert.ok(deliveredNamed(w, 'DIVINE').length <= 1, facts);
      if (name === 'replacedMarker') assert.equal(deliveredNamed(w, 'DIVINE').length, 0, 'the in-page guard blocks the click');
      if (name === 'navigationWithoutAck') { assert.equal(w.signed, true, 'Home painted'); assert.equal(out.r.reason, 'bootstrap_unavailable', facts); }
    }
  });
});

// ---- B-DOC-013: Next sent, then nothing recognisable ----------------------------------------------------------------
const UNKNOWN_PAGES = [() => [h('div', {}, 'More information required')], () => [h('div', {}, 'Please continue'), h('button', {}, 'Continue')], () => [h('div', {}, 'Working on it')], () => [h('p', {}, 'Your organisation needs more information'), h('input', { type: 'text', 'aria-label': 'Phone' })]];
async function nextThenUnknown(url, page, options = {}) {
  const w = world(), fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
  const { main } = flowN(w, { after: { url, body: UNKNOWN_PAGES[page] } });
  const runner = { page: main, ctx: w.ctx, autoReconnect: g, auth: { cfg: { session_identifier_sha256: HASH }, vault: new Proxy({}, { get() { throw new Error('vault touched'); } }) }, isAuthenticated: w.ready };
  await autoSignIn(runner, { timeout: 3000, ...options });
  const reopened = await openGuard({ fs, c });
  return { w, runner, g, reopened };
}
test('B-DOC-013 | when Next was sent on the pinned ID and the owned popup then shows nothing the router recognises on a Netsmart or Microsoft sign-in page until the timeout, the outcome is identity_unresolved: watch-only, authPending, and still watch-only after a restart, so no further unattended attempt is made before a verified Home', async () => {
  await withVirtualTime(async () => {
    for (const [url, page] of product([NETSMART_URL.replace('/oauth2/x', '/signin/verify'), MICROSOFT_URL], [0, 1, 2, 3])) {
      const { w, runner, g, reopened } = await nextThenUnknown(url, page);
      const facts = JSON.stringify({ url, page, msg: runner.authMessage });
      assert.equal(deliveredNamed(w, 'Next').length, 1, facts);
      assert.equal(runner.authMessage, 'Saved-session routing stopped (identity_unresolved). No password was entered.', facts);
      assert.equal(runner.authPending, true);
      assert.equal(g.snapshot().person_needed, 'identity_unresolved');
      assert.equal(reopened.check('sign_in', { explicit: false })?.code, CODES.VERIFICATION, 'watch-only across a restart');
      assert.ok(!w.delivered.some(d => /fill|type/.test(d.name)));
    }
  });
});
// The same rule on the other Microsoft sign-in hosts that IDP_ORIGINS lists: DEFECT-AUTH-03 (c), which the invariant
// report could only argue, reproduced here. sessionOrigin() maps these hosts to null, so the pass ends as an ordinary
// retryable timeout and a later retry can reach Next again and send another prompt.
// DEFECT-AUTH-03 (Dec 3 2026): these hosts are EXTRA_SIGNIN_HOSTS entries whose identity_unresolved switch is off by
// default, because there is no evidence yet that this agency's sign-in shows them, and on a brief automatic hop
// (autologon) a watch-only stop would turn a retry into a wait for a person. With the shipped switches this stays pending.
const OTHER_HOSTS = ['https://login.live.com/verify', 'https://login.microsoft.com/verify', 'https://device.login.microsoftonline.com/x', 'https://autologon.microsoftazuread-sso.com/x'];
const HOST_ORIGIN = url => new URL(url).origin;
const switchedHosts = (effects, only = null) => Object.freeze(Object.fromEntries(Object.keys(EXTRA_SIGNIN_HOSTS).map(o => [o, Object.freeze({ popup_cleanup: (only === null || only === o) && effects.includes('popup_cleanup'), identity_unresolved: (only === null || only === o) && effects.includes('identity_unresolved') })])));
const UNRESOLVED = 'Saved-session routing stopped (identity_unresolved). No password was entered.', TIMED_OUT = 'Saved-session routing stopped (timeout). No password was entered.';
test('B-DOC-013 | OPEN DEFECT (default switches) | after Next, an unrecognised page on any listed Microsoft sign-in host (IDP_ORIGINS) also ends as identity_unresolved', { todo: 'DEFECT-AUTH-03' }, async () => {
  await withVirtualTime(async () => {
    for (const url of OTHER_HOSTS) {
      const { runner } = await nextThenUnknown(url, 0);
      assert.equal(runner.authMessage, UNRESOLVED, url);
    }
  });
});
test('B-DOC-013 DEFECT-AUTH-03 | TESTED with identity_unresolved switched on (off by default) | after Next, an unrecognised page on each extra Microsoft host ends as identity_unresolved: watch-only, authPending, still watch-only after a restart, nothing typed; with only one host switched on, only that host does; popup_cleanup alone changes nothing here', async () => {
  await withVirtualTime(async () => {
    for (const [url, page] of product(OTHER_HOSTS, [0, 1, 2, 3])) {
      const { w, runner, g, reopened } = await nextThenUnknown(url, page, { signinHosts: switchedHosts(['identity_unresolved']) });
      const facts = JSON.stringify({ url, page, msg: runner.authMessage });
      assert.equal(deliveredNamed(w, 'Next').length, 1, facts);
      assert.equal(runner.authMessage, UNRESOLVED, facts);
      assert.equal(runner.authPending, true, facts);
      assert.equal(g.snapshot().person_needed, 'identity_unresolved', facts);
      assert.equal(reopened.check('sign_in', { explicit: false })?.code, CODES.VERIFICATION, facts);
      assert.ok(!w.delivered.some(d => /fill|type/.test(d.name)), facts);
    }
    for (const [url, on] of product(OTHER_HOSTS, OTHER_HOSTS.map(HOST_ORIGIN))) {
      const { runner } = await nextThenUnknown(url, 0, { signinHosts: switchedHosts(['identity_unresolved'], on) });
      assert.equal(runner.authMessage, HOST_ORIGIN(url) === on ? UNRESOLVED : TIMED_OUT, JSON.stringify({ url, on }));
    }
    for (const url of OTHER_HOSTS) {
      const { runner } = await nextThenUnknown(url, 0, { signinHosts: switchedHosts(['popup_cleanup']) });
      assert.equal(runner.authMessage, TIMED_OUT, url);
    }
  });
});
// Guard: with the shipped switches every extra host keeps today's outcome (a retryable timeout, nothing pending), and no
// switch setting changes the outcome on the Netsmart and login.microsoftonline.com sign-in pages.
test('DEFECT-AUTH-03 guard | with the shipped switches, every unrecognised page on every extra Microsoft host ends exactly as before (retryable timeout, not pending, no person needed); on the Netsmart and login.microsoftonline.com pages every switch setting keeps identity_unresolved', async () => {
  await withVirtualTime(async () => {
    for (const [url, page] of product(OTHER_HOSTS, [0, 1, 2, 3])) {
      const { runner, g } = await nextThenUnknown(url, page);
      const facts = JSON.stringify({ url, page, msg: runner.authMessage });
      assert.equal(runner.authMessage, TIMED_OUT, facts);
      assert.equal(runner.authPending, false, facts);
      assert.equal(g.snapshot().person_needed, null, facts);
    }
    for (const [url, effects] of product([NETSMART_URL.replace('/oauth2/x', '/signin/verify'), MICROSOFT_URL], [[], ['popup_cleanup'], ['identity_unresolved'], ['popup_cleanup', 'identity_unresolved']])) {
      const { runner } = await nextThenUnknown(url, 0, { signinHosts: switchedHosts(effects) });
      assert.equal(runner.authMessage, UNRESOLVED, JSON.stringify({ url, effects }));
    }
  });
});
test('DEFECT-AUTH-03 pin (c) | with the shipped switches (identity_unresolved off for the extra hosts), after Next, an unrecognised page on login.live.com ends as a retryable timeout, not identity_unresolved; the guard is not watch-only, as before', async () => {
  await withVirtualTime(async () => {
    const { runner, g } = await nextThenUnknown(OTHER_HOSTS[0], 0);
    assert.equal(runner.authMessage, 'Saved-session routing stopped (timeout). No password was entered.');
    assert.equal(runner.authPending, false);
    assert.equal(g.snapshot().person_needed, null);
  });
});

// ---- B-DOC-032: Next only for the pinned identifier ---------------------------------------------------------------
// The code compares sha256(trim(lowercase(value))) with the pin (auth.mjs:639), so case and surrounding spaces are
// tolerated; the catalog's "exactly equal" is corrected to that.
const idValue = fc.oneof(fc.constantFrom(PINNED, ` ${PINNED} `, PINNED.toUpperCase(), '', '   ', PINNED + 'x', 'x' + PINNED, PINNED.slice(0, -1), PINNED.replace('999', '998'), 'someone000998@example.test', `${PINNED}\t`), fc.string({ maxLength: 30 }));
test('B-DOC-032 | the unattended route clicks Next on the Netsmart ID step exactly once when the box already holds the pinned identifier (ignoring case and surrounding spaces) and never otherwise; any other value, an empty box or a near miss stops with identifier_required; nothing is ever typed into the box', async () => {
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(idValue, async v => {
      const w = world();
      const { main } = flowN(w, { idValue: v });
      const out = await route(w, main);
      const match = v.trim().toLowerCase() === PINNED;
      assert.equal(deliveredNamed(w, 'Next').length, match ? 1 : 0, JSON.stringify(v));
      assert.equal(succeeded(out), match);
      if (!match) assert.equal(out.r.reason, 'identifier_required');
      assert.ok(![main, ...w.ctx.list].some(p => p.log.some(([k]) => k === 'fill' || k === 'type' || k === 'press')));
    }), { numRuns: runs(80), examples: [[PINNED], [' User000999@Example.TEST ']] });
  });
});

// ---- B-DOC-035: task-page bootstrap ---------------------------------------------------------------------------------
const CHALLENGE_POPUPS = {
  none: null, netsmartPassword: [NETSMART_URL, () => [h('input', { type: 'password' })]], netsmartMfa: [NETSMART_URL, () => [h('div', {}, 'Okta Verify ' + SECRET)]],
  otherId: [NETSMART_URL, () => netsmartIdBody('someone000998@example.test', null)], microsoftEmail: [MICROSOFT_URL, () => [h('input', { type: 'email' })]],
  picker: [MICROSOFT_URL, () => [h('div', {}, 'Pick an account ' + SECRET)]], unknown: [MICROSOFT_URL, () => [h('div', {}, SECRET)]],
};
test('B-DOC-035 | a task-page bootstrap meeting any surface (signed-in Home, the Enterprise login, the chooser, or a credential, verification, picker, other-ID or unknown popup at any step) never fills, types or presses anything, ends with a reason from the router\'s fixed vocabulary, and keeps page text out of its diagnostics', async () => {
  const REASONS = new Set([...Object.keys(REASON_STOP_CODES), 'authenticated']);
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('home', 'login', 'chooser'), fc.constantFrom(...Object.keys(CHALLENGE_POPUPS)), fc.boolean(), async (mainState, popupKind, popupAtStart) => {
      const w = world();
      const app = h('div', { id: 'app' }, h('span', {}, SECRET));
      const main = w.page(HOME, [app]);
      const openChallenge = () => { const c = CHALLENGE_POPUPS[popupKind]; if (c) main.openPopup(c[0], c[1]()); };
      if (mainState === 'home') w.home(main);
      else if (mainState === 'chooser') app.append(chooser(() => w.home(main)));
      else app.append(loginButton(() => { openChallenge(); app.childNodes = []; app.append(chooser(() => w.home(main))); }));
      if (popupAtStart) openChallenge();
      const { r } = await route(w, main, { propagate: true });
      assert.ok(REASONS.has(r.reason), r.reason);
      // A credential, verification, other-ID or picker popup that is present (or opened by Enterprise) stops the bootstrap
      // with exactly that challenge as the reason.
      const expected = { netsmartPassword: 'credentials_required', netsmartMfa: 'mfa_required', otherId: 'identifier_required', microsoftEmail: 'credentials_required', picker: 'account_prompt' }[popupKind];
      if (expected && (popupAtStart || mainState === 'login')) assert.equal(r.reason, expected, JSON.stringify({ mainState, popupKind, popupAtStart }));
      assert.ok(![main, ...w.ctx.list].some(p => p.log.some(([k]) => ['fill', 'type', 'press'].includes(k))));
      assert.ok(!JSON.stringify(r.diagnostics).includes(SECRET), 'diagnostics carry no page text');
    }), { numRuns: runs(100) });
  });
});
