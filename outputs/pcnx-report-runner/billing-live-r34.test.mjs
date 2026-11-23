import './test-routing-exemption.mjs';
// 0.18.34: regressions for live 0.18.33 job 229e9b08 (Check/EFT 2026-10-24..31): uncorrelated at request_same_form (the masked
// form templates matched, the form tokens differed: the sibling is a sub-form token inside the same initFormData definition) with
// sibling_owners 0; the inventory showed no NX ids on the date inputs and two PCNX-managed hidden inputs changing with our edits. The
// same-form proof is initFormData membership ('same_definition'); the changed hidden state inputs (and their ancestors up to the NX-id
// carrier) are operated units, so a date-range composite named there binds the sibling ('hidden_state_attr'). 0.18.35 (Sol R5-2): that
// hidden-state route is diagnostic only ('would_bind', 'hidden_route'); it never binds, so its former positives are uncorrelated now.
// All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence, contractRecord } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const mask = id => id.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9'), star = id => id.replace(/\./g, '*');
const nxq = ls => ls.map(l => `${l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '')}=${l}`).join('&');
const labels = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
// C in the main form token, the sibling (the date-range composite) in a sub-form token of the same definition (fictional).
const C = 'NXA1.23~4567890,CHCK_EFTLIST_SELECT', S = 'NXQ7.11~3334445,DATE_RANGECMP_GROUPX', T = 'NXQ7.12~3334446,OTHR_SUBCOMP_FIELDX', X = 'NXZ9.99~9999999,NOTI_NINITXX_FIELDX';
const init = contractRecord({ status: 'OK', resultData: { components: [{ id: C }, { id: S }, { id: T }] } }, 1, { op: 'initFormData' });
const event = (ref = S) => contractRecord({ status: 'OK', components: [{ id: C, text: nxq(labels) }] }, 20, { post: JSON.stringify({ k1: 'x', value: ref, k2: 1 }), requestAt: 11 });
const OPERATED = [{ role: 'mode', from: 2, to: 4, edited: true }, { role: 'date', from: 5, to: 7, edited: true }, { role: 'date', from: 8, to: 9, edited: true }, { role: 'provider', from: 10, to: 12, edited: true }];
const PICKER = { dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [], data: [] }, ancestors: ['QmFzZTY0', '', '', ''], label: { id: `label-${star(C)}`, for: '', text: 'Check/EFT Number' } };
const CHECK = [{ tokens: [`label-${star(C)}`], attrs: ['id'], owner: 'check', role: 'label', label: true, n: 3 }];
// the hidden state input (n 50, surface index 7, changed in the End Date window op 2) naming S by its name, in the core index as 'other'
const HIDDEN = [{ tokens: [S], attrs: ['name'], owner: 'op:2', group: 7, role: 'hidden_input', n: 50 }];
const CORE_HIDDEN = [{ tokens: [S], attrs: ['name'], owner: 'other', role: 'other', label: false, n: 50 }];
const ev = ({ entries = CORE_HIDDEN, hidden = HIDDEN, ancestors = [], ref = S, operated = OPERATED } = {}) => componentListEvidence([init, event(ref)], labels, { datesAt: 9.5, picker: PICKER, labels: ['Check/EFT Number'], operated, domIndex: { entries: [...CHECK, ...entries], extras: [], hidden, ancestors, truncated: false, extras_truncated: false }, gaps: [], timedOut: 0 });
const results = r => Object.fromEntries((r.correlation ?? r.correlation_diag).comparisons.map(x => [x.check, x.result]));
const noRaw = (x, what) => { const s = JSON.stringify(x); for (const id of [C, S, T, X, star(C), star(S)]) assert.ok(!s.includes(id), `${what}: never a raw component id`); };

