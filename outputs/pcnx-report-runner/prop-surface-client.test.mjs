// Bug-history property tests, area SURFACE: client.mjs (the MCP process's link to the local service) and its launcher.
// Every collaborator is injected or a throwaway loopback server on port 0; never the real service or connection file.
import test, {after, mock} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {fc} from './prop.mjs';
import {createClient, runLauncher, WORKFLOW_CLIENT_TIMEOUT_MS} from './client.mjs';

const A = {base: 'http://127.0.0.1:4127', token: 'a'.repeat(64)}, B = {base: 'http://127.0.0.1:4127', token: 'b'.repeat(64)};
// The read-only POST routes, as documented when the retry allowlist was introduced (0.17.x-0.18.45 release notes). Written
// out here, not read from client.mjs, so a route added to or dropped from the allowlist is caught.
const SAVED_READS = ['/api/patient/authorization-review', '/api/data/changes', '/api/data/readiness', '/api/patient/cohort', '/api/patient/activity', '/api/jobs/read',
  '/api/patient/documents/read', '/api/patient/data', '/api/patient/overview', '/api/patient/ids', '/api/patient/snapshots', '/api/patient/document-coverage', '/api/data/census',
  '/api/data/authorizations', '/api/data/eligibility', '/api/data/financial-eligibility', '/api/data/medications', '/api/data/diagnoses', '/api/data/plan-reviews',
  '/api/data/draft-documents', '/api/data/source-set', '/api/usage', '/api/data/changes-since', '/api/data/worklist', '/api/patient/match', '/api/data/authorization-scope'];
// Routes that create jobs, open PCNX or change state: never replayed after a failure that may follow delivery.
const UNSAFE = ['/api/data/refresh', '/api/data/fetch', '/api/data/live', '/api/patient/documents', '/api/session/open', '/api/eligibility/inquire', '/api/workflows',
  '/api/reports/billing-export', '/api/reports/export', '/api/reports/discover', '/api/admin/shutdown', '/api/data/refreshes'];
const GETS = ['/api/status', '/api/reports', '/api/jobs/00000000-0000-4000-8000-000000000999', '/api/data/snapshots'];

