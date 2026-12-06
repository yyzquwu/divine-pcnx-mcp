// Invariant proofs, area SURFACE: the local HTTP service (server.mjs). One in-process server on port 0 with a fake runner and a
// temporary state folder; never the real service, its port, its state folder or its configuration. The vault and the lease are
// the in-memory ones from test-vault.mjs, so this file starts no PowerShell.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, mkdir, writeFile, rm, readFile} from 'node:fs/promises';
import {tmpdir, networkInterfaces} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fc, product} from './prop.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import {closeVaultWorkers} from './vault.mjs';
import {provider, programs} from './report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-proof-surface-http-')), downloads = path.join(stateDir, 'downloads');
await mkdir(downloads);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const ctl = {runs: 0, connects: 0, block: null, connectGate: null};
const runner = {
  status: async () => ({state: 'ready'}),
  close: async () => {},
  reportReviewResolved: async () => true,
  shutdownSurface: async () => ({safe: false, reason: 'proof_surface_unsafe'}),
  connect: async () => { ctl.connects++; if (ctl.connectGate) return await ctl.connectGate.promise; return {state: 'ready'}; },
  run: async (fl, id) => {
    ctl.runs++;
    if (ctl.block) await ctl.block.promise;
    const csv = `"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"000999","Invented Person","${programs[0]}","Active","9/1/2026",""\r\n`;
    const result = {name: `${id}.csv`, format: 'csv', records: 1, bytes: Buffer.byteLength(csv), empty: false, programs: fl.programs, warnings: []};
    await writeFile(path.join(downloads, result.name), csv);
    await writeFile(path.join(downloads, result.name + '.json'), JSON.stringify({...fl, ...result, provider, generated_at: new Date().toISOString()}));
    return result;
  },
};
const app = await createServer({port: 0, stateDir, downloads, runner, alertWebhook: '', autoRecoverPollMs: 600000, autoRecoverDelays: [600000], shutdownGraceMs: 2000, shutdownAbortMs: 2000});
let stopped = false;
after(async () => { if (!stopped) await app.close().catch(() => {}); closeVaultWorkers(); await rm(stateDir, {recursive: true, force: true}); });
const port = app.server.address().port, host = `127.0.0.1:${port}`;

// Raw HTTP so the Host and Origin headers can be set (fetch forbids Host).
function raw({method = 'GET', url, headers = {}, body, to = '127.0.0.1', family}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: to, port, method, path: url, family, headers: {host, ...headers, ...(body !== undefined ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)} : {})}}, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject); if (body !== undefined) req.write(body); req.end();
  });
}
const api = (method, url, body, extra = {}) => raw({method, url, headers: {'x-pcnx-token': app.token, ...extra}, body: body === undefined ? undefined : JSON.stringify(body)});
const jobCount = () => app.store.stmt('SELECT COUNT(*) n FROM jobs').get().n;

// Every route the handler dispatches, read from server.mjs itself so a new route is covered automatically.
const src = await readFile(path.join(here, 'server.mjs'), 'utf8');
const routes = new Set();
for (const m of src.matchAll(/u\.pathname\s*===\s*'([^']+)'/g)) routes.add(m[1]);
for (const m of src.matchAll(/\[([^\]]*)\]\.includes\(u\.pathname\)/g)) for (const r of m[1].matchAll(/'([^']+)'/g)) routes.add(r[1]);
const uuid = '00000000-0000-4000-8000-000000000999';
for (const s of ['', '/download', '/export', '/data']) routes.add(`/api/jobs/${uuid}${s}`);
routes.add('/api/no-such-route');
const assetPaths = ['/', '/app.js', '/style.css'];
for (const a of assetPaths) routes.delete(a);

