import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { sharedFixture, fileBytes, ALL_FORMATS } from './billing-fixture.mjs';
import { verifyFile } from './billing-export.mjs';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Runner, ReportError, origin, provider } from './report.mjs';
import { Store, key } from './store.mjs';
import { Queue, requeueable } from './queue.mjs';
import { createServer } from './server.mjs';
import { buildServer } from './mcp-server.mjs';
import { billingForms, SUBMIT_ID, readForm, readDropdownNames } from './discovery.mjs';
import { EXPECTED, normalize } from './discovery-expected.mjs';
import { reportFailure, DIALOG_BUTTONS, DIALOG_PHRASES } from './report-diagnostics.mjs';
import { billingFilters, detectFormat, inspectDownload, exportBilling, verifyForm, within, surveyDialogs, dialogsAllowed, dialogVerdict, DIALOG_CSS, optionRows, labelShape, checkId, checkLabel, labelTokens, labelTemplate, identityKeys, pinnedDiscard, pinSurface, listEnd } from './billing-export.mjs';
import { BILLING_EXPORTS, FORMAT_LABELS, billingReportIds, exportExpectation, offeredFormats, chooseFormat, publicBillingExports } from './billing-expected.mjs';

// All data below is synthetic: fictional provider names, fictional check numbers, no patient information of any kind.
const vo = 'https://lasapcnx.netsmartcloud.com', TODAY = '2026-10-23';
const ids = { 'contract-performance-2023': 'USER_Report901', 'check-eft': 'USER_Report902', 'eob-summary': 'USER_Report903' };
const req = (report, extra = {}) => billingFilters({ report, start_date: '2026-07-01', end_date: '2026-10-22', ...extra }, TODAY);

// ---- Pure rules --------------------------------------------------------------------------------------------------------
test('the three exports map to the exact discovery titles and to parameter groups the guide lists', () => {
  assert.deepEqual(billingReportIds, ['contract-performance-2023', 'check-eft', 'eob-summary']);
  for (const id of billingReportIds) {
    const d = BILLING_EXPORTS[id], names = EXPECTED[d.expectKey].map(g => g.name);
    assert.equal(d.label, billingForms[id], id);
    for (const n of [d.provider, ...d.dates, d.choice?.group, d.mode?.group, d.checks].filter(Boolean)) assert.ok(names.includes(n), `${id}: ${n}`);
  }
  assert.deepEqual(BILLING_EXPORTS['contract-performance-2023'].choice, { group: 'Detail or Summary?', value: 'Detail' });
  assert.deepEqual(BILLING_EXPORTS['check-eft'].mode, { group: 'All of Date Range?', value: 'Date Range' });
  assert.deepEqual(BILLING_EXPORTS['check-eft'].preferred, ['xlsx']); assert.deepEqual(BILLING_EXPORTS['eob-summary'].preferred, ['xlsx']);
  assert.deepEqual(BILLING_EXPORTS['contract-performance-2023'].preferred, ['csv', 'xlsx'], 'CSV first, XLSX next; never legacy XLS or PDF');
  assert.deepEqual(publicBillingExports().map(x => x.formats), [['Separated Values (CSV)', 'Microsoft Excel Record (XLSX)'], ['Microsoft Excel Record (XLSX)'], ['Microsoft Excel Record (XLSX)']]);
  assert.deepEqual(publicBillingExports().map(x => [x.id, x.one_file_per_check, x.read_only]), [['contract-performance-2023', false, true], ['check-eft', true, true], ['eob-summary', false, true]]);
});

