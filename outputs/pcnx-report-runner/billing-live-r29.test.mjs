import './test-routing-exemption.mjs';
// 0.18.29: regressions for live 0.18.28 job b7dc6865 (Check/EFT): the component text is the NX query-string-like list
// "<code>=<label>&<code>=<label>&..." (11 entries, the code being the label's identifier part, one entry with a raw '#'), the live
// picker carries no id / name / ARIA / data attributes, and the request body of the exchange was not captured. The exact NX list
// parse, the request-body facts with a URL / timing fallback, and the mandatory initFormData label link. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture, CHECK_COMPONENT_ID } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence, parseNxList, contractRecord } from './billing-export.mjs';

const ID = CHECK_COMPONENT_ID, MASKED = ID.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9');
const code = l => l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '');
const nxq = ls => ls.map(l => `${code(l)}=${l}`).join('&');
// The live shape: ten "A/B<letter> - MM/DD/YYYY" labels and one "AAAA AAA#999999 - date" entry (fictional values).
const real = Array.from({ length: 10 }, (_, i) => `100000000000000/${200000000000001 + i}A - 10/${String(20 + (i % 9)).padStart(2, '0')}/2026`);
const hash = 'VOID CHK#123456 - 10/24/2026', live = [...real, hash];
const noId = (x, what) => assert.ok(!JSON.stringify(x).includes(ID), `${what}: never the raw component id`);

test('0.18.29 the exact NX list parse (code=label&...)', async t => {
  await t.test('the live format: 10 real entries and the \'#\' entry parse into exactly the rendered labels', () => {
    const r = parseNxList(nxq(live), live);
    assert.deepEqual([r.ok, r.decoding, r.entries, r.malformed, r.code_mismatches, r.percent_decoded, r.separator_template, r.pair_template], [true, 'raw', 11, 0, 0, false, '&', '=']);
    assert.ok(nxq(live).startsWith('100000000000000/200000000000001A=100000000000000/200000000000001A - 10/20/2026&'));
  });
  await t.test('a rendered placeholder entry is allowed once (its code unconstrained); unrendered it is an extra entry', () => {
    const withPh = ['Select', ...real.slice(0, 2)];
    assert.deepEqual((({ ok, placeholders_in_source, real_entries }) => [ok, placeholders_in_source, real_entries])(parseNxList(`0=Select&${nxq(real.slice(0, 2))}`, withPh)), [true, 1, 2]);
    assert.equal(parseNxList(`0=Select&${nxq(real.slice(0, 2))}`, real.slice(0, 2)).reason, 'entry_mismatch');
    assert.equal(parseNxList(`0=Select&0=Select&${nxq(real.slice(0, 2))}`, withPh).reason, 'entry_mismatch');
  });
  await t.test('%XX sequences are decoded once and recorded', () => {
    const r = parseNxList(nxq(live).replaceAll('#', '%23'), live); assert.deepEqual([r.ok, r.percent_decoded], [true, true]);
  });
  for (const [name, raw, reason] of [
    ['a missing entry', nxq(live.slice(1)), 'entry_mismatch'],
    ['a duplicated entry', nxq([...live, live[3]]), 'entry_mismatch'],
    ['an extra entry (not rendered)', nxq([...live, '100000000000000/299999999999999A - 10/25/2026']), 'entry_mismatch'],
    ['a label that does not equal its code', nxq(live).replace(`${code(real[2])}=`, `${code(real[3])}=`), 'code_mismatch'],
    ['an entry without \'=\'', nxq(live).replace(`${code(real[4])}=`, `${code(real[4])}:`), 'malformed_entry'],
    ['an empty entry (trailing separator)', nxq(live) + '&', 'malformed_entry'],
    ['the old U+0001 encoding', real.map((l, i) => `K${i}\u0001${l}`).join('\u0001'), 'malformed_entry'],
    ['an empty field', '  ', 'no_entries'],
    ['HTML-escaped separators (the readings disagree)', nxq(live).replaceAll('&', '&amp;'), 'decoding_conflict']]) {
    await t.test(`unknown: ${name} -> ${reason}`, () => { const r = parseNxList(raw, live); assert.deepEqual([r.ok, r.reason, r.format], [false, reason, 'nx_query']); });
  }
});

