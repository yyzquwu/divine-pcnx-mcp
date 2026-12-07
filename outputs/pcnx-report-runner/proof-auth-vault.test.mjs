// Auth area, part 4: the encrypted-configuration plumbing (vault.mjs, vault-worker.mjs). VaultWorker takes an
// injectable launcher, so the real class runs against a fake child process; no PowerShell is started in this file
// (the real DPAPI round trip is proof-auth-vault-ps.test.mjs, run through the limiter).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fc, exploreReplay } from './prop.mjs';
import { VaultWorker } from './vault-worker.mjs';
import { Vault } from './vault.mjs';

const DEPTH = Math.max(1, Number(process.env.PCNX_PROOF_DEPTH ?? 5) || 5);
const CANNOT = 'Cannot access encrypted configuration under this Windows account.', TIMED_OUT = 'Encrypted configuration operation timed out.';
const SECRET = 'S3CR3T-000999';

// The fake helper answers VaultWorker's start-up probe at once, as Vault.ps1 does ({"ok":false}; DEFECT-AUTH-08, 0.19),
// and does not count it in `writes`, so the explorations below run over a helper that is already started. The start-up
// itself is covered in prop-auth-vault.test.mjs.
function fakeChild() {
  const child = new EventEmitter();
  const stream = () => Object.assign(new EventEmitter(), { unref() {}, setEncoding() {}, resume() {}, destroy() { this.destroyed = true; } });
  child.stdin = Object.assign(stream(), { writes: [], write(d) { if (d === '{"mode":"ready"}\n') { child.stdout.emit('data', '{"ok":false}\n'); return; } this.writes.push(d); } });
  child.stdout = stream(); child.stderr = stream();
  child.killed = false; child.kill = () => { child.killed = true; }; child.unref = () => {};
  return child;
}
const flush = () => new Promise(r => setImmediate(r));

