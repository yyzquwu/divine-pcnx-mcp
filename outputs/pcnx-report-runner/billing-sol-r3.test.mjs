import './test-routing-exemption.mjs';
// 0.18.27: repository regressions for the Sol round-3 findings on 0.18.26 (R3-1 ... R3-7), adapted from the reviewer's scratch probes
// (work/sol-review-r3/*.mjs) with the fixed behaviour asserted. All data is synthetic: fictional check numbers, no patient information.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { sharedFixture, embedText, fileBytes, CHECK_COMPONENT_ID } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence, parseComponentList, contractRecord, networkEvidence, responseRecord, bodyRecord, pickerStep, pinSurface, pinnedDiscard, listObserver, verifyFile, backfillCapture } from './billing-export.mjs';
import { reportFailure, listEvidenceDetail } from './report-diagnostics.mjs';
import { BILLING_EXPORTS } from './billing-expected.mjs';
import { origin, provider } from './report.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';

const labels = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
const req = (extra = {}) => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01');
const opt = { pollMs: 100 };
const SOH = '\u0001', soh = ls => ls.map((l, i) => `K${1000 + i}${SOH}${l}`).join(SOH);
// 0.18.29: the live NX list format, "<code>=<label>" joined by '&' (the code is the label's identifier part).
const nxq = ls => ls.map(l => `${l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '')}=${l}`).join('&');
const ID = CHECK_COMPONENT_ID, init = (ids = [ID, 'd_start', 'd_end']) => contractRecord({ status: 'OK', resultData: { components: ids.map(id => ({ id })) } }, 1, { op: 'initFormData' });
const event = (text, { at = 20, id = ID, post = JSON.stringify({ refresh: [ID] }), extra = {} } = {}) => contractRecord({ status: 'OK', components: [{ id, text, ...extra }, { id: 'nxCmpOther00000000000000000000000002', text: 'SYNTHETIC OTHER COMPONENT TEXT' }] }, at, { post });
const PICKER = { dd: { id: ID, name: '', aria: [], data: [] }, combo: null, ancestors: [] };
const ctx = (over = {}) => ({ datesAt: 10, picker: PICKER, labels: ['Check/EFT Number'], gaps: [], timedOut: 0, ...over });
const evidence = (recs, texts = labels, over = {}) => componentListEvidence(recs, texts, ctx(over));
const queueFor = (t, f) => { const store = new Store(':memory:'), q = new Queue(store, f.r, f.dir); t.after(() => { q.closing = true; store.close(); }); return { q, store }; };
const markers = ['SYNTHETIC_PERSON_ZETA', 'SYNTHETIC_PAYEE_123456', 'SYNTHETIC_TARGET_654321', 'SYNTHETICCLIENT', 'synthetic-other.example'];
const noMarkers = (x, what) => { const s = JSON.stringify(x); for (const m of markers) assert.ok(!s.includes(m), `${what}: ${m} must not survive`); };

