import './test-routing-exemption.mjs';
// 0.18.25: regressions for live 0.18.24 job 7fa99ef2 (Check/EFT 2026-10-24..31): the guard discarded our form, but the one JSON
// response in the window (a form-component update, after the panel opened) did not carry the check list. The capture now covers
// every HTTP body and WebSocket text frame from form open. All data is synthetic: fictional check numbers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, networkEvidence, bodyRecord, responseRecord, LIST_EVIDENCE } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const TODAY = '2026-10-23';
const req = report => billingFilters({ report, start_date: '2026-07-01', end_date: '2026-10-22' }, TODAY);
const shared = i => `100000000000000/${200000000000000 + i}A - 10/${24 + (i % 8)}/2026`;
const parts = l => { const [idp, date] = l.split(' - '), [a, b] = idp.split('/'); return [a, b, date]; };
const labels = [1, 2, 3, 4].map(shared), lf = labels.map(l => parts(l).join('|')).join('\n');
const nx = data => ({ status: 'OK', message: '', focusComponent: { idkey: 'F', modifiedFieldIndexes: [1, 2, 3] }, components: [{ idkey: 'K1', value: '', text: '', data: '', drawTypeDefinition: 'SYNTHETIC DRAW TYPE DEFINITION WITHOUT ANY LIST' }, { idkey: 'K2', value: '', text: '', data }] });
const RS = '\u001e', signalr = data => `{}${RS}{"type":6}${RS}${JSON.stringify({ type: 1, target: 'ReceiveFormUpdate', arguments: [nx(data)] })}${RS}`;
const frame = (text, at) => bodyRecord(text, at, '/hubs/form', { source: 'socket', content: 'frame', size: text.length });
const digitsFree = x => assert.ok(!/\d{6,}/.test(JSON.stringify(x)), 'no identifier digits in the diagnostic');

// 0.18.27 (Sol R3-1 / R3-6): these rules are diagnostics-only classifiers (r.ok = the classifier matched); sockets are diagnostics only;
// paths are masked templates, SignalR targets target_<n>. The evidence is the NX component-list contract (billing-sol-r3.test.mjs).
test('0.18.25 every body and frame from form open: the candidate rules, the evidence class and the time bucket', async t => {
  await t.test('a SignalR invocation frame (0x1E records) carrying the NX update: socket_total', () => {
    const r = networkEvidence([frame(signalr(lf), 30)], labels, { datesAt: 10, openedAt: 50 });
    assert.deepEqual([r.ok, r.evidence, r.source, r.rule, r.delimiter, r.bucket, r.path, r.targets], [true, 'socket_total', 'socket', 'delimited_components', 'lf', 'after_dates_before_open', '/AAAA/AAAA', ['target_1']]);
    assert.equal(r.field, 'm2.arguments[].components[].data'); assert.ok(LIST_EVIDENCE.includes('socket_total'));
  });
  await t.test('a text/plain body, JSON served as text/html, an XSSI-prefixed JSON body: network_total', () => {
    const text = bodyRecord(lf, 5, '/api/list', { content: 'text' }), r = networkEvidence([text], labels, { datesAt: 1, openedAt: 50 });
    assert.deepEqual([r.ok, r.evidence, r.rule, r.field, r.content], [true, 'network_total', 'delimited_components', '$text', 'text']);
    const html = bodyRecord(JSON.stringify({ data: labels.map((l, i) => ({ id: i, text: l })) }), 5, '/api/list', { content: 'html' });
    assert.deepEqual([networkEvidence([html], labels, 50).rule, html.json], ['label_text', true]);
    assert.equal(networkEvidence([bodyRecord(")]}',\n" + JSON.stringify(labels), 5, '/x')], labels, 50).rule, 'label_text');
  });
  await t.test('time buckets are recorded, not required: before the dates (form definition) and after the panel opened', () => {
    const before = networkEvidence([responseRecord(nx(lf), 1, '/api/formdef')], labels, { datesAt: 5, openedAt: 10 });
    assert.deepEqual([before.ok, before.bucket], [true, 'before_dates']);
    const after = networkEvidence([responseRecord(nx(lf), 20, '/nx/update')], labels, { datesAt: 5, openedAt: 10 });
    assert.deepEqual([after.ok, after.bucket], [true, 'after_open']);
  });
  await t.test('fails closed: two candidates (HTTP and socket), a later list-like frame, nothing carrying the list', () => {
    assert.equal(networkEvidence([responseRecord(nx(lf), 1, '/a'), frame(signalr(lf), 2)], labels, 50).ok, false);
    const r = networkEvidence([frame(signalr(lf), 2), frame(signalr(parts(labels[0])[1]), 3)], labels, 50); assert.deepEqual([r.ok, r.counts.list_like_after], [false, 1]);
    assert.deepEqual([networkEvidence([frame('{"type":6}' + RS, 1)], labels, 50).ok, networkEvidence([], labels, 50).ok], [false, false]);
  });
  await t.test('the diagnostic: the 12 largest records, each with source, content, size, bucket, path, targets and string-field counts', () => {
    const recs = Array.from({ length: 15 }, (_, i) => (i % 2 ? frame(signalr('x'.repeat(40 + i * 10)), i) : bodyRecord('<html>' + 'y'.repeat(40 + i * 10) + '</html>', i, '/page/' + (100 + i), { content: 'html', size: 50 + i * 10 })));
    const r = networkEvidence(recs, labels, { datesAt: 4, openedAt: 9 }); assert.equal(r.ok, false); assert.equal(r.shape.length, 12);
    assert.ok(r.shape.every((s, i) => i === 0 || s.size <= r.shape[i - 1].size), 'largest first');
    const s = r.shape.find(x => x.source === 'socket'); assert.deepEqual([s.content, s.path, s.targets, s.top, s.parts, s.operation], ['frame', '/AAAA/AAAA', ['target_1'], 'multi', 3, 'other']);
    assert.ok(r.shape.some(x => x.bucket === 'before_dates') && r.shape.some(x => x.bucket === 'after_open'));
    const h = r.shape.find(x => x.source === 'http'); assert.deepEqual([h.content, h.top, /^\/AAAA\/9+$/.test(h.path)], ['html', 'text', true]); assert.ok(h.strings[0].delimiters.length === 11);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { declared: 4, network: { ...r.counts, socket_frames: 7, sockets: 1, shape: r.shape } } }).check_list.network;
    assert.deepEqual([kept.socket_frames, kept.sockets, kept.shape.length, kept.shape.find(x => x.source === 'socket').targets], [7, 1, 12, ['target_1']]); digitsFree(kept);
  });
});