// INV-SURFACE-35. Argument (server.mjs:387-400): after the fixed security headers, the handler's first statements are the Host/Origin
// check and the token check; only the three static files (index.html, app.js, style.css: no data) are served before the token,
// and every route, including unknown paths, comes after it. Domain (cross-check): every dispatched route found in server.mjs
// (plus the four job routes and an unknown path) x {GET, POST} x 7 bad-token forms; each must answer 401 with no job, run,
// connect or state change.
test('INV-SURFACE-35 | PROVED-BY-ARGUMENT | every route except the three static files checks the access token before it reads or changes anything', async () => {
  assert.ok(routes.size >= 40, `only ${routes.size} routes found`);
  const t = app.token, bad = [undefined, '', '0'.repeat(t.length), t.toUpperCase(), t.slice(0, -1), t + '0', `${t}, ${t}`];
  const before = {jobs: jobCount(), runs: ctl.runs, connects: ctl.connects};
  let n = 0;
  for (const [route, method, token] of product([...routes], ['GET', 'POST'], bad)) {
    const r = await raw({method, url: route, headers: token === undefined ? {} : {'x-pcnx-token': token}, body: method === 'POST' ? '{"force_after_review":true}' : undefined});
    n++;
    assert.equal(r.status, 401, `${method} ${route} with ${JSON.stringify(token?.slice(0, 6))}`);
    assert.equal(JSON.parse(r.text).code, 'UNAUTHORIZED');
  }
  assert.deepEqual({jobs: jobCount(), runs: ctl.runs, connects: ctl.connects}, before);
  assert.equal(app.queue.closing, false);
  assert.equal(n, routes.size * 2 * 7);
  for (const a of assetPaths) assert.equal((await raw({url: a})).status, 200, a);
});

// INV-SURFACE-36. Argument (server.mjs:397-400): the supplied header is compared with Buffer equality of exact length, using
// crypto.timingSafeEqual; no normalisation (case, trimming beyond HTTP's own, decoding) is applied. Cross-check: random tokens.
test('INV-SURFACE-36 | PROVED-BY-ARGUMENT | the token comparison is exact and constant-time: any other byte string of any length is refused', async () => {
  assert.match(src, /timingSafeEqual\(supplied, expected\)/);
  await fc.assert(fc.asyncProperty(fc.stringMatching(/^[\x21-\x7e]{0,80}$/).filter(x => x !== app.token), async tok => {
    const r = await raw({url: '/api/health', headers: {'x-pcnx-token': tok}});
    assert.equal(r.status, 401);
  }), {numRuns: 150});
  assert.equal((await api('GET', '/api/health')).status, 200);
});