test('0.18.27 R3-1 / 0.18.28: only the correlated NX component-list response, structurally linked to the picker, proves the list', async t => {
  await t.test('the contract: the list entry identifies C, the request references C, the picker\'s DOM id is C', () => {
    const r = evidence([init(), event(nxq(labels))]);
    assert.equal(r.ok, true); assert.deepEqual(r.detail, { evidence: 'component_list', operation: 'handleComponentEvent', field: 'text', decoding: 'raw', correlation: 'component', link: 'dom_id', confirmed_by_init: true, entries: 2, rendered: 2, placeholders_rendered: 0, placeholders_in_source: 0, separator_templates: 1, sources: 1, later_updates: 0, gaps: 0 });
  });
  for (const [name, recs, over, reason] of [
    ['the reviewer\'s state echo (not handleComponentEvent)', [init(), responseRecord({ formState: { selectedDisplay: 'X'.repeat(220) + ' ' + labels[0] } }, 30, '/api/form-state-echo')], {}, 'no_source'],
    ['the list entry is another component than the picker\'s (and the request refreshes the picker)', [init(), event(nxq(labels), { id: 'nxCmpSomeOtherComponent000000000001' })], {}, 'uncorrelated'],
    ['the request references nothing of C\'s tree', [init(), event(nxq(labels), { post: JSON.stringify({ componentId: 'nxCmpUnrelated000001' }) })], {}, 'uncorrelated'],
    ['no picker DOM facts at all', [init(), event(nxq(labels))], { picker: null }, 'picker_unconfirmed'],
    ['the source arrived before the dates were set', [init(), event(nxq(labels), { at: 5 })], {}, 'no_source'],
    ['two entries for C in one response', [init(), contractRecord({ components: [{ id: ID, text: nxq(labels) }, { id: ID, text: nxq(labels) }] }, 20, { post: ID })], {}, 'ambiguous_component'],
    ['the matching entry has no id', [init(), contractRecord({ components: [{ text: nxq(labels) }] }, 20, { post: ID })], {}, 'no_component_id'],
    ['no text and two other list fields', [init(), event(undefined, { extra: { text: undefined, data: nxq(labels), additionalData: nxq(labels) } })], {}, 'no_source']]) {
    await t.test(`unknown: ${name}`, () => { const r = evidence(recs, labels, over); assert.deepEqual([r.ok, r.reason], [false, reason]); });
  }
  await t.test('data is used only when text is absent and it is the only list field', () => {
    const r = evidence([init(), event(undefined, { extra: { text: undefined, data: nxq(labels) } })]); assert.deepEqual([r.ok, r.detail.field], [true, 'data']);
  });
  await t.test('0.18.28 / 0.18.32 (iii) the structural links: an exact ARIA token or data-* value links; an ancestor id, a containing token, the initFormData label do not', () => {
    const facts = (dd, ancestors = []) => ({ picker: { dd: { id: '', name: '', aria: [], data: [], ...dd }, combo: null, ancestors } });
    // 0.18.32 (Sol R4-2): exact tokens only; an ancestor id, a token containing C and the initFormData label no longer link.
    assert.equal(evidence([init(), event(nxq(labels))], labels, facts({}, ['', 'fld_' + ID])).reason, 'picker_unconfirmed');
    assert.equal(evidence([init(), event(nxq(labels))], labels, facts({ aria: [['aria-controls', ID + '_list']] })).reason, 'picker_unconfirmed');
    assert.equal(evidence([init(), event(nxq(labels))], labels, facts({ aria: [['aria-controls', 'pr_id_1_list ' + ID]] })).detail.link, 'aria');
    assert.equal(evidence([init(), event(nxq(labels))], labels, facts({ data: [['data-pc-id', ID]] })).detail.link, 'data');
    const labelled = contractRecord({ resultData: { components: [{ id: ID, label: 'Check/EFT Number:' }] } }, 1, { op: 'initFormData' });
    assert.equal(evidence([labelled, event(nxq(labels))], labels, facts({})).reason, 'picker_unconfirmed');
    const none = evidence([init(), event(nxq(labels))], labels, facts({ id: 'pr_id_42' }, ['pr_id_41']));
    assert.deepEqual([none.ok, none.reason], [false, 'picker_unconfirmed']);
    const c = none.correlation, results = Object.fromEntries(c.comparisons.map(x => [x.check, x.result]));
    assert.deepEqual([c.candidate_found, c.component, c.dom.picker.id, c.dom.ancestors, c.init_ids.length], [true, ID.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9'), 'AA_AA_99', ['AA_AA_99'], 3]);
    assert.deepEqual([results.list_entry_vs_rendered, results.request_reference_vs_component, results.dom_id_vs_component_id, results.ancestor_id_vs_component_id, results.label_vs_init_label], ['pass', 'pass', 'fail', 'fail', 'fail']);
    assert.ok(!JSON.stringify(none).includes(ID), 'never the raw id'); assert.ok(!JSON.stringify(reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: none.reason, correlation: none.correlation } } } })).includes(ID));
  });
  await t.test('0.18.28 / 0.18.32 (ii) NX request shapes: componentId, form-encoded, componentIndex, a unique child (never a parent group)', () => {
    assert.equal(evidence([init(), event(nxq(labels), { post: JSON.stringify({ componentId: ID, eventType: 'change' }) })]).detail.correlation, 'component');
    assert.equal(evidence([init(), event(nxq(labels), { post: `componentId=${encodeURIComponent(ID)}&eventType=change` })]).detail.correlation, 'component');
    assert.equal(evidence([init(), event(nxq(labels), { post: JSON.stringify({ componentIndex: 0, eventType: 'change' }) })]).detail.correlation, 'component_index');
    const tree = contractRecord({ resultData: { components: [{ id: 'nxCmpParentGroup0000001', childComponentList: [{ id: ID }] }] } }, 1, { op: 'initFormData' });
    assert.equal(evidence([tree, event(nxq(labels), { post: JSON.stringify({ componentId: 'nxCmpParentGroup0000001' }) })]).reason, 'uncorrelated', '0.18.32: a parent group never correlates');
    const child = contractRecord({ resultData: { components: [{ id: ID, childComponentList: [{ id: 'nxCmpChildList000001' }] }] } }, 1, { op: 'initFormData' });
    assert.equal(evidence([child, event(nxq(labels), { post: JSON.stringify({ componentId: 'nxCmpChildList000001' }) })]).detail.correlation, 'tree', 'a unique initFormData child of C');
    const r = evidence([init(), event(nxq(labels), { post: JSON.stringify({ componentId: 'nxCmpUnrelated000001', secretField: 'x' }) })]);
    assert.deepEqual([r.reason, r.correlation.request_keys], ['uncorrelated', ['componentId', 'key_1']]);
  });
  await t.test('E2E: the reviewer\'s after-open state echo (a complete sibling source) never certifies a partial DOM list', async t => {
    const f = await sharedFixture(t, { checks: labels, primeng: true, listApi: false, primengDelayMs: 60000, primengItemPx: 60, fileCheckFn: l => l.split(' - ')[0],
      pageHook: async p => { await p.route('**/api/form-state-echo', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ source: { total: 2, rows: labels.map(text => ({ text })) }, formState: { selectedDisplay: 'X'.repeat(220) + ' ' + labels[0] } }) })); },
      formHook: "const old=window.primeList;window.primeList=(d,n,items)=>{old(d,n,items);if(n==='Check/EFT Number')setTimeout(()=>fetch('/api/form-state-echo').catch(()=>{}),500);};" }); let e;
    try { await exportBilling(f.r, req(), 'r3-state-echo', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
    const n = e.report_failure.check_list.network; assert.equal(n.contract.reason, 'no_source'); assert.equal(n.classifier?.rule, 'embedded_labels', 'the echo is classified, for diagnostics only'); await f.clean();
  });
  await t.test('E2E: the reviewer\'s partial embedded echo plus a silent delayed DOM row: unknown, nothing processed', async t => {
    const f = await sharedFixture(t, { checks: labels, primeng: true, primengDelayMs: 60000, primengItemPx: 60, apiShape: 'embedded', embedMode: 'soh', embedDrop: [labels[1]], fileCheckFn: l => l.split(' - ')[0] }); let e;
    try { await exportBilling(f.r, req(), 'r3-partial-echo', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('E2E: an uncorrelated request (refreshing nothing of ours) and a list entry of another component: unknown', async t => {
    // 0.18.30: the event source must not be an initFormData sibling either (that is sibling_event, billing-live-r30).
    for (const [cfg, reason] of [[{ contractRefs: [], contractSource: 'nxCmpNotInInitFormData0000000000001' }, 'uncorrelated'], [{ contractId: 'nxCmpSomeOtherComponent000000000001' }, 'uncorrelated']]) {
      const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, ...cfg }); let e;
      try { await exportBilling(f.r, req(), 'r3-uncorrelated', () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE', JSON.stringify(cfg)); assert.equal(e.report_failure.check_list.network.contract.reason, reason, JSON.stringify(cfg)); assert.equal(f.processed.length, 0); await f.clean();
    }
  });
});

test('0.18.27 R3-2: the field is parsed into a true entry-to-option bijection', async t => {
  await t.test('the reviewer\'s overlapping labels: one composite source entry never satisfies two rendered labels', () => {
    assert.deepEqual([parseComponentList(`K1${SOH}1001/2002`, ['1001', '1001/2002']).reason, parseComponentList(`K1${SOH}1001/2002${SOH}K2${SOH}1001`, ['1001', '1001/2002']).ok], ['entry_mismatch', true]);
  });
  await t.test('the reviewer\'s placeholder alias: an unrendered real row is never taken for the placeholder', () => {
    assert.equal(parseComponentList(`K1${SOH}1001${SOH}K2${SOH}2002`, ['None', '1001']).reason, 'entry_mismatch');
    assert.equal(parseComponentList(`K0${SOH}None${SOH}K1${SOH}1001`, ['None', '1001']).ok, true);
    assert.equal(parseComponentList(`K0${SOH}None${SOH}None${SOH}K1${SOH}1001`, ['None', '1001']).reason, 'placeholder_mismatch');
  });
  await t.test('the reviewer\'s conflicting decodings: a raw reading and an HTML reading that disagree are unknown', () => {
    const hidden = labels[1].replace(/\//g, '&#47;');
    assert.equal(parseComponentList(`K1${SOH}${labels[0]}${SOH}K2${SOH}${hidden}`, labels.slice(0, 1)).reason, 'decoding_conflict');
    assert.equal(parseComponentList(embedText({ embedMode: 'html' }, labels), labels).decoding, 'html', 'an HTML-only list has one reading');
    assert.equal(parseComponentList(embedText({ embedMode: 'escaped_json' }, labels), labels).decoding, 'json');
  });
  await t.test('separators must share one template; an extra, missing or duplicated entry is unknown', () => {
    const three = [...labels, '100000000000000/200000000000003A - 10/27/2026']; assert.equal(parseComponentList(`K1${SOH}${three[0]}${SOH}K2${SOH}${three[1]}|K3;${three[2]}`, three).reason, 'separator_mismatch');
    assert.equal(parseComponentList(soh([...labels, '100000000000000/200000000000009A - 10/31/2026']), labels).reason, 'entry_mismatch');
    assert.equal(parseComponentList(soh(labels.slice(0, 1)), labels).reason, 'entry_mismatch');
    assert.equal(parseComponentList(soh([labels[0], labels[0], labels[1]]), labels).reason, 'entry_mismatch');
    assert.deepEqual([parseComponentList(soh(labels), labels).ok, parseComponentList(soh(labels), labels).separator_template], [true, '\\u0001A9\\u0001']);
  });
});

test('0.18.27 R3-3: later chunks and observation gaps make the coverage unknown', async t => {
  await t.test('the reviewer\'s later disjoint chunk: a second update for the component is a later update', () => {
    assert.equal(evidence([init(), event(nxq(labels.slice(0, 1))), event(nxq(labels.slice(1)), { at: 30 })], labels.slice(0, 1)).reason, 'later_update');
  });
  await t.test('gaps in the listing window: dropped, oversize, unreadable, timed out (and a gap before the dates does not count)', () => {
    for (const kind of ['dropped', 'oversize', 'unreadable']) assert.equal(evidence([init(), event(nxq(labels))], labels, { gaps: [{ at: 15, kind }] }).reason, 'observation_gap', kind);
    assert.equal(evidence([init(), event(nxq(labels))], labels, { timedOut: 1 }).reason, 'observation_gap');
    assert.equal(evidence([init(), event(nxq(labels))], labels, { gaps: [{ at: 5, kind: 'dropped' }] }).ok, true);
    const bad = bodyRecord('not json', 20, '/x', { op: 'handleComponentEvent' });
    assert.equal(evidence([init(), event(nxq(labels)), bad]).reason, 'observation_gap', 'an unparsable handleComponentEvent body');
  });
  const resp = (pathName, body, { headers = { 'content-type': 'application/json' }, sizes = null, post = '', fail = false, hang = false } = {}) => {
    const r = { url: () => origin + pathName, status: () => 200, headers: () => headers, bodyCalls: 0,
      request: () => ({ resourceType: () => 'fetch', method: () => 'POST', url: () => origin + pathName, timing: () => ({ startTime: Date.now() }), postData: () => post, sizes: async () => sizes ?? { responseBodySize: Buffer.byteLength(body) } }),
      body: async () => { r.bodyCalls++; if (fail) throw new Error('synthetic read failure'); if (hang) return new Promise(() => {}); return Buffer.from(body); } };
    return r;
  };
  const listing = () => { const p = new EventEmitter(), o = listObserver(p); o.start(); return { p, o }; };
  const ev = (texts = labels) => JSON.stringify({ status: 'OK', components: [{ id: ID, text: nxq(texts) }] });
  const run = async (o, texts = labels) => { const r = await o.evidence(texts, Date.now(), { picker: PICKER, labels: [] }); o.stop(); return r; };
  await t.test('the observer: one correlated response proves the list', async () => {
    const { p, o } = listing(); o.markDates(); p.emit('response', resp('/avatarnx-services/web/server/handleComponentEvent', ev(), { post: JSON.stringify({ componentId: ID }) })); // 0.18.32: POST, a typed reference
    const r = await run(o); assert.deepEqual([r.contract.ok, r.contract.detail.confirmed_by_init], [true, false]);
  });
  await t.test('the reviewer\'s 400-record cap hiding a later list: dropped, unknown', async () => {
    const { p, o } = listing(); o.markDates(); p.emit('response', resp('/avatarnx-services/web/server/handleComponentEvent', ev(labels.slice(0, 1)), { post: ID }));
    for (let i = 0; i < 400; i++) p.emit('response', resp('/x/' + i, '{}'));
    await new Promise(r => setTimeout(r, 50)); for (let i = 0; i < 20; i++) p.emit('response', resp('/y/' + i, '{}'));
    const r = await run(o, labels.slice(0, 1)); assert.equal(r.contract.reason, 'observation_gap'); assert.ok(r.diag.counts.dropped >= 1);
  });
  await t.test('the reviewer\'s oversize body without Content-Length: never read, a gap', async () => {
    const { p, o } = listing(); o.markDates(); p.emit('response', resp('/avatarnx-services/web/server/handleComponentEvent', ev(), { post: ID }));
    const big = resp('/z', '', { headers: { 'content-type': 'application/json' }, sizes: { responseBodySize: 2000001 } }); p.emit('response', big);
    const r = await run(o); assert.equal(big.bodyCalls, 0, 'the body is never materialized'); assert.deepEqual([r.contract.reason, r.diag.counts.oversize], ['observation_gap', 1]);
  });
  await t.test('an unreadable body and a read that never settles: gaps', async () => {
    const a = listing(); a.o.markDates(); a.p.emit('response', resp('/avatarnx-services/web/server/handleComponentEvent', ev(), { post: ID })); a.p.emit('response', resp('/q', '{}', { fail: true }));
    assert.equal((await run(a.o)).contract.reason, 'observation_gap');
    const b = listing(); b.o.markDates(); b.p.emit('response', resp('/avatarnx-services/web/server/handleComponentEvent', ev(), { post: ID })); b.p.emit('response', resp('/h', '{}', { hang: true }));
    const r = await run(b.o); assert.equal(r.contract.reason, 'observation_gap'); assert.equal(r.diag.counts.timed_out + r.diag.counts.unreadable, 1, 'a read that never settles is a gap (timed out or unreadable at its 5 s bound)');
  });
  await t.test('the reviewer\'s binary and other-host socket frames are not read', async () => {
    const p = new EventEmitter(), o = listObserver(p); o.start(); const ws = new EventEmitter(); ws.url = () => origin.replace('https:', 'wss:') + '/hub'; p.emit('websocket', ws); ws.emit('framereceived', { payload: Buffer.from(labels.join(' ')) });
    const other = new EventEmitter(); other.url = () => 'wss://synthetic-other.example/hub'; p.emit('websocket', other); other.emit('framereceived', { payload: labels.join(' ') });
    const r = await run(o); assert.equal(r.contract.ok, false); assert.deepEqual([r.diag.counts.binary_frames, r.diag.counts.other_host_sockets], [1, 1]);
  });
  await t.test('E2E: a later chunk for the component, and an echo of the component after the panel opened: unknown', async t => {
    for (const cfg of [{ apiLateMs: 700, apiLateChecks: ['1003'] }, { contractEcho: 300 }]) {
      const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, ...cfg }); let e;
      try { await exportBilling(f.r, req(), 'r3-later', () => {}, opt); } catch (x) { e = x; }
      assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE', JSON.stringify(cfg)); // 0.18.28: the component is identified by its list, so a page-2 chunk the DOM also rendered leaves no matching entry (entry_mismatch);
      // an identical second update is a later update. Either way the coverage is unknown before Process.
      assert.ok(['later_update', 'entry_mismatch'].includes(e.report_failure.check_list.network.contract.reason), JSON.stringify(cfg)); assert.equal(f.processed.length, 0); await f.clean();
    }
  });
});

test('0.18.27 R3-4: the Discard guard exempts only approved internal controls', async t => {
  await t.test('E2E: the reviewer\'s foreign textarea inside the typed date widget leaves the form open', async t => {
    let added = 0;
    const f = await sharedFixture(t, { checks: ['1001'], primeng: true, listApi: false, pageHook: async p => {
      const loc = p.locator.bind(p); p.locator = (s, ...a) => { const l = loc(s, ...a); if (s.startsWith('[id="nxSubmitButton_')) { const eh = l.elementHandle.bind(l); l.elementHandle = async (...a) => { const h = await eh(...a), ev = h.evaluate.bind(h); h.evaluate = async (fn, arg) => { if (fn.name === 'pinnedDiscard') { added++; await p.evaluate(() => { const n = document.createElement('textarea'); n.value = 'SYNTHETIC FOREIGN STAFF NOTE'; document.querySelector('.p-calendar').appendChild(n); }); } return ev(fn, arg); }; return h; }; } return l; };
    } }); let e;
    try { await exportBilling(f.r, req({ start_date: '2026-10-01', end_date: '2026-10-07' }), 'r3-own-widget', () => {}, opt); } catch (x) { e = x; }
    assert.equal(added, 1); assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.form_hygiene, 'left_open'); assert.deepEqual([f.closed[0].discards, f.processed.length], [0, 0]);
    assert.ok(e.report_failure.discard_surface.controls.some(c => c.kind === 'textarea' && c.change === 'new' && c.counted && c.approved === null)); await f.clean();
  });
  await t.test('the reviewer\'s in-page probes: hidden-then-shown work, an edited email input and an edited select are foreign', async t => {
    const { chromium } = await import('playwright'); const b = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => b.close()); const p = await b.newPage();
    for (const [kind, html, mutate, change] of [['hidden_to_shown', '<textarea id="x" style="display:none">SYNTHETIC DRAFT</textarea>', "document.querySelector('#x').style.display='block'", 'shown'],
      ['email', '<input type="email" id="x">', "document.querySelector('#x').value='synthetic@example.test'", 'edited'], ['date', '<input type="date" id="x">', "document.querySelector('#x').value='2026-10-01'", 'edited'],
      ['tel', '<input type="tel" id="x">', "document.querySelector('#x').value='5550100'", 'edited'], ['select', '<select id="x"><option>A</option><option>B</option></select>', "document.querySelector('#x').value='B'", 'edited']]) {
      await p.setContent('<main>' + html + '<button id="nxSubmitButton_USER_Report903">Process</button></main><button onclick="window.discarded=true;document.querySelector(\'main\').remove()">Discard</button>');
      const m = await p.$('main'), sf = await m.evaluateHandle(pinSurface), sub = await p.$('[id^="nxSubmit"]'), d = await p.$('body>button'); await p.evaluate(s => (new Function(s))(), mutate);
      const r = await sub.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903', sf, [], []]);
      assert.equal(r.refused, 'surface_changed', kind); assert.equal(r.controls[0].change, change, kind); assert.equal(await p.evaluate(() => window.discarded ?? false), false, kind);
    }
  });
});

