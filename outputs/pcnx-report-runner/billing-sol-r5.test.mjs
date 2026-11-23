import './test-routing-exemption.mjs';
// 0.18.35: repository regressions for the Sol round-5 findings on 0.18.34 (R5-1 ... R5-6), adapted from the reviewer's probes
// (work/sol-review-r5/*.mjs) with the FIXED (fail-closed) behaviour asserted, plus the live 0.18.34 shape (job ac3c0cc8: sibling_event
// through the provider row's id, an aria link under the documented transform, an unrecognized request envelope) as the positive
// control. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { sharedFixture, CHECK_COMPONENT_ID } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence as proof, contractRecord as rec, listObserver, formDomIndex, pinSurface, pinnedDiscard } from './billing-export.mjs';
import { correlationShape, reportFailure } from './report-diagnostics.mjs';
import { origin } from './report.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const star = id => id.replace(/\./g, '*');
const C = 'NXA1.23~4567890,CHCK_EFTLIST_SELECT', S = 'NXQ7.11~3334445,PROV_AGENCYS_SELECT', T = 'NXQ7.12~3334446,OTHR_SUBCOMP_FIELDX', X = 'NXZ9.99~9999999,UNREGISTERED_EVENT';
const L = ['1001', '2002'], q = ls => ls.map(l => l + '=' + l).join('&');
const init = (cs = [{ id: C }, { id: S }, { id: T }]) => rec({ components: cs }, 1, { op: 'initFormData' });
const evt = (post = JSON.stringify({ componentId: C }), opts = {}) => rec({ components: [{ id: C, text: q(L.slice(0, 1)) }] }, 20, { post, requestAt: 11, ...opts });
const OPERATED = [{ role: 'mode', from: 2, to: 4, edited: true }, { role: 'date', from: 5, to: 7, edited: true }, { role: 'date', from: 8, to: 9, edited: true }, { role: 'provider', from: 10, to: 12, edited: true }];
const CHECK = { tokens: [C], attrs: ['id'], owner: 'check', role: 'widget', n: 3 };
const index = (entries = [CHECK], extra = {}) => ({ entries, extras: [], hidden: [], ancestors: [], truncated: false, extras_truncated: false, ...extra });
const ctx = { datesAt: 9.5, picker: { dd: { id: C }, ancestors: [] }, labels: ['Check/EFT Number'], operated: OPERATED, gaps: [], timedOut: 0 };
const run = (seen, over = {}) => proof(seen, L.slice(0, 1), { ...ctx, ...over });
const corr = r => r.correlation ?? r.correlation_diag;
const results = r => Object.fromEntries(corr(r).comparisons.map(x => [x.check, x.result]));
const refused = (r, reason) => { assert.equal(r.ok, false, JSON.stringify(r.detail)); if (reason) assert.equal(r.reason, reason); };
const noRaw = (x, what) => { const s = JSON.stringify(x); for (const id of [C, S, T, X, star(C), star(S)]) assert.ok(!s.includes(id), `${what}: never a raw component id`); };
// The live 0.18.34 shape (job ac3c0cc8): the check picker's combobox aria-labelledby = label-<C*>, the provider label row carrying the
// sibling's id (row_id), the 6-key JSON request naming the sibling under 'value' and five unallowlisted keys (no target key).
const LIVE_PICKER = { dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [['aria-labelledby', `label-${star(C)}`]], data: [] }, ancestors: ['', '', '', ''], label: null };
const LIVE_INDEX = index([{ tokens: [`label-${star(C)}`], attrs: ['aria-labelledby'], owner: 'check', role: 'widget', label: false, n: 3 }, { tokens: [S], attrs: ['id'], owner: 'op:3:box', role: 'box', label: false, n: 9 }]);
const LIVE_BODY = JSON.stringify({ k1: 'x', k2: 'y', k3: 1, value: S, k4: '', k5: 'z' });
const live = (post = LIVE_BODY, over = {}) => run([init(), evt(post)], { picker: LIVE_PICKER, domIndex: LIVE_INDEX, ...over });