test('0.18.34 same definition and the hidden-state binding', async t => {
  await t.test('0.18.35: the composite named only by the changed hidden state input -> uncorrelated (the hidden route is diagnostic only; would_bind recorded)', () => {
    const r = ev();
    assert.deepEqual([r.ok, r.reason], [false, 'uncorrelated']);
    const c = r.correlation; assert.deepEqual([c.sibling_same_form, c.sibling_form_relation, results(r).request_same_form, c.form_template, c.sibling_form_template, c.hidden_binding, c.hidden_route, c.sibling_match], [false, 'same_definition', 'pass', 'AAA9', 'AAA9', { groups: 1, window_components: 1, outside: 0, would_bind: true }, 'diagnostic_only', null]); noRaw(r, 'evidence');
  });
  await t.test('0.18.35: the composite id on the hidden input\'s ancestor (hidden_parent) -> uncorrelated too (would_bind recorded)', () => {
    const r = ev({ entries: [{ tokens: [S], attrs: ['data-nx-id'], owner: 'other', role: 'other', label: false, n: 40 }], hidden: [{ tokens: ['x_state'], attrs: ['id'], owner: 'op:2', group: 7, role: 'hidden_input', n: 50 }, { tokens: [S], attrs: ['data-nx-id'], owner: 'op:2', group: 7, role: 'hidden_parent', n: 40 }] });
    assert.deepEqual([r.ok, r.reason, r.correlation.hidden_binding.would_bind], [false, 'uncorrelated', true]);
  });
  for (const [name, over, reason] of [
    ['the request names a component not in initFormData', { ref: X, hidden: [{ tokens: [X], attrs: ['name'], owner: 'op:2', group: 7, role: 'hidden_input', n: 50 }], entries: [] }, 'uncorrelated'],
    ['two hidden inputs both name the sibling', { hidden: [...HIDDEN, { tokens: [S], attrs: ['name'], owner: 'op:1', group: 8, role: 'hidden_input', n: 51 }], entries: [...CORE_HIDDEN, { tokens: [S], attrs: ['name'], owner: 'other', role: 'other', label: false, n: 51 }] }, 'uncorrelated'],
    ['two hidden inputs of the same window name different siblings', { hidden: [...HIDDEN, { tokens: [T], attrs: ['name'], owner: 'op:2', group: 8, role: 'hidden_input', n: 51 }] }, 'uncorrelated'],
    ['the sibling is also named outside the operated set', { entries: [...CORE_HIDDEN, { tokens: [S], attrs: ['data-nx-id'], owner: 'other', role: 'other', label: false, n: 99 }] }, 'uncorrelated'],
    ['the sibling is named only outside the operated set', { hidden: [], entries: [{ tokens: [S], attrs: ['data-nx-id'], owner: 'other', role: 'other', label: false, n: 99 }] }, 'uncorrelated'],
    ['the window\'s control did not edit the filter', { operated: OPERATED.map((o, i) => (i === 2 ? { ...o, edited: false } : o)) }, 'uncorrelated'],
    ['a hidden input names the sibling only as a substring', { hidden: [{ tokens: [`x-${S}`], attrs: ['name'], owner: 'op:2', group: 7, role: 'hidden_input', n: 50 }], entries: [] }, 'uncorrelated']]) {
    await t.test(`unknown: ${name} -> ${reason}`, () => { const r = ev(over); assert.deepEqual([r.ok, r.reason], [false, reason]); noRaw(r, name); });
  }
  await t.test('the hidden state inventory and the date ancestors, value-free and kept by the durable sanitizer', () => {
    const r = ev({ hidden: [{ tokens: ['x_state'], attrs: ['id'], owner: 'op:2', group: 7, role: 'hidden_input', n: 50 }], entries: [], ancestors: [{ tokens: ['nxCompositeRow1'], attrs: ['id'], owner: 'op:1', role: 'ancestor', n: 30 }] });
    assert.deepEqual([r.ok, r.reason], [false, 'uncorrelated']);
    const c = r.correlation; assert.deepEqual(c.hidden_state_inventory, [{ role: 'date', elements: 1, attrs: 1, nx: 0, items: [{ el: 'hidden_input', attr: 'id', value: 'A_AAAAA', nx: false, sibling: false, component: false }] }]);
    assert.ok(c.attribute_inventory.find(u => u.unit === 'date').items.some(x => x.el === 'ancestor' && x.value === 'AAAAAAAAAAAAAA9'));
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: r.reason, correlation: c } } } }).check_list.network.contract.correlation;
    assert.deepEqual([kept.hidden_state_inventory, kept.sibling_form_relation, kept.hidden_binding], [c.hidden_state_inventory, 'same_definition', { groups: 0, window_components: 0, outside: 0, would_bind: false }]); noRaw(kept, 'report_failure');
  });
});

