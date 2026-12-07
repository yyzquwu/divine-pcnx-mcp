// The test-only vault seam in createServer (server.mjs `vault` option, test-vault.mjs) leaves production alone, and so
// does the test-only lease (test-vault.mjs TestKernel, the createTestServer default ownershipKernel).
// Node-only: the real Vault's and BillingKernel's PowerShell helpers are replaced by in-process fake children at the
// spawn boundary, and elsewhere the lease kernel is a plain object or the TestKernel, so this file starts no process. Fixtures are temporary folders; no real state is read.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, readFile, readdir, stat, realpath, writeFile} from 'node:fs/promises';
import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fc} from './prop.mjs';
import {createServer} from './server.mjs';
import {closeVaultWorkers} from './vault.mjs';
import {TestVault, TestKernel, kernelError, createTestServer} from './test-vault.mjs';
import {BillingKernel} from './billing-kernel.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const roots = [];
const fresh = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-prop-testvault-')); roots.push(d); return d; };
after(async () => { closeVaultWorkers(); await Promise.all(roots.map(d => rm(d, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}))); });
const runner = () => ({status: async () => ({state: 'ready'}), close: async () => {}});
const kernel = () => ({lease: async () => ({owner: {}, valid: () => true, release: async () => {}})});
const base = stateDir => ({port: 0, stateDir, downloads: path.join(stateDir, 'downloads'), runner: runner(), ownershipKernel: kernel(), alertWebhook: '', autoRecoverPollMs: 600000, autoRecoverDelays: [600000]});

// A fake PowerShell vault worker: answers each request line the way Vault.ps1 -Mode worker answers 'secure' (it creates
// the -Path folder, without the ACL change, and replies {"secured":true}).
const spawned = [];
const realSpawn = childProcess.spawn;
function fakeVaultChild(dir) {
  const child = new EventEmitter(), stdout = new EventEmitter(), stdin = new EventEmitter(), stderr = new EventEmitter();
  stdout.setEncoding = () => {}; stdout.unref = () => {}; stderr.resume = () => {}; stderr.unref = () => {}; stdin.unref = () => {};
  stdin.write = line => { const req = JSON.parse(line); if (req.mode === 'secure') mkdirSync(dir, {recursive: true}); setImmediate(() => stdout.emit('data', JSON.stringify({ok: true, raw: req.mode === 'secure' ? '{"secured":true}' : 'null'}) + '\n')); return true; };
  stdin.destroy = () => {};
  Object.assign(child, {stdin, stdout, stderr, unref: () => {}, kill: () => { child.killed = true; return true; }});
  return child;
}
// A fake billing-kernel.ps1 helper, for -Mode identity (answers one {pid, born}) and -Mode lease (answers
// {"locked":true}, then exits when its input is closed, as the real guardian does on 'release').
const kernelSpawns = [];
function fakeKernelChild(mode) {
  const child = new EventEmitter(), stdout = new EventEmitter(), stderr = new EventEmitter(), stdin = new EventEmitter();
  child.exitCode = null; stdin.writableEnded = false;
  const exit = () => { if (child.exitCode !== null) return; child.exitCode = 0; setImmediate(() => child.emit('exit', 0)); };
  stdin.write = line => { const req = JSON.parse(line); kernelSpawns.at(-1).input.push(req); setImmediate(() => stdout.emit('data', (mode === 'identity' ? JSON.stringify({pid: req.pid, born: '2026-12-03T00:00:00.0000000Z'}) : '{"locked":true}') + '\n')); return true; };
  stdin.end = data => { stdin.writableEnded = true; if (data) kernelSpawns.at(-1).input.push(data); exit(); };
  Object.assign(child, {stdin, stdout, stderr});
  return child;
}
childProcess.spawn = function (cmd, args, ...rest) {
  if (Array.isArray(args) && args.some(a => /(^|[\\/])Vault\.ps1$/i.test(String(a)))) { spawned.push({cmd, args}); return fakeVaultChild(String(args[args.indexOf('-Path') + 1])); }
  if (Array.isArray(args) && args.some(a => /(^|[\\/])billing-kernel\.ps1$/i.test(String(a)))) { const mode = String(args[args.indexOf('-Mode') + 1]); kernelSpawns.push({cmd, args, mode, input: []}); return fakeKernelChild(mode); }
  return realSpawn.call(this, cmd, args, ...rest);
};
syncBuiltinESMExports();
after(() => { childProcess.spawn = realSpawn; syncBuiltinESMExports(); });

