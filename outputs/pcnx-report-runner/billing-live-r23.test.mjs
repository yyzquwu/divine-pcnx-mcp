import './test-routing-exemption.mjs';
// 0.18.23: regressions for live 0.18.22 job 6ce709f9 (Check/EFT 2026-10-24..31). (1) The hygiene Discard refused the pass's own edits
// (mode pick, dates, the opened check picker's internals) and left our own form open. (2) The single JSON list response carried the
// label's parts as separate fields, so network_total was not established. All data is synthetic: fictional check numbers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters } from './billing-export.mjs';

const TODAY = '2026-10-23';
const req = report => billingFilters({ report, start_date: '2026-07-01', end_date: '2026-10-22' }, TODAY);
const liveCheck = (i, b = `${200000000000000 + i}A`) => `${100000000000000 + i}/${b} - 10/${24 + (i % 8)}/2026`;
const foreign = async p => {
  // The reviewer's R2-1 interleaving: another party adds populated notes right before the pinned cleanup step.
  const loc = p.locator.bind(p); p.locator = (s, ...a) => { const l = loc(s, ...a); if (s.startsWith('[id="nxSubmitButton_')) { const eh = l.elementHandle.bind(l); l.elementHandle = async (...a) => { const h = await eh(...a), ev = h.evaluate.bind(h); h.evaluate = async (fn, arg) => { if (fn.name === 'pinnedDiscard') await p.evaluate(() => { const n = document.createElement('textarea'); n.value = 'UNSAVED SYNTHETIC FOREIGN WORK'; document.querySelector('main').appendChild(n); }); return ev(fn, arg); }; return h; }; } return l; };
};

test('0.18.23 the pass\'s own edits (mode, dates, agency, the opened check picker) are expected: a failed listing still discards our form', async t => {
  for (const [name, extra] of [['agency checklist', {}], ['agency dropdown', { providerDropdown: true }]]) await t.test(name, async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, listApi: false, liveInternals: true, ...extra }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'own-edits', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.form_hygiene, 'discarded', e.message); assert.match(e.message, /discarded with its own Discard and Home was verified/);
    // 0.18.24: a click now records the changes that did not count (here only our own widgets'), none counted.
    const ds = e.report_failure.discard_surface; assert.deepEqual([ds?.clicked, ds?.new_controls, ds?.edited_controls], [true, 0, 0]); assert.ok(ds.controls.every(c => c.own_widget && !c.counted)); assert.deepEqual([f.closed[0].discards, f.processed.length], [1, 0]); await f.clean();
  });
  await t.test('Sol R2-1 still holds beside our own edits: a textarea someone else inserted leaves the form open, with the value-free reason', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, listApi: false, liveInternals: true, pageHook: foreign }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'foreign-edit', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.form_hygiene, 'left_open');
    const ds = e.report_failure.discard_surface; assert.deepEqual([ds.refused, ds.unpinned, ds.new_controls, ds.edited_controls, ds.kinds], ['surface_changed', false, 1, 0, ['textarea']]); assert.deepEqual([f.closed[0].discards, f.processed.length], [0, 0]); await f.clean();
  });
});

// 0.18.27 (Sol R3-1): a list that is not the NX component-list contract never proves the total; the 0.18.23 components rule is a
// diagnostics-only classifier now.
test('0.18.23 a list response that carries the label\'s parts as separate fields is classified (components), and is not evidence (0.18.27)', async t => {
  await t.test('A and B<letter> each a full field value of exactly the label\'s item: classifier components, CHECK_LIST_INCOMPLETE (no contract)', async t => {
    const labels = [1, 2, 3].map(i => liveCheck(i, '200000000000000A'));
    const f = await sharedFixture(t, { checks: labels, primeng: true, apiShape: 'components', fileCheckFn: l => l.split(' - ')[0].split('/')[0] });
    let e; try { await exportBilling(f.r, req('check-eft'), 'components', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0);
    const n = e.report_failure.check_list.network; assert.deepEqual([n.classifier, n.candidates, n.contract.reason], [{ rule: 'components', operation: 'other', source: 'http' }, 1, 'no_source']); await f.clean();
  });
  await t.test('B delivered without its letter (no full-value match): coverage unknown, with the value-free response shape', async t => {
    const labels = [1, 2].map(i => liveCheck(i)), f = await sharedFixture(t, { checks: labels, primeng: true, apiShape: 'split_b' }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'split-b', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0);
    const n = e.report_failure.check_list.network;
    assert.deepEqual([n.json_responses, n.candidates, n.list_like], [1, 0, 1]);
    assert.deepEqual([n.shape[0].top, n.shape[0].keys, n.shape[0].arrays], ['object', ['data', 'id', 'key_1', 'key_2', 'key_3', 'key_4', 'key_5'], [{ path: 'data', length: 2 }]]); // 0.18.27 (Sol R3-6): unknown keys as key_<n>
    assert.deepEqual(n.shape[0].objects[0].first, [{ key: 'id', type: 'number', matches: null }, { key: 'key_1', type: 'string', matches: 'A' }, { key: 'key_2', type: 'string', matches: 'A' },
      { key: 'key_3', type: 'string', matches: null }, { key: 'key_4', type: 'string', matches: 'date' }, { key: 'key_5', type: 'number', matches: null }]);
    const text = JSON.stringify(e.report_failure); assert.ok(!/\d{6,}/.test(text), 'no identifier digits in the diagnostic'); await f.clean();
  });
});