test('requests take exactly report and two real, ordered, non-future dates', () => {
  assert.deepEqual(req('check-eft'), { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-22', programs: ['ALL'], format: 'file' });
  assert.equal(billingFilters({ report: 'eob-summary', start_date: '2026-10-23', end_date: '2026-10-23' }, TODAY).end_date, '2026-10-23');
  const bad = [null, [], 'x', {}, { report: 'check-eft' }, { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-22', programs: ['ALL'] }, { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-22', format: 'pdf' },
    { report: 'census', start_date: '2026-07-01', end_date: '2026-10-22' }, { report: 'contract-performance-2020', start_date: '2026-07-01', end_date: '2026-10-22' }, { report: 'toString', start_date: '2026-07-01', end_date: '2026-10-22' },
    { report: 'check-eft', start_date: '2026-02-30', end_date: '2026-10-22' }, { report: 'check-eft', start_date: '2026-10-22', end_date: '2026-07-01' }, { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-24' },
    { report: 'check-eft', start_date: '2000-01-01', end_date: '2026-10-22' }, { report: 'check-eft', start_date: '07/01/2026', end_date: '10/22/2026' }, { report: 'check-eft', start_date: 20260701, end_date: '2026-10-22' }];
  for (const b of bad) assert.throws(() => billingFilters(b, TODAY), e => e instanceof ReportError && e.status === 400 || e.status === 404, JSON.stringify(b));
  assert.throws(() => billingFilters({ report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-24' }, TODAY), e => e.code === 'INVALID_DATE' && /future/.test(e.message));
});

test('the viewer format list is matched against the exact allowlist and the preference order decides', () => {
  const { offered, other } = offeredFormats([' microsoft  excel record (xlsx) ', 'Rich Text Format (RTF)', 'Adobe Acrobat (PDF)', 'Microsoft Excel Record (XLS) extra', 5, null]);
  assert.deepEqual(offered, ['xlsx', 'pdf']); assert.equal(other, 4);
  assert.deepEqual(offeredFormats(['Microsoft Excel Record (XLS)', 'Microsoft Excel Record (XLSX)']).offered, ['xls', 'xlsx']);
  assert.deepEqual(offeredFormats('nope'), { offered: [], other: 0 });
  for (const id of ['check-eft', 'eob-summary']) {
    assert.equal(chooseFormat(BILLING_EXPORTS[id], ['xls', 'xlsx', 'csv', 'pdf']), 'xlsx');
    assert.equal(chooseFormat(BILLING_EXPORTS[id], ['xls', 'pdf', 'csv']), null, 'XLSX only: never legacy XLS, PDF or CSV');
  }
  assert.equal(chooseFormat(BILLING_EXPORTS['contract-performance-2023'], ['xls', 'xlsx', 'csv', 'pdf']), 'csv');
  assert.equal(chooseFormat(BILLING_EXPORTS['contract-performance-2023'], ['xls', 'xlsx', 'pdf']), 'xlsx');
  assert.equal(chooseFormat(BILLING_EXPORTS['contract-performance-2023'], ['xls', 'pdf']), null);
  assert.equal(Object.keys(FORMAT_LABELS).length, 4);
});

test('downloaded bytes are identified by content, never by name or by the viewer choice', () => {
  const pad = (b, n = 200) => Buffer.concat([b, Buffer.alloc(Math.max(0, n - b.length))]);
  const xls = pad(Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(40), Buffer.from('Workbook', 'utf16le')]));
  const xlsx = pad(Buffer.from('PK\x03\x04 [Content_Types].xml xl/workbook.xml'));
  const pdf = pad(Buffer.from('%PDF-1.4\n'));
  const csv = Buffer.from('"Report"\r\n"A","B"\r\n"1","2"\r\n'.padEnd(200, ' '));
  assert.deepEqual([xls, xlsx, pdf, csv].map(detectFormat), ['xls', 'xlsx', 'pdf', 'csv']);
  for (const bad of [Buffer.from('<html><body>Login</body></html>'.padEnd(200)), pad(Buffer.from('PK\x03\x04 nothing')), pad(Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])), pad(Buffer.from([1, 2, 3, 0, 0]))]) assert.ok(['html', 'other'].includes(detectFormat(bad)));
  assert.equal(inspectDownload(xls, 'xls'), 'xls'); assert.equal(inspectDownload(xlsx, 'xlsx'), 'xlsx');
  for (const [data, sel] of [[xls, 'xlsx'], [xlsx, 'xls']]) assert.throws(() => inspectDownload(data, sel), e => e.code === 'INVALID_DOWNLOAD', 'the detected format must be exactly the selected one');
  assert.equal(inspectDownload(pdf, 'pdf'), 'pdf'); assert.equal(inspectDownload(csv, 'csv'), 'csv');
  for (const [data, sel] of [[pdf, 'xls'], [xls, 'pdf'], [csv, 'xlsx'], [xlsx, 'csv'], [Buffer.from('<html>x</html>'.padEnd(200)), 'xls'], [Buffer.alloc(10), 'pdf']]) assert.throws(() => inspectDownload(data, sel), e => e.code === 'INVALID_DOWNLOAD');
});

test('label expectations accept the date spelling PCNX uses for accessible names and nothing looser', () => {
  const exp = exportExpectation('contract-performance-2023');
  assert.ok(exp.phrases.includes('service begin date date')); assert.ok(exp.phrases.includes('service begin date'));
  assert.ok(!exp.phrases.includes('begin date')); assert.ok(!exp.phrases.some(p => /process|submit/.test(p)));
  assert.equal(exp.groups[exp.index('Service Provider(s)')].policy, 'provider');
  const live = (fields, seen, dds = []) => ({ form: { fields, seen, omitted: {} }, dds });
  const field = (phrase, extra = {}) => ({ index: 1, kind: 'input', type: 'text', phrase, button: -1, required: false, disabled: false, ...extra });
  const submit = (n = 1) => Array.from({ length: n }, () => ({ index: 9, kind: 'submit', type: 'submit', phrase: -1, button: 0, required: false, disabled: false }));
  const d = BILLING_EXPORTS['contract-performance-2023'], all = exp.groups.map((_, gi) => exp.groupOf.findIndex(g => g === gi));
  const good = live([...all.map(p => field(p)), ...submit()], all);
  assert.doesNotThrow(() => verifyForm(good, exp, d));
  assert.throws(() => verifyForm(live(good.form.fields.slice(0, -1), all), exp, d), e => e.code === 'BILLING_FORM_MISMATCH' && /Process/.test(e.message));
  assert.throws(() => verifyForm(live([...good.form.fields, ...submit()], all), exp, d), e => e.code === 'BILLING_FORM_MISMATCH');
  assert.throws(() => verifyForm(live(good.form.fields, all.slice(1)), exp, d), e => e.code === 'BILLING_FORM_MISMATCH' && e.message.includes('Service Provider(s)'));
  assert.throws(() => verifyForm(live(good.form.fields.slice(1), all), exp, d), e => /no control found/.test(e.message));
  assert.throws(() => verifyForm(live([...good.form.fields, field(-1, { required: true })], all), exp, d), e => /required control/.test(e.message));
  assert.doesNotThrow(() => verifyForm(live([...good.form.fields, field(-1), field(-1, { required: true, type: 'hidden' })], all), exp, d));
});


const bytes={xls:fileBytes("xls"),xlsx:fileBytes("xlsx"),pdf:fileBytes("pdf")};
test('POST /api/reports/billing-export validates, queues, and serves each file by exact name', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-state-')), downloads = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-dl-'));
  const { writeFile } = await import('node:fs/promises');
  const runner = { status: async () => ({ state: 'ready' }), canConnect: async () => true, close: async () => {}, dir: downloads };
  const app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '' });
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(downloads, { recursive: true, force: true }); });
  const seen = [];
  app.queue.billing = async (_r, filters, id) => {
    seen.push(filters);
    if (filters.report === 'check-eft') {
      await writeFile(path.join(downloads, 'a.xls'), bytes.xls); await writeFile(path.join(downloads, 'b.xlsx'), bytes.xlsx);
      return { report: 'check-eft', files: [{ name: 'a.xls', format: 'xls', bytes: 300 }, { name: 'b.xlsx', format: 'xlsx', bytes: 300 }], file_count: 2, format: 'mixed', exported: true, read_only: true };
    }
    await writeFile(path.join(downloads, 'c.pdf'), bytes.pdf);
    return { report: filters.report, name: 'c.pdf', files: [{ name: 'c.pdf', format: 'pdf', bytes: 300 }], file_count: 1, format: 'pdf', exported: true, read_only: true };
  };
  const call = (p, body, method = body ? 'POST' : 'GET') => fetch(app.base + p, { method, headers: { 'X-PCNX-Token': app.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  for (const body of [{}, { report: 'census', start_date: '2026-07-01', end_date: '2026-07-31' }, { report: 'check-eft', start_date: '2026-07-01', end_date: '2999-01-01' }, { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-07-31', programs: ['ALL'] }]) {
    const res = await call('/api/reports/billing-export', body); assert.ok([400, 404].includes(res.status), JSON.stringify(body)); assert.equal(seen.length, 0);
  }
  const listing = await (await call('/api/reports')).json(); assert.deepEqual(listing.billing_exports.map(x => x.id), billingReportIds); assert.ok(listing.reports.length > 5);
  let res = await call('/api/reports/billing-export', { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-07-31' }); assert.equal(res.status, 202);
  const job = await res.json(); const done = await app.queue.wait(job.id); assert.equal(done.state, 'complete');
  assert.deepEqual(seen[0], { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-07-31', programs: ['ALL'], format: 'file' });
  res = await call(`/api/jobs/${job.id}/download`); assert.equal(res.status, 400); assert.equal((await res.json()).code, 'FILE_NAME_REQUIRED');
  res = await call(`/api/jobs/${job.id}/download?name=b.xlsx`); assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /spreadsheetml/); assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.xlsx);
  res = await call(`/api/jobs/${job.id}/download?name=a.xls`); assert.equal(res.headers.get('content-type'), 'application/vnd.ms-excel'); await res.arrayBuffer();
  for (const q of ['?name=..%5Creports.sqlite', '?name=c.pdf', '?name=a.xls&name=b.xlsx&x=1']) { res = await call(`/api/jobs/${job.id}/download${q}`); assert.ok([400, 404].includes(res.status), q); await res.arrayBuffer(); }
  res = await call(`/api/jobs/${job.id}/export`); const exp = await res.json(); assert.equal(exp.files.length, 2); assert.equal(exp.result.file_count, 2);
  res = await call('/api/reports/billing-export', { report: 'contract-performance-2023', start_date: '2026-07-01', end_date: '2026-10-22' });
  const cpr = await res.json(); await app.queue.wait(cpr.id);
  res = await call(`/api/jobs/${cpr.id}/download`); assert.equal(res.headers.get('content-type'), 'application/pdf'); assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.pdf);
  res = await call(`/api/jobs/${cpr.id}/data`); assert.equal(res.status, 400);
});

test('pcnx_billing_export is a compact-only tool that queues the exact request and follows the job', async () => {
  const calls = [], jobId = '33333333-3333-4333-8333-333333333333';
  const api = async (url, body) => { calls.push({ url, body }); return url === '/api/reports/billing-export' ? { id: jobId, state: 'queued' } : { id: jobId, state: 'complete', result: { files: [{ name: 'x.xls' }] } }; };
  const open = async toolset => {
    const server = buildServer({ api, readFile: async () => Buffer.alloc(0), toolset }), [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
    const client = new Client({ name: 'billing-test', version: '1' }); await client.connect(ct); return client;
  };
  const compact = await open('compact');
  try {
    const tool = (await compact.listTools()).tools.find(t => t.name === 'pcnx_billing_export');
    assert.deepEqual(tool.inputSchema.properties.report.enum, billingReportIds); assert.deepEqual(tool.inputSchema.required.sort(), ['end_date', 'report', 'start_date']);
    assert.equal(tool.annotations.readOnlyHint, false); assert.ok(tool.description.length <= 300); assert.match(tool.description, /read-only/i);
    const args = { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-22', wait_ms: 2000 };
    const r = await compact.callTool({ name: 'pcnx_billing_export', arguments: args });
    assert.ok(!r.isError); assert.equal(JSON.parse(r.content[0].text).state, 'complete');
    assert.deepEqual(calls[0], { url: '/api/reports/billing-export', body: { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-22' } }); assert.match(calls[1].url, new RegExp(`^/api/jobs/${jobId}\\?wait_ms=`));
    calls.length = 0;
    const nowait = await compact.callTool({ name: 'pcnx_billing_export', arguments: { ...args, wait_ms: 0 } }); assert.equal(JSON.parse(nowait.content[0].text).state, 'queued'); assert.equal(calls.length, 1);
    for (const bad of [{ ...args, report: 'census' }, { ...args, report: 'contract-performance-2020' }, { report: 'check-eft', start_date: '2026-07-01' }]) {
      const before = calls.length, res = await compact.callTool({ name: 'pcnx_billing_export', arguments: bad }); assert.equal(res.isError, true, JSON.stringify(bad)); assert.equal(calls.length, before);
    }
  } finally { await compact.close(); }
  const legacy = await open('legacy');
  try { assert.equal((await legacy.listTools()).tools.some(t => t.name === 'pcnx_billing_export'), false, 'the frozen 0.14.x legacy surface is unchanged'); } finally { await legacy.close(); }
});

// 0.18.22: list_evidence_detail without its network counts (asserted in billing-sol-r2.test.mjs). 0.18.27: the evidence is component_list.
const plain = d => d && Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'network'));
const queueFor = (t, f) => {
  const store = new Store(':memory:'), q = new Queue(store, f.r, f.dir);
  t.after(() => { q.closing = true; store.close(); });
  return { q, store };
};
const sha = data => createHash('sha256').update(data).digest('hex');
const batchRows = store => store.db.prepare('SELECT b.id,b.report,b.k,b.at,b.d,o.state FROM batches b LEFT JOIN archive_outbox o ON o.snapshot_id=b.id ORDER BY b.rowid').all();

// ---- 0.18.0: shared session ---------------------------------------------------------------------------------------------
test('0.18.0 shared session: CPR, Check/EFT and EOB run on owned pages of the main context; the main page stays at clean Home; Yes/No is never answered', async t => {
  for (const report of billingReportIds) await t.test(report, async t => {
    const f = await sharedFixture(t), { q, store } = queueFor(t, f), job = await q.wait(q.submit(req(report)).id);
    assert.equal(job.state, 'complete', JSON.stringify(job));
    assert.equal(q.paused, false); assert.equal(f.r.busy, false); assert.equal(job.result.session, 'shared');
    const n = report === 'check-eft' ? 2 : 1;
    assert.equal(job.result.file_count, n); assert.equal(f.processed.length, n);
    assert.equal(f.tasks.length, n + (report === 'check-eft' ? 1 : 0), 'one owned page per pass, including the Check/EFT listing pass');
    assert.ok(f.tasks.every(p => p.context() === f.ctx && p.isClosed()));
    assert.ok(f.closed.length === f.tasks.length && f.closed.every(x => x.auth === 'synthetic-session' && x.runs <= 1));
    for (const entry of job.result.files) {
      const data = await readFile(path.join(f.dir, entry.name)), receipt = JSON.parse(await readFile(path.join(f.dir, entry.name + '.json')));
      assert.equal(sha(data), entry.sha256); assert.equal(entry.format, report === 'contract-performance-2023' ? 'csv' : 'xlsx');
      assert.equal(entry.bytes, data.length); assert.equal(receipt.title_verified, true); assert.equal(receipt.date_range_verified, true);
    }
    if (report === 'check-eft') { assert.equal(job.result.checks.declared_count, 3); assert.equal(job.result.checks.exported, 2); assert.equal(job.result.checks.skipped_denied, 1); assert.equal(job.result.checks.not_attempted, 0); }
    assert.equal(batchRows(store).length, n);
    await f.clean();
  });
});

test('0.18.0 archive capture: one batches row per verified file with the exact metadata shape and an outbox entry', async t => {
  for (const report of billingReportIds) await t.test(report, async t => {
    // Distinctive synthetic check labels: hex hashes, UUIDs and temp paths cannot match them by chance.
    const f = await sharedFixture(t, { checks: ['SYNCHK-ALPHA', 'SYNCHK-BRAVO', 'DENIED-77'] }), { q, store } = queueFor(t, f), woke = [];
    store.onCapture = id => woke.push(id);
    const job = await q.wait(q.submit(req(report)).id), rows = batchRows(store), per = report === 'check-eft';
    assert.equal(job.state, 'complete', JSON.stringify(job));
    assert.deepEqual(rows.map(r => r.id), per ? [`${job.id}-c1`, `${job.id}-c2`] : [job.id]);
    assert.deepEqual(woke, rows.map(r => r.id)); assert.ok(rows.every(r => r.state === 'pending'));
    assert.deepEqual(per ? job.result.snapshot_ids : job.result.snapshot_id, per ? rows.map(r => r.id) : job.id);
    assert.deepEqual(store.job(job.id).result.files.map(x => x.snapshot_id), rows.map(r => r.id));
    rows.forEach((row, i) => {
      const d = JSON.parse(row.d), file = job.result.files[i];
      assert.equal(row.report, report); assert.equal(row.k, key(job.filters)); assert.equal(row.at, d.generated_at); assert.ok(Number.isFinite(Date.parse(row.at)));
      assert.deepEqual(d, { id: row.id, report, sha256: file.sha256, source_file: path.resolve(f.dir, file.name), format: report === 'contract-performance-2023' ? 'csv' : 'xlsx',
        filters: { report, start_date: '2026-07-01', end_date: '2026-10-22', programs: ['ALL'] }, programs: ['ALL'], generated_at: d.generated_at, date_basis: BILLING_EXPORTS[report].date_basis,
        records: null, columns: [], title_verified: true, date_range_verified: true, check_ordinal: per ? i + 1 : null, check_count: per ? 2 : null, ...(per ? { list_coverage: 'complete', list_evidence: 'declared_total' } : {}) });
      assert.ok(path.isAbsolute(d.source_file)); assert.equal(store.batch(row.id).id, row.id);
    });
    assert.ok(!rows.some(r => /SYNCHK|DENIED/.test(r.d)), 'no check text in archive metadata');
    await f.clean();
  });
});

test('0.18.0 job reads list the files and the archive receipt under database', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-state-')), downloads = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-dl-'));
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(path.join(stateDir, 'private'), { recursive: true });
  await writeFile(path.join(stateDir, 'private', 'archive.json'), JSON.stringify({ python: 'C:\\synthetic\\python.exe', worker: 'C:\\synthetic\\worker.py', root: 'C:\\synthetic', release: 'C:\\synthetic\\release' }));
  const runner = { status: async () => ({ state: 'ready' }), canConnect: async () => true, close: async () => {}, dir: downloads };
  const app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '' });
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(downloads, { recursive: true, force: true }); });
  app.archive.start = () => {}; // no worker process in tests: receipts stay pending
  const xlsx = fileBytes('xlsx'), file = (name, extra = {}) => ({ name, format: 'xlsx', bytes: xlsx.length, sha256: sha(xlsx), title_verified: true, date_range_verified: true, generated_at: '2026-10-23T01:02:03.000Z', ...extra });
  app.queue.billing = async (_r, filters) => {
    if (filters.report === 'check-eft') { for (const n of ['a.xlsx', 'b.xlsx']) await writeFile(path.join(downloads, n), xlsx); return { report: 'check-eft', date_basis: 'check dates', files: [file('a.xlsx', { check_ordinal: 1 }), file('b.xlsx', { check_ordinal: 2 })], file_count: 2, format: 'xlsx', exported: true, read_only: true, generated_at: '2026-10-23T01:02:04.000Z' }; }
    await writeFile(path.join(downloads, 'e.xlsx'), xlsx); return { report: filters.report, date_basis: 'EOB dates', name: 'e.xlsx', files: [file('e.xlsx')], file_count: 1, format: 'xlsx', exported: true, read_only: true, generated_at: '2026-10-23T01:02:04.000Z' };
  };
  const call = (p, body) => fetch(app.base + p, { method: body ? 'POST' : 'GET', headers: { 'X-PCNX-Token': app.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const eob = await (await call('/api/reports/billing-export', { report: 'eob-summary', start_date: '2026-07-01', end_date: '2026-07-31' })).json(); await app.queue.wait(eob.id);
  let got = await (await call(`/api/jobs/${eob.id}`)).json();
  assert.equal(got.state, 'complete'); assert.deepEqual(got.result.files.map(x => x.name), ['e.xlsx']); assert.equal(got.database.snapshot_id, eob.id); assert.equal(got.database.state, 'pending');
  const chk = await (await call('/api/reports/billing-export', { report: 'check-eft', start_date: '2026-07-01', end_date: '2026-07-31' })).json(); await app.queue.wait(chk.id);
  got = await (await call(`/api/jobs/${chk.id}`)).json();
  assert.deepEqual(got.database.captures.map(x => [x.snapshot_id, x.state]), [[`${chk.id}-c1`, 'pending'], [`${chk.id}-c2`, 'pending']]);
  const res = await call(`/api/jobs/${chk.id}/download?name=b.xlsx`); assert.equal(res.status, 200); assert.deepEqual(Buffer.from(await res.arrayBuffer()), xlsx);
});

test('0.18.0 formats: CPR prefers CSV then XLSX, the others XLSX only; nothing offered means UNSUPPORTED_FORMAT and no download', async t => {
  for (const [report, formats, want] of [
    ['contract-performance-2023', ALL_FORMATS, 'csv'], ['contract-performance-2023', ['Adobe Acrobat (PDF)', 'Microsoft Excel Record (XLS)', 'Microsoft Excel Record (XLSX)'], 'xlsx'],
    ['eob-summary', ALL_FORMATS, 'xlsx'], ['check-eft', ALL_FORMATS, 'xlsx'],
    ['contract-performance-2023', ['Adobe Acrobat (PDF)', 'Microsoft Excel Record (XLS)'], null], ['eob-summary', ['Separated Values (CSV)', 'Microsoft Excel Record (XLS)', 'Adobe Acrobat (PDF)'], null]
  ]) await t.test(`${report} ${want}`, async t => {
    const f = await sharedFixture(t, { formats, checks: ['1001'] });
    if (want) { const out = await exportBilling(f.r, req(report), 'format'); assert.deepEqual(out.files.map(x => x.format), [want]); assert.equal(out.format, want); }
    else { await assert.rejects(exportBilling(f.r, req(report), 'format'), e => e.code === 'UNSUPPORTED_FORMAT' && e.process_started === true); assert.deepEqual(await readdir(f.dir), []); }
    await f.clean();
  });
});

test('0.18.1 Process id shape: an optional bracketed MSO prefix is accepted; other shapes still fail closed', () => {
  for (const id of ['nxSubmitButton_[MSO]USER_Report123', 'nxSubmitButton_[MSO]USER_Report79', 'nxSubmitButton_USER_Report123', 'nxSubmitButton_Report12', 'nxSubmitButton_[MSO]Report903'])
    assert.ok(SUBMIT_ID.test(id), id);
  for (const id of ['nxSubmitButton_[MSO][X]USER_Report1', 'nxSubmitButton_[MS0]USER_Report1', 'nxSubmitButton_[]USER_Report1', 'nxSubmitButton_[MSO USER_Report1', 'nxSubmitButton_USER_Report1234567',
    'nxSubmitButton_[MSO]USER_Report', 'nxSubmitButton_[MSO]USER_Report1"]', 'nxSubmitButton_[MSO]USER_Report1 x', 'nxSubmitButton_[M-O]USER_Report1', 'nxSubmitButton_a_b_Report1', 'Submit_[MSO]USER_Report1'])
    assert.equal(SUBMIT_ID.test(id), false, id);
});

test('0.18.1 bracketed [MSO]USER_ReportNNN forms export end to end; the missing-date detector still recognizes their warning', async t => {
  for (const report of ['eob-summary', 'check-eft', 'contract-performance-2023']) await t.test(report, async t => {
    const f = await sharedFixture(t, { idPrefix: '[MSO]' }), { q } = queueFor(t, f), job = await q.wait(q.submit(req(report)).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.result.file_count, report === 'check-eft' ? 2 : 1); await f.clean();
  });
  await t.test('missing dates', async t => {
    const f = await sharedFixture(t, { idPrefix: '[MSO]', missingDates: true }), { q } = queueFor(t, f), job = await q.wait(q.submit(req('eob-summary')).id);
    assert.equal(job.state, 'failed'); assert.equal(job.code, 'REPORT_DATE_REVIEW_REQUIRED'); assert.equal(job.report_failure.confirmation_reason, 'date_entry_rejected'); assert.equal(job.process_started, true); await f.clean();
  });
});

test('0.18.1 a pre-Process failure discards only the form its pass opened, with that form\'s Discard, then verifies Home', async t => {
  for (const [name, cfg, report, code] of [
    ['form mismatch', { formExtra: '<textarea aria-label="Other session notes">SYNTHETIC</textarea>' }, 'eob-summary', 'BILLING_FORM_MISMATCH'],
    ['incomplete check list', { checks: ['1001', '1002', '1003'], total: 9 }, 'check-eft', 'CHECK_LIST_INCOMPLETE']
  ]) await t.test(name, async t => {
    const f = await sharedFixture(t, cfg); let err;
    await assert.rejects(exportBilling(f.r, req(report), 'hygiene', undefined, { listMs: 700, pollMs: 50 }), e => (err = e, e.code === code));
    assert.equal(err.form_hygiene, 'discarded'); assert.match(err.message, /discarded with its own Discard and Home was verified/); assert.doesNotMatch(err.message, /Nothing was discarded/);
    assert.notEqual(err.process_started, true); assert.equal(f.processed.length, 0);
    assert.equal(f.closed[0].discards, 1); assert.deepEqual(f.closed[0].answers, ['Discard']); assert.equal(f.closed[0].runs, 0); await f.clean();
  });
  // 0.18.15 (Sol F1): a form whose id failed validation was never pinned, so it is left open, never discarded.
  await t.test('unverified id', async t => {
    const f = await sharedFixture(t, { idPrefix: '[MSO][X]' }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'hygiene'), e => (err = e, e.code === 'UNEXPECTED_OPEN_FORM'));
    assert.deepEqual([err.form_hygiene, err.review_required], ['left_open', true]); assert.match(err.message, /left open \(not discarded\)/);
    assert.equal(f.closed[0].discards, 0); assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
});

test('0.18.1 no Discard when a dialog is open, after Process, or before any form opened; the message says so', async t => {
  await t.test('dialog before Process', async t => {
    const f = await sharedFixture(t, { dialogOnDate: true }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'no-discard'), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
    assert.equal(err.form_hygiene, 'not_discarded'); assert.match(err.message, /closed without discarding its form/);
    assert.equal(f.closed[0].discards, 0); assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
  await t.test('after Process', async t => {
    const f = await sharedFixture(t, { missingDates: true }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'after'), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
    assert.equal(err.process_started, true); assert.equal(err.form_hygiene, undefined); assert.equal(f.closed[0].discards, 0); await f.clean();
  });
  await t.test('Home lock before the form opened', async t => {
    const f = await sharedFixture(t, { homeExtra: '<div role="dialog">Unsaved server form; unlock?</div>' }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'before'), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
    assert.equal(err.form_hygiene, undefined); assert.equal(f.closed[0].discards, 0); await f.clean();
  });
});

test('0.18.2 live shapes: unnamed controls bind to standalone labels by proximity and export end to end', async t => {
  for (const [name, report, cfg, groups, files] of [
    ['EOB (search box + checklist, Clear button)', 'eob-summary', { unnamed: true }, ['Select Provider(s)'], 1],
    ['CPR (two unnamed dropdowns, agency dropdown without Clear)', 'contract-performance-2023', { unnamed: true, providerDropdown: true }, ['Service Provider(s)', 'Detail or Summary?'], 1],
    ['Check/EFT ("All or Date Range?" + unnamed checks picker)', 'check-eft', { unnamed: true, modeLabel: 'All or Date Range?' }, ['All of Date Range?', 'Provider(s)', 'Check/EFT Number'], 2]
  ]) await t.test(name, async t => {
    const f = await sharedFixture(t, cfg), { q } = queueFor(t, f), job = await q.wait(q.submit(req(report)).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.result.file_count, files);
    assert.equal(job.result.binding, 'proximity'); assert.deepEqual(new Set(job.result.proximity_groups), new Set(groups));
    assert.ok(f.processed.every(s => s.provider === provider)); await f.clean();
  });
  await t.test('named mode list through the "All or Date Range?" variant', async t => {
    const f = await sharedFixture(t, { modeLabel: 'All or Date Range?', checks: ['1001'] }), out = await exportBilling(f.r, req('check-eft'), 'variant');
    assert.equal(out.file_count, 1); assert.equal(out.binding, undefined); await f.clean();
  });
});

test('0.18.2 proximity binding is one-to-one and fails closed', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), exp = exportExpectation('contract-performance-2023');
  const max = { fields: 150, labels: 80, dropdowns: 30, scan: 200, phrases: exp.phrases, buttons: ['process'], types: ['text', 'search'], state: true };
  const dd = (extra = '') => `<div class="p-dropdown"><input role="combobox"${extra}><span class="p-dropdown-label">Select</span></div>`;
  const group = (form, idx) => form.fields[idx].phrase >= 0 ? exp.groups[exp.groupOf[form.fields[idx].phrase]].name : null;
  const scan = async html => { await page.setContent(`<main>${html}<button id="nxSubmitButton_USER_Report1">Process</button></main>`); return { form: await page.locator('main').evaluate(readForm, max), dds: await page.locator('.p-dropdown').evaluateAll(readDropdownNames, max) }; };
  let s = await scan(`<label>Detail or Summary?</label>${dd()}`);
  assert.equal(group(s.form, 0), 'Detail or Summary?'); assert.equal(s.form.fields[0].binding, 'proximity'); assert.equal(s.dds[0].binding, 'proximity');
  s = await scan(`<label>Service Provider(s)</label><label>Detail or Summary?</label>${dd()}`); // another matched label between: only the nearer binds
  assert.equal(group(s.form, 0), 'Detail or Summary?');
  s = await scan(`<label>Detail or Summary?</label><input aria-label="Other Picker">${dd()}`); // first following element is named: unbound, never skipped
  assert.equal(s.form.fields[0].phrase, -1); assert.equal(s.form.fields[1].phrase, -1); assert.equal(s.dds[0].phrase, -1);
  s = await scan(`<label for="x">Detail or Summary?</label><input id="y">${dd()}`); // a label attached by for= never binds by proximity
  assert.ok(s.form.fields.slice(0, 2).every(f => f.phrase === -1)); assert.equal(s.dds[0].phrase, -1);
  s = await scan(`<label>Unapproved Picker</label>${dd()}`); // an unmatched label binds nothing
  assert.equal(s.dds[0].phrase, -1);
  s = await scan(`<label>Detail or Summary?</label>${dd()}${dd()}`); // the row is refused (two holders); first-following binds only the first
  assert.equal(s.dds[0].phrase >= 0, true); assert.equal(s.dds[1].phrase, -1);
  s = await scan(`<label>Service Provider(s)</label><input type="text" aria-label="search"><input type="text" required>`); // fixed widget-internal name counts as unnamed
  assert.equal(group(s.form, 0), 'Service Provider(s)'); assert.equal(s.form.fields[0].member, undefined); assert.equal(s.form.fields[1].member, true, '0.18.3: the row interior is approved');
  // The fail-closed checks still apply to a partially bound form, and the mismatch names what proximity bound.
  const live = { form: s.form, dds: s.dds, ddCount: s.dds.length };
  assert.throws(() => verifyForm(live, exp, BILLING_EXPORTS['contract-performance-2023']), e => e.code === 'BILLING_FORM_MISMATCH' && /proximity-bound: Service Provider\(s\)/.test(e.message));
});

test('0.18.3 row containers: holder interiors approved, either DOM order, sibling wrappers, labelled-by value labels', async t => {
  for (const [name, report, cfg, groups, files] of [
    ['EOB multiselect (filter + required inner input + checklist)', 'eob-summary', { unnamed: true, rows: true }, ['Select Provider(s)'], 1],
    ['EOB plain picker (search, checklist, required input)', 'eob-summary', { unnamed: true, rows: true, plainPicker: true }, ['Select Provider(s)'], 1],
    ['CPR label after its dropdown, labelled-by value labels', 'contract-performance-2023', { unnamed: true, rows: true, labelAfter: true, providerDropdown: true, labelledby: true }, ['Service Provider(s)', 'Detail or Summary?'], 1],
    ['CPR label before its dropdown', 'contract-performance-2023', { unnamed: true, rows: true, providerDropdown: true }, ['Service Provider(s)', 'Detail or Summary?'], 1],
    ['Check/EFT mode + multiselect + checks picker', 'check-eft', { unnamed: true, rows: true, modeLabel: 'All or Date Range?', labelledby: true }, ['All of Date Range?', 'Provider(s)', 'Check/EFT Number'], 2]
  ]) await t.test(name, async t => {
    const f = await sharedFixture(t, cfg), { q } = queueFor(t, f), job = await q.wait(q.submit(req(report)).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.result.file_count, files);
    assert.deepEqual(new Set(job.result.proximity_groups), new Set(groups)); assert.ok(f.processed.every(s => s.provider === provider)); await f.clean();
  });
});

test('0.18.3 binding refusals stay fail closed, and the diagnostic describes the elements after each label with fixed values only', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), exp = exportExpectation('eob-summary');
  const max = { fields: 150, labels: 80, dropdowns: 30, scan: 200, phrases: exp.phrases, buttons: ['process'], types: ['text', 'search'], state: true };
  const scan = async (html, extra = {}) => { await page.setContent(`<main>${html}<button id="nxSubmitButton_USER_Report1">Process</button></main>`); return page.locator('main').evaluate(readForm, { ...max, ...extra }); };
  const lab = '<div class="l"><label>Select Provider(s)</label></div>';
  let f = await scan(`<div class="row">${lab}<div class="p-multiselect"><input aria-label="search"><input required></div></div>`);
  assert.deepEqual(f.fields.slice(0, 2).map(x => [x.phrase >= 0, !!x.member]), [[true, false], [true, true]], 'holder primary plus approved required interior');
  f = await scan(`<div class="row">${lab}<div class="p-multiselect"><input aria-label="search"><input required></div><div class="p-dropdown"><input role="combobox" required></div></div>`);
  assert.deepEqual(f.fields.slice(0, 3).map(x => [x.phrase >= 0, !!x.member]), [[true, false], [true, true], [false, false]], 'two holders: the row is refused; only the first following holder binds, the other stays unapproved');
  f = await scan(`<div class="row">${lab}<input aria-label="search"><input aria-label="Post payments to ledger" required></div>`);
  assert.deepEqual(f.fields.slice(0, 2).map(x => [x.phrase >= 0, !!x.member]), [[true, false], [false, false]], 'a named control refuses the row interior and is never approved');
  f = await scan(`<div class="row">${lab}<input aria-label="Begin Date"></div>`);
  assert.equal(f.fields[0].phrase >= 0 && f.fields[0].binding === 'proximity', false, 'a control named with another expected phrase is never re-bound');
  f = await scan(`<div class="row">${lab}<div class="p-dropdown"><input role="combobox" aria-labelledby="elsewhere"></div></div><span id="elsewhere">Other Picker</span>`);
  assert.equal(f.fields[0].phrase, -1, 'aria-labelledby outside the holder is a name of its own');
  f = await scan(`<div class="row">${lab}<input aria-label="search"><input required></div>`, { diagnose: true });
  assert.equal(f.label_bindings.length, 1); assert.equal(f.label_bindings[0].container_depth, 2); assert.equal(f.label_bindings[0].bound, true);
  assert.deepEqual(f.label_bindings[0].after_label.map(x => [x.tag, x.holder, x.input, x.required, x.name, x.bound]), [['input', 'none', true, false, 'internal', true], ['input', 'none', true, true, 'none', true]]);
  assert.equal('label_bindings' in await scan(`<div class="row">${lab}<input aria-label="search"></div>`), false, 'export scans never carry the diagnostic');
});

test('0.18.4 the live 0.18.3 label_bindings shapes export: aria-labelledby names, checklist agency, trailing interior', async t => {
  for (const [name, report, cfg, labelledbyGroups, proximity, files] of [
    // CPR: [div dropdown MATCHED][input dropdown required MATCHED][input required other][input internal] for both pickers
    ['CPR', 'contract-performance-2023', { live184: true, providerDropdown: true }, ['Service Provider(s)', 'Detail or Summary?'], null, 1],
    // EOB: [input internal bound][input required internal][ul other]
    ['EOB', 'eob-summary', { live184: true }, [], ['Select Provider(s)'], 1],
    // Check/EFT: labelled-by mode and checks pickers + the EOB-style agency checklist
    ['Check/EFT', 'check-eft', { live184: true, modeLabel: 'All or Date Range?' }, ['All of Date Range?', 'Check/EFT Number'], ['Provider(s)'], 2]
  ]) await t.test(name, async t => {
    const f = await sharedFixture(t, cfg), { q } = queueFor(t, f), job = await q.wait(q.submit(req(report)).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.result.file_count, files);
    assert.deepEqual(new Set(job.result.labelledby_groups ?? []), new Set(labelledbyGroups));
    if (proximity) assert.deepEqual(new Set(job.result.proximity_groups), new Set(proximity));
    assert.ok(f.processed.every(s => s.provider === provider)); await f.clean();
  });
  await t.test('a trailing run broken by a named control leaves the required inner input unapproved', async t => {
    const f = await sharedFixture(t, { live184: true, trailBreak: true }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'trail-break'), e => (err = e, e.code === 'BILLING_FORM_MISMATCH'));
    assert.match(err.message, /required control\(s\) are not on the approved list/); assert.equal(f.processed.length, 0); await f.clean();
  });
});

test('0.18.4 aria-labelledby naming is exact: value labels are not names; a different group\'s name refuses proximity', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), exp = exportExpectation('contract-performance-2023');
  const max = { fields: 150, labels: 80, dropdowns: 30, scan: 200, phrases: exp.phrases, groupOf: exp.groupOf, buttons: ['process'], types: ['text', 'search', 'checkbox'], state: true, agency: normalize(provider) };
  const g = p => (p >= 0 ? exp.groups[exp.groupOf[p]].name : null);
  const scan = async html => { await page.setContent(`<main>${html}<button id="nxSubmitButton_USER_Report1">Process</button></main>`); return { form: await page.locator('main').evaluate(readForm, max), dds: await page.locator('.p-dropdown').evaluateAll(readDropdownNames, max) }; };
  let s = await scan('<div class="p-dropdown"><input role="combobox" aria-labelledby="v"><span class="p-dropdown-label" id="v">Detail or Summary?</span></div>');
  assert.equal(s.dds[0].phrase, -1, 'the value label is never a name, even when its text equals a parameter'); assert.equal(s.form.fields[0].phrase, -1);
  s = await scan('<label id="a">Detail or Summary?</label><div class="p-dropdown" aria-labelledby="a"><input role="combobox" required aria-labelledby="a"><input type="hidden" required></div>');
  assert.equal(g(s.dds[0].phrase), 'Detail or Summary?'); assert.equal(s.dds[0].binding, 'aria_labelledby');
  assert.deepEqual(s.form.fields.slice(0, 2).map(x => [g(x.phrase), x.binding, !!x.member]), [['Detail or Summary?', 'aria_labelledby', false], ['Detail or Summary?', 'aria_labelledby', true]], 'the holder interior is approved');
  s = await scan('<label id="a">Service Begin Date</label><label>Detail or Summary?</label><div class="p-dropdown" aria-labelledby="a"><input role="combobox" aria-labelledby="a"></div>');
  assert.equal(g(s.dds[0].phrase), 'Service Begin Date', 'its own accessible name wins'); assert.ok(!s.form.fields.some(x => g(x.phrase) === 'Detail or Summary?'), 'proximity never re-binds it to another group');
  s = await scan(`<label>Service Provider(s)</label><input aria-label="search"><input required aria-label="filter"><ul aria-label="checklist virtual scroll"><li><input type="checkbox" checked>${provider}</li><li><input type="checkbox">OTHER FICTIONAL AGENCY</li></ul>`);
  assert.deepEqual(s.form.fields.slice(0, 4).map(x => [g(x.phrase), !!x.member, !!x.agency_row]), [['Service Provider(s)', false, false], ['Service Provider(s)', true, false], [null, false, true], [null, false, false]]);
  s = await scan(`<label>Service Provider(s)</label><input aria-label="search"><ul><li><input type="checkbox" checked>OTHER FICTIONAL AGENCY</li></ul>`);
  assert.equal(s.form.fields[1].agency_row, undefined, 'another agency row is never excused');
  assert.throws(() => verifyForm({ form: s.form, dds: s.dds, ddCount: 0 }, exp, BILLING_EXPORTS['contract-performance-2023']), e => e.code === 'BILLING_FORM_MISMATCH');
});