test('0.18.25 end to end: where the list arrives (0.18.27: none of these is the component-list contract, so each is classified and unknown)', async t => {
  const unknown = async (t, cfg, deps = {}) => {
    const f = await sharedFixture(t, cfg); let e;
    try { await exportBilling(f.r, req('check-eft'), 'where-list', () => {}, { pollMs: 100, ...(cfg.listSocket ? { socketHosts: [f.socketHost] } : {}), ...deps }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
    const n = e.report_failure.check_list.network; await f.clean(); return n;
  };
  await t.test('(i) a SignalR-style WebSocket frame on a socket the app opened at page load: classified, diagnostics only', async t => {
    const n = await unknown(t, { checks: labels, primeng: true, listSocket: 'list' });
    assert.deepEqual([n.classifier, n.candidates, n.sockets, n.contract.reason], [{ rule: 'delimited_components', operation: 'other', source: 'socket' }, 1, 1, 'no_source']); assert.ok(n.socket_frames >= 3);
  });
  await t.test('(ii) a text/plain delimited body: classified, unknown', async t => {
    const n = await unknown(t, { checks: labels, primeng: true, apiShape: 'text' }); assert.deepEqual([n.classifier.rule, n.contract.reason], ['delimited_components', 'no_source']);
  });
  await t.test('(ii-b) JSON served as text/html: classified label_text, unknown', async t => {
    const n = await unknown(t, { checks: ['1001', '1002'], primeng: true, legacyListApi: true, jsonContentType: 'text/html; charset=utf-8' }); assert.deepEqual([n.classifier.rule, n.contract.reason], ['label_text', 'no_source']);
  });
  await t.test('(iii) the initial form-definition JSON, before the dates: classified, unknown', async t => {
    const n = await unknown(t, { checks: labels, primeng: true, listApi: false, listInDefinition: true }); assert.deepEqual([n.classifier.rule, n.contract.reason], ['delimited_components', 'no_source']);
  });
  await t.test('(iv) nowhere: socket frames and no list: CHECK_LIST_INCOMPLETE before Process, with the value-free frame shapes', async t => {
    const n = await unknown(t, { checks: labels, primeng: true, listApi: false, listSocket: 'noise' });
    assert.deepEqual([n.candidates, n.sockets, n.http_responses], [0, 1, 0]); assert.ok(n.socket_frames >= 2, String(n.socket_frames));
    const upd = n.shape.find(s => s.targets?.length && s.strings?.length); assert.deepEqual([upd.source, upd.content, upd.path, upd.top, upd.parts, upd.targets], ['socket', 'frame', '/AAAA/AAAA', 'object', 1, ['target_1']]);
    assert.ok(upd.strings.every(s => s.delimiters.every(d => d.with_a === 0 && d.with_b === 0 && d.with_label === 0))); digitsFree(n);
  });  await t.test('(iv-b) a socket on another host is counted, never read', async t => {
    const f = await sharedFixture(t, { checks: labels, primeng: true, listApi: false, listSocket: 'noise' }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'socket-other-host', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    const n = e.report_failure.check_list.network; assert.deepEqual([e.code, n.sockets, n.other_host_sockets, n.socket_frames], ['CHECK_LIST_INCOMPLETE', 0, 1, 0]); await f.clean();
  });
  await t.test('accept_unknown_coverage still runs with unknown coverage when nothing carries the list', async t => {
    const f = await sharedFixture(t, { checks: labels.slice(0, 2), primeng: true, listApi: false, listSocket: 'noise', fileCheckFn: l => l.split(' - ')[0] });
    const out = await exportBilling(f.r, req('check-eft'), 'socket-unknown', () => {}, { pollMs: 100, socketHosts: [f.socketHost], acceptUnknownCoverage: true });
    assert.deepEqual([out.checks.list_coverage, out.checks.list_evidence, out.file_count], ['unknown', 'none', 2]); await f.clean();
  });
});