test('0.18.35 the live 0.18.34 shape still certifies (positive control)', async t => {
  await t.test('sibling_event / sibling_dom (row_id, provider), aria link normalized, envelope unrecognized and recorded', () => {
    const r = live();
    assert.deepEqual([r.ok, r.detail.correlation, r.detail.sibling_match, r.detail.sibling_attr, r.detail.sibling_role, r.detail.link, r.detail.link_normalization], [true, 'sibling_event', 'sibling_dom', 'row_id', 'provider', 'aria', 'normalized']);
    const c = r.correlation_diag; assert.deepEqual(c.request.envelope, { kind: 'unrecognized', target_key: null, ref_paths: ['value'], ref_key_class: 'other', index_refs: 0, contradiction: null });
    assert.equal(results(r).request_envelope_consistent, 'skipped'); assert.equal(c.request.mutation_marks_missing, 4);
    assert.deepEqual(c.link_collisions, { outside_check: 0, labels: 0, picker_other_components: 0, aliases: 0 }); noRaw(c, 'live');
    const k = correlationShape(c); assert.deepEqual([k.request.envelope.kind, k.request.envelope.ref_paths, k.link_collisions.aliases, k.hidden_route], ['unrecognized', ['value'], 0, 'diagnostic_only']); noRaw(k, 'sanitized');
  });
  await t.test('the same with the sibling under a recognized target key: envelope recognized, request_envelope_consistent pass', () => {
    const r = live(JSON.stringify({ eventSource: S, value: 'x' }));
    assert.deepEqual([r.ok, corr(r).request.envelope.kind, corr(r).request.envelope.target_key, corr(r).request.envelope.ref_key_class, results(r).request_envelope_consistent], [true, 'recognized', 'eventSource', 'target', 'pass']);
  });
  await t.test('init_dependency: the masked key paths where C and the sibling name each other in initFormData', () => {
    const r = run([init([{ id: C, refresh: { on: [S] } }, { id: S }, { id: T }]), evt(LIVE_BODY)], { picker: LIVE_PICKER, domIndex: LIVE_INDEX });
    assert.equal(r.ok, true); const d = corr(r).init_dependency;
    assert.deepEqual([d.component_in_init, d.sibling_in_init, d.component_names_sibling.length, d.sibling_names_component], [true, true, 1, []]); assert.match(d.component_names_sibling[0], /^refresh\.key_\d+$/);
    noRaw(correlationShape(corr(r)), 'init_dependency');
  });
});