test('0.18.5 the completion dialog is matched by shape; "Form Return" is a signal; anything else is unknown', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), form = BILLING_EXPORTS['eob-summary'].label, yn = '<button>Yes</button><button>No</button>', q = 'Do you wish to return to form?';
  const survey = async (html, diagnose = false) => { await page.setContent(`<main><p>Report form</p></main>${html}`); return page.locator('body').evaluate(surveyDialogs, { css: DIALOG_CSS, form, buttons: DIALOG_BUTTONS, phrases: DIALOG_PHRASES, diagnose }); };
  const old = `<div role="alertdialog" aria-label="Form Return"><p>${form} has completed. ${q}</p>${yn}</div>`;
  for (const [name, html] of [['the exact 0.18.4 shape', old],
    ['a Form Return heading', `<div role="alertdialog" aria-labelledby="h"><h2 id="h">Form Return</h2><p>${form} has completed. ${q}</p>${yn}</div>`],
    ['no name', `<div role="alertdialog"><p>${form} has completed. ${q}</p>${yn}</div>`],
    ['role dialog', `<div role="dialog" aria-modal="true"><p>${form} has completed. ${q}</p>${yn}</div>`],
    ['text without the form name', `<div role="alertdialog"><p>has completed. ${q}</p>${yn}</div>`],
    ['"the form"', `<div role="alertdialog"><p>${form} has completed.  Do you wish to return to the form?</p>${yn}</div>`],
    ['a bracketed MSO prefix, no question', `<div role="alertdialog"><p>[MSO] ${form} has completed.</p>${yn}</div>`],
    ['inside an empty mask', `<div class="p-dialog-mask" style="display:block">${old}</div>`]]) {
    const s = await survey(html);
    assert.ok(dialogsAllowed(s, true) && s.completion === 1, name); assert.equal(dialogsAllowed(s, false), false, name);
  }
  for (const [name, html] of [['three buttons', old.replace(yn, `${yn}<button>Close</button>`)], ['OK only', `<div role="alertdialog" aria-label="Form Return"><p>${form} has completed.</p><button>OK</button></div>`],
    ['wrong wording', old.replace('has completed.', 'has finished.')], ['extra text', old.replace(q, `${q} Start Date is required.`)],
    ['another form', old.replace(form, 'Another Report')], ['two dialogs', old + old], ['no role', old.replace('role="alertdialog"', 'class="p-dialog"')],
    ['a disabled Yes', old.replace('<button>Yes', '<button disabled>Yes')], ['an input', old.replace('</p>', '</p><input aria-label="Notes">')]]) {
    const s = await survey(html);
    assert.equal(dialogsAllowed(s, true), false, name);
  }
  // The diagnostic: fixed fields only; text and heading only on opt-in, capped.
  let s = await survey(old.replace(yn, `${yn}<button>Delete everything</button>`));
  assert.deepEqual(s.diag, { leaves: 1, waiting: 0, wrappers: 0, extras: false, bare: false, roles: ['alertdialog'], buttons: 3, controls: 3, button_labels: ['Yes', 'No', 'other'], has_form_return_name: true, heading_matches_form_return: false, text_has: ['has completed', 'return to form', 'export'] });
  s = await survey(`<div class="p-dialog-mask" style="display:block"><div role="dialog" aria-labelledby="t"><span id="t" class="p-dialog-title">Form Return</span><p>${'Synthetic notice. '.repeat(30)}</p><button>OK</button></div></div>`, true);
  assert.deepEqual([s.diag.roles, s.diag.button_labels, s.diag.has_form_return_name, s.diag.heading_matches_form_return, s.diag.heading], [['dialog'], ['OK'], true, true, 'Form Return']);
  assert.equal(s.diag.text.length, 240); assert.ok(s.diag.text.startsWith('Form ReturnSynthetic notice.'), 'textContent: no space between elements');
  const r = reportFailure({ confirmation_reason: 'unknown_dialog', dialog: { ...s.diag, leaves: 999, roles: ['dialog', 'PRIVATE'], button_labels: ['PRIVATE', 'Yes'], text_has: ['PRIVATE', 'error', 'error'], text: 'x'.repeat(500), heading: 'y'.repeat(200), extra: 'PRIVATE' } }).dialog;
  assert.deepEqual([r.leaves, r.roles, r.button_labels, r.text_has, r.text.length, r.heading.length, 'extra' in r], [64, ['dialog'], ['Yes'], ['error'], 240, 80, false]);
  assert.deepEqual(req('eob-summary', { diagnose_dialogs: true }).diagnose_dialogs, true); assert.equal('diagnose_dialogs' in req('eob-summary', { diagnose_dialogs: false }), false);
  assert.throws(() => req('eob-summary', { diagnose_dialogs: 'yes' }), e => e.code === 'INVALID_REQUEST');
});

test('0.18.5 a tolerant completion exports unanswered; an unknown one records report_failure.dialog (text only on opt-in)', async t => {
  await t.test('role dialog, no name, "the form"', async t => {
    const f = await sharedFixture(t, { dialog: '<div role="dialog"><p>{form} has completed. Do you wish to return to the form?</p><button>Yes</button><button>No</button></div>' });
    assert.equal((await exportBilling(f.r, req('eob-summary'), 'tolerant')).file_count, 1);
    assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
  for (const diagnose of [false, true]) await t.test(`three buttons, diagnose_dialogs ${diagnose}`, async t => {
    const f = await sharedFixture(t, { dialog: '<div role="alertdialog" aria-label="Form Return"><p>{form} has completed. Do you wish to return to form?</p><button>Yes</button><button>No</button><button>Close</button></div>' }), { q } = queueFor(t, f);
    const job = await q.wait(q.submit(req('eob-summary', diagnose ? { diagnose_dialogs: true } : {})).id), d = job.report_failure.dialog;
    assert.equal(job.code, 'REPORT_DATE_REVIEW_REQUIRED'); assert.equal(job.process_started, true); assert.equal(job.report_failure.confirmation_reason, 'unknown_dialog');
    assert.deepEqual([d.leaves, d.roles, d.buttons, d.button_labels, d.has_form_return_name, d.named, d.text_has.slice(0, 2)], [1, ['alertdialog'], 3, ['Yes', 'No', 'Close'], true, 1, ['has completed', 'return to form']]);
    assert.equal('text' in d, diagnose); assert.equal('heading' in d, diagnose);
    if (diagnose) assert.deepEqual([d.text, d.heading], [`${BILLING_EXPORTS['eob-summary'].label} has completed. Do you wish to return to form?`, 'Form Return']);
    assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
});

// 0.18.6: PCNX's waiting overlay, as the live 0.18.5 diagnostic showed it (role dialog, heading "Waiting", text "Processing...").
const OVERLAY = (text = 'Processing...', id = 'w') => `<mat-dialog-container id="${id}" role="dialog" aria-label="Waiting" class="mat-dialog-container"><app-waiting-dialog class="material-dialog"><div id="app-waiting-dialog-message" aria-label="Waiting Message">${text}</div></app-waiting-dialog></mat-dialog-container>`;
const COMPLETION = form => `<div role="alertdialog" aria-label="Form Return"><p>${form} has completed. Do you wish to return to form?</p><button>Yes</button><button>No</button></div>`;

test('0.18.6 the waiting overlay is waited through, never answered; the completion is judged once it is gone', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), form = BILLING_EXPORTS['eob-summary'].label;
  const survey = async html => { await page.setContent(`<main><p>Report form</p></main>${html}`); return page.locator('body').evaluate(surveyDialogs, { css: DIALOG_CSS, form, buttons: DIALOG_BUTTONS, phrases: DIALOG_PHRASES }); };
  const v = async html => { const s = await survey(html); return [dialogVerdict(s, false), dialogVerdict(s, true)]; };
  for (const text of ['Processing...', 'Loading...', 'Please wait...', 'Logging you in...', 'Enterprise authentication in progress...']) assert.deepEqual(await v(OVERLAY(text)), ['wait', 'wait'], text);
  assert.deepEqual(await v('<div role="dialog"><h2>Waiting</h2><p>Please wait...</p></div>'), ['wait', 'wait'], 'heading prefix');
  assert.deepEqual(await v('<mat-dialog-container aria-modal="true" aria-label="Waiting"><app-waiting-dialog>Loading...</app-waiting-dialog></mat-dialog-container>'), ['wait', 'wait'], 'app-waiting-dialog without a role');
  assert.ok(dialogsAllowed(await survey(OVERLAY()), false) && dialogsAllowed(await survey(OVERLAY()), true), 'an overlay alone is allowed at every stage');
  assert.deepEqual(await v(OVERLAY() + COMPLETION(form)), ['refuse', 'wait'], 'beside the overlay the completion is not yet judged');
  assert.deepEqual(await v(COMPLETION(form)), ['refuse', 'ok']);
  for (const [name, html] of [['a button', OVERLAY().replace('</app-waiting-dialog>', '</app-waiting-dialog><button>Cancel</button>')], ['other text', OVERLAY('Processing report 2 of 3...')],
    ['extra text', OVERLAY('Processing... 50%')], ['role alertdialog', OVERLAY().replace('role="dialog"', 'role="alertdialog"')], ['beside an unknown dialog', OVERLAY() + '<div role="dialog"><p>Server notice</p><button>OK</button></div>'],
    ['beside two completions', OVERLAY() + COMPLETION(form) + '<div role="alertdialog"><p>Other</p><button>OK</button></div>']]) assert.deepEqual(await v(html), ['refuse', 'refuse'], name);
  const s = await survey(OVERLAY());
  assert.deepEqual([s.diag.waiting, reportFailure({ confirmation_reason: 'processing_timeout', dialog: s.diag }).dialog.waiting, reportFailure({ confirmation_reason: 'processing_timeout' }).confirmation_reason], [1, 1, 'processing_timeout']);
});

test('0.18.7 the waiting overlay is matched by shape: a progress phrase with optional dots, heading "Waiting" if any', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  const v = async html => { await page.setContent(`<main><p>Report form</p></main>${html}`); const s = await page.locator('body').evaluate(surveyDialogs, { css: DIALOG_CSS, form: BILLING_EXPORTS['eob-summary'].label, buttons: DIALOG_BUTTONS, phrases: DIALOG_PHRASES }); return [s.waiting, dialogVerdict(s, true)]; };
  for (const text of ['Processing Report ...', 'Processing...', 'Processing …', 'Processing', 'processing report.', 'Loading…', 'Please wait', 'Enterprise authentication in progress...'])
    assert.deepEqual(await v(OVERLAY(text)), [1, 'wait'], text);
  for (const [name, html] of [['h2 heading', '<div role="dialog"><h2>Waiting</h2><p>Processing Report ...</p></div>'], ['heading element only', '<div role="dialog"><span class="p-dialog-title">Waiting</span><div>Loading...</div></div>'],
    ['labelled by its heading', '<div role="dialog" aria-labelledby="wh"><h3 id="wh">Waiting</h3>Processing …</div>'], ['no heading', '<div role="dialog"><p>Please wait...</p></div>'], ['text prefix', '<div role="dialog">Waiting Processing Report ...</div>']])
    assert.deepEqual(await v(html), [1, 'wait'], name);
  for (const [name, html] of [['digits', OVERLAY('Processing Report 2 of 3 ...')], ['extra words', OVERLAY('Processing Report ... do not close')], ['other phrase', OVERLAY('Saving...')],
    ['a button', OVERLAY('Processing Report ...').replace('</app-waiting-dialog>', '</app-waiting-dialog><button>Cancel</button>')], ['another heading', '<div role="dialog"><h2>Report Error</h2><p>Processing...</p></div>'],
    ['another name', OVERLAY('Processing...').replace('aria-label="Waiting"', 'aria-label="Notice"')], ['four dots', OVERLAY('Processing....')]])
    assert.deepEqual(await v(html), [0, 'refuse'], name);
});

test('0.18.6 billing waits through the overlay before and after Process; a persisting overlay ends as processing_timeout', async t => {
  const label = BILLING_EXPORTS['eob-summary'].label;
  await t.test('overlay, then the completion beside it, then the overlay clears, then the viewer: exported, nothing clicked', async t => {
    const f = await sharedFixture(t, { dialog: OVERLAY(), popupMs: 2500, runHook: `setTimeout(()=>{document.querySelector('#w #app-waiting-dialog-message').textContent='Processing Report ...';},400);setTimeout(()=>document.body.insertAdjacentHTML('beforeend',${JSON.stringify(COMPLETION(label))}),800);setTimeout(()=>document.getElementById('w').remove(),1500);` }), { q } = queueFor(t, f);
    const job = await q.wait(q.submit(req('eob-summary')).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.result.file_count, 1);
    assert.equal(job.performance.waiting_seen, true); assert.ok(job.performance.waiting_ms >= 1000 && job.performance.waiting_ms < 10000, String(job.performance.waiting_ms));
    assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
  await t.test('an overlay that outlasts the viewer-readiness bound: processing_timeout, review, nothing answered', async t => {
    const f = await sharedFixture(t, { dialog: OVERLAY(), popupMs: 600000 }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'stuck', () => {}, { viewerMs: 3000 }), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
    assert.deepEqual([err.report_failure.confirmation_reason, err.report_failure.dialog.waiting, err.process_started, err.review_required], ['processing_timeout', 1, true, true]);
    assert.match(err.message, /processing overlay/); assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
  await t.test('an overlay with a button is still an unknown dialog', async t => {
    const f = await sharedFixture(t, { dialog: OVERLAY().replace('</app-waiting-dialog>', '</app-waiting-dialog><button>Cancel</button>'), popupMs: 600000 }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'button'), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
    assert.deepEqual([err.report_failure.confirmation_reason, err.report_failure.dialog.waiting, err.report_failure.dialog.buttons], ['unknown_dialog', 0, 1]); assert.deepEqual(f.closed[0].answers, []); await f.clean();
  });
  const transient = ms => `document.body.insertAdjacentHTML('beforeend',${JSON.stringify(OVERLAY('Loading...', 'w2'))});${ms ? `setTimeout(()=>document.getElementById('w2')?.remove(),${ms});` : ''}`;
  await t.test('a transient overlay during the provider pick is waited out before Process', async t => {
    const f = await sharedFixture(t, { pickHook: transient(1200) }), { q } = queueFor(t, f);
    const job = await q.wait(q.submit(req('eob-summary')).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.performance.waiting_seen, true); assert.ok(job.performance.waiting_ms >= 800, String(job.performance.waiting_ms));
    assert.equal(f.closed[0].runs, 1); await f.clean();
  });
  await t.test('a pre-Process overlay is bounded: processing_timeout before any Process click', async t => {
    const f = await sharedFixture(t, { pickHook: transient(0) }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'pre-stuck', () => {}, { stepMs: 4000 }), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
    assert.equal(err.report_failure.confirmation_reason, 'processing_timeout'); assert.notEqual(err.process_started, true);
    assert.equal(f.closed[0].runs, 0); assert.equal(f.processed.length, 0); await f.clean();
  });
});

test('0.18.0 probe: shared-session Home verified on an owned page that is closed; no report opened', async t => {
  const f = await sharedFixture(t), { q } = queueFor(t, f), job = await q.wait(q.submit({ report: 'billing-auth-probe', format: 'json' }).id);
  assert.equal(job.state, 'complete', JSON.stringify(job));
  assert.equal(job.result.auth_probe, true); assert.equal(job.result.session, 'shared'); assert.equal(job.result.home_verified, true); assert.equal(job.result.teardown_verified, true); assert.equal(job.result.exported, false);
  assert.equal(job.result.auth.session, 'shared'); assert.equal(job.result.auth.stage, 'teardown_verified'); assert.equal(job.result.auth.home_verified, true);
  assert.equal(job.performance.auth.session, 'shared'); assert.match(job.message, /Shared-session Home verified/);
  assert.equal(f.tasks.length, 1); assert.equal(f.processed.length, 0); assert.equal(f.closed[0].runs, 0); assert.ok(f.saves() >= 1);
  assert.equal(f.r.billingAuthTelemetry.session, 'shared', 'status billing_auth reads this telemetry');
  await f.clean();
});

test('0.18.0 a completion dialog that hides Logout does not leave the shared session unverified', async t => {
  const f = await sharedFixture(t, { runHook: "document.querySelector('button').setAttribute('aria-hidden','true')" });
  assert.equal((await exportBilling(f.r, req('eob-summary'), 'hidden-logout')).file_count, 1);
  assert.equal(f.r.taskAuthInvalid ?? null, null); assert.equal((await f.r.status()).state, 'ready'); await f.clean();
});

test('0.18.0 billing never starts beside an open form on the main page; nothing is opened, discarded or answered', async t => {
  const f = await sharedFixture(t);
  await f.anchor.evaluate(() => window.form('eob-summary'));
  await assert.rejects(exportBilling(f.r, req('eob-summary'), 'main-form'), e => e.code === 'UNEXPECTED_OPEN_FORM' && !e.process_started);
  assert.equal(f.tasks.length, 0); assert.equal(f.r.busy, false);
  assert.deepEqual(await f.anchor.evaluate(() => [window.runs || 0, window.discards, window.answers.length]), [0, 0, 0]);
});

test('0.18.0 pcnx_connect billing_recovery: no isolated browser; both values need the verified main Home', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-state-')), downloads = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-dl-'));
  let home = true, connects = 0;
  const runner = { status: async () => ({ state: 'ready' }), canConnect: async () => true, close: async () => {}, connect: async () => { connects++; return { state: 'ready' }; }, reportReviewResolved: async () => home, dir: downloads };
  const app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '' });
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(downloads, { recursive: true, force: true }); });
  const open = async body => { const res = await fetch(app.base + '/api/session/open', { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return [res.status, await res.json()]; };
  const journal = runner.billingLifetime;
  app.queue.startHold('report_review', { code: 'INTERRUPTED', job: { id: 'held', filters: { report: 'eob-summary' } } });
  home = false;
  let [code, body] = await open({ billing_recovery: 'catalog_only_after_review' });
  assert.equal(code, 409); assert.equal(body.code, 'BILLING_HOME_REVIEW_REQUIRED'); assert.equal(app.queue.pauseReason, 'report_review');
  home = true;
  [code, body] = await open({ billing_recovery: 'catalog_only_after_review' });
  assert.equal(code, 200); assert.equal(body.billing_disabled, false); assert.equal(app.queue.paused, false); assert.equal(connects, 0);
  Object.assign(journal.state, { disabled: true, signinHold: 3, signinRejected: true });
  home = false;
  [code, body] = await open({ billing_recovery: 'enable' });
  assert.equal(code, 409); assert.equal(body.code, 'BILLING_HOME_REVIEW_REQUIRED'); assert.equal(journal.state.disabled, true);
  home = true;
  [code, body] = await open({ billing_recovery: 'enable' });
  assert.equal(code, 200); assert.equal(body.state, 'ready'); assert.equal(connects, 2);
  assert.deepEqual([journal.state.disabled, journal.state.signinHold, journal.state.signinRejected], [false, 0, false]);
  assert.equal(journal.state.owners.length, 0, 'no isolated browser was registered');
  app.queue.billing = async (_r, filters) => ({ report: filters.report, files: [], file_count: 0, exported: false, read_only: true });
  const job = await (await fetch(app.base + '/api/reports/billing-export', { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ report: 'eob-summary', start_date: '2026-07-01', end_date: '2026-07-31' }) })).json();
  assert.equal((await app.queue.wait(job.id)).state, 'complete');
});

