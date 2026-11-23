import './test-routing-exemption.mjs';
// 0.18.26: regressions for live 0.18.25 job 60687f90 (Check/EFT 2026-10-24..31): the one after-dates handleComponentEvent carried
// an 834-character text that no candidate delimiter split; the labels are embedded in it. All data is synthetic: fictional numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture, checklistBody, embedText } from './billing-fixture.mjs';
import { exportBilling, billingFilters, networkEvidence, responseRecord, labelPattern, stringReadings } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const TODAY = '2026-10-23';
const req = report => billingFilters({ report, start_date: '2026-07-01', end_date: '2026-10-22' }, TODAY);
const shared = i => `100000000000000/${200000000000000 + i}A - 10/${24 + (i % 8)}/2026`;
const labels = [1, 2, 3, 4].map(shared);
const after = { datesAt: 5, openedAt: 50 };
const body = (over = {}, list = labels) => checklistBody({ checks: list, apiShape: 'embedded', embedMode: 'soh', ...over });
const ev = (over, texts = labels, at = 10, when = after) => networkEvidence([responseRecord(body(over), at, '/avatarnx-services/web/server/handleComponentEvent')], texts, when);
// Masked digits (runs of 9) and \uXXXX escapes of the masked prefix are allowed; any real identifier run (a digit other than 9 in a run of six or more) is not.
const valueFree = x => assert.ok((JSON.stringify(x).replace(/\\\\u[0-9A-F]{4}/g, '~').match(/\d{6,}/g) ?? []).every(r => /^9+$/.test(r)), 'no identifier digits in the diagnostic');

test('0.18.26 embedded_labels: every rendered label exactly once in one long string, and nothing else label-shaped', async t => {
  await t.test('the generic pattern and the readings', () => {
    const re = labelPattern(labels); assert.equal([...embedText({ embedMode: 'soh' }, labels).matchAll(re)].length, 4);
    assert.equal([...'x 100000000000000/200000000000009A - 10/31/2026 y'.matchAll(re)].length, 1, 'an unrendered label-shaped entry still matches');
    assert.deepEqual(stringReadings('a&#47;b\\u002Fc').map(([k]) => k), ['raw', 'html', 'json', 'json_html', 'html_json']);
  });
  for (const [mode, decoding] of [['soh', 'raw'], ['html', 'html'], ['escaped_json', 'json']]) {
    await t.test(`(${mode}) the labels embedded in one text: network_total by embedded_labels (${decoding})`, () => {
      const r = ev({ embedMode: mode }); assert.deepEqual([r.ok, r.evidence, r.rule, r.field, r.decoding, r.bucket], [true, 'network_total', 'embedded_labels', 'components[].text', decoding, 'after_dates_before_open']);
    });
  }
  await t.test('placeholders: rendered and absent, or present once; never twice', () => {
    assert.equal(ev({}, ['None', ...labels]).ok, true);
    assert.equal(networkEvidence([responseRecord(body({}, ['None', ...labels]), 10, '/x')], ['None', ...labels], after).ok, true);
    assert.equal(networkEvidence([responseRecord(body({ embedDup: 'None' }, ['None', ...labels]), 10, '/x')], ['None', ...labels], after).ok, false);
  });
  await t.test('(d) a label missing, (e) a label duplicated, an extra unrendered label-shaped entry: unknown', () => {
    for (const [name, over] of [['missing', { embedDrop: [labels[2]] }], ['duplicated', { embedDup: labels[1] }], ['extra', { embedExtra: shared(9) }]]) {
      const r = ev(over); assert.deepEqual([r.ok, r.rule], [false, null], name);
    }
  });
  await t.test('only after the dates, unless nested in a JSON string (nxjsonLayer); a later record carrying a label: unknown', () => {
    assert.equal(ev({}, labels, 1).ok, false, 'a direct string before the dates');
    const layer = { tabs: [{ nxjsonLayer: JSON.stringify({ components: [{ text: embedText({ embedMode: 'soh' }, labels) }] }) }] };
    const r = networkEvidence([responseRecord(layer, 1, '/avatarnx-services/web/server/getFormData')], labels, after);
    assert.deepEqual([r.ok, r.rule, r.field, r.bucket], [true, 'embedded_labels', 'tabs[].nxjsonLayer>components[].text', 'before_dates']);
    const later = responseRecord({ components: [{ text: 'echo ' + labels[0] }] }, 20, '/x');
    assert.deepEqual([networkEvidence([responseRecord(body(), 10, '/x'), later], labels, after).ok, networkEvidence([responseRecord(body(), 10, '/x'), later], labels, after).counts.list_like_after], [false, 1]);
  });
  await t.test('the value-free structure of a long string that matched nothing', () => {
    const r = ev({ embedDrop: [labels[2]] }); const s = r.shape[0].strings.find(x => x.path === 'components[].text');
    assert.ok(s.structure.masked_prefix.startsWith('A9999\\u0001999999999999999/999999999999999A - 99/99/9999\\u0001A9999'), s.structure.masked_prefix);
    assert.deepEqual(s.structure.punct.find(([cp]) => cp === 1), [1, 6]); assert.deepEqual(s.structure.digit_runs.find(([n]) => n === 15), [15, 6]);
    assert.deepEqual([s.structure.label_pattern_matches, s.structure.decoded_label_pattern_matches, s.structure.html_entities, s.structure.json_escapes], [3, 3, false, false]);
    const h = ev({ embedMode: 'html', embedDup: labels[0] }).shape[0].strings.find(x => x.path === 'components[].text').structure;
    assert.deepEqual([h.label_pattern_matches, h.decoded_label_pattern_matches, h.html_entities], [0, 5, true]);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { declared: 4, network: { ...r.counts, shape: r.shape } } }).check_list.network.shape[0].strings.find(x => x.path === 'components[].text').structure;
    assert.deepEqual(kept, s.structure); valueFree(kept); valueFree(r.shape);
  });
  await t.test('other-origin responses: listed, and the JSON ones after the dates shaped; never a candidate', () => {
    const rec = responseRecord({ rows: [{ id: 1, text: embedText({ embedMode: 'soh' }, labels) }] }, 12, '/data/rows/999', { size: 400 });
    const others = [{ at: 12, host: 'synthetic-data.example', path: '/data/rows/123', type: 'fetch', media: 'application/json', size: 400, record: rec }, { at: 2, host: 'cdn.synthetic.example', path: '/logo.png', type: 'image', media: 'image/png', size: 900 }];
    const r = networkEvidence([], labels, after, others); assert.equal(r.ok, false);
    // 0.18.27 (Sol R3-6): hosts as other_origin_<n>, paths as masked templates, content as a class.
    assert.deepEqual(r.other_origin, [{ host: 'other_origin_1', path: '/AAAA/AAAA/999', type: 'fetch', content: 'json', size: 400, bucket: 'after_dates_before_open' }, { host: 'other_origin_2', path: '/AAAA.AAA', type: 'image', content: 'image', size: 900, bucket: 'before_dates' }]);
    assert.deepEqual([r.other_origin_shapes.length, r.other_origin_shapes[0].host, r.other_origin_shapes[0].path], [1, 'other_origin_1', '/AAAA/AAAA/999']);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { declared: 4, network: { ...r.counts, other_origin: r.other_origin, other_origin_shapes: r.other_origin_shapes } } }).check_list.network;
    assert.deepEqual([kept.other_origin.length, kept.other_origin[0].host, kept.other_origin_shapes[0].host], [2, 'other_origin_1', 'other_origin_1']); valueFree(kept); assert.ok(!JSON.stringify(kept).includes('synthetic'));
  });
});