test('0.18.35 R5-1 the request envelope: decisive contradictions refuse', async t => {
  for (const [name, post, ct, kind] of [
    ['an unregistered event source plus an exact stale-cache C (JSON)', JSON.stringify({ componentId: X, eventType: 'blur', staleCache: C }), 'application/json', 'target_names_other'],
    ['an unregistered event source plus C nested in a cache object', JSON.stringify({ componentId: X, cache: { old: [C] } }), 'application/json', 'target_names_other'],
    ['an unregistered event source plus a percent-encoded cached C (form)', 'componentId=' + encodeURIComponent(X) + '&cached=' + encodeURIComponent(C), 'application/x-www-form-urlencoded', 'target_names_other'],
    ['no target key, C only under a cache key', JSON.stringify({ eventType: 'blur', staleCache: C }), 'application/json', 'cache_only_reference'],
    ['no target key, C only nested under a cache object', JSON.stringify({ cache: { old: [C] } }), 'application/json', 'cache_only_reference'],
    ['no target key, C only as a cached form field', 'cached=' + encodeURIComponent(C), 'application/x-www-form-urlencoded', 'cache_only_reference'],
    ['componentIndex disagrees with the exact C', JSON.stringify({ componentId: C, componentIndex: 1 }), 'application/json', 'index_conflict'],
    ['an unregistered id under target while the reference is C', JSON.stringify({ target: X, value: C }), 'application/json', 'target_names_other']]) {
    await t.test(`unknown: ${name} -> envelope_contradiction (${kind})`, () => {
      const r = run([init(), evt(post, { ct })]); refused(r, 'envelope_contradiction');
      assert.deepEqual([corr(r).request.envelope.contradiction, results(r).request_envelope_consistent], [kind, 'fail']); noRaw(correlationShape(corr(r)), name);
    });
  }
  await t.test('two initFormData definitions give index 0 different components -> envelope_contradiction (index_conflict), never component_index', () => {
    const r = run([init([{ id: C }, { id: S }]), init([{ id: T }, { id: S }]), evt(JSON.stringify({ componentIndex: 0 }))]);
    refused(r, 'envelope_contradiction'); assert.deepEqual([corr(r).request.envelope.contradiction, corr(r).request.init_definitions], ['index_conflict', 2]);
  });
  await t.test('an index resolving to the same component in every definition still correlates (component_index)', () => {
    const r = run([init([{ id: C }, { id: S }]), init([{ id: C }, { id: T }]), evt(JSON.stringify({ componentIndex: 0 }))]);
    assert.deepEqual([r.ok, r.detail.correlation, corr(r).request.envelope.kind], [true, 'component_index', 'recognized']);
  });
  await t.test('an index naming C while componentId names an unregistered id -> envelope_contradiction', () => {
    refused(run([init(), evt(JSON.stringify({ componentId: X, componentIndex: 0 }))]), 'envelope_contradiction');
  });
  await t.test('a non-id value under a target key decides nothing (\'source\': a word)', () => {
    const r = run([init(), evt(JSON.stringify({ source: 'user', componentId: C }))]); assert.deepEqual([r.ok, r.detail.correlation], [true, 'component']);
  });
  await t.test('INTERIM (documented; 0.18.36 makes the envelope mandatory): C under an unrecognized key is recorded, not refused', () => {
    const r = run([init(), evt(JSON.stringify({ k1: 'x', value: C }))]);
    assert.deepEqual([r.ok, r.detail.correlation, corr(r).request.envelope.kind, corr(r).request.envelope.ref_paths], [true, 'component', 'unrecognized', ['value']]);
  });
  await t.test('an encoded JSON string is not interpreted (stays uncorrelated)', () => refused(run([init(), evt(JSON.stringify({ cache: JSON.stringify({ id: C }) }))]), 'uncorrelated'));
  await t.test('the durable sanitizer keeps the envelope value-free', () => {
    const r = run([init(), evt(JSON.stringify({ componentId: X, eventType: 'blur', staleCache: C }))]);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: r.reason, correlation: corr(r) } } } }).check_list.network.contract;
    assert.deepEqual([kept.reason, kept.correlation.request.envelope.contradiction, kept.correlation.request.envelope.target_key], ['envelope_contradiction', 'target_names_other', 'componentId']); noRaw(kept, 'kept');
  });
});

test('0.18.35 R5-1 the request-time cutoff is the last actual filter mutation', async t => {
  const ops = (mut, extra = {}) => OPERATED.map((o, i) => (i === 3 ? { ...o, lastMutationAt: mut, ...extra } : { ...o, lastMutationAt: o.from }));
  await t.test('a request issued after the provider operation started but before its final selection -> stale_request', () => {
    const r = run([init(), evt(JSON.stringify({ componentId: C }), { requestAt: 11 })], { operated: ops(12) }); refused(r, 'stale_request');
    assert.deepEqual(corr(r).request.vs_operations[3], { role: 'provider', edited: true, after_start: true, after_last_mutation: false });
  });
  await t.test('a request at or after the final selection certifies; every mark present', () => {
    const r = run([init(), evt(JSON.stringify({ componentId: C }), { requestAt: 12 })], { operated: ops(12) });
    assert.deepEqual([r.ok, corr(r).request.mutation_marks_missing, corr(r).request.vs_operations.every(o => o.after_last_mutation)], [true, 0, true]);
  });
  await t.test('an operation that did not edit the filter does not move the cutoff', () => {
    const r = run([init(), evt(JSON.stringify({ componentId: C }), { requestAt: 11 })], { operated: ops(30, { edited: false }) }); assert.equal(r.ok, true);
  });
});

