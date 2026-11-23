import './test-routing-exemption.mjs';
// 0.18.30: regressions for live 0.18.29 job e0289c2a (Check/EFT 2026-10-24..31): step (i) passed (nx_query, 11 entries), but the
// request body (JSON, 231 characters) referenced ONE same-form NX component that is not C: the control whose change event made the
// server refresh the check list (NX's dependent-list contract). 0.18.32 (Sol R4-1): the sibling must be bound STRUCTURALLY to a
// control this pass edited (its own <label id="label-<id with *>"> or an exact DOM id / ARIA token); the 0.18.30 initFormData-label
// and timing matches, the base_multi label link and the field_name link are removed, and these cases now assert that. Synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence, contractRecord } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const mask = id => id.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9'), star = id => id.replace(/\./g, '*');
const nxq = ls => ls.map(l => `${l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '')}=${l}`).join('&');
const labels = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
// NX ids in the live template "<form>,<FIELD_NAME>" (fictional).
const FORM = 'NXA1.23~4567890', C = `${FORM},CHCK_EFTLIST_SELECT`, BEGIN = `${FORM},BEGN_DATEFLD_ENTRYX`, END = `${FORM},ENDD_DATEFLD_ENTRYX`, MODE = `${FORM},MODE_RANGESL_SELECT`, AGENCY = `${FORM},PROV_AGENCYS_SELECT`;
const initRec = (over = {}) => contractRecord({ status: 'OK', resultData: { components: [
  { id: C, label: 'Check/EFT Number:' }, { id: BEGIN, label: 'Begin Date' }, { id: END, label: 'End Date' }, { id: MODE, label: 'All of Date Range?' }, { id: AGENCY, label: 'Provider(s)' }].map(c => ({ ...c, ...(over[c.id] ?? {}) })) } }, 1, { op: 'initFormData' });
const event = ({ at = 20, post = JSON.stringify({ k1: 'x', k2: AGENCY, value: '10/24/2026' }), requestAt = 11, text = nxq(labels), id = C } = {}) => contractRecord({ status: 'OK', components: [{ id, text }, { id: 'nxCmpOther00000000000000000000000002', text: 'SYNTHETIC OTHER COMPONENT TEXT' }] }, at, { post, requestAt });
const OPERATED = [{ role: 'mode', from: 2, to: 4, edited: true }, { role: 'date', from: 5, to: 7, edited: true }, { role: 'date', from: 8, to: 9, edited: true }, { role: 'provider', from: 10, to: 12, edited: true }];
const PICKER = { dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [], data: [] }, ancestors: ['AAA9AAAA9', '', '', ''], label: { id: `label-${star(C)}`, for: '', text: 'Check/EFT Number' } };
const index = (entries = [{ tokens: [`label-${star(AGENCY)}`], owner: 'op:3', label: true }]) => ({ entries: [{ tokens: [`label-${star(C)}`], owner: 'check', label: true }, ...entries], truncated: false });
const ev = (recs, over = {}) => componentListEvidence(recs, labels, { datesAt: 9.5, picker: PICKER, labels: ['Check/EFT Number'], operated: OPERATED, domIndex: index(), gaps: [], timedOut: 0, ...over });
const results = r => Object.fromEntries((r.correlation ?? r.correlation_diag).comparisons.map(x => [x.check, x.result]));
const noRaw = (x, what) => { const s = JSON.stringify(x); for (const id of [C, BEGIN, END, MODE, AGENCY, star(C), star(AGENCY)]) assert.ok(!s.includes(id), `${what}: never a raw component id`); };

test('0.18.30 / 0.18.32 sibling_event: the request names the edited control, bound by its own label id', async t => {
  await t.test('the provider picker\'s label id binds the sibling -> sibling_event (sibling_label, provider), C linked by label_attr', () => {
    const r = ev([initRec(), event()]);
    assert.deepEqual([r.ok, r.detail.correlation, r.detail.sibling_match, r.detail.sibling_role, r.detail.link], [true, 'sibling_event', 'sibling_label', 'provider', 'label_attr']);
    const c = r.correlation_diag; assert.deepEqual([c.sibling, c.sibling_refs, c.sibling_same_form, c.sibling_owners, c.init_match], [mask(AGENCY), 1, true, 1, 'exact']);
    assert.deepEqual([results(r).request_sibling_in_init, results(r).request_same_form, results(r).sibling_bound_to_operated, results(r).request_after_last_edit], ['pass', 'pass', 'pass', 'pass']); noRaw(r, 'evidence');
  });
  await t.test('an exact DOM id of the edited control binds it too (sibling_dom)', () => {
    const r = ev([initRec(), event()], { domIndex: index([{ tokens: [AGENCY], owner: 'op:3', label: false }]) });
    assert.deepEqual([r.ok, r.detail.sibling_match], [true, 'sibling_dom']);
  });
  for (const [name, recs, over, reason] of [
    ['the 0.18.30 live shape matched only by the sibling\'s initFormData label', [initRec(), event()], { domIndex: index([]) }, 'uncorrelated'],
    ['the request references an id not in initFormData', [initRec(), event({ post: JSON.stringify({ k1: `${FORM},NOTI_NINITXX_FIELDX` }) })], {}, 'uncorrelated'],
    ['the request references two operated siblings', [initRec(), event({ post: JSON.stringify({ k1: AGENCY, k2: END }) })], { domIndex: index([{ tokens: [`label-${star(AGENCY)}`], owner: 'op:3', label: true }, { tokens: [`label-${star(END)}`], owner: 'op:2', label: true }]) }, 'uncorrelated'],
    ['two after-dates handleComponentEvent responses', [initRec(), event(), contractRecord({ status: 'OK', components: [{ id: 'nxCmpOther00000000000000000000000002', text: 'X' }] }, 25, { post: '{}' })], {}, 'uncorrelated'],
    ['the sibling\'s label names it from two controls', [initRec(), event()], { domIndex: index([{ tokens: [`label-${star(AGENCY)}`], owner: 'op:3', label: true }, { tokens: [AGENCY], owner: 'op:1', label: false }]) }, 'uncorrelated'],
    ['the bound sibling is the Begin Date, edited before the provider, and the request issued then', [initRec(), event({ post: JSON.stringify({ k2: BEGIN }), requestAt: 6.5 })], { domIndex: index([{ tokens: [`label-${star(BEGIN)}`], owner: 'op:1', label: true }]) }, 'stale_request']]) {
    await t.test(`unknown: ${name} -> ${reason}`, () => { const r = ev(recs, over); assert.deepEqual([r.ok, r.reason], [false, reason]); noRaw(r, name); });
  }
  await t.test('uncorrelated still records every comparison, (iii) included (the whole picture in one run)', () => {
    const r = ev([initRec(), event()], { domIndex: index([]) }), x = results(r);
    assert.deepEqual([x.request_reference_vs_component, x.request_sibling_in_init, x.request_same_form, x.sibling_bound_to_operated, x.request_timing_single, x.label_attr_vs_component_id, x.label_vs_init_label, x.ancestor_id_vs_component_id, x.link_unique],
      ['fail', 'pass', 'pass', 'fail', 'pass', 'pass', 'pass', 'fail', 'pass']);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: r.reason, correlation: r.correlation } } } }).check_list.network.contract.correlation;
    assert.deepEqual([kept.sibling, kept.sibling_refs, kept.sibling_owners, kept.init_match, kept.comparisons.length], [mask(AGENCY), 1, 0, 'exact', r.correlation.comparisons.length]); noRaw(kept, 'report_failure');
  });
});