test('0.18.0 queue runs billing without the lifetime gate: a wedged disabled journal does not block exports', async t => {
  const f = await sharedFixture(t);
  f.r.billingLifetime = { state: { disabled: true, signinHold: 3, signinRejected: true }, unresolved: () => false, jobs: new Map() };
  const { q } = queueFor(t, f), job = await q.wait(q.submit(req('eob-summary')).id);
  assert.equal(job.state, 'complete', JSON.stringify(job)); assert.notEqual(job.code, 'BILLING_DISABLED'); await f.clean();
});

test('0.18.0 signed out before any Process: ordinary sign-in hold, no owned page, and the job resumes after sign-in', async t => {
  const f = await sharedFixture(t);
  let signedIn = false, opens = 0;
  const status = f.r.status.bind(f.r);
  f.r.status = async () => signedIn ? status() : { state: 'sign_in_required', auto_sign_in: false };
  f.r.open = async () => { opens++; return f.r.status(); };
  await assert.rejects(exportBilling(f.r, req('eob-summary'), 'signed-out'), e => e.code === 'SIGN_IN_REQUIRED' && !e.process_started);
  assert.equal(f.tasks.length, 0); assert.equal(f.r.busy, false);
  const { q, store } = queueFor(t, f), job = await q.wait(q.submit(req('eob-summary')).id);
  assert.equal(job.state, 'waiting_sign_in'); assert.equal(q.pauseReason, 'sign_in'); assert.equal(store.queueReview(), false); assert.equal(f.tasks.length, 0);
  signedIn = true; q.resume();
  for (let i = 0; i < 600 && store.job(job.id).state !== 'complete'; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(store.job(job.id).state, 'complete', JSON.stringify(store.job(job.id))); assert.equal(f.processed.length, 1); await f.clean();
});

test('0.18.0 restart: a running billing job is never replayed; a saved sign-in wait that may have processed ends reviewed', () => {
  const store = new Store(':memory:'), runner = { status: async () => ({ state: 'ready' }) };
  try {
    const at = new Date().toISOString(), base = { filters: req('eob-summary'), attempts: 1, created_at: at };
    store.save({ ...base, id: 'run-1', state: 'running' });
    store.save({ ...base, id: 'wait-processed', filters: req('check-eft'), state: 'waiting_sign_in', partial: { completed: [{ check_ordinal: 1 }] } });
    store.save({ ...base, id: 'wait-clean', filters: req('contract-performance-2023'), state: 'waiting_sign_in' });
    const q = new Queue(store, runner, os.tmpdir()); q.closing = true;
    assert.deepEqual([store.job('run-1').state, store.job('run-1').code, store.job('run-1').process_outcome_unknown], ['failed', 'INTERRUPTED', true]);
    assert.deepEqual([store.job('wait-processed').state, store.job('wait-processed').code], ['failed', 'INTERRUPTED']);
    assert.equal(store.job('wait-clean').state, 'waiting_sign_in', 'nothing was clicked: it resumes like a catalog export');
    assert.equal(q.pauseReason, 'report_review'); assert.ok(store.queueReview());
    for (const report of billingReportIds) assert.equal(requeueable({ filters: { report }, requeues: 0 }), false);
  } finally { store.close(); }
});

test('0.18.0 next owned Home with a server-side lock/unsaved-form dialog holds for review; nothing is typed', async t => {
  const f = await sharedFixture(t, { homeExtra: '<div role="dialog">Unsaved server form; unlock?</div>' }), { q, store } = queueFor(t, f);
  const job = await q.wait(q.submit(req('eob-summary')).id);
  assert.equal(job.code, 'REPORT_DATE_REVIEW_REQUIRED'); assert.equal(q.pauseReason, 'report_review'); assert.ok(store.queueReview());
  assert.equal(f.processed.length, 0); assert.equal(f.closed[0].typed, 0); assert.deepEqual(f.closed[0].answers, []); await f.clean();
});

test('history-state changes and replaced completion dialogs cannot trigger a completion action; the owned page is just closed', async t => {
  for (const downloadHook of [() => history.replaceState({ formSession: 'session-b' }, '', location.href),
    () => { const url = location.href; history.replaceState({ formSession: 'session-b' }, '', '#/form/session-b'); history.replaceState(history.state, '', url); },
    () => { const d = document.querySelector('[role="alertdialog"]'); d.replaceWith(d.cloneNode(true)); }]) await t.test('no completion action exists', async t => {
    const f = await sharedFixture(t, { downloadHook });
    assert.equal((await exportBilling(f.r, req('eob-summary'), 'generation')).file_count, 1); await f.clean();
  });
});

test('r6 normal UI variation: field classes, hidden shell/template, disabled Process and modal ancestor classes do not hold', async t => {
  const f = await sharedFixture(t, { normalUi: true, maskWrap: true, popupMs: 3000 }), { q } = queueFor(t, f);
  const job = await q.wait(q.submit(req('eob-summary')).id);
  assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(q.paused, false); await f.clean();
});

test('r1-r3 and r5-r6 parameter blockers still refuse before typing: complete scope, kinds, selected sets, editable root', async t => {
  const cases = [
    { noEnd: true }, { renamed: true }, { extraRequired: true }, { extraControls: 146 }, { nativeForm: true }, { confusion: true },
    { formExtra: '<select multiple aria-label="Payment posting mode"><option selected>Preview</option><option selected>Post</option></select>' },
    { formExtra: '<select aria-label="Payment posting mode"><option selected>Post</option></select>' },
    { formExtra: '<div class="p-dropdown"><span class="p-dropdown-label">Post</span></div>' },
    { editableRoot: true }, { formHook: "document.body.contentEditable='true'" },
    { formHook: "const m=document.querySelector('main'),f=document.createElement('form');f.id='native';m.before(f);f.append(m);document.body.insertAdjacentHTML('beforeend','<input form=\"native\" checked required type=\"checkbox\" aria-label=\"Post payments\">')" },
    { formExtra: '<textarea aria-label="Other session notes">UNSAVED SYNTHETIC WORK</textarea>' }
  ];
  for (const cfg of cases) await t.test(JSON.stringify(cfg), async t => {
    const f = await sharedFixture(t, cfg);
    await assert.rejects(exportBilling(f.r, req(cfg.noEnd || cfg.renamed ? 'contract-performance-2023' : 'eob-summary'), 'allowlist'), e => e.code === 'BILLING_FORM_MISMATCH' && !e.process_started);
    assert.equal(f.closed[0].typed, 0); assert.equal(f.processed.length, 0); await f.clean();
  });
});

test('r4 final Process retarget and r6 process_started: definite refusal is false; unknown transport outcome has separate flag', async t => {
  for (const mode of ['replace', 'parameter', 'unknown']) await t.test(mode, async t => {
    const f = await sharedFixture(t, { pageHook: async p => {
      const eh = p.locator.bind(p); p.locator = (...args) => {
        const loc = eh(...args);
        if (args[0] === 'main') {
          const ev = loc.evaluateHandle.bind(loc); loc.evaluateHandle = async (...args) => {
            const h = await ev(...args), evaluate = h.evaluate.bind(h);
            h.evaluate = async (fn, arg) => {
              if (String(fn).includes('b.submit()')) {
                if (mode === 'unknown') throw Error('Transport disconnected before acknowledgement');
                await p.evaluate(mode => { const b = document.querySelector('[id^="nxSubmitButton_"]'); if (mode === 'replace') b.replaceWith(b.cloneNode(true)); else document.querySelector('main').insertAdjacentHTML('beforeend','<input required checked type="checkbox" aria-label="Post payments">'); }, mode);
              }
              return evaluate(fn, arg);
            }; return h;
          };
        } return loc;
      };
    } });
    let err; await assert.rejects(exportBilling(f.r, req('eob-summary'), mode), e => (err = e, true));
    assert.notEqual(err.process_started, true); assert.equal(!!err.process_outcome_unknown, mode === 'unknown');
    assert.equal(f.closed[0].runs, 0); await f.clean();
  });
});

test('a native prompt on the owned page is never answered: the job stops for review and the page is closed', async t => {
  const f = await sharedFixture(t, { formHook: 'setTimeout(()=>alert("Synthetic server notice"),50)' }), { q } = queueFor(t, f), job = await q.wait(q.submit(req('eob-summary')).id);
  assert.equal(job.state, 'failed'); assert.equal(job.code, 'REPORT_DATE_REVIEW_REQUIRED'); assert.equal(q.pauseReason, 'report_review');
  assert.equal(f.processed.length, 0); assert.ok(f.tasks.every(p => p.isClosed())); await f.clean();
});

test('r1-r3 server dialogs including shared masks, missing dates and extra completion controls fail closed without replay', async t => {
  const cases = [{ dialogOnDate: true }, { missingDates: true }, { extraDialog: '<div role="dialog">Server confirmation<button>Confirm</button></div>', maskWrap: true },
    { runHook: "document.querySelector('[role=alertdialog]').insertAdjacentHTML('beforeend','<textarea>Server adjustment</textarea><button>Save</button>')" }];
  for (const cfg of cases) await t.test(JSON.stringify(cfg), async t => {
    const f = await sharedFixture(t, cfg), { q } = queueFor(t, f), job = await q.wait(q.submit(req('eob-summary')).id);
    assert.equal(job.state, 'failed'); assert.equal(job.attempts, 1); assert.equal(q.pauseReason, 'report_review');
    assert.equal(f.closed[0].runs, cfg.dialogOnDate ? 0 : 1);
    assert.equal(!!job.process_started, !cfg.dialogOnDate);
    if (cfg.missingDates) assert.equal(job.report_failure.confirmation_reason, 'date_entry_rejected');
    await f.clean();
  });
});

test('r2 accepted Process then sign-out stays INTERRUPTED after a reviewed resume; nothing is replayed', async t => {
  const f = await sharedFixture(t, { signOutAfterRun: true, popupMs: 3000 }), { q, store } = queueFor(t, f);
  const job = await q.wait(q.submit(req('eob-summary')).id);
  assert.equal(job.state, 'failed'); assert.equal(job.code, 'INTERRUPTED'); assert.equal(job.process_started, true);
  assert.equal(q.pauseReason, 'report_review'); assert.throws(() => q.resume()); q.resume({ reviewed: true }); await new Promise(r => setTimeout(r, 300));
  assert.equal(f.closed[0].runs, 1); assert.equal(f.tasks.length, 1); assert.ok(f.processed.length <= 1, 'the owned page may close before its viewer opens'); assert.equal(store.job(job.id).state, 'failed'); assert.equal(batchRows(store).length, 0); await f.clean();
});

test('r1-r6 list correctness: delayed 700ms, 4.5s and 3.5s chunks wait for the declared count; paging appends are enumerated', async t => {
  for (const cfg of [{ asyncMs: 700 }, { asyncMs: 4500 }, { chunkMs: 3500 }, { virtual: true }]) await t.test(JSON.stringify(cfg), async t => {
    const f = await sharedFixture(t, { checks: ['1001','1002','1003'], ...cfg });
    const out = await exportBilling(f.r, req('check-eft'), 'complete-list');
    assert.equal(out.file_count, 3); assert.equal(out.checks.listed, 3); assert.equal(out.checks.declared_count, 3); assert.equal(out.checks.exported, 3); assert.equal(out.checks.not_attempted, 0); await f.clean();
  });
});

test('r1-r6 incomplete lists never become empty or complete: uncounted chunks, missing ownership, conflicting totals and windowed paging', async t => {
  const cases = [{ noCount: true, chunkMs: 3500 }, { asyncMs: 30000 }, { total: 9 }, { checks: [], total: 3 },
    { checks: [], noEmptyMessage: true }, { setsize: 2, total: 3 },
    { formHook: "document.querySelector('[data-name=\"Check/EFT Number\"] input').removeAttribute('aria-controls')" },
    { formHook: "document.body.insertAdjacentHTML('beforeend','<aside hidden>No results found</aside>')", checks: [], noEmptyMessage: true },
    { formHook: "const open=openList;window.openList=b=>{open(b);if(b.closest('.p-dropdown').dataset.name==='Check/EFT Number'){const l=document.querySelector('.overlay');l.setAttribute('aria-setsize','3');l.querySelectorAll('[role=option]').forEach((e,i)=>{if(i)e.remove()});l.style.cssText='height:15px;overflow:auto';}}" }];
  for (const cfg of cases) await t.test(JSON.stringify(cfg), async t => {
    const f = await sharedFixture(t, { checks: ['1001','1002','1003'], ...cfg });
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'incomplete', undefined, { listMs: 700, pollMs: 50 }), e => e.code === 'CHECK_LIST_INCOMPLETE');
    assert.equal(f.processed.length, 0); await f.clean();
  });
});

test('r1-r2 list bounds, duplicates, changed list hash and partial completed files remain covered', async t => {
  for (const [cfg, code] of [
    [{checks:Array(1500).fill('DENIED-1').concat('1001')},'CHECK_LIST_TOO_LARGE'],
    [{checks:Array.from({length:101},(_,i)=>String(i+1))},'CHECK_LIST_TOO_LARGE'], // workstream I: the per-job bound is max_checks (100), not 25 (billing-check-groups.test.mjs)
    [{checks:['1001','1001']},'REPORT_MISMATCH'], // 0.18.15: two positions, one ambiguous identifier: both need review, nothing runs
    [{checks:['1001'],perPass:n=>n>1?{checks:['2002']}:{}},'CHECK_LIST_CHANGED'],
    [{checks:['1001','DENIED-1'],perPass:n=>n>1?{checks:['1001']}:{}},'CHECK_LIST_CHANGED'],
    [{checks:['1001','1002'],badCheck:'1002'},'INVALID_DOWNLOAD']
  ]) await t.test(code, async t => {
    const f = await sharedFixture(t,cfg); let err;
    await assert.rejects(exportBilling(f.r,req('check-eft'),'partial'),e=>(err=e,e.code===code));
    if(cfg.badCheck){assert.equal(err.partial.completed.length,1);assert.equal(err.partial.failed_check_ordinal,2);assert.equal(f.processed.length,2);assert.equal(err.process_started,true);}
    await f.clean();
  });
});

