import './test-routing-exemption.mjs';
// 0.18.32: repository regressions for the Sol round-4 findings on 0.18.31 (R4-1 ... R4-6 and the message boundary), adapted from the
// reviewer's scratch probes (work/sol-review-r4/*.mjs) with the FIXED behaviour asserted. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { sharedFixture, CHECK_COMPONENT_ID } from './billing-fixture.mjs';
import { exportBilling, billingFilters, componentListEvidence as proof, contractRecord as rec, parseNxList, listObserver, pinSurface, pinnedDiscard, pickerStep, canonId } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';
import { origin } from './report.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const F = 'NXA1.23~4567890', C = F + ',CHCK_EFTLIST_SELECT', P = F + ',GROUP_MAIN', S = F + ',UNRELATED_CONTROL', PROV = F + ',PROV_AGENCYS_SELECT';
const L = ['100000000000000/200000000000001A - 10/25/2026', '100000000000000/200000000000002A - 10/26/2026'];
const q = ls => ls.map(l => l.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '') + '=' + l).join('&');
const star = id => id.replace(/\./g, '*');
const init = (comps = [{ id: C, label: 'Check/EFT Number' }, { id: S, label: 'SYNTHETIC unrelated field' }, { id: PROV }]) => rec({ components: comps }, 1, { op: 'initFormData' });
const evt = (post = JSON.stringify({ refresh: [C] }), opt = {}) => rec({ status: 'OK', components: [{ id: C, text: q(L.slice(0, 1)) }] }, 20, { post, requestAt: 11, ...opt });
const OPERATED = [{ role: 'mode', from: 2, to: 4, edited: true }, { role: 'date', from: 5, to: 7, edited: true }, { role: 'date', from: 8, to: 9, edited: true }, { role: 'provider', from: 10, to: 12, edited: true }];
const ctx = { datesAt: 9.5, picker: { dd: { id: C }, combo: null, ancestors: [] }, labels: ['Check/EFT Number'], operated: OPERATED, gaps: [], timedOut: 0 };
const run = (seen, over = {}, texts = L.slice(0, 1)) => proof(seen, texts, { ...ctx, ...over });
const refused = (r, reason) => { assert.equal(r.ok, false, JSON.stringify(r.detail)); if (reason) assert.equal(r.reason, reason); };
const filters = extra => billingFilters({ report: 'check-eft', start_date: '2026-10-24', end_date: '2026-10-31', ...extra }, '2026-11-01'), opt = { pollMs: 100 };
// The live shape (0.18.31 job baf30ab2): the check field's <label id="label-<C*>">, the provider picker's <label id="label-<S*>">,
// the request naming the provider picker's id under an unknown key.
const liveIndex = (extra = []) => ({ entries: [{ tokens: [`label-${star(C)}`], owner: 'check', label: true }, { tokens: ['v_Check_EFT_Number'], owner: 'check', label: false }, { tokens: [`label-${star(PROV)}`], owner: 'op:3', label: true }, ...extra], truncated: false });
const livePicker = { dd: { id: '', name: '', aria: [], data: [] }, combo: { id: '', name: '', aria: [], data: [] }, ancestors: ['QmFzZTY0', '', '', ''], label: { id: `label-${star(C)}`, for: '', text: 'Check/EFT Number' } };
const liveEvt = (post = JSON.stringify({ k1: 'x', k2: 'y', k3: 1, value: PROV, k4: '', k5: 'z' }), o = {}) => evt(post, o);
const live = (seen, over = {}) => run(seen, { picker: livePicker, domIndex: liveIndex(), ...over });

