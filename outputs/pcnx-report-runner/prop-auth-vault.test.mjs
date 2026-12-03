// Auth bug properties, part 5: the vault helper pipe (vault-worker.mjs). The real VaultWorker runs against a fake child
// process whose stdout is a real stream.PassThrough (so Node's own UTF-8 decoder is in the loop) and whose timing is
// driven by node:test mock timers. No PowerShell, no real vault, no files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fc } from './prop.mjs';
import { runs } from './prop-auth-support.mjs';
import { VaultWorker } from './vault-worker.mjs';

const TIMED_OUT = 'Encrypted configuration operation timed out.';
// A helper process: it becomes ready `startup` ms after launch, then answers each line `op` ms after it can read it.
// Replies are written to a real PassThrough as raw bytes, cut into the given chunk sizes (which may split a UTF-8 sequence).
function helper({ startup = 0, op = 0, chunks = [], answer = input => ({ ok: true, raw: JSON.parse(input).raw }) } = {}) {
  const child = new EventEmitter();
  const stream = () => Object.assign(new EventEmitter(), { unref() {}, setEncoding() {}, resume() {}, destroy() {} });
  child.stdout = new PassThrough(); child.stdout.unref = () => {};
  child.stderr = stream();
  child.killed = false; child.kill = () => { child.killed = true; }; child.unref = () => {};
  const launchedAt = Date.now();
  let busyUntil = launchedAt + startup;
  child.stdin = Object.assign(stream(), {
    write(line) {
      const at = Math.max(Date.now(), busyUntil) + op; busyUntil = at;
      setTimeout(() => {
        const bytes = Buffer.from(JSON.stringify(answer(line.trim())) + '\n', 'utf8');
        let i = 0, k = 0;
        while (i < bytes.length) { const n = Math.max(1, chunks.length ? chunks[k++ % chunks.length] : bytes.length); child.stdout.write(bytes.subarray(i, i + n)); i += n; }
      }, at - Date.now());
    },
  });
  return child;
}
const settle = async (t, ms) => { for (let left = ms; left > 0; left -= 5) { t.mock.timers.tick(5); await new Promise(r => setImmediate(r)); } await new Promise(r => setImmediate(r)); };

// ---- B-DOC-269: replies decoded across arbitrary chunk boundaries, one request at a time, each with its own answer ----
const payload = fc.oneof(fc.string({ unit: 'grapheme', maxLength: 30 }), fc.constantFrom('é', '日本語', '😀👍🏽', 'Ω≈ç√', 'line\nbreak', '\u2028sep'), fc.jsonValue({ maxDepth: 2 }));
test('B-DOC-269 | for any payloads (any Unicode, split into reply chunks of any byte sizes, including inside a UTF-8 sequence) and any number of concurrent requests, each request settles once with exactly its own value, in order', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await fc.assert(fc.asyncProperty(fc.array(payload, { minLength: 1, maxLength: 4 }), fc.array(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 5 }), async (values, chunks) => {
    const child = helper({ op: 1, chunks });
    const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: 1000 });
    const got = values.map(() => 'never settled');
    values.forEach((v, i) => w.request(JSON.stringify({ mode: 'load', name: 'test', raw: JSON.stringify(v) })).then(x => { got[i] = { ok: x }; }, e => { got[i] = { err: e.message }; }));
    await settle(t, 40); // every reply is due well within 40 ms; a request still unsettled then has lost its reply
    // The helper protocol is JSON, so the value a caller gets back is the JSON round trip of what was saved (-0 becomes 0).
    assert.deepEqual(got, values.map(v => ({ ok: JSON.parse(JSON.stringify(v)) })), JSON.stringify({ values, chunks }));
    w.close();
  }), { numRuns: runs(150), examples: [[[{ n: 1, text: 'Divine — café\nline' }, { n: 2, text: 'Divine — café\nline' }], [12, 1000]]] }); // vault-worker.test.mjs's example
});

// ---- B-HIST-068: the helper's cold start counts against each operation's deadline -------------------------------------
// DEFECT-AUTH-08. VaultWorker starts one timer per request when the request is written (vault-worker.mjs:28); for the
// first request that is right after launch, so the PowerShell cold start is charged to the operation. Under load a cold
// start near the 15 s deadline fails an ordinary operation. The dev branch (fe56670) times startup separately.
const TIMEOUT = 100;
test('B-HIST-068 | OPEN DEFECT | an operation that the helper answers within the operation deadline succeeds, whatever the helper\'s startup time up to its own startup allowance', { todo: 'DEFECT-AUTH-08' }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 * TIMEOUT }), fc.integer({ min: 0, max: TIMEOUT - 10 }), async (startup, op) => {
    const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => helper({ startup, op }), timeout: TIMEOUT });
    const r = w.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(x => ({ ok: x }), e => ({ err: e.message }));
    await settle(t, startup + op + 20);
    assert.deepEqual(await r, { ok: 'v' }, JSON.stringify({ startup, op }));
    w.close();
  }), { numRuns: runs(60), examples: [[TIMEOUT + 50, 1]] });
});
test('DEFECT-AUTH-08 pin | a helper that needs 150 ms to start and 1 ms to answer fails a 100 ms operation with the timeout message, and the helper is killed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const child = helper({ startup: 150, op: 1 });
  const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: TIMEOUT });
  const r = w.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(x => ({ ok: x }), e => ({ err: e.message }));
  await settle(t, 200);
  assert.deepEqual(await r, { err: TIMED_OUT });
  assert.equal(child.killed, true);
  // The same operation on a warm helper (startup already over) succeeds: the failure is the cold start alone.
  const warm = helper({ startup: 0, op: 1 });
  const w2 = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => warm, timeout: TIMEOUT });
  const r2 = w2.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(x => ({ ok: x }), e => ({ err: e.message }));
  await settle(t, 20);
  assert.deepEqual(await r2, { ok: 'v' });
  w2.close();
});
