import './test-routing-exemption.mjs';
// 0.18.24: regressions for the three live 0.18.23 Check/EFT runs (2026-10-24..31). (1) bad519f3: the hygiene Discard refused two
// inputs PCNX itself manages (edited_controls 2, kinds input). (2) bad519f3: the one JSON response is myAvatar NX's form-component
// update; the list is inside a string field of components[]. (3) 30708e49: the export options stalled past the fixed 15 s once.
// All data is synthetic: fictional check numbers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, pinnedDiscard, pinSurface, networkEvidence, responseRecord } from './billing-export.mjs';
import { reportFailure } from './report-diagnostics.mjs';

const TODAY = '2026-10-23';
const req = report => billingFilters({ report, start_date: '2026-07-01', end_date: '2026-10-22' }, TODAY);
// The live pattern of job 30708e49 (components {listed 11, distinct_a 1, distinct_b 10}): A shared by every check, B<letter> unique.
const shared = i => `100000000000000/${200000000000000 + i}A - 10/${24 + (i % 8)}/2026`;
const unique = i => `${100000000000000 + i}/${200000000000000 + i}A - 10/${24 + (i % 8)}/2026`;
const parts = l => { const [idp, date] = l.split(' - '), [a, b] = idp.split('/'); return [a, b, date]; };
const nx = (data, extra = {}) => ({ status: 'OK', message: '', focusComponent: { idkey: 'F', modifiedFieldIndexes: [1, 2, 3, 4, 5, 6] }, maximumSize: 0, childComponentList: [], required: false,
  components: [{ idkey: 'K1', epidkey: 'E1', value: '', text: '', data: '', additionalData: '', drawTypeDefinition: 'SYNTHETIC DRAW TYPE DEFINITION WITHOUT ANY LIST', modifiedFieldIndexes: [1, 2, 3, 4] },
    { idkey: 'K2', epidkey: 'E2', value: '', text: '', data, additionalData: '', drawTypeDefinition: '', modifiedFieldIndexes: [1, 2, 3, 4, 5, 6], ...extra }] });
const ev = (json, texts, { at = 1, openedAt = 10, more = [] } = {}) => networkEvidence([responseRecord(json, at, '/nx/form/update'), ...more], texts, openedAt);
// 0.18.26: the long-string structure masks digits as 9 and shows control characters as \uXXXX; neither is an identifier.
const digitsFree = x => assert.ok((JSON.stringify(x).replace(/\\\\u[0-9A-F]{4}/g, '~').match(/\d{6,}/g) ?? []).every(r => /^9+$/.test(r)), 'no identifier digits in the diagnostic');

