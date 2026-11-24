import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { validate, selectedMatches, verifyFile, headerMatches, programs, ReportError } from './report.mjs';
import { createServer } from './server.mjs';
import { Vault } from './vault.mjs';
import { credentialOrigin } from './auth.mjs';
import { parseCsv, inspectCsv, dateScope } from './csv.mjs';
import { reports, reportById } from './catalog.mjs';

const good = { report: 'progress-note-status', start_date: '2026-09-01', end_date: '2026-09-21', programs: ['ALL'], format: 'xlsx' };
const tempDirs = [];
after(() => Promise.all(tempDirs.map(d => rm(d, { recursive: true, force: true }))));
const tempDir = async prefix => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-test-' + prefix)); tempDirs.push(d); return d; };
test('stored credentials are only sent to the exact Microsoft HTTPS login origin', () => {
  assert.equal(credentialOrigin('https://login.microsoftonline.com/tenant/oauth2/authorize'), true);
  for (const url of ['http://login.microsoftonline.com', 'https://login.microsoftonline.com.example.com', 'https://example.com/?next=https://login.microsoftonline.com', 'not-a-url'])
    assert.equal(credentialOrigin(url), false);
});
test('Windows vault encrypts and restores data without writing plaintext', { skip: process.platform !== 'win32' }, async () => {
  const dir = await tempDir('vault-');
  const v = new Vault(path.join(dir, 'private'));
  const data = { username: 'fictional-test@example.com', password: 'synthetic-only-no-real-credential' };
  await v.save('test', data);
  const bytes = await (await import('node:fs/promises')).readFile(v.file('test'));
  assert.equal(bytes.includes(Buffer.from(data.password)), false);
  assert.deepEqual(await v.load('test'), data);
});
test('date, program and report validation prevents silently broadened exports', () => {
  assert.deepEqual(validate(good), good);
  assert.deepEqual(validate({ ...good, programs: [programs[3]] }).programs, [programs[3]]);
  for (const bad of [null, [], { ...good, start_date: '2026-02-30' }, { ...good, start_date: '2026-10-01' },
    { ...good, start_date: '2000-01-01' }, { ...good, programs: [] }, { ...good, programs: ['ALL', programs[0]] },
    { ...good, programs: ['DIVI wrong site'] }, { ...good, programs: [programs[0], programs[0]] },
    { ...good, format: 'pdf' }, { ...good, report: 'unknown' }, { ...good, patient: '123' }]) assert.throws(() => validate(bad));
  assert.ok(selectedMatches(['B', 'A'], ['A', 'B']));
  assert.equal(selectedMatches(['A', 'B'], ['A']), false);
  assert.equal(selectedMatches(['A'], ['A', 'B']), false);
});

test('report-specific date bases are explicit and census supports early admissions', () => {
  for (const r of reports) {
    const input = { ...good, report: r.id, format: 'csv', ...(r.date_bases ? { date_basis: Object.keys(r.date_bases)[0] } : {}) };
    assert.equal(validate(input).report, r.id);
  }
  assert.equal(validate({ ...good, format: undefined }).format, 'csv');
  assert.equal(validate({ ...good, report: 'census', start_date: '2000-01-01' }).start_date, '2000-01-01');
  assert.throws(() => validate({ ...good, report: 'authorization-status' }));
  assert.throws(() => validate({ ...good, report: 'authorization-status', date_basis: 'Date of Service' }));
  assert.throws(() => validate({ ...good, date_basis: 'authorization-end' }));
});

test('CSV validation preserves quoted commas, newlines, quotes and identifier zeros', () => {
  const text = '\uFEFF"PROGRESS NOTE STATUS REPORT"\r\n"PATID","Program","Note"\r\n"00123","Site, A","First line\r\nSecond ""quoted"" line"\r\n';
  const parsed = inspectCsv(Buffer.from(text), reportById('progress-note-status'));
  assert.equal(parsed.header, 1);
  assert.deepEqual(parsed.rows[2], ['00123', 'Site, A', 'First line\r\nSecond "quoted" line']);
  assert.throws(() => parseCsv('"unterminated'));
  assert.throws(() => inspectCsv(Buffer.from('<html>Login</html>'), reportById('census')));
  assert.throws(() => inspectCsv(Buffer.from(text), reportById('census')));
  assert.equal(inspectCsv(Buffer.from('"Census Report"\r\n"No Data Found for Selected Parameters"'), reportById('census')).empty, true);
});

