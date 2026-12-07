// Bug properties of the report area's session handling in report.mjs: the session checkpoint (saveSession), session reuse over an
// existing page (restoreSessionOnly), and the read-only task page release (acquireTaskPage). Node only, fake pages and contexts:
// session.mjs's captureSession / sessionStorage / installSessionStorage run as shipped against them.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, product } from './prop.mjs';
import { Runner, ReportError, origin } from './report.mjs';

const HOME = `${origin}/#/home`, BANNER = 'AVPM | DIVI | Synthetic Provider';
// A fake page whose authentication can be switched per read (authAt(k) is the answer of the k-th authentication read).
function page({ url = HOME, authAt = () => true, storage = [['k', 'v']], evaluateThrows = false, closeWorks = true, edited = false, dialogs = 0, submits = [], discard = false } = {}) {
  const s = { authReads: 0, closed: false, actions: [] };
  const p = { s, on() {}, off() {}, isClosed: () => s.closed, url: () => url,
    close: async () => { s.actions.push('close'); if (closeWorks) s.closed = true; }, goto: async () => { s.actions.push('goto'); }, addInitScript: async () => {}, reload: async () => { s.actions.push('reload'); },
    evaluate: async (fn, arg) => { if (evaluateThrows) throw new Error('synthetic'); return { origin: new URL(url).origin, entries: storage }; },
    getByRole: (role, o = {}) => ({ isVisible: async () => o.name === 'Logout' ? (s.authReads++, authAt(s.authReads)) : o.name === 'Discard' ? discard : o.name === 'What can I help you find?', click: async () => s.actions.push('click') }),
    locator: sel => ({ count: async () => sel.includes('niam') ? 0 : sel.includes('nxSubmit') && !sel.includes('dialog') ? submits.length : sel.includes('dialog') ? dialogs : 0,
      innerText: async () => BANNER, evaluateAll: async (fn, arg) => sel.startsWith('input:visible') ? edited : submits, isVisible: async () => false }) };
  return p;
}
function runner(p, extra = []) {
  const r = new Runner('unused'), saves = [];
  const vault = { save: async (k, v) => { saves.push(v); }, exists: async () => false, load: async () => null };
  Object.assign(r, { page: p, ctx: { pages: () => [p, ...extra], storageState: async () => ({ cookies: [], origins: [] }), newPage: async () => null }, headless: true, auth: { cfg: { reuse_session: true }, vault, session: null } });
  return { r, saves };
}

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-221 B-HIST-021. The checkpoint is written only from a page that is authenticated both before and after the capture, only
// when the capture is complete, and not at all when it equals the last checkpoint; a sign-in redirect (auth lost at any read) or
// a failed read never overwrites the saved session.
test('B-DOC-221 B-HIST-021 | the saved session is replaced only by a complete capture taken between two successful authentication reads, and never rewritten unchanged', async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.constantFrom(HOME, `${origin}/#/login`, 'https://login.microsoftonline.com/x'), fc.integer({ min: 1, max: 2 }), async (before, after, evaluateThrows, url, times) => {
    const p = page({ url, authAt: k => k === 1 ? before : after, evaluateThrows }), { r, saves } = runner(p);
    const outs = [];
    for (let i = 0; i < times; i++) { p.s.authReads = 0; outs.push(await r.saveSession().then(v => v, e => 'threw')); }
    const pcnx = url.startsWith(origin), ok = pcnx && before && after && !evaluateThrows;
    assert.equal(saves.length, ok ? 1 : 0, JSON.stringify({ before, after, evaluateThrows, url, times, outs }));
    if (ok) { assert.deepEqual(outs, Array(times).fill(true)); assert.equal(r.authStats.session_unchanged ?? 0, times - 1); }
    else assert.ok(outs.every(o => o === false || o === 'threw'));
    if (!pcnx) assert.ok(outs.every(o => o === false));
  }), { examples: [[true, false, false, HOME, 1]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-219 (existing-page branch, no session identifier: the locked-Home reload and routing branch belongs to idle-session /
// auto-reconnect and is not covered here).
// whose Home proof is clean while canAdopt stays true; any busy / pending / invalid state refuses before reading the page.
test('B-DOC-219 | session reuse over an existing page adopts only a clean Home with no work arriving, and never routes', async () => {
  await fc.assert(fc.asyncProperty(fc.record({ cleanHome: fc.boolean(), dialogs: fc.nat(1), stopAt: fc.constantFrom(null, 1, 2), blocker: fc.constantFrom(null, 'busy', 'authPending', 'passwordSubmission', 'taskAuthInvalid'), identifier: fc.constant(false) }), async c => {
    const p = page({ url: c.cleanHome ? HOME : `${origin}/#/form/x`, dialogs: c.dialogs }), { r } = runner(p);
    let routed = 0, checks = 0, saidNo = false;
    r.bootstrapTaskSession = async () => { routed++; return { ready: true, popups: [] }; }; r.signIn = async () => { routed++; };
    if (c.identifier) r.auth.cfg.session_identifier_sha256 = 'synthetic';
    if (c.blocker) r[c.blocker] = c.blocker === 'taskAuthInvalid' ? { context: r.ctx, anchor: p } : true;
    const canAdopt = () => { checks++; const yes = c.stopAt === null || checks < c.stopAt; if (!yes) saidNo = true; return yes; };
    const out = await r.restoreSessionOnly(canAdopt).then(() => 'adopted', e => e.code);
    const clean = c.cleanHome && !c.dialogs;
    assert.equal(out, !c.blocker && clean && !saidNo ? 'adopted' : 'SESSION_REUSE_UNAVAILABLE', JSON.stringify(c));
    assert.equal(p.s.actions.filter(a => a !== 'reload').length, 0);
    if (!c.identifier || c.blocker) assert.equal(routed, 0, JSON.stringify(c));
    if (c.blocker) assert.equal(checks, 0);
    if (out === 'adopted') assert.ok(checks >= 1, 'adopted without asking whether work arrived after the Home proof');
  }), { examples: [[{ cleanHome: true, dialogs: 0, stopAt: 3, blocker: null, identifier: false }]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-018 B-HIST-019. A read-only task (a chart lookup) ends with its own page and popups closed, or is retained for review:
// an edited field (as reported by the in-page check, editedTaskField) or a popup still open preserves the page untouched
// (WORKER_REVIEW_REQUIRED); a page or popup whose close silently fails raises WORKER_CLEANUP_FAILED instead of reporting success.
test('B-HIST-018 B-HIST-019 | a read-only task closes everything it owns, or preserves it for review when edited, and never reports success with a page left open', async () => {
  for (const [edited, closeWorks, popupKind] of product([false, true], [true, false], ['none', 'closes', 'stuck'])) {
    const anchor = page(), task = page({ closeWorks, edited }), popup = popupKind === 'none' ? null : page({ closeWorks: popupKind === 'closes' });
    const { r } = runner(anchor); const pages = [anchor];
    r.ctx.newPage = async () => { pages.push(task); return task; }; r.ctx.pages = () => pages.filter(x => !x.isClosed());
    r.bootstrapTaskSession = async () => ({ ready: true, popups: popup ? [popup] : [], diagnostics: {} });
    const label = JSON.stringify({ edited, closeWorks, popupKind });
    const t = await r.acquireTaskPage({ readOnly: true });
    if (popup) { pages.push(popup); popup.s.closed = popupKind === 'closes' ? false : false; }
    const out = await t.release({ requiredHome: false }).then(() => 'ok', e => e.code);
    const openPopup = !!popup;
    const want = edited || openPopup ? 'WORKER_REVIEW_REQUIRED' : !closeWorks ? 'WORKER_CLEANUP_FAILED' : 'ok';
    assert.equal(out, want, label);
    if (want === 'WORKER_REVIEW_REQUIRED') assert.deepEqual(task.s.actions.filter(a => a === 'close'), [], label);
    if (want === 'ok') assert.equal(task.isClosed(), true, label);
    if (want === 'WORKER_CLEANUP_FAILED') assert.equal(task.isClosed(), false, label);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-194. Keyboard date entry against a model of PCNX's date widget on a virtual clock: the editor is initialised by a click,
// typed text shows in the box at once, but the widget's model takes the value only d ms after the blur (Tab); a later redraw shows
// the model, not the typed text. For every commit delay within the 300 ms the entry waits after Tab, and every initial value
// (blank, the requested date, another date), the model holds the requested dates when entry returns, and the pre-Process check
// after a redraw passes. (The 0.14.4 bug: fill() passed the immediate read while the model kept the old date.)
import { enterReportDates, verifyReportDates } from './report-dates.mjs';
import { reportById as byId, reports as allReports } from './catalog.mjs';
import { dateText } from './report.mjs';
function widgetPage(spec, initial, d) {
  let now = 0; const fields = new Map();
  const f = name => { if (!fields.has(name)) { const i0 = name === spec.start || name === spec.end ? initial : ''; fields.set(name, { dom: i0, model: i0, typed: null, init: false, commitAt: null }); } return fields.get(name); };
  const settle = x => { if (x.commitAt !== null && now >= x.commitAt) { x.model = x.typed; x.commitAt = null; } };
  return { fields, redraw: () => { for (const x of fields.values()) { settle(x); x.dom = x.model; } }, model: name => { const x = f(name); settle(x); return x.model; },
    waitForTimeout: async ms => { now += ms; },
    getByRole: (role, { name }) => ({ count: async () => 1, isVisible: async () => true,
      click: async () => { f(name).init = true; },
      press: async key => { const x = f(name); settle(x); if (!x.init) return; if (key === 'Backspace') { x.typed = ''; x.dom = ''; } if (key === 'Tab') x.commitAt = now + d; },
      pressSequentially: async (t, o) => { const x = f(name); if (!x.init) return; x.typed = t; x.dom = t; now += t.length * (o?.delay ?? 0); },
      inputValue: async () => { const x = f(name); settle(x); return x.dom; } }),
    locator: () => ({ filter: () => ({ locator: () => ({ innerText: async () => '' }) }) }) };
}
test('B-DOC-194 | keyboard entry leaves the widget model at the requested dates for every commit delay up to the post-blur wait, and the check after a redraw passes', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...allReports.filter(s => !s.date_bases)), fc.integer({ min: 0, max: 300 }), fc.constantFrom('', 'requested', '01/01/1999'), async (spec, d, init) => {
    const v = { report: spec.id, start_date: '2026-10-01', end_date: '2026-10-31' };
    const p = widgetPage(spec, init === 'requested' ? null : init, d);
    if (init === 'requested') { for (const [name, date] of [[spec.start, v.start_date], [spec.end, v.end_date]]) { p.model(name); const x = p.fields.get(name); x.dom = x.model = dateText(date); } }
    await enterReportDates(p, spec, v, { confirmation: { perform: f => f(), eligible: false }, dateText, mismatch: () => { throw new Error('mismatch'); } });
    for (const [name, date] of [[spec.start, v.start_date], [spec.end, v.end_date]]) assert.equal(p.model(name), dateText(date), JSON.stringify({ d, init, name }));
    p.redraw();
    await verifyReportDates(p, spec, v, { dateText, mismatch: () => { throw new Error('mismatch after redraw'); } });
  }), { examples: [[byId('progress-note-status'), 300, '01/01/1999']] });
});