// (a) Without the option, createServer constructs the real Vault for <stateDir>\private and calls secure() on it: the
// real VaultWorker asks for powershell.exe -File <runner>\Vault.ps1 -Mode worker -Path <stateDir>\private, and the
// request it writes is mode "secure", entry "test". With a TestVault, no Vault.ps1 helper is asked for at all.
test('TESTVAULT-01 | createServer without the vault option constructs the real Vault for <stateDir>\\private and secures it; with an injected vault it never asks for the Vault.ps1 helper', async () => {
  const stateDir = await fresh();
  spawned.length = 0;
  const app = await createServer(base(stateDir));
  try {
    assert.equal(spawned.length, 1, 'exactly one real vault worker was requested');
    const [{cmd, args}] = spawned;
    assert.equal(cmd, 'powershell.exe');
    assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-File', path.join(here, 'Vault.ps1'), '-Mode', 'worker', '-Path', path.resolve(stateDir, 'private')]);
  } finally { await app.close(); closeVaultWorkers(); }

  const other = await fresh(), vault = new TestVault(path.join(other, 'private'));
  spawned.length = 0;
  const injected = await createServer({...base(other), vault});
  try {
    assert.equal(spawned.length, 0, 'no Vault.ps1 helper with an injected vault');
    assert.deepEqual(vault.calls, [{mode: 'secure', name: 'test'}], 'the injected vault is secured exactly once, like the real one');
    assert.ok((await stat(path.join(other, 'private'))).isDirectory(), 'the private folder exists, as Vault.ps1 secure creates it');
  } finally { await injected.close(); }
});

