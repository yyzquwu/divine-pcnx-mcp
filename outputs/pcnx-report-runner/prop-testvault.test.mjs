// The test-only vault seam in createServer (server.mjs `vault` option, test-vault.mjs) leaves production alone.
// Node-only: the real Vault's PowerShell helper is replaced by an in-process fake child at the spawn boundary, and the
// lease kernel is a plain object, so this file starts no process. Fixtures are temporary folders; no real state is read.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, readFile, readdir, stat} from 'node:fs/promises';
import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fc} from './prop.mjs';
import {createServer} from './server.mjs';
import {closeVaultWorkers} from './vault.mjs';
import {TestVault, createTestServer} from './test-vault.mjs';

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
childProcess.spawn = function (cmd, args, ...rest) {
  if (Array.isArray(args) && args.some(a => /(^|[\\/])Vault\.ps1$/i.test(String(a)))) { spawned.push({cmd, args}); return fakeVaultChild(String(args[args.indexOf('-Path') + 1])); }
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