const labelled = (fields = { label: 'Check/EFT Number:' }, id = ID) => contractRecord({ status: 'OK', resultData: { components: [{ id, ...fields }, { id: 'd_start', label: 'Start Date' }] } }, 1, { op: 'initFormData' });
const event = (text, { at = 20, id = ID, post = '', url = '/avatarnx-services/web/server/handleComponentEvent' } = {}) => contractRecord({ status: 'OK', components: [{ id, text }, { id: 'nxCmpOther00000000000000000000000002', text: 'SYNTHETIC OTHER COMPONENT TEXT' }] }, at, { post, url, ct: post ? 'application/json' : '' });
const BARE = { dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [], data: [] }, ancestors: ['', ''] };
const LABELLED = { ...BARE, label: { id: `label-${ID}`, for: '', text: 'Check/EFT Number' } };
const ev = (recs, over = {}) => componentListEvidence(recs, live, { datesAt: 10, picker: LABELLED, labels: ['Check/EFT Number'], gaps: [], timedOut: 0, ...over });
const results = r => Object.fromEntries((r.correlation ?? r.correlation_diag).comparisons.map(x => [x.check, x.result]));

// 0.18.32 (Sol R4-1 / R4-2): the 0.18.29 URL / timing fallbacks and the initFormData label link are removed; a captured request body
// naming C as a typed value and an exact (or "label-" / '*') DOM id are required. These cases now assert the refusals.
test('0.18.29 / 0.18.32 request facts and the link', async t => {
  for (const [name, recs, over, reason] of [
    ['no request body, C in the URL query (0.18.29 url)', [labelled(), event(nxq(live), { url: `/avatarnx-services/web/server/handleComponentEvent?componentId=${encodeURIComponent(ID)}` })], {}, 'no_request_body'],
    ['no request body, the only after-dates response (0.18.29 timing)', [labelled(), event(nxq(live))], {}, 'no_request_body'],
    ['the initFormData label alone (0.18.29 label)', [labelled(), event(nxq(live), { post: JSON.stringify({ componentId: ID }) })], { picker: BARE }, 'picker_unconfirmed'],
    ['the DOM label text alone', [labelled({ caption: 'Check / EFT  No.' }), event(nxq(live), { post: JSON.stringify({ componentId: ID }) })], { labels: [], picker: { ...BARE, label: { id: '', for: '', text: 'Check / EFT No.:' } } }, 'picker_unconfirmed'],
    ['a response id with a suffix (0.18.29 base match)', [contractRecord({ resultData: { components: [{ id: 'NXA1.23~4567890,CHCK_NUMBERS_SELECT', label: 'Check/EFT Number' }] } }, 1, { op: 'initFormData' }), event(nxq(live), { id: 'NXA1.23~4567890,CHCK_NUMBERS_SELECT,LIST', post: JSON.stringify({ componentId: 'NXA1.23~4567890,CHCK_NUMBERS_SELECT' }) })], { picker: { ...BARE, label: { id: 'label-NXA1*23~4567890,CHCK_NUMBERS_SELECT', for: '', text: 'Check/EFT Number' } } }, 'uncorrelated']]) {
    await t.test(`unknown: ${name} -> ${reason}`, () => { const r = ev(recs, over); assert.deepEqual([r.ok, r.reason], [false, reason]); noId(r, name); });
  }
  await t.test('JSON and form-encoded bodies naming C correlate by component; the field label id links (label_attr)', () => {
    const r = ev([labelled(), event(nxq(live), { post: JSON.stringify({ componentId: ID }) })]);
    assert.deepEqual([r.ok, r.detail.correlation, r.detail.link, r.correlation_diag.request.has_post_data, results(r).request_body_captured], [true, 'component', 'label_attr', true, 'pass']);
    const form = contractRecord({ status: 'OK', components: [{ id: ID, text: nxq(live) }] }, 20, { post: `componentId=${encodeURIComponent(ID)}&eventType=change`, ct: 'application/x-www-form-urlencoded' });
    const f = ev([labelled(), form]); assert.deepEqual([f.detail.correlation, f.correlation_diag.request.content, f.correlation_diag.request.body_format], ['component', 'form', 'form']);
  });
  await t.test('the DOM label element\'s for attribute naming C exactly links (label_attr)', () => {
    const r = ev([labelled({ label: 'SYNTHETIC FIELD LABEL' }), event(nxq(live), { post: JSON.stringify({ componentId: ID }) })], { picker: { ...BARE, label: { id: '', for: ID, text: 'Something' } } });
    assert.deepEqual([r.ok, r.detail.link], [true, 'label_attr']);
  });
});