test('0.18.32 R4-1 request / filter authority', async t => {
  await t.test('the live shape: sibling_event bound by the provider picker\'s own <label id>, link label_attr', () => {
    const r = live([init(), liveEvt()]);
    assert.deepEqual([r.ok, r.detail.correlation, r.detail.sibling_match, r.detail.sibling_role, r.detail.link, r.detail.link_normalization], [true, 'sibling_event', 'sibling_label', 'provider', 'label_attr', 'normalized']);
    assert.equal(canonId(`label-${star(C)}`), C);
  });
  for (const [name, seen, over, reason] of [
    ['the reviewer\'s stale echo: an event source plus a cached C value', [init(), evt(JSON.stringify({ componentId: S, eventType: 'blur', staleCache: C }))], {}, 'uncorrelated'],
    ['an unrelated sibling with no structural binding (no timing promotion)', [init(), evt(JSON.stringify({ componentId: S, eventType: 'blur' }))], {}, 'uncorrelated'],
    ['a sibling of another form', [init([{ id: C }, { id: 'NXB8.88~7654321,UNRELATED_CONTROL' }]), evt(JSON.stringify({ componentId: 'NXB8.88~7654321,UNRELATED_CONTROL' }))], {}, 'uncorrelated'],
    ['a sibling bound to a control this pass did not edit', [init(), liveEvt()], { picker: livePicker, domIndex: liveIndex(), operated: OPERATED.map((o, i) => (i === 3 ? { ...o, edited: false } : o)) }, 'uncorrelated'],
    ['a sibling named by an element outside the operated control too', [init(), liveEvt()], { picker: livePicker, domIndex: liveIndex([{ tokens: [PROV], owner: 'other', label: false }]) }, 'uncorrelated'],
    ['an empty request body (no bodyless / single-response fallback)', [init(), evt('')], {}, 'no_request_body'],
    ['an unreadable request body', [init(), evt('', { postError: true })], {}, 'no_request_body'],
    ['a request issued before the last filter edit (arriving after the dates)', [init(), evt(JSON.stringify({ refresh: [C] }), { requestAt: 2 })], {}, 'stale_request'],
    ['a request without an issue time', [init(), evt(JSON.stringify({ refresh: [C] }), { requestAt: null })], {}, 'request_time_unknown'],
    ['a parent group holding several lists', [init([{ id: P, childComponentList: [{ id: C }, { id: F + ',OTHER_LIST' }] }]), evt(JSON.stringify({ componentId: P, eventType: 'blur' }))], {}, 'uncorrelated'],
    ['C only as a substring of an unrelated value', [init(), evt(JSON.stringify({ componentId: S, comment: 'unrelated-' + C + '-suffix' }))], {}, 'uncorrelated'],
    ['C in the raw body but not as a typed value', [init(), evt(`blob ${C} blob`)], {}, 'uncorrelated']]) {
    await t.test(`unknown: ${name} -> ${reason}`, () => refused(run(seen, over), reason));
  }
  await t.test('a tree from the response itself never correlates; a unique initFormData child does', () => {
    const D = F + ',ACTUAL_PICKER', r = proof([rec({ components: [{ id: C, text: '1001=1001', childComponentList: [{ id: D }] }] }, 20, { post: JSON.stringify({ componentId: D }) })], ['1001'], { datesAt: 5, picker: { dd: { id: C }, ancestors: [] }, labels: ['Check/EFT Number'] });
    refused(r, 'uncorrelated');
    const K = C + ',LISTPART', withChild = init([{ id: C, childComponentList: [{ id: K }] }]);
    assert.equal(run([withChild, evt(JSON.stringify({ componentId: K }))]).detail?.correlation, 'tree');
    refused(run([init([{ id: C, childComponentList: [{ id: K }] }, { id: P, childComponentList: [{ id: K }] }]), evt(JSON.stringify({ componentId: K }))]), 'uncorrelated');
  });
  await t.test('typed references: a JSON value, a form field and a multipart part equal to C correlate as component', () => {
    assert.equal(run([init(), evt(JSON.stringify({ refresh: [C] }))]).detail.correlation, 'component');
    assert.equal(run([init(), rec({ status: 'OK', components: [{ id: C, text: q(L.slice(0, 1)) }] }, 20, { post: `componentId=${encodeURIComponent(C)}&eventType=change`, ct: 'application/x-www-form-urlencoded', requestAt: 11 })]).detail.correlation, 'component');
    const mp = `--b\r\nContent-Disposition: form-data; name="k1"\r\n\r\n${C}\r\n--b--\r\n`;
    assert.equal(run([init(), rec({ status: 'OK', components: [{ id: C, text: q(L.slice(0, 1)) }] }, 20, { post: mp, ct: 'multipart/form-data; boundary=b', requestAt: 11 })]).detail.correlation, 'component');
  });
});

