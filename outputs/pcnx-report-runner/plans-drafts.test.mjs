import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
// 0.18.45 workstream B: Problem List Reminder and Documents in Draft catalog reports. All data below is invented.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { reports, reportById, publicReports } from './catalog.mjs';
import { newReports, rowColumns, requiredColumns, todayPacific, patientDomainDefinitions } from './catalog-plans-drafts.mjs';
import { validate, headerMatches, provider, ReportError } from './report.mjs';
import { futureDateFields, futureAuthorizationEnd, reportDateConfirmation } from './report-date-confirmation.mjs';
import { dateFields } from './report-dates.mjs';
import { inspectCsv, dateScope } from './csv.mjs';
import { pinFormId, scopeField, SUBMIT_ID as localSubmitId } from './report-plans-drafts.mjs';
import { SUBMIT_ID, discoveryFilters, validReportTitle, titleForms, titleAliases } from './discovery.mjs';
import { expectedFor, EXPECTED } from './discovery-expected.mjs';
import { Store, key } from './store.mjs';
import { ArchiveBridge } from './archive-bridge.mjs';
import { ARCHIVE_DEFERRED_REPORTS } from './archive-scope.mjs';
import { createServer } from './server.mjs';
import { patientDomains } from './source-context.mjs';

const dirs = [];
after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const today = todayPacific();
const plan = (start, end, basis = 'next-review', programs = ['ALL']) => ({ report: 'problem-list-reminder', start_date: start, end_date: end, programs, format: 'csv', date_basis: basis });
const drafts = (start, end = today, programs = ['ALL']) => ({ report: 'documents-in-draft', start_date: start, end_date: end, programs, format: 'csv' });

// Invented Crystal-style CSVs shaped like the guide's documented output fields.
const planCsv = '"Problem List Reminder Report"\r\n"Report Type: Review","Date Range: 11/12/2026 - 12/31/2026"\r\n'
  + '"Program","PATID","Last Name","First Name","Date Created","Problem List Type","Next Review Date","Next Update Date","Primary Counselor"\r\n'
  + '"DIVI 1200 Walnut Ave","00123","Fictional","Ana","9/1/2026","New Plan","11/20/2026","2/1/2027","Counselor, Test"\r\n'
  + '"DIVI 1200 Walnut Ave","00123","Fictional","Ana","10/1/2026","Update","12/15/2026","3/1/2027","Counselor, Test"\r\n'
  + '"DIVI 645 Sunrise Blvd","456","Sample","Bo","8/1/2026","New Plan","","1/5/2027",""\r\n';
const draftCsv = '"Documents Requiring Co_Signature"\r\n"Start Date: 1/1/2026"\r\n'
  + '"Patient Name (ID)","Episode","Form","Program","Form Status","Note Date","Note Type","Provider Name","Reason","Test Type","Discharge Date","Data Entry Date","Data Entry By"\r\n'
  + '"Fictional,Ana (00123)","1","Progress Note","DIVI 1200 Walnut Ave","Draft","10/2/2026","Individual","Staff, One","","","","",""\r\n'
  + '"Sample,Bo (456)","2","Recovery Bridge Housing Discharges","DIVI 645 Sunrise Blvd","Routed for Approval","","","","Other","","10/20/2026","","Staff, Two"\r\n'
  + '"Sample,Bo (456)","2","Drug Testing","DIVI 645 Sunrise Blvd","Routed and Rejected","10/21/2026","","","","Urine","","","Staff, Two"\r\n';

test('catalog: both reports are wired with their own form, basis and flags; earlier reports are unchanged', () => {
  assert.equal(reports.length, 12);
  const p = reportById('problem-list-reminder'), d = reportById('documents-in-draft');
  assert.equal(p.form_id, 'USER_Report100'); assert.equal(p.basis_label, 'Report Type'); assert.deepEqual(p.date_bases, { 'next-review': 'Review', 'next-update': 'Update' });
  assert.equal(p.start, 'Begin Date date'); assert.equal(p.end, 'End Date date'); assert.equal(p.future_dates, true); assert.equal(p.all_blank, true);
  // Workstream J: documents-in-draft follows the live form (discovery job 55372d5c): pinned id and a real end-date control.
  assert.equal(d.form_id, 'USER_Report114'); assert.equal(d.end, 'Enter End Date date'); assert.equal(d.id_in_parens, true); assert.deepEqual(d.formats, ['csv', 'xlsx']);
  const pub = Object.fromEntries(publicReports().map(r => [r.id, r]));
  assert.equal(pub['problem-list-reminder'].future_dates, true); assert.equal('end_date_meaning' in pub['documents-in-draft'], false);
  for (const id of ['census', 'authorization-status', 'progress-note-status']) { assert.equal('future_dates' in pub[id], false); assert.equal('end_date_meaning' in pub[id], false); assert.equal(reportById(id).end, 'End Date date'); }
  for (const r of reports.filter(r => !newReports.some(n => n.id === r.id))) for (const k of ['basis_label', 'future_dates', 'csv_titles', 'id_column', 'heading', 'date_field']) assert.equal(r[k], undefined, `${r.id}.${k}`);
});