test('0.18.27 R3-5: linked and unlinked picker ownership are proved the same way, the panel shell included', async t => {
  const { chromium } = await import('playwright'); const b = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => b.close());
  const css = linked => ({ panel: '.p-dropdown-panel', scroller: '.p-scroller', loading: '.p-scroller-loader', linked });
  await t.test('the reviewer\'s stale linked relation: another open owner of the same list is refused, nothing is clicked', async () => {
    const p = await b.newPage();
    await p.setContent('<div class="p-dropdown" id="check"><input role="combobox" aria-controls="list"></div><div class="p-dropdown p-dropdown-open" id="other"><input role="combobox" aria-controls="list"></div><div class="p-dropdown-panel"><ul role="listbox" id="list"><li role="option" onclick="window.foreignClicks=(window.foreignClicks||0)+1">1001</li></ul></div>');
    const list = await p.$('#list'), d = await p.$('#check'), shell = await p.$('.p-dropdown-panel');
    assert.deepEqual(await list.evaluate(pickerStep, [d, css(true), { scroll: 'none' }, shell]), { owner: 'owner_changed' });
    assert.deepEqual(await list.evaluate(pickerStep, [d, css(true), { scroll: 'none', pick: '1001' }, shell]), { owner: 'owner_changed' }); assert.equal(await p.evaluate(() => window.foreignClicks ?? 0), 0);
    await p.evaluate(() => { document.querySelector('#other').classList.remove('p-dropdown-open'); document.querySelector('#check').classList.add('p-dropdown-open'); });
    assert.deepEqual(await list.evaluate(pickerStep, [d, css(true), { scroll: 'none' }, shell]), { owner: 'aria_mismatch' }, 'a relation shared with another picker is ambiguous');
    await p.evaluate(() => document.querySelector('#other input').removeAttribute('aria-controls'));
    assert.deepEqual(await list.evaluate(pickerStep, [d, css(true), { scroll: 'none', pick: '1001' }, shell]), { owner: 'ok', clicked: true }); assert.equal(await p.evaluate(() => window.foreignClicks), 1);
    assert.deepEqual(await list.evaluate(pickerStep, [d, css(true), { scroll: 'none' }]), { owner: 'replaced' }, 'without the pinned shell nothing is proved');
  });
  await t.test('the reviewer\'s replaced panel shell (pinned list moved into a new shell) is refused', async () => {
    const p = await b.newPage();
    await p.setContent('<div class="p-dropdown p-dropdown-open" id="check"><input role="combobox"></div><div class="p-dropdown-panel" id="old"><ul role="listbox" id="list"><li role="option">1001</li></ul></div>');
    const list = await p.$('#list'), d = await p.$('#check'), shell = await p.$('#old');
    assert.equal((await list.evaluate(pickerStep, [d, css(false), { scroll: 'none' }, shell])).owner, 'ok');
    await p.evaluate(() => { const pn = document.createElement('div'); pn.className = 'p-dropdown-panel'; pn.id = 'replacement'; pn.appendChild(document.querySelector('#list')); document.querySelector('#old').replaceWith(pn); });
    assert.deepEqual(await list.evaluate(pickerStep, [d, css(false), { scroll: 'none' }, shell]), { owner: 'replaced' });
  });
});

