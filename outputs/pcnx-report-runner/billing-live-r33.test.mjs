import './test-routing-exemption.mjs';
// 0.18.33: regressions for live 0.18.32 job f25eab11 (Check/EFT 2026-10-24..31): uncorrelated with request_same_form FAIL (the
// pre-comma part "<FORM>.<page>~<component>" differs for every component, so no sibling could pass) and sibling_owners 0 (no
// indexed element named the sibling). The NX form identity is the token before the first '.'; the sibling may be named by any
// attribute of the operated control (data-*, other aria-*, a class token with a digit, a descendant id, the label for); the value-free
// attribute inventory of every unit. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence, contractRecord } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const mask = id => id.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9'), star = id => id.replace(/\./g, '*');
const nxq = ls => ls.map(l => `${l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '')}=${l}`).join('&');
const labels = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
// The live templates: every component id "AAA9.99~9999999,AAAA_AAAAAAA_AAAAAA", page and component numbers differ (fictional).
const C = 'NXA1.23~4567890,CHCK_EFTLIST_SELECT', S = 'NXA1.57~1112223,PROV_AGENCYS_SELECT', D = 'NXA1.31~2223334,BEGN_DATEFLD_ENTRYX';
const init = contractRecord({ status: 'OK', resultData: { components: [{ id: C }, { id: S }, { id: D }] } }, 1, { op: 'initFormData' });
const event = (post = JSON.stringify({ k1: 'x', k2: 'y', value: S, k3: 1 })) => contractRecord({ status: 'OK', components: [{ id: C, text: nxq(labels) }] }, 20, { post, requestAt: 11 });
const OPERATED = [{ role: 'mode', from: 2, to: 4, edited: true }, { role: 'date', from: 5, to: 7, edited: true }, { role: 'date', from: 8, to: 9, edited: true }, { role: 'provider', from: 10, to: 12, edited: true }];
const PICKER = { dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [], data: [] }, ancestors: ['QmFzZTY0', '', '', ''], label: { id: `label-${star(C)}`, for: '', text: 'Check/EFT Number' } };
const CHECK = [{ tokens: [`label-${star(C)}`], attrs: ['id'], owner: 'check', role: 'label', label: true }, { tokens: ['v_Check_EFT_Number'], attrs: ['id'], owner: 'check', role: 'descendant', label: false }];
const ev = (entries = [], extras = [], over = {}) => componentListEvidence([init, event(over.post)], labels, { datesAt: 9.5, picker: PICKER, labels: ['Check/EFT Number'], operated: OPERATED, domIndex: { entries: [...CHECK, ...entries], extras, truncated: false, extras_truncated: false }, gaps: [], timedOut: 0, ...over });
const results = r => Object.fromEntries((r.correlation ?? r.correlation_diag).comparisons.map(x => [x.check, x.result]));
const noRaw = (x, what) => { const s = JSON.stringify(x); for (const id of [C, S, D, star(C), star(S)]) assert.ok(!s.includes(id), `${what}: never a raw component id`); };