test('validate: Problem List accepts future ranges and requires a Report Type basis; drafts end_date is an as-of date', () => {
  const future = plan(addDays(today, 1), addDays(today, 60));
  assert.deepEqual(validate(future), future);
  assert.equal(validate(plan('2026-01-01', '2026-02-01', 'next-update')).date_basis, 'next-update');
  assert.throws(() => validate({ ...future, date_basis: undefined }), e => e.code === 'INVALID_DATE_BASIS');
  assert.throws(() => validate({ ...future, date_basis: 'authorization-end' }), e => e.code === 'INVALID_DATE_BASIS');
  assert.equal(validate(plan(today, today, 'next-review', ['DIVI 645 Sunrise Blvd'])).programs[0], 'DIVI 645 Sunrise Blvd');
  assert.deepEqual(validate(drafts('2026-01-01')), drafts('2026-01-01'));
  assert.throws(() => validate(drafts('2026-01-01', addDays(today, 1))), e => e.code === 'INVALID_DATE');
  assert.throws(() => validate({ ...drafts('2026-01-01'), date_basis: 'next-review' }), e => e.code === 'INVALID_DATE_BASIS');
  // Unchanged elsewhere: a future census end date was and is accepted by validate; only the new as-of rule is report-specific.
  assert.equal(validate({ report: 'census', start_date: '2026-01-01', end_date: addDays(today, 5), programs: ['ALL'] }).end_date, addDays(today, 5));
});

test('header checks: Problem List needs both dates and the basis; drafts needs its start and (workstream J) end date', () => {
  const v = plan('2026-11-12', '2026-12-31');
  assert.equal(headerMatches('Report Type: Review Date Range: 11/12/2026 - 12/31/2026', v), true);
  assert.equal(headerMatches('Report Type: Update Date Range: 11/12/2026 - 12/31/2026', v), false);
  assert.equal(headerMatches('Report Type: Review Date Range: 11/12/2026', v), false);
  assert.equal(headerMatches('Start Date: 1/1/2026 End Date: 11/10/2026', drafts('2026-01-01', '2026-11-10')), true);
  assert.equal(headerMatches('Start Date: 1/1/2026', drafts('2026-01-01', '2026-11-10')), false);
  assert.equal(headerMatches('Start Date: 1/2/2026 End Date: 11/10/2026', drafts('2026-01-01', '2026-11-10')), false);
  // Every other report still needs both dates.
  assert.equal(headerMatches('Date Range: 1/1/2026', { report: 'progress-note-status', start_date: '2026-01-01', end_date: '2026-01-31' }), false);
});

test('future-date prompt: allowed once per future-dated Problem List field; authorization rule and other reports unchanged', () => {
  const p = reportById('problem-list-reminder'), a = reportById('authorization-status'), c = reportById('census');
  const t = '2026-11-11';
  assert.equal(futureDateFields(p, plan('2026-11-12', '2026-12-31'), t), 2);
  assert.equal(futureDateFields(p, plan('2026-11-01', '2026-12-31'), t), 1);
  assert.equal(futureDateFields(p, plan('2026-10-01', '2026-11-11'), t), 0);
  assert.equal(futureDateFields(c, { report: 'census', start_date: '2026-11-12', end_date: '2026-12-31' }, t), 0);
  assert.equal(futureDateFields(a, { report: 'authorization-status', start_date: '2026-11-12', end_date: '2026-12-31', date_basis: 'authorization-end' }, t), 0);
  assert.equal(futureAuthorizationEnd({ report: 'authorization-status', date_basis: 'authorization-end', end_date: '2026-12-31' }, t), true);
  assert.equal(futureAuthorizationEnd({ report: 'problem-list-reminder', date_basis: 'next-review', end_date: '2026-12-31' }, t), false);
  const page = { on() {}, off() {} }, runner = { ctx: {} }, mk = (spec, request) => reportDateConfirmation({ runner, page, spec, request, origin: 'x', dateText: d => d, provider, review: r => new ReportError('REPORT_DATE_REVIEW_REQUIRED', r, 409), today: t });
  assert.equal(mk(p, plan('2026-11-12', '2026-12-31')).eligible, true);
  assert.equal(mk(p, plan('2026-10-01', '2026-11-10')).eligible, false);
  assert.equal(mk(c, { report: 'census', start_date: '2026-11-12', end_date: '2026-12-31', programs: ['ALL'] }).eligible, false);
  assert.equal(mk(a, { report: 'authorization-status', start_date: '2026-11-12', end_date: '2026-12-31', date_basis: 'authorization-start' }).eligible, false);
  assert.equal(mk(a, { report: 'authorization-status', start_date: '2026-11-01', end_date: '2026-12-31', date_basis: 'authorization-end' }).eligible, true);
});