test('r6 nominal Check/EFT supports an in-main overlay lingering during its exit animation',async t=>{
  const f=await sharedFixture(t,{checks:['1001'],overlayInMain:true,lingerMs:150});
  const out=await exportBilling(f.r,req('check-eft'),'animation');assert.equal(out.file_count,1);assert.equal(out.checks.exported,1);await f.clean();
});

test('a declared zero with its owned visible empty message completes without Process, files or archive rows',async t=>{
  const f=await sharedFixture(t,{checks:[]}),{q,store}=queueFor(t,f),job=await q.wait(q.submit(req('check-eft')).id),out=job.result;
  assert.equal(job.state,'complete');assert.equal(out.file_count,0);assert.equal(out.checks.declared_count,0);assert.equal(out.checks.list_completeness,'confirmed_empty');assert.equal(out.empty,true);assert.equal(f.processed.length,0);assert.equal(batchRows(store).length,0);await f.clean();
});

test('r1 B4 planted Check/EFT text never reaches receipts, jobs, archive captures or MCP metadata', async t => {
  // 0.18.15: a label the Check/EFT grammar parses (identifier 123456); the file carries only the identifier. 0.18.18: the planted text is
  // one 'other' token (it has '#'), so 123456 stays the label's only identifier-charset token.
  const plant='123456 - 01/02/1990 - #SYNTHETIC_PATIENT_DOB#', f=await sharedFixture(t,{checks:[plant],fileCheckId:true}),{q,store}=queueFor(t,f);
  const job=await q.wait(q.submit(req('check-eft')).id);assert.equal(job.state,'complete',JSON.stringify(job));
  assert.ok(!JSON.stringify(store.job(job.id)).includes(plant));
  assert.equal(batchRows(store).length,1);assert.ok(!JSON.stringify(batchRows(store)).includes(plant));assert.ok(!JSON.stringify(batchRows(store)).includes('123456'));
  for(const name of await readdir(f.dir))if(name.endsWith('.json'))assert.ok(!(await readFile(path.join(f.dir,name),'utf8')).includes(plant));
  const server=buildServer({api:async()=>store.job(job.id),readFile:async()=>Buffer.alloc(0),toolset:'compact'}),[ct,st]=InMemoryTransport.createLinkedPair();await server.connect(st);
  const client=new Client({name:'privacy-test',version:'1'});await client.connect(ct);
  try{assert.ok(!JSON.stringify(await client.callTool({name:'pcnx_job',arguments:{job_id:job.id}})).includes(plant));}finally{await client.close();}
  await f.clean();
});

test('r2-r4 bounded reads and job budgets close owned pages without abandoned clicks', async t => {
  for(const budgetMs of [10,2000,2500,3000,3500])await t.test('budget '+budgetMs,async t=>{
    // 0.18.17: an expired budget is JOB_TIME_BUDGET wherever it lands (never an ownership/unknown-dialog review); a form it opened is discarded.
    const f=await sharedFixture(t);let err;await assert.rejects(exportBilling(f.r,req('eob-summary'),'budget',undefined,{budgetMs}),e=>(err=e,e.code==='JOB_TIME_BUDGET'));
    assert.ok([undefined,'discarded'].includes(err.form_hygiene),String(err.form_hygiene));assert.equal(err.report_failure?.confirmation_reason,undefined);
    assert.equal(f.processed.length,0);assert.equal(f.r.busy,false);await f.clean();
  });
  for(const target of ['count','inputValue'])await t.test('stalled '+target,async t=>{
    let release;const f=await sharedFixture(t,{pageHook:async p=>{const role=p.getByRole.bind(p);p.getByRole=(...args)=>{const loc=role(...args);if(target==='count'&&args[0]==='row'){const filter=loc.filter.bind(loc);loc.filter=(...args)=>{const row=filter(...args);row.count=()=>new Promise(r=>release=r);return row;};}if(target==='inputValue'&&args[0]==='textbox'&&args[1]?.name==='Begin Date date')loc.inputValue=()=>new Promise(r=>release=r);return loc;};}});
    await assert.rejects(exportBilling(f.r,req('eob-summary'),'stall',undefined,{stepMs:5000}),e=>e.code==='PCNX_TIMEOUT');
    assert.equal(typeof release,'function','the actual production read was stalled');release(target==='count'?1:'07/01/2026');await new Promise(r=>setTimeout(r,100));assert.equal(f.processed.length,0);await f.clean();
  });
});

test('file verification reads real XLS/XLSX/CSV/PDF headers and rejects wrong title, dates, truncated containers and HTML',async t=>{
  const {writeFile}=await import('node:fs/promises'),dir=await mkdtemp(path.join(os.tmpdir(),'billing-file-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const fmt of ['xls','xlsx','csv','pdf'])await t.test(fmt,async()=>{
    const file=path.join(dir,fmt),def=BILLING_EXPORTS['eob-summary'];
    await writeFile(file,fileBytes(fmt));assert.deepEqual(await verifyFile(file,fmt,def,req('eob-summary')),{title_verified:true,date_range_verified:true,title_rule:'EOB Summary by Date Export',date_rule:'date_range'});
    for(const b of [fileBytes(fmt,'Wrong Report'),fileBytes(fmt,def.label,'Date Range: 01/01/2020 - 01/31/2020'),fileBytes(fmt).subarray(0,50)]){await writeFile(file,b);await assert.rejects(verifyFile(file,fmt,def,req('eob-summary')),e=>e.code==='REPORT_MISMATCH');}
  });
});

test('0.18.9 Check/EFT waits (bounded) for dates and the checks picker that PCNX enables late', async t => {
  await t.test('dates enable 2.5 s after "Date Range" behind the waiting overlay; the checks picker 1.5 s after the agency', async t => {
    const f = await sharedFixture(t, { modeDelayMs: 2500, modeOverlay: OVERLAY('Processing...', 'wm'), checksDelayMs: 1500 });
    const out = await exportBilling(f.r, req('check-eft'), 'late');
    assert.equal(out.file_count, 2); assert.equal(out.checks.exported, 2); assert.equal(f.processed.length, 2); await f.clean();
  });
  await t.test('dates that never enable: the existing mismatch, with after_mode_wait_ms; the own form is discarded', async t => {
    const f = await sharedFixture(t, { modeNever: true }); let err;
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'never', () => {}, { enableWaitMs: 3000 }), e => (err = e, e.code === 'BILLING_FORM_MISMATCH'));
    assert.match(err.message, /Begin Date is not enabled/); assert.ok(err.report_failure.after_mode_wait_ms >= 2900 && err.report_failure.after_mode_wait_ms < 10000, String(err.report_failure.after_mode_wait_ms));
    assert.equal(err.form_hygiene, 'discarded'); assert.equal(f.processed.length, 0); assert.equal(f.closed[0].runs, 0); await f.clean();
  });
  await t.test('a checks picker that never enables is refused after the bound', async t => {
    const f = await sharedFixture(t, { checksNever: true }); let err; const t0 = Date.now();
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'checks-never', () => {}, { enableWaitMs: 2000 }), e => (err = e, e.code === 'BILLING_FORM_MISMATCH'));
    assert.match(err.message, /Check\/EFT Number is not enabled after the date range/); assert.ok(Date.now() - t0 >= 2000); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('a list failure records the fixed list diagnostics', async t => {
    const f = await sharedFixture(t, { noCount: true }); let err;
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'no-count', () => {}, { listMs: 1500 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
    const c = err.report_failure.check_list;
    assert.deepEqual(Object.keys(c).sort(), ['declared', 'first_label_template', 'first_label_token_count', 'paged', 'polls', 'settled']); assert.equal(c.declared, null); assert.equal(c.paged, false); assert.ok(c.polls >= 2 && c.settled >= 1, JSON.stringify(c));
    assert.deepEqual([c.first_label_template, c.first_label_token_count], ['9999', 1], 'the first label (1001) as structure only');
    assert.ok(!JSON.stringify(err.report_failure).includes('1001')); await f.clean();
  });
});

test('0.18.10 the PrimeNG check picker: body-appended panel, rendered or virtual list, empty message; diagnostics when it is not identified', async t => {
  await t.test('non-virtual panel of 3 checks, no ARIA ownership or declared total', async t => {
    const f = await sharedFixture(t, { primeng: true, checks: ['1001', '1002', '1003'] });
    const out = await exportBilling(f.r, req('check-eft'), 'prime');
    assert.deepEqual([out.file_count, out.checks.listed, out.checks.declared_count, out.checks.list_completeness], [3, 3, 3, 'component_list']);
    assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), ['1001', '1002', '1003']); await f.clean();
  });
  await t.test('virtual scroller of 40 with aria-setsize/posinset: collected by scrolling, picks revealed', async t => {
    const checks = Array.from({ length: 40 }, (_, i) => i === 19 ? '2020' : i === 38 ? '3939' : `DENIED-${i + 1}`);
    const f = await sharedFixture(t, { primeng: 'virtual', checks });
    const out = await exportBilling(f.r, req('check-eft'), 'prime-virtual');
    assert.deepEqual([out.file_count, out.checks.listed, out.checks.declared_count, out.checks.skipped_denied, out.checks.list_completeness], [2, 2, 40, 38, 'virtual_declared_total']);
    assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), ['2020', '3939']); await f.clean();
  });
  await t.test('an empty panel with the empty message is declared zero', async t => {
    const f = await sharedFixture(t, { primeng: true, checks: [] });
    const out = await exportBilling(f.r, req('check-eft'), 'prime-empty');
    assert.deepEqual([out.file_count, out.checks.declared_count, out.checks.list_completeness], [0, 0, 'confirmed_empty']); assert.equal(f.processed.length, 0); await f.clean();
  });
  for (const [name, panels, found] of [['a panel that never appears', 0, false], ['two panels', 2, false]]) await t.test(name, async t => {
    const f = await sharedFixture(t, { primeng: true, primengPanels: panels }); let err;
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'prime-bad', () => {}, { listMs: 1500 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
    const pk = err.report_failure.picker;
    assert.deepEqual(Object.keys(pk).sort(), ['attempts', 'panel', 'trigger']);
    assert.deepEqual(pk.trigger, { aria_owns: false, aria_controls: false, aria_expanded: 'none', aria_haspopup: 'none', role: 'combobox' });
    assert.deepEqual(Object.keys(pk.panel).sort(), ['empty_message', 'found', 'loading_marker', 'option_role', 'option_selector', 'options', 'posinset_max', 'role_listbox', 'selectors', 'setsize', 'virtual', 'wrapper']);
    assert.equal(pk.panel.found, found); assert.ok(pk.attempts >= 1);
    if (panels === 2) { assert.match(err.message, /More than one picker panel/); assert.deepEqual([pk.panel.options, pk.panel.option_selector, pk.panel.selectors.includes('.p-dropdown-panel')], [6, '.p-dropdown-item', true]); }
    else { assert.deepEqual([pk.panel.options, pk.panel.selectors], [0, []]); assert.ok(pk.attempts >= 3); }
    assert.ok(!JSON.stringify(err.report_failure).includes('1001')); assert.equal(f.processed.length, 0); await f.clean();
  });
});

test('0.18.11 agency, options and dates are read before acting: pre-filled values are verified, never clicked or re-typed', async t => {
  await t.test('agency pre-selected in a toggling checklist: no click, verified', async t => {
    const f = await sharedFixture(t, { live184: true, toggle: true, prefill: { provider: 'agency' } });
    assert.equal((await exportBilling(f.r, req('eob-summary'), 'pre-agency')).file_count, 1);
    assert.equal(f.closed[0].picks, 0); await f.clean();
  });
  await t.test('nothing selected: exactly one click', async t => {
    const f = await sharedFixture(t, { live184: true, toggle: true });
    assert.equal((await exportBilling(f.r, req('eob-summary'), 'pre-none')).file_count, 1);
    assert.equal(f.closed[0].picks, 1); await f.clean();
  });
  for (const [pre, n] of [['other', 1], ['multiple', 2]]) await t.test(`${pre} pre-selected: FILTER_MISMATCH with the provider diagnostic, nothing clicked`, async t => {
    const f = await sharedFixture(t, { toggle: true, prefill: { provider: pre } }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'pre-' + pre), e => (err = e, e.code === 'FILTER_MISMATCH'));
    assert.deepEqual(err.report_failure.provider, { preselected: pre, clicked: false, selected_after: n, widget: 'unknown', selected_kinds: ['option_row'] });
    assert.ok(!JSON.stringify(err.report_failure).includes('FICTIONAL'));
    assert.equal(f.closed[0].picks, 0); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('another agency checked in a checklist is already refused by form verification (an unapproved checked control)', async t => {
    const f = await sharedFixture(t, { live184: true, toggle: true, prefill: { provider: 'other' } });
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'pre-other-checklist'), e => e.code === 'BILLING_FORM_MISMATCH' && /is checked/.test(e.message));
    assert.equal(f.closed[0].picks, 0); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('Check/EFT passes with mode, dates and agency pre-filled: nothing re-picked or re-typed; checks still listed per pass', async t => {
    const f = await sharedFixture(t, { prefill: { provider: 'agency', mode: true, dates: ['07/01/2026', '10/22/2026'] } });
    const out = await exportBilling(f.r, req('check-eft'), 'pre-eft');
    assert.equal(out.file_count, 2); assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), ['1001', '1002']);
    assert.ok(f.closed.length === 3 && f.closed.every(s => s.opens === 0 && s.typed === 0 && s.picks === 0), JSON.stringify(f.closed)); await f.clean();
  });
  await t.test('CPR with Detail already shown and dates pre-filled', async t => {
    const f = await sharedFixture(t, { prefill: { provider: 'agency', choice: true, dates: ['07/01/2026', '10/22/2026'] } });
    assert.equal((await exportBilling(f.r, req('contract-performance-2023'), 'pre-cpr')).file_count, 1);
    assert.deepEqual([f.closed[0].opens, f.closed[0].typed, f.closed[0].picks], [0, 0, 0]); await f.clean();
  });
});

test('0.18.12 the agency read-back counts only visible option rows', async t => {
  for (const [name, cfg, report] of [
    ['agency row and a checked Select All header', { live184: true, selectAllHeader: true }, 'eob-summary'],
    ['a selected-looking token echoing the agency', { tokenEcho: true }, 'eob-summary'],
    ['a stale selected row in a hidden dropdown panel', { formHook: "document.body.insertAdjacentHTML('beforeend','<div class=\"p-dropdown-panel\" style=\"display:none\"><ul role=\"listbox\"><li role=\"option\" aria-selected=\"true\" class=\"p-dropdown-item p-highlight\">1001</li></ul></div>')" }, 'eob-summary'],
    ['a selected row in a visible single-select dropdown panel', { formHook: "document.body.insertAdjacentHTML('beforeend','<div class=\"p-dropdown-panel\"><ul role=\"listbox\"><li role=\"option\" aria-selected=\"true\" class=\"p-dropdown-item p-highlight\">Date Range</li></ul></div>')" }, 'eob-summary'],
    ['a dropdown picker (shown label)', { live184: true, providerDropdown: true }, 'contract-performance-2023']]) await t.test(name, async t => {
    const f = await sharedFixture(t, cfg);
    assert.equal((await exportBilling(f.r, req(report), 'rows')).file_count, 1); await f.clean();
  });
  await t.test('two option rows selected after one click: FILTER_MISMATCH with selected_kinds', async t => {
    const f = await sharedFixture(t, { pickBoth: true, tokenEcho: true }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'both'), e => (err = e, e.code === 'FILTER_MISMATCH'));
    assert.deepEqual(err.report_failure.provider, { preselected: 'none', clicked: true, selected_after: 2, widget: 'unknown', selected_kinds: ['option_row', 'token', 'label'] });
    assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('the in-page reader classifies a header Select All without counting it', async t => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<main><div class="p-multiselect-header"><div class="p-checkbox p-multiselect-select-all"><input type="checkbox" checked aria-label="Select All"></div></div><ul><li><input type="checkbox" checked>${provider}</li><li><input type="checkbox">OTHER FICTIONAL AGENCY</li></ul></main>`);
    const s = await page.locator('body').evaluate(optionRows);
    assert.deepEqual([s.widget, s.names, s.kinds], ['checklist', [provider], ['option_row', 'header_select_all']]);
  });
});

// 0.18.8: synthetic files shaped exactly like the real 0.18.7 exports (fictional data only).
const zipOf = parts => { const chunks = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(parts)) { const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc32(d), 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc32(d), 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42); chunks.push(h, n, d); central.push(c, n); off += h.length + n.length + d.length; }
  const cd = Buffer.concat(central), tail = Buffer.alloc(22); tail.writeUInt32LE(0x06054b50); tail.writeUInt16LE(central.length / 2, 8); tail.writeUInt16LE(central.length / 2, 10); tail.writeUInt32LE(cd.length, 12); tail.writeUInt32LE(off, 16); return Buffer.concat([...chunks, cd, tail]); };
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const realEob = (title = 'EOB Summary by Date Export', range = 'From 10/1/2026 to 10/31/2026 ', extra = []) => {
  const strings = [title, range, 'EOB ID', 'EOB Date', 'Contract Number', 'Fiscal Year', 'Expected Disburse', 'EOB Amount', 'Check Amount', 'Difference', 'Takeback ', 'Adjust Code', 'Provider #', 'Agency', 'Check Number', 'Check Date', 'EOB-SYN-0001', '10/05/2026', 'SYN-CONTRACT-01', 'FY26-27', 'SYN-0000', 'FICTIONAL AGENCY', ...extra, 'Page -1 of 1', 'Synthetic confidentiality notice.'];
  const s = i => `<c t="s"><v>${i}</v></c>`, rows = [[0], [1], [...Array(14).keys()].map(i => i + 2), [16, 17, 18, 19], ['<c><v>1234.5</v></c>', 20, 21], ...extra.map((_, i) => [22 + i]), [22 + extra.length], [23 + extra.length]];
  return zipOf({ '[Content_Types].xml': '<Types/>', '_rels/.rels': '<Relationships/>', 'xl/workbook.xml': '<workbook/>',
    'xl/sharedStrings.xml': `<sst xmlns="${NS}" count="${strings.length}" uniqueCount="${strings.length}">${strings.map(x => `<si><t xml:space="preserve">${x.replaceAll('&', '&amp;')}</t></si>`).join('')}</sst>`,
    'xl/worksheets/Sheet1.xml': `<worksheet xmlns="${NS}"><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map(k => typeof k === 'number' ? s(k) : k).join('')}</row>`).join('')}</sheetData></worksheet>` });
};
const realCpr = (title = 'FY19/20+ CONTRACT PERFORMANCE REPORT (CPR)', range = '10/1/2026 From  to 10/31/2026') => Buffer.from(
  `"LOS ANGELES COUNTY DEPARTMENT OF PUBLIC HEALTH\r\nSUBSTANCE ABUSE PREVENTION AND CONTROL - FINANCIAL SERVICES DIVISION\r\n${title}\r\n${range}"\r\n` +
  '"Location (Provider #)","Level of Care\r\n\r\n (LOC)","State\r\n\r\nCrosswalk","HCPCS Code"\r\n"FICTIONAL SITE (SYN-01)","SYN","SYN-XW","H0000"\r\n');