const mkResp = ({ json, url = origin + '/avatarnx-services/web/server/handleComponentEvent', method = 'POST', post = JSON.stringify({ refresh: [C] }), size = null, bodyError = false, requestError = false, headers = {}, sizesError = false, onBody = null } = {}) => {
  const b = Buffer.from(JSON.stringify(json ?? { components: [{ id: C, text: q(L.slice(0, 1)) }] }));
  const rq = { resourceType: () => 'fetch', sizes: async () => { if (sizesError) throw Error('SYNTHETIC size unavailable'); return { responseBodySize: size ?? b.length }; }, method: () => method, postData: () => { if (requestError) throw Error('SYNTHETIC unreadable request'); return post; }, postDataBuffer: () => { if (requestError) throw Error('SYNTHETIC unreadable request'); return post ? Buffer.from(post) : null; }, headers: () => ({ 'content-type': 'application/json' }), url: () => url, timing: () => ({ startTime: Date.now() }) };
  return { url: () => url, request: () => rq, headers: () => ({ 'content-type': 'application/json', ...headers }), status: () => 200, body: async () => { if (onBody) return onBody(); if (bodyError) throw Error('SYNTHETIC unreadable body'); return b; } };
};
const observe = async (rs, over = {}) => { const p = new EventEmitter(), o = listObserver(p); o.start(); o.markDates(); for (const r of rs) p.emit('response', r); const r = await o.evidence(L.slice(0, 1), Date.now(), { picker: ctx.picker, labels: ctx.labels, ...over }); o.stop(); return r; };
test('0.18.32 R4-1 / R4-6 the observer: exact endpoint and method, request body, trustworthy size bounds', async t => {
  for (const [name, o, reason] of [['GET on the correct path', { method: 'GET', post: '' }, 'no_source'], ['another path ending in handleComponentEvent', { url: origin + '/unrelated/handleComponentEvent' }, 'no_source'], ['an unreadable request body', { requestError: true }, 'no_request_body']]) {
    await t.test(`unknown: ${name} -> ${reason}`, async () => { const r = await observe([mkResp(o)]); refused(r.contract, reason); });
  }
  await t.test('the exact POST exchange certifies (positive control)', async () => { const r = await observe([mkResp()]); assert.deepEqual([r.contract.ok, r.contract.detail.correlation], [true, 'component']); });
  await t.test('a GET on the path carrying C later still blocks as later_update', async () => { const r = await observe([mkResp(), mkResp({ method: 'GET', json: { components: [{ id: C, text: q(L) }] } })]); refused(r.contract, 'later_update'); });
  for (const [name, o, kind, read] of [['no Content-Length and sizes() fails', { sizesError: true }, 'unbounded', false], ['compressed, encoded size above 200 KB', { headers: { 'content-encoding': 'gzip', 'content-length': '300000' } }, 'oversize', false], ['plain, Content-Length above 2 MB', { headers: { 'content-length': '2000001' } }, 'oversize', false]]) {
    await t.test(`${name}: never read, observation gap (${kind})`, async () => {
      let calls = 0; const r = await observe([mkResp(), mkResp({ ...o, onBody: async () => { calls++; return Buffer.alloc(2000001, 65); } })]);
      assert.equal(calls, 0); refused(r.contract, 'observation_gap'); assert.equal(r.diag.counts[kind], 1);
    });
  }
  await t.test('compressed with a small encoded size: read once, then the decoded 2 MB check fails closed (documented limit)', async () => {
    let calls = 0; const r = await observe([mkResp(), mkResp({ headers: { 'content-encoding': 'gzip', 'content-length': '32' }, onBody: async () => { calls++; return Buffer.alloc(2000001, 65); } })]);
    assert.equal(calls, 1); refused(r.contract, 'observation_gap'); assert.equal(r.diag.counts.oversize, 1);
  });
  await t.test('other-origin JSON diagnostics use the same preflight (no Content-Length and no sizes(): not read)', async () => {
    let calls = 0; const p = new EventEmitter(), o = listObserver(p); o.start(); o.markDates();
    p.emit('response', mkResp({ url: 'https://synthetic-other.example/x.json', sizesError: true, onBody: async () => { calls++; return Buffer.from('{}'); } }));
    await o.evidence(L.slice(0, 1), Date.now(), { picker: ctx.picker }); o.stop(); assert.equal(calls, 0);
  });
});

