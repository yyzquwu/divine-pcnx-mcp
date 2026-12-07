// Invariant proofs, area SURFACE: client.mjs (the MCP process's link to the local service) and paths.mjs.
// Every collaborator is injected: no connection file, no launcher, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fc, product} from './prop.mjs';
import {createClient, connectionFile} from './client.mjs';
import {isFullyQualifiedWindows, envPath} from './paths.mjs';

const A = {base: 'http://127.0.0.1:4127', token: 'a'.repeat(64)}, B = {base: 'http://127.0.0.1:4128', token: 'b'.repeat(64)};
const transport = code => Object.assign(new TypeError('fetch failed'), {cause: {code}});
const respond = kind => kind === 'refused' ? Promise.reject(transport('ECONNREFUSED')) : kind === 'reset' ? Promise.reject(transport('ECONNRESET'))
  : Promise.resolve(Response.json(kind === 200 ? {ok: true} : {code: kind === 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR', message: 'synthetic'}, {status: kind}));

// INV-SURFACE-10. Domain (client.mjs:73-145): connection reads scripted as every sequence of 3 outcomes from {missing, A, B}
// (27), every pair of transport outcomes {refused, reset, 401, 200} (16), every pair of launcher outcomes {ok, fail} (4), and
// three request kinds (GET, saved-read POST, job-creating POST): 5,184 scripted calls. Unscripted reads fail; an unscripted
// fetch answers 200. Bound: one api call; the client holds no timer, so a call that ends has done all its work.
test('INV-SURFACE-10 | PROVED-BOUNDED | one call starts the service at most twice, sends at most two requests, and never resends a job-creating POST after a failure that may follow acceptance', async () => {
  const urls = [['/api/status', undefined], ['/api/patient/data', {patid: '000999'}], ['/api/data/refresh', {report: 'census'}]];
  let runs = 0;
  for (const [reads, fetches, starts, [url, body]] of product([...product(['missing', 'A', 'B'], ['missing', 'A', 'B'], ['missing', 'A', 'B'])], [...product(['refused', 'reset', 401, 200], ['refused', 'reset', 401, 200])], [...product(['ok', 'fail'], ['ok', 'fail'])], urls)) {
    const r = [...reads], f = [...fetches], s = [...starts];
    let started = 0, sent = 0;
    const api = createClient({
      read: async () => { const x = r.shift() ?? 'missing'; if (x === 'missing') throw Object.assign(new Error('missing'), {code: 'ENOENT'}); return JSON.stringify(x === 'A' ? A : B); },
      start: async () => { started++; if ((s.shift() ?? 'fail') === 'fail') throw new Error('launcher failed'); },
      fetch: async () => { sent++; return respond(f.shift() ?? 200); },
    });
    let error = null;
    try { await api(url, body); } catch (e) { error = e; }
    runs++;
    const ctx = `${reads} ${fetches} ${starts} ${url}`;
    assert.ok(started <= 2, `starts ${started}: ${ctx}`);
    assert.ok(sent <= 2, `requests ${sent}: ${ctx}`);
    if (url === '/api/data/refresh' && fetches[0] === 'reset' && sent > 0) assert.equal(sent, 1, `resent a job-creating POST: ${ctx}`);
    if (error) assert.match(error.code, /^(SERVICE_UNAVAILABLE|TRANSPORT_ERROR|REQUEST_TIMEOUT|UNAUTHORIZED|INTERNAL_ERROR|INVALID_CONNECTION|HTTP_ERROR)$/, ctx);
  }
  assert.equal(runs, 27 * 16 * 4 * 3);
});

// INV-SURFACE-11. Argument (client.mjs:80-85): restart() is `starting ||= (...)`, cleared only in finally, so callers that arrive
// while a launch is in flight await the same promise; get() shares `loading` the same way. Cross-check: waves of 1..12
// concurrent calls with a slow launcher, including a failed launch followed by a later wave.
test('INV-SURFACE-11 | PROVED-BY-ARGUMENT | concurrent calls that find no service share one launch; a failed launch does not block the next one and never starts a second copy in parallel', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 12}), fc.boolean(), async (k, firstFails) => {
    let ready = false, starts = 0, inFlight = 0, maxInFlight = 0, failNext = firstFails;
    const api = createClient({
      read: async () => { if (!ready) throw new Error('missing'); return JSON.stringify(A); },
      start: async () => { starts++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise(r => setTimeout(r, 5)); inFlight--; if (failNext) { failNext = false; throw new Error('launcher failed'); } ready = true; },
      fetch: async () => Response.json({ok: true}),
    });
    const wave = await Promise.allSettled(Array.from({length: k}, () => api('/api/status')));
    assert.equal(starts, 1); assert.equal(maxInFlight, 1);
    assert.ok(wave.every(x => x.status === (firstFails ? 'rejected' : 'fulfilled')));
    if (firstFails) {
      const again = await Promise.allSettled(Array.from({length: k}, () => api('/api/status')));
      assert.equal(starts, 2); assert.equal(maxInFlight, 1); assert.ok(again.every(x => x.status === 'fulfilled'));
    }
  }), {numRuns: 40});
});