test('source header verification handles report layouts and rejects the wrong authorization basis', () => {
  assert.equal(headerMatches('Provider\u00a0Site\u00a0Admission\u00a0Dates: 09/01/2026 to 9/21/2026', { ...good, report: 'census' }), true);
  assert.equal(headerMatches('Parameters Selected: PATID , 9/1/2026 to 9/21/2026', { ...good, report: 'discharge-reason' }), true);
  const v = { ...good, report: 'authorization-status', date_basis: 'authorization-end' };
  assert.equal(headerMatches('Date Selector: End Date of Auth, Date Range: 09/01/2026 to 9/21/2026', v), true);
  assert.equal(headerMatches('Date Selector: Begin Date of Auth, Date Range: 9/1/2026 to 9/21/2026', v), false);
  assert.equal(headerMatches('Date Range: 9/2/2026 to 9/21/2026', good), false);
});

test('census scope check retains and counts older admissions returned by PCNX', () => {
  const csv = inspectCsv(Buffer.from('"Census Report"\r\n"Patient ID","Program","Site Admission Date"\r\n"00123","Site A","7/1/2024"\r\n"00456","Site A","9/2/2026"\r\n"00789","Site A",""'), reportById('census'));
  assert.deepEqual(dateScope(csv, 'Site Admission Date', good), { field: 'Site Admission Date', in_range: 1, before_start: 1, after_end: 0, missing_or_unreadable: 1 });
  assert.equal(csv.records, 3);
  assert.equal(csv.dataRows[0][0], '00123');
});
test('a login/error page cannot be treated as an Excel download', async () => {
  const dir = await tempDir('invalid-download-');
  const file = path.join(dir, 'error.xlsx');
  await writeFile(file, `<html>${'Login required. '.repeat(30)}</html>`);
  await assert.rejects(verifyFile(file), e => e.code === 'INVALID_DOWNLOAD');
  await writeFile(file, 'PK');
  await assert.rejects(verifyFile(file), e => e.code === 'INVALID_DOWNLOAD');
});
test('local API enforces token/origin checks, validates requests and serializes jobs', async () => {
  let release;
  const runner = { status: async () => ({ state: 'ready' }), open: async () => ({ state: 'ready' }), close: async () => {},
    run: async () => { await new Promise(r => { release = r; }); throw new ReportError('DOWNLOAD_FAILED', 'Download blocked.', 502); } };
  const app = await createServer({ port: 0, runner, stateDir: await tempDir('api-test-') });
  const headers = { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' };
  const post = body => fetch(`${app.base}/api/reports/export`, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    assert.equal((await (await fetch(app.base)).text()).includes(app.token), false);
    assert.equal((await fetch(`${app.base}/api/status`)).status, 401);
    assert.equal((await fetch(`${app.base}/api/status`, { headers: { ...headers, Origin: 'https://example.com' } })).status, 403);
    const foreignHost = await new Promise((resolve, reject) => {
      http.get(`${app.base}/api/status`, { headers: { ...headers, Host: 'example.com' } }, r => { r.resume(); resolve(r.statusCode); }).on('error', reject);
    });
    assert.equal(foreignHost, 403);
    assert.equal((await post({ ...good, programs: ['Unknown'] })).status, 400);
    const responses = await Promise.all([post(good), post(good)]);
    assert.deepEqual(responses.map(r => r.status).sort(), [202, 202]);
    const [job, duplicate] = await Promise.all(responses.map(r => r.json()));
    assert.equal(job.id,duplicate.id);
    assert.equal((await fetch(`${app.base}/api/jobs/${job.id}/download`, { headers })).status, 409);
    release();
    await new Promise(r => setImmediate(r));
    const status = await (await fetch(`${app.base}/api/jobs/${job.id}`, { headers })).json();
    assert.equal(status.state, 'failed');
    assert.equal(status.code, 'DOWNLOAD_FAILED');
    assert.equal(status.download_url, undefined);
    assert.equal((await fetch(`${app.base}/api/jobs/${job.id}/download`, { headers })).status, 409);
  } finally { release?.(); await app.close(); }
});
test('unsigned requests wait durably for sign-in without running an export', async () => {
  let called = false;
  const app = await createServer({ port: 0, stateDir: await tempDir('login-test-'),
    runner: { status: async () => ({ state: 'sign_in_required' }), close: async () => {}, run: async () => { called = true; } } });
  try {
    const r = await fetch(`${app.base}/api/reports/export`, { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(good) });
    assert.equal(r.status, 202);
    const j = await r.json();
    const state = await app.queue.wait(j.id);
    assert.equal(state.state,'waiting_sign_in'); assert.equal(called, false);
  } finally { await app.close(); }
});
test('saved-login mode lets a report job establish its own connection', async () => {
  let called = false;
  const app = await createServer({ port: 0, stateDir: await tempDir('auto-login-test-'),
    runner: { status: async () => ({ state: 'closed' }), canAutoSignIn: async () => true, close: async () => {},
      run: async () => { called = true; throw new ReportError('SIGN_IN_REQUIRED', 'MFA required.', 409); } } });
  try {
    const r = await fetch(`${app.base}/api/reports/export`, { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(good) });
    assert.equal(r.status, 202); assert.equal(called, true);
    const job = await r.json();
    const state = await (await fetch(`${app.base}/api/jobs/${job.id}`, { headers: { 'X-PCNX-Token': app.token } })).json();
    assert.equal(state.state, 'waiting_sign_in'); assert.equal(state.code, 'SIGN_IN_REQUIRED');
    assert.equal(state.download_url, undefined);
  } finally { await app.close(); }
});

test('direct downloads return JSON errors, never an Excel attachment, when verification is required', async () => {
  const app = await createServer({ port: 0, stateDir: await tempDir('direct-test-'),
    runner: { status: async () => ({ state: 'closed' }), canAutoSignIn: async () => true, close: async () => {},
      run: async () => { throw new ReportError('SIGN_IN_REQUIRED', 'Run Connect-PCNX.ps1.', 409); } } });
  try {
    const r = await fetch(`${app.base}/api/reports/download`, { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(good) });
    assert.equal(r.status, 409);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal(r.headers.get('content-disposition'), null);
    assert.equal((await r.json()).code, 'SIGN_IN_REQUIRED');
  } finally { await app.close(); }
});

test('eligibility export is agency-wide and preserves patient-episode identifiers', async () => {
  const f={report:'county-aid-code',start_date:'2026-01-01',end_date:'2026-07-31',programs:['ALL'],format:'csv'};
  assert.equal(validate(f).report,f.report);
  assert.throws(()=>validate({...f,programs:[programs[0]]}),/agency-wide/);
  const csv='"Parameters Selected: PATID: N/A, Provider: DIVINE HEALTHCARE SERVICES, INC., From: 1/1/2026 to 7/31/2026"\r\n"Patid-Ep","271 Posted Date","Eligibility Period","Eligibilty Info"\r\n"00123-1","1/2/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n"00123-2","1/3/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n"00456-1","1/4/2026","01/01/2026 - 01/31/2026","Inactive"\r\n';
  const spec=reportById(f.report),parsed=inspectCsv(Buffer.from(csv),spec);
  assert.equal(parsed.records,3);assert.equal(parsed.dataRows[0][0],'00123-1');
  assert.throws(()=>inspectCsv(Buffer.from(csv.replace('Eligibility Period','Unknown')),spec));
  const {Store}=await import('./store.mjs');const {provider}=await import('./report.mjs');
  const {catalogProofFor,jobAttempt,publishCatalog,stageCatalog}=await import('./catalog-evidence.mjs');
  const dir=await tempDir('eligibility-'),file=path.join(dir,'source.csv');
  const store=new Store(path.join(dir,'test.sqlite'));
  try {
    const result={name:'source.csv',records:3,format:'csv',patient_scope:{viewer:'all',attachment:'all'},patient_scope_proof:catalogProofFor(f.report)};
    const job={id:'synthetic-eligibility',filters:f,result,attempts:1,last_started_at:new Date().toISOString()};
    const data=await stageCatalog(file,Buffer.from(csv));
    await publishCatalog(file,data,{...f,...result,provider,generated_at:new Date().toISOString()},
      {id:job.id,attempt:jobAttempt(job),filters:f,result,proof:catalogProofFor(f.report)});
    await store.ingest(job,dir);
    const q=store.query(f.report,{patid:'00123'});
    assert.equal(q.records,2);assert.equal(q.unique_clients,1);assert.equal(q.snapshot.unique_clients,2);
    assert.equal(store.query(f.report,{status:'Active Coverage'}).records,2);
    assert.equal(q.rows[0]['Patid-Ep'],'00123-1');
  } finally {store.close();}
});

test('financial audit preserves prior values and actions, extracts exact IDs, and rejects damaged records',async()=>{
  const f={report:'financial-eligibility-change',start_date:'2026-01-01',end_date:'2026-09-25',programs:['ALL'],format:'csv'},spec=reportById(f.report);
  assert.equal(validate(f).report,f.report);assert.throws(()=>validate({...f,programs:[programs[0]]}),/agency-wide/);
  const h=['Client','Audit Value','Date of Change','Episode Number','Guarantor','Guarantor Plan','Plan Level Start Date','Plan Level End Date','Coverage Effective Date','Coverage Expiration Date'];
  const rr=[['Fictional, A (00123)','Add','1/2/2026','1','Test','Medi-Cal','1/1/2000','','7/1/2017',''],['Fictional, A (00123)','Review','8/1/2026','1','Test','Medi-Cal','1/1/2000','','7/1/2017',''],['Fictional, A (00123)','Edit','8/1/2026','1','Test','Medi-Cal','1/1/2000','','7/1/2017','7/31/2026'],['Fictional, B (00456)','Delete','9/1/2026','2','Test','Medi-Cal','1/1/2000','','7/1/2017','']];
  const csv=[[spec.form],h,...rr].map(r=>r.map(v=>'"'+v.replaceAll('"','""')+'"').join(',')).join('\r\n');
  assert.equal(inspectCsv(Buffer.from(csv),spec).records,4);
  assert.throws(()=>inspectCsv(Buffer.from(csv.replace('Fictional, A (00123)','Fictional, A (?)')),spec));
  assert.throws(()=>inspectCsv(Buffer.from(csv+'\r\n"Fictional, C (00789)","Add"'),spec));
  const {Store}=await import('./store.mjs'),{provider}=await import('./report.mjs');
  const dir=await tempDir('financial-history-'),file=path.join(dir,'source.csv'),db=path.join(dir,'test.sqlite');let store=new Store(db);
  try {
    await writeFile(file,csv);await writeFile(file+'.json',JSON.stringify({...f,records:4,provider,generated_at:new Date().toISOString(),programs:['ALL']}));
    await store.ingest({id:'synthetic-financial-history',filters:f,result:{name:'source.csv',records:4,format:'csv'}},dir);
    store.close();store=new Store(db);const q=store.query(f.report,{patid:'00123'});
    assert.equal(q.records,3);assert.equal(q.unique_clients,1);assert.equal(q.snapshot.unique_clients,2);
    assert.deepEqual(q.rows.map(r=>r['Audit Value']),['Add','Review','Edit']);assert.equal(store.query(f.report,{status:'Delete'}).records,1);
    assert.deepEqual(q.rows,rr.slice(0,3).map(r=>Object.fromEntries(h.map((k,i)=>[k,r[i]]))));
  }finally{store.close();}
});

test('Provider Services explicit zero total is accepted, but missing or contradictory totals are not',async()=>{
  const f={report:'provider-services-submitted',start_date:'2026-01-01',end_date:'2026-01-31',programs:['ALL'],format:'csv'},spec=reportById(f.report);
  const csv='"Provider Services Detail Report","Batch Status: Open"\r\n"Client ID","Date of Service","Date Billed","CPT Code","Voided?"\r\n,,,,"No"\r\n"Totals:","Services: 0"\r\n';
  assert.equal(inspectCsv(Buffer.from(csv),spec).empty_marker,'Services: 0');
  assert.equal(inspectCsv(Buffer.from(csv),spec).source_batch_status,'open');assert.throws(()=>inspectCsv(Buffer.from(csv.replace('Batch Status: Open','Batch Status: Closed')),spec));
  assert.throws(()=>inspectCsv(Buffer.from(csv.replace(',,,,"No"','"00123",,,,"No"')),spec));
  const {Store}=await import('./store.mjs'),{provider}=await import('./report.mjs');const dir=await tempDir('zero-services-'),file=path.join(dir,'source.csv'),store=new Store(path.join(dir,'test.sqlite'));
  try{
    await writeFile(file,csv);await writeFile(file+'.json',JSON.stringify({...f,records:0,provider,generated_at:new Date().toISOString(),programs:['ALL']}));
    const job={id:'synthetic-zero-services',filters:f,result:{name:'source.csv',records:0,format:'csv'}};await store.ingest(job,dir);assert.equal(store.query(f.report).records,0);
    await writeFile(file,csv.replace('"Totals:","Services: 0"','"Totals:","Services:"'));await assert.rejects(store.ingest({...job,id:'bad-zero'},dir),e=>e.code==='IMPORT_INVALID');
    assert.equal(store.query(f.report).snapshot.id,job.id);
  }finally{store.close();}
});
