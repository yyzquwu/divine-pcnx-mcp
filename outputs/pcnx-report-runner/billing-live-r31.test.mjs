import './test-routing-exemption.mjs';
// 0.18.31: regressions for live 0.18.30 job 534bdaa2 (Check/EFT 2026-10-24..31): steps (i) and (ii) passed (nx_query, 11 entries;
// sibling_event by timing from the provider picker), but (iii) failed: the field's <label> element id is "label-" + C with '.' written
// '*' (NX avoids '.' in DOM ids), and the comparison was literal. 0.18.32 (Sol R4-2): only that one transform (strip exactly 'label-',
// '*' read as '.') is applied, never containment, another prefix, case folding or a suffix collapse; the sibling is bound by DOM.
// All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence, contractRecord } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const mask = id => id.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9');
const nxq = ls => ls.map(l => `${l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '')}=${l}`).join('&');
const labels = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
// The live templates: C "AAA9.99~9999999,AAAA_AAAAAAA_AAAAAA", its label id "AAAAA-AAA9*99~9999999,AAAA_AAAAAAA_AAAAAA" (fictional values).
const FORM = 'NXA1.23~4567890', C = `${FORM},CHCK_EFTLIST_SELECT`, AGENCY = `${FORM},PROV_AGENCYS_SELECT`, BEGIN = `${FORM},BEGN_DATEFLD_ENTRYX`;
const star = id => id.replace(/\./g, '*'), LABEL_ID = `label-${star(C)}`;
const init = contractRecord({ status: 'OK', resultData: { components: [{ id: AGENCY, label: 'SYNTHETIC OTHER LABEL' }, { id: BEGIN, label: 'Begin Date' }] } }, 1, { op: 'initFormData' });
const event = ({ at = 20, id = C } = {}) => contractRecord({ status: 'OK', components: [{ id, text: nxq(labels) }, { id: 'nxCmpOther00000000000000000000000002', text: 'SYNTHETIC OTHER COMPONENT TEXT' }] }, at, { post: JSON.stringify({ k1: AGENCY, value: 'x' }), requestAt: 11 });
const OPERATED = [{ role: 'mode', from: 2, to: 4, edited: true }, { role: 'date', from: 5, to: 7, edited: true }, { role: 'date', from: 8, to: 9, edited: true }, { role: 'provider', from: 10, to: 12, edited: true }];
const picker = (over = {}) => ({ dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [], data: [] }, ancestors: ['QmFzZTY0TGlrZUlk', '', '', ''], label: { id: LABEL_ID, for: '', text: 'Check/EFT Number' }, ...over });
// 0.18.32: the form's DOM index: the check picker's own tokens, its field label, and the provider picker's own label id (op 3).
const indexOf = pk => ({ entries: [{ tokens: [pk.dd?.id, ...(pk.dd?.aria ?? []).map(([, v]) => v)].filter(Boolean), owner: 'check', label: false }, ...(pk.label ? [{ tokens: [pk.label.id, pk.label.for].filter(Boolean), owner: 'check', label: true }] : []), ...(pk.ancestors ?? []).filter(Boolean).map(a => ({ tokens: [a], owner: 'other', label: false })), { tokens: [`label-${star(AGENCY)}`], owner: 'op:3', label: true }], truncated: false });
const ev = (recs, over = {}) => { const pk = over.picker ?? picker(); return componentListEvidence(recs, labels, { datesAt: 9.5, picker: pk, labels: ['Check/EFT Number'], operated: OPERATED, domIndex: indexOf(pk), gaps: [], timedOut: 0, ...over }); };
const results = r => Object.fromEntries((r.correlation ?? r.correlation_diag).comparisons.map(x => [x.check, x.result]));
const noRaw = (x, what) => { const s = JSON.stringify(x); for (const id of [C, star(C), AGENCY, BEGIN]) assert.ok(!s.includes(id), `${what}: never a raw component id`); };

