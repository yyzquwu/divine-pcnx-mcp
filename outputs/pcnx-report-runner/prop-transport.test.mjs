// Properties of client.mjs's loopback transport (node:http with a keep-alive pool, replacing fetch).
// Every service here is a throwaway node:http server on 127.0.0.1 port 0 with synthetic data; nothing reaches the live service.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {fc} from './prop.mjs';
import {createClient, loopbackFetch} from './client.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'a'.repeat(64);
const json = (res, code, data) => { res.writeHead(code, {'Content-Type': 'application/json'}); res.end(JSON.stringify(data)); };

// A service that numbers its connections and the requests on each one. handle(req, res, info) may misbehave.
async function service(t, handle, {keepAliveTimeout} = {}) {
  const s = http.createServer();
  if (keepAliveTimeout) s.keepAliveTimeout = keepAliveTimeout;
  let connections = 0, open = 0;
  const log = [];
  s.on('connection', sock => { sock.cid = ++connections; sock.n = 0; open++; sock.once('close', () => open--); });
  s.on('request', (req, res) => {
    const info = {url: req.url, method: req.method, cid: req.socket.cid, nth: ++req.socket.n, token: req.headers['x-pcnx-token']};
    log.push(info);
    let body = ''; req.setEncoding('utf8'); req.on('data', c => body += c);
    req.on('end', () => { info.body = body; handle(req, res, info); });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const close = async () => { s.closeAllConnections(); if (s.listening) await new Promise(r => s.close(r)); };
  t.after(close);
  return {base: `http://127.0.0.1:${s.address().port}`, log, close, connections: () => connections, open: () => open, server: s};
}
const client = (base, opts = {}) => createClient({read: async () => JSON.stringify({base, token: TOKEN}), start: async () => assert.fail('unexpected startup'), ...opts});
const KINDS = {get: ['/api/status', undefined], read: ['/api/patient/data', {patid: '000999'}], job: ['/api/jobs', {report: 'fictional'}]};

test('TRANSPORT-01 | a job-creating POST reaches the service at most once and always on its own new connection; GETs and saved reads reach it at most twice', async t => {
  let action = 'ok';
  const svc = await service(t, (req, res, info) => {
    if (action === 'reset') return req.socket.destroy();
    if (action === 'cut') { res.writeHead(200, {'Content-Type': 'application/json', 'Content-Length': '64'}); res.write('{"x":'); return setTimeout(() => req.socket.destroy(), 5); }
    if (action === 'stall') return;
    json(res, 200, {ok: true, cid: info.cid});
  });
  const api = client(svc.base);
  await fc.assert(fc.asyncProperty(fc.array(fc.record({kind: fc.constantFrom('get', 'read', 'job'), action: fc.constantFrom('ok', 'ok', 'reset', 'cut', 'stall'), gap: fc.constantFrom(0, 0, 20)}), {minLength: 1, maxLength: 6}), async steps => {
    for (const {kind, action: a, gap} of steps) {
      action = a;
      const [url, body] = KINDS[kind], before = svc.log.length, conns = svc.connections();
      const r = await api(url, body, {timeout: a === 'stall' ? 120 : 20000}).then(v => ({v}), e => ({e})); // short deadline only where the service stalls
      const seen = svc.log.slice(before);
      assert.ok(seen.every(x => x.url === url));
      if (kind === 'job') {
        assert.equal(seen.length, 1, `job sent ${seen.length} times on ${a}`);
        assert.equal(seen[0].nth, 1, 'a job POST must ride a connection of its own');
        assert.equal(svc.connections(), conns + 1);
      } else assert.ok(seen.length >= 1 && seen.length <= 2, `${kind} sent ${seen.length} times`);
      if (a === 'ok') assert.equal(r.v?.ok, true, `${kind} failed: ${r.e?.code}`);
      else {
        assert.ok(r.e, `${kind} ${a} should fail`);
        assert.equal(r.e.code, a === 'stall' ? 'REQUEST_TIMEOUT' : 'TRANSPORT_ERROR');
        assert.equal(r.e.message.includes('may still have been accepted'), kind === 'job');
      }
      if (gap) await delay(gap);
    }
  }), {numRuns: 30});
});

test('TRANSPORT-02 | a kept-alive socket is reused while idle under 2 s, replaced after, and calls spaced around the service keep-alive timeout never fail', async t => {
  const svc = await service(t, (_, res, info) => json(res, 200, {cid: info.cid}));
  const api = client(svc.base);
  const a = await api('/api/status'), b = await api('/api/patient/data', {});
  assert.equal(b.cid, a.cid, 'a quick second call reuses the socket');
  await delay(2100);
  const c = await api('/api/status');
  assert.notEqual(c.cid, a.cid, 'a socket idle past the reuse window is not reused');
  await delay(50);
  assert.equal(svc.open(), 1, 'the expired socket was closed by the client');

  // The real service keeps the Node default (5 s). Spaced 5.5 s and 6 s apart, every call gets a fresh connection and succeeds once.
  const d = await service(t, (_, res, info) => json(res, 200, {cid: info.cid}));
  const apiD = client(d.base);
  for (const gap of [0, 5500, 6000]) { await delay(gap); assert.ok((await apiD('/api/status')).cid); }
  assert.equal(d.log.length, 3); assert.equal(d.connections(), 3);

  // Worst case: a service that closes idle sockets just after the client's 2 s window. Gaps on both sides of it.
  const e = await service(t, (_, res, info) => json(res, 200, {cid: info.cid}), {keepAliveTimeout: 2150});
  const apiE = client(e.base);
  await apiE('/api/status');
  for (const gap of [1850, 1950, 2050, 2150, 2250, 2600]) { await delay(gap); assert.ok((await apiE(gap % 2 ? '/api/status' : '/api/patient/data', gap % 2 ? undefined : {})).cid, `gap ${gap}`); }
  assert.equal(e.log.length, 7, 'no call needed a retry');
});

test('TRANSPORT-03 | a pooled socket the service drops before answering costs a GET or saved read its single retry and never touches a job POST', async t => {
  // Drops the second request on every reused connection, exactly what a socket closed by the service looks like to the client.
  const svc = await service(t, (req, res, info) => { if (info.nth > 1) return req.socket.destroy(); json(res, 200, {ok: true}); });
  const api = client(svc.base);
  for (const kind of ['get', 'read', 'job', 'get', 'job', 'read']) {
    await api('/api/status');
    const before = svc.log.length;
    assert.deepEqual(await api(...KINDS[kind]), {ok: true}, kind);
    const seen = svc.log.slice(before);
    assert.equal(seen.length, kind === 'job' ? 1 : 2, kind);
    assert.ok(seen.at(-1).nth === 1);
  }
});

test('TRANSPORT-04 | idle kept-alive sockets never keep a process alive: a client script and mcp.mjs both exit when their work or stdin ends', async t => {
  const svc = await service(t, (_, res) => json(res, 200, {state: 'ready', synthetic: true}));
  const dir = mkdtempSync(path.join(tmpdir(), 'pcnx-transport-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'connection.json');
  writeFileSync(file, JSON.stringify({base: svc.base, token: TOKEN}));
  const env = {...process.env, PCNX_CONNECTION_FILE: file, PCNX_TOOLSET: ''};
  const exited = (child, ms) => new Promise((resolve, reject) => { const timer = setTimeout(() => { child.kill(); reject(new Error('process did not exit')); }, ms); child.once('exit', code => { clearTimeout(timer); resolve(code); }); });

  // A plain script: two calls, then nothing. It must end with its socket still idle in the pool.
  const script = `import {api} from ${JSON.stringify(new URL('./client.mjs', import.meta.url).href)};\nconst a = await api('/api/status'); await api('/api/status');\nprocess.stdout.write(JSON.stringify(a));\n`;
  const started = performance.now();
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {env, stdio: ['ignore', 'pipe', 'pipe']});
  let out = '', err = ''; child.stdout.on('data', c => out += c); child.stderr.on('data', c => err += c);
  assert.equal(await exited(child, 20000), 0, err);
  assert.equal(JSON.parse(out).state, 'ready');
  assert.equal(svc.connections(), 1, 'both calls shared one kept-alive connection');
  assert.ok(performance.now() - started < 15000);

  // mcp.mjs over stdio: one tool call, then stdin closes while the kept-alive socket is still open.
  const mcp = spawn(process.execPath, [path.join(root, 'mcp.mjs')], {env, stdio: ['pipe', 'pipe', 'ignore']});
  t.after(() => { if (mcp.exitCode === null) mcp.kill(); });
  const replies = new Map(); let buf = '';
  mcp.stdout.on('data', c => { buf += c; for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); if (m.id !== undefined) replies.set(m.id, m); } } });
  const reply = async id => { for (let i = 0; i < 3000 && !replies.has(id); i++) await delay(10); return replies.get(id); };
  mcp.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'transport-test', version: '1'}}}) + '\n');
  assert.ok(await reply(1), 'initialize answered');
  mcp.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
  const before = svc.log.length;
  mcp.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'pcnx_status', arguments: {}}}) + '\n');
  const r = await reply(2);
  assert.ok(r?.result, 'tools/call answered');
  assert.ok(svc.log.slice(before).some(x => x.url === '/api/status' && x.token === TOKEN));
  assert.ok(svc.open() >= 1, 'the kept-alive socket is open when stdin closes');
  const closedAt = performance.now();
  mcp.stdin.end();
  await exited(mcp, 10000);
  assert.ok(performance.now() - closedAt < 5000, 'mcp.mjs exited promptly after stdin closed');
});