test('0.18.27 R3-6: diagnostics carry fixed names and counts only, at construction and in the durable sanitizer', async t => {
  await t.test('the reviewer\'s dynamic keys, target, path segment and hostname never survive', () => {
    const rec = responseRecord({ [markers[0]]: { [markers[1]]: 'plain value' }, target: markers[2], components: [{ text: 'X'.repeat(220) }] }, 30, `/${markers[3]}/profile`);
    const r = networkEvidence([rec], labels, { datesAt: 10, openedAt: 50 }, [{ at: 40, host: markers[4], path: `/${markers[3]}/x`, type: 'fetch', media: 'application/json', size: 9 }]);
    noMarkers(r, 'construction'); assert.ok(r.shape[0].keys.includes('key_1')); assert.deepEqual([r.shape[0].path, r.other_origin[0].host], ['/AAAAAAAAAAAAAAA/AAAAAAA', 'other_origin_1']);
    const raw = { ...r.counts, shape: [{ ...r.shape[0], keys: [markers[0]], targets: [markers[2]], path: `/${markers[3]}/profile`, host: markers[4], arrays: [{ path: `${markers[0]}[]`, length: 1 }], objects: [{ path: markers[1], length: 1, first: [{ key: markers[1], type: 'string', matches: null }] }] }], other_origin: [{ host: markers[4], path: `/${markers[3]}`, type: 'fetch', content: 'application/vnd.synthetic-other.example+json', size: 1 }] };
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: raw } }); noMarkers(kept, 'durable sanitizer');
    noMarkers(listEvidenceDetail({ options: 1, network: raw }), 'result sanitizer'); noMarkers(listEvidenceDetail({ network: { evidence: 'component_list', field: markers[0], correlation: markers[1] } }), 'evidence sanitizer');
  });
  await t.test('E2E: the reviewer\'s persisted response names: neither a successful queued job nor a failed one keeps them', async t => {
    for (const [cfg, state] of [[{}, 'complete'], [{ listApi: false }, 'failed']]) {
      const f = await sharedFixture(t, { checks: ['1001'], primeng: true, ...cfg, pageHook: async p => { await p.route('**/api/formstate', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ [markers[0]]: 'X'.repeat(220) + ' 1001', target: markers[2] }) })); },
        formHook: "const old=window.primeList;window.primeList=(d,n,items)=>{old(d,n,items);if(n==='Check/EFT Number')setTimeout(()=>fetch('/api/formstate').catch(()=>{}),500);};" }), { q, store } = queueFor(t, f);
      const j = await q.wait(q.submit(req({ start_date: '2026-10-01', end_date: '2026-10-07' })).id);
      assert.equal(j.state, state); noMarkers(store.job(j.id), `saved ${state} job`); await f.clean();
    }
  });
  await t.test('E2E: diagnose_list_source (HTTP only, Check/EFT only) adds the value-free bound field structure, also on success', async t => {
    assert.throws(() => req({ diagnose_list_source: 'yes' }), e => e.code === 'INVALID_REQUEST'); assert.throws(() => billingFilters({ report: 'eob-summary', start_date: '2026-10-01', end_date: '2026-10-07', diagnose_list_source: true }, '2026-11-01'), e => e.code === 'INVALID_REQUEST');
    assert.equal('diagnose_list_source' in req({ diagnose_list_source: false }), false);
    const f = await sharedFixture(t, { checks: labels, primeng: true, fileCheckFn: l => l.split(' - ')[0] });
    const out = await exportBilling(f.r, req({ diagnose_list_source: true }), 'r3-diagnose', () => {}, opt);
    assert.equal(out.checks.list_evidence, 'component_list'); const s = out.checks.list_source;
    assert.deepEqual([s.entries, s.separator_template, s.format], [2, '&', 'nx_query']); assert.ok(s.masked_prefix.startsWith('999999999999999/999999999999999A=999999999999999/999999999999999A - 99/99/9999&'), s.masked_prefix);
    assert.deepEqual(s.digit_runs.find(([n]) => n === 15), [15, 8]); assert.ok((JSON.stringify(s).replace(/\\\\u[0-9A-F]{4}/g, '~').match(/\d{6,}/g) ?? []).every(r => /^9+$/.test(r))); await f.clean();
  });
});

