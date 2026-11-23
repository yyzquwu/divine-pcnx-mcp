import './test-routing-exemption.mjs';
// 0.18.22: repository regressions for the Sol round-2 findings on 0.18.21 (R2-1 ... R2-8), adapted from the reviewer's scratch probes
// (work/sol-review-r2/*.mjs) with the fixed behaviour asserted. All data is synthetic: fictional check numbers, no patient information.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { sharedFixture } from './billing-fixture.mjs';
import { exportBilling, billingFilters, verifyFile, backfillCapture, checkId, labelShape, placeholderLabel, pickerStep, ooxmlContainer, detectFormat } from './billing-export.mjs';
import { BILLING_EXPORTS } from './billing-expected.mjs';
import { provider } from './report.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';

const TODAY = '2026-10-23';
const req = (report, extra = {}) => billingFilters({ report, start_date: '2026-07-01', end_date: '2026-10-22', ...extra }, TODAY);
const queueFor = (t, f) => { const store = new Store(':memory:'), q = new Queue(store, f.r, f.dir); t.after(() => { q.closing = true; store.close(); }); return { q, store }; };
const rows = store => store.db.prepare('SELECT id,d FROM batches ORDER BY rowid').all().map(r => ({ id: r.id, ...JSON.parse(r.d) }));
const zip = parts => { const local = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(parts)) { const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc32(d), 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc32(d), 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42); local.push(h, n, d); central.push(c, n); off += h.length + n.length + d.length; }
  const cd = Buffer.concat(central), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50); e.writeUInt16LE(central.length / 2, 8); e.writeUInt16LE(central.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16); return Buffer.concat([...local, cd, e]); };
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const xlsx = (texts, extra = '') => zip({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<workbook/>', 'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${texts.map((s, i) => `<row r="${i + 1}"><c t="inlineStr"><is><t xml:space="preserve">${esc(s)}</t></is></c></row>`).join('')}<row>${extra}</row></sheetData></worksheet>` });
const meta = (id = '', amt = '', prov = '') => `Check/EFT Date Range: 10/1/2026 - 10/31/2026\nCheck/EFT Number: ${id}\nCheck/EFT Amount: ${amt}\nProvider(s): ${prov}`;
const eft = BILLING_EXPORTS['check-eft'], oct = { report: 'check-eft', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'file' };

test('0.18.22 R2-1: new or edited work inside the pinned root blocks the hygiene Discard; the form is left open for review', async t => {
  for (const [name, mutate] of [
    ['a populated notes textarea added inside <main>', "const n=document.createElement('textarea');n.setAttribute('aria-label','Staff notes');n.value='UNSAVED SYNTHETIC FOREIGN WORK';document.querySelector('main').appendChild(n);"],
    ['a contenteditable surface added inside <main>', "const n=document.createElement('div');n.contentEditable='true';n.textContent='SYNTHETIC NOTE';document.querySelector('main').appendChild(n);"],
    ['a pinned text field that gained content', "document.querySelector('[aria-label=\"Surprise\"]').value='SYNTHETIC USER TEXT';"]]) await t.test(name, async t => {
    let added = 0;
    const f = await sharedFixture(t, { extraRequired: true, pageHook: async p => {
      const loc = p.locator.bind(p); p.locator = (s, ...a) => { const l = loc(s, ...a); if (s.startsWith('[id="nxSubmitButton_')) { const eh = l.elementHandle.bind(l); l.elementHandle = async (...a) => { const h = await eh(...a), ev = h.evaluate.bind(h); h.evaluate = async (fn, arg) => { if (fn.name === 'pinnedDiscard') { added++; await p.evaluate(src => (new Function(src))(), mutate); } return ev(fn, arg); }; return h; }; } return l; };
    } });
    let e; try { await exportBilling(f.r, req('eob-summary'), 'same-root'); } catch (x) { e = x; }
    assert.equal(added, 1); assert.equal(e?.code, 'BILLING_FORM_MISMATCH'); assert.deepEqual([e.form_hygiene, e.review_required], ['left_open', true]);
    assert.match(e.message, /new or edited work appeared in it, so it was left open/); assert.deepEqual([f.closed[0].discards, f.processed.length], [0, 0]); await f.clean();
  });
  await t.test('control: the same failure without foreign work is still discarded with its own Discard', async t => {
    const f = await sharedFixture(t, { extraRequired: true }); let e; try { await exportBilling(f.r, req('eob-summary'), 'clean'); } catch (x) { e = x; }
    assert.deepEqual([e?.code, e.form_hygiene, f.closed[0].discards, f.processed.length], ['BILLING_FORM_MISMATCH', 'discarded', 1, 0]); await f.clean();
  });
});

test('0.18.22 R2-2: end_of_list alone is never complete coverage; an authoritative network total is required, else stop before Process', async t => {
  await t.test('the reviewer\'s 60 s silent chunk: the delivered list has 2 items, 1 rendered: CHECK_LIST_INCOMPLETE, nothing processed', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, primengDelayMs: 60000 }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'late-chunk', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.match(e.message, /coverage is unknown/); assert.equal(f.processed.length, 0);
    assert.deepEqual([e.report_failure.check_list.network.candidates, e.report_failure.check_list.network.list_like >= 1], [0, true]); assert.equal(e.form_hygiene, 'discarded'); await f.clean();
  });
  await t.test('no list response at all (DOM-only evidence): CHECK_LIST_INCOMPLETE before Process', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, listApi: false }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'dom-only', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.deepEqual((({ contract, ...rest }) => rest)(e.report_failure.check_list.network), { json_responses: 0, candidates: 0, list_like: 0, list_like_after: 0, http_responses: 0, socket_frames: 0, sockets: 0, binary_frames: 0, other_origin_responses: 0, other_host_sockets: 0, oversize: 0, unbounded: 0, dropped: 0, unreadable: 0, timed_out: 0}, 'the capture counts'); // 0.18.25 / 0.18.27 / 0.18.32 (unbounded)
    const k = e.report_failure.check_list.network.contract; assert.deepEqual([k.reason, k.rendered, k.events, k.dropped, k.oversize, k.unreadable, k.timed_out, k.correlation.candidate_found], ['no_source', 2, 0, 0, 0, 0, 0, false]); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('a second list response after the first (a late chunk delivered later): not proof, CHECK_LIST_INCOMPLETE', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, apiLateMs: 1500, apiLateChecks: ['1003'] }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'second-response', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('exactly one delivered list equal to the rendered list, nothing after it: component_list (0.18.27), all checks exported', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true }), out = await exportBilling(f.r, req('check-eft'), 'network', () => {}, { pollMs: 100 });
    assert.deepEqual([out.checks.listed, out.file_count, out.checks.list_evidence, out.checks.list_coverage, out.checks.declared_count], [2, 2, 'component_list', 'complete', 2]);
    assert.deepEqual(out.checks.list_evidence_detail.network, { evidence: 'component_list', operation: 'handleComponentEvent', field: 'text', decoding: 'raw', correlation: 'component', link: 'dom_id', confirmed_by_init: true, entries: 2, rendered: 2, placeholders_rendered: 0, placeholders_in_source: 0, separator_templates: 1, sources: 1, later_updates: 0, gaps: 0 }); await f.clean();
  });
  await t.test('accept_unknown_coverage (HTTP only): the exports run, and every capture, the result and the message say list_coverage unknown', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], primeng: true, listApi: false }), { q, store } = queueFor(t, f);
    const job = await q.wait(q.submit(req('check-eft', { accept_unknown_coverage: true })).id);
    assert.equal(job.state, 'complete', JSON.stringify(job.code)); assert.deepEqual([job.result.checks.list_coverage, job.result.checks.list_evidence], ['unknown', 'none']);
    assert.match(job.message, /UNKNOWN check-list coverage/); assert.ok(job.result.warnings.some(w => /coverage is UNKNOWN/.test(w)));
    assert.deepEqual(rows(store).map(r => [r.list_coverage, r.list_evidence]), [['unknown', null], ['unknown', null]]); assert.ok(!JSON.stringify(job.result).includes('"complete"')); await f.clean();
  });
  await t.test('the option is HTTP-only request data: boolean, Check/EFT only', () => {
    assert.equal(req('check-eft', { accept_unknown_coverage: true }).accept_unknown_coverage, true); assert.equal('accept_unknown_coverage' in req('check-eft', { accept_unknown_coverage: false }), false);
    assert.throws(() => req('eob-summary', { accept_unknown_coverage: true }), e => e.code === 'INVALID_REQUEST'); assert.throws(() => req('check-eft', { accept_unknown_coverage: 'yes' }), e => e.code === 'INVALID_REQUEST');
  });
});

test('0.18.22 R2-3: the pinned panel must stay the check picker\'s own; a handoff fails closed and the foreign option is never clicked', async t => {
  const handoff = "const old=window.primeList;window.primeList=(d,n,items)=>{old(d,n,items);setTimeout(()=>{const other=document.querySelector('[data-name=\"Provider(s)\"]');other.classList.add('p-dropdown-open');d.classList.remove('p-dropdown-open');const panel=document.querySelector('.p-dropdown-panel.p-component');panel.querySelectorAll('[role=\"option\"]').forEach(x=>x.onclick=()=>{window.foreignClicks=(window.foreignClicks||0)+1;});},0);};";
  await t.test('the reviewer\'s handoff during the listing: CHECK_LIST_INCOMPLETE owner_changed, no Process', async t => {
    const f = await sharedFixture(t, { checks: ['1001'], primeng: true, live184: true, providerDropdown: true, formHook: handoff }); let e;
    try { await exportBilling(f.r, req('check-eft'), 'foreign', () => {}, { pollMs: 100 }); } catch (x) { e = x; }
    assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.equal(e.report_failure.check_list.owner_state, 'owner_changed'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('the in-page pick proves ownership and clicks in one step: a handoff refuses the click, the owner\'s own panel clicks once', async t => {
    const { chromium } = await import('playwright'); const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<div class="p-dropdown" id="check"><input role="combobox"></div><div class="p-dropdown" id="other"><input role="combobox"></div><div class="p-dropdown-panel"><ul role="listbox"><li role="option" onclick="window.clicks=(window.clicks||0)+1">1001</li></ul></div>');
    const ul = await page.$('ul'), d = await page.$('#check'), shell = await page.$('.p-dropdown-panel'), css = { panel: '.p-dropdown-panel', scroller: '.p-scroller', loading: '.p-scroller-loader', linked: false };
    await page.evaluate(() => document.querySelector('#other').classList.add('p-dropdown-open'));
    assert.deepEqual(await ul.evaluate(pickerStep, [d, css, { scroll: 'none', pick: '1001' }, shell]), { owner: 'owner_changed' });
    await page.evaluate(() => { document.querySelector('#other').classList.remove('p-dropdown-open'); document.querySelector('#check').classList.add('p-dropdown-open'); document.querySelector('#check input').setAttribute('aria-controls', 'elsewhere'); });
    assert.deepEqual(await ul.evaluate(pickerStep, [d, css, { scroll: 'none', pick: '1001' }, shell]), { owner: 'aria_mismatch' });
    await page.evaluate(() => { document.querySelector('#check input').removeAttribute('aria-controls'); document.body.insertAdjacentHTML('beforeend', '<div class="p-dropdown-panel"><ul role="listbox"></ul></div>'); });
    assert.deepEqual(await ul.evaluate(pickerStep, [d, css, { scroll: 'none', pick: '1001' }, shell]), { owner: 'replaced' });
    await page.evaluate(() => document.querySelectorAll('.p-dropdown-panel')[1].remove());
    assert.deepEqual(await ul.evaluate(pickerStep, [d, css, { scroll: 'none', pick: '1001' }, shell]), { owner: 'ok', clicked: true }); assert.equal(await page.evaluate(() => window.clicks), 1);
  });
});

test('0.18.22 R2-4 / R2-7: identity needs the labelled field; an uncached formula is never part of an empty report', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-r2-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const run = async (name, texts, id = '1001', extra = '') => { const f = path.join(dir, name + '.xlsx'); await writeFile(f, xlsx(texts, extra)); return verifyFile(f, 'xlsx', eft, oct, id); };
  let e; await assert.rejects(run('own-line', ['Check/EFT Number Report', 'Date Range: 10/1/2026 - 10/31/2026', 'Unrelated batch number', '1001', 'Actual Check Number: 2002']), x => (e = x, x.code === 'REPORT_MISMATCH'));
  assert.equal(e.identity.mismatch_kind, 'absent_field', 'the reviewer\'s own_line probe');
  assert.equal((await run('labelled', [meta('1001')])).check_identity_verified, true);
  await assert.rejects(run('formula', [meta(), 'Batch #'], '1001', '<c r="B3"><f>999</f></c>'), x => x.code === 'REPORT_MISMATCH', 'an uncached formula');
  await assert.rejects(run('formula-zero', [meta(), 'Batch #'], '1001', '<c r="B3"><f>0</f><v>0</v></c>'), x => x.code === 'REPORT_MISMATCH', 'a formula, even with a cached zero');
  await assert.rejects(run('empty', [meta(), 'Batch #'], '1001'), x => x.code === 'EMPTY_CHECK_REPORT', 'control: the real blank marker is still empty');
});

test('0.18.22 R2-5: backfill re-verifies the bytes: a real OOXML container, title and dates, and an identity proof bound to the file hash', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-r2-bf-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const st = new Store(':memory:'); t.after(() => st.close());
  const job = async (data, digest, sideDigest = digest) => {
    const id = randomUUID(), sha256 = createHash('sha256').update(data).digest('hex'), name = `check-eft_${oct.start_date}_${oct.end_date}_${id}_check01.xlsx`;
    const f = { name, bytes: data.length, sha256, check_ordinal: 1, ...(digest ? { identity_digest: digest } : {}) };
    st.save({ id, state: 'failed', filters: oct, partial: { checks_listed: 1, list_evidence: 'network_total', completed: [f] } });
    await writeFile(path.join(dir, name), data);
    await writeFile(path.join(dir, name + '.json'), JSON.stringify({ ...oct, ...f, format: 'xlsx', provider, source: eft.label, date_basis: eft.date_basis, title_verified: true, date_range_verified: true, check_identity_verified: true, generated_at: '2026-11-01T00:00:00.000Z', ...(sideDigest ? { identity_digest: sideDigest } : {}) }));
    return id;
  };
  const refusal = async id => { let e; await assert.rejects(backfillCapture(st, dir, { job_id: id }), x => (e = x, x.code === 'BILLING_CAPTURE_REFUSED')); assert.equal(st.batch(id + '-c1'), null); return e.refused[0].reason; };
  const fake = Buffer.from('PK NOT A ZIP [Content_Types].xml xl/workbook.xml SYNTHETIC_INVALID_CONTAINER '.repeat(4));
  assert.equal(detectFormat(fake), 'xlsx', 'the byte sniff alone still says xlsx'); assert.equal(ooxmlContainer(fake), false);
  assert.equal(await refusal(await job(fake, 'a'.repeat(64))), 'container_invalid', 'the reviewer\'s marker-only bytes');
  const real = xlsx(['Check/EFT Number', meta('1001')]); assert.equal(ooxmlContainer(real), true);
  const proof = await (async () => { const p = path.join(dir, 'probe.xlsx'); await writeFile(p, real); return verifyFile(p, 'xlsx', eft, oct, '1001'); })();
  assert.match(proof.identity_digest, /^[a-f0-9]{64}$/);
  assert.equal(await refusal(await job(real, null)), 'identity_unbound', 'no recorded identity proof');
  assert.equal(await refusal(await job(real, proof.identity_digest, 'b'.repeat(64))), 'identity_unbound', 'sidecar proof differs');
  assert.equal(await refusal(await job(real, 'c'.repeat(64))), 'reverify_failed', 'a proof that is not this file\'s');
  const wrongYear = xlsx(['Check/EFT Number', meta('1001').replace('10/1/2026 - 10/31/2026', '10/1/2025 - 10/31/2025')]);
  assert.equal(await refusal(await job(wrongYear, proof.identity_digest)), 'reverify_failed', 'title/dates re-verified from the bytes');
  const ok = await job(real, proof.identity_digest), res = await backfillCapture(st, dir, { job_id: ok });
  assert.deepEqual([res.captured[0].state, res.list_coverage], ['captured', 'complete']); assert.ok(st.batch(ok + '-c1'));
});

test('0.18.22 R2-6: a placeholder label never reaches Process', async t => {
  assert.deepEqual(['None', 'n/a', '', '-- Select --', '(none)', 'Select', '1001', 'No check - 10/28/2026'].map(placeholderLabel), [true, true, true, true, true, true, false, false]);
  assert.equal(labelShape('None'), 'placeholder_word'); assert.equal(checkId('None'), 'None', 'the grammar alone would accept it');
  const f = await sharedFixture(t, { checks: ['None', '1001'] }), { q } = queueFor(t, f);
  const job = await q.wait(q.submit(req('check-eft')).id);
  assert.deepEqual(job.partial.outcomes.map(o => [o.outcome, o.reason ?? null]), [['needs_review', 'placeholder_label'], ['captured', null]]);
  assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), ['1001']); assert.match(job.message, /1 check label could not be tied to one identifier \(ambiguous, unparseable or a placeholder entry\)/); await f.clean();
});

test('0.18.22 R2-8: listing actions run on the remaining deadline: a trigger click that cannot happen in time never fires late', async t => {
  const f = await sharedFixture(t, { checks: ['1001'], primeng: true, formHook: "const refresh=window.refresh;window.refresh=()=>{refresh();const d=document.querySelector('[data-name=\"Check/EFT Number\"]');if(!d.querySelector('input').disabled&&!window.syntheticDelayed){window.syntheticDelayed=true;const b=d.querySelector('button');b.disabled=true;setTimeout(()=>b.disabled=false,7000);}};" });
  let at = null, e; try { await exportBilling(f.r, req('check-eft'), 'action-deadline', m => { if (m === 'Listing checks in the date range') at = Date.now(); }, { listDeadlineMs: 1000, pollMs: 100 }); } catch (x) { e = x; }
  const elapsed = Date.now() - at;
  assert.equal(e?.code, 'CHECK_LIST_INCOMPLETE'); assert.ok(elapsed < 4000, `ended after ${elapsed} ms`); assert.equal(f.closed[0].checkOpens, 0, 'the click never fired');
  assert.deepEqual([f.processed.length, e.form_hygiene], [0, 'discarded']); await f.clean();
});