const checks = [real[0], real[1], hash];
const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-19', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 }, fileCheckFn = l => l.split(' - ')[0];
test('0.18.29 / 0.18.32 E2E: the live list format, no picker attributes, the field label id', async t => {
  for (const [body, correlation] of [['json', 'component'], ['form', 'component']]) {
    // The '#' entry is part of the proven list; its label has no A/B identifier, so (unchanged since 0.18.19) it is never run and the
    // job ends REPORT_MISMATCH with the two real checks exported and one label for review.
    await t.test(`request body ${body}: component_list (correlation ${correlation}, link label_attr)`, async t => {
      const f = await sharedFixture(t, { checks, primeng: true, fileCheckFn, pickerIdMode: 'none', checkLabelId: `label-${ID}`, contractBody: body }); let L = null, e;
      try { await exportBilling(f.r, req({ diagnose_list_source: true }), `r29-${body}`, () => {}, { ...opt, onListing: c => { L = c; } }); } catch (x) { e = x; }
      assert.deepEqual([e?.code, e.partial.list_evidence, e.partial.review_counts.exported, e.partial.review_counts.label_not_run, f.processed.length], ['REPORT_MISMATCH', 'component_list', 2, 1, 2]);
      const n = L.list_evidence_detail.network, c = L.list_source.correlation;
      assert.deepEqual([L.list_evidence, n.correlation, n.link, L.list_source.entries, L.list_source.format], ['component_list', correlation, 'label_attr', 3, 'nx_query']);
      assert.deepEqual([c.dom.picker.id, c.request.has_post_data], ['', true]); noId(L, body); noId(e.partial, body); await f.clean();
    });
  }
  for (const body of ['none', 'url']) {
    await t.test(`request body ${body} (0.18.29 timing / url): no_request_body, nothing processed`, async t => {
      const f = await sharedFixture(t, { checks, primeng: true, fileCheckFn, pickerIdMode: 'none', checkLabelId: `label-${ID}`, contractBody: body }); let e;
      try { await exportBilling(f.r, req(), `r29-${body}`, () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.report_failure.check_list.network.contract.reason, 'no_request_body'); assert.equal(f.processed.length, 0); await f.clean();
    });
  }
  for (const [name, over, reason] of [['a missing entry', { embedDrop: [real[1]] }, 'entry_mismatch'], ['a duplicated entry', { embedDup: real[0] }, 'entry_mismatch'],
    ['a label that does not equal its code', { nxBadCode: real[0] }, 'code_mismatch'], ['an extra entry', { embedExtra: '100000000000000/299999999999999A - 10/25/2026' }, 'entry_mismatch']]) {
    await t.test(`unknown: ${name} -> ${reason}, nothing processed`, async t => {
      const f = await sharedFixture(t, { checks, primeng: true, fileCheckFn, pickerIdMode: 'none', checkLabelId: `label-${ID}`, ...over }); let e;
      try { await exportBilling(f.r, req(), 'r29-negative', () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0);
      const k = e.report_failure.check_list.network.contract; assert.deepEqual([k.reason, k.structure.format], [reason, 'nx_query']); noId(e.report_failure, name); await f.clean();
    });
  }
});