test('date fields: a report without an end-date control types and verifies only its start date', () => {
  // Workstream J: documents-in-draft has an end-date control after all; the spec.end null path stays (invented spec).
  assert.deepEqual(dateFields(reportById('documents-in-draft'), drafts('2026-01-01')).map(f => f[1]), ['Enter Start Date date', 'Enter End Date date']);
  assert.deepEqual(dateFields({ ...reportById('documents-in-draft'), end: null }, drafts('2026-01-01')).map(f => f[0]), ['start_date']);
  assert.deepEqual(dateFields(reportById('problem-list-reminder'), plan('2026-01-01', '2026-02-01')).map(f => f[1]), ['Begin Date date', 'End Date date']);
  assert.deepEqual(dateFields(reportById('census'), { start_date: 'a', end_date: 'b' }).map(f => f[1]), ['Start Date date', 'End Date date']);
});

test('CSV: Problem List PATID rows and basis-specific date scope; Documents in Draft trailing (ID) identifiers', () => {
  const p = reportById('problem-list-reminder'), d = reportById('documents-in-draft');
  const pc = inspectCsv(Buffer.from(planCsv), p);
  assert.equal(pc.records, 3); assert.equal(pc.rows[pc.header][1], 'PATID');
  assert.equal(scopeField(p, plan('a', 'b', 'next-update')), 'Next Update Date');
  assert.deepEqual(dateScope(pc, scopeField(p, plan('2026-11-12', '2026-12-31')), plan('2026-11-12', '2026-12-31')), { field: 'Next Review Date', in_range: 2, before_start: 0, after_end: 0, missing_or_unreadable: 1 });
  const dc = inspectCsv(Buffer.from(draftCsv), d);
  assert.equal(dc.records, 3); assert.equal(dc.rows[dc.header][0], 'Patient Name (ID)');
  for (const t of ['Documents Requiring Co-Signature', 'Documents in Draft and for Co Signature Report']) assert.equal(inspectCsv(Buffer.from(draftCsv.replace('Documents Requiring Co_Signature', t)), d).records, 3);
  assert.throws(() => inspectCsv(Buffer.from(draftCsv.replace('Documents Requiring Co_Signature', 'Progress Note Status Report')), d), /Wrong report/);
  assert.throws(() => inspectCsv(Buffer.from(planCsv.replace('Problem List Reminder Report', 'Census Report')), p), /Wrong report/);
  // Dropping an unidentified detail would make a partial report look complete.
  assert.throws(() => inspectCsv(Buffer.from(draftCsv.replace('(456)","2","Drug', '","2","Drug')), d), /detail row has no verifiable identifier/);
  assert.equal(inspectCsv(Buffer.from('"Documents Requiring Co_Signature"\r\n"No Data Found for Selected Parameters"\r\n'), d).empty, true);
});

