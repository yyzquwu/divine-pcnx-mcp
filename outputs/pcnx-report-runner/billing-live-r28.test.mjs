import './test-routing-exemption.mjs';
// 0.18.28: regressions for live 0.18.27 job 6e9b3e31 (Check/EFT 2026-10-24..31): the list came in the expected handleComponentEvent
// response (classifier embedded_labels), but the contract stopped at picker_unconfirmed: the rendered picker carried no NX component
// id. The component is now identified by its list, and one structural link to the picker is required. 0.18.32 (Sol R4-1 / R4-2): the
// link is an exact token (or the one "label-" / '*' transform) of the picker itself or its field label; an ancestor, an ARIA token that
// merely contains C, and the initFormData label no longer link; a parent-group reference never correlates. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture, CHECK_COMPONENT_ID } from './billing-fixture.mjs';
import { exportBilling, billingFilters } from './billing-export.mjs';

const labels = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 }, fileCheckFn = l => l.split(' - ')[0];
const ID = CHECK_COMPONENT_ID, MASKED = ID.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9');
const noId = (x, what) => assert.ok(!JSON.stringify(x).includes(ID), `${what}: never the raw component id`);

test('0.18.28 / 0.18.32 the structural link between the rendered picker and the NX component C', async t => {
  for (const [name, cfg, link, correlation] of [['the picker\'s DOM id is C', {}, 'dom_id', 'component'], ['only the field label id names C', { pickerIdMode: 'none', checkLabelId: `label-${ID}` }, 'label_attr', 'component'],
    ['a form-encoded request body', { contractBody: 'form' }, 'dom_id', 'component'], ['a componentIndex request body', { contractBody: 'index', contractIndex: 0 }, 'dom_id', 'component_index']]) {
    await t.test(`${name}: component_list (link ${link}, correlation ${correlation})`, async t => {
      const f = await sharedFixture(t, { checks: labels, primeng: true, fileCheckFn, ...cfg });
      const out = await exportBilling(f.r, req({ diagnose_list_source: true }), 'r28-link', () => {}, opt);
      const n = out.checks.list_evidence_detail.network;
      assert.deepEqual([out.checks.list_evidence, out.file_count, n.link, n.correlation, n.confirmed_by_init], ['component_list', 2, link, correlation, true]);
      const c = out.checks.list_source.correlation; assert.deepEqual([c.candidate_found, c.component, out.checks.list_source.entries], [true, MASKED, 2]); noId(out, name); await f.clean();
    });
  }
  for (const [name, cfg, reason] of [['only an ancestor id contains C (0.18.28 ancestor)', { pickerIdMode: 'ancestor' }, 'picker_unconfirmed'], ['only the combobox\'s aria-controls token C_list (0.18.28 aria)', { pickerIdMode: 'aria' }, 'picker_unconfirmed'],
    ['only the initFormData label (0.18.28 label)', { pickerIdMode: 'none', initLabel: 'Check/EFT Number' }, 'picker_unconfirmed'], ['a parent group named by the request (0.18.28 tree)', { initParent: 'nxCmpParentGroup0000001', contractSource: 'nxCmpParentGroup0000001' }, 'uncorrelated']]) {
    await t.test(`unknown: ${name} -> ${reason}, nothing processed`, async t => {
      const f = await sharedFixture(t, { checks: labels, primeng: true, fileCheckFn, ...cfg }); let e;
      try { await exportBilling(f.r, req(), 'r28-unknown', () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.report_failure.check_list.network.contract.reason, reason); noId(e.report_failure, name); await f.clean();
    });
  }
  await t.test('nothing links: picker_unconfirmed, with the full value-free correlation diagnostics', async t => {
    const f = await sharedFixture(t, { checks: labels, primeng: true, pickerIdMode: 'none' }); let e;
    try { await exportBilling(f.r, req({ diagnose_list_source: true }), 'r28-none', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
    const k = e.report_failure.check_list.network.contract, c = k.correlation, results = Object.fromEntries(c.comparisons.map(x => [x.check, x.result]));
    assert.deepEqual([k.reason, k.field, k.structure.entries, k.structure.separator_template], ['picker_unconfirmed', 'text', 2, '&']);
    assert.deepEqual([c.init_observed, c.candidate_found, c.component, c.dom.picker.id, c.init_ids.includes(MASKED), c.response_ids.includes(MASKED), c.request_keys, c.request_tokens.includes(MASKED)], [true, true, MASKED, '', true, true, ['componentId', 'eventType', 'refresh'], true]);
    assert.deepEqual([results.list_entry_vs_rendered, results.request_reference_vs_component, results.request_single_reference, results.dom_id_vs_component_id, results.ancestor_id_vs_component_id, results.label_vs_init_label], ['pass', 'pass', 'pass', 'skipped', 'skipped', 'fail']);
    assert.ok(c.dom.picker.data_names.includes('AAAA-AAAA'), 'data-* attribute names, masked'); noId(e.report_failure, 'report_failure'); noId(e.message, 'message'); await f.clean();
  });
  await t.test('the request references neither C nor its tree: uncorrelated, with the masked request shape', async t => {
    const f = await sharedFixture(t, { checks: labels, primeng: true, contractRefs: [], contractSource: 'nxCmpNotInInitFormData0000000000001' }); let e;
    try { await exportBilling(f.r, req(), 'r28-uncorrelated', () => {}, opt); } catch (x) { e = x; }
    const k = e.report_failure.check_list.network.contract, results = Object.fromEntries(k.correlation.comparisons.map(x => [x.check, x.result]));
    assert.deepEqual([e.code, k.reason, results.request_reference_vs_component, k.correlation.request_keys], ['CHECK_LIST_INCOMPLETE', 'uncorrelated', 'fail', ['componentId', 'eventType', 'refresh']]); noId(e.report_failure, 'report_failure'); await f.clean();
  });
});