test('0.18.24 Discard guard, final rule: only visible, user-editable work outside our own widgets is foreign', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  const html = '<main><div class="p-dropdown" id="dd"><span class="p-dropdown-label">Select</span><input role="combobox" id="ddi" type="text"></div><div class="p-calendar"><input id="date" type="text"></div>'
    + '<input id="vis" type="text"><input id="num" type="number"><input id="hid" type="text" style="display:none"><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)"><input id="clip" type="text"></span>'
    + '<input id="dis" type="text" disabled><input id="ro" type="text" readonly><select id="sel"><option>a</option><option>b</option></select><button id="nxSubmitButton_USER_Report903">Process</button></main><button onclick="window.d=(window.d||0)+1">Discard</button>';
  const run = async (mutate, markup = html, touched = '#dd') => {
    await page.setContent(markup); await page.evaluate(() => { window.d = 0; });
    const h = s => page.locator(s).elementHandle(), m = await h('main'), surface = await m.evaluateHandle(pinSurface);
    await page.evaluate(src => (new Function(src))(), mutate);
    const out = await (await h('#nxSubmitButton_USER_Report903')).evaluate(pinnedDiscard, [await page.getByRole('button', { name: 'Discard' }).elementHandle(), m, 'nxSubmitButton_USER_Report903', surface, [await h('#date')], [await h(touched)]]);
    return { out, clicks: await page.evaluate(() => window.d ?? 0) };
  };
  const set = (id, v = 'SYNTHETIC') => `document.getElementById('${id}').value='${v}';`;
  // 0.18.27 (Sol R3-4): only approved internal controls are exempt (typed date boxes, a touched picker's pinned inputs, PCNX's hidden
  // state inputs that stay hidden); disabled / readonly visible inputs, selects and new controls inside a touched widget now count.
  await t.test('approved, and the form is discarded: hidden and clipped state inputs, the touched picker\'s own input, the typed date box', async () => {
    const { out, clicks } = await run(['hid', 'clip', 'ddi', 'date'].map(id => set(id)).join(''));
    assert.equal(clicks, 1); assert.equal(out.clicked, true); assert.deepEqual([out.new_controls, out.edited_controls, out.shown_controls, out.ignored_controls, out.kinds], [0, 0, 0, 4, []]);
    assert.ok(out.controls.every(c => c.counted === false));
    assert.deepEqual(out.controls.map(c => [c.change, c.approved, c.visible, c.visible_at_bind]), [['edited', 'picker_input', true, true], ['edited', 'typed_date', true, true], ['edited', 'hidden_state', false, false], ['edited', 'hidden_state', false, false]]);
    digitsFree(out);
  });
  for (const [name, mutate, expected] of [
    ['a visible disabled input changed', set('dis'), { edited_controls: 1, kinds: ['input'] }], ['a visible readonly input changed', set('ro'), { edited_controls: 1, kinds: ['input'] }],
    ['a select value changed', "document.getElementById('sel').value='b';", { edited_controls: 1, kinds: ['select'] }],
    ['a new input inside the touched picker', "document.getElementById('dd').insertAdjacentHTML('beforeend','<input type=\"text\" aria-label=\"filter\" value=\"x\">');", { new_controls: 1, kinds: ['input'] }]]) {
    await t.test(`0.18.27 refused, left open: ${name}`, async () => {
      const { out, clicks } = await run(mutate); assert.equal(clicks, 0); assert.equal(out.refused, 'surface_changed');
      assert.deepEqual({ ...(expected.edited_controls ? { edited_controls: out.edited_controls } : { new_controls: out.new_controls }), kinds: out.kinds }, expected);
    });
  }
  await t.test('nothing changed: a plain click, as before', async () => { const { out, clicks } = await run(''); assert.deepEqual([out, clicks], [true, 1]); });
  for (const [name, mutate, expected] of [
    ['a visible text input outside our widgets gained text', set('vis'), { new_controls: 0, edited_controls: 1, kinds: ['input'] }],
    ['a visible number input outside our widgets changed', set('num', '42'), { new_controls: 0, edited_controls: 1, kinds: ['input'] }],
    ['a visible textarea inserted (Sol R2-1)', "const n=document.createElement('textarea');n.value='SYNTHETIC';document.querySelector('main').appendChild(n);", { new_controls: 1, edited_controls: 0, kinds: ['textarea'] }],
    ['a visible contenteditable inserted', "const n=document.createElement('div');n.contentEditable='true';n.textContent='SYNTHETIC';document.querySelector('main').appendChild(n);", { new_controls: 1, edited_controls: 0, kinds: ['contenteditable'] }]]) {
    await t.test(`refused, left open: ${name}`, async () => {
      const { out, clicks } = await run(mutate); assert.equal(clicks, 0); assert.equal(out.refused, 'surface_changed');
      assert.deepEqual({ new_controls: out.new_controls, edited_controls: out.edited_controls, kinds: out.kinds }, expected); assert.ok(out.controls.some(c => c.counted && c.visible && !c.own_widget));
    });
  }
  await t.test('0.18.27: any new editable control counts, a hidden one too: refused', async () => {
    const { out, clicks } = await run("const n=document.createElement('textarea');n.style.display='none';n.value='SYNTHETIC';document.querySelector('main').appendChild(n);");
    assert.deepEqual([clicks, out.refused, out.new_controls], [0, 'surface_changed', 1]);
  });
  await t.test('a clicked checklist row owns its whole picker: the .p-multiselect search box and hidden required input are ours', async () => {
    const ms = '<main><div class="p-multiselect"><input id="search" type="text" aria-label="search"><div role="listbox"><ul><li id="row">Divine</li></ul></div><input id="req" type="text" required tabindex="-1"></div><div class="p-calendar"><input id="date" type="text"></div><input id="vis" type="text"><button id="nxSubmitButton_USER_Report903">Process</button></main><button onclick="window.d=(window.d||0)+1">Discard</button>';
    const { out, clicks } = await run(set('search') + set('req'), ms, '#row'); assert.deepEqual([clicks, out.clicked, out.ignored_controls], [1, true, 2]); assert.ok(out.controls.every(c => c.own_widget));
    const other = await run(set('vis'), ms, '#row'); assert.deepEqual([other.clicks, other.out.refused, other.out.edited_controls], [0, 'surface_changed', 1]);
  });
  await t.test('the sanitized report keeps the descriptions and drops anything else', () => {
    const r = reportFailure({ primary_stage: 'report_filters', discard_surface: { refused: 'surface_changed', unpinned: false, new_controls: 1, edited_controls: 0, ignored_controls: 2, kinds: ['textarea', 'x'], controls: [{ change: 'new', kind: 'textarea', visible: true, readonly: false, disabled: false, own_widget: false, overlay: false, counted: true, value: 'SECRET' }] } });
    assert.deepEqual(r.discard_surface, { refused: 'surface_changed', unpinned: false, new_controls: 1, edited_controls: 0, shown_controls: 0, ignored_controls: 2, kinds: ['textarea'], controls: [{ change: 'new', kind: 'textarea', visible: true, readonly: false, disabled: false, own_widget: false, approved: null, counted: true }] });
  });
});