test('TRANSPORT-05 | after a restart or handover while the caller stays up, the next call reaches the new service with the new connection', async t => {
  // Handover: the old service stops (its kept-alive socket dies), a new one publishes another port and token.
  const old = await service(t, (_, res) => json(res, 200, {server: 'old'}));
  let current = {base: old.base, token: TOKEN}, reads = 0, starts = 0;
  const next = await service(t, (req, res) => req.headers['x-pcnx-token'] === 'b'.repeat(64) ? json(res, 200, {server: 'next'}) : json(res, 401, {code: 'UNAUTHORIZED', message: 'synthetic'}));
  const api = createClient({read: async () => { reads++; return JSON.stringify(current); }, start: async () => { starts++; }});
  assert.equal((await api('/api/status')).server, 'old');
  assert.equal((await api('/api/patient/data', {})).server, 'old');
  await old.close();
  current = {base: next.base, token: 'b'.repeat(64)};
  assert.equal((await api('/api/status')).server, 'next');
  assert.equal((await api('/api/jobs', {report: 'fictional'})).server, 'next');
  assert.equal(starts, 0); assert.equal(reads, 2);

  // Same port and address, new token (service restarted in place, kept-alive socket still open to it): a 401 re-reads the file.
  let token = 'c'.repeat(64);
  const svc = await service(t, (req, res) => req.headers['x-pcnx-token'] === token ? json(res, 200, {ok: token[0]}) : json(res, 401, {code: 'UNAUTHORIZED', message: 'synthetic'}));
  const api2 = createClient({read: async () => JSON.stringify({base: svc.base, token}), start: async () => assert.fail('unexpected startup')});
  assert.deepEqual(await api2('/api/status'), {ok: 'c'});
  token = 'd'.repeat(64);
  assert.deepEqual(await api2('/api/status'), {ok: 'd'});

  // Service down and connection.json still pointing at it: refused, so the client starts it, then reaches the new one.
  const dead = await service(t, (_, res) => json(res, 200, {}));
  const up = await service(t, (_, res) => json(res, 200, {server: 'started'})); // bound before dead closes, so it cannot take dead's port
  await dead.close();
  let conn = {base: dead.base, token: TOKEN}, launched = 0;
  const api3 = createClient({read: async () => JSON.stringify(conn), start: async () => { launched++; conn = {base: up.base, token: TOKEN}; }});
  assert.equal((await api3('/api/jobs', {report: 'fictional'})).server, 'started');
  assert.equal(launched, 1); assert.equal(up.log.length, 1);
});

