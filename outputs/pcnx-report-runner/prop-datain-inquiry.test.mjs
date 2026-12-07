// Datain bug property: Real Time inquiry date setup (inquiry.mjs setInquiryDates) against a synthetic page whose date-change
// requests succeed, fail, hang or reset the fields at random times, with or without unrelated traffic. Timing-based, so the
// committed run is small (20 schedules, a few seconds). Invented data only. Node-only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {fc} from './prop.mjs';
import {setInquiryDates} from './inquiry.mjs';

const a = '2026-07-01', z = '2026-07-31', WANT = ['07/01/2026', '07/31/2026'];
const timing = {settleMs: 25, pollMs: 5, timeoutMs: 200};
const relevantUrl = 'https://example.invalid/handleComponentEvent';
const behaviour = fc.oneof(
  fc.constant({kind: 'clean'}),
  fc.record({kind: fc.constant('finish'), d: fc.integer({min: 1, max: 90}), reset: fc.boolean()}),
  fc.record({kind: fc.constant('fail'), d: fc.integer({min: 1, max: 60})}),
  fc.record({kind: fc.constant('lateReset'), d: fc.integer({min: 1, max: 60})}),
  fc.constant({kind: 'hang'})
);
const BODIES = ['07/31/2026', '20260731', '2026-07-01', 'from=07/01/2026'];

function rig(plan, noise) {
  const p = new EventEmitter(), pending = new Set(), log = {overlap: false, timers: []};
  const later = (ms, fn) => log.timers.push(new Promise(res => setTimeout(() => { fn(); res(); }, ms)));
  const field = () => ({v: '', fills: 0, async fill(v) { if (pending.size) log.overlap = true; this.v = v; this.fills++; }, async press() {}, async inputValue() { return this.v; }});
  const start = field(), end = field();
  end.press = async () => {
    const b = plan[Math.min(end.fills, plan.length) - 1] ?? {kind: 'clean'};
    if (noise) p.emit('request', {url: () => 'https://example.invalid/background', postData: () => BODIES[0]});
    if (b.kind === 'clean') return;
    if (b.kind === 'lateReset') { later(b.d, () => { end.v = ''; }); return; }
    const q = {url: () => relevantUrl, postData: () => BODIES[(end.fills + b.kind.length) % BODIES.length]};
    pending.add(q); p.emit('request', q);
    if (b.kind === 'finish') later(b.d, () => { if (b.reset) end.v = ''; pending.delete(q); p.emit('requestfinished', q); });
    if (b.kind === 'fail') later(b.d, () => { pending.delete(q); p.emit('requestfailed', q); });
  };
  const traffic = noise ? setInterval(() => p.emit('request', {url: () => relevantUrl, postData: () => 'unrelated component'}), 4) : null;
  return {p, start, end, pending, log, stop: () => clearInterval(traffic)};
}

test('B-DOC-143 | for every schedule of date-change requests (finishing with or without a field reset, failing, hanging, or an asynchronous reset) with or without unrelated traffic, setInquiryDates either fails or returns with both fields holding the requested dates and no date request unresolved; it fills at most three times, never while an earlier date request is unresolved, stops after a hang, succeeds at once when nothing interferes, and leaves no listener', async () => {
  await fc.assert(fc.asyncProperty(fc.array(behaviour, {minLength: 1, maxLength: 3}), fc.boolean(), async (plan, noise) => {
    const R = rig(plan, noise);
    let ok, atReturn;
    try { await setInquiryDates(R.p, R.start, R.end, a, z, timing); ok = true; atReturn = {values: [R.start.v, R.end.v], pending: R.pending.size}; } catch (e) { ok = false; assert.match(e.message, /not retained/); }
    finally { R.stop(); }
    await Promise.all(R.log.timers);
    assert.ok(R.start.fills >= 1 && R.start.fills <= 3, `fills ${R.start.fills}`);
    assert.equal(R.log.overlap, false, 'filled while a date request was unresolved');
    if (ok) { assert.deepEqual(atReturn.values, WANT); assert.equal(atReturn.pending, 0); }
    const hang = plan.findIndex(b => b.kind === 'hang');
    if (hang >= 0 && hang < R.start.fills) { assert.equal(ok, false); assert.equal(R.start.fills, hang + 1); }
    if (plan[0].kind === 'clean' || (plan[0].kind === 'finish' && !plan[0].reset)) { assert.equal(ok, true, JSON.stringify(plan)); assert.equal(R.start.fills, 1); }
    for (const e of ['request', 'requestfinished', 'requestfailed']) assert.equal(R.p.listenerCount(e), 0);
  }), {numRuns: Number(process.env.PCNX_PROP_TIMED_RUNS ?? 20), examples: [[[{kind: 'finish', d: 70, reset: true}, {kind: 'clean'}], false], [[{kind: 'hang'}], true]]});
});