test('0.18.32 R4-2 the id link: exact tokens and the one documented transform, unique', async t => {
  for (const [name, dd, ancestors] of [['a literal superstring C+X', { id: C + 'X' }, []], ['another prefix around C', { id: 'OTHERFORM-' + C }, []], ['a data value containing C', { id: 'WRONG', data: [['data-note', 'memo-' + C + '-tail']] }, []],
    ['a generic prefix and a suffix after the star map', { id: 'field-' + star(C) + ',OTHER' }, []], ['a case-folded id', { id: C.toLowerCase() }, []], ['only a shared ancestor named C', { id: F + ',OTHER_LIST' }, [C]], ['only a shared parent group', { id: F + ',OTHER_LIST' }, [P]]]) {
    await t.test(`unknown: ${name} -> picker_unconfirmed`, () => refused(run([init(), evt()], { picker: { dd, combo: null, ancestors } }), 'picker_unconfirmed'));
  }
  await t.test('an ARIA reference list is tokenized: an exact token links, a superstring token does not', () => {
    assert.equal(run([init(), evt()], { picker: { dd: { id: '', aria: [['aria-controls', `pr_id_5_list ${C}`]] }, combo: null, ancestors: [] } }).detail.link, 'aria');
    refused(run([init(), evt()], { picker: { dd: { id: '', aria: [['aria-controls', `${C}_list`]] }, combo: null, ancestors: [] } }), 'picker_unconfirmed');
  });
  await t.test('the initFormData label and the field name never link', () => {
    refused(run([init([{ id: C, label: 'Check/EFT Number' }]), evt()], { picker: { dd: { id: '' }, combo: null, ancestors: [], label: { id: '', for: '', text: 'Check/EFT Number' } } }), 'picker_unconfirmed');
  });
  for (const [name, extra, field] of [['C also named outside the check picker\'s field', [{ tokens: [C], owner: 'other', label: false }], 'outside_check'], ['a second <label> naming C', [{ tokens: [`label-${star(C)}`], owner: 'check:box', label: true }], 'labels'],
    ['the check picker also names another component', [{ tokens: [S], owner: 'check', label: false }], 'picker_other_components']]) {
    await t.test(`collision: ${name} -> link_collision`, () => {
      const r = live([init(), liveEvt()], { domIndex: liveIndex(extra) }), n = field === 'labels' ? 2 : 1; refused(r, 'link_collision'); assert.equal(r.correlation.link_collisions[field], n);
      const kept = reportFailure({ primary_stage: 'report_filters', check_list: { network: { contract: { reason: r.reason, correlation: r.correlation } } } }).check_list.network.contract.correlation;
      assert.equal(kept.link_collisions[field], n); assert.ok(!JSON.stringify(kept).includes(C) && !JSON.stringify(kept).includes(star(C)));
    });
  }
  await t.test('an unreadable or truncated DOM index never links', () => {
    refused(live([init(), liveEvt()], { domIndex: null }), 'uncorrelated');
    refused(run([init(), evt()], { picker: livePicker, domIndex: { ...liveIndex(), truncated: true } }), 'link_collision');
  });
});