test('0.18.35 R5-2 the hidden-state route is diagnostic only', async t => {
  const h = { tokens: [S], attrs: ['name'], owner: 'op:3', group: 7, role: 'hidden_input', n: 50 }, core = { ...h, owner: 'other', role: 'other' };
  const he = (hidden = [h], extra = {}) => run([init(), evt(JSON.stringify({ componentId: S }))], { domIndex: index([CHECK, core], { hidden }), ...extra });
  await t.test('an unrelated hidden change in the latest edited window -> uncorrelated, would_bind recorded', () => {
    const r = he(); refused(r, 'uncorrelated'); assert.deepEqual([corr(r).hidden_route, corr(r).hidden_binding.would_bind, corr(r).sibling_match], ['diagnostic_only', true, null]);
  });
  await t.test('truncated extras never revive it', () => refused(he([h], { domIndex: index([CHECK, core], { hidden: [h], extras_truncated: true }) }), 'uncorrelated'));
  await t.test('a not-edited control (a prefilled date) never binds the sibling, even by its own attribute', () => {
    const own = { tokens: [S], attrs: ['name'], owner: 'op:1', role: 'widget', n: 6 };
    const r = run([init(), evt(JSON.stringify({ componentId: S }))], { domIndex: index([CHECK, own]), operated: OPERATED.map((o, i) => (i === 1 ? { ...o, edited: false } : o)) });
    refused(r, 'uncorrelated');
  });
});

test('0.18.35 R5-3 truncation refuses', async t => {
  await t.test('the actual formDomIndex drops an element with more than 50 extra tokens (one naming the sibling): extras_truncated, the proof refuses the binding', async t => {
    const b = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => b.close()); const p = await b.newPage();
    await p.setContent('<main><div class="p-dropdown" id="check"><input role="combobox"></div><div class="p-dropdown"><input id="mode" role="combobox"></div><div class="p-dropdown" id="provider"><input id="prov" role="combobox"></div></main>');
    await p.evaluate(({ C, S }) => { document.querySelector('#check').id = C; document.querySelector('#provider').setAttribute('data-nx-id', S); document.querySelector('#mode').className = [S, ...Array.from({ length: 50 }, (_, i) => 'synthetic' + i)].join(' '); }, { C, S });
    const root = await p.$('main'), check = await p.$('[id^="NXA1"]'), mode = await p.$('#mode'), prov = await p.$('#prov');
    const idx = await root.evaluate(formDomIndex, [check, [[mode], [prov]], null, []]); assert.deepEqual([idx.truncated, idx.extras_truncated], [false, true]);
    const r = proof([init([{ id: C }, { id: S }]), evt(JSON.stringify({ componentId: S }))], ['1001'], { datesAt: 9.5, picker: { dd: { id: C } }, operated: [{ role: 'mode', from: 2, edited: true }, { role: 'provider', from: 10, edited: true }], domIndex: idx });
    refused(r, 'uncorrelated'); assert.equal(corr(r).dom_index.extras_truncated, true);
  });
  await t.test('a truncated extras index never makes C\'s link unique -> link_collision', () => refused(run([init(), evt()], { domIndex: index([CHECK], { extras_truncated: true }) }), 'link_collision'));
  const response = (op, json, post, ct = 'application/json') => { const b = Buffer.from(JSON.stringify(json)), url = origin + '/avatarnx-services/web/server/' + op, rq = { resourceType: () => 'fetch', sizes: async () => ({ responseBodySize: b.length }), method: () => 'POST', postData: () => post, postDataBuffer: () => null, headers: () => ({ 'content-type': ct }), url: () => url, timing: () => ({ startTime: Date.now() }) }; return { url: () => url, request: () => rq, headers: () => ({ 'content-type': 'application/json' }), status: () => 200, body: async () => b }; };
  await t.test('a request body over 2 MB is an observation gap, never parsed from its prefix', async () => {
    const p = new EventEmitter(), o = listObserver(p); o.start(); p.emit('response', response('initFormData', { components: [{ id: C }, { id: S }] }, '{}')); await new Promise(r => setImmediate(r)); o.markDates();
    const head = 'componentId=' + encodeURIComponent(C) + '&padding=', post = head + 'A'.repeat(2000000 - head.length) + '&componentId=' + encodeURIComponent(S);
    p.emit('response', response('handleComponentEvent', { components: [{ id: C, text: '1001=1001' }] }, post, 'application/x-www-form-urlencoded'));
    const r = await o.evidence(['1001'], Date.now(), { picker: { dd: { id: C } }, operated: [] }); o.stop();
    refused(r.contract, 'observation_gap'); assert.ok(r.diag.counts.oversize >= 1);
  });
});