// (b) Only a programmatic caller can supply the option. server.mjs names `vault` in exactly two places: the createServer
// parameter list and the one line that secures it; the production entry point (the bottom of server.mjs, which
// Start.ps1 runs) calls createServer with onStop, stateDir and downloads only; config.json is read into
// reconnectConfig after the vault line and never spread into the options; no other product module calls createServer.
test('TESTVAULT-02 | no HTTP route, environment variable or config key reaches the vault option: server.mjs uses it only in the parameter list and the secure line, and the production entry point does not pass it', async () => {
  const src = await readFile(path.join(here, 'server.mjs'), 'utf8');
  const lines = src.split(/\r?\n/), uses = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /\bvault\b(?!\.mjs)/.test(l));
  assert.equal(uses.length, 2, uses.map(([n, l]) => `${n}: ${l.trim().slice(0, 120)}`).join('\n'));
  assert.match(uses[0][1], /^export async function createServer\(\{.*\bautoReconnect, vault \} = \{\}\) \{$/);
  assert.equal(uses[1][1].trim(), 'await (vault ?? new Vault(privateDir)).secure();');
  const entry = src.slice(src.lastIndexOf('if (process.argv[1]'));
  const calls = [...entry.matchAll(/createServer\((.*)\);$/gm)].map(m => m[1]);
  assert.deepEqual(calls, ['{ onStop: () => process.exit(0), stateDir, downloads }']);
  // createServer( appears only as node's http.createServer, the definition and the entry call: no route re-creates the
  // service with request, environment or configuration data.
  const sites = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /\bcreateServer\s*\(/.test(l)).map(([, l]) => l.trim().slice(0, 60));
  assert.equal(sites.length, 3, sites.join('\n'));
  assert.ok(sites.some(l => l.includes('http.createServer(')) && sites.some(l => l.startsWith('export async function createServer(')) && sites.some(l => l.startsWith('const app = await createServer(')), sites.join('\n'));
  // No product module other than server.mjs calls createServer from server.mjs.
  const product = await productGraph();
  for (const f of product) {
    if (f === 'server.mjs') continue;
    const s = await readFile(path.join(here, f), 'utf8');
    assert.ok(!/from\s+['"]\.\/server\.mjs['"]/.test(s) || !/\bcreateServer\s*\(/.test(s), `${f} imports server.mjs and calls createServer`);
  }
  // Property: whatever extra keys a caller adds (as a config file or request body might hold), only an own `vault`
  // option changes which vault is secured. Checked on the real parameter list with an injected spy.
  await fc.assert(fc.asyncProperty(fc.dictionary(fc.constantFrom('VAULT', 'Vault', 'vault_dir', 'private_directory', 'pcnx_vault', 'vaultPath', 'secure'), fc.string(), {maxKeys: 4}), async extra => {
    const stateDir = await fresh(); spawned.length = 0;
    const app = await createServer({...extra, ...base(stateDir)});
    try { assert.equal(spawned.length, 1); assert.equal(spawned[0].args.at(-1), path.resolve(stateDir, 'private')); }
    finally { await app.close(); closeVaultWorkers(); await rm(stateDir, {recursive: true, force: true}); }
  }), {numRuns: 15});
});

// Every module reachable from an entry point: static imports, string-literal dynamic imports, and any other quoted
// relative .mjs path (new URL('./x.mjs'), worker and child scripts). An over-approximation, which is what a "never
// reached" check needs.
async function productGraph(entries = ['server.mjs', 'mcp.mjs', 'client.mjs']) {
  const seen = new Set(), queue = [...entries];
  while (queue.length) {
    const f = queue.shift(); if (seen.has(f)) continue; seen.add(f);
    const s = await readFile(path.join(here, f), 'utf8');
    for (const m of s.matchAll(/['"`]\.\/([A-Za-z0-9_.-]+\.mjs)['"`]/g)) if (!seen.has(m[1])) queue.push(m[1]);
  }
  return seen;
}

// (c) test-vault.mjs is not imported by any product module.
test('TESTVAULT-03 | test-vault.mjs is not reachable from server.mjs, mcp.mjs or client.mjs, and no reachable module names it', async () => {
  const graph = await productGraph();
  assert.ok(graph.size > 10, `walked ${graph.size} modules`);
  assert.ok(graph.has('vault.mjs') && graph.has('report.mjs'), 'positive control: the real vault and report modules are reached');
  assert.equal(graph.has('test-vault.mjs'), false);
  for (const f of graph) {
    assert.doesNotMatch(f, /\.test\.mjs$|^(prop|proof)-/, `${f} is a test module`);
    assert.doesNotMatch(await readFile(path.join(here, f), 'utf8'), /test-vault|TestVault|createTestServer/, `${f} names the test vault`);
  }
  // And test-vault.mjs exists where the walker would have found it, so the check is not vacuous.
  assert.ok((await readdir(here)).includes('test-vault.mjs'));
});

// The stand-in keeps the real Vault's interface and error behaviour for the calls the product makes.
test('TESTVAULT-04 | TestVault matches the Vault interface: entry names, refused operations, missing entries and round trips', async () => {
  const {Vault} = await import('./vault.mjs');
  const methods = c => Object.getOwnPropertyNames(c.prototype).filter(n => n !== 'constructor').sort();
  assert.deepEqual(methods(TestVault), methods(Vault));
  const dir = path.join(await fresh(), 'private'), real = new Vault(dir), fake = new TestVault(dir);
  for (const name of ['login', 'session', 'test']) assert.equal(fake.file(name), real.file(name));
  for (const bad of ['', 'LOGIN', '../login', 'other']) {
    assert.throws(() => real.file(bad), {message: 'Invalid vault entry.'}); assert.throws(() => fake.file(bad), {message: 'Invalid vault entry.'});
    await assert.rejects(fake.load(bad), {message: 'Invalid vault entry.'}); await assert.rejects(real.load(bad), {message: 'Invalid vault entry.'});
  }
  await assert.rejects(fake.run('delete', 'login'), {message: 'Invalid vault operation.'});
  await assert.rejects(real.run('delete', 'login'), {message: 'Invalid vault operation.'});
  const cyclic = {}; cyclic.self = cyclic;
  await assert.rejects(fake.save('login', cyclic), {message: 'Invalid data for encrypted configuration.'});
  await assert.rejects(real.save('login', cyclic), {message: 'Invalid data for encrypted configuration.'});
  assert.equal(await fake.exists('login'), false); assert.equal(await real.exists('login'), false);
  assert.equal(await fake.load('session'), null); assert.equal(await real.load('session'), null);
  await assert.rejects(fake.run('load', 'login'), {message: 'Cannot access encrypted configuration under this Windows account.'});
  await fc.assert(fc.asyncProperty(fc.constantFrom('login', 'session'), fc.jsonValue().filter(v => v !== null), async (name, value) => {
    const v = new TestVault(dir);
    assert.deepEqual(await v.save(name, value), {saved: true});
    assert.equal(await v.exists(name), true);
    assert.deepEqual(await v.load(name), JSON.parse(JSON.stringify(value)));
  }), {numRuns: 100});
  assert.deepEqual(await fake.secure(), {secured: true});
});

// createTestServer refuses to fall back to the default state folder.
test('TESTVAULT-05 | createTestServer needs an explicit stateDir and passes the in-memory vault for <stateDir>\\private', async () => {
  await assert.rejects(createTestServer({port: 0}), {message: 'createTestServer needs an explicit stateDir.'});
  const stateDir = await fresh(); spawned.length = 0;
  const app = await createTestServer(base(stateDir));
  try { assert.equal(spawned.length, 0); assert.ok((await stat(path.join(stateDir, 'private'))).isDirectory()); }
  finally { await app.close(); }
});

// The real kernel's refusal, reached through a second path in billing-kernel.mjs that starts no process: lease() with an
// identity answer that has no pid refuses before any lock call.
const realKernelError = async dir => new BillingKernel(async () => ({})).lease(dir).then(() => { throw new Error('the real lease accepted an identity without pid'); }, e => e);
const sameError = (e, ref) => { assert.equal(e.code, ref.code); assert.equal(e.message, ref.message); assert.equal(e.review_required, ref.review_required); assert.equal(e.code, 'BILLING_SESSION_CLOSE_FAILED'); };
const lockFile = async dir => path.join(await realpath(dir), 'connector-instance.lock');

// TestKernel keeps the lease's meaning inside one process. Random sequences of lease and release over two folders, each
// leased under several spellings of its path (case, trailing separator, a '..' detour) and by several TestKernel
// instances: a lease succeeds exactly when no lease on that real folder is held; a refusal is the kernel's own error;
// release frees the folder, turns that lease's valid() false and empties the lock file; a held lock file holds exactly
// the owner record as compact JSON. Releasing twice is harmless and never frees a later holder.
test('TESTVAULT-06 | TestKernel refuses a second lease on the same folder with the kernel error, and allows it again after release', async () => {
  const root = await fresh(), dirs = [path.join(root, 'a'), path.join(root, 'b')];
  const ref = await realKernelError(path.join(root, 'ref'));
  const spell = (d, k) => [d, d.toUpperCase(), d + path.sep, path.join(d, 'x', '..')][k];
  const cmd = fc.oneof(fc.record({op: fc.constant('lease'), dir: fc.nat(1), spelling: fc.nat(3), kernel: fc.nat(2)}), fc.record({op: fc.constant('release'), pick: fc.nat(5)}));
  await fc.assert(fc.asyncProperty(fc.array(cmd, {maxLength: 12}), async cmds => {
    const kernels = [new TestKernel(), new TestKernel(), new TestKernel()], leases = [];
    try {
      for (const c of cmds) {
        if (c.op === 'lease') {
          const holder = leases.find(l => l.dir === c.dir && l.lease.valid());
          const got = await kernels[c.kernel].lease(spell(dirs[c.dir], c.spelling)).then(lease => ({lease}), error => ({error}));
          if (holder) { assert.ok(got.error, 'a held folder must refuse'); sameError(got.error, ref); continue; }
          assert.ok(got.lease, `a free folder must lease: ${got.error?.message}`);
          assert.equal(got.lease.valid(), true);
          assert.equal(await readFile(await lockFile(dirs[c.dir]), 'utf8'), JSON.stringify(got.lease.owner));
          leases.push({dir: c.dir, lease: got.lease});
        } else if (leases.length) {
          const l = leases[c.pick % leases.length], was = l.lease.valid();
          await l.lease.release();
          assert.equal(l.lease.valid(), false);
          if (was) assert.equal(await readFile(await lockFile(dirs[l.dir]), 'utf8'), '');
        }
        for (const d of [0, 1]) assert.ok(leases.filter(l => l.dir === d && l.lease.valid()).length <= 1, 'at most one live lease per folder');
      }
    } finally { for (const l of leases) await l.lease.release(); }
  }), {numRuns: 60});
  // The refusal is the same object shape as the real kernel's from either route.
  sameError(kernelError(), ref);
  const k = new TestKernel(), first = await k.lease(dirs[0]);
  await assert.rejects(new TestKernel().lease(dirs[0]), e => { sameError(e, ref); return true; });
  await first.release();
  const second = await new TestKernel().lease(dirs[0]); assert.equal(second.valid(), true); await second.release();
});

// The owner record has the fields and formats the real identity gives (instance from randomUUID; pid a number; born as
// .NET ToString('o'): seven fractional digits and Z), so the real ownerDead accepts it: with the real format checks
// and an identity answer of null (process gone) it says dead; with an identity answer of the same pid and born (still
// running) it says alive. A malformed record is never called dead (negative control). A stale record left in a lock
// file is checked as billing-kernel.ps1 checks it.
test('TESTVAULT-07 | the TestKernel owner record passes the format checks the real ownerDead and lease helper apply', async () => {
  const dir = await fresh(), lease = await new TestKernel().lease(dir);
  try {
    const {owner} = lease;
    assert.deepEqual(Object.keys(owner), ['instance', 'born', 'pid'], 'the key order the real helper gives (crosscheck.mjs, Dec 3)');
    assert.match(owner.instance, /^[a-f0-9-]{36}$/);
    assert.equal(owner.pid, process.pid);
    assert.match(owner.born, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/);
    assert.ok(Math.abs(Date.parse(owner.born) - performance.timeOrigin) < 1, 'born is this process start (node time origin)');
    assert.deepEqual(await new TestKernel().identity(process.pid), {pid: owner.pid, born: owner.born}, 'identity is stable');
    assert.equal(await new BillingKernel(async () => null).ownerDead(owner), true);
    assert.equal(await new BillingKernel(async (mode, {pid}) => ({pid, born: owner.born})).ownerDead(owner), false);
    for (const bad of [{...owner, born: owner.born.replace('Z', '')}, {...owner, pid: 0}, {...owner, instance: ''}, {pid: owner.pid, born: owner.born}])
      assert.equal(await new BillingKernel(async () => null).ownerDead(bad), false, JSON.stringify(bad));
  } finally { await lease.release(); }
  // Stale lock records, as billing-kernel.ps1 sees them: malformed, oversized, or this process still alive are refused;
  // this pid with another start time (a reused pid) is taken over; another process's record is refused, because only
  // the real helper can tell whether that process is alive.
  const ref = kernelError(), file = await lockFile(dir), now = await new TestKernel().identity(process.pid);
  const valid = {instance: '00000000-0000-4000-8000-000000000999', pid: process.pid, born: now.born};
  for (const [content, ok] of [['{', false], ['x'.repeat(4097), false], [JSON.stringify({...valid, instance: 'short'}), false], [JSON.stringify({...valid, pid: 0}), false],
    [JSON.stringify({...valid, born: '2026-12-03 00:00'}), false], [JSON.stringify(valid), false], [JSON.stringify({...valid, born: '2020-01-01T00:00:00.0000000Z'}), true],
    [JSON.stringify({...valid, pid: process.pid + 1}), false], ['', true]]) {
    await writeFile(file, content);
    const got = await new TestKernel().lease(dir).then(l => l, e => e);
    if (ok) { assert.equal(got.valid(), true, content); await got.release(); }
    else { assert.ok(got instanceof Error, content); sameError(got, ref); assert.equal(await readFile(file, 'utf8'), content, 'a refused lease leaves the record'); }
  }
});

// Production keeps the real kernel: createServer without an ownershipKernel option constructs BillingKernel, whose
// helper is asked for -Mode identity of this process and then -Mode lease of <stateDir>\connector-instance.lock, and
// released with 'release' on close (fake helper children at the spawn boundary; no PowerShell starts).
// createTestServer defaults to a TestKernel and keeps a kernel the caller passes.
test('TESTVAULT-08 | createServer without options still constructs the real BillingKernel; createTestServer defaults to TestKernel and keeps a passed kernel', async () => {
  const {ownershipKernel, ...noKernel} = base(await fresh()); assert.ok(ownershipKernel);
  kernelSpawns.length = 0; spawned.length = 0;
  const app = await createServer({...noKernel, runner: noKernel.runner});
  const r = noKernel.runner;
  try {
    assert.ok(r.billingOwnership.kernel instanceof BillingKernel, 'the default kernel is BillingKernel');
    assert.equal(r.billingOwnership.kernel instanceof TestKernel, false);
    assert.deepEqual(kernelSpawns.map(s => [s.cmd, s.mode, path.basename(s.args[s.args.indexOf('-File') + 1])]), [['powershell.exe', 'identity', 'billing-kernel.ps1'], ['powershell.exe', 'lease', 'billing-kernel.ps1']]);
    assert.deepEqual(kernelSpawns[0].input[0], {pid: process.pid});
    assert.equal(kernelSpawns[1].input[0].file, path.join(await realpath(noKernel.stateDir), 'connector-instance.lock'));
    assert.deepEqual(kernelSpawns[1].input[0].owner, r.billingOwnership.owner);
    assert.equal(r.billingOwnership.valid(), true);
  } finally { await app.close(); closeVaultWorkers(); }
  assert.equal(kernelSpawns[1].input.at(-1), 'release\n', 'close releases the real lease');
  assert.equal(r.billingOwnership.valid(), false);

  kernelSpawns.length = 0;
  const t = base(await fresh()); delete t.ownershipKernel;
  const app2 = await createTestServer(t);
  try {
    assert.ok(t.runner.billingOwnership.kernel instanceof TestKernel);
    assert.equal(kernelSpawns.length, 0, 'no billing-kernel.ps1 helper for a test server');
    assert.equal(await readFile(path.join(t.stateDir, 'connector-instance.lock'), 'utf8'), JSON.stringify(t.runner.billingOwnership.owner));
    // A second test server on the same state folder in the same process is refused, as the real lease refuses it.
    await assert.rejects(createTestServer({...base(t.stateDir), ownershipKernel: undefined}), e => { sameError(e, kernelError()); return true; });
  } finally { await app2.close(); }
  assert.equal(t.runner.billingOwnership.valid(), false);
  assert.equal(await readFile(path.join(t.stateDir, 'connector-instance.lock'), 'utf8'), '');

  for (const passed of [new BillingKernel(async () => ({})), kernel()]) {
    const o = base(await fresh()); o.ownershipKernel = passed;
    if (passed instanceof BillingKernel) { await assert.rejects(createTestServer(o), {code: 'BILLING_SESSION_CLOSE_FAILED'}); continue; } // the passed (real-class) kernel was used, not replaced
    const a = await createTestServer(o);
    try { assert.equal(o.runner.billingOwnership.kernel, passed); } finally { await a.close(); }
  }
});

// The TestKernel cannot pretend to own billing jobs: every method only a billing job needs refuses with the kernel error,
// as does identity for any other process. Nothing reachable from a product entry point names it.
test('TESTVAULT-09 | TestKernel refuses billing-job methods loudly, and no product module imports or names test-vault.mjs or TestKernel', async () => {
  const ref = kernelError(), k = new TestKernel(), row = {marker: '00000000-0000-4000-8000-000000000999', containment: 'windows-job-v1'};
  const methods = c => Object.getOwnPropertyNames(c.prototype).filter(n => n !== 'constructor').sort();
  assert.deepEqual(methods(TestKernel), methods(BillingKernel), 'same method names as BillingKernel');
  for (const [name, call] of [['active', () => k.active(row)], ['terminate', () => k.terminate(row)], ['launch', () => k.launch(row, {}, '.', () => {})], ['finish', () => k.finish(row)],
    ['ownerDead', () => k.ownerDead({instance: row.marker, pid: process.pid, born: '2026-12-03T00:00:00.0000000Z'})], ['verifyStartup', () => k.verifyStartup({}, row, '.')], ['identity', () => k.identity(process.pid + 1)]])
    await assert.rejects(call(), e => { sameError(e, ref); return true; }, name);
  for (const name of ['sessionPhase', 'notePageRequest', 'exportPhase']) assert.throws(() => k[name](row, 'https://example.invalid/'), e => { sameError(e, ref); return true; }, name);
  const graph = await productGraph();
  assert.ok(graph.has('billing-kernel.mjs') && graph.has('server.mjs'), 'positive control');
  assert.equal(graph.has('test-vault.mjs'), false);
  for (const f of graph) assert.doesNotMatch(await readFile(path.join(here, f), 'utf8'), /test-vault|TestVault|TestKernel|createTestServer/, f);
});