// INV-SURFACE-12. Argument (client.mjs:135-136): an error message is copied only after every occurrence of the token is replaced
// and the service base is replaced; the code is copied only when it is an upper-case identifier that does not contain the token.
// The server issues 64 lowercase hex characters (server.mjs:40), which can never be a substring of the two replacement texts.
// Cross-check: messages with the token, its pieces and the base spliced in anywhere.
test('INV-SURFACE-12 | PROVED-BY-ARGUMENT | an error from the service never carries a server-issued token or the service address to the caller', async () => {
  const hex = fc.stringMatching(/^[0-9a-f]{64}$/);
  await fc.assert(fc.asyncProperty(hex, fc.array(fc.oneof(fc.string(), fc.constant('TOKEN'), fc.constant('BASE')), {maxLength: 8}), fc.integer({min: 400, max: 599}), async (token, parts, status) => {
    const c = {base: 'http://127.0.0.1:4127', token};
    const message = parts.map(p => p === 'TOKEN' ? token : p === 'BASE' ? c.base : p).join('');
    const api = createClient({read: async () => JSON.stringify(c), start: async () => {}, fetch: async () => Response.json({code: 'X_' + token.toUpperCase().slice(0, 8), message}, {status: status === 401 ? 400 : status})});
    const e = await api('/api/status').then(() => null, x => x);
    assert.ok(e);
    assert.ok(!e.message.includes(token) && !e.message.includes(c.base));
    assert.ok(!String(e.code).includes(token));
  }), {numRuns: 300});
});