async function server() {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-b-')); dirs.push(stateDir);
  const downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const bodies = { 'problem-list-reminder': planCsv, 'documents-in-draft': draftCsv };
  const runner = { status: async () => ({ state: 'ready' }), open: async () => ({ state: 'ready' }), close: async () => {}, shutdownSurface: async () => ({ safe: true, reason: 'home' }),
    run: async (f, id) => {
      const source = bodies[f.report];
      const csv = f.date_basis === 'next-update' ? source.replace('Report Type: Review','Report Type: Update')
        .replace('11/12/2026 - 12/31/2026','11/12/2026 - 03/31/2027') : source;
      const name = `${id}.csv`, records = inspectCsv(Buffer.from(csv), reportById(f.report)).records;
      const result = { name, format: 'csv', records, bytes: Buffer.byteLength(csv), empty: false, programs: f.programs, warnings: [] };
      await writeFile(path.join(downloads, name), csv);
      await writeFile(path.join(downloads, `${name}.json`), JSON.stringify({ ...f, ...result, provider, generated_at: new Date().toISOString() }));
      return result;
    } };
  const app = await createServer({ port: 0, stateDir, downloads, runner });
  const headers = { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' };
  const post = async (url, v) => { const r = await fetch(app.base + url, { method: 'POST', headers, body: JSON.stringify(v) }); return { status: r.status, data: await r.json() }; };
  const get = async url => (await fetch(app.base + url, { headers })).json();
  return { app, post, get };
}

test('pipeline: refresh -> ingest derived columns -> query routes -> job rows -> patient domains -> source set', async () => {
  const s = await server();
  try {
    const pv = plan('2026-11-12', '2026-12-31');
    const { data: j } = await s.post('/api/data/refresh', { ...pv, max_age_minutes: 0 });
    assert.equal((await s.app.queue.wait(j.id)).state, 'complete');
    const { data: q } = await s.post('/api/data/plan-reviews', {});
    assert.equal(q.records, 3); assert.equal(q.unique_clients, 2); assert.equal(q.snapshot.report, 'problem-list-reminder');
    const derived = s.app.store.db.prepare('SELECT patid,site,status,loc,end_date FROM rows WHERE batch=? ORDER BY seq').all(j.id);
    assert.deepEqual(derived.map(r => ({ ...r })), [
      { patid: '00123', site: 'DIVI 1200 Walnut Ave', status: 'New Plan', loc: '', end_date: '2026-11-20' },
      { patid: '00123', site: 'DIVI 1200 Walnut Ave', status: 'Update', loc: '', end_date: '2026-12-15' },
      { patid: '456', site: 'DIVI 645 Sunrise Blvd', status: 'New Plan', loc: '', end_date: null }]);
    assert.equal((await s.post('/api/data/plan-reviews', { end_from: '2026-11-01', end_to: '2026-11-30' })).data.records, 1);
    assert.equal((await s.post('/api/data/plan-reviews', { status: 'update' })).data.records, 1);
    assert.equal((await s.post('/api/data/census', { end_from: '2026-11-01' })).data.code, 'INVALID_QUERY');
    // next-update basis derives end_date from Next Update Date.
    const { data: ju } = await s.post('/api/data/refresh', { ...plan('2026-11-12', '2027-03-31', 'next-update'), max_age_minutes: 0 });
    assert.equal((await s.app.queue.wait(ju.id)).state, 'complete');
    assert.deepEqual(s.app.store.db.prepare('SELECT end_date FROM rows WHERE batch=? ORDER BY seq').all(ju.id).map(r => r.end_date), ['2027-02-01', '2027-03-01', '2027-01-05']);

    const { data: jd } = await s.post('/api/data/refresh', { ...drafts('2026-01-01'), max_age_minutes: 0 });
    assert.equal((await s.app.queue.wait(jd.id)).state, 'complete');
    const dr = s.app.store.db.prepare('SELECT patid,status,end_date FROM rows WHERE batch=? ORDER BY seq').all(jd.id).map(r => ({ ...r }));
    assert.deepEqual(dr, [{ patid: '00123', status: 'Draft', end_date: '2026-10-02' }, { patid: '456', status: 'Routed for Approval', end_date: '2026-10-20' }, { patid: '456', status: 'Routed and Rejected', end_date: '2026-10-21' }]);
    assert.equal((await s.post('/api/data/draft-documents', { patid: '456' })).data.records, 2);
    assert.equal((await s.post('/api/data/draft-documents', { patid: '123' })).data.records, 0); // leading zeros are significant
    // pcnx_job(output=rows) path: paged rows of the pinned job.
    const page = await s.get(`/api/jobs/${jd.id}/data?limit=2&offset=0`);
    assert.equal(page.rows.length, 2); assert.equal(page.next_offset, 2);
    assert.equal((await s.get(`/api/jobs/${jd.id}/data?limit=2&offset=2`)).rows.length, 1);
    // Per-patient domains.
    const pd = (await s.post('/api/patient/data', { patid: '00123', domain: 'plan-reviews', date_field: 'next_review_date', date_from: '2026-12-01' })).data;
    assert.equal(pd.state, 'available'); assert.equal(pd.records, 1); assert.equal(pd.field_map.next_update_date, 'Next Update Date');
    assert.equal(pd.snapshot.id, ju.id); // latest ALL-sites snapshot by insertion order, whatever its basis
    const dd = (await s.post('/api/patient/data', { patid: '456', domain: 'draft-documents', status: 'Routed and Rejected' })).data;
    assert.equal(dd.records, 1); assert.equal(dd.field_map.form, 'Form'); assert.equal(dd.field_map.discharge_date, 'Discharge Date');
    const ov = (await s.post('/api/patient/overview', { patid: '456', domains: ['plan-reviews', 'draft-documents'] })).data;
    assert.ok(ov && !ov.code, JSON.stringify(ov).slice(0, 300));
    const co = (await s.post('/api/patient/cohort', { patids: ['00123', '456'], domains: ['plan-reviews', 'draft-documents'], rows_per_domain: 1 })).data;
    assert.ok(co && !co.code, JSON.stringify(co).slice(0, 300));
    const ids = (await s.post('/api/patient/ids', { patids: ['123'], domains: ['draft-documents'] })).data;
    assert.ok(ids && !ids.code, JSON.stringify(ids).slice(0, 300));
    // Source set / readiness see the saved snapshots.
    const ss = (await s.post('/api/data/source-set', { requests: [pv, drafts('2026-01-01')].map(({ format, ...r }) => r), max_age_minutes: 60 })).data;
    assert.ok(!ss.code, JSON.stringify(ss).slice(0, 300));
    const rd = (await s.post('/api/data/readiness', { requests: [pv].map(({ format, ...r }) => r), max_age_minutes: 60 })).data;
    assert.ok(!rd.code, JSON.stringify(rd).slice(0, 300));
    const listed = (await s.get('/api/reports'));
    assert.ok(JSON.stringify(listed).includes('problem-list-reminder') && JSON.stringify(listed).includes('documents-in-draft'));
  } finally { await s.app.close(); }
});

test('ingest refuses a changed source header instead of guessing columns', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-b-')); dirs.push(dir);
  const s = new Store(path.join(dir, 'r.sqlite'));
  try {
    const f = plan('2026-11-12', '2026-12-31'), csv = planCsv.replace('"Next Update Date"', '"Next Update"'), name = 'x.csv';
    await writeFile(path.join(dir, name), csv);
    await writeFile(path.join(dir, `${name}.json`), JSON.stringify({ ...f, provider, records: 3, generated_at: new Date().toISOString() }));
    await assert.rejects(s.ingest({ id: 'j1', filters: f, state: 'running', result: { name, records: 3 } }, dir), e => e.code === 'IMPORT_INVALID');
    assert.deepEqual(requiredColumns['documents-in-draft'], ['Patient Name (ID)', 'Form', 'Program', 'Form Status']);
    assert.deepEqual(rowColumns['problem-list-reminder'].end_date({ date_basis: 'next-update' }), ['Next Update Date']);
  } finally { s.close(); }
});