const cause = code => Object.assign(new TypeError('fetch failed'), {cause: {code}});
// A response whose body fails while it is read (the server dropped the socket after the headers).
const droppedBody = code => { const r = Response.json({}); Object.defineProperty(r, 'json', {value: () => Promise.reject(cause(code))}); return r; };

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-091 B-DOC-092. One call makes at most two HTTP requests, and a second request is made only when the first provably
// did not reach the service (refused connection; 401 with credentials that have since rotated), or the route is a read
// (GET or a read-only POST on the allowlist) and the failure was a disconnect (reset before a response, or a dropped body).
// Invalid JSON, validation errors, timeouts and unchanged 401s are never retried. The second attempt, when made, carries
// the current credentials. Job-creating POSTs are therefore never replayed after a possible acceptance.
const FAULTS = ['refused', 'reset', 'aborted', 'socket-body', 'reset-body', 'invalid-json', '400', '401-same', '401-rotated', '500', 'ok'];
const expectedAttempts = (url, post, fault) => {
  const read = !post || SAVED_READS.includes(url);
  if (fault === 'refused' || fault === '401-rotated') return 2;
  if (['reset', 'aborted', 'socket-body', 'reset-body'].includes(fault)) return read ? 2 : 1;
  return 1;
};
test('B-DOC-091 B-DOC-092 | a request is sent a second time only when it provably was not delivered, or when a read route lost its connection; never after a possible acceptance', async () => {
  const route = fc.oneof(fc.constantFrom(...SAVED_READS).map(u => [u, true]), fc.constantFrom(...UNSAFE).map(u => [u, true]), fc.constantFrom(...GETS).map(u => [u, false]));
  await fc.assert(fc.asyncProperty(route, fc.constantFrom(...FAULTS), async ([url, post], fault) => {
    let rotated = false, sent = [];
    const api = createClient({
      read: async () => JSON.stringify(rotated ? B : A),
      start: async () => {},
      fetch: async (u, init) => {
        sent.push(init.headers['X-PCNX-Token']);
        if (sent.length > 1) return Response.json({ok: true});
        switch (fault) {
          case 'refused': throw cause('ECONNREFUSED');
          case 'reset': throw cause('ECONNRESET');
          case 'aborted': throw cause('UND_ERR_SOCKET');
          case 'socket-body': return droppedBody('UND_ERR_SOCKET');
          case 'reset-body': return droppedBody('ECONNRESET');
          case 'invalid-json': return new Response('{not json', {status: 200, headers: {'content-type': 'application/json'}});
          case '401-same': return Response.json({code: 'UNAUTHORIZED', message: 'x'}, {status: 401});
          case '401-rotated': rotated = true; return Response.json({code: 'UNAUTHORIZED', message: 'x'}, {status: 401});
          case '400': return Response.json({code: 'INVALID_REQUEST', message: 'bad'}, {status: 400});
          case '500': return Response.json({code: 'INTERNAL_ERROR', message: 'x'}, {status: 500});
          default: return Response.json({ok: true});
        }
      },
    });
    let error = null;
    try { await api(url, post ? {report: 'census', patid: '000999'} : undefined); } catch (e) { error = e; }
    const want = expectedAttempts(url, post, fault);
    assert.equal(sent.length, want, `${fault} ${post ? 'POST' : 'GET'} ${url}`);
    if (want === 2) assert.equal(error, null);
    if (fault === '401-rotated') assert.deepEqual(sent, [A.token, B.token]);
    if (want === 1 && fault !== 'ok') {
      assert.ok(error, fault);
      if (post && !SAVED_READS.includes(url) && /reset|aborted|socket/.test(fault)) assert.match(error.message, /may still have been accepted/);
    }
  }), {examples: [[['/api/data/refresh', true], 'reset'], [['/api/patient/data', true], 'socket-body'], [['/api/data/fetch', true], 'socket-body']]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-065. /api/workflows used the default short timeout. For every route and option set, each request's abort budget is
// the per-call override when given, else 240 s (sessionTimeout) for session open, else max(timeout, 65 s) for workflows,
// else the client timeout.
test('B-HIST-065 | every request uses its documented time budget: per-call override, session open, workflows (at least 65 s), else the client default', async () => {
  const real = AbortSignal.timeout, seen = [];
  AbortSignal.timeout = ms => { seen.push(ms); return real.call(AbortSignal, 600000); };
  try {
    await fc.assert(fc.asyncProperty(fc.constantFrom('/api/workflows', '/api/session/open', '/api/status', '/api/data/fetch', '/api/workflows/status', '/api/workflowsx'), fc.option(fc.integer({min: 1, max: 200000}), {nil: undefined}),
      fc.option(fc.integer({min: 1, max: 120000}), {nil: undefined}), fc.option(fc.integer({min: 1, max: 400000}), {nil: undefined}), async (url, call, timeout, sessionTimeout) => {
        seen.length = 0;
        const api = createClient({read: async () => JSON.stringify(A), start: async () => {}, fetch: async () => Response.json({ok: true}), ...(timeout ? {timeout} : {}), ...(sessionTimeout ? {sessionTimeout} : {})});
        await api(url, url === '/api/status' ? undefined : {}, call ? {timeout: call} : {});
        const t = timeout ?? 10000, st = sessionTimeout ?? 240000;
        assert.deepEqual(seen, [call ?? (url === '/api/session/open' ? st : url === '/api/workflows' ? Math.max(t, WORKFLOW_CLIENT_TIMEOUT_MS) : t)]);
      }), {examples: [['/api/workflows', undefined, undefined, undefined]]});
    assert.equal(WORKFLOW_CLIENT_TIMEOUT_MS, 65000);
  } finally { AbortSignal.timeout = real; }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-093. Real fetch against throwaway loopback servers on port 0. For every server behaviour: a body that stalls after
// the headers, a redirect to another local server, invalid JSON carrying secrets, or an error message carrying the token:
// the call settles within the deadline (plus slack), the token never reaches anything but the service, a job-creating POST
// is never sent twice, and no response-body secret appears in the error.
const servers = [];
const listen = handler => new Promise(resolve => { const s = http.createServer(handler); servers.push(s); s.listen(0, '127.0.0.1', () => resolve(s)); });
after(() => Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); }))));
test('B-DOC-093 | stalled bodies time out, redirects are refused so the token stays on the service, and invalid or hostile responses never leak their body', async () => {
  const elsewhere = [];
  const trap = await listen((req, res) => { elsewhere.push(req.headers['x-pcnx-token'] ?? null); res.end('{}'); });
  const trapBase = `http://127.0.0.1:${trap.address().port}`;
  let behaviour = null, secret = '', hits = 0;
  const svc = await listen((req, res) => {
    hits++;
    req.resume();
    if (behaviour === 'stall') { res.writeHead(200, {'content-type': 'application/json'}); res.write('{"rows":['); return; }
    if (behaviour === 'redirect') { res.writeHead(302, {location: `${trapBase}/api/status`}); res.end(); return; }
    if (behaviour === 'redirect307') { res.writeHead(307, {location: `${trapBase}/api/data/refresh`}); res.end(); return; }
    if (behaviour === 'invalid') { res.writeHead(200, {'content-type': 'application/json'}); res.end(`{"x": ${secret}`); return; }
    if (behaviour === 'error') { res.writeHead(422, {'content-type': 'application/json'}); res.end(JSON.stringify({code: 'BAD', message: `rejected ${secret} with token ${conn.token}`})); return; }
    res.end('{"ok":true}');
  });
  const conn = {base: `http://127.0.0.1:${svc.address().port}`, token: 'c'.repeat(64)};
  const deadline = 150;
  await fc.assert(fc.asyncProperty(fc.constantFrom('stall', 'redirect', 'redirect307', 'invalid', 'error'), fc.string({minLength: 6, maxLength: 20}).map(s => 'S3CRET' + s.replace(/\W/g, 'q') + 'C:\\private\\000999'),
    fc.constantFrom(['/api/status', undefined], ['/api/data/refresh', {report: 'census'}], ['/api/patient/data', {patid: '000999'}]), async (b, s, [url, body]) => {
      behaviour = b; secret = s; hits = 0; elsewhere.length = 0;
      const api = createClient({read: async () => JSON.stringify(conn), start: async () => { throw new Error('no launch in tests'); }, timeout: deadline});
      const started = Date.now();
      const outcome = await Promise.race([api(url, body).then(() => ({ok: true}), e => ({e})), new Promise(r => setTimeout(() => r({hung: true}), deadline * 2 + 2000))]);
      assert.ok(!outcome.hung, `${b} ${url} did not settle`);
      assert.ok(Date.now() - started < deadline * 2 + 1500);
      assert.deepEqual(elsewhere, [], 'a request left the service');
      if (body && url === '/api/data/refresh') assert.equal(hits, 1, 'job-creating POST sent twice');
      assert.ok(outcome.e, `${b} should fail`);
      // An error answer's own message is passed on (redacted); every other body is never echoed.
      for (const leak of b === 'error' ? [conn.token, conn.base] : [s, conn.token, conn.base, 'S3CRET', '000999']) assert.ok(!outcome.e.message.includes(leak) && !String(outcome.e.code).includes(leak), `${b}: error carries ${leak}`);
      if (b === 'stall') assert.equal(outcome.e.code, 'REQUEST_TIMEOUT');
    }), {numRuns: Math.min(600, Number(process.env.PCNX_PROP_RUNS ?? 60))});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-094. The hidden launcher inherited pipes held open by the background service, so it hung. For every helper
// behaviour (exit with any code or a signal, an error event, a throwing spawn, a child that never closes, late events after
// the deadline): the helper is spawned hidden with ignored stdio; the call settles once, decided by the first exit/error
// before the deadline (exit 0 resolves without waiting for 'close'; anything else rejects SERVICE_UNAVAILABLE); with no
// event before the deadline it rejects as timed out and kills only its own helper, once; messages come from a fixed set.
test('B-DOC-094 | the launcher settles once, decided by the first exit or error before its deadline, never waits for close, and kills only its own helper on timeout', async () => {
  const event = fc.record({at: fc.integer({min: 0, max: 60}), kind: fc.constantFrom('exit0', 'exit1', 'exitnull', 'error', 'close')});
  // A ChildProcess emits 'error' at most once; each run gets its own mocked clock so no timer outlives its run.
  const events1 = fc.array(event, {maxLength: 4}).filter(es => es.filter(e => e.kind === 'error').length <= 1);
  {
    await fc.assert(fc.asyncProperty(events1, fc.integer({min: 1, max: 50}), fc.boolean(), async (events, timeout, throwOnSpawn) => {
      mock.timers.enable({apis: ['setTimeout']});
      try {
      const child = new EventEmitter(); let kills = 0, opts = null;
      child.kill = () => { kills++; };
      const spawn = (cmd, args, o) => { assert.equal(cmd, 'helper.exe'); assert.deepEqual(args, ['-x']); opts = o; if (throwOnSpawn) throw new Error('spawn EPERM C:\\private\\x'); return child; };
      for (const e of throwOnSpawn ? [] : events) setTimeout(() => {
        if (e.kind === 'error') child.emit('error', new Error('helper failed at C:\\private\\000999'));
        else if (e.kind === 'close') child.emit('close', 0);
        else child.emit('exit', e.kind === 'exit0' ? 0 : e.kind === 'exit1' ? 1 : null, e.kind === 'exitnull' ? 'SIGTERM' : null);
      }, e.at);
      let settled = 0, result;
      const p = runLauncher('helper.exe', ['-x'], {spawn, timeout}).then(() => { settled++; result = 'ok'; }, e => { settled++; result = e; });
      mock.timers.tick(200);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      await p;
      assert.equal(settled, 1);
      if (result !== 'ok') assert.equal(result.cause, undefined, 'the helper error must not ride along');
      if (throwOnSpawn) { assert.equal(result.code, 'SERVICE_UNAVAILABLE'); assert.equal(result.message, 'PCNX service launcher failed.'); return; }
      assert.deepEqual({windowsHide: opts.windowsHide, stdio: opts.stdio}, {windowsHide: true, stdio: 'ignore'});
      const first = [...events].map((e, i) => ({...e, i})).filter(e => e.kind !== 'close' && e.at <= timeout).sort((a, b) => a.at - b.at || a.i - b.i)[0];
      if (!first) { assert.equal(result.message, 'PCNX service launcher timed out.'); assert.equal(kills, 1); return; }
      assert.equal(kills, 0);
      if (first.kind === 'exit0') assert.equal(result, 'ok');
      else { assert.equal(result.code, 'SERVICE_UNAVAILABLE'); assert.equal(result.message, 'PCNX service launcher failed.'); }
      } finally { mock.timers.reset(); }
    }), {examples: [[[{at: 1, kind: 'exit0'}], 20, false], [[], 20, false], [[{at: 30, kind: 'exit0'}], 20, false]]});
  }
});