test('0.18.35 R5-4 internal-input eligibility is pinned at bind', async t => {
  const b = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => b.close()); const p = await b.newPage();
  for (const [name, html, code, discarded] of [
    ['a foreign input that later becomes a combobox inside the touched picker', '<div class="p-dropdown"><input id="touch" role="combobox"><input id="x"></div>', "const x=document.querySelector('#x');x.value='SYNTHETIC DRAFT';x.setAttribute('role','combobox')", false],
    ['a foreign input that later gains the filter class', '<div class="p-dropdown"><input id="touch" role="combobox"><input id="x"></div>', "const x=document.querySelector('#x');x.value='SYNTHETIC DRAFT';x.className='p-dropdown-filter'", false],
    ['a filter input pinned as internal at bind (positive)', '<div class="p-dropdown"><input id="touch" role="combobox"><input id="x" class="p-dropdown-filter"></div>', "document.querySelector('#x').value='FILTER'", true]]) {
    await t.test(`${name}: ${discarded ? 'discarded' : 'refused'}`, async () => {
      await p.setContent('<main>' + html + '<button id="nxSubmitButton_USER_Report903">Process</button></main><button onclick="window.discarded=true">Discard</button>'); await p.evaluate(() => { window.discarded = false; });
      const m = await p.$('main'), sf = await m.evaluateHandle(pinSurface), sub = await p.$('[id^="nxSubmit"]'), d = await p.$('body>button'), ts = [await p.$('#touch')];
      await p.evaluate(s => (new Function(s))(), code);
      const r = await sub.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903', sf, [], ts]);
      assert.equal(await p.evaluate(() => window.discarded), discarded); if (!discarded) assert.equal(r.refused, 'surface_changed');
    });
  }
  await t.test('a surface without the bind-time eligibility is unpinned (refused)', async () => {
    await p.setContent('<main><input id="a"><button id="nxSubmitButton_USER_Report903">Process</button></main><button>Discard</button>');
    const m = await p.$('main'), sub = await p.$('[id^="nxSubmit"]'), d = await p.$('body>button');
    const r = await sub.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903', { els: [], vals: [], vis: [], anc: [] }, [], []]);
    assert.deepEqual([r.refused, r.unpinned], ['surface_changed', true]);
  });
});

test('0.18.35 R5-5 / R5-6 canonical aliases and ARIA names', async t => {
  await t.test('a dotted id and its literal-star twin among the known components -> link_collision (aliases)', () => {
    const A = star(C), r = run([init([{ id: C }, { id: A }]), evt()], { picker: { dd: { id: 'label-' + A } }, domIndex: index([{ ...CHECK, tokens: ['label-' + A] }]) });
    refused(r, 'link_collision'); assert.equal(corr(r).link_collisions.aliases, 1);
  });
  await t.test('the documented transform without an alias still links', () => {
    const r = run([init(), evt()], { picker: { dd: { id: 'label-' + star(C) } }, domIndex: index([{ ...CHECK, tokens: ['label-' + star(C)] }]) }); assert.equal(r.ok, true);
  });
  await t.test('an arbitrary aria-* attribute name is reported as other (constructed and sanitized); a standard one is kept', () => {
    const raw = 'SyntheticPrivateName 734619 $123.45 11/03/2026', attr = 'aria-syntheticprivatename';
    const own = { tokens: [S], attrs: ['aria-labelledby'], owner: 'op:3', role: 'widget', n: 4 };
    const r = run([init(), evt(JSON.stringify({ componentId: S }))], { domIndex: index([CHECK, own, { tokens: [raw], attrs: [attr], owner: 'op:3', role: 'descendant', n: 6 }], { hidden: [{ tokens: [S, raw], attrs: ['name', attr], owner: 'op:3', group: 7, role: 'hidden_input', n: 50 }] }) });
    const c = corr(r), k = correlationShape(c);
    for (const x of [c, k]) { const s = JSON.stringify(x); assert.ok(!s.includes(raw)); assert.ok(!s.includes(attr)); assert.ok(s.includes('aria-labelledby')); }
  });
});