const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 }, fileCheckFn = l => l.split(' - ')[0];
const LIVE = { checks: labels, primeng: true, fileCheckFn, checkComponentId: C, pickerIdMode: 'none', checkLabelId: `label-${star(C)}`, contractRefs: [], contractSource: S, initIds: [S, T, 'd_start', 'd_end'] };
test('0.18.34 E2E: the date-range composite carried by a PCNX-managed hidden input', async t => {
  // The fixture rewrites the composite's hidden state input when the check picker opens (the moment the 0.18.24 managed-input model
  // uses; an unapproved control holding a value at a form read fails verifyForm), so the change belongs to the provider edit window.
  await t.test('0.18.35: the composite id on the composite element, its hidden state input changed: uncorrelated (diagnostic only), nothing processed', async t => {
    const f = await sharedFixture(t, { ...LIVE, dateComposite: { id: S, on: 'parent' } }); let e;
    try { await exportBilling(f.r, req({ diagnose_list_source: true }), 'r34-composite', () => {}, opt); } catch (x) { e = x; }
    assert.deepEqual([e?.code, f.processed.length, e.form_hygiene], ['CHECK_LIST_INCOMPLETE', 0, 'discarded']);
    const c = e.report_failure.check_list.network.contract.correlation; assert.equal(e.report_failure.check_list.network.contract.reason, 'uncorrelated');
    assert.deepEqual([c.hidden_route, c.hidden_binding.would_bind, c.sibling_form_relation], ['diagnostic_only', true, 'same_definition']);
    assert.ok(c.hidden_state_inventory.some(g => g.role === 'provider' && g.items.some(x => x.sibling && x.el === 'hidden_parent'))); noRaw(e.report_failure, 'parent'); await f.clean();
  });
  await t.test('the composite id as the hidden input\'s own name inside the End Date calendar: the standard route binds it first (name_attr, date)', async t => {
    const f = await sharedFixture(t, { ...LIVE, dateComposite: { id: S, on: 'hidden' } });
    const out = await exportBilling(f.r, req({ diagnose_list_source: true }), 'r34-hidden-name', () => {}, opt);
    const n = out.checks.list_evidence_detail.network, c = out.checks.list_source.correlation;
    assert.deepEqual([out.checks.list_evidence, out.file_count, n.correlation, n.sibling_match, n.sibling_attr, n.sibling_role], ['component_list', 2, 'sibling_event', 'sibling_dom', 'name_attr', 'date']);
    assert.ok(c.hidden_state_inventory.some(g => g.items.some(x => x.sibling && x.el === 'hidden_input'))); noRaw(out, 'hidden'); await f.clean();
  });
  for (const [name, cfg] of [['the request names a component not in initFormData', { initIds: [T, 'd_start', 'd_end'] }], ['two hidden state inputs under the composite (two groups)', { dateComposite: { id: S, on: 'parent', second: T } }],
    ['the sibling is named only outside the operated set', { dateComposite: { id: S, on: 'outside' } }]]) {
    await t.test(`unknown: ${name} -> uncorrelated, nothing processed`, async t => {
      const f = await sharedFixture(t, { ...LIVE, dateComposite: { id: S, on: 'parent' }, ...cfg }); let e;
      try { await exportBilling(f.r, req(), 'r34-negative', () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
      assert.equal(e.report_failure.check_list.network.contract.reason, 'uncorrelated'); noRaw(e.report_failure, name); await f.clean();
    });
  }
});