test('0.18.24 the live form shape: PCNX rewrites two hidden inputs and reformats our dates; a failed listing still discards', async t => {
  await t.test('bad519f3 shape: CHECK_LIST_INCOMPLETE, discarded with Home verified, the ignored controls described', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, listApi: false, liveInternals: true, pcnxManaged: true }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'pcnx-managed', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE', `${e?.message} ${JSON.stringify(e?.report_failure)}`); assert.equal(e.form_hygiene, 'discarded', e.message); assert.match(e.message, /discarded with its own Discard and Home was verified/);
    assert.deepEqual([f.closed[0].discards, f.processed.length], [1, 0]);
    const s = e.report_failure.discard_surface; assert.equal(s.clicked, true); assert.deepEqual([s.new_controls, s.edited_controls], [0, 0]);
    const managed = s.controls.filter(c => !c.own_widget && !c.overlay).map(c => [c.change, c.visible, c.counted]);
    assert.deepEqual(managed, [['edited', false, false], ['edited', false, false]]);
    assert.ok(s.controls.filter(c => c.own_widget).length >= 2, 'the typed date boxes and our pickers are own widgets'); await f.clean();
  });
  await t.test('Sol R2-1 beside PCNX\'s managed inputs: a textarea someone else inserted still leaves the form open', async t => {
    const foreign = async p => {
      const loc = p.locator.bind(p); p.locator = (s, ...a) => { const l = loc(s, ...a); if (s.startsWith('[id="nxSubmitButton_')) { const eh = l.elementHandle.bind(l); l.elementHandle = async (...a) => { const h = await eh(...a), ev = h.evaluate.bind(h); h.evaluate = async (fn, arg) => { if (fn.name === 'pinnedDiscard') await p.evaluate(() => { const n = document.createElement('textarea'); n.value = 'UNSAVED SYNTHETIC FOREIGN WORK'; document.querySelector('main').appendChild(n); }); return ev(fn, arg); }; return h; }; } return l; };
    };
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, listApi: false, liveInternals: true, pcnxManaged: true, pageHook: foreign }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'foreign-edit', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.form_hygiene, 'left_open');
    const s = e.report_failure.discard_surface; assert.deepEqual([s.refused, s.new_controls, s.edited_controls, s.kinds], ['surface_changed', 1, 0, ['textarea']]);
    assert.deepEqual(s.controls.filter(c => c.counted).map(c => [c.change, c.kind, c.visible]), [['new', 'textarea', true]]); assert.deepEqual([f.closed[0].discards, f.processed.length], [0, 0]); await f.clean();
  });
});

