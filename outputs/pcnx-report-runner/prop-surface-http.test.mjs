// Bug-history property tests, area SURFACE: the local HTTP service (server.mjs). In-process servers on port 0 with a fake
// runner and temporary state folders; never the real service, its port, its state folder or its configuration. Starting a
// server starts the lease PowerShell helper (the vault is the in-memory test-vault.mjs), so run this file through the limiter (CONTEXT.md rule 4).
// Token, Host and Origin checks are INV-SURFACE-35..37 (proof-surface-http); not repeated here.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, writeFile, rm, readFile, readdir} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {crc32} from 'node:zlib';
import path from 'node:path';
import {fc} from './prop.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import {closeVaultWorkers} from './vault.mjs';
import {BillingKernel} from './billing-kernel.mjs';
import {currentAutoReconnect} from './auto-reconnect.mjs';
import {provider, programs, Runner, origin, dateText, readExport} from './report.mjs';
import {reportById} from './catalog.mjs';

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const roots = [];
const fresh = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-prop-surface-http-')); roots.push(d); const dl = path.join(d, 'downloads'); await mkdir(dl); return {stateDir: d, downloads: dl}; };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return {promise, resolve, reject}; };
const PROBE_MS = 300;
const ctl = {runs: 0, connects: 0, statusCalls: 0, status: null};
// createServer attaches its lease, guard and state folder to the runner, so every server gets its own runner object.
const makeRunner = () => ({
  status: async () => { ctl.statusCalls++; return ctl.status ? ctl.status() : {state: 'ready'}; },
  reportReviewStatus: async () => ({state: 'review_surface_ok'}),
  close: async () => {},
  reportReviewResolved: async () => true,
  shutdownSurface: async () => ({safe: false, reason: 'prop_surface_unsafe'}),
  connect: async () => { ctl.connects++; return {state: 'ready'}; },
  run: async (fl, id) => { ctl.runs++; throw Object.assign(new Error('no exports in property tests'), {code: 'EXPORT_FAILED'}); },
});
// The real lease kernel, wrapped so the test can see when the lease is released.
const events = [];
const kernel = () => { const k = new BillingKernel(), lease = k.lease.bind(k); k.lease = async dir => { const l = await lease(dir); const release = l.release; return {...l, release: async (...a) => { const r = await release(...a); events.push({event: 'lease_released', dir}); return r; }}; }; return k; };
const options = extra => ({port: 0, runner: makeRunner(), alertWebhook: '', autoRecoverPollMs: 600000, autoRecoverDelays: [600000], shutdownGraceMs: 2000, shutdownAbortMs: 2000, statusProbeMs: PROBE_MS, ownershipKernel: kernel(), ...extra});
const main = await fresh();
const app = await createServer(options(main));
let mainClosed = false;
after(async () => { if (!mainClosed) await app.close().catch(() => {}); closeVaultWorkers(); await Promise.all(roots.map(d => rm(d, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}))); });
const port = app.server.address().port, host = `127.0.0.1:${port}`;