test('0.18.32 R4-3 traversal, canonical identity and the pending drain', async t => {
  const C2 = 'NXA1.23~4567890,CHCK_EFTLIST_SELECT', L2 = ['1001', '2002'], q2 = a => a.map(x => x + '=' + x).join('&'), gctx = { datesAt: 5, picker: { dd: { id: C2 }, ancestors: [] }, labels: ['Check/EFT Number'] };
  const event = (components, at = 10) => rec({ components }, at, { post: JSON.stringify({ refresh: [C2] }) }), first = () => event([{ id: C2, text: q2(L2.slice(0, 1)) }]);
  const g = seen => proof(seen, L2.slice(0, 1), gctx);
  assert.equal(g([first()]).ok, true, 'positive control');
  for (const [name, seen, reason] of [['a later C at components index 2,000', [first(), event([...Array.from({ length: 2000 }, (_, i) => ({ id: 'other' + i })), { id: C2, text: q2(L2) }], 20)], 'later_update'],
    ['a duplicate C beyond index 2,000 in the same source', [event([{ id: C2, text: q2(L2.slice(0, 1)) }, ...Array.from({ length: 1999 }, (_, i) => ({ id: 'other' + i })), { id: C2, text: q2(L2) }])], 'ambiguous_component'],
    ['a later C nested beyond depth 12', [first(), (() => { let j = { components: [{ id: C2, text: q2(L2) }] }; for (let n = 0; n < 13; n++) j = { nested: j }; return rec(j, 20, { post: JSON.stringify({ refresh: [C2] }) }); })()], 'later_update'],
    ['a later update under the suffix piece C,VAL', [first(), event([{ id: C2 + ',VAL', text: q2(L2) }], 20)], 'later_update'],
    ['a later update under the star-written id', [first(), event([{ id: star(C2), text: q2(L2) }], 20)], 'later_update']]) {
    await t.test(`unknown: ${name} -> ${reason}`, () => refused(g(seen), reason));
  }
  await t.test('a read that starts while the first pending snapshot drains keeps the coverage unknown', async () => {
    const p = new EventEmitter(), o = listObserver(p); o.start(); o.markDates(); let releaseFirst, releaseLate; const a = new Promise(r => { releaseFirst = r; }), b = new Promise(r => { releaseLate = r; });
    const resp = (components, wait) => mkResp({ json: { components }, post: JSON.stringify({ refresh: [C2] }), onBody: async () => { await wait; return Buffer.from(JSON.stringify({ components })); } });
    p.emit('response', resp([{ id: C2, text: q2(L2.slice(0, 1)) }], a)); const pending = o.evidence(L2.slice(0, 1), Date.now(), gctx);
    p.emit('response', resp([{ id: C2, text: q2(L2) }], b)); releaseFirst(); const r = await pending;
    refused(r.contract, 'observation_gap'); // the late read is either still pending at the 5 s drain bound (timed_out) or hits its own 5 s body bound first (unreadable): a gap either way
    assert.ok(r.contract.counts.timed_out + r.contract.counts.unreadable >= 1, JSON.stringify(r.contract.counts)); releaseLate(); o.stop();
  });
});

test('0.18.32 R4-5 the NX parse: one placeholder at most, no duplicate codes', () => {
  for (const [s, labels, ok, reason] of [[q(L), L, true], ['a=None&b=-- Select --&1001=1001', ['None', '-- Select --', '1001'], false, 'placeholder_mismatch'], ['a=None&1001=1001', ['None', '1001'], true],
    [q([L[0], L[0].replace('10/25', '10/26')]), [L[0], L[0].replace('10/25', '10/26')], false, 'duplicate_code'], ['1001%26X=1001%26X', ['1001&X'], true], ['%ZZ=' + L[0], [L[0]], false]]) {
    const r = parseNxList(s, labels); assert.equal(r.ok, ok, s); if (reason) assert.equal(r.reason, reason);
  }
});