test('patient domains are registered without changing the earlier ones', () => {
  assert.deepEqual(patientDomains.slice(-2), ['plan-reviews', 'draft-documents']);
  assert.equal(patientDomains.length, 12);
  assert.equal(patientDomainDefinitions['plan-reviews'].report, 'problem-list-reminder');
});

test('pinFormId pins only a single, well-formed Process control', async () => {
  const page = ids => ({ locator: () => ({ first: () => ({ waitFor: async () => { if (!ids.length) throw new Error('timeout'); }, getAttribute: async () => ids[0] }), count: async () => ids.length }) });
  assert.equal(await pinFormId(page(['nxSubmitButton_USER_Report123'])), 'USER_Report123');
  assert.equal(await pinFormId(page(['nxSubmitButton_[MSO]USER_Report86'])), '[MSO]USER_Report86');
  for (const ids of [[], ['nxSubmitButton_USER_Report1', 'nxSubmitButton_USER_Report2'], ['nxSubmitButton_x"]'], ['other']])
    await assert.rejects(pinFormId(page(ids), { timeout: 1 }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.equal(localSubmitId.source, SUBMIT_ID.source);
});

test('discovery: underscore titles are accepted and the two forms have expected labels', () => {
  assert.equal(validReportTitle('Documents Requiring Co_Signature'), true);
  assert.equal(validReportTitle('Bad;Title'), false);
  assert.deepEqual(discoveryFilters({ title: 'Documents Requiring Co_Signature', diagnose_labels: true }), { report: 'report-discovery', target: 'title', title: 'Documents Requiring Co_Signature', programs: ['ALL'], format: 'json', diagnose_labels: true });
  assert.deepEqual(Object.values(titleForms), ['Problem List Reminder Report', 'Documents in Draft and for Co Signature']); // workstream J: live title
  assert.equal(titleAliases['Documents in Draft and for Co_signature'], 'documents-in-draft');
  assert.equal(titleAliases['Documents Requiring Co_Signature'], 'documents-in-draft');
  assert.equal(validReportTitle('Documents in Draft and for Co_signature'), true);
  const pl = expectedFor('problem-list-reminder');
  for (const p of ['report type', 'begin date', 'end date', 'counselor', 'provider(s)', 'program(s)']) assert.ok(pl.phrases.includes(p), p);
  assert.ok(expectedFor('documents-in-draft').phrases.includes('document routing status'));
  assert.ok(EXPECTED['documents-in-draft'].find(g => g.name === 'Document Routing Status').policy.includes('Routed for Approval'));
});

async function bridgeFixture(t, deferred) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-b-archive-')), file = path.join(dir, 'worker.mjs'), seen = path.join(dir, 'seen.txt');
  await writeFile(file, `import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
    console.log(JSON.stringify({state:'ready',protocol:1}));
    for await(const l of createInterface({input:process.stdin})){const r=JSON.parse(l);appendFileSync(${JSON.stringify(seen)},r.snapshot_id+'\\n');console.log(JSON.stringify({snapshot_id:r.snapshot_id,state:'published',added_captures:1,new_rows:0,errors:0}));}`);
  const s = new Store(path.join(dir, 'reports.sqlite'));
  let b;
  t.after(async () => { await b?.close(); s.close(); await rm(dir, { recursive: true, force: true }); });
  const opts = { launch: () => spawn(process.execPath, [file], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), retryMs: 10, ...(deferred ? { deferred } : {}) };
  return { s, start: o => b = new ArchiveBridge(s, {}, { ...opts, ...o }), stop: async () => b.close(), seen: async () => (await import('node:fs')).existsSync(seen) ? (await import('node:fs')).readFileSync(seen, 'utf8').trim().split('\n') : [] };
}
function capture(s, id, filters) {
  const at = new Date().toISOString(), b = { id, report: filters.report, filters, generated_at: at, records: 0 };
  const result=verifiedCatalogScopeFixture(b);
  s.db.prepare('INSERT INTO batches VALUES(?,?,?,?,?)').run(id, filters.report, key(filters), at, JSON.stringify(b));
  s.save({ id, filters, state: 'complete', result }); s.onCapture?.(id);
}
async function until(fn) { for (let i = 0; i < 400; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 15)); } assert.fail('Receipt did not settle'); }