// 0.18.27: the same embedded texts now arrive through the NX component-list contract (the fixture's default for PrimeNG pickers).
test('0.18.26 end to end: the labels embedded in the after-dates component text', async t => {
  // 0.18.29: the component list is parsed in the live NX format only; other encodings of the same labels are unknown.
  for (const [mode, decoding] of [['nx_query', 'raw']]) {
    await t.test(`(${mode}) component_list (0.18.29) with the ${decoding} reading, every check exported`, async t => {
      const f = await sharedFixture(t, { checks: labels.slice(0, 2), primeng: true, embedMode: mode, fileCheckFn: l => l.split(' - ')[0] });
      const out = await exportBilling(f.r, req('check-eft'), `embedded-${mode}`, () => {}, { pollMs: 100 });
      const n = out.checks.list_evidence_detail.network;
      assert.deepEqual([out.checks.list_evidence, out.file_count, n.evidence, n.field, n.decoding, n.entries], ['component_list', 2, 'component_list', 'text', decoding, 2]); await f.clean();
    });
  }
  for (const [mode, reason] of [['nx_query_html', 'decoding_conflict'], ['soh', 'malformed_entry'], ['html', 'decoding_conflict']]) {
    await t.test(`(${mode}) the same labels in another encoding: ${reason}, nothing processed`, async t => {
      const f = await sharedFixture(t, { checks: labels.slice(0, 2), primeng: true, embedMode: mode }); let e;
      try { await exportBilling(f.r, req('check-eft'), `embedded-${mode}`, () => {}, { pollMs: 100 }); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.report_failure.check_list.network.contract.reason, reason); assert.equal(f.processed.length, 0); await f.clean();
    });
  }
  for (const [name, over] of [['(d) a label missing', { embedDrop: [labels[1]] }], ['(e) a label duplicated', { embedDup: labels[0] }]]) {
    await t.test(`${name}: CHECK_LIST_INCOMPLETE before Process, with the structure and the other-origin list`, async t => {
      const f = await sharedFixture(t, { checks: labels.slice(0, 2), primeng: true, embedMode: 'nx_query', otherOrigin: 'https://synthetic-data.example', ...over }); let e;
      try { await exportBilling(f.r, req('check-eft'), 'embedded-unknown', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
      const n = e.report_failure.check_list.network;
      assert.deepEqual([n.contract.reason, n.contract.entries, n.contract.structure.format], ['entry_mismatch', name.includes('missing') ? 1 : 3, 'nx_query']); assert.ok(n.shape.some(x => x.operation === 'handleComponentEvent'));
      const o = n.other_origin.find(x => x.host === 'other_origin_1'); assert.deepEqual([o.path, o.type, o.content, o.bucket], ['/AAAA/AAAA/999', 'fetch', 'json', 'after_dates_before_open']);
      assert.equal(n.other_origin_shapes[0].host, 'other_origin_1'); valueFree(e.report_failure); assert.ok(!JSON.stringify(e.report_failure).includes('synthetic')); await f.clean();
    });
  }
});