const filters = extra => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01'), opt = { pollMs: 100 };
const LL = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
const partialList = route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'OK', components: [{ id: CHECK_COMPONENT_ID, text: LL[0].split(' - ')[0] + '=' + LL[0] }], pageList: true, source: { total: 2, rows: LL.map(text => ({ text })) } }) });
const base = { checks: LL, primeng: true, primengDelayMs: 60000, primengItemPx: 60, fileCheckFn: l => l.split(' - ')[0] };
const SS = 'NXQ7.11~3334445,UNRELATED_CONTROL';
const fails = async (t, cfg, reason, extra = {}) => {
  const f = await sharedFixture(t, cfg); let e;
  try { await exportBilling(f.r, filters(extra), 'r5-negative', () => {}, opt); } catch (x) { e = x; }
  assert.deepEqual([e?.code, f.processed.length], ['CHECK_LIST_INCOMPLETE', 0]); assert.equal(e.form_hygiene, 'discarded');
  const contract = e.report_failure.check_list.network.contract; if (reason) assert.equal(contract.reason, reason); noRaw(e.report_failure, 'report_failure'); return { f, e, contract };
};
test('0.18.35 E2E: the reviewer\'s round-5 reproductions fail closed before Process', async t => {
  await t.test('R5-1 an exchange issued by the provider Clear before the final selection: stale_request', async t => {
    const { f } = await fails(t, { ...base, formHook: "const c0=window.clearProv;window.clearProv=()=>{c0();if(window.key==='check-eft'&&S.start&&S.end&&!window.earlyAsked){window.earlyAsked=true;window.listAsked=true;window.nxPost('handleComponentEvent',{componentId:CFG.checkComponentId,eventType:'blur'}).then(()=>{window.listReady=true;window.refresh();});}};", pageHook: async p => p.route('**/avatarnx-services/web/server/handleComponentEvent', partialList) }, 'stale_request');
    await f.clean();
  });
  await t.test('R5-1 a stale C carried under staleCache by an unregistered event: envelope_contradiction', async t => {
    const { f } = await fails(t, { ...base, contractSource: X, contractRefs: [], initIds: [CHECK_COMPONENT_ID, SS], formHook: "const np0=window.nxPost;window.nxPost=(op,b)=>np0(op,op==='handleComponentEvent'?{componentId:b.componentId,eventType:'blur',staleCache:CFG.checkComponentId}:b);", pageHook: async p => p.route('**/avatarnx-services/web/server/handleComponentEvent', partialList) }, 'envelope_contradiction');
    await f.clean();
  });
  await t.test('R5-1 a stale C in the refresh list of an unregistered event: envelope_contradiction', async t => {
    const { f } = await fails(t, { ...base, contractSource: X, contractRefs: [CHECK_COMPONENT_ID], initIds: [CHECK_COMPONENT_ID, SS], pageHook: async p => p.route('**/avatarnx-services/web/server/handleComponentEvent', partialList) }, 'envelope_contradiction');
    await f.clean();
  });
  await t.test('R5-2 prefilled dates are not edits: no date authority, nothing typed', async t => {
    const { f } = await fails(t, { ...base, prefill: { mode: true, dates: ['10/24/2026', '10/31/2026'] }, dateComposite: { id: SS, on: 'hidden' }, contractSource: SS, contractRefs: [], initIds: [CHECK_COMPONENT_ID, SS], pageHook: async p => p.route('**/avatarnx-services/web/server/handleComponentEvent', partialList) }, 'uncorrelated');
    assert.ok(f.closed.every(x => x.typed === 0)); await f.clean();
  });
  await t.test('R5-2 an unrelated hidden state change on picker open: uncorrelated (would_bind recorded)', async t => {
    const { f, contract } = await fails(t, { ...base, contractSource: SS, contractRefs: [], initIds: [CHECK_COMPONENT_ID, SS], dateComposite: { id: SS, on: 'parent' }, pageHook: async p => p.route('**/avatarnx-services/web/server/handleComponentEvent', partialList) }, 'uncorrelated');
    assert.deepEqual([contract.correlation.hidden_route, contract.correlation.hidden_binding.would_bind], ['diagnostic_only', true]); await f.clean();
  });
  await t.test('R5-6 an arbitrary ARIA attribute name never reaches the saved job', async t => {
    const attr = 'aria-syntheticprivatename', f = await sharedFixture(t, { checks: ['1001'], primeng: true, contractSource: SS, contractRefs: [], initIds: [CHECK_COMPONENT_ID, SS], providerAttr: [attr, SS] }), st = new Store(':memory:'), qu = new Queue(st, f.r, f.dir);
    t.after(() => { qu.closing = true; st.close(); });
    const j = await qu.wait(qu.submit(filters({ diagnose_list_source: true })).id), saved = JSON.stringify(st.job(j.id));
    assert.ok(!saved.includes(attr)); assert.ok(!saved.includes(SS)); await f.clean();
  });
});