// 0.18.27 (Sol R3-1): these rules are diagnostics-only classifiers now (r.ok = the classifier matched); the evidence is the NX
// component-list contract (billing-sol-r3.test.mjs).
test('0.18.24 delimited_components: the list inside one string field of NX\'s form-component update', async t => {
  const labels = [1, 2, 3, 4].map(shared), lf = labels.map(l => parts(l).join('|')).join('\n');
  await t.test('the live pattern (A shared, B<letter> unique), entries on LF, fields on |: network_total', () => {
    const r = ev(nx(lf), labels); assert.deepEqual([r.ok, r.rule, r.field, r.delimiter, r.entries], [true, 'delimited_components', 'components[].data', 'lf', 4]); assert.equal(r.shape, undefined);
  });
  await t.test('A unique too (the brief\'s literal case), and other delimiter pairs and fields', () => {
    const u = [1, 2, 3].map(unique);
    for (const [rec, fld, name] of [['^', '~', 'caret'], ['\r\n', '\t', 'crlf'], [';', '|', 'semicolon'], ['\u001e', '\u001f', 'rs'], ['|', '^', 'pipe']]) {
      const r = ev(nx(u.map(l => parts(l).join(fld)).join(rec)), u); assert.deepEqual([r.ok, r.rule, r.delimiter], [true, 'delimited_components', name], name);
    }
    assert.equal(ev(nx('', { additionalData: lf }), labels).field, 'components[].additionalData');
    assert.deepEqual([ev({ components: [{ listText: lf }] }, labels).field, ev({ components: [{ listText: lf }] }, labels).ok], ['components[].key_1', true], 'any string of 32 or more characters; 0.18.27: an unknown key is key_<n>');
    assert.equal(ev(nx(labels.join('\n')), labels).ok, true, 'whole labels as entries');
  });
  await t.test('placeholders: rendered but not delivered, or delivered as an entry of their own', () => {
    assert.deepEqual([ev(nx(lf), ['None', ...labels]).ok, ev(nx(lf), ['None', ...labels]).entries], [true, 4]);
    assert.deepEqual([ev(nx('None\n' + lf), ['None', ...labels]).ok, ev(nx('None\n' + lf), ['None', ...labels]).entries], [true, 5]);
    assert.equal(ev(nx(lf), ['None', 'n/a', ...labels]).ok, true, 'K entries'); assert.equal(ev(nx('None\n' + lf), ['None', 'n/a', ...labels]).ok, false, 'K or N entries, nothing in between');
  });
  await t.test('fails closed: one more or one fewer entry, a duplicated or missing B, a leftover entry with a component, late or repeated', () => {
    const more = lf + '\n' + parts(shared(9)).join('|');
    for (const [name, data, texts] of [['an entry nobody rendered', more, labels], ['a rendered check not delivered', labels.slice(0, 3).map(l => parts(l).join('|')).join('\n'), labels],
      ['a B in two entries', lf.replace(parts(labels[1])[1], parts(labels[0])[1]), labels], ['a leftover entry carrying a B', `${parts(labels[0])[1]}\n${lf}`, ['None', ...labels]],
      ['B without its letter', labels.map(l => { const [a, b, d] = parts(l); return [a, b.slice(0, -1), d].join('|'); }).join('\n'), labels]]) {
      const r = ev(nx(data), texts); assert.equal(r.ok, false, name); assert.equal(r.rule, null, name);
    }
    // 0.18.25 (live 0.18.24, job 7fa99ef2): the time bucket is recorded, not required.
    assert.deepEqual([ev(nx(lf), labels, { at: 20, openedAt: 10 }).ok, ev(nx(lf), labels, { at: 20, openedAt: 10 }).bucket], [true, 'after_open'], 'after the panel rendered');
    assert.equal(ev(nx(lf), labels, { more: [responseRecord(nx(lf), 5, '/nx/form/update')] }).ok, false, 'two candidates');
    assert.equal(ev(nx(lf), labels, { more: [responseRecord(nx(parts(labels[0])[1]), 5, '/nx/form/update')] }).counts.list_like_after, 1, 'a later list-like response');
  });
  await t.test('embedded_json: a string field that is itself a JSON list', () => {
    const r = ev(nx(JSON.stringify(labels.map((l, i) => ({ id: i + 1, text: l })))), labels); assert.deepEqual([r.ok, r.rule, r.field], [true, 'embedded_json', 'components[].data']);
  });
  await t.test('the value-free string-field diagnostic', () => {
    const r = ev(nx(lf + '\n' + parts(shared(9)).join('|')), labels); assert.equal(r.ok, false);
    const s = r.shape[0]; assert.deepEqual([s.top, s.before_open], ['object', true]); assert.equal(s.strings[0].path, 'components[].data');
    const lfd = s.strings[0].delimiters.find(d => d.delimiter === 'lf'), pipe = s.strings[0].delimiters.find(d => d.delimiter === 'pipe');
    assert.deepEqual([s.strings[0].json, lfd.entries, lfd.with_a, lfd.with_b, lfd.with_label], [false, 5, 5, 5, 0]); assert.deepEqual([pipe.entries, pipe.with_b], [11, 5]);
    assert.deepEqual(s.strings[0].delimiters.map(d => d.delimiter), ['pipe', 'caret', 'tilde', 'semicolon', 'crlf', 'lf', 'tab', 'rs', 'us', 'gs', 'fs']);
    assert.ok(s.strings.some(x => x.path === 'components[].drawTypeDefinition')); digitsFree(r);
    const kept = reportFailure({ primary_stage: 'report_filters', check_list: { declared: 4, network: { ...r.counts, shape: r.shape } } }).check_list.network.shape[0];
    assert.deepEqual([kept.before_open, kept.strings[0].path, kept.strings[0].delimiters.find(d => d.delimiter === 'lf')], [true, 'components[].data', { delimiter: 'lf', entries: 5, with_a: 5, with_b: 5, with_id: 0, with_label: 0 }]);
  });
  await t.test('the 0.18.22 / 0.18.23 array rules are unchanged', () => {
    assert.equal(ev({ data: labels.map((l, i) => ({ id: i, text: l })) }, labels).rule, 'label_text');
    assert.equal(ev({ data: labels.map((l, i) => { const [a, b, d] = parts(l); return { id: i, checkNum: a, payee: b, checkDate: d }; }) }, labels).rule, 'components');
    assert.equal(ev({ data: [{ text: 'None' }, ...labels.map((l, i) => { const [a, b, d] = parts(l); return { id: i, checkNum: a, payee: b, checkDate: d }; })] }, ['None', ...labels]).rule, 'components', 'with a placeholder item');
  });
  await t.test('end to end (0.18.27): a delimited NX response outside the component-list contract is classified, never evidence', async t => {
    const f = await sharedFixture(t, { checks: labels, primeng: true, apiShape: 'nx', fileCheckFn: l => l.split(' - ')[0] }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'nx-delimited', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0);
    const n = e.report_failure.check_list.network; assert.deepEqual([n.classifier.rule, n.candidates, n.contract.reason], ['delimited_components', 1, 'no_source']); await f.clean();
  });
  await t.test('end to end: a rendered placeholder carried by the component list still proves the total; the placeholder is never run', async t => {
    const f = await sharedFixture(t, { checks: ['None', ...labels.slice(0, 2)], primeng: true, fileCheckFn: l => l.split(' - ')[0] }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'nx-placeholder', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'REPORT_MISMATCH'); assert.deepEqual([e.partial.list_evidence, e.partial.list_coverage], ['component_list', 'complete']); assert.match(e.message, /Check-list coverage: complete\./);
    assert.deepEqual([e.partial.outcomes[0].outcome, e.partial.outcomes[0].reason], ['needs_review', 'placeholder_label']);
    assert.deepEqual(e.partial.outcomes.slice(1).map(o => o.outcome === 'needs_review'), [false, false]); assert.equal(f.processed.length, 2); await f.clean();
  });
  await t.test('end to end: a rendered check the response does not carry: CHECK_LIST_INCOMPLETE with the string-field shape', async t => {
    const f = await sharedFixture(t, { checks: labels.slice(0, 2), primeng: true, apiShape: 'nx', nxPageExtra: [shared(7)] }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'nx-missing', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); assert.equal(e.form_hygiene, 'discarded');
    const n = e.report_failure.check_list.network; assert.deepEqual([n.json_responses, n.candidates], [1, 0]);
    const lfd = n.shape[0].strings.find(s => s.path === 'components[].data').delimiters.find(d => d.delimiter === 'lf'); assert.deepEqual([lfd.entries, lfd.with_b], [2, 2]);
    digitsFree(e.report_failure); await f.clean();
  });
});