// INV-SURFACE-13. Domain: every string of 0..5 tokens over {C:, c, :, \, /, ., .., ?, srv, space, CON, ::$DATA} (271,453 strings)
// (paths.mjs:6-27). Claim: every string isFullyQualifiedWindows accepts resolves to the same path whatever the current directory
// and current drive; envPath returns it unchanged, gives undefined only for '', and refuses everything else with INVALID_CONFIG.
// paths.mjs has no root to stay inside: it only refuses values that would resolve against the process directory.
// COUNTEREXAMPLE (DEFECT-SURFACE-02): the bare device prefix \\?\ (alone, or followed only by separators) passes DEVICE
// (paths.mjs:6) but path.win32.resolve treats it as root-relative: C:\? on drive C, D:\? on drive D.
const pathTokens = ['C:', 'c', ':', '\\', '/', '.', '..', '?', 'srv', ' ', 'CON', '::$DATA'];
const driveDependent = () => {
  const bad = [];
  const walk = (s, d) => { if (s && isFullyQualifiedWindows(s) && path.win32.resolve('C:\\alpha\\cwd', s) !== path.win32.resolve('D:\\beta', s)) bad.push(s); if (d < 5) for (const t of pathTokens) walk(s + t, d + 1); };
  walk('', 0);
  return bad;
};
// Fixed Dec 3 2026 (DEFECT-SURFACE-02 = DEFECT-STORE-04): DEVICE now requires something other than separators after the prefix.
test('INV-SURFACE-13 | PROVED-EXHAUSTIVE | an accepted configuration path never depends on the current directory or drive | DEFECT-SURFACE-02 fixed Dec 3 2026', () => {
  assert.deepEqual(driveDependent(), []);
});
test('DEFECT-SURFACE-02 pinned: the bare device prefix \\\\?\\ (plus separators) is refused (it resolves against the current drive); real device paths are accepted', () => {
  for (const p of ['\\\\?\\', '\\\\?\\\\', '\\\\?\\/', '\\\\?\\\\\\/', '\\\\?\\//']) {
    assert.equal(isFullyQualifiedWindows(p), false, p);
    if (process.platform === 'win32') assert.throws(() => envPath('PCNX_STATE_DIR', {PCNX_STATE_DIR: p}), e => e.code === 'INVALID_CONFIG', p);
  }
  assert.equal(path.win32.resolve('D:\\beta', '\\\\?\\'), 'D:\\?'); // why it is refused
  for (const p of ['\\\\?\\C:\\pcnx', '\\\\?\\UNC\\server\\share\\pcnx', '\\\\?\\.', '\\\\?\\\\x', '\\\\?\\/x', '\\\\?\\Volume{0f0e0d0c-0b0a-4909-8807-060504030201}\\pcnx']) assert.equal(isFullyQualifiedWindows(p), true, p);
});
// Guard for DEFECT-SURFACE-02. Oracle: isFullyQualifiedWindows exactly as at commit 1dda569, frozen here. Over the whole
// 271,453-string domain of INV-SURFACE-13 the new rule differs from the old on exactly the three recorded strings, each of
// them drive-dependent; every other string is accepted or refused exactly as before.
const OLD_DEVICE = /^\\\\\?\\/;
const oldFullyQualified = p => typeof p === 'string' && (/^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\/]+[\\/]+[^\\/]+/.test(p) || OLD_DEVICE.test(p));
test('DEFECT-SURFACE-02 guard | PROVED-EXHAUSTIVE | over the 271,453-string domain the new rule differs from the frozen 1dda569 rule on exactly the three bare device prefixes', () => {
  const changed = [];
  let total = 0;
  const walk = (s, d) => { total++; if (isFullyQualifiedWindows(s) !== oldFullyQualified(s)) changed.push(s); if (d < 5) for (const t of pathTokens) walk(s + t, d + 1); };
  walk('', 0);
  assert.equal(total, 271453);
  assert.deepEqual(changed, ['\\\\?\\', '\\\\?\\\\', '\\\\?\\/']);
  for (const s of changed) assert.equal(oldFullyQualified(s), true);
  // Outside the token domain: random strings behind the prefix differ only when the rest is separators only.
  fc.assert(fc.property(fc.string({unit: fc.constantFrom('\\', '/', '?', 'C', ':', '.', 'x', ' ', '\n', '\u0000'), maxLength: 8}), rest => {
    const s = '\\\\?\\' + rest;
    assert.equal(isFullyQualifiedWindows(s), oldFullyQualified(s) && !/^[\\/]*$/.test(rest), JSON.stringify(s));
  }), {numRuns: 3000});
});
test('INV-SURFACE-13b | PROVED-EXHAUSTIVE | envPath returns accepted values unchanged, undefined only for the empty string, and refuses every other value with INVALID_CONFIG; accepted values outside the bare device prefix are drive-independent', () => {
  const tokens = pathTokens;
  let total = 0, accepted = 0;
  // envPath is checked on strings of 0..4 tokens (22,621; envPath is `isFullyQualified` plus an empty check, paths.mjs:20-27,
  // so its answer follows from the acceptance test, which the drive sweep covers to 5 tokens).
  const visit = (s, depth) => {
    total++;
    const ok = isFullyQualifiedWindows(s);
    if (depth <= 4) {
      let got, err = null;
      try { got = envPath('X', {X: s}); } catch (e) { err = e; }
      if (s === '') { assert.equal(got, undefined); return; }
      if (process.platform === 'win32') {
        if (ok) { assert.equal(got, s); accepted++; } else assert.equal(err?.code, 'INVALID_CONFIG', JSON.stringify(s));
      }
    }
    if (ok && !/^\\\\\?[\\/]+$/.test(s)) {
      const a = path.win32.resolve('C:\\alpha\\cwd', s), b = path.win32.resolve('D:\\beta', s), c = path.win32.resolve('\\\\host\\share\\gamma', s);
      if (a !== b || b !== c) assert.fail(`${JSON.stringify(s)} resolves differently: ${a} | ${b} | ${c}`);
    }
  };
  const walk = (prefix, depth) => { visit(prefix, depth); if (depth < 5) for (const t of tokens) walk(prefix + t, depth + 1); };
  walk('', 0);
  assert.equal(total, (12 ** 6 - 1) / 11);
  if (process.platform === 'win32') assert.ok(accepted > 0);
});

// INV-SURFACE-14. Domain: PCNX_CONNECTION_FILE and PCNX_STATE_DIR each in {unset, '', relative, drive-relative, root-relative,
// drive-absolute, UNC} (49 environments) (client.mjs:37-40).
test('INV-SURFACE-14 | PROVED-EXHAUSTIVE | the connection file location is always fully qualified or refused; it never resolves against the current directory', () => {
  const values = [undefined, '', 'rel\\c.json', 'C:rel', '\\root\\c.json', 'C:\\synthetic\\state', '\\\\srv\\share\\state'];
  let n = 0;
  for (const [f, s] of product(values, values)) {
    const env = {...(f !== undefined ? {PCNX_CONNECTION_FILE: f} : {}), ...(s !== undefined ? {PCNX_STATE_DIR: s} : {})};
    let got, err = null;
    try { got = connectionFile(env); } catch (e) { err = e; }
    n++;
    if (err) { assert.equal(err.code, 'INVALID_CONFIG'); continue; }
    if (process.platform === 'win32') assert.ok(isFullyQualifiedWindows(got), `${JSON.stringify(env)} -> ${got}`);
    if (f) assert.equal(got, f); else assert.match(got, /[\\/]private[\\/]connection\.json$/);
  }
  assert.equal(n, 49);
});