// INV-SURFACE-37. Argument (server.mjs:47, 388-389): the server listens on '127.0.0.1' only, and every request (static files too)
// must name exactly 127.0.0.1:<port> as Host and, when it sends an Origin, exactly http://127.0.0.1:<port>.
test('INV-SURFACE-37 | PROVED-BY-ARGUMENT | the service listens on the IPv4 loopback address only and refuses any other Host or Origin, even with a valid token', async () => {
  assert.equal(app.server.address().address, '127.0.0.1');
  // The IPv6 loopback and this machine's own IPv4 addresses (link-local IPv6 needs a scope and is not tried).
  const others = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && i.family === 'IPv4').map(i => i.address).slice(0, 3);
  for (const to of ['::1', ...others]) await assert.rejects(raw({url: '/api/health', to, headers: {'x-pcnx-token': app.token}}), e => ['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EHOSTUNREACH', 'EAFNOSUPPORT', 'ETIMEDOUT'].includes(e.code), to);
  for (const h of [`localhost:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `[::1]:${port}`, 'pcnx.invalid', `127.0.0.1:${port}.`, `127.000.000.001:${port}`])
    for (const url of ['/api/health', '/', '/api/status']) assert.equal((await raw({url, headers: {host: h, 'x-pcnx-token': app.token}})).status, 403, `${h} ${url}`);
  for (const o of [`http://localhost:${port}`, 'http://pcnx.invalid', `https://127.0.0.1:${port}`, 'null'])
    assert.equal((await raw({url: '/api/health', headers: {origin: o, 'x-pcnx-token': app.token}})).status, 403, o);
  assert.equal((await raw({url: '/api/health', headers: {origin: `http://${host}`, 'x-pcnx-token': app.token}})).status, 200);
});

// INV-SURFACE-38. Domain: every dispatched route x {GET, POST} with a valid token and a body no validator accepts (or no body),
// plus the job routes of a completed export. No response header or body may contain the token; every local file path a
// response names (saved-source references in job data and exports) lies inside the service's own state or downloads folder;
// error messages of non-ReportError failures are generic (server.mjs:710). A download is served only for a file name listed in
// the job result (server.mjs:372-377); traversal names are refused.
const pathsIn = text => { const out = []; let v; try { v = JSON.parse(text); } catch { return out; } const walk = x => { if (typeof x === 'string') { if (/^([A-Za-z]:[\\/]|\\\\)/.test(x)) out.push(x); } else if (x && typeof x === 'object') Object.values(x).forEach(walk); }; walk(v); return out; };
const named = new Set();
test('INV-SURFACE-38 | PROVED-EXHAUSTIVE | no route echoes the token, any file path a route names stays inside the service\'s own folders, and a download never reads a file the job did not produce', async () => {
  const inside = p => { const r = path.resolve(p).toLowerCase(); return r.startsWith(path.resolve(stateDir).toLowerCase() + path.sep) || r.startsWith(path.resolve(downloads).toLowerCase() + path.sep); };
  const check = (r, what) => {
    const all = JSON.stringify(r.headers) + r.text;
    assert.ok(!all.includes(app.token), `${what} echoed the token`);
    for (const p of pathsIn(r.text)) { assert.ok(inside(p), `${what} named ${p}`); named.add(what); }
  };
  const skip = new Set(['/api/service/stop', '/admin/shutdown']); // covered by INV-SURFACE-39 (a valid stop ends the server)
  for (const [route, method] of product([...routes].filter(r => !skip.has(r)), ['GET', 'POST'])) {
    const r = await api(method, route, method === 'POST' ? {proof_surface_junk: 1} : undefined);
    check(r, `${method} ${route}`);
  }
  // A real completed export, read through every job route.
  const j = JSON.parse((await api('POST', '/api/data/refresh', {report: 'census', start_date: '2026-09-01', end_date: '2026-09-30', programs: ['ALL'], max_age_minutes: 0})).text);
  await app.queue.wait(j.id, {timeoutMs: 20000});
  for (const suffix of ['', '/data', '/export', '/download']) { const r = await api('GET', `/api/jobs/${j.id}${suffix}`); assert.equal(r.status, 200, suffix); check(r, 'job' + (suffix || ' status')); }
  console.log('[INV-SURFACE-38] responses naming a local path:', [...named].join(', '));
  const exp = JSON.parse((await api('GET', `/api/jobs/${j.id}/export`)).text);
  assert.equal(exp.filename, `${j.id}.csv`);
  if (exp.file) assert.ok(path.resolve(exp.file).startsWith(path.resolve(downloads) + path.sep) || path.resolve(exp.file).startsWith(path.resolve(stateDir) + path.sep), exp.file);
  for (const name of [`..\\${j.id}.csv`, `../private/connection.json`, `..%5Cprivate%5Cconnection.json`, `${j.id}.csv.json`, `C:\\Windows\\win.ini`, `\\\\?\\${downloads}\\${j.id}.csv`, `${j.id}.CSV`, `${j.id}.csv `, `${j.id}.csv::$DATA`])
    assert.equal((await api('GET', `/api/jobs/${j.id}/download?name=${encodeURIComponent(name)}`)).status, 404, name);
  const ok = await api('GET', `/api/jobs/${j.id}/download?name=${encodeURIComponent(`${j.id}.csv`)}`);
  assert.equal(ok.status, 200); assert.match(ok.text, /Invented Person/);
});

// DEFECT-SURFACE-05 (minor, fixed Dec 3 2026): the MCP schemas accept any-case UUIDs (z.string().uuid()), but the job route only
// matched lowercase hex, so an upper-case job ID that the tool accepted was answered "Endpoint not found". The ID part of the route
// now accepts A-F too; the store lookup stays exact, so an upper-case ID is "Job not found" unless a job has exactly that ID.
const JOB_NOT_FOUND = 'Job not found. Completed files remain in downloads after a restart.';
test('INV-SURFACE-40 | TESTED | every job ID the MCP job schemas accept reaches the job route | DEFECT-SURFACE-05 fixed Dec 3 2026', async () => {
  const r = await api('GET', `/api/jobs/${'abcdef00-0000-4000-8000-000000000999'.toUpperCase()}`);
  assert.notEqual(JSON.parse(r.text).message, 'Endpoint not found.');
});
test('DEFECT-SURFACE-05 pinned: an upper-case or mixed-case job ID reaches the job route and is looked up exactly (Job not found, never the lower-case job)', async () => {
  const id = '0f0e0d0c-0b0a-4909-8807-0605040302ab';
  app.store.save({id, filters: {report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'csv'}, state: 'failed', code: 'X', message: 'Invented.', created_at: '2026-10-31T00:00:00.000Z'});
  const lower = await api('GET', `/api/jobs/${id}`);
  assert.equal(lower.status, 200); assert.equal(JSON.parse(lower.text).id, id);
  for (const other of [id.toUpperCase(), id.replace('ab', 'AB'), 'ABCDEF00-0000-4000-8000-000000000999']) for (const s of ['', '/data', '/export', '/download']) {
    const r = await api('GET', `/api/jobs/${other}${s}`);
    assert.equal(r.status, 404, other + s); assert.equal(JSON.parse(r.text).code, 'NOT_FOUND'); assert.equal(JSON.parse(r.text).message, JOB_NOT_FOUND, other + s);
  }
  // The suffixes stay case-sensitive, as before.
  for (const s of ['/DATA', '/Download', '/EXPORT']) assert.equal(JSON.parse((await api('GET', `/api/jobs/${id}${s}`)).text).message, 'Endpoint not found.', s);
});
// Guard for DEFECT-SURFACE-05. Oracle: the 1dda569 route pattern. For every path built from an ID part (random 30..40
// characters over hex digits of both cases, '-', 'g', 'G', '/', '%', '.') and a suffix in any case, a path the old pattern
// routed gets the same status, code and message as before against a fixed stored job and an unknown lower-case ID; a path only
// the new pattern routes (an upper-case hex letter in the ID) gets 404 Job not found; every other path stays Endpoint not found.
const OLD_ROUTE = /^\/api\/jobs\/([a-f0-9-]{36})(\/download|\/export|\/data)?$/;
const NEW_ROUTE = /^\/api\/jobs\/([a-fA-F0-9-]{36})(\/download|\/export|\/data)?$/;
test('DEFECT-SURFACE-05 guard | TESTED | lower-case and non-matching job paths answer exactly as with the 1dda569 route; only upper-case hex IDs change, to Job not found', async () => {
  const known = '0f0e0d0c-0b0a-4909-8807-0605040302cd';
  app.store.save({id: known, filters: {report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'csv'}, state: 'failed', code: 'X', message: 'Invented.', created_at: '2026-10-31T00:00:00.000Z'});
  const idPart = fc.oneof(
    fc.constant(known), fc.constant(known.toUpperCase()), fc.constant('abcdef00-0000-4000-8000-000000000999'),
    fc.string({unit: fc.constantFrom(...'0123456789abcdefABCDEF-gG./'), minLength: 34, maxLength: 38}),
    fc.uuid().map(u => u.toUpperCase()), fc.uuid());
  const suffix = fc.constantFrom('', '/download', '/export', '/data', '/DATA', '/Export', '/x', '/');
  let routedOld = 0, routedNewOnly = 0, unrouted = 0;
  await fc.assert(fc.asyncProperty(idPart, suffix, async (idp, s) => {
    const p = `/api/jobs/${idp}${s}`;
    if (!/^[\x21-\x7e]+$/.test(p) || /%/.test(p)) return;
    const r = await api('GET', p), body = JSON.parse(r.text || '{}');
    if (OLD_ROUTE.test(p)) {
      routedOld++;
      if (idp === known && s === '') { assert.equal(r.status, 200); assert.equal(body.id, known); }
      else if (idp !== known) { assert.equal(r.status, 404); assert.equal(body.message, JOB_NOT_FOUND, p); }
    } else if (NEW_ROUTE.test(p)) {
      routedNewOnly++; assert.equal(r.status, 404, p); assert.equal(body.code, 'NOT_FOUND'); assert.equal(body.message, JOB_NOT_FOUND, p);
    } else { unrouted++; assert.equal(body.message, 'Endpoint not found.', p); }
  }), {numRuns: 400});
  assert.ok(routedOld > 20 && routedNewOnly > 20 && unrouted > 20, JSON.stringify({routedOld, routedNewOnly, unrouted}));
});

// INV-SURFACE-39. Domain: every reachable combination of {export running, Connect in progress (never both: Connect refuses while
// busy)} x {sign-in hold} x {review hold} = 12 states, each with POST /api/service/stop, POST /admin/shutdown and (when work is
// running) POST /api/service/stop {"force_after_review":true}: 32 requests (server.mjs:305-318, 621-635). The fake surface always
// reports "unsafe", so a refusal for any other reason proves the work/hold check fired first.
// Refinement learned: force_after_review is a documented escape hatch that skips the hold and surface checks (server.mjs:301-304,
// 622-623) but never a running export or Connect; the last step proves that it is accepted with both holds active.
test('INV-SURFACE-39 | PROVED-EXHAUSTIVE | stop and handover are refused while an export runs, a Connect is in progress, or a sign-in or review hold is active; force_after_review overrides only the holds', async () => {
  const states = [...product(['none', 'running', 'connecting'], [false, true], [false, true])];
  let n = 0;
  const refuse = async (url, body, reason, what) => {
    const r = await api('POST', url, body);
    assert.equal(r.status, 409, `${what}: ${r.text}`); assert.equal(JSON.parse(r.text).reason, reason, what); n++;
    assert.equal(app.queue.closing, false);
  };
  for (const [work, signIn, review] of states) {
    const what = `${work} signIn=${signIn} review=${review}`;
    let open = null;
    if (work === 'running') {
      ctl.block = deferred();
      await api('POST', '/api/data/refresh', {report: 'census', start_date: '2026-08-01', end_date: '2026-08-31', programs: ['ALL'], max_age_minutes: 0});
      for (let i = 0; i < 400 && !app.store.count(['running']); i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(app.store.count(['running']), 1, what);
    }
    if (work === 'connecting') {
      ctl.connectGate = deferred(); const before = ctl.connects;
      open = api('POST', '/api/session/open');
      for (let i = 0; i < 400 && ctl.connects === before; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(ctl.connects, before + 1, what);
    }
    if (signIn) app.queue.startHold('sign_in', {code: 'SIGN_IN_REQUIRED'});
    if (review) app.queue.startHold('report_review', {code: 'PROOF_REVIEW'});
    const busy = work !== 'none', held = busy || signIn || review;
    const reason = held ? 'work_or_hold_active' : 'proof_surface_unsafe';
    await refuse('/api/service/stop', undefined, reason, 'stop ' + what);
    await refuse('/admin/shutdown', undefined, reason, 'handover ' + what);
    if (busy) await refuse('/api/service/stop', {force_after_review: true}, 'work_or_hold_active', 'forced stop ' + what);
    // Tear down to the idle baseline.
    if (ctl.block) { ctl.block.resolve(); ctl.block = null; for (let i = 0; i < 400 && app.store.count(['running']); i++) await new Promise(r => setTimeout(r, 10)); }
    if (ctl.connectGate) { ctl.connectGate.resolve({state: 'ready'}); ctl.connectGate = null; await open; }
    for (let i = 0; i < 400 && app.queue.busy; i++) await new Promise(r => setTimeout(r, 10));
    if (app.queue.paused) app.queue.resume({reviewed: true});
    assert.equal(app.queue.paused, false, 'baseline ' + what);
  }
  assert.equal(n, 12 * 2 + 8);
  // The escape hatch: both holds active, nothing running, a person forces the stop after review.
  app.queue.startHold('sign_in', {code: 'SIGN_IN_REQUIRED'}); app.queue.startHold('report_review', {code: 'PROOF_REVIEW'});
  const r = await api('POST', '/api/service/stop', {force_after_review: true});
  assert.equal(r.status, 200); assert.deepEqual(JSON.parse(r.text), {state: 'stopping', forced_after_review: true});
  assert.equal(app.queue.closing, true);
  // While stopping, every POST is refused before it acts.
  assert.equal((await api('POST', '/api/data/refresh', {report: 'census', start_date: '2026-07-01', end_date: '2026-07-31', programs: ['ALL']})).status, 503);
  for (let i = 0; i < 500 && app.server.listening; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(app.server.listening, false); stopped = true;
});