test('0.18.24 export options: the wait runs on the remaining job time (capped), and a stall says what was awaited', async t => {
  await t.test('options that appear after 17 s (past the old fixed 15 s) are used', async t => {
    const f = await sharedFixture(t, { exportDelayMs: 17000 });
    const out = await exportBilling(f.r, req('eob-summary'), 'slow-options', () => {}, { pollMs: 100 });
    assert.equal(out.file_count, 1); await f.clean();
  });
  await t.test('a stall past the bound: PCNX_TIMEOUT with the value-free export_options state', async t => {
    const f = await sharedFixture(t, { exportDelayMs: 8000 }); let e;
    try { await exportBilling(f.r, req('eob-summary'), 'stalled-options', () => {}, { pollMs: 100, exportOptionsMs: 1500 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'PCNX_TIMEOUT'); assert.equal(e.report_failure.primary_stage, 'report_export_options');
    const x = e.report_failure.export_options; assert.equal(x.awaited, 'format_options'); assert.ok(x.elapsed_ms >= 1400 && x.elapsed_ms < 6000, String(x.elapsed_ms)); assert.equal(x.bound_ms, 1500);
    assert.deepEqual([x.export_button.count, x.export_button.visible, x.format_options.count, x.format_options.visible, x.dialogs_seen, x.native_dialogs, x.viewer_closed], [1, true, 1, false, { viewer: 0, frame: 0 }, 0, false]);
    await f.clean();
  });
});