test('0.18.30 / 0.18.32 step (iii): only the check field\'s own id links', async t => {
  for (const [name, recs, picker] of [['C without a label id (initFormData label only)', [initRec(), event()], { ...PICKER, label: { id: '', for: '', text: 'Check/EFT Number' } }],
    ['C appears in initFormData only as suffixed pieces (0.18.30 base_multi)', [contractRecord({ resultData: { components: [{ id: `${C},LBL`, label: 'Check/EFT Number' }, { id: AGENCY }] } }, 1, { op: 'initFormData' }), event()], { ...PICKER, label: null }],
    ['the field name equals the normalized field label (0.18.30 field_name)', [contractRecord({ resultData: { components: [{ id: `${FORM},CHECK_EFT_NUMBER` }, { id: AGENCY }] } }, 1, { op: 'initFormData' }), event({ id: `${FORM},CHECK_EFT_NUMBER` })], { ...PICKER, label: null }]]) {
    await t.test(`unknown: ${name} -> picker_unconfirmed`, () => { const r = ev(recs, { picker }); assert.deepEqual([r.ok, r.reason], [false, 'picker_unconfirmed']); });
  }
});

const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 }, fileCheckFn = l => l.split(' - ')[0], CX = `${FORM},CHCK_EFTLIST_SELECT`;
const LIVE = { checks: labels, primeng: true, fileCheckFn, checkComponentId: CX, pickerIdMode: 'none', checkLabelId: `label-${star(CX)}`, contractRefs: [], contractSource: AGENCY, initIds: [AGENCY, 'd_start', 'd_end'] };
test('0.18.30 / 0.18.32 E2E: the live dependent-list exchange', async t => {
  await t.test('the provider picker\'s label id binds the request\'s event source: component_list, sibling_event (sibling_label, provider)', async t => {
    const f = await sharedFixture(t, { ...LIVE, providerLabelId: `label-${star(AGENCY)}` });
    const out = await exportBilling(f.r, req({ diagnose_list_source: true }), 'r30-sibling', () => {}, opt);
    const n = out.checks.list_evidence_detail.network, c = out.checks.list_source.correlation;
    assert.deepEqual([out.checks.list_evidence, out.file_count, n.correlation, n.sibling_match, n.sibling_role, n.link, c.sibling_refs, c.sibling_owners, c.dom.picker.id], ['component_list', 2, 'sibling_event', 'sibling_label', 'provider', 'label_attr', 1, 1, '']);
    noRaw(out, 'result'); await f.clean();
  });
  for (const [name, cfg, reasons] of [['the request references an id not in initFormData', { contractSource: `${FORM},NOTI_NINITXX_FIELDX`, providerLabelId: `label-${star(AGENCY)}` }, ['uncorrelated']],
    ['a second after-dates event for the component', { providerLabelId: `label-${star(AGENCY)}`, contractEcho: 300 }, ['later_update', 'uncorrelated']],
    ['an unbound sibling sent during the provider pick (0.18.30 timing)', {}, ['uncorrelated']],
    ['C without its field label id', { providerLabelId: `label-${star(AGENCY)}`, checkLabelId: undefined }, ['picker_unconfirmed']]]) {
    await t.test(`unknown: ${name} -> ${reasons.join(' / ')}, nothing processed`, async t => {
      const f = await sharedFixture(t, { ...LIVE, ...cfg }); let e;
      try { await exportBilling(f.r, req(), 'r30-negative', () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
      const k = e.report_failure.check_list.network.contract; assert.ok(reasons.includes(k.reason), k.reason); noRaw(e.report_failure, name); await f.clean();
    });
  }
});
