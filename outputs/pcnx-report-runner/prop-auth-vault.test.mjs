// Auth bug properties, part 5: the vault helper pipe (vault-worker.mjs). The real VaultWorker runs against a fake child
// process whose stdout is a real stream.PassThrough (so Node's own UTF-8 decoder is in the loop) and whose timing is
// driven by node:test mock timers. No PowerShell, no real vault, no files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fc } from './prop.mjs';
import { runs } from './prop-auth-support.mjs';
import { VaultWorker, VAULT_STARTUP_TIMEOUT_MS } from './vault-worker.mjs';

const TIMED_OUT = 'Encrypted configuration operation timed out.';
const STARTUP_TIMED_OUT = 'Encrypted configuration worker startup timed out.';
const CANNOT = 'Cannot access encrypted configuration under this Windows account.';
// The start-up probe VaultWorker writes before the first operation (0.19, DEFECT-AUTH-08). Vault.ps1 answers it with
// {"ok":false}: an unknown mode, refused before any file access.
const PROBE = '{"mode":"ready"}';
// A helper process: it becomes ready `startup` ms after launch, then answers each line `op` ms after it can read it
// (the start-up probe `probe` ms after, with {"ok":false}, as Vault.ps1 does). Probes are counted in child.probes.
// Replies are written to a real PassThrough as raw bytes, cut into the given chunk sizes (which may split a UTF-8 sequence).
function helper({ startup = 0, op = 0, probe = 0, chunks = [], answer = input => ({ ok: true, raw: JSON.parse(input).raw }) } = {}) {
  const child = new EventEmitter();
  const stream = () => Object.assign(new EventEmitter(), { unref() {}, setEncoding() {}, resume() {}, destroy() {} });
  child.stdout = new PassThrough(); child.stdout.unref = () => {};
  child.stderr = stream();
  child.killed = false; child.kill = () => { child.killed = true; }; child.unref = () => {};
  child.probes = 0; child.lines = [];
  const launchedAt = Date.now();
  let busyUntil = launchedAt + startup;
  child.stdin = Object.assign(stream(), {
    write(line) {
      if (line.trim() === PROBE) {
        child.probes++;
        const at = Math.max(Date.now(), busyUntil) + probe; busyUntil = at;
        setTimeout(() => child.stdout.write('{"ok":false}\n'), at - Date.now());
        return;
      }
      child.lines.push(line.trim());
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


// ---- B-HIST-068: the helper's cold start counted against each operation's deadline -----------------------------------
// DEFECT-AUTH-08, fixed Dec 3 2026. VaultWorker used to start one timer per request when the request was written; for the
// first request that was right after launch, so the PowerShell cold start was charged to the operation. Now the first
// request on a new helper first writes the start-up probe (VaultWorker.start), timed by its own deadline
// (VAULT_STARTUP_TIMEOUT_MS, 45 s), and only then the operation, under the unchanged operation deadline.
const TIMEOUT = 100;
test('B-HIST-068 DEFECT-AUTH-08 | TESTED, fixed Dec 3 2026 | an operation that the helper answers within the operation deadline succeeds, whatever the helper\'s startup time up to its own startup allowance', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 * TIMEOUT }), fc.integer({ min: 0, max: TIMEOUT - 10 }), async (startup, op) => {
    const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => helper({ startup, op }), timeout: TIMEOUT });
    const r = w.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(x => ({ ok: x }), e => ({ err: e.message }));
    await settle(t, startup + op + 20);
    assert.deepEqual(await r, { ok: 'v' }, JSON.stringify({ startup, op }));
    w.close();
  }), { numRuns: runs(60), examples: [[TIMEOUT + 50, 1]] });
});
test('DEFECT-AUTH-08 pin | fixed Dec 3 2026: a helper that needs 150 ms to start and 1 ms to answer now completes a 100 ms operation, with one start-up probe and no kill; the same operation on a warm helper succeeds as before', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const child = helper({ startup: 150, op: 1 });
  const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: TIMEOUT });
  const r = w.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(x => ({ ok: x }), e => ({ err: e.message }));
  await settle(t, 200);
  assert.deepEqual(await r, { ok: 'v' });
  assert.equal(child.killed, false);
  assert.equal(child.probes, 1);
  w.close();
  const warm = helper({ startup: 0, op: 1 });
  const w2 = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => warm, timeout: TIMEOUT });
  const r2 = w2.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(x => ({ ok: x }), e => ({ err: e.message }));
  await settle(t, 20);
  assert.deepEqual(await r2, { ok: 'v' });
  w2.close();
});
test('DEFECT-AUTH-08 | one start-up is shared by the requests queued behind the first: three requests on a helper that needs 150 ms to start all succeed in order, with exactly one probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const child = helper({ startup: 150, op: 1 });
  const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: TIMEOUT });
  const got = ['a', 'b', 'c'].map(v => w.request(JSON.stringify({ mode: 'load', name: 'test', raw: JSON.stringify(v) })).then(x => ({ ok: x }), e => ({ err: e.message })));
  await settle(t, 200);
  assert.deepEqual(await Promise.all(got), [{ ok: 'a' }, { ok: 'b' }, { ok: 'c' }]);
  assert.equal(child.probes, 1); assert.equal(child.lines.length, 3); assert.equal(child.killed, false);
  w.close();
});
test('DEFECT-AUTH-08 | start-up has its own bounded deadline: a helper that never becomes ready fails the first request with the start-up message at the start-up deadline, writes no operation, is killed, and the queued requests get the ordinary closed-helper message; the production defaults are 45 s start-up and 15 s per operation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const child = helper({ startup: 1e9, op: 1 });
  const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: TIMEOUT, startupTimeout: 300 });
  const at = [];
  const got = ['a', 'b', 'c'].map(v => w.request(JSON.stringify({ mode: 'load', name: 'test', raw: JSON.stringify(v) })).then(x => ({ ok: x }), e => { at.push(Date.now()); return { err: e.message }; }));
  await settle(t, 295);
  assert.equal(at.length, 0, 'nothing settles before the start-up deadline');
  await settle(t, 20);
  assert.deepEqual(await Promise.all(got), [{ err: STARTUP_TIMED_OUT }, { err: CANNOT }, { err: CANNOT }]);
  assert.equal(child.killed, true); assert.equal(w.closed, true); assert.equal(child.probes, 1); assert.deepEqual(child.lines, []);
  const d = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => helper() });
  assert.equal(VAULT_STARTUP_TIMEOUT_MS, 45000); assert.equal(d.startupTimeout, 45000); assert.equal(d.timeout, 15000);
  d.close();
});
// The longest any single request can now wait on a cold helper: the start-up deadline plus the operation deadline
// (45 s + 15 s = 60 s in production, was 15 s). Here with 300 ms + 100 ms: whatever the start-up time, answer kind and
// answer time, the first request settles no later than 400 ms after it is written.
test('DEFECT-AUTH-08 | worst case: the first request on a cold helper settles within the start-up deadline plus the operation deadline, for any start-up time and any answer (or none)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 700 }), fc.integer({ min: 0, max: 250 }), fc.constantFrom('ok', 'fail', 'never'), async (startup, op, kind) => {
    const child = helper({ startup, op, answer: input => kind === 'fail' ? { ok: false } : { ok: true, raw: JSON.parse(input).raw } });
    if (kind === 'never') { const write = child.stdin.write; child.stdin.write = line => { if (line.trim() === PROBE) write(line); }; }
    const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: TIMEOUT, startupTimeout: 300 });
    const t0 = Date.now(); let settledAt = null;
    w.request(JSON.stringify({ mode: 'load', name: 'test', raw: '"v"' })).then(() => { settledAt = Date.now(); }, () => { settledAt = Date.now(); });
    await settle(t, 420);
    assert.ok(settledAt !== null && settledAt - t0 <= 300 + TIMEOUT + 5, JSON.stringify({ startup, op, kind, settled: settledAt && settledAt - t0 }));
    w.close();
  }), { numRuns: runs(80), examples: [[299, 99, 'never'], [301, 0, 'ok'], [299, 99, 'ok']] });
});