test('0.18.32 R4-4 the Discard guard: every editable kind, internal picker inputs by their bind-time relation', async t => {
  const b = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => b.close()); const p = await b.newPage();
  const cases = [['a shown textarea', '<textarea id="x" style="display:none">SYNTHETIC DRAFT</textarea>', "document.querySelector('#x').style.display='block'", false, false],
    ['an email edit', '<input id="x" type="email">', "document.querySelector('#x').value='synthetic@example.test'", false, false],
    ['a select edit', '<select id="x"><option>A</option><option>B</option></select>', "document.querySelector('#x').value='B'", false, false],
    ['a new textarea in a touched picker', '<div class="p-dropdown"><input id="touch" role="combobox"></div>', "const x=document.createElement('textarea');x.value='SYNTHETIC DRAFT';document.querySelector('.p-dropdown').append(x)", true, false],
    ['a pinned foreign input inside a touched picker', '<div class="p-dropdown"><input id="touch" role="combobox"><input id="x" aria-label="Unrelated staff note"></div>', "document.querySelector('#x').value='SYNTHETIC DRAFT'", true, false],
    ['a pinned input moved into a touched picker', '<input id="x" role="combobox"><div class="p-dropdown"><input id="touch" role="combobox"></div>', "const x=document.querySelector('#x');x.value='SYNTHETIC DRAFT';document.querySelector('.p-dropdown').append(x)", true, false],
    ['a changed checkbox', '<input id="x" type="checkbox">', "document.querySelector('#x').checked=true", false, false],
    ['a changed range', '<input id="x" type="range">', "document.querySelector('#x').value='80'", false, false],
    ['a new checked checkbox', '', "const x=document.createElement('input');x.type='checkbox';x.checked=true;document.querySelector('main').append(x)", false, false],
    ['a new radio inside a touched picker', '<div class="p-dropdown"><input id="touch" role="combobox"></div>', "const x=document.createElement('input');x.type='radio';document.querySelector('.p-dropdown').append(x)", true, false],
    ['control: the touched combobox itself edited', '<div class="p-dropdown"><input id="touch" role="combobox"></div>', "document.querySelector('#touch').value='SYNTHETIC'", true, true],
    ['control: the picker\'s own filter input (pinned inside it at bind) edited', '<div class="p-dropdown"><input id="touch" role="combobox"><input class="p-dropdown-filter" id="x"></div>', "document.querySelector('#x').value='SYNTHETIC'", true, true],
    ['control: an option row checkbox of a touched list', '<ul><li id="touch"><input type="checkbox" id="x">AGENCY</li></ul>', "document.querySelector('#x').checked=true", true, true],
    ['control: a hidden pinned state input still hidden', '<input id="x" style="display:none">', "document.querySelector('#x').value='SYNTHETIC'", false, true]];
  for (const [name, html, code, touch, discarded] of cases) await t.test(`${name}: ${discarded ? 'discarded' : 'refused'}`, async () => {
    await p.setContent('<main>' + html + '<button id="nxSubmitButton_USER_Report903">Process</button></main><button onclick="window.discarded=true;document.querySelector(\'main\').remove()">Discard</button>'); await p.evaluate(() => { window.discarded = false; });
    const m = await p.$('main'), sf = await m.evaluateHandle(pinSurface), sub = await p.$('[id^="nxSubmit"]'), d = await p.$('body>button'), touches = touch ? [await p.$('#touch')] : [];
    await p.evaluate(s => (new Function(s))(), code);
    const r = await sub.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903', sf, [], touches]); assert.equal(await p.evaluate(() => window.discarded), discarded, JSON.stringify(r));
    if (!discarded) assert.equal(r.refused, 'surface_changed');
  });
  await t.test('R3-5 stays closed: a handed-off, shared or replaced shell never clicks a foreign option', async () => {
    for (const mode of ['handoff', 'shared', 'shell']) {
      await p.setContent('<div class="p-dropdown ' + (mode === 'handoff' ? '' : 'p-dropdown-open') + '" id="check"><input role="combobox" aria-controls="list"></div><div class="p-dropdown ' + (mode === 'handoff' ? 'p-dropdown-open' : '') + '" id="other"><input role="combobox" ' + (mode === 'shell' ? '' : 'aria-controls="list"') + '></div><div class="p-dropdown-panel" id="old"><ul role="listbox" id="list"><li role="option" onclick="window.foreignClicks=(window.foreignClicks||0)+1">1001</li></ul></div>');
      const list = await p.$('#list'), d = await p.$('#check'), shell = await p.$('#old'); if (mode === 'shell') await p.evaluate(() => { const x = document.createElement('div'); x.className = 'p-dropdown-panel'; x.append(document.querySelector('#list')); document.querySelector('#old').replaceWith(x); });
      const r = await list.evaluate(pickerStep, [d, { panel: '.p-dropdown-panel', scroller: '.p-scroller', loading: '.p-scroller-loader', linked: true }, { scroll: 'none', pick: '1001' }, shell]);
      assert.notEqual(r.owner, 'ok', mode); assert.equal(await p.evaluate(() => window.foreignClicks || 0), 0, mode);
    }
  });
});