function raw({method = 'GET', url, headers = {}, body}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: url, headers: {host, 'x-pcnx-token': app.token, ...headers, ...(body !== undefined ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)} : {})}}, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject); if (body !== undefined) req.write(body); req.end();
  });
}
const api = (method, url, body) => raw({method, url, body: body === undefined ? undefined : JSON.stringify(body)});
const json = r => { try { return JSON.parse(r.text); } catch { return null; } };
const jobCount = () => app.store.stmt('SELECT COUNT(*) n FROM jobs').get().n;
// Sends a request whose body arrives in pieces (separate TCP writes with pauses); between(i) runs before piece i (i >= 1).
function chunked(url, pieces, between = async () => {}) {
  return new Promise((resolve, reject) => {
    const total = pieces.reduce((n, p) => n + p.length, 0);
    const req = http.request({host: '127.0.0.1', port, method: 'POST', path: url, headers: {host, 'x-pcnx-token': app.token, 'content-type': 'application/json', 'content-length': total}}, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({status: res.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.on('socket', sock => sock.setNoDelay(true));
    req.flushHeaders();
    (async () => { for (let i = 0; i < pieces.length; i++) { await new Promise(r => setTimeout(r, 15)); if (i) await between(i); req.write(pieces[i]); } req.end(); })().catch(reject);
  });
}
const RUNS = (n, cap = n) => Math.min(cap, Number(process.env.PCNX_PROP_RUNS ?? n));

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-236. An unrelated browser review hold was described to staff as a report date warning. For every review-hold code
// and report: /api/status mentions a report date iff the hold is REPORT_DATE_REVIEW_REQUIRED, and the hold's next step never
// does for any other code.
const holdCodes = fc.oneof(fc.constantFrom('REPORT_DATE_REVIEW_REQUIRED', 'INTERRUPTED', 'BILLING_SESSION_CLOSE_FAILED', 'SESSION_REUSE_CLEANUP_UNVERIFIED', 'WORKER_REVIEW_REQUIRED', 'DIALOG_OPEN', 'SIGN_IN_REQUIRED', 'REPORT_REVIEW_REQUIRED'), fc.stringMatching(/^[A-Z][A-Z_]{2,20}$/));
const clearHold = () => { app.store.queueReview(false); app.queue.paused = false; app.queue.pauseReason = null; };
test('B-DOC-236 | status describes a report date warning only for a report-date hold; every other review hold is described as browser review', async () => {
  await fc.assert(fc.asyncProperty(holdCodes, fc.constantFrom('census', 'authorization-status', 'patient-documents', null), async (code, report) => {
    app.queue.startHold('report_review', {code, job: {id: null, filters: {report}}});
    try {
      const s = json(await api('GET', '/api/status'));
      assert.equal(s.state, 'report_review_required');
      assert.equal(s.hold.code, code);
      assert.equal(/report date/i.test(s.message), code === 'REPORT_DATE_REVIEW_REQUIRED', `${code}: ${s.message}`);
      if (code !== 'REPORT_DATE_REVIEW_REQUIRED') assert.ok(!/report date/i.test(s.hold.next_step), s.hold.next_step);
    } finally { clearHold(); }
  }), {numRuns: RUNS(40), examples: [['INTERRUPTED', 'census'], ['REPORT_DATE_REVIEW_REQUIRED', 'census']]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-237. A UTF-8 character split across request chunks was decoded as replacement characters. For every query value
// (any Unicode, multibyte and astral characters included) and every partition of the JSON body's bytes into 1-5 pieces
// (cuts inside code points included), the service reads exactly the value sent.
test('B-DOC-237 | a request body split anywhere, including inside a multibyte character, is decoded to exactly the value sent', async () => {
  const value = fc.oneof(fc.string({unit: 'binary', minLength: 1, maxLength: 24}), fc.constantFrom('é', '名前', '🙂', 'Ünïcødé 名前 🙂', 'a\u00e9\u4e2d\ud83d\ude00z')).filter(s => s.trim().length > 0);
  await fc.assert(fc.asyncProperty(value, fc.uniqueArray(fc.nat(), {maxLength: 4}), async (site, cuts) => {
    const body = Buffer.from(JSON.stringify({patid: '000999', domain: 'admissions', site}));
    const at = [...new Set(cuts.map(c => 1 + (c % Math.max(1, body.length - 1))))].sort((a, b) => a - b);
    const pieces = [0, ...at].map((a, i, xs) => body.subarray(a, xs[i + 1] ?? body.length)).filter(p => p.length);
    const r = await chunked('/api/patient/data', pieces);
    assert.equal(r.status, 200, r.text);
    assert.equal(JSON.parse(r.text).filters.site, site);
  }), {numRuns: RUNS(30), examples: [['é', [9 + 37]], ['🙂', [40, 41, 42]]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-241. A body that finished arriving after shutdown began could reach the browser or the store. For every POST route
// that reads a body and every cut point: when shutdown is accepted while the body is still arriving, the request is refused
// with 503 STOPPING once the body completes, and no job is created and no browser action starts.
const bodyRoutes = [['/api/data/refresh', {report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL']}], ['/api/data/fetch', {report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], wait_ms: 0}],
  ['/api/patient/documents', {action: 'lookup', query: '000999'}], ['/api/eligibility/inquire', {patid: '000999', month: '2026-10'}], ['/api/patient/data', {patid: '000999', domain: 'admissions'}], ['/api/data/worklist', {list: 'drafts-aging', as_of: '2026-11-20'}]];
test('B-DOC-241 | a request body that finishes arriving after shutdown began is refused before it can create a job or reach the browser', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...bodyRoutes), fc.integer({min: 1, max: 1000}), async ([url, body], cut) => {
    const bytes = Buffer.from(JSON.stringify(body)), at = 1 + (cut % (bytes.length - 1));
    const before = {jobs: jobCount(), runs: ctl.runs, connects: ctl.connects};
    let r;
    try { r = await chunked(url, [bytes.subarray(0, at), bytes.subarray(at)], async () => { app.queue.closing = true; }); }
    finally { app.queue.closing = false; }
    assert.equal(r.status, 503, `${url}: ${r.text}`);
    assert.equal(JSON.parse(r.text).code, 'STOPPING');
    assert.deepEqual({jobs: jobCount(), runs: ctl.runs, connects: ctl.connects}, before);
  }), {numRuns: RUNS(24)});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-244 B-HIST-031. Status blocked behind a stalled browser probe. For every probe behaviour (immediate, slow, slower
// than the bound, never settling, rejecting) and 1-6 concurrent callers: every /api/status reply arrives within the probe
// bound plus slack and carries the queue and hold fields and the version; concurrent callers share one probe while it is in
// flight.
test('B-DOC-244 B-HIST-031 | status answers within its probe bound with queue and hold data whatever the browser probe does, and concurrent callers share one probe', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(0, 100, 250, 450, 1200, 'never', 'reject'), fc.integer({min: 1, max: 6}), async (latency, n) => {
    const gate = deferred();
    ctl.status = () => latency === 'never' ? gate.promise : latency === 'reject' ? Promise.reject(new Error('probe failed at C:\\private')) : new Promise(r => setTimeout(() => r({state: 'ready'}), latency));
    const calls0 = ctl.statusCalls, t0 = Date.now();
    try {
      // A reply that never comes fails the property after 5 s instead of hanging the file.
      const bounded = () => Promise.race([api('GET', '/api/status'), new Promise((_, no) => setTimeout(() => no(new Error(`no status reply within 5 s (${latency})`)), 5000).unref())]);
      const replies = await Promise.all(Array.from({length: n}, () => bounded().then(r => ({...r, ms: Date.now() - t0}))));
      for (const r of replies) {
        assert.equal(r.status, 200);
        assert.ok(r.ms < PROBE_MS + 1500, `reply after ${r.ms} ms (${latency})`);
        const s = json(r);
        for (const k of ['queued', 'hold', 'paused_for_sign_in', 'paused_for_report_review', 'current_jobs']) assert.ok(Object.hasOwn(s, k), k);
        assert.equal(s.version, version);
        if (latency === 'never' || latency === 1200) assert.equal(s.browser_status, 'timed_out');
        if (latency === 'reject') assert.equal(s.browser_status, 'unavailable');
      }
      const probes = ctl.statusCalls - calls0;
      assert.ok(probes >= 1 && probes <= n);
      if (latency === 'never' || latency === 1200 || latency === 450) assert.equal(probes, 1, `${probes} probes for ${n} concurrent callers`);
    } finally { gate.resolve({state: 'ready'}); ctl.status = null; await new Promise(r => setTimeout(r, typeof latency === 'number' ? latency + 60 : 30)); }
  }), {numRuns: RUNS(14), examples: [['never', 4]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-246 (HTTP half). Every status surface reports the package.json version. Domain: the checkout's one package.json.
test('B-DOC-246 | /api/health and /api/status report the package.json version', async () => {
  assert.equal(json(await api('GET', '/api/health')).version, version);
  assert.equal(json(await api('GET', '/api/status')).version, version);
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-160 (HTTP half). The saved-data routes answer from the store without queueing. For every request body (valid or not)
// to /api/data/changes-since, /api/data/worklist and /api/patient/match: no job is created and no browser action starts.
test('B-DOC-160 | the saved-data routes never queue a job or reach the browser, whatever the request', async () => {
  const bodies = fc.oneof(
    fc.record({list: fc.constantFrom('authorizations-ending', 'no-recent-service', 'plans-due', 'drafts-aging', 'nope'), as_of: fc.constantFrom('2026-11-20', '2026-02-30'), days: fc.integer({min: -1, max: 400})}, {requiredKeys: ['list']}).map(b => ['/api/data/worklist', b]),
    fc.record({domains: fc.constant(['admissions']), since: fc.constantFrom('2026-11-01', 'x'), limit: fc.integer({min: 0, max: 600})}, {requiredKeys: []}).map(b => ['/api/data/changes-since', b]),
    fc.array(fc.record({patid: fc.constantFrom('000999', '0999', 'x'), name: fc.constantFrom('Invented Person', ''), dob: fc.constantFrom('1990-01-01', '')}, {requiredKeys: []}), {maxLength: 3}).map(rows => ['/api/patient/match', {rows}]));
  await fc.assert(fc.asyncProperty(bodies, async ([url, body]) => {
    const before = {jobs: jobCount(), runs: ctl.runs, connects: ctl.connects};
    const r = await api('POST', url, body);
    assert.ok(r.status < 500, `${url} ${r.status} ${r.text}`);
    assert.deepEqual({jobs: jobCount(), runs: ctl.runs, connects: ctl.connects}, before);
  }), {numRuns: RUNS(40)});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-243 (validation part only). session/open validates its mode before anything else: for every body with an unknown
// field, a non-boolean interactive or attended, or a billing_recovery outside its two values, the answer is 400
// INVALID_REQUEST and no connect starts. (The pause-preservation part of the record is not covered here.)
test('B-DOC-243 | session/open refuses every malformed request body with INVALID_REQUEST before any connect starts', async () => {
  const bad = fc.oneof(
    fc.record({interactive: fc.oneof(fc.constant('true'), fc.integer(), fc.constant(null))}),
    fc.record({attended: fc.oneof(fc.constant('true'), fc.constant(1), fc.constant(null), fc.constant([]))}),
    fc.record({billing_recovery: fc.oneof(fc.constant('ENABLE'), fc.constant(''), fc.constant(true), fc.string({maxLength: 5}))}),
    fc.tuple(fc.stringMatching(/^[a-z_]{1,12}$/).filter(k => !['interactive', 'billing_recovery', 'attended'].includes(k)), fc.jsonValue({maxDepth: 1})).map(([k, v]) => ({[k]: v})),
    fc.constantFrom([], 'x', 3, null));
  await fc.assert(fc.asyncProperty(bad, async body => {
    const before = ctl.connects;
    const r = await api('POST', '/api/session/open', body);
    assert.equal(r.status, 400, r.text);
    assert.equal(json(r).code, 'INVALID_REQUEST');
    assert.equal(ctl.connects, before);
  }), {numRuns: RUNS(40), examples: [[{attended: 'true'}], [{interactive: false, mode: 'force'}]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-032. A failed patient-documents job returned its full filters, including patient name and ID selectors. For every
// patient-documents job in a terminal non-success state (the states jobs-read.mjs treats as terminal: failed, cancelled) and
// every set of selector keys: the job endpoint returns none of the selector keys or values.
const SELECTORS = {patid: '000999', query: 'Invented Person', expected_name: 'Invented Person', name: 'Invented Person', last_name: 'Person', first_name: 'Invented', dob: '1990-01-01', document_ids: ['DOC-000999'], document_id: 'DOC-000999', index_snapshot_id: '00000000-0000-4000-8000-000000000998'};
const ALLOWED = ['report', 'action', 'form', 'format', 'start_date', 'end_date'];
async function patientDocJob(state, keys) {
  const id = randomUUID();
  app.store.save({id, filters: {report: 'patient-documents', action: 'printout', format: 'json', form: 'Progress Note Printout', start_date: '2026-10-01', end_date: '2026-10-31', ...Object.fromEntries(keys.map(k => [k, SELECTORS[k]]))}, state, code: 'IDENTITY_MISMATCH', message: 'The patient could not be verified.', created_at: new Date().toISOString()});
  return json(await api('GET', `/api/jobs/${id}`));
}
const leaks = body => { const t = JSON.stringify(body); return Object.keys(body.filters ?? {}).filter(k => !ALLOWED.includes(k)).concat(['000999', 'Invented', 'DOC-'].filter(v => t.includes(v))); };
test('B-HIST-032 | TESTED | a patient-documents job in a terminal non-success state never returns its patient selectors | DEFECT-SURFACE-07 fixed Dec 3 2026', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('failed', 'cancelled'), fc.subarray(Object.keys(SELECTORS), {minLength: 1}), async (state, keys) => {
    assert.deepEqual(leaks(await patientDocJob(state, keys)), [], state);
  }), {numRuns: RUNS(30)});
});
test('B-HIST-032 | a failed patient-documents job never returns its patient selectors (the fixed case)', async () => {
  await fc.assert(fc.asyncProperty(fc.subarray(Object.keys(SELECTORS), {minLength: 1}), async keys => {
    const body = await patientDocJob('failed', keys);
    assert.deepEqual(leaks(body), []);
    assert.deepEqual(Object.keys(body.filters).sort(), [...ALLOWED].sort());
  }), {numRuns: RUNS(30)});
});
test('DEFECT-SURFACE-07 pinned: a cancelled patient-documents job returns only report/action/form/format/dates, like a failed one', async () => {
  const body = await patientDocJob('cancelled', ['patid', 'expected_name']);
  assert.equal(body.filters.patid, undefined);
  assert.equal(body.filters.expected_name, undefined);
  assert.deepEqual(Object.keys(body.filters).sort(), [...ALLOWED].sort());
  assert.equal(body.state, 'cancelled');
});
// Guard for DEFECT-SURFACE-07. Oracle: the 1dda569 rule (filters reduced only when state is failed and the report is
// patient-documents). For every state the service writes or reads (queued, running, waiting_sign_in, complete, failed,
// cancelled, plus unknown strings) and reports with and without selectors, the whole job response is identical to the
// oracle's except for a cancelled patient-documents job, whose filters are now reduced.
test('DEFECT-SURFACE-07 guard | TESTED | the job endpoint answer equals the 1dda569 answer for every state and report except a cancelled patient-documents job', async () => {
  const states = ['queued', 'running', 'waiting_sign_in', 'complete', 'failed', 'cancelled', 'Cancelled', 'canceled', 'stopped'];
  const reportsArb = fc.constantFrom('patient-documents', 'census', 'diagnosis-history', 'authorization-status');
  await fc.assert(fc.asyncProperty(fc.constantFrom(...states), reportsArb, fc.subarray(Object.keys(SELECTORS)), async (state, report, keys) => {
    const id = randomUUID(), filters = {report, action: 'printout', format: 'json', form: 'Progress Note Printout', start_date: '2026-10-01', end_date: '2026-10-31', ...Object.fromEntries(keys.map(k => [k, SELECTORS[k]]))};
    app.store.save({id, filters, state, code: 'X', message: 'Invented.', created_at: '2026-10-31T00:00:00.000Z'});
    const body = json(await api('GET', `/api/jobs/${id}`));
    const oldStrip = state === 'failed' && report === 'patient-documents', newStrip = oldStrip || (state === 'cancelled' && report === 'patient-documents');
    const expected = newStrip ? Object.fromEntries(Object.entries(filters).filter(([k]) => ALLOWED.includes(k))) : filters;
    assert.deepStrictEqual(body.filters, expected, `${state} ${report}`);
    if (!newStrip) assert.deepStrictEqual(body.filters, filters); // the oracle's answer
    assert.equal(body.state, state);
  }), {numRuns: RUNS(80)});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-034. A completed job could serve a file whose bytes no longer matched its verified capture. Fixed Dec 3 2026
// (DEFECT-SURFACE-08): sendFile reads a file whose job recorded a SHA-256 once, hashes it and sends that same buffer, or refuses
// with 409 SOURCE_CHANGED (status and code as on the dev branch, d9c4546). Domain: every completed CSV job whose file was
// replaced by different bytes of the same length, and every downloadable kind (CSV, XLSX, XLS, PDF, unknown format, files[]
// with and without ?name=, digest recorded in lower or upper case) replaced by any different bytes, same length or not.
async function completedJob(content) {
  const id = randomUUID(), name = `${id}.csv`;
  await writeFile(path.join(main.downloads, name), content);
  app.store.save({id, filters: {report: 'census', format: 'csv', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL']}, state: 'complete', result: {name, format: 'csv', records: 1, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), warnings: []}, created_at: new Date().toISOString()});
  return {id, name};
}
const csvArb = fc.tuple(fc.string({unit: fc.constantFrom('a', 'b', '0', '9', ',', ' '), minLength: 1, maxLength: 30}), fc.nat()).map(([s, k]) => {
  const a = Buffer.from(`"Census Report"\r\n"Patient ID","Program"\r\n"000999","${programs[0]}${s}"\r\n`), b = Buffer.from(a), i = k % a.length; b[i] = b[i] === 0x41 ? 0x42 : 0x41; return [a, b]; });
test('B-HIST-034 | TESTED, fixed Dec 3 2026 | a completed job never serves bytes that differ from its verified digest', async () => {
  const refused = r => { assert.equal(r.status, 409, `served ${r.status}`); assert.deepEqual(json(r), {code: 'SOURCE_CHANGED', message: 'The saved file no longer matches this job.'}); };
  await fc.assert(fc.asyncProperty(csvArb, async ([original, changed]) => {
    const {id, name} = await completedJob(original);
    await writeFile(path.join(main.downloads, name), changed);
    const r = await raw({url: `/api/jobs/${id}/download`});
    refused(r);
    assert.ok(!r.bytes.includes(changed), 'changed bytes were sent');
  }), {numRuns: RUNS(10)});
  await fc.assert(fc.asyncProperty(kinds, fc.constantFrom('match', 'match-upper'), fileBytes, fileBytes, async (kind, mode, original, changed) => {
    fc.pre(!original.equals(changed));
    const {name, url} = await downloadJob(kind, mode, original, []);
    await writeFile(path.join(main.downloads, name), changed);
    const r = await raw({url});
    refused(r);
    assert.ok(!r.headers['content-disposition'] && !r.headers['x-pcnx-job'], 'file headers were sent');
    if (changed.length >= 8) assert.ok(!r.bytes.includes(changed), 'changed bytes were sent');
  }), {numRuns: RUNS(60)});
});
// Guard for DEFECT-SURFACE-08. Oracle: the response headers sendFile wrote before the fix (server.mjs at 7d0cf98), frozen here.
// Domain: every kind of file the download route serves (CSV with or without a charset, XLSX, XLS, PDF, an unknown format, a
// single-entry files[] job without ?name=, a several-file job with ?name=), random bytes including empty files, jobs with a
// matching digest, with no digest, and with a malformed digest; for jobs without a well-formed digest the file may also have
// been replaced. Every such download must answer 200 with exactly the bytes on disk and exactly the oracle's headers.
const fileTypesThen = {csv: 'text/csv', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', pdf: 'application/pdf'};
function headersThen(job, entry, size) {
  return {
    'content-type': entry.format === 'csv' ? `text/csv; charset=${entry.charset || 'utf-8'}` : fileTypesThen[entry.format] ?? fileTypesThen.xlsx,
    'content-length': String(size), 'content-disposition': `attachment; filename="${entry.name}"`, 'x-pcnx-job': job.id,
    'x-pcnx-date-scope-review': job.result.warnings?.length && !Array.isArray(job.result.files) ? 'required' : undefined,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  };
}
const sha = b => createHash('sha256').update(b).digest('hex');
const kinds = fc.constantFrom('csv', 'csv-latin1', 'xlsx', 'xls', 'pdf', 'other', 'files-one', 'files-named');
const digestModes = fc.constantFrom('match', 'match-upper', 'none', 'malformed', 'empty-string', 'number');
const recordDigest = (mode, bytes) => ({match: sha(bytes), 'match-upper': sha(bytes).toUpperCase(), none: undefined, malformed: 'abc123', 'empty-string': '', number: 12345})[mode];
async function downloadJob(kind, mode, bytes, warnings) {
  const id = randomUUID(), ext = {csv: 'csv', 'csv-latin1': 'csv', xlsx: 'xlsx', xls: 'xls', pdf: 'pdf', other: 'bin', 'files-one': 'xlsx', 'files-named': 'pdf'}[kind];
  const format = {csv: 'csv', 'csv-latin1': 'csv', other: 'docx', 'files-one': 'xlsx', 'files-named': 'pdf'}[kind] ?? kind;
  const name = `${id}.${ext}`, digest = recordDigest(mode, bytes);
  await writeFile(path.join(main.downloads, name), bytes);
  const withDigest = o => digest === undefined ? o : {...o, sha256: digest};
  let result, entry, query = '';
  if (kind === 'files-one' || kind === 'files-named') {
    const others = kind === 'files-named' ? [{name: `${id}_check02.xlsx`, format: 'xlsx', sha256: 'f'.repeat(64)}] : [];
    entry = withDigest({name, format});
    result = {files: [entry, ...others], warnings};
    if (kind === 'files-named') query = `?name=${encodeURIComponent(name)}`;
  } else {
    entry = {name, format, ...(kind === 'csv-latin1' ? {charset: 'windows-1252'} : {})};
    result = withDigest({...entry, records: 1, bytes: bytes.length, warnings});
  }
  const job = {id, filters: {report: format === 'csv' ? 'census' : 'check-eft', format: format === 'docx' ? 'xlsx' : format, start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL']}, state: 'complete', result, created_at: new Date().toISOString()};
  app.store.save(job);
  return {job, entry, name, url: `/api/jobs/${id}/download${query}`};
}
const fileBytes = fc.oneof({weight: 1, arbitrary: fc.constant(new Uint8Array(0))}, {weight: 6, arbitrary: fc.uint8Array({minLength: 1, maxLength: 3000})}).map(a => Buffer.from(a));
test('DEFECT-SURFACE-08 guard | TESTED | an unchanged file of every kind, and any file whose job has no well-formed digest, is served with 200, the exact bytes and the same headers as before', async () => {
  let n = 0;
  await fc.assert(fc.asyncProperty(kinds, digestModes, fileBytes, fileBytes, fc.boolean(), fc.boolean(), async (kind, mode, original, replacement, replace, warn) => {
    const wellFormed = mode === 'match' || mode === 'match-upper';
    const {job, entry, name, url} = await downloadJob(kind, mode, original, warn ? ['Review the date scope.'] : []);
    const served = !wellFormed && replace ? replacement : original;
    if (served !== original) await writeFile(path.join(main.downloads, name), served);
    const r = await raw({url});
    assert.equal(r.status, 200, `${kind} ${mode}: ${r.text.slice(0, 200)}`);
    assert.deepEqual(r.bytes, served);
    for (const [h, v] of Object.entries(headersThen(job, entry, served.length))) assert.equal(r.headers[h], v, `${kind} ${mode} ${h}`);
    n++;
  }), {numRuns: RUNS(120)});
  assert.ok(n >= 100);
});
test('DEFECT-SURFACE-08 pinned (fixed Dec 3 2026): a same-length replacement of a completed job\'s file is refused with 409 SOURCE_CHANGED and none of its bytes', async () => {
  const [original, changed] = fc.sample(csvArb, {numRuns: 1, seed: 7})[0];
  const {id, name} = await completedJob(original);
  await writeFile(path.join(main.downloads, name), changed);
  const r = await raw({url: `/api/jobs/${id}/download`});
  assert.equal(r.status, 409);
  assert.deepEqual(json(r), {code: 'SOURCE_CHANGED', message: 'The saved file no longer matches this job.'});
  assert.equal(r.headers['content-type'], 'application/json');
  assert.ok(!r.bytes.includes(changed.subarray(0, 16)), 'changed bytes were sent');
});

// DEFECT-SURFACE-08, the half fixed second (Dec 3 2026): a catalog export records the SHA-256 of the exact bytes it saved
// (report.mjs readExport, kept in the job result and its .json sidecar), so its download is checked too.
// A real Runner.run over a fake report page (the success path of the prop-report-run.test.mjs harness): validate, the date
// entry, the header check, the export options, the download, readExport and the result assembly all run as shipped. The
// download writes `bytes` into this server's downloads folder.
function catalogRunner(request, bytes) {
  const spec = reportById(request.report), all = request.programs[0] === 'ALL', noop = async () => {};
  const values = new Map(), listeners = new Map(), emit = (ev, x) => { for (const fn of [...(listeners.get(ev) || [])]) fn(x); };
  const header = `Date Range: ${dateText(request.start_date)} - ${dateText(request.end_date)} ${spec.date_bases ? spec.date_bases[request.date_basis] : ''}`;
  let formatOpen = false, popupResolve;
  const popup = new Promise(r => { popupResolve = r; });
  const frame = {
    getByRole: (role, o = {}) => ({waitFor: noop, check: noop, uncheck: noop, nth: () => ({selectOption: noop}),
      click: async () => { if (o.name === 'Export') formatOpen = true; if (o.name === 'Ok') setTimeout(() => emit('download', {failure: async () => null, saveAs: f => writeFile(f, bytes)}), 1); }}),
    locator: sel => ({waitFor: async () => { if (sel === '#FormatOptions' && !formatOpen) throw Object.assign(new Error('synthetic timeout'), {name: 'TimeoutError'}); }, selectOption: noop, fill: noop}),
    frameLocator: () => ({getByText: q => typeof q === 'string' ? {count: async () => 0} : {first: () => ({waitFor: noop, innerText: async () => header, locator: () => ({innerText: async () => header})})}})
  };
  const viewer = {on: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); }, off: (ev, fn) => listeners.get(ev)?.delete(fn), isClosed: () => false, close: noop,
    url: () => 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?x=1', waitForURL: noop, frameLocator: () => frame, locator: () => ({count: async () => 0})};
  const live = programs.map(name => ({name, selected: spec.program && all ? true : !all && request.programs.includes(name)}));
  const combos = new Map([...(spec.choices || []), ...(spec.reporting_criteria ? [['Report Criteria', spec.reporting_criteria]] : []), ...(spec.date_bases ? [[spec.basis_label ?? 'Date Selector', spec.date_bases[request.date_basis]]] : [])]);
  const p = {
    on() {}, off() {}, isClosed: () => false, url: () => `${origin}/#/form/report`, waitForTimeout: noop, waitForURL: noop,
    locator: sel => {
      if (sel === `[id="nxSubmitButton_${spec.form_id}"]`) return {isVisible: async () => true, waitFor: noop, click: async () => { setTimeout(() => popupResolve(viewer), 5); }};
      if (sel === '.p-dropdown') return {filter: ({has}) => ({getByRole: () => ({click: noop}), locator: () => ({innerText: async () => combos.get(has.combo) ?? '', elementHandle: async () => ({})})})};
      if (sel === '[id^="nxSubmitButton_"]:visible' || sel === `[id="nxSubmitButton_${spec.form_id}"]:visible`) return {count: async () => 1};
      if (sel === '[role="dialog"]:visible,[role="alertdialog"]:visible') return {count: async () => 0, evaluateAll: async () => false};
      throw new Error('fake page: unexpected selector ' + sel);
    },
    getByRole: (role, o = {}) => {
      if (role === 'textbox') return {fill: async v => { values.set(o.name, v); }, click: noop, press: noop, count: async () => 1, isVisible: async () => true, pressSequentially: async v => { values.set(o.name, v); }, inputValue: async () => values.get(o.name) ?? ''};
      if (role === 'combobox') return {combo: o.name};
      if (role === 'option' && !o.name) return {evaluateAll: async () => [{name: provider, selected: true}, ...(spec.program ? live : [])]};
      return {click: noop, waitFor: noop};
    },
    waitForEvent: () => popup
  };
  const r = new Runner(main.downloads);
  Object.assign(r, {ctx: {on() {}, off() {}, pages: () => [p]}, page: p, status: async () => ({state: 'ready'}), guardReportForm: noop,
    acquireReportPage: async () => ({page: p, ownedPopupCount: () => 0, release: noop})});
  return r;
}
const PNS_CSV = Buffer.from('"Progress Note Status Report"\r\n"Print Date: 12/01/2026"\r\n"Patient ID","Patient Name","Date of Service","Form Status"\r\n"000999","Sample, Ana","10/15/2026","Final"\r\n"000998","Example, Bo","10/16/2026","Final"\r\n');
// A minimal real XLSX container: a stored ZIP whose central directory lists [Content_Types].xml and xl/workbook.xml (readExport
// reads the ZIP directory since DEFECT-REPORT-08, Dec 3 2026; before, the two names after "PK" were enough). Bytes appended after it
// stay outside the archive, which readExport accepts as before.
function miniXlsx() {
  const h = (...f) => Buffer.concat(f.map(([v, n]) => { const b = Buffer.alloc(n); if (n === 2) b.writeUInt16LE(v); else b.writeUInt32LE(v >>> 0); return b; }));
  const parts = [['[Content_Types].xml', '<Types/>'], ['xl/workbook.xml', '<workbook/>'], ['xl/worksheets/sheet1.xml', ' '.repeat(200)]], loc = [], cen = [];
  let off = 0;
  for (const [name, text] of parts) {
    const nm = Buffer.from(name), d = Buffer.from(text), crc = crc32(d);
    const l = Buffer.concat([h([0x04034b50, 4], [20, 2], [0, 2], [0, 2], [0, 2], [0, 2], [crc, 4], [d.length, 4], [d.length, 4], [nm.length, 2], [0, 2]), nm, d]);
    cen.push(Buffer.concat([h([0x02014b50, 4], [20, 2], [20, 2], [0, 2], [0, 2], [0, 2], [0, 2], [crc, 4], [d.length, 4], [d.length, 4], [nm.length, 2], [0, 2], [0, 2], [0, 2], [0, 2], [0, 4], [off, 4]), nm]));
    loc.push(l); off += l.length;
  }
  const c = Buffer.concat(cen);
  return Buffer.concat([...loc, c, h([0x06054b50, 4], [0, 2], [0, 2], [parts.length, 2], [parts.length, 2], [c.length, 4], [off, 4], [0, 2])]);
}
const XLSX_BYTES = miniXlsx();
test('DEFECT-SURFACE-08 end to end | TESTED, fixed Dec 3 2026 | a catalog export (CSV and XLSX) records the SHA-256 of the file it saved; its download serves those bytes, refuses them once replaced (409 SOURCE_CHANGED), and an older job of the same kind without the field is served as before', async () => {
  for (const format of ['csv', 'xlsx']) {
    const v = {report: 'progress-note-status', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format}, bytes = format === 'csv' ? PNS_CSV : XLSX_BYTES, id = randomUUID();
    const result = await catalogRunner(v, bytes).run(v, id, () => {});
    assert.equal(result.sha256, sha(bytes), format);
    assert.deepEqual(await readFile(path.join(main.downloads, result.name)), bytes, format);
    assert.equal(JSON.parse(await readFile(path.join(main.downloads, result.name + '.json'), 'utf8')).sha256, result.sha256, format);
    const job = {id, filters: {...v}, state: 'running', result, created_at: new Date().toISOString()};
    if (format === 'csv') { const b = await app.store.ingest(job, main.downloads); assert.equal(b.sha256, result.sha256); } // the queue's path for a CSV
    else app.store.save({...job, state: 'complete'});
    assert.equal(app.store.job(id).state, 'complete');
    const ok = await raw({url: `/api/jobs/${id}/download`});
    assert.equal(ok.status, 200, format); assert.deepEqual(ok.bytes, bytes);
    const changed = Buffer.from(bytes); changed[changed.length - 3] ^= 0x01;
    await writeFile(path.join(main.downloads, result.name), changed);
    const refused = await raw({url: `/api/jobs/${id}/download`});
    assert.equal(refused.status, 409, format);
    assert.deepEqual(json(refused), {code: 'SOURCE_CHANGED', message: 'The saved file no longer matches this job.'});
    // An older job of the same kind (saved before the field existed): served as it is, even after its file changed.
    const oldId = randomUUID(), oldName = `${oldId}.${format}`, {sha256: _drop, ...older} = result;
    await writeFile(path.join(main.downloads, oldName), changed);
    app.store.save({id: oldId, filters: {...v}, state: 'complete', result: {...older, name: oldName}, created_at: new Date().toISOString()});
    const served = await raw({url: `/api/jobs/${oldId}/download`});
    assert.equal(served.status, 200, format); assert.deepEqual(served.bytes, changed);
  }
});
// DEFECT-DATAIN-09 wiring: Runner.run hands its validated request to readExport, so a CSV printing another range fails the job
// as REPORT_MISMATCH at validate_report, with no result and no .json sidecar.
test('DEFECT-DATAIN-09 end to end | TESTED, fixed Dec 3 2026 | Runner.run refuses a CSV whose printed date range differs from the request (REPORT_MISMATCH) and writes no sidecar', async () => {
  const v = {report: 'progress-note-status', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'csv'}, id = randomUUID();
  const bytes = Buffer.from(PNS_CSV.toString('utf8').replace('"Print Date: 12/01/2026"', '"Date Range: 10/1/2025 to 10/31/2025"'));
  await assert.rejects(catalogRunner(v, bytes).run(v, id, () => {}), e => {
    assert.equal(e.code, 'REPORT_MISMATCH'); assert.equal(e.report_failure?.primary_stage, 'validate_report');
    assert.deepEqual(e.report_failure?.mismatch, {field: 'start_date', expected: '10/01/2026', observed: '10/01/2025'});
    return true;
  });
  const left = (await readdir(main.downloads)).filter(f => f.includes(id));
  assert.ok(left.every(f => !f.endsWith('.json')), left.join(' '));
});
test('DEFECT-SURFACE-08 | TESTED, fixed Dec 3 2026 | readExport returns the SHA-256 of exactly the bytes it accepted, for every accepted CSV and XLSX', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-prop-surface-digest-')); roots.push(dir);
  const pns = reportById('progress-note-status');
  await fc.assert(fc.asyncProperty(fc.constantFrom('csv', 'xlsx'), fc.uint8Array({maxLength: 400}), fc.string({maxLength: 40}), async (format, pad, note) => {
    const bytes = format === 'xlsx' ? Buffer.concat([XLSX_BYTES, Buffer.from(pad)]) : Buffer.from(PNS_CSV.toString('utf8').replace('Sample, Ana', JSON.stringify(note).slice(1, -1).replace(/"/g, "'")));
    const file = path.join(dir, `${randomUUID()}.${format}`); await writeFile(file, bytes);
    const r = await readExport(file, format, pns, {report: 'progress-note-status', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format}).catch(e => ({error: e.code}));
    if (r.error) return;
    assert.equal(r.sha256, sha(bytes)); assert.equal(r.bytes, bytes.length);
  }), {numRuns: RUNS(80)});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-248. A guard left installed after app.close would gate an unrelated later server. Domain: every sequence of up to
// three operations over {start, close the oldest open server, close the newest open server, close after its HTTP listener
// already ended}, at most two extra servers open at once (the main server stays open throughout). After every step: a
// server that just started has its own guard installed, a closed server's guard is never installed, and the installed guard
// is always that of an open server or none. (With two servers open, closing the newer leaves none installed rather than the
// older one; only one server runs per process in production, and each runner keeps its own attached guard.)
test('B-DOC-248 | after any sequence of server starts and closes, a closed server\'s guard is never installed and a newly started server\'s guard always is', async () => {
  const ops = ['start', 'close-oldest', 'close-newest', 'close-after-http'];
  const seqs = [[]];
  for (let d = 0; d < 3; d++) for (const s of [...seqs]) if (s.length === d) for (const o of ops) seqs.push([...s, o]);
  // Keep only sequences in which every operation does something (a start with two open, or a close with none open, is a no-op).
  const effective = s => { let n = 0; for (const o of s) { if (o === 'start') { if (n >= 2) return false; n++; } else { if (!n) return false; n--; } } return true; };
  let steps = 0;
  for (const seq of seqs.filter(s => s.length && effective(s))) {
    const open = [], closed = [];
    try {
      for (const op of seq) {
        if (op === 'start') {
          if (open.length >= 2) continue;
          const dirs = await fresh(), s = await createServer(options(dirs)); s.dirName = path.basename(dirs.stateDir).toLowerCase();
          open.push(s);
          assert.equal(currentAutoReconnect(), s.autoReconnect, `${seq}: a started server's guard is installed`);
        } else {
          if (!open.length) continue;
          const s = op === 'close-oldest' ? open.shift() : open.pop();
          if (op === 'close-after-http') await new Promise(r => s.server.close(r));
          await s.close(); closed.push(s);
          assert.ok(events.some(e => e.event === 'lease_released' && path.basename(e.dir).toLowerCase() === s.dirName), );
        }
        steps++;
        const g = currentAutoReconnect();
        assert.ok(!closed.some(s => s.autoReconnect === g), `${seq}: a closed server's guard is installed`);
        assert.ok(g === null || g === app.autoReconnect || open.some(s => s.autoReconnect === g), `${seq}: guard of no open server`);
      }
    } finally { for (const s of open) await s.close().catch(() => {}); }
  }
  assert.ok(steps >= 20, String(steps));
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-242. HTTP close fired before the store and lease finished closing. For the main server and 1-6 concurrent close
// callers plus a late one: every caller gets the same promise, and when it resolves the HTTP listener is closed, the store is
// closed, the lease has been released and the guard is removed. Runs last: it closes the file's server.
test('B-DOC-242 | every close caller awaits the same promise, which resolves only after HTTP, store and lease have all closed', async () => {
  const k = 1 + (Number(process.env.PCNX_PROP_SEED) || 3) % 6;
  const released = () => events.some(e => e.event === 'lease_released' && path.resolve(e.dir).toLowerCase().endsWith(path.basename(main.stateDir).toLowerCase()));
  assert.equal(released(), false);
  const ps = Array.from({length: k}, () => app.close());
  mainClosed = true;
  for (const p of ps) assert.equal(p, ps[0]);
  let resolvedEarly = false;
  ps[0].then(() => { resolvedEarly = !released(); });
  await ps[0];
  assert.equal(app.close(), ps[0]);
  assert.equal(resolvedEarly, false);
  assert.equal(released(), true);
  assert.equal(app.server.listening, false);
  assert.throws(() => app.store.stmt('SELECT 1').get());
  assert.notEqual(currentAutoReconnect(), app.autoReconnect);
});