// ---- DEFECT-AUTH-08 guard: today's worker as the oracle ---------------------------------------------------------------
// VaultWorkerToday is vault-worker.mjs at 92c33ea, verbatim (class renamed). The scripted helper answers the start-up
// probe as Vault.ps1 does ({"ok":false}, `probe` ms after it can read it) and each operation line by its script: ok (the
// request's own value), fail ({"ok":false}), garbage (not JSON), extra (a valid reply plus a second line), silent (never
// answers again), exit (process exit), error (child 'error' event); replies cut into arbitrary chunks.
class VaultWorkerToday {
  constructor(script,dir,{launch,timeout=15000}={}){
    this.timeout=timeout;this.tail=Promise.resolve();this.output='';this.closed=false;
    this.child=launch('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-Mode','worker','-Path',dir],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    this.child.on('error',()=>this.close());this.child.on('exit',()=>this.close());
    if(!this.child.stdin||!this.child.stdout||!this.child.stderr){this.close();return;}
    for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.on('error',()=>this.close());
    this.child.stdout.setEncoding('utf8');this.child.stderr.resume();
    this.child.stdout.on('data',chunk=>{
      this.output+=chunk;
      if(this.output.length>32*1024*1024)return this.close();
      const end=this.output.indexOf('\n');if(end<0)return;
      const line=this.output.slice(0,end);this.output=this.output.slice(end+1);
      const pending=this.pending;
      if(!pending||this.output.trim())return this.close();
      this.pending=null;
      clearTimeout(pending.timer);
      try{const result=JSON.parse(line);if(result.ok!==true)throw Error();pending.resolve(JSON.parse(result.raw));}
      catch{pending.reject(Error('Cannot access encrypted configuration under this Windows account.'));}
    });
    this.child.unref();for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.unref?.();
  }
  request(input){
    const run=()=>new Promise((resolve,reject)=>{
      if(this.closed){reject(Error('Cannot access encrypted configuration under this Windows account.'));return;}
      const timer=setTimeout(()=>this.close('Encrypted configuration operation timed out.'),this.timeout);
      this.pending={resolve,reject,timer};this.child.stdin.write(input+'\n');
    });
    const result=this.tail.then(run);this.tail=result.then(()=>{},()=>{});return result;
  }
  close(message='Cannot access encrypted configuration under this Windows account.'){
    if(this.closed)return;this.closed=true;this.output='';
    if(this.pending){clearTimeout(this.pending.timer);this.pending.reject(Error(message));this.pending=null;}
    this.child.stdin?.destroy();this.child.kill();
  }
}
function scripted({ startup, probe = 0, script, chunks = [] }) {
  const child = new EventEmitter();
  const stream = () => Object.assign(new EventEmitter(), { unref() {}, setEncoding() {}, resume() {}, destroy() {} });
  child.stdout = new PassThrough(); child.stdout.unref = () => {};
  child.stderr = stream(); child.unref = () => {};
  child.killed = false; child.probes = 0; child.lines = [];
  let dead = false, hung = false, n = 0, busyUntil = Date.now() + startup;
  child.kill = () => { child.killed = true; dead = true; };
  const send = text => { const bytes = Buffer.from(text, 'utf8'); let i = 0, k = 0; while (i < bytes.length) { const m = Math.max(1, chunks.length ? chunks[k++ % chunks.length] : bytes.length); child.stdout.write(bytes.subarray(i, i + m)); i += m; } };
  const later = (at, fn) => setTimeout(() => { if (!dead) fn(); }, at - Date.now());
  child.stdin = Object.assign(stream(), {
    write(line) {
      if (dead || hung) return;
      const text = line.trim();
      if (text === PROBE) { child.probes++; const at = Math.max(Date.now(), busyUntil) + probe; busyUntil = at; later(at, () => send('{"ok":false}\n')); return; }
      child.lines.push(text);
      const b = script[n++] ?? { kind: 'silent', op: 0 };
      if (b.kind === 'silent') { hung = true; return; }
      const at = Math.max(Date.now(), busyUntil) + b.op; busyUntil = at;
      later(at, () => {
        const reply = JSON.stringify({ ok: true, raw: JSON.parse(text).raw }) + '\n';
        if (b.kind === 'ok') send(reply);
        else if (b.kind === 'fail') send('{"ok":false}\n');
        else if (b.kind === 'garbage') send('not json\n');
        else if (b.kind === 'extra') send(reply + 'extra\n');
        else if (b.kind === 'exit') { dead = true; child.emit('exit', 1); }
        else if (b.kind === 'error') child.emit('error', new Error('helper failed'));
      });
    },
  });
  return child;
}
const HORIZON = 900;
async function scenario(t, Worker, sc) {
  t.mock.timers.reset(); t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const child = scripted({ startup: sc.startup, probe: sc.probe, chunks: sc.chunks, script: sc.warm ? [{ kind: 'ok', op: sc.warmOp }, ...sc.script] : sc.script });
  const w = new Worker('X:\\fake\\Vault.ps1', 'X:\\fake', { launch: () => child, timeout: TIMEOUT });
  const req = v => w.request(JSON.stringify({ mode: 'load', name: 'test', raw: JSON.stringify(v) }));
  let warmup = null;
  if (sc.warm) { req('warm-up').then(x => { warmup = { ok: x }; }, e => { warmup = { err: e.message }; }); await settle(t, 250); }
  const start = Date.now(), got = sc.issues.map(() => 'pending');
  sc.issues.forEach(({ offset, value }, i) => setTimeout(() => req(value).then(x => { got[i] = { ok: x, at: Date.now() - start }; }, e => { got[i] = { err: e.message, at: Date.now() - start }; }), offset));
  await settle(t, HORIZON);
  const out = { warmup, got, lines: child.lines.length, killed: child.killed, closed: w.closed };
  w.close(); t.mock.timers.reset();
  return out;
}
const value = fc.oneof(fc.string({ maxLength: 12 }), fc.integer(), fc.constantFrom('café — 日本語', 'line\nbreak', null, true), fc.jsonValue({ maxDepth: 1 }));
const step = fc.record({ kind: fc.oneof({ arbitrary: fc.constant('ok'), weight: 5 }, { arbitrary: fc.constantFrom('fail', 'garbage', 'extra', 'silent', 'exit', 'error'), weight: 2 }), op: fc.oneof({ arbitrary: fc.integer({ min: 0, max: 40 }), weight: 4 }, { arbitrary: fc.integer({ min: 0, max: 2 * TIMEOUT }), weight: 1 }) });
const issues = fc.array(fc.record({ offset: fc.integer({ min: 0, max: 120 }), value }), { minLength: 1, maxLength: 4 });
const chunksArb = fc.array(fc.integer({ min: 1, max: 9 }), { maxLength: 3 });
// Warm helper: start-up and a first request are over (both workers answered it). Every later sequence of requests, at
// any times, with any answers, must settle exactly as today: same values or messages, at the same moments, same lines
// written, same kill and close.
test('DEFECT-AUTH-08 guard | on a warm helper every sequence of requests (any timing, any answer, crash, garbage, extra output, hang or late answer) settles exactly as with today\'s worker: same values and messages at the same moments, same operation lines, same kill and close', async t => {
  let compared = 0;
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 60 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 30 }), fc.array(step, { maxLength: 5 }), issues, chunksArb, async (startup, probe, warmOp, script, iss, chunks) => {
    const sc = { warm: true, startup, probe, warmOp, script, issues: iss, chunks };
    const today = await scenario(t, VaultWorkerToday, sc), now = await scenario(t, VaultWorker, sc);
    assert.deepEqual(today.warmup, { ok: 'warm-up' }); assert.deepEqual(now.warmup, { ok: 'warm-up' });
    assert.ok(!today.got.includes('pending'), 'the horizon covers every request');
    assert.deepEqual(now, today, JSON.stringify(sc));
    compared++;
  }), { numRuns: runs(250) });
  assert.ok(compared > 0);
});
// Cold helper whose first operation finishes inside today's deadline (or never answers, which times out in both): same
// values and messages in the same order, same lines, same kill and close. Settle moments may differ by the probe time.
test('DEFECT-AUTH-08 guard | on a cold helper whose start-up plus first answer finish inside today\'s operation deadline (or whose first operation never answers), every sequence settles with the same values and messages as with today\'s worker, the same operation lines, kill and close', async t => {
  let compared = 0;
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: TIMEOUT - 1 }), fc.integer({ min: 0, max: 3 }), fc.array(step, { minLength: 1, maxLength: 5 }), issues, chunksArb, async (startup, probe, script, iss, chunks) => {
    const first = Math.min(...iss.map(i => i.offset));
    fc.pre(script[0].kind === 'silent' || Math.max(first, startup) + script[0].op - first < TIMEOUT);
    const sc = { warm: false, startup, probe, script, issues: iss, chunks };
    const today = await scenario(t, VaultWorkerToday, sc), now = await scenario(t, VaultWorker, sc);
    const strip = o => ({ ...o, got: o.got.map(g => g === 'pending' ? g : (({ at, ...r }) => r)(g)) });
    assert.ok(!today.got.includes('pending'), 'the horizon covers every request');
    assert.deepEqual(strip(now), strip(today), JSON.stringify(sc));
    compared++;
  }), { numRuns: runs(250) });
  assert.ok(compared > 0);
});