test('TRANSPORT-06 | large, chunked, non-JSON and redirect responses: bodies arrive whole, errors are classified as before and a redirect is never followed', async t => {
  const big = {state: 'complete', rows: Array.from({length: 2500}, (_, i) => ({patid: String(i).padStart(6, '0'), name: 'Synthetic ' + i, note: 'éz'.repeat(110)}))};
  const elsewhere = await service(t, (_, res) => json(res, 200, {followed: true}));
  let mode = 'big';
  const svc = await service(t, (req, res) => {
    if (mode === 'big') return json(res, 200, big);
    if (mode === 'chunked') { res.writeHead(200, {'Content-Type': 'application/json'}); const s = JSON.stringify(big); let i = 0; const step = () => { if (i >= s.length) return res.end(); res.write(s.slice(i, i += 65536)); setImmediate(step); }; return step(); }
    if (mode === 'text') { res.writeHead(200, {'Content-Type': 'text/plain'}); return res.end('synthetic text'); }
    if (mode === 'html500') { res.writeHead(500, {'Content-Type': 'text/html'}); return res.end('<p>synthetic</p>'); }
    if (mode === 'redirect') { res.writeHead(302, {Location: elsewhere.base + '/api/status'}); return res.end('{}'); }
  });
  const api = client(svc.base);
  for (const m of ['big', 'chunked']) { mode = m; for (const [url, body] of [KINDS.get, KINDS.read, KINDS.job]) assert.deepEqual(await api(url, body), big, `${m} ${url}`); }
  assert.ok(JSON.stringify(big).length > 500000);
  mode = 'text';
  await assert.rejects(api('/api/status'), e => e.code === 'INVALID_RESPONSE' && e.status === 200);
  mode = 'html500';
  await assert.rejects(api('/api/jobs', {}), e => e.code === 'HTTP_ERROR' && e.status === 500 && e.message === 'Local PCNX request failed (HTTP 500).');
  mode = 'redirect';
  await assert.rejects(api('/api/status'), e => e.code === 'TRANSPORT_ERROR');
  await assert.rejects(api('/api/jobs', {}), e => e.code === 'TRANSPORT_ERROR' && e.message.includes('may still have been accepted'));
  assert.equal(elsewhere.log.length, 0, 'a redirect is never followed');
});