// 0.18.32 (Sol R4-2): one documented transform only (strip exactly "label-", read '*' as '.'); no other prefix, no case folding, no
// suffix collapse, no containment; an ancestor never links.
test('0.18.31 / 0.18.32 the structural link: "label-" and \'*\' only', async t => {
  await t.test('the live shape: <label id="label-<C with *>">, the provider picker bound by its label id -> component_list, link label_attr', () => {
    const r = ev([init, event()]);
    assert.deepEqual([r.ok, r.detail.correlation, r.detail.sibling_match, r.detail.sibling_role, r.detail.link, r.detail.link_normalization], [true, 'sibling_event', 'sibling_label', 'provider', 'label_attr', 'normalized']);
    assert.deepEqual(r.correlation_diag.link_normalization, { kind: 'normalized', prefix_stripped: true, star_mapped: true });
    assert.deepEqual([r.correlation_diag.dom.label.id, results(r).label_attr_vs_component_id, results(r).dom_label_text_vs_field_label, results(r).link_unique], ['AAAAA-AAA9*99~9999999,AAAA_AAAAAAA_AAAAAA', 'pass', 'pass', 'pass']); noRaw(r, 'evidence');
  });
  await t.test('the label text differs: the id alone still links (the text is corroboration only)', () => {
    const r = ev([init, event()], { picker: picker({ label: { id: LABEL_ID, for: '', text: 'SYNTHETIC OTHER TEXT' } }) });
    assert.deepEqual([r.ok, r.detail.link, results(r).dom_label_text_vs_field_label], [true, 'label_attr', 'fail']);
  });
  await t.test('the for attribute with the star map, the picker id with the star map: linked', () => {
    const viaFor = ev([init, event()], { picker: picker({ label: { id: '', for: star(C), text: 'x' } }) });
    assert.deepEqual([viaFor.ok, viaFor.detail.link, viaFor.correlation_diag.link_normalization.prefix_stripped], [true, 'label_attr', false]);
    const dd = ev([init, event()], { picker: picker({ label: null, dd: { id: star(C), name: '', aria: [], data: [] } }) });
    assert.deepEqual([dd.ok, dd.detail.link, dd.detail.link_normalization], [true, 'dom_id', 'normalized']);
    const exact = ev([init, event()], { picker: picker({ label: null, dd: { id: C, name: '', aria: [], data: [] } }) });
    assert.deepEqual([exact.ok, exact.detail.link_normalization, exact.correlation_diag.link_normalization.kind], [true, undefined, 'literal']);
  });
  for (const [name, pk] of [['a case-folded label id (0.18.31 case_folded)', picker({ label: { id: `LABEL-${star(C).toLowerCase()}`, for: '', text: 'x' } })], ['a suffix on the label id (0.18.31 suffix_ignored)', picker({ label: { id: `label-${star(C)},LBL`, for: '', text: 'x' } })],
    ['another prefix than "label-" (0.18.31 field-)', picker({ label: null, ancestors: ['', `field-${star(C)}`] })], ['C contained in a longer id (0.18.31 literal containment)', picker({ label: { id: `lbl_${C}`, for: '', text: 'x' } })],
    ['a label id for a different component (Begin Date)', picker({ label: { id: `label-${star(BEGIN)}`, for: '', text: 'Check/EFT Number' } })], ['a label id one character longer than C', picker({ label: { id: `label-${star(C)}X`, for: '', text: 'Check/EFT Number' } })],
    ['another form', picker({ label: { id: `label-${star(C).replace('4567890', '4567891')}`, for: '', text: 'Check/EFT Number' } })]]) {
    await t.test(`unknown: ${name} -> picker_unconfirmed`, () => {
      const r = ev([init, event()], { picker: pk }); assert.deepEqual([r.ok, r.reason, r.correlation.link_normalization], [false, 'picker_unconfirmed', null]);
      const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: r.reason, correlation: r.correlation } } } }).check_list.network.contract.correlation;
      if (pk.label) assert.equal(kept.dom.label.id, mask(pk.label.id)); noRaw(kept, name);
    });
  }
  await t.test('the id link does not replace (ii): two after-dates responses stay uncorrelated', () => {
    const r = ev([init, event(), contractRecord({ status: 'OK', components: [{ id: 'nxCmpOther00000000000000000000000002', text: 'X' }] }, 25, { post: '{}' })]);
    assert.deepEqual([r.ok, r.reason, results(r).label_attr_vs_component_id], [false, 'uncorrelated', 'pass']);
  });
});

const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 }, fileCheckFn = l => l.split(' - ')[0];
const LIVE = { checks: labels, primeng: true, fileCheckFn, checkComponentId: C, pickerIdMode: 'none', contractRefs: [], contractSource: AGENCY, initIds: ['d_start', 'd_end', AGENCY], checkLabelId: LABEL_ID, providerLabelId: `label-${star(AGENCY)}` };
test('0.18.31 / 0.18.32 E2E: the live label ids', async t => {
  for (const [name, cfg] of [['<label id="label-<C with *>">Check/EFT Number</label>, the provider picker\'s label id', {}], ['the same ids, the check label text differs', { checkLabelText: 'Check Number' }]]) {
    await t.test(`${name}: component_list, sibling_event (sibling_label, provider), link label_attr (normalized)`, async t => {
      const f = await sharedFixture(t, { ...LIVE, ...cfg });
      const out = await exportBilling(f.r, req({ diagnose_list_source: true }), 'r31-label-id', () => {}, opt);
      const n = out.checks.list_evidence_detail.network, c = out.checks.list_source.correlation;
      assert.deepEqual([out.checks.list_evidence, out.file_count, n.correlation, n.sibling_match, n.sibling_role, n.link, n.link_normalization, c.dom.picker.id, c.dom.label.id], ['component_list', 2, 'sibling_event', 'sibling_label', 'provider', 'label_attr', 'normalized', '', mask(LABEL_ID)]);
      assert.deepEqual(c.link_normalization, { kind: 'normalized', prefix_stripped: true, star_mapped: true }); noRaw(out, name); await f.clean();
    });
  }
  await t.test('unknown: the check label id names a different component -> picker_unconfirmed, nothing processed', async t => {
    const f = await sharedFixture(t, { ...LIVE, checkLabelId: `label-${star(BEGIN)}` }); let e;
    try { await exportBilling(f.r, req(), 'r31-negative', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
    const k = e.report_failure.check_list.network.contract; assert.equal(k.reason, 'picker_unconfirmed'); noRaw(e.report_failure, 'report_failure'); await f.clean();
  });
});