test('0.18.27 R3-7: every final message states the list coverage; backfill reports it', async t => {
  await t.test('the reviewer\'s unknown empty-only and placeholder-only jobs; a complete success', async t => {
    for (const [cfg, extra, state, re] of [[{ checks: ['1001'], primeng: true, listApi: false, emptyCheck: '1001' }, { accept_unknown_coverage: true }, 'complete', /Check-list coverage: UNKNOWN/],
      [{ checks: ['None'], primeng: true, listApi: false }, { accept_unknown_coverage: true }, 'failed', /Check-list coverage: UNKNOWN/], [{ checks: ['1001'], primeng: true }, {}, 'complete', /Check-list coverage: complete\./]]) {
      const f = await sharedFixture(t, cfg), { q } = queueFor(t, f);
      const j = await q.wait(q.submit(req({ start_date: '2026-10-01', end_date: '2026-10-07', ...extra })).id);
      assert.equal(j.state, state); assert.match(j.message, re); assert.equal(f.processed.filter(s => s['Check/EFT Number'] === 'None').length, 0); await f.clean();
    }
  });
});

test('0.18.27 R2-5 (reviewer\'s binding probe, still closed): a bound proof is captured; the same digest on other bytes refuses atomically', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-r3-binding-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const def = BILLING_EXPORTS['check-eft'], filters = { report: 'check-eft', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'file' };
  const make = async (st, n = 1) => {
    const id = randomUUID(), files = [];
    for (let i = 1; i <= n; i++) {
      const name = `check-eft_${filters.start_date}_${filters.end_date}_${id}_check${String(i).padStart(2, '0')}.xlsx`, f = path.join(dir, name);
      await writeFile(f, fileBytes('xlsx', def.label, 'Date Range: 10/1/2026 - 10/31/2026', String(1000 + i)));
      const v = await verifyFile(f, 'xlsx', def, filters, String(1000 + i)), data = await readFile(f), c = { name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), check_ordinal: i, identity_digest: v.identity_digest };
      files.push(c); await writeFile(f + '.json', JSON.stringify({ ...filters, ...c, format: 'xlsx', provider, source: def.label, date_basis: def.date_basis, title_verified: true, date_range_verified: true, check_identity_verified: true, generated_at: '2026-11-02T00:00:00.000Z' }));
    }
    const j = { id, state: 'failed', filters, partial: { checks_listed: n, list_evidence: 'component_list', list_coverage: 'complete', completed: files } }; st.save(j); return j;
  };
  const st = new Store(':memory:'); t.after(() => st.close());
  const ok = await make(st), res = await backfillCapture(st, dir, { job_id: ok.id }); assert.deepEqual([res.captured[0].state, res.list_coverage], ['captured', 'complete']);
  const bad = await make(st, 2), second = bad.partial.completed[1]; second.identity_digest = bad.partial.completed[0].identity_digest; st.save(bad);
  await writeFile(path.join(dir, second.name + '.json'), JSON.stringify({ ...filters, ...second, format: 'xlsx', provider, source: def.label, date_basis: def.date_basis, title_verified: true, date_range_verified: true, check_identity_verified: true }));
  await assert.rejects(backfillCapture(st, dir, { job_id: bad.id }), e => e.code === 'BILLING_CAPTURE_REFUSED' && e.refused.some(x => x.reason === 'reverify_failed'));
  assert.equal(st.batch(bad.id + '-c1'), null); assert.equal(st.batch(bad.id + '-c2'), null);
});