test('0.18.35 E2E: the live shape (unrecognized envelope) still certifies; REPORT_MISMATCH carries the list evidence', async t => {
  const LS = 'NXA1.57~1112223,PROV_AGENCYS_SELECT', D = 'NXA1.31~2223334,BEGN_DATEFLD_ENTRYX', C2 = 'NXA1.23~4567890,CHCK_EFTLIST_SELECT';
  await t.test('the request names the sibling under \'value\' among unallowlisted keys: component_list, envelope unrecognized', async t => {
    const f = await sharedFixture(t, { checks: LL, primeng: true, fileCheckFn: l => l.split(' - ')[0], checkComponentId: C2, pickerIdMode: 'none', checkLabelId: `label-${star(C2)}`, contractRefs: [], contractSource: LS, initIds: [LS, D, 'd_start', 'd_end'], providerAttr: ['data-component-id', LS],
      formHook: "const np0=window.nxPost;window.nxPost=(op,b)=>np0(op,op==='handleComponentEvent'?{k1:'x',k2:'y',k3:1,value:b.componentId,k4:'',k5:'z'}:b);" });
    const out = await exportBilling(f.r, filters({ diagnose_list_source: true }), 'r5-live', () => {}, opt);
    const n = out.checks.list_evidence_detail.network, c = out.checks.list_source.correlation;
    assert.deepEqual([out.checks.list_evidence, out.checks.list_coverage, out.file_count, n.correlation, n.sibling_match, n.sibling_role], ['component_list', 'complete', 2, 'sibling_event', 'sibling_dom', 'provider']);
    assert.deepEqual([c.request.envelope.kind, c.request.envelope.contradiction, c.request.mutation_marks_missing], ['unrecognized', null, 0]);
    assert.ok(c.request.vs_operations.filter(o => o.edited).every(o => o.after_last_mutation === true)); noRaw(out, 'live'); await f.clean();
  });
  await t.test('REPORT_MISMATCH after a component_list listing (a file naming another check): the partial carries list_evidence_detail and list_source', async t => {
    const f = await sharedFixture(t, { checks: LL, primeng: true, fileCheckFn: l => (l === LL[1] ? '100000000000000/200000000000009A' : l.split(' - ')[0]), checkComponentId: C2, pickerIdMode: 'none', checkLabelId: `label-${star(C2)}`, contractRefs: [], contractSource: LS, initIds: [LS, D, 'd_start', 'd_end'], providerAttr: ['data-component-id', LS] }); let e;
    try { await exportBilling(f.r, filters({ diagnose_list_source: true }), 'r5-mismatch', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'REPORT_MISMATCH', e?.message); assert.ok('review_counts' in e.partial);
    assert.deepEqual([e.partial.list_evidence_detail?.network?.correlation, e.partial.list_source?.correlation?.sibling_match], ['sibling_event', 'sibling_dom']); noRaw(e.partial, 'partial'); await f.clean();
  });
});