test('0.18.33 the NX form identity and the sibling named by any attribute of the operated control', async t => {
  await t.test('same form = the token before the first \'.\' (page / component numbers differ), case-insensitive', () => {
    for (const sib of [S, S.toLowerCase().replace('prov_agencys_select', 'PROV_AGENCYS_SELECT')]) {
      const r = componentListEvidence([contractRecord({ resultData: { components: [{ id: C }, { id: sib }] } }, 1, { op: 'initFormData' }), event(JSON.stringify({ value: sib }))], labels, { datesAt: 9.5, picker: PICKER, labels: ['Check/EFT Number'], operated: OPERATED, domIndex: { entries: [...CHECK, { tokens: [sib], attrs: ['data-pc-id'], owner: 'op:3', role: 'widget', label: false }], extras: [], truncated: false } });
      assert.deepEqual([r.ok, r.correlation_diag.sibling_same_form, results(r).request_same_form, r.correlation_diag.form_template], [true, true, 'pass', 'AAA9']);
    }
    const other = ev([{ tokens: ['NXB2.57~1112223,PROV_AGENCYS_SELECT'], attrs: ['data-pc-id'], owner: 'op:3', role: 'widget', label: false }], [], { post: JSON.stringify({ value: 'NXB2.57~1112223,PROV_AGENCYS_SELECT' }) });
    assert.deepEqual([other.ok, other.reason], [false, 'uncorrelated']);
  });
  for (const [name, entries, extras, attr, match] of [
    ['a data-* value on the provider picker\'s widget root', [{ tokens: [S], attrs: ['data-pc-id'], owner: 'op:3', role: 'widget', label: false }], [], 'data_attr', 'sibling_dom'],
    ['an id inside the provider picker', [{ tokens: [S], attrs: ['id'], owner: 'op:3', role: 'descendant', label: false }], [], 'descendant_id', 'sibling_dom'],
    ['the provider label\'s for', [{ tokens: [star(S)], attrs: ['for'], owner: 'op:3', role: 'label', label: true }], [], 'label_for', 'sibling_label'],
    ['the provider label\'s own id', [{ tokens: [`label-${star(S)}`], attrs: ['id'], owner: 'op:3', role: 'label', label: true }], [], 'label_id', 'sibling_label'],
    ['a class token on the provider picker (extras)', [], [{ tokens: ['p-col-6', star(S)], attrs: ['class', 'class'], owner: 'op:3', role: 'widget', label: false }], 'class_token', 'sibling_dom'],
    ['another aria-* value of the provider picker (extras)', [], [{ tokens: [S], attrs: ['aria-describedby-x'], owner: 'op:3', role: 'descendant', label: false }], 'aria_attr', 'sibling_dom'],
    ['an id in the provider\'s label row', [{ tokens: [S], attrs: ['id'], owner: 'op:3:box', role: 'box', label: false }], [], 'row_id', 'sibling_dom']]) {
    await t.test(`${name}: sibling_event (${match}, ${attr})`, () => {
      const r = ev(entries, extras);
      assert.deepEqual([r.ok, r.detail.correlation, r.detail.sibling_match, r.detail.sibling_role, r.detail.sibling_attr, r.detail.link], [true, 'sibling_event', match, 'provider', attr, 'label_attr']); noRaw(r, name);
    });
  }
  for (const [name, entries, extras] of [['nothing names the sibling (the live f25eab11 shape)', [], []],
    ['the sibling is also named in the check picker', [{ tokens: [S], attrs: ['data-pc-id'], owner: 'op:3', role: 'widget', label: false }], [{ tokens: [S], attrs: ['class'], owner: 'check', role: 'widget', label: false }]],
    ['the sibling is named by an element outside every unit', [{ tokens: [S], attrs: ['data-pc-id'], owner: 'op:3', role: 'widget', label: false }, { tokens: [S], attrs: ['id'], owner: 'other', role: 'other', label: false }], []],
    ['the sibling is named only as a substring of a class token', [], [{ tokens: [`x-${S}`], attrs: ['class'], owner: 'op:3', role: 'widget', label: false }]],
    ['the sibling is named by the date control, not the request\'s control... and by the provider', [{ tokens: [S], attrs: ['id'], owner: 'op:1', role: 'descendant', label: false }, { tokens: [S], attrs: ['data-x'], owner: 'op:3', role: 'widget', label: false }], []]]) {
    await t.test(`unknown: ${name} -> uncorrelated`, () => { const r = ev(entries, extras); assert.deepEqual([r.ok, r.reason, results(r).sibling_bound_to_operated], [false, 'uncorrelated', 'fail']); noRaw(r, name); });
  }
  await t.test('C\'s link never uses the extras: a class token naming C on the picker does not link', () => {
    const r = componentListEvidence([init, event()], labels, { datesAt: 9.5, picker: { ...PICKER, label: null }, labels: ['Check/EFT Number'], operated: OPERATED, domIndex: { entries: [{ tokens: [S], attrs: ['data-pc-id'], owner: 'op:3', role: 'widget', label: false }], extras: [{ tokens: [C], attrs: ['class'], owner: 'check', role: 'widget', label: false }], truncated: false } });
    assert.deepEqual([r.ok, r.reason], [false, 'picker_unconfirmed']);
  });
  await t.test('the value-free attribute inventory of every unit, kept by the durable sanitizer', () => {
    const r = ev([{ tokens: ['pr_id_5_label', 'Provider_s_'], attrs: ['id', 'data-name'], owner: 'op:3', role: 'widget', label: false }, { tokens: ['d_start'], attrs: ['id'], owner: 'op:1', role: 'widget', label: false }], [{ tokens: ['p-col-6'], attrs: ['class'], owner: 'op:3', role: 'widget', label: false }]);
    const inv = r.correlation.attribute_inventory; assert.deepEqual(inv.map(u => u.unit), ['check', 'mode', 'date', 'date', 'provider']);
    assert.deepEqual(inv[0].items[0], { el: 'label', attr: 'id', value: mask(`label-${star(C)}`).replace(/\*/g, '*'), nx: true, sibling: false, component: true });
    assert.deepEqual(inv[4].items.map(x => [x.attr, x.value, x.nx, x.sibling]), [['id', 'AA_AA_9_AAAAA', false, false], ['data-AAAA', 'AAAAAAAA_A_', false, false], ['class', 'A-AAA-9', false, false]]);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: r.reason, correlation: r.correlation } } } }).check_list.network.contract.correlation;
    assert.deepEqual(kept.attribute_inventory, inv); assert.deepEqual([kept.sibling_same_form, kept.sibling_owners, kept.form_template, kept.sibling_form_template], [true, 0, 'AAA9', 'AAA9']); noRaw(kept, 'report_failure');
  });
});