// Exploration over the real VaultWorker. Actions: req (a new request whose input carries a secret), ok (the helper
// answers the oldest written request with {ok:true, raw:{v:<its write number>, secret}}), bad ({ok:false}), garbage
// (not JSON), two (two lines in one chunk), partial (half a line), stray (a line when nothing is pending is covered by
// ok/bad with no write outstanding), exit, error, timeout (the operation timer fires; node:test mock timers).
const ACTIONS = ['req', 'ok', 'bad', 'garbage', 'two', 'partial', 'exit', 'error', 'timeout'];
function makeInstance(t) {
  return () => {
    t.mock.timers.reset(); t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = fakeChild(), launches = [];
    const w = new VaultWorker('X:\\fake\\Vault.ps1', 'X:\\fake\\dir', { launch: (exe, args, opts) => { launches.push({ exe, args, opts }); return child; }, timeout: 15000 });
    return { w, child, launches, results: [], answered: 0 };
  };
}
async function perform(h, a) {
  const line = s => h.child.stdout.emit('data', s);
  if (a === 'req') {
    const i = h.results.length; h.results.push('pending');
    h.w.request(JSON.stringify({ mode: 'load', name: 'login', raw: SECRET })).then(v => { h.results[i] = 'ok:' + JSON.stringify(v); }, e => { h.results[i] = 'err:' + e.message; });
  } else if (a === 'ok') { const v = h.child.stdin.writes.length; line(JSON.stringify({ ok: true, raw: JSON.stringify({ v, secret: SECRET }) }) + '\n'); }
  else if (a === 'bad') line('{"ok":false}\n');
  else if (a === 'garbage') line('not json ' + SECRET + '\n');
  else if (a === 'two') line('{"ok":false}\n{"ok":false}\n');
  else if (a === 'partial') line('{"ok":tr');
  else if (a === 'exit') h.child.emit('exit', 1);
  else if (a === 'error') h.child.emit('error', new Error('spawn failed ' + SECRET));
  else if (a === 'timeout') t_tick(h);
  await flush(); await flush();
}
let t_tick = () => {};
function observe(h) {
  return { writes: h.child.stdin.writes.length, results: [...h.results], closed: h.w.closed, killed: h.child.killed, buffered: h.w.output.length > 0, pending: !!h.w.pending };
}
function invariant(o) {
  const settled = o.results.filter(r => r !== 'pending').length;
  if (o.writes > settled + 1) return 'a second request was written before the first was answered';
  for (const [i, r] of o.results.entries()) {
    if (r.startsWith('ok:')) { const v = JSON.parse(r.slice(3)); if (v.v !== i + 1) return `request ${i} received the answer to write ${v.v}`; }
    if (r.startsWith('err:') && ![CANNOT, TIMED_OUT].includes(r.slice(4))) return 'an error message that is not one of the two fixed messages';
    if (r.startsWith('err:') && r.includes(SECRET)) return 'a secret in an error message';
  }
  if (o.closed !== o.killed) return 'closed and killed disagree';
  if (o.closed && o.results.includes('pending')) return 'a request still pending after the helper closed';
  return true;
}
const noBufferAfterClose = o => { const v = invariant(o); return v !== true ? v : o.closed && o.buffered ? 'output kept after close' : true; };
// Domain: every sequence of the 10 actions up to DEPTH (default 5, deep run 7). Each path is replayed on a fresh
// VaultWorker with a fresh fake child; states are merged on the observation above.
test('INV-AUTH-43 INV-AUTH-44 INV-AUTH-45 INV-AUTH-46 | PROVED-BOUNDED | the vault helper pipe carries one request at a time and answers each request with its own reply in order; every failure (bad reply, garbage, extra output, exit, spawn error, timeout) closes the helper, rejects every pending and later request with one of two fixed messages that never contain request or reply data, and kills the child', async t => {
  t_tick = () => t.mock.timers.tick(15000);
  const r = await exploreReplay({ make: makeInstance(t), dispose: h => { h.w.close(); }, perform, observe, actions: () => ACTIONS, invariant, maxDepth: DEPTH, maxStates: 200000 });
  console.log(`[INV-AUTH-43..46] depth ${DEPTH}: ${r.states} states, ${r.transitions} transitions, complete=${r.complete}`);
  t.mock.timers.reset();
  assert.equal(r.counterexample, null, r.counterexample && `${r.counterexample.reason} after ${JSON.stringify(r.counterexample.path)}`);
  assert.equal(r.complete, true);
});
// DEFECT-AUTH-06, fixed Dec 5 2026. close() cleared the receive buffer, but the stdout 'data' listener stayed attached
// and kept appending after close, so reply bytes that arrived after a close stayed in memory on the closed worker. The
// listener now returns at once when the worker is closed.
test('INV-AUTH-50 DEFECT-AUTH-06 | PROVED-BOUNDED, fixed Dec 5 2026 | a closed vault helper keeps no reply data in memory', async t => {
  t_tick = () => t.mock.timers.tick(15000);
  const r = await exploreReplay({ make: makeInstance(t), dispose: h => { h.w.close(); }, perform, observe, actions: () => ACTIONS, invariant: noBufferAfterClose, maxDepth: DEPTH, maxStates: 200000 });
  t.mock.timers.reset();
  assert.equal(r.counterexample, null, r.counterexample && `${r.counterexample.reason} after ${JSON.stringify(r.counterexample.path)}`);
});
test('DEFECT-AUTH-06 pin | fixed Dec 5 2026: after close, reply bytes without a final newline (or a second line) are not kept in the closed worker\'s buffer', () => {
  const child = fakeChild(), w = new VaultWorker('X:\\s.ps1', 'X:\\d', { launch: () => child });
  w.close();
  child.stdout.emit('data', JSON.stringify({ ok: true, raw: JSON.stringify({ password: SECRET }) }));
  child.stdout.emit('data', '\n{"ok":false}\n{"ok":tr');
  assert.equal(w.closed, true);
  assert.equal(w.output, '');
});
// ---- DEFECT-AUTH-06 guard: the worker at c2db977 as the oracle -----------------------------------------------------
// VaultWorkerC2db977 is vault-worker.mjs at c2db977 (after DEFECT-AUTH-08), verbatim apart from the class name and the
// two module constants written in. Every action path up to depth 4 (PCNX_PROOF_DEPTH in a deep run) is replayed on both
// workers: results, writes, closed, killed and pending must be equal after every step; only a closed worker's leftover
// buffer may differ.
const GUARD_DEPTH = Math.max(1, Number(process.env.PCNX_PROOF_DEPTH ?? 4) || 4);
class VaultWorkerC2db977 {
  constructor(script,dir,{launch,timeout=15000,startupTimeout=45000}={}){
    this.timeout=timeout;this.startupTimeout=startupTimeout;this.ready=false;this.tail=Promise.resolve();this.output='';this.closed=false;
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
      // The start-up probe: a JSON object with a boolean "ok" (Vault.ps1 sends {"ok":false}) means the helper is ready.
      if(pending.startup){let reply=null;try{reply=JSON.parse(line);}catch{}if(reply&&typeof reply==='object'&&typeof reply.ok==='boolean')return pending.resolve();pending.reject(Error('Cannot access encrypted configuration under this Windows account.'));return this.close();}
      try{const result=JSON.parse(line);if(result.ok!==true)throw Error();pending.resolve(JSON.parse(result.raw));}
      catch{pending.reject(Error('Cannot access encrypted configuration under this Windows account.'));}
    });
    // Pending operations have a referenced timeout; an idle helper cannot keep Node alive.
    this.child.unref();for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.unref?.();
  }
  // Runs once per helper, inside the request queue, so requests queued behind the first share one start-up. A start-up
  // that fails or runs out of time closes the helper; the requests queued behind it are then refused as after any close.
  start(){
    return new Promise((resolve,reject)=>{
      if(this.closed){reject(Error('Cannot access encrypted configuration under this Windows account.'));return;}
      const timer=setTimeout(()=>this.close('Encrypted configuration worker startup timed out.'),this.startupTimeout);
      this.pending={resolve,reject,timer,startup:true};this.child.stdin.write('{"mode":"ready"}\n');
    }).then(()=>{this.ready=true;});
  }
  request(input){
    const run=()=>new Promise((resolve,reject)=>{
      if(this.closed){reject(Error('Cannot access encrypted configuration under this Windows account.'));return;}
      const timer=setTimeout(()=>this.close('Encrypted configuration operation timed out.'),this.timeout);
      this.pending={resolve,reject,timer};this.child.stdin.write(input+'\n');
    });
    // A warm helper takes exactly the path it took before the start-up probe existed.
    const result=this.tail.then(()=>this.ready?run():this.start().then(run));this.tail=result.then(()=>{},()=>{});return result;
  }
  close(message='Cannot access encrypted configuration under this Windows account.'){
    if(this.closed)return;this.closed=true;this.output='';
    if(this.pending){clearTimeout(this.pending.timer);this.pending.reject(Error(message));this.pending=null;}
    this.child.stdin?.destroy();this.child.kill();
  }
}
test('DEFECT-AUTH-06 guard | PROVED-BOUNDED | over every action path up to the guard depth, the vault worker settles every request, writes, closes, kills and keeps a request pending exactly as the worker at c2db977 did; only what a closed worker keeps in its buffer differs', async t => {
  const both = () => {
    t.mock.timers.reset(); t.mock.timers.enable({ apis: ['setTimeout'] });
    const mk = W => { const child = fakeChild(); return { w: new W('X:\\fake\\Vault.ps1', 'X:\\fake\\dir', { launch: () => child, timeout: 15000 }), child, results: [] }; };
    return [mk(VaultWorker), mk(VaultWorkerC2db977)];
  };
  t_tick = () => t.mock.timers.tick(15000);
  const view = h => { const { buffered, ...o } = observe(h); return o; };
  let paths = 0, frontier = [[]];
  for (let depth = 0; depth <= GUARD_DEPTH; depth++) {
    const next = [];
    for (const path of frontier) {
      const [now, then] = both();
      for (const [i, a] of path.entries()) { await perform(now, a); await perform(then, a); assert.deepEqual(view(now), view(then), JSON.stringify(path.slice(0, i + 1))); }
      now.w.close(); then.w.close(); paths++;
      if (depth < GUARD_DEPTH) for (const a of ACTIONS) next.push([...path, a]);
    }
    frontier = next;
  }
  t.mock.timers.reset();
  assert.equal(paths, (ACTIONS.length ** (GUARD_DEPTH + 1) - 1) / (ACTIONS.length - 1));
});
test('INV-AUTH-47 | PROVED-BY-ARGUMENT | no request data ever reaches the helper\'s command line: the child is always launched as powershell.exe with fixed arguments (script, -Mode worker, -Path dir), whatever is later requested', async t => {
  // vault-worker.mjs:6: the only spawn, with an argument list built from the constructor's script and dir alone;
  // request() (:25-32) writes to stdin only.
  const launches = [], child = fakeChild();
  const w = new VaultWorker('X:\\s.ps1', 'X:\\d', { launch: (exe, args, opts) => { launches.push([exe, args, opts]); return child; } });
  fc.assert(fc.property(fc.string(), s => { w.request(s).catch(() => {}); }), { numRuns: 20 });
  w.close();
  assert.deepEqual(launches.map(([exe, args, opts]) => [exe, args, opts.windowsHide]), [['powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'X:\\s.ps1', '-Mode', 'worker', '-Path', 'X:\\d'], true]]);
});
test('INV-AUTH-48 | PROVED-BY-ARGUMENT | a vault entry name is one of login, session, test and maps to <dir>\\<name>.dpapi; any other name (traversal, case variant, empty, unicode) is refused before any helper is started', async () => {
  // vault.mjs:12-15 (a fixed includes() list); run() calls file(name) and checks the mode (:18-19) before creating a
  // worker (:21-22), so a refused name or mode never starts PowerShell.
  const v = new Vault('X:\\fake\\private');
  for (const name of ['login', 'session', 'test']) assert.equal(v.file(name), `X:\\fake\\private\\${name}.dpapi`);
  fc.assert(fc.property(fc.oneof(fc.string(), fc.constantFrom('../login', 'Login', 'LOGIN', 'login ', 'login.dpapi', '', 'test\u0000', 'ﬂogin', 'session/../login')), name => {
    if (['login', 'session', 'test'].includes(name)) return;
    assert.throws(() => v.file(name), /Invalid vault entry\./);
  }));
  for (const mode of ['worker', 'delete', '', 'LOAD', 'load ']) await assert.rejects(v.run(mode, 'test'), /Invalid vault operation\./);
  await assert.rejects(v.run('load', '../login'), /Invalid vault entry\./);
});
test('INV-AUTH-49 | PROVED-BY-ARGUMENT | data the vault cannot serialise (cyclic, BigInt) or that exceeds 16 MiB is refused with a fixed message that does not contain the data, before any helper is started', async () => {
  // vault.mjs:20: JSON.stringify in a try whose catch throws the fixed message; the size check is inside the same try.
  const v = new Vault('X:\\fake\\private');
  const cyclic = { password: SECRET }; cyclic.self = cyclic;
  for (const data of [cyclic, { password: SECRET, n: 10n }, { password: SECRET, pad: 'x'.repeat(16 * 1024 * 1024) }]) {
    await assert.rejects(v.run('save', 'test', data), e => e.message === 'Invalid data for encrypted configuration.' && !e.message.includes(SECRET));
  }
});