test('0.18.8 the real EOB XLSX and CPR CSV shapes verify; wrong year or title is still REPORT_MISMATCH', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-real-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const oct = { start_date: '2026-10-01', end_date: '2026-10-31' }, file = path.join(dir, 'real');
  const ok = async (bytes, fmt, id, check) => { await writeFile(file, bytes); return verifyFile(file, fmt, BILLING_EXPORTS[id], id === 'check-eft' ? { start_date: '2026-10-01', end_date: '2026-10-07' } : oct, check); };
  const bad = async (bytes, fmt, id, check) => assert.rejects(ok(bytes, fmt, id, check), e => e.code === 'REPORT_MISMATCH' && /quarantine/.test(e.message));
  assert.deepEqual(await ok(realEob(), 'xlsx', 'eob-summary'), { title_verified: true, date_range_verified: true, title_rule: 'EOB Summary by Date Export', date_rule: 'from_to' });
  assert.deepEqual(await ok(realCpr(), 'csv', 'contract-performance-2023'), { title_verified: true, date_range_verified: true, title_rule: 'Contract Performance Report (CPR)', date_rule: 'start_from_to' });
  assert.equal((await ok(realCpr('FY2023+ Contract Performance Report', 'Date Range: 10/01/2026 - 10/31/2026'), 'csv', 'contract-performance-2023')).date_rule, 'date_range');
  for (const [range, rule] of [['10/01/2026 - 10/31/2026', 'dash'], ['10/1/2026 to 10/31/2026', 'to'], ['Printed 10/1/2026 for 10/31/2026', 'first_two_dates']]) assert.equal((await ok(realEob(undefined, range), 'xlsx', 'eob-summary')).date_rule, rule, range);
  await bad(realEob(undefined, 'From 10/1/2025 to 10/31/2025 '), 'xlsx', 'eob-summary');
  await bad(realEob('EOB Detail by Date Export'), 'xlsx', 'eob-summary');
  await bad(realCpr(undefined, '10/1/2025 From  to 10/31/2025'), 'csv', 'contract-performance-2023');
  await bad(realCpr('FY19/20+ CLAIMS STATUS REPORT'), 'csv', 'contract-performance-2023');
  await bad(realEob(undefined, 'From 10/1/2026 to 10/31/2026 From 10/1/2025 to 10/31/2025'), 'xlsx', 'eob-summary'); // contradictory ranges
  // Check/EFT: the labelled rule only. 0.18.22 (Sol R2-4): the selected check as its own header line no longer verifies (absent field).
  const eft = (check, extra = []) => realEob('Check/EFT Number Report', 'From 10/1/2026 to 10/7/2026 ', check === null ? extra : [check, ...extra]);
  await bad(eft('1001'), 'xlsx', 'check-eft', '1001');
  const labelled = await ok(eft(null, ['Check/EFT Number: 1001']), 'xlsx', 'check-eft', '1001'); assert.equal(labelled.check_rule, 'labelled'); assert.match(labelled.identity_digest, /^[a-f0-9]{64}$/);
  for (const [check, extra] of [['1003', []], [null, []], ['1001', ['Check/EFT Number: 1003']]]) await bad(eft(check, extra), 'xlsx', 'check-eft', '1001');
});