const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 }, fileCheckFn = l => l.split(' - ')[0];
const LIVE = { checks: labels, primeng: true, fileCheckFn, checkComponentId: C, pickerIdMode: 'none', checkLabelId: `label-${star(C)}`, contractRefs: [], contractSource: S, initIds: [S, D, 'd_start', 'd_end'] };
test('0.18.33 E2E: the live shape with the sibling named on the provider picker', async t => {
  await t.test('a data-* attribute on the provider picker names the sibling: component_list, sibling_event (data_attr, provider)', async t => {
    const f = await sharedFixture(t, { ...LIVE, providerAttr: ['data-component-id', S] });
    const out = await exportBilling(f.r, req({ diagnose_list_source: true }), 'r33-sibling', () => {}, opt);
    const n = out.checks.list_evidence_detail.network, c = out.checks.list_source.correlation;
    assert.deepEqual([out.checks.list_evidence, out.file_count, n.correlation, n.sibling_match, n.sibling_role, n.sibling_attr, n.link, c.sibling_same_form, c.sibling_owners], ['component_list', 2, 'sibling_event', 'sibling_dom', 'provider', 'data_attr', 'label_attr', true, 1]);
    assert.ok(c.attribute_inventory.find(u => u.unit === 'provider').items.some(x => x.sibling && x.attr === 'data-AAAAAAAAA-AA')); noRaw(out, 'result'); await f.clean();
  });
  await t.test('nothing names the sibling: uncorrelated, nothing processed, the inventory lists every unit', async t => {
    const f = await sharedFixture(t, LIVE); let e;
    try { await exportBilling(f.r, req(), 'r33-unbound', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
    const c = e.report_failure.check_list.network.contract.correlation;
    assert.deepEqual([e.report_failure.check_list.network.contract.reason, c.sibling_same_form, c.sibling_owners, c.sibling_match], ['uncorrelated', true, 0, null]);
    assert.deepEqual(c.attribute_inventory.map(u => u.unit), ['check', 'mode', 'date', 'date', 'provider']); assert.ok(c.attribute_inventory[0].items.some(x => x.component && x.nx));
    noRaw(e.report_failure, 'report_failure'); await f.clean();
  });
});
