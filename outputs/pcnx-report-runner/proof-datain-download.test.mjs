// Datain invariants for download.mjs (watchDownload): which download is taken, cleanup of every listener, the timeout, and the
// diagnostics bound. A fake browser context and pages stand in for Playwright; the clock is node:test's mock setTimeout.
// Not covered here: saveAs and the .partial rename (Playwright and report.mjs), see invariants-datain.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {fc, exploreReplay, RUNS} from './prop.mjs';
import {watchDownload} from './download.mjs';
import {Emitter} from './proof-datain-support.mjs';

const TIMEOUT = 1000, MAX_PAGES = 3;

// One real watcher with a fake context. The instance also keeps the ground truth: which pages the watcher should follow
// (without a source: every page of the context, existing or announced by a 'page' event; with a source: the source page and
// the popups opened from followed pages) and the first download emitted on such a page while it was waiting.
function makeWatch(t, withSource) {
  t.mock.timers.reset(); t.mock.timers.enable({apis: ['setTimeout']});
  const ctx = new Emitter('ctx'), p0 = new Emitter('p0'), other = new Emitter('p1');
  const pages = [p0, other], follow = new Set(withSource ? [p0] : [p0, other]);
  ctx.pages = () => [p0, other];
  const w = watchDownload(ctx, TIMEOUT, withSource ? p0 : undefined);
  const s = {t, ctx, pages, follow, withSource, w, status: 'pending', value: null, error: null, expected: null, timedOut: false, disposed: false, n: 0};
  w.promise.then(v => { s.status = 'resolved'; s.value = v.id; }, e => { s.status = 'rejected'; s.error = e; });
  return s;
}
async function perform(s, a) {
  const [kind, i] = a.split(':'), page = s.pages[+i];
  if (kind === 'dl') { const id = `d${s.n++}`; if (s.follow.has(page) && s.expected === null && s.status === 'pending' && !s.disposed && !s.timedOut) s.expected = id; page.emit('download', {id}); }
  else if (kind === 'page') { const np = new Emitter(`p${s.pages.length}`); s.pages.push(np); if (!s.withSource) s.follow.add(np); s.ctx.emit('page', np); }
  else if (kind === 'popup') { const np = new Emitter(`p${s.pages.length}`); s.pages.push(np); if (s.withSource && s.follow.has(page)) s.follow.add(np); page.emit('popup', np); }
  else if (kind === 'net') { s.ctx.emit('response', {status: () => 200, headers: () => ({'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment'})}); s.ctx.emit('requestfailed', {failure: () => ({errorText: 'net::ERR_ABORTED x'})}); }
  else if (kind === 'clock') { if (s.status === 'pending' && !s.disposed && s.expected === null) s.timedOut = true; s.t.mock.timers.tick(TIMEOUT); }
  else if (kind === 'dispose') { s.disposed = true; s.w.dispose(); }
  await tick();
}
const observe = s => ({status: s.status, value: s.value, expected: s.expected, timedOut: s.timedOut, disposed: s.disposed, pages: s.pages.length,
  follow: s.pages.map(p => s.follow.has(p)), listeners: s.ctx.count() + s.pages.reduce((n, p) => n + p.count(), 0),
  error: s.error && {name: s.error.name, diag: Array.isArray(s.error.download_diagnostics) ? s.error.download_diagnostics.length : -1}});
const actions = o => [...Array.from({length: o.pages}, (_, i) => `dl:${i}`), ...(o.pages < MAX_PAGES + 2 ? ['page:0', ...Array.from({length: o.pages}, (_, i) => `popup:${i}`)] : []), 'net:0', 'clock:0', 'dispose:0'];
const invariant = o => {
  if (o.status === 'resolved' && o.value !== o.expected) return `resolved with ${o.value}, expected ${o.expected}`;
  if (o.status === 'rejected' && !(o.timedOut && o.expected === null && o.error.name === 'TimeoutError' && o.error.diag >= 0 && o.error.diag <= 20)) return 'rejected without a timeout';
  if (o.status === 'pending' && !o.disposed && (o.expected !== null || o.timedOut)) return 'still pending after a followed download or the timeout';
  if ((o.status !== 'pending' || o.disposed) && o.listeners !== 0) return `${o.listeners} listeners left after settling or dispose`;
  if (o.status === 'pending' && !o.disposed && o.listeners === 0) return 'waiting with no listener';
  return true;
};

// Bound: every action sequence of length <= 6 over {download on page i, new context page, popup from page i, network response
// + failure, clock reaches the timeout, dispose}, starting from a context with two existing pages, with and without a source page.
test('INV-DATAIN-80 | PROVED-BOUNDED | the download watcher settles once, with the first download of a followed page or a TimeoutError at the deadline, and leaves no listener on the context or any page once settled or disposed', async t => {
  for (const withSource of [false, true]) {
    const r = await exploreReplay({make: () => makeWatch(t, withSource), perform, observe, actions, invariant, maxDepth: 6, maxStates: 200000});
    assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
    assert.ok(r.complete && r.states > 50, JSON.stringify(r));
    t.diagnostic(`source=${withSource}: ${r.states} states, ${r.transitions} transitions, depth ${r.depth}, closed ${r.closed}`);
  }
});

// Argument (download.mjs:11, 13): an entry is pushed only while network.length < 20. Cross-check with up to 200 events.
test('INV-DATAIN-81 | PROVED-BY-ARGUMENT | timeout diagnostics hold at most 20 network entries and only status, MIME type, an attachment flag or a net:: error code', async t => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('ok', 'html', 'fail', 'weird'), {maxLength: 200}), async evs => {
    const s = makeWatch(t, false);
    for (const e of evs) {
      if (e === 'fail' || e === 'weird') s.ctx.emit('requestfailed', {failure: () => (e === 'fail' ? {errorText: 'net::ERR_FAILED https://example.invalid/?patient=000999'} : null)});
      else s.ctx.emit('response', {status: () => 200, headers: () => (e === 'html' ? {'content-type': 'text/html'} : {'content-type': 'text/csv;x', 'content-disposition': 'attachment; filename="Sample,Ana.csv"'})});
    }
    t.mock.timers.tick(TIMEOUT); await tick();
    assert.equal(s.status, 'rejected');
    const d = s.error.download_diagnostics;
    assert.equal(d.length, Math.min(20, evs.length));
    for (const x of d) assert.ok(Object.keys(x).every(k => ['status', 'mime', 'attachment', 'failure'].includes(k)) && (x.failure === undefined || /^(net::[A-Z_]+|request_failed)$/.test(x.failure)), JSON.stringify(x));
    assert.doesNotMatch(JSON.stringify(d), /000999|Sample/);
  }), {numRuns: RUNS > 200 ? RUNS : 60});
});