test('TRANSPORT-07 | the transport talks only to http://127.0.0.1: every other address is refused before any connection is opened', async () => {
  const other = fc.oneof(
    fc.constantFrom('http://localhost:4127/api/status', 'http://127.0.0.2:4127/x', 'http://[::1]:4127/x', 'https://127.0.0.1:4127/x', 'http://example.com/x', 'http://user:pw@127.0.0.1:4127/x', 'ftp://127.0.0.1/x', 'not a url', 'http://127.0.0.1.example.com/x'),
    fc.webUrl().filter(u => { try { const x = new URL(u); return !(x.protocol === 'http:' && x.hostname === '127.0.0.1'); } catch { return true; } }));
  await fc.assert(fc.asyncProperty(other, async url => {
    const e = await loopbackFetch(url, {method: 'GET', headers: {'X-PCNX-Token': TOKEN}}).then(() => null, x => x);
    assert.ok(e instanceof TypeError && e.message === 'fetch failed', url);
    // No socket was opened: the cause is the refusal (or the URL parser), never a connection error.
    assert.ok(!/^E[A-Z]/.test(e.cause?.code ?? '') || e.cause.code === 'ERR_INVALID_URL', `${url}: ${e.cause?.code}`);
  }), {numRuns: 200});
});

test('TRANSPORT-08 | a timeout aborts headers or body, closes that socket, and a finished call\'s timer never touches the pooled socket later', async t => {
  let mode = 'ok';
  const svc = await service(t, (req, res, info) => {
    if (mode === 'stall') return;
    if (mode === 'stallBody') { res.writeHead(200, {'Content-Type': 'application/json'}); return res.write('{'); }
    json(res, 200, {cid: info.cid});
  });
  const api = client(svc.base, {timeout: 150});
  const a = await api('/api/status');
  await delay(250); // well past a's 150 ms timer
  const b = await api('/api/status');
  assert.equal(b.cid, a.cid, 'the pooled socket survived the earlier call\'s timer');
  for (const m of ['stall', 'stallBody']) {
    mode = m;
    const before = performance.now();
    await assert.rejects(api('/api/status'), e => e.code === 'REQUEST_TIMEOUT');
    await assert.rejects(api('/api/jobs', {}), e => e.code === 'REQUEST_TIMEOUT' && e.message.includes('may still have been accepted'));
    assert.ok(performance.now() - before < 2000);
    mode = 'ok';
    const c = await api('/api/status');
    assert.ok(c.cid > a.cid, 'the timed-out socket is not reused');
  }
});

test('TRANSPORT-09 | concurrent calls over the pool never cross answers', async t => {
  const svc = await service(t, (req, res, info) => setTimeout(() => json(res, 200, {echo: req.headers['x-pcnx-requested-by'] ?? null, body: info.body}), Math.random() * 15));
  const api = client(svc.base);
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom('get', 'read', 'job'), fc.integer({min: 0, max: 1e6})), {minLength: 1, maxLength: 24}), async calls => {
    const out = await Promise.all(calls.map(([kind, n]) => api(KINDS[kind][0], KINDS[kind][1] && {...KINDS[kind][1], n}, {requestedBy: 'caller-' + n})));
    out.forEach((r, i) => { const [kind, n] = calls[i]; assert.equal(r.echo, 'caller-' + n); assert.equal(r.body, kind === 'get' ? '' : JSON.stringify({...KINDS[kind][1], n})); });
  }), {numRuns: 25});
});