test('archive: new-report captures are deferred (never sent to internal-db); other captures publish; removal releases them', async t => {
  assert.deepEqual(ARCHIVE_DEFERRED_REPORTS, ['problem-list-reminder', 'documents-in-draft']);
  const x = await bridgeFixture(t);
  capture(x.s, 'plan-before', plan('2026-11-12', '2026-12-31'));
  const b = x.start();
  capture(x.s, 'census-1', { report: 'census', start_date: '2000-01-01', end_date: '2026-11-11', programs: ['ALL'], format: 'csv' });
  capture(x.s, 'drafts-1', drafts('2026-01-01'));
  await until(() => b.receipt('census-1')?.state === 'published');
  await until(() => b.receipt('drafts-1')?.state === 'deferred');
  assert.equal(b.receipt('plan-before').state, 'deferred');
  assert.deepEqual(b.receipt('drafts-1').result, { state: 'deferred', reason: 'report_not_supported_by_internal_db' });
  assert.deepEqual(await x.seen(), ['census-1']);
  assert.equal(b.status().counts.deferred, 2); assert.equal(b.status().counts.held, undefined);
  await x.stop();
  // Reversal: a bridge whose deferred list no longer names the reports publishes the earlier captures.
  const next = x.start({ deferred: [] });
  await until(() => next.receipt('plan-before')?.state === 'published' && next.receipt('drafts-1')?.state === 'published');
  assert.deepEqual((await x.seen()).sort(), ['census-1', 'drafts-1', 'plan-before']);
});