test('0.18.32 E2E: the reviewer\'s counterexamples fail before Process; the live shape certifies', async t => {
  const fileCheckFn = l => l.split(' - ')[0];
  await t.test('R4-1 a stale sibling echo of a partial list: CHECK_LIST_INCOMPLETE, nothing processed', async t => {
    const Cx = CHECK_COMPONENT_ID, Sx = 'syntheticUnrelatedSibling1';
    const f = await sharedFixture(t, { checks: L, primeng: true, primengDelayMs: 60000, primengItemPx: 60, fileCheckFn, contractSource: Sx, contractRefs: [], initIds: [Cx, Sx], pageHook: async p => {
      await p.route('**/avatarnx-services/web/server/handleComponentEvent', async route => { await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'OK', components: [{ id: Cx, text: q(L.slice(0, 1)) }], pageList: true, source: { total: 2, rows: L.map(text => ({ text })) } }) }); });
    } }); let e;
    try { await exportBilling(f.r, filters(), 'r4-stale-sibling', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.report_failure.check_list.network.contract.reason, 'uncorrelated'); assert.match(e.message, /Check-list coverage: UNKNOWN\.$/); await f.clean();
  });
  await t.test('R4-2 a wrong component id accepted by containment before: CHECK_LIST_INCOMPLETE, nothing processed', async t => {
    const Cx = CHECK_COMPONENT_ID, f = await sharedFixture(t, { checks: L, primeng: true, primengDelayMs: 60000, primengItemPx: 60, fileCheckFn, checkComponentId: Cx + 'X', contractId: Cx, initIds: [Cx, 'agencyCmp0001'], embedDrop: [L[1]] }); let e;
    try { await exportBilling(f.r, filters(), 'r4-wrong-component', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.ok(['uncorrelated', 'picker_unconfirmed'].includes(e.report_failure.check_list.network.contract.reason)); await f.clean();
  });
  await t.test('R4-4 a new checked checkbox in the typed date widget: Discard refused, the form left open, nothing processed', async t => {
    let added = 0; const f = await sharedFixture(t, { checks: ['1001'], primeng: true, listApi: false, pageHook: async p => { const loc = p.locator.bind(p); p.locator = (s, ...a) => { const l = loc(s, ...a); if (s.startsWith('[id="nxSubmitButton_')) { const eh = l.elementHandle.bind(l); l.elementHandle = async (...a) => { const h = await eh(...a), ev = h.evaluate.bind(h); h.evaluate = async (fn, arg) => { if (fn.name === 'pinnedDiscard') { added++; await p.evaluate(() => { const n = document.createElement('input'); n.type = 'checkbox'; n.checked = true; document.querySelector('.p-calendar').appendChild(n); }); } return ev(fn, arg); }; return h; }; } return l; }; } }); let e;
    try { await exportBilling(f.r, filters(), 'r4-new-checkbox', () => {}, opt); } catch (x) { e = x; }
    assert.equal(added, 1); assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.form_hygiene, 'left_open'); assert.equal(f.processed.length, 0);
    const ds = e.report_failure.discard_surface; assert.equal(ds.refused, 'surface_changed'); assert.ok(ds.new_controls >= 1); assert.ok(ds.controls.some(c => c.change === 'new' && c.input_type === 'checkbox' && c.counted === true)); await f.clean();
  });
  await t.test('the live shape: provider label id binds the sibling, check label id links C -> component_list', async t => {
    const Cx = `${F},CHCK_EFTLIST_SELECT`, Sx = PROV;
    const f = await sharedFixture(t, { checks: L, primeng: true, fileCheckFn, checkComponentId: Cx, pickerIdMode: 'none', contractSource: Sx, contractRefs: [], initIds: [Sx, 'd_start', 'd_end'], checkLabelId: `label-${star(Cx)}`, providerLabelId: `label-${star(Sx)}` });
    const out = await exportBilling(f.r, filters({ diagnose_list_source: true }), 'r4-live-shape', () => {}, opt), n = out.checks.list_evidence_detail.network;
    assert.deepEqual([out.checks.list_evidence, out.checks.list_coverage, out.file_count, n.correlation, n.sibling_match, n.sibling_role, n.link, n.link_normalization], ['component_list', 'complete', 2, 'sibling_event', 'sibling_label', 'provider', 'label_attr', 'normalized']);
    const s = JSON.stringify(out); assert.ok(!s.includes(Cx) && !s.includes(star(Cx)) && !s.includes(Sx) && !s.includes(star(Sx))); await f.clean();
  });
  await t.test('the live shape without the provider label id: the sibling is unbound -> uncorrelated, nothing processed', async t => {
    const Cx = `${F},CHCK_EFTLIST_SELECT`, Sx = PROV;
    const f = await sharedFixture(t, { checks: L, primeng: true, fileCheckFn, checkComponentId: Cx, pickerIdMode: 'none', contractSource: Sx, contractRefs: [], initIds: [Sx, 'd_start', 'd_end'], checkLabelId: `label-${star(Cx)}` }); let e;
    try { await exportBilling(f.r, filters(), 'r4-live-unbound', () => {}, opt); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.report_failure.check_list.network.contract.reason, 'uncorrelated'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('message boundary: the default fail-closed listing ends with the standardized UNKNOWN marker, not accept_unknown_coverage', async t => {
    const f = await sharedFixture(t, { checks: ['1001'], primeng: true, listApi: false }), st = new Store(':memory:'), qq = new Queue(st, f.r, f.dir); t.after(() => { qq.closing = true; st.close(); });
    const j = await qq.wait(qq.submit(filters()).id); assert.equal(j.state, 'failed'); assert.equal(j.code, 'CHECK_LIST_INCOMPLETE'); assert.match(j.message, /Check-list coverage: UNKNOWN\./); assert.ok(!/accept_unknown_coverage/.test(j.message)); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('message boundary: the unknown-file success also carries the marker', async t => {
    const f = await sharedFixture(t, { checks: ['1001'], primeng: true, listApi: false }), st = new Store(':memory:'), qq = new Queue(st, f.r, f.dir); t.after(() => { qq.closing = true; st.close(); });
    const j = await qq.wait(qq.submit(filters({ accept_unknown_coverage: true })).id); assert.equal(j.state, 'complete'); assert.match(j.message, /Check-list coverage: UNKNOWN \(accept_unknown_coverage\)/); await f.clean();
  });
});