// 0.18.13: the real Check/EFT XLSX: one header cell with Excel-escaped newlines (_x000a_), no report title, Sheet1.xml.
const realEft = (value = '0012345', range = '10/24/2026 - 10/31/2026') => {
  const strings = [`Check/EFT Date Range: ${range}_x000a_Check/EFT Number: ${value}_x000a_Check/EFT Amount:  $18,265.88_x000a_Provider(s): ${provider}`, 'Batch #', 'EOB Number', 'Total Billed', 'Total Approved', 'Total Denied', 'Grand Total:',
    'Program', 'Client ID', 'Date of Service', 'CPT Code', 'Claim Status', 'Explanation of Coverage', 'Billed Amount', 'Approved Amount', 'Denied _x000a_Amount', 'FICTIONAL SITE', 'SYN-0001', 'Alcohol or drug assessment, 15 mins (H0001:U7)', 'Approved'];
  const s = i => `<c t="s"><v>${i}</v></c>`, rows = [[0], [1, 2, 3, 4, 5], ['<c><v>1</v></c>', '<c><v>100.5</v></c>'], [6], [7, 8, 9, 10, 11, 12, 13, 14, 15], [16, 17, '<c><v>46323</v></c>', 18, 19]];
  return zipOf({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<workbook/>',
    'xl/sharedStrings.xml': `<sst xmlns="${NS}">${strings.map(x => `<si><t xml:space="preserve">${x.replaceAll('&', '&amp;')}</t></si>`).join('')}</sst>`,
    'xl/worksheets/Sheet1.xml': `<worksheet xmlns="${NS}"><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map(k => typeof k === 'number' ? s(k) : k).join('')}</row>`).join('')}</sheetData></worksheet>` });
};
test('0.18.13 the real Check/EFT XLSX header cell (_x000a_) verifies its dates and the selected check', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-eft-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'eft.xlsx'), range = { start_date: '2026-10-24', end_date: '2026-10-31' };
  const ok = async (bytes, label) => { await writeFile(file, bytes); return verifyFile(file, 'xlsx', BILLING_EXPORTS['check-eft'], range, label); };
  // 0.18.15: the identifier parsed from the label (checkId) must equal the file's value exactly (normalized); no containment.
  const base = { title_verified: true, date_range_verified: true, check_identity_verified: true, title_rule: 'Check/EFT Number', date_rule: 'date_range', check_rule: 'labelled' };
  // 0.18.22: the proof also carries identity_digest (the labelled value bound to the file hash, Sol R2-5).
  const bare = ({ identity_digest, ...p }) => (assert.match(identity_digest, /^[a-f0-9]{64}$/), p);
  assert.deepEqual(bare(await ok(realEft(), checkId('0012345'))), base);
  assert.deepEqual(bare(await ok(realEft(), checkId(' 0012345 '))), base, 'trimmed');
  assert.deepEqual(bare(await ok(realEft(), checkId('0012345 - 10/28/2026 - $18,265.88'))), base, 'a picker label with descriptive text');
  assert.deepEqual(bare(await ok(realEft('eft-77a'), checkId('EFT-77A'))), base, 'case-insensitive');
  for (const [bytes, label, why] of [[realEft(), '0012346', 'another check'], [realEft(), '001234', 'a prefix is not a match'], [realEft(), '00123456 - 10/28/2026', 'a longer number is not a match'],
    [realEft('0012345 (EFT)'), '0012345', 'a value with extra text is not the identifier'], [realEft(undefined, '10/24/2025 - 10/31/2025'), '0012345', 'wrong year']]) await assert.rejects(ok(bytes, checkId(label)), e => e.code === 'REPORT_MISMATCH', why);
});

test('0.18.15 the Check/EFT label grammar, the reviewer\'s identity counterexamples, contradictory dates, and the empty-report marker', async t => {
  // 0.18.18 grammar: exactly one identifier-charset token (first = last) is the identifier, wherever it sits.
  assert.deepEqual(['1001', '1001 - 10/28/2026 - $25', 'EFT-77A', '0012345 (EFT)', '0012345 | 10/28/2026', '0012345 10/28/2026', ' 0012345 ', '10/28/2026 - 1001', 'EFT 77 SYN', '', 'DENIED-1', '1001 A'].map(checkId),
    ['1001', '1001', 'EFT-77A', null, '0012345', '0012345', '0012345', '1001', null, null, 'DENIED-1', null]);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-015-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'f.xlsx'), oct = { start_date: '2026-10-24', end_date: '2026-10-31' }, def = BILLING_EXPORTS['check-eft'];
  const at = async (bytes, id) => { await writeFile(file, bytes); return verifyFile(file, 'xlsx', def, oct, id); };
  // Reviewer file probes: label "1001 - 10/28/2026 - $25" against a file value "10/28/2026"; a shared first token with another suffix.
  await assert.rejects(at(realEft('10/28/2026'), checkId('1001 - 10/28/2026 - $25')), e => e.code === 'REPORT_MISMATCH');
  await assert.rejects(at(realEft('1001 B'), checkId('1001 - 10/28/2026')), e => e.code === 'REPORT_MISMATCH');
  await assert.rejects(at(realEft('1001'), null), e => e.code === 'REPORT_MISMATCH', 'an unparseable label never verifies');
  // Contradictory range in a second labelled shape.
  const sheet = strings => zipOf({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<workbook/>', 'xl/worksheets/Sheet1.xml': `<worksheet xmlns="${NS}"><sheetData>${strings.map((x, i) => `<row r="${i + 1}">${typeof x === 'string' ? `<c t="inlineStr"><is><t xml:space="preserve">${x}</t></is></c>` : x.raw}</row>`).join('')}</sheetData></worksheet>` });
  const head = (range = '10/24/2026 - 10/31/2026', num = '', amt = '', prov = '') => `Check/EFT Date Range: ${range}\nCheck/EFT Number: ${num}\nCheck/EFT Amount:  ${amt}\nProvider(s): ${prov}`;
  const tables = ['Batch #', 'EOB Number', 'Total Billed', 'Total Approved', 'Total Denied', 'Grand Total:', 'Program', 'Client ID', 'Date of Service', 'CPT Code', 'Claim Status', 'Explanation of Coverage', 'Billed Amount', 'Approved Amount', 'Denied \nAmount'];
  await assert.rejects(at(sheet([head(undefined, '1001'), 'From 1/1/2020 to 1/31/2020', ...tables]), '1001'), e => e.code === 'REPORT_MISMATCH', 'contradictory labelled range');
  // The live empty check: blank number, amount and provider, only the fixed table headers (and zero numbers).
  await assert.rejects(at(sheet([head(), ...tables, { raw: '<c><v>0</v></c>' }]), '1001'), e => e.code === 'EMPTY_CHECK_REPORT');
  for (const [name, cells] of [['a nonzero textual amount', [head(undefined, '', '$999'), ...tables]], ['a boolean cell', [head(), ...tables, { raw: '<c t="b"><v>1</v></c>' }]],
    ['a nonzero number', [head(), ...tables, { raw: '<c><v>12.5</v></c>' }]], ['an error cell', [head(), ...tables, { raw: '<c t="e"><v>#N/A</v></c>' }]],
    ['a provider value', [head(undefined, '', '', provider), ...tables]], ['an unexplained string', [head(), ...tables, 'FICTIONAL SITE']], ['no marker', [...tables]]])
    await assert.rejects(at(sheet(cells), '1001'), e => e.code === 'REPORT_MISMATCH', name);
});

test('0.18.18 the Check/EFT label grammar: one identifier-charset token, leading or trailing, among dates and amounts; templates are structure only', async t => {
  const parse = l => { const x = checkLabel(l); return [x.id, x.reason]; };
  assert.deepEqual(['0012345', '0012345 - 10/28/2026 - $1,234.56', '10/28/2026 - $1,234.56 - 0012345', '10/28/2026 $1,234.56 0012345', '$1,234.56 10/28/2026 0012345', '0012345-10/28/2026', '1,234.56, 0012345', '0012345 25.00', '1/2/2026 | 0012345'].map(parse),
    Array(9).fill(['0012345', null]));
  // Two identifier-charset tokens (first and last differ): ambiguous, with no word heuristics. None at all: unparseable.
  assert.deepEqual(['EFT 0012345 10/28/2026', 'No check - 10/28/2026', '0012345 (EFT)', '1001 A'].map(parse), Array(4).fill([null, 'ambiguous_identifier']));
  assert.deepEqual(['10/28/2026 - $1,234.56', '', '   ', '#'].map(parse), Array(4).fill([null, 'unparseable_label']));
  assert.deepEqual(labelTokens('10/28/2026 - $1,234.56 - 0012345').map(x => x.kind), ['date', 'amount', 'id']);
  assert.deepEqual(['10/28/2026 - $1,234.56 - 0012345', 'EFT 0012345  10/28/2026', 'No check - 10/28/2026'].map(labelTemplate), ['99/99/9999 - $9,999.99 - 9999999', 'AAA 9999999 99/99/9999', 'AA AAAAA - 99/99/9999']);
  assert.equal(labelTemplate('X'.repeat(80)).length, 60); assert.ok(!/[0-8B-Za-z]/.test(labelTemplate('Abc 0123456789 xyz $1.00 10/28/2026')));
  // The file equality after export is still the identity proof: the parsed trailing identifier must equal the file value exactly.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-018-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'f.xlsx'), oct = { start_date: '2026-10-24', end_date: '2026-10-31' }, def = BILLING_EXPORTS['check-eft'];
  const at = async (bytes, id) => { await writeFile(file, bytes); return verifyFile(file, 'xlsx', def, oct, id); };
  assert.equal((await at(realEft(), checkId('10/28/2026 - $1,234.56 - 0012345'))).check_identity_verified, true);
  for (const [bytes, label, why] of [[realEft(), '10/28/2026 - 0012346', 'another check'], [realEft(), '10/28/2026 - 001234', 'a prefix is not a match'], [realEft(), '10/28/2026 - 00123456', 'a longer number is not a match'],
    [realEft('0012345 (EFT)'), '10/28/2026 - 0012345', 'a value with extra text'], [realEft('10/28/2026'), '10/28/2026 - $25 - 0012345', 'the file value is the date'], [realEft(undefined, '10/24/2025 - 10/31/2025'), '10/28/2026 - 0012345', 'wrong year']])
    await assert.rejects(at(bytes, checkId(label)), e => e.code === 'REPORT_MISMATCH', why);
});

test('0.18.18 a Check/EFT list with trailing identifiers exports; ambiguous, unparseable and duplicate labels need review; the empty check is isolated', async t => {
  const labels = ['10/28/2026 - $1,234.56 - 0012345', '10/29/2026 $2,000.00 0012346', '$5.00 10/30/2026 0012347', 'EFT 0012348 10/30/2026', 'No check - 10/28/2026', '10/28/2026 - $25.00',
    '10/31/2026 - 0012349', '11/01/2026 - $9.00 - 0012349', '10/30/2026 - $0.00 - 0012350'];
  const f = await sharedFixture(t, { checks: labels, fileCheckFn: l => l.split(/\s+/).pop(), emptyCheck: labels[8] }), { q, store } = queueFor(t, f);
  const job = await q.wait(q.submit(req('check-eft')).id);
  assert.deepEqual([job.state, job.code, q.pauseReason, job.partial.checks_listed], ['failed', 'REPORT_MISMATCH', 'report_review', 9]);
  assert.deepEqual(job.partial.outcomes.map(o => [o.check_ordinal, o.outcome, o.reason ?? null]), [[1, 'captured', null], [2, 'captured', null], [3, 'captured', null], [4, 'needs_review', 'ambiguous_identifier'],
    [5, 'needs_review', 'ambiguous_identifier'], [6, 'needs_review', 'unparseable_label'], [7, 'needs_review', 'ambiguous_identifier'], [8, 'needs_review', 'ambiguous_identifier'], [9, 'empty', null]]);
  assert.deepEqual(job.partial.outcomes.filter(o => o.label_template).map(o => [o.check_ordinal, o.label_template, o.token_count]),
    [[4, 'AAA 9999999 99/99/9999', 3], [5, 'AA AAAAA - 99/99/9999', 3], [6, '99/99/9999 - $99.99', 2], [7, '99/99/9999 - 9999999', 2], [8, '99/99/9999 - $9.99 - 9999999', 3], [9, '99/99/9999 - $9.99 - 9999999', 3]]);
  assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), [labels[0], labels[1], labels[2], labels[8]]);
  assert.deepEqual(batchRows(store).map(r => r.id), [1, 2, 3].map(n => `${job.id}-c${n}`));
  const text = JSON.stringify(store.job(job.id)); for (const l of labels) assert.ok(!text.includes(l)); for (const n of ['0012345', '0012348', '0012349', '1,234.56']) assert.ok(!text.includes(n), n);
  await f.clean();
});

// 0.18.19: the live label shapes of job 3e5e1cf9 with synthetic digits: "<15 digits>/<15 digits><letter> - <date>" for a real check
// and "<word> <word>#<6 digits> - <date>" for the placeholder (empty) check.
const liveCheck = i => `${100000000000000 + i}/${200000000000000 + i}A - 10/${24 + (i % 8)}/2026`, PLACEHOLDER = 'VOID CHK#100001 - 10/28/2026';
test('0.18.19 the live Check/EFT shapes: a composite <A>/<B> identifier; the placeholder is ambiguous; file equality by whole or exact component', async t => {
  assert.deepEqual(labelTemplate(liveCheck(1)), '999999999999999/999999999999999A - 99/99/9999'); assert.deepEqual(labelTemplate(PLACEHOLDER), 'AAAA AAA#999999 - 99/99/9999');
  assert.deepEqual(checkLabel(liveCheck(1)), { id: '100000000000001/200000000000001A', reason: null, token_count: 2 });
  assert.deepEqual(checkLabel(PLACEHOLDER), { id: null, reason: 'ambiguous_identifier', token_count: 3 });
  assert.deepEqual(['1/2/2026 | 0012345', '10/28/2026 - 99/88', '10/28/2026'].map(checkId), ['0012345', '99/88', null], 'dates are classified before identifiers');
  assert.deepEqual(identityKeys('100000000000001/200000000000001A'), ['100000000000001/200000000000001a', '100000000000001', '200000000000001a']); assert.deepEqual(identityKeys('0012345'), ['0012345']); assert.deepEqual(identityKeys('a/b/c'), ['a/b/c']);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'billing-019-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'f.xlsx'), oct = { start_date: '2026-10-24', end_date: '2026-10-31' }, def = BILLING_EXPORTS['check-eft'], id = checkId(liveCheck(1));
  const at = async value => { await writeFile(file, realEft(value)); return verifyFile(file, 'xlsx', def, oct, id); };
  assert.equal((await at('100000000000001/200000000000001A')).check_match, undefined, 'the whole identifier');
  assert.equal((await at('100000000000001')).check_match, 'component_a'); assert.equal((await at(' 200000000000001a ')).check_match, 'component_b', 'normalized');
  for (const [value, kind, why] of [['100000000000001A', 'component_mismatch', 'component A plus the letter'], ['', 'empty_file_value', 'blank'], ['100000000000002', 'component_mismatch', "another check's A"],
    ['12345', 'length_mismatch', 'a short value'], ['100000000000001/200000000000002A', 'other', 'another whole identifier'], ['200000000000001', 'component_mismatch', 'component B without its letter (the length of A)']]) {
    let err; await assert.rejects(at(value), e => (err = e, e.code === 'REPORT_MISMATCH'), why);
    assert.equal(err.identity.mismatch_kind, kind, why); assert.ok(/^[A9 \x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]{0,60}$/.test(err.identity.file_value_template) && !/[0-8]/.test(err.identity.file_value_template), why);
  }
  // 0.18.20: a component another listed check shares cannot prove identity; the whole and an identifying component still do.
  const shared = async (value, parts) => { await writeFile(file, realEft(value)); return verifyFile(file, 'xlsx', def, oct, { id, shared: parts }); };
  assert.equal((await shared('100000000000001', ['b'])).check_match, 'component_a'); assert.equal((await shared('100000000000001/200000000000001A', ['a', 'b'])).check_match, undefined);
  assert.equal((await shared('200000000000001A', ['a'])).check_match, 'component_b');
  for (const [value, parts] of [['200000000000001A', ['b']], ['100000000000001', ['a']], ['100000000000001', ['a', 'b']]]) {
    let err; await assert.rejects(shared(value, parts), e => (err = e, e.code === 'REPORT_MISMATCH')); assert.equal(err.identity.mismatch_kind, 'shared_component', `${parts}`);
  }
  await assert.rejects(verifyFile(file, 'xlsx', def, oct, { id: 7, shared: [] }), e => e.code === 'REPORT_MISMATCH', 'a malformed identity object never verifies');
});

test('0.18.20 end to end: 10 live-shaped checks share B<letter>, A differs: all run and are captured (file carries the whole or A); the placeholder never runs', async t => {
  const shared = n => `${100000000000000 + n}/200000000000000A - 10/${24 + (n % 8)}/2026`;
  const labels = [...Array.from({ length: 10 }, (_, i) => shared(i + 1)), PLACEHOLDER], value = l => { const [a, b] = l.split(' - ')[0].split('/'), i = labels.indexOf(l); return i % 2 ? a : `${a}/${b}`; };
  const f = await sharedFixture(t, { checks: labels, fileCheckFn: value }), { q, store } = queueFor(t, f);
  const job = await q.wait(q.submit(req('check-eft')).id);
  assert.deepEqual([job.state, job.code, q.pauseReason, job.partial.checks_listed], ['failed', 'REPORT_MISMATCH', 'report_review', 11]);
  assert.deepEqual(job.partial.components, { listed: 11, distinct_whole: 10, distinct_a: 10, distinct_b: 1 }, 'counts only: B is shared by all ten');
  assert.deepEqual(job.partial.outcomes.map(o => o.outcome), [...Array(10).fill('captured'), 'needs_review']);
  assert.deepEqual(job.partial.outcomes[10], { check_ordinal: 11, outcome: 'needs_review', reason: 'ambiguous_identifier', ambiguity_kind: 'two_candidates', label_shape: 'mixed', label_template: 'AAAA AAA#999999 - 99/99/9999', token_count: 3 });
  assert.equal(job.partial.snapshot_ids.length, 10); assert.deepEqual(batchRows(store).map(r => r.id), labels.slice(0, 10).map((_, i) => `${job.id}-c${i + 1}`));
  assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), labels.slice(0, 10), 'the placeholder pass never ran Process');
  assert.deepEqual(job.partial.review_counts, { exported: 10, empty: 0, label_not_run: 1, file_mismatch: 0 });
  assert.match(job.error ?? job.message, /Exported and verified 10 of 11 listed checks\. 1 check label could not be tied to one identifier .*not run\./); assert.doesNotMatch(job.error ?? job.message, /did not verify the check identity/);
  const text = JSON.stringify(store.job(job.id)); for (const l of labels) assert.ok(!text.includes(l.split(' - ')[0].split('/')[0])); assert.ok(!text.includes('200000000000000'));
  await f.clean();
});

test('0.18.20 a shared component never proves identity: shared B rejected / unique A accepted, shared A rejected / unique B accepted; duplicate wholes are ambiguous', async t => {
  const SB = '200000000000000A', SA = '300000000000000';
  const labels = [`100000000000001/${SB} - 10/24/2026`, `100000000000002/${SB} - 10/25/2026`, `${SA}/400000000000001B - 10/26/2026`, `${SA}/400000000000002B - 10/27/2026`, '500000000000001/600000000000001C - 10/28/2026', '500000000000001/600000000000001C - 10/29/2026'];
  const file = { [labels[0]]: SB, [labels[1]]: '100000000000002', [labels[2]]: '400000000000001B', [labels[3]]: SA };
  const f = await sharedFixture(t, { checks: labels, fileCheckFn: l => file[l] }), { q } = queueFor(t, f);
  const job = await q.wait(q.submit(req('check-eft')).id);
  assert.deepEqual(job.partial.outcomes.map(o => [o.check_ordinal, o.outcome, o.reason ?? null, o.mismatch_kind ?? o.ambiguity_kind ?? null]), [[1, 'needs_review', 'report_mismatch', 'shared_component'], [2, 'captured', null, null],
    [3, 'captured', null, null], [4, 'needs_review', 'report_mismatch', 'shared_component'], [5, 'needs_review', 'ambiguous_identifier', 'duplicate_identifier'], [6, 'needs_review', 'ambiguous_identifier', 'duplicate_identifier']]);
  assert.deepEqual([job.partial.outcomes[0].identifier_template, job.partial.outcomes[0].file_value_template], ['999999999999999/999999999999999A', '999999999999999A']);
  assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), labels.slice(0, 4), 'the duplicate pair never ran Process');
  assert.deepEqual(job.partial.components, { listed: 6, distinct_whole: 5, distinct_a: 4, distinct_b: 4 });
  assert.deepEqual(job.partial.review_counts, { exported: 2, empty: 0, label_not_run: 2, file_mismatch: 2 }); assert.match(job.error ?? job.message, /2 check labels could not be tied.* 2 exported files did not verify the check identity and were quarantined\./);
  await f.clean();
});

// 0.18.21: the live picker behaviour behind jobs b3c5539a / 7cd7bb49 (fixture livePickers): every picker's panel is a .p-dropdown-panel
// marked by p-dropdown-open on its .p-dropdown while open; a closed panel can linger (leave animation); the check panel renders 200 ms
// after the click and closes on an outside mousedown, a focus change or a scroll outside it; a second trigger click toggles it closed.
const livePick = { livePickers: true, providerDropdown: true, primeng: true, primengMaxPx: 200, primengItemPx: 36 };
test('0.18.21 live pickers: a lingering provider panel is waited out; the check picker is opened once, renders late and stays open', async t => {
  await t.test('the listing proves all 11 live-shaped labels with one trigger click', async t => {
    const f = await sharedFixture(t, { ...livePick, lingerMs: 1200, checks: Array.from({ length: 11 }, (_, i) => liveCheck(i + 1)) }), { summary } = await listOnly(t, f);
    assert.deepEqual([summary.listed, summary.list_evidence, plain(summary.list_evidence_detail)], [11, 'component_list', { options: 11, wrapper_scrollable: true }]);
    assert.deepEqual([f.closed[0].checkOpens, f.closed[0].clicksWhileOpen], [1, 0]); await f.clean();
  });
  await t.test('without the settle wait (the 0.18.20 guard) the lingering panel fails the listing as live job b3c5539a did', async t => {
    const f = await sharedFixture(t, { ...livePick, lingerMs: 1200, checks: ['1001', '1002'] }); let err;
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-guard', () => {}, { panelSettleMs: 0 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
    assert.match(err.message, /already open before the check picker was opened/); assert.equal(err.report_failure.check_list.open_state, 'unowned_panel');
    assert.deepEqual([err.report_failure.check_list.polls, f.closed[0].checkOpens, f.processed.length], [0, 0, 0]); await f.clean();
  });
});

test('0.18.21 live pickers: an already open check picker is used without a click; another open picker is closed with its own Escape; an unclaimed panel fails closed', async t => {
  await t.test('PCNX opened the check picker by itself: used as is, never clicked (a click would close it)', async t => {
    const f = await sharedFixture(t, { ...livePick, livePreOpen: true, checks: ['1001', '1002', '1003'] }), { summary } = await listOnly(t, f);
    assert.equal(summary.listed, 3); assert.deepEqual([f.closed[0].checkOpens, f.closed[0].clicksWhileOpen], [0, 0]); await f.clean();
  });
  await t.test('the provider picker stays open after its pick: closed by Escape on its own combobox, then the check picker opens once', async t => {
    const f = await sharedFixture(t, { ...livePick, liveStuck: 'Provider(s)', checks: ['1001', '1002', '1003'] }), { summary } = await listOnly(t, f, { panelSettleMs: 500 });
    assert.equal(summary.listed, 3); assert.deepEqual([f.closed[0].checkOpens, f.closed[0].clicksWhileOpen], [1, 0]); await f.clean();
  });
  await t.test('a panel no picker claims never goes away: CHECK_LIST_INCOMPLETE after the bounded wait, nothing clicked or processed', async t => {
    const f = await sharedFixture(t, { ...livePick, lingerMs: 60000, checks: ['1001', '1002'] }); let err; const t0 = Date.now();
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-unowned', () => {}, { panelSettleMs: 800 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
    assert.equal(err.report_failure.check_list.open_state, 'unowned_panel'); assert.deepEqual([f.closed[0].checkOpens, f.processed.length], [0, 0]); assert.equal(err.form_hygiene, 'discarded'); assert.ok(Date.now() - t0 < 60000); await f.clean();
  });
});

test('0.18.21 live pickers: a check panel that closes by itself after the first poll fails at once with the close diagnostics, opened once and never reopened', async t => {
  const f = await sharedFixture(t, { ...livePick, liveSelfCloseMs: 1200, checks: Array.from({ length: 11 }, (_, i) => liveCheck(i + 1)) }); let err, began = null;
  await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-close', m => { if (/^Listing checks/.test(m) && began === null) began = Date.now(); }, { listMs: 600000 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
  const c = err.report_failure.check_list; assert.match(err.message, /closed while its list was being read/);
  assert.deepEqual([c.closed_while_reading, c.own_open_at_close, typeof c.focus_at_close, c.polls > 0, c.first_label_template], [true, false, 'string', true, '999999999999999/999999999999999A - 99/99/9999']);
  assert.ok(Date.now() - began < 8000, `failed after ${Date.now() - began} ms, not at listMs`); assert.deepEqual([f.closed[0].checkOpens, f.processed.length], [1, 0]); await f.clean();
});

test('0.18.21 live pickers end to end: three live-shaped checks, each pass opens the check picker exactly once and picks inside its panel', async t => {
  const labels = [1, 2, 3].map(liveCheck), f = await sharedFixture(t, { ...livePick, lingerMs: 400, checks: labels, fileCheckFn: l => l.split(' - ')[0].split('/')[0] });
  const out = await exportBilling(f.r, req('check-eft'), 'live-e2e');
  assert.deepEqual([out.checks.listed, out.file_count, out.checks.list_evidence], [3, 3, 'component_list']); assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), labels);
  assert.deepEqual(f.closed.map(s => [s.checkOpens, s.clicksWhileOpen]), [[1, 0], [1, 0], [1, 0], [1, 0]]); await f.clean();
});

test('0.18.14 Check/EFT files are captured as they verify; an empty check report continues; blank identity with data still fails', async t => {
  await t.test('a later check failure keeps the earlier captures', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002', '1003'], badCheck: '1003' }), { q, store } = queueFor(t, f), woke = [];
    store.onCapture = id => woke.push(id);
    const job = await q.wait(q.submit(req('check-eft')).id);
    assert.equal(job.state, 'failed'); assert.equal(job.code, 'INVALID_DOWNLOAD');
    assert.deepEqual(batchRows(store).map(r => r.id), [`${job.id}-c1`, `${job.id}-c2`]); assert.deepEqual(woke, [`${job.id}-c1`, `${job.id}-c2`]);
    assert.deepEqual(job.partial.completed.map(c => [c.check_ordinal, c.snapshot_id]), [[1, `${job.id}-c1`], [2, `${job.id}-c2`]]);
    assert.deepEqual(job.partial.snapshot_ids, [`${job.id}-c1`, `${job.id}-c2`]); assert.equal(job.partial.failed_check_ordinal, 3);
    assert.equal(JSON.parse(batchRows(store)[0].d).check_count, 3); await f.clean();
  });
  await t.test('an empty report for one check is quarantined as EMPTY_CHECK_REPORT and the job completes', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '0077 - 10/28/2026', '1003'], emptyCheck: '0077 - 10/28/2026' }), { q, store } = queueFor(t, f);
    const job = await q.wait(q.submit(req('check-eft')).id);
    assert.equal(job.state, 'complete', JSON.stringify(job)); assert.equal(job.result.file_count, 2);
    assert.deepEqual(job.result.checks.empty, [{ check_ordinal: 2, label_shape: 'numeric_suffix' }]); assert.deepEqual([job.result.checks.exported, job.result.checks.not_attempted], [2, 0]);
    assert.deepEqual(job.result.snapshot_ids, [`${job.id}-c1`, `${job.id}-c3`]); assert.deepEqual(batchRows(store).map(r => r.id), [`${job.id}-c1`, `${job.id}-c3`]);
    const q2 = await readdir(path.join(f.dir, 'quarantine')); assert.equal(q2.filter(n => !n.endsWith('.json')).length, 1);
    const meta = JSON.parse(await readFile(path.join(f.dir, 'quarantine', q2.find(n => n.endsWith('.json'))), 'utf8')); assert.equal(meta.code, 'EMPTY_CHECK_REPORT');
    assert.ok(!JSON.stringify(job).includes('0077 - 10/28/2026')); assert.deepEqual(job.result.checks.outcomes[1], { check_ordinal: 2, outcome: 'empty', label_shape: 'numeric_suffix', label_template: '9999 - 99/99/9999', token_count: 2 }); await f.clean();
  });
  await t.test('a blank check line with data rows is still REPORT_MISMATCH', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1002'], emptyCheck: '1002', emptyCheckData: true }), { q, store } = queueFor(t, f);
    const job = await q.wait(q.submit(req('check-eft')).id);
    assert.equal(job.state, 'failed'); assert.equal(job.code, 'REPORT_MISMATCH'); assert.deepEqual(batchRows(store).map(r => r.id), [`${job.id}-c1`]); await f.clean();
  });
  assert.deepEqual(['1001', '1001A', 'EFT', 'EFT 77', '', ' ', 'Select', 'n/a'].map(labelShape), ['numeric', 'numeric_suffix', 'alpha', 'mixed', 'blank', 'blank', 'placeholder_word', 'placeholder_word']);
});

test('0.18.14 POST /api/reports/billing-capture captures a failed Check/EFT job\'s verified files once, re-hashed; anything else is refused', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-state-')), downloads = await mkdtemp(path.join(os.tmpdir(), 'pcnx-billing-dl-'));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(stateDir, 'private'), { recursive: true });
  await writeFile(path.join(stateDir, 'private', 'archive.json'), JSON.stringify({ python: 'C:\\synthetic\\python.exe', worker: 'C:\\synthetic\\worker.py', root: 'C:\\synthetic', release: 'C:\\synthetic\\release' }));
  const runner = { status: async () => ({ state: 'ready' }), canConnect: async () => true, close: async () => {}, dir: downloads };
  const app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '' });
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); await rm(downloads, { recursive: true, force: true }); });
  app.archive.start = () => {};
  // 0.18.22 (Sol R2-5): backfill re-verifies the bytes, so each file is a real Check/EFT XLSX for the job's dates and check 100<o>, and the
  // job and its sidecar carry the identity_digest the export recorded (sha256 of the file's sha256 and the labelled value).
  const us = d => d.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3/$1'), checkFile = (o, fl) => fileBytes('xlsx', 'Check/EFT Number', `Date Range: ${us(fl.start_date)} - ${us(fl.end_date)}`, `100${o}`);
  const digest = (data, o) => createHash('sha256').update(sha(data) + '\n' + `100${o}`).digest('hex');
  const xlsx = checkFile(1, { start_date: '2026-10-24', end_date: '2026-10-31' });
  // A pre-0.18.14 failed job: two verified files with the exact sidecars the export writes, no captures, then a failure at check 3.
  // sidecar(o) may override fields (0.18.15 probes: contradictory sidecars and bytes).
  let sidecar = () => ({}), bytesFor = (o, fl) => checkFile(o, fl);
  app.queue.billing = async (_r, filters, id) => {
    const completed = [];
    for (const o of [1, 2]) {
      const name = `check-eft_${filters.start_date}_${filters.end_date}_${id}_check0${o}.xlsx`, data = bytesFor(o, filters); await writeFile(path.join(downloads, name), data);
      await writeFile(path.join(downloads, `${name}.json`), JSON.stringify({ report: 'check-eft', start_date: filters.start_date, end_date: filters.end_date, programs: ['ALL'], format: 'xlsx', provider, source: BILLING_EXPORTS['check-eft'].label, date_basis: 'check dates',
        name, selected_format: 'xlsx', bytes: data.length, sha256: sha(data), title_verified: true, date_range_verified: true, check_identity_verified: true, check_ordinal: o, generated_at: '2026-10-31T01:02:03.000Z', identity_digest: digest(data, o), ...sidecar(o) }));
      completed.push({ check_ordinal: o, name, bytes: data.length, sha256: sha(data), identity_digest: digest(data, o) });
    }
    throw Object.assign(new ReportError('REPORT_MISMATCH', 'Synthetic check 3 mismatch.', 502), { partial: { report: 'check-eft', checks_listed: 3, completed, failed_check_ordinal: 3, not_attempted: 0 }, process_started: true });
  };
  const call = async (p, body) => { const r = await fetch(app.base + p, { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const run = async (start) => { const j = (await call('/api/reports/billing-export', { report: 'check-eft', start_date: start, end_date: '2026-10-31' })).body; await app.queue.wait(j.id); return j.id; };
  const id = await run('2026-10-24');
  let r = await call('/api/reports/billing-capture', { job_id: id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { job_id: id, captured: [{ check_ordinal: 1, snapshot_id: `${id}-c1`, state: 'captured' }, { check_ordinal: 2, snapshot_id: `${id}-c2`, state: 'captured' }], snapshot_ids: [`${id}-c1`, `${id}-c2`], list_coverage: 'incomplete' });
  const row = app.queue.store.batch(`${id}-c1`); assert.deepEqual([row.check_ordinal, row.check_count, row.sha256, row.date_basis], [1, 3, sha(xlsx), 'check dates']);
  assert.deepEqual(app.queue.store.job(id).partial.snapshot_ids, [`${id}-c1`, `${id}-c2`]);
  r = await call('/api/reports/billing-capture', { job_id: id });
  assert.deepEqual(r.body.captured.map(c => c.state), ['already_captured', 'already_captured']);
  const id2 = await run('2026-10-23');
  await writeFile(path.join(downloads, `check-eft_2026-10-23_2026-10-31_${id2}_check02.xlsx`), Buffer.concat([xlsx, Buffer.from('x')]));
  r = await call('/api/reports/billing-capture', { job_id: id2 });
  assert.deepEqual([r.status, r.body.code, r.body.refused], [409, 'BILLING_CAPTURE_REFUSED', [{ check_ordinal: 2, reason: 'sha256_mismatch' }]]);
  assert.equal(app.queue.store.batch(`${id2}-c1`), null, 'all or nothing');
  r = await call('/api/reports/billing-capture', { job_id: randomUUIDv4() }); assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND']);
  r = await call('/api/reports/billing-capture', { job_id: id, extra: 1 }); assert.deepEqual([r.status, r.body.code], [400, 'INVALID_REQUEST']);
  // 0.18.15 capture probes: a sidecar with other dates, programs and format over non-OOXML bytes is refused, nothing written.
  sidecar = o => (o === 1 ? { start_date: '2020-01-01', end_date: '2020-01-31', programs: ['OTHER'], format: 'csv' } : {}); bytesFor = (o, fl) => (o === 1 ? Buffer.from('"Synthetic","csv"\n'.repeat(20)) : checkFile(o, fl));
  const id3 = await run('2026-10-22');
  r = await call('/api/reports/billing-capture', { job_id: id3 });
  assert.deepEqual([r.status, r.body.code, r.body.refused], [409, 'BILLING_CAPTURE_REFUSED', [{ check_ordinal: 1, reason: 'format_or_name_mismatch' }]]);
  sidecar = o => (o === 2 ? { start_date: '2020-01-01' } : {}); bytesFor = (o, fl) => checkFile(o, fl);
  const id4 = await run('2026-10-21');
  r = await call('/api/reports/billing-capture', { job_id: id4 }); assert.deepEqual(r.body.refused, [{ check_ordinal: 2, reason: 'scope_mismatch' }]);
  assert.equal(app.queue.store.batch(`${id3}-c2`), null); assert.equal(app.queue.store.batch(`${id4}-c1`), null);
  // An existing same-hash capture whose metadata differs (its report changed) is refused, not reported already_captured.
  app.queue.store.db.prepare("UPDATE batches SET d=json_set(d,'$.report','eob-summary') WHERE id=?").run(`${id}-c1`);
  r = await call('/api/reports/billing-capture', { job_id: id });
  assert.deepEqual([r.status, r.body.code, r.body.refused], [409, 'BILLING_CAPTURE_REFUSED', [{ check_ordinal: 1, reason: 'existing_capture_mismatch' }]]);
});
const randomUUIDv4 = () => '00000000-0000-4000-8000-000000000000';

// 0.18.15 regressions for the Sol review findings (synthetic fixtures only).
test('0.18.15 F1: an unpinned form is left open, never discarded; the pinned Discard re-verifies its handles', async t => {
  const f = await sharedFixture(t, { idPrefix: 'bad-' }), { q } = queueFor(t, f);
  const job = await q.wait(q.submit(req('eob-summary')).id);
  assert.deepEqual([job.state, job.code, q.pauseReason], ['failed', 'UNEXPECTED_OPEN_FORM', 'report_review']);
  assert.match(job.message, /left open/); assert.equal(f.closed[0].discards, 0); assert.equal(f.processed.length, 0); await f.clean();
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), html = '<main><button id="nxSubmitButton_USER_Report903">Process</button></main><button onclick="window.d=(window.d||0)+1">Discard</button>';
  const pin = async () => [await page.locator('#nxSubmitButton_USER_Report903').elementHandle(), await page.getByRole('button', { name: 'Discard' }).elementHandle(), await page.locator('main').elementHandle()];
  await page.setContent(html); let [s, d, m] = await pin();
  await page.evaluate(h => { document.body.innerHTML = h; }, html); // a replacement form with the same ids
  assert.equal(await s.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903']), false); assert.equal(await page.evaluate(() => window.d ?? 0), 0);
  [s, d, m] = await pin();
  // 0.18.22 (Sol R2-1): without a pinned surface nothing is discarded; with the surface pinned at bind it is.
  assert.equal((await s.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903'])).refused, 'surface_changed'); assert.equal(await page.evaluate(() => window.d ?? 0), 0);
  assert.equal(await s.evaluate(pinnedDiscard, [d, m, 'nxSubmitButton_USER_Report903', await m.evaluateHandle(pinSurface), []]), true); assert.equal(await page.evaluate(() => window.d), 1);
});

test('0.18.15 F2: an unrelated checked control inside the bound EOB provider multiselect blocks Process', async t => {
  const f = await sharedFixture(t, { unnamed: true, rows: true, formHook: "document.querySelector('main .p-multiselect').insertAdjacentHTML('beforeend','<input type=\"checkbox\" required checked aria-label=\"Post payments to ledger\">')" });
  await assert.rejects(exportBilling(f.r, req('eob-summary'), 'holder'), e => e.code === 'BILLING_FORM_MISMATCH');
  assert.equal(f.processed.length, 0); assert.equal(f.closed[0].runs, 0); await f.clean();
  const ok = await sharedFixture(t, { unnamed: true, rows: true });
  assert.equal((await exportBilling(ok.r, req('eob-summary'), 'holder-ok')).file_count, 1, 'the recognized picker parts alone still verify'); await ok.clean();
});

test('0.18.15 F3: label diagnostics never return text from selection subtrees', async t => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<main><div class="p-multiselect"><span class="p-multiselect-token"><label>FICTIONAL PATIENT SELECTED VALUE</label></span><input aria-label="search"></div><ul><li><label>FICTIONAL ROW VALUE</label></li></ul><label>Static Parameter Name</label><input aria-label="Other Static Name"></main>');
  const out = await page.locator('main').evaluate(readForm, { fields: 150, labels: 80, phrases: [], buttons: [], diagnose: true });
  assert.ok(!/fictional/i.test(JSON.stringify(out)), JSON.stringify(out)); assert.deepEqual(out.nested_labels, [{ holder: 'multiselect', in_selection: true }]);
  assert.deepEqual(out.unmatched_labels, ['other static name', 'static parameter name']);
});

test('0.18.15 F4: list completeness needs positive evidence; positions, not text, identify checks', async t => {
  await t.test('a silent second chunk (1.5 s, no loader) is waited for by the end-of-list evidence', async t => {
    const f = await sharedFixture(t, { primeng: true, checks: ['1001', '1002'], primengDelayMs: 1500 });
    const out = await exportBilling(f.r, req('check-eft'), 'chunk');
    assert.deepEqual([out.checks.listed, out.file_count, out.checks.list_evidence, out.checks.list_coverage], [2, 2, 'component_list', 'complete']); await f.clean();
  });
  for (const [name, cfg] of [['a virtual list without aria-posinset', { primeng: 'virtual', primengNoPos: true }], ['a virtual list without aria-setsize', { primeng: 'virtual', primengNoSize: true }]]) await t.test(name, async t => {
    const f = await sharedFixture(t, { ...cfg, checks: ['1001', '1002'] });
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'virt', () => {}, { listMs: 2500 }), e => e.code === 'CHECK_LIST_INCOMPLETE'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('equal labels at two positions are two checks; their identifiers are ambiguous, so they need review and never run', async t => {
    const f = await sharedFixture(t, { checks: ['1001', '1001', '1002'] }), { q, store } = queueFor(t, f);
    const job = await q.wait(q.submit(req('check-eft')).id);
    assert.deepEqual([job.state, job.code, q.pauseReason], ['failed', 'REPORT_MISMATCH', 'report_review']);
    assert.deepEqual(job.partial.outcomes.map(o => [o.check_ordinal, o.outcome, o.reason ?? null]), [[1, 'needs_review', 'ambiguous_identifier'], [2, 'needs_review', 'ambiguous_identifier'], [3, 'captured', null]]);
    assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), ['1002']); assert.deepEqual(batchRows(store).map(r => r.id), [`${job.id}-c3`]);
    assert.deepEqual([JSON.parse(batchRows(store)[0].d).list_coverage, JSON.parse(batchRows(store)[0].d).list_evidence], ['complete', 'declared_total']); await f.clean();
  });
});

// 0.18.17: the live Check/EFT picker shape (job 0f621680 on 0.18.15): a plain PrimeNG p-dropdown, 11 li[role=option] rows of ~36 px in a
// .p-dropdown-items-wrapper with a 200 px max-height, no scroller, no loader, no aria-setsize/posinset.
const live = { primeng: true, primengMaxPx: 200, primengItemPx: 36 }, checkNos = n => Array.from({ length: n }, (_, i) => String(1001 + i));
// The listing pass alone (deps.onListing stops the job before any check pass): its summary, and how long the listing itself took.
const LISTED = Object.assign(new Error('listed'), { code: 'TEST_LISTED' });
const listOnly = async (t, f, deps = {}) => {
  let began = null, summary = null, ms = null;
  const update = m => { if (/^Listing checks/.test(m) && began === null) began = Date.now(); };
  await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-list', update, { ...deps, onListing: c => { summary = c; ms = Date.now() - began; throw LISTED; } }), e => e === LISTED);
  assert.equal(f.processed.length, 0); assert.equal(f.r.busy, false); t.diagnostic(`listing ${ms} ms`);
  return { summary, ms };
};
test('0.18.17 the in-page end check scrolls the panel\'s own wrapper; paging is strict (paginator, load more, aria-setsize above the DOM)', async t => {
  const checks = checkNos;
  {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ channel: 'chrome', headless: true }); t.after(() => browser.close());
    const page = await browser.newPage(), rows = checks(11).map(c => `<li class="p-dropdown-item" role="option" style="height:36px;margin:0">${c}</li>`).join('');
    const panel = (extra, ulAttr = '') => `<div class="p-dropdown-panel"><div class="p-dropdown-items-wrapper" style="max-height:200px;overflow:auto"><ul class="p-dropdown-items" role="listbox"${ulAttr} style="margin:0;padding:0">${rows}</ul></div>${extra}</div>`;
    await page.setContent(panel(''));
    const ul = page.locator('ul');
    const before = await ul.evaluate(listEnd, false), after = await ul.evaluate(listEnd, true);
    assert.deepEqual([before.ok, before.last_option_in_view, before.at_end, before.scrollable, before.paged_reason], [false, false, false, true, 'none']);
    assert.deepEqual([after.ok, after.options, after.last_option_in_view, after.at_end, after.paged, after.paged_reason, after.client_height, after.scroll_height - after.scroll_top - after.client_height <= 1], [true, 11, true, true, false, 'none', 200, true]);
    for (const [extra, attr, reason] of [['<div class="p-paginator"></div>', '', 'paginator'], ['<button>Load more</button>', '', 'load_more'], ['', ' aria-setsize="40"', 'setsize_above_dom']]) {
      await page.setContent(panel(extra, attr)); const v = await ul.evaluate(listEnd, true);
      assert.deepEqual([v.paged, v.paged_reason, v.ok], [true, reason, false]);
    }
    await page.setContent(panel('<div class="p-dropdown-item-loading"></div>')); assert.deepEqual([(await ul.evaluate(listEnd, true)).ok, (await ul.evaluate(listEnd, true)).loading], [false, true]);
  }
});

test('0.18.17 the live Check/EFT picker shape: 11 rows in a 200 px PrimeNG wrapper prove end_of_list once the wrapper is scrolled', async t => {
  const f = await sharedFixture(t, { ...live, checks: checkNos(11) }), { summary, ms } = await listOnly(t, f);
  assert.deepEqual([summary.listed, summary.declared_count, summary.list_evidence, summary.list_completeness, summary.list_coverage], [11, 11, 'component_list', 'component_list', 'complete']);
  assert.deepEqual(plain(summary.list_evidence_detail), { options: 11, wrapper_scrollable: true }); assert.ok(ms < 9000, `listing took ${ms} ms`); await f.clean();
});

test('0.18.17 a 12th row appended silently 1.5 s later in the live wrapper is caught by the stable window and listed', async t => {
  const f = await sharedFixture(t, { ...live, checks: checkNos(12), primengLateMs: 1500 }), { summary, ms } = await listOnly(t, f);
  assert.deepEqual([summary.listed, summary.list_evidence, plain(summary.list_evidence_detail)], [12, 'component_list', { options: 12, wrapper_scrollable: true }]); assert.ok(ms >= 1500 && ms < 10000, `listing took ${ms} ms`); await f.clean();
});

test('0.18.17 the live wrapper failure paths are bounded: a loading row, content that keeps growing, the job budget', async t => {
  const checks = checkNos;
  await t.test('a wrapper that keeps a loading row is CHECK_LIST_INCOMPLETE, with the wrapper metrics', async t => {
    const f = await sharedFixture(t, { ...live, checks: checks(11), primengLoadingRow: true }); let err;
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-loading', () => {}, { listMs: 3000 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
    const w = err.report_failure.picker.panel.wrapper;
    assert.deepEqual(Object.keys(w).sort(), ['client_height', 'last_option_in_view', 'paged_reason', 'scroll_height', 'scroll_top']);
    assert.ok(w.scroll_height > w.client_height && w.client_height === 200 && w.scroll_height - w.scroll_top - w.client_height <= 1 && w.last_option_in_view === true && w.paged_reason === 'none', JSON.stringify(w));
    assert.equal(err.report_failure.check_list.paged, false); assert.equal(err.form_hygiene, 'discarded'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('a wrapper whose content keeps growing never reaches its end: the listing deadline ends it, never a hang', async t => {
    const f = await sharedFixture(t, { ...live, checks: checks(11), primengGrowPx: 40 }); let err, began = null;
    const t0 = Date.now();
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-grow', m => { if (/^Listing checks/.test(m) && began === null) began = Date.now(); }, { listMs: 600000, listDeadlineMs: 6000 }), e => (err = e, e.code === 'CHECK_LIST_INCOMPLETE'));
    const ms = Date.now() - began; assert.ok(began !== null && ms < 6000 + 8000, `listing ended after ${ms} ms (total ${Date.now() - t0} ms)`);
    assert.match(err.message, /listing deadline/); assert.equal(err.report_failure.check_list.settled >= 8, true, JSON.stringify(err.report_failure.check_list));
    const w = err.report_failure.picker.panel.wrapper; assert.ok(w.scroll_height > w.client_height + 200, JSON.stringify(w));
    assert.equal(err.form_hygiene, 'discarded'); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('the job budget expiring during the listing is JOB_TIME_BUDGET; the owned form is discarded with its own Discard', async t => {
    const f = await sharedFixture(t, { ...live, checks: checks(11), primengLoadingRow: true }); let err, began = null;
    await assert.rejects(exportBilling(f.r, req('check-eft'), 'live-budget', m => { if (/^Listing checks/.test(m) && began === null) began = Date.now(); }, { listMs: 600000, listDeadlineMs: 600000, budgetMs: 20000 }), e => (err = e, e.code === 'JOB_TIME_BUDGET'));
    assert.ok(began !== null, 'the budget expired during the listing');
    assert.deepEqual([err.report_failure.primary_code, err.report_failure.primary_stage, err.form_hygiene, err.review_required], ['JOB_TIME_BUDGET', 'report_filters', 'discarded', true]);
    assert.ok(err.report_failure.check_list.polls > 0, JSON.stringify(err.report_failure)); assert.match(err.message, /discarded with its own Discard and Home was verified/);
    assert.equal(f.processed.length, 0); assert.equal(f.r.busy, false); await f.clean();
  });
});

test('0.18.17 a full Check/EFT export through a short PrimeNG wrapper: every check below the fold is listed, picked and exported', async t => {
  const f = await sharedFixture(t, { primeng: true, primengMaxPx: 50, primengItemPx: 36, checks: ['1001', '1002', '1003'] });
  const out = await exportBilling(f.r, req('check-eft'), 'live-full');
  assert.deepEqual([out.checks.listed, out.file_count, out.checks.list_evidence, out.checks.list_coverage], [3, 3, 'component_list', 'complete']);
  assert.deepEqual(plain(out.checks.list_evidence_detail), { options: 3, wrapper_scrollable: true }); assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), ['1001', '1002', '1003']); await f.clean();
});

test('0.18.15 F6: one check\'s unverified file is that check\'s needs_review; the others continue and the job is not a success', async t => {
  const f = await sharedFixture(t, { checks: ['1001', '1002', '1003'], emptyCheck: '1002', emptyCheckData: true }), { q, store } = queueFor(t, f);
  const job = await q.wait(q.submit(req('check-eft')).id);
  assert.deepEqual([job.state, job.code, q.pauseReason], ['failed', 'REPORT_MISMATCH', 'report_review']);
  assert.deepEqual(job.partial.outcomes.map(o => o.outcome), ['captured', 'needs_review', 'captured']); assert.deepEqual(batchRows(store).map(r => r.id), [`${job.id}-c1`, `${job.id}-c3`]);
  assert.equal((await readdir(path.join(f.dir, 'quarantine'))).filter(n => !n.endsWith('.json')).length, 1); await f.clean();
});

test('0.18.15 F8: an owned page that does not close is a cleanup failure with review, keeping the verified file as evidence', async t => {
  const f = await sharedFixture(t, { pageHook: p => { p.close = async () => {}; } }); let err;
  await assert.rejects(exportBilling(f.r, req('eob-summary'), 'close'), e => (err = e, e.code === 'BILLING_SESSION_CLOSE_FAILED'));
  assert.equal(err.review_required, true); assert.equal(err.partial.completed.length, 1); assert.equal(f.processed.length, 1);
});

test('0.18.17 on the 0.18.16 recovery base: after a billing pass the shared Home proof (homeProof) verifies the main page; an owned page left open fails it', async t => {
  await t.test('a clean pass: every owned page closed, reportReviewResolved and workerTeardownHome verify the main page', async t => {
    const f = await sharedFixture(t);
    await exportBilling(f.r, req('eob-summary'), 'proof');
    assert.ok(f.r.ctx.pages().every(p => p === f.r.page), 'only the main page remains');
    assert.equal(await f.r.reportReviewResolved(), true); assert.equal(f.r.homeCheck.state, 'verified');
    assert.equal(await f.r.workerTeardownHome({ allowedPages: [f.r.page] }), true); assert.equal(f.r.homeCheck.state, 'verified'); await f.clean();
  });
  await t.test('an owned page that does not close: BILLING_SESSION_CLOSE_FAILED, and the Home proof refuses the extra page', async t => {
    const f = await sharedFixture(t, { pageHook: p => { p.close = async () => {}; } }); let err;
    await assert.rejects(exportBilling(f.r, req('eob-summary'), 'proof-open'), e => (err = e, e.code === 'BILLING_SESSION_CLOSE_FAILED')); assert.equal(err.review_required, true);
    assert.equal(await f.r.reportReviewResolved(), false); assert.equal(f.r.homeCheck.state, 'ownership_or_route');
    assert.equal(await f.r.workerTeardownHome({ allowedPages: [f.r.page] }), false); assert.equal(f.r.homeCheck.state, 'ownership_or_route');
  });
});

test('0.18.15 F9: a Waiting overlay that never clears blocks success even when the viewer is ready at once', async t => {
  const f = await sharedFixture(t, { dialog: OVERLAY(), popupMs: 0 }); let err;
  await assert.rejects(exportBilling(f.r, req('eob-summary'), 'overlay', () => {}, { finalWaitMs: 2000 }), e => (err = e, e.code === 'REPORT_DATE_REVIEW_REQUIRED'));
  assert.deepEqual([err.report_failure.confirmation_reason, err.review_required, err.partial.completed.length, err.process_started], ['processing_timeout', true, 1, true]);
  assert.deepEqual(f.closed[0].answers, []); await f.clean();
});

test('download validation quarantines unverified bytes; no archive row is written for them',async t=>{
  for(const [cfg,code] of [[{fileTitle:'Wrong Report'},'REPORT_MISMATCH'],[{fileDates:'Date Range: 01/01/2020 - 01/31/2020'},'REPORT_MISMATCH'],[{header:'Date Range: 01/01/2020 - 01/31/2020'},'REPORT_MISMATCH'],[{download:'html'},'INVALID_DOWNLOAD'],[{formats:['Unknown']},'UNSUPPORTED_FORMAT']])await t.test(code,async t=>{
    const f=await sharedFixture(t,cfg),{q,store}=queueFor(t,f),job=await q.wait(q.submit(req('eob-summary')).id);
    assert.equal(job.code,code);assert.deepEqual(await readdir(f.dir),cfg.fileTitle||cfg.fileDates||cfg.download?['quarantine']:[]);assert.equal(batchRows(store).length,0);await f.clean();
  });
});

test('r3 selected-set regression also covers viewer format and width multi-selects',async t=>{
  for(const [id,late] of [['FormatOptions',false],['Widths',false],['Widths',true]])await t.test(id+(late?' after change':''),async t=>{
    const f=await sharedFixture(t,{viewerHook:`const e=document.getElementById('${id}');e.multiple=${!late};e.addEventListener('change',()=>{e.multiple=true;e.options[0].selected=true;});`});
    await assert.rejects(exportBilling(f.r,req('eob-summary'),'selected-set'),e=>e.code==='FILTER_MISMATCH');assert.deepEqual(await readdir(f.dir),[]);await f.clean();
  });
});
