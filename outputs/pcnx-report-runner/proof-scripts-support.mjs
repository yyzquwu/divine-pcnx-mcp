// Shared harness for proof-scripts*.test.mjs (invariants of the install / update / rollback / prune scripts).
// Development-only. Every PowerShell run here is isolated: a temporary folder tree, a temporary USERPROFILE and CODEX_HOME,
// temporary Claude / Codex config files passed explicitly, fake releases and fake runtimes. Nothing reads or writes the real
// registrations, the live connector folder or the service port.
import {mkdtemp, writeFile, readFile, mkdir, rm, rmdir, lstat, readdir, readlink, copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir, homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';

const run = promisify(execFile);
export const app = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(app, '..', '..');
export const common = path.join(app, 'PCNX-Common.ps1');
export const claudeScript = path.join(app, 'claude-config.mjs');
const bundledPwsh = path.join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'native', 'powershell', 'pwsh.exe');
export const PWSH = process.env.PCNX_POWERSHELL || (existsSync(bundledPwsh) ? bundledPwsh : 'pwsh.exe');
export const PS51 = 'powershell.exe';
export const isWin = process.platform === 'win32';
// Default runs are fast: exhaustive domains are run on a fixed deterministic sample and random properties on a few cases.
// PCNX_PROP_DEEP=1 runs every full domain and the deep case counts; PCNX_PROP_RUNS (as in prop.mjs) sets random case counts.
export const DEEP = process.env.PCNX_PROP_DEEP === '1';
const envRuns = Number(process.env.PCNX_PROP_RUNS);
export const runs = (fast, deep) => (Number.isInteger(envRuns) && envRuns > 0 ? envRuns : DEEP ? deep : fast);
// A fixed sample of n items spread over the list (stride coprime to its length, so every dimension of a product varies);
// the whole list in deep mode or when n >= length.
export function sampleOf(list, n) {
  if (DEEP || n >= list.length) return list;
  let k = 37; const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  while (gcd(k, list.length) !== 1) k += 2;
  return Array.from({length: n}, (_, i) => list[(i * k) % list.length]);
}
export const domainNote = (n, m) => (DEEP || n >= m ? `full domain ${m}` : `sample ${n} of ${m}`);
// Cleanups for scenarios shared by several tests (a counterexample and its pin): run once when the file ends.
const shared = [];
export const onFileEnd = f => shared.push(f);
export const runFileEnd = async () => { for (const f of shared.splice(0)) await f(); };
export const once = fn => { let p = null; return () => (p ??= fn()); };

export const sha = b => createHash('sha256').update(b).digest('hex');
export const tomlStr = s => '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
export const appOf = rel => path.join(rel, 'outputs', 'pcnx-report-runner');
export const mcpOf = rel => path.join(appOf(rel), 'mcp.mjs');
export const exists = p => lstat(p).then(() => true, () => false);

const base = path.resolve(tmpdir());
export async function fixture(tag) {
  const dir = await mkdtemp(path.join(base, `pcnx-proof-scripts-${tag}-`));
  if (path.dirname(dir) !== base) throw new Error('fixture escaped the temp folder');
  return dir;
}
// Links first (removed as links, never recursed into), then the tree.
export async function cleanup(dir, links = []) {
  for (const l of links) await rmdir(l).catch(() => rm(l, {force: true}).catch(() => {}));
  await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
}

// The environment every PowerShell child gets: home, Codex home and runtime all inside the fixture.
export function isolatedEnv(dir, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(PCNX_|CODEX_HOME$|DIVINE_RUNTIME$|NODE_OPTIONS$)/i.test(k)) env[k] = v;
  const home = path.join(dir, 'home');
  return {...env, USERPROFILE: home, HOME: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'),
    CODEX_HOME: path.join(home, '.codex'), DIVINE_RUNTIME: path.join(dir, 'runtime'), PCNX_NODE: process.execPath, ...extra};
}

// Guard used by every helper: a path handed to a script must lie inside the fixture.
export function inside(dir, p) {
  const rel = path.relative(dir, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`refusing a path outside the fixture: ${p}`);
  return p;
}

// Runs a script file with arguments under one engine.
// The working directory is the fixture's fake home, so nothing an engine writes relative to its cwd lands in the checkout.
// At most MAX_PS PowerShell processes per test file at once (tests of a file run concurrently).
const MAX_PS = Math.max(1, Number(process.env.PCNX_PROP_PROCS ?? 4) || 4);
let active = 0; const waiting = [];
async function slot(fn) {
  if (active >= MAX_PS) await new Promise(r => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}
export function ps(engine, script, args, env, timeout = 600000) {
  const cwd = env?.USERPROFILE && existsSync(path.dirname(env.USERPROFILE)) ? path.dirname(env.USERPROFILE) : tmpdir();
  return slot(() => run(engine, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env, cwd}));
}
// Registers tests now and runs them concurrently in one describe (titles unchanged), plus the shared-scenario cleanup.
export function concurrentSuite(name, testFn, describeFn, afterFn) {
  const list = [];
  const T = (...a) => list.push(a);
  T.flush = () => describeFn(name, {concurrency: true}, () => { for (const a of list) testFn(...a); afterFn(runFileEnd); });
  return T;
}

// One PowerShell process for many cases: dot-sources PCNX-Common.ps1 (from `commonPath`), reads the cases from a JSON file and
// runs `body` (PowerShell text using $c) for each; each case's result (a hashtable) is one JSON line. A thrown error becomes
// {threw: message}. The process refuses to start unless USERPROFILE lies inside the fixture.
// procs > 1 splits the cases over that many PowerShell processes run at once (results keep case order).
export const PROCS = Math.max(1, Math.min(4, Number(process.env.PCNX_PROP_PROCS ?? 3) || 3));
export async function psBatch({dir, engine = PWSH, cases, body, env = {}, commonPath = common, prelude = '', procs = 1}) {
  if (procs > 1 && cases.length > 1) {
    const size = Math.ceil(cases.length / procs), parts = [];
    for (let i = 0; i < cases.length; i += size) parts.push(cases.slice(i, i + size));
    return (await Promise.all(parts.map(p => psBatch({dir, engine, cases: p, body, env, commonPath, prelude})))).flat();
  }
  const work = path.join(dir, `batch-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(work, {recursive: true});
  const casesFile = path.join(work, 'cases.json'), outFile = path.join(work, 'out.jsonl'), script = path.join(work, 'batch.ps1');
  await writeFile(casesFile, JSON.stringify(cases));
  await writeFile(script, `param([string]$Common,[string]$Cases,[string]$Out,[string]$Fixture)
$ErrorActionPreference = 'Stop'
if (!$env:USERPROFILE.StartsWith($Fixture, [StringComparison]::OrdinalIgnoreCase)) { throw 'USERPROFILE is not isolated' }
. $Common
${prelude}
$enc = [Text.UTF8Encoding]::new($false)
$w = [IO.StreamWriter]::new($Out, $false, $enc)
try {
  $all = Get-Content -LiteralPath $Cases -Raw -Encoding UTF8 | ConvertFrom-Json   # assigned first: 5.1 does not unroll inside @()
  foreach ($c in $all) {
    $r = try { & { ${body} } } catch { @{ threw = [string]$_.Exception.Message } }
    $w.WriteLine((ConvertTo-Json -InputObject $r -Depth 8 -Compress))
    $w.Flush()
  }
} finally { $w.Dispose() }
`);
  await ps(engine, script, ['-Common', commonPath, '-Cases', casesFile, '-Out', outFile, '-Fixture', dir], isolatedEnv(dir, env));
  const lines = (await readFile(outFile, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
  if (lines.length !== cases.length) throw new Error(`batch returned ${lines.length} of ${cases.length} results`);
  return lines;
}

// Strict TOML 1.0 oracle (Python tomllib, the interpreter the product already uses). Null when no interpreter is present.
const oraclePython = [process.env.PCNX_PROOF_PYTHON, path.join(homedir(), 'DivineTools', 'runtime', 'python', 'python.exe')].find(p => p && existsSync(p)) ?? null;
export const hasTomlOracle = !!oraclePython;
export async function tomlOracle(dir, files) {
  if (!oraclePython) return null;
  const list = path.join(dir, `oracle-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(list, JSON.stringify(files));
  const {stdout} = await run(oraclePython, ['-I', path.join(app, 'proof-scripts-tomloracle.py'), list], {timeout: 300000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: isolatedEnv(dir)});
  return stdout.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
}

// Every entry under a folder, never following a link: type, size and hash for files, the target for links.
// The fake home (PowerShell writes its caches there) and the harness's own batch folders are not part of a fixture's content.
export async function snapshotTree(top) {
  const out = {};
  const walk = async dir => {
    for (const name of (await readdir(dir)).sort()) {
      if (dir === top && (name === 'home' || name.startsWith('batch-') || name.startsWith('oracle-'))) continue;
      const p = path.join(dir, name), st = await lstat(p), rel = path.relative(top, p);
      if (st.isSymbolicLink()) out[rel] = 'link:' + (await readlink(p)).toLowerCase();
      else if (st.isDirectory()) { out[rel] = 'dir'; await walk(p); }
      else out[rel] = `file:${st.size}:${sha(await readFile(p))}`;
    }
  };
  if (await exists(top)) await walk(top);
  return out;
}

// A synthetic PCNX service for handover / identity proofs: <app>\server.mjs (so its command line names that release), port 0,
// token 'synthetic', writes <stateDir>\private\connection.json, answers health / status / workflows / shutdown. Started and
// stopped only by the test that owns it (its own pid).
export const FAKE_SERVER = `import http from 'node:http';import fs from 'node:fs';import path from 'node:path';
const [version, stateDir] = [process.env.FAKE_VERSION, process.env.FAKE_STATE];const dir = path.join(stateDir, 'private');fs.mkdirSync(dir, {recursive: true});
const send = (r, o) => { r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify(o)); };
const s = http.createServer((q, r) => {
  if (q.headers['x-pcnx-token'] !== 'synthetic') { r.writeHead(401); return r.end('{}'); }
  if (q.url === '/api/health') return send(r, {version});
  if (q.url === '/api/status') return send(r, {state: 'ready', session_surface: {at_home: true, discard_visible: false}, current_job: null, queued: 0, hold: null, paused_for_report_review: false, paused_for_sign_in: false, ...JSON.parse(process.env.FAKE_STATUS || '{}')});
  if (q.url === '/api/workflows/status') return send(r, {pending: Number(process.env.FAKE_WF_PENDING || 0)});
  if (q.url === '/admin/shutdown' && q.method === 'POST') {
    // FAKE_SHUTDOWN: 200 (default, stops), 200-nostop (answers without stopping), 404 / 409 / 500 (refuses), drop (closes the socket).
    const mode = process.env.FAKE_SHUTDOWN || '200';
    if (mode === 'drop') return q.socket.destroy();
    if (mode === '200-nostop') return send(r, {stopping: false});
    if (mode !== '200') { r.writeHead(Number(mode)); return r.end('{}'); }
    send(r, {stopping: true}); s.close(() => process.exit(0)); s.closeIdleConnections(); return;
  }
  r.writeHead(404); r.end('{}');
});
s.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(dir, 'connection.json'), JSON.stringify({pid: process.pid, base: 'http://127.0.0.1:' + s.address().port, token: 'synthetic'})));
`;
export async function startFakeService(appDir, version, stateDir, {spawn, env = {}}) {
  await mkdir(appDir, {recursive: true});
  const script = path.join(appDir, 'server.mjs');
  await writeFile(script, FAKE_SERVER);
  await rm(path.join(stateDir, 'private', 'connection.json'), {force: true});
  const child = spawn(process.execPath, [script], {env: {...process.env, ...env, FAKE_VERSION: version, FAKE_STATE: stateDir}, stdio: 'ignore', windowsHide: true});
  const exited = new Promise(r => child.once('exit', r));
  const conn = path.join(stateDir, 'private', 'connection.json');
  for (let i = 0; i < 200 && !existsSync(conn); i++) await new Promise(r => setTimeout(r, 50));
  if (!existsSync(conn)) { child.kill(); throw new Error('fake service did not start'); }
  const alive = () => child.exitCode === null && child.signalCode === null;
  return {pid: child.pid, alive, stop: () => { if (alive()) child.kill(); }, exited};
}

// A synthetic release folder: package.json, a synthetic mcp.mjs and the release-name layout the scripts expect.
export async function makeRelease(releases, name, version, {scripts = false} = {}) {
  const rel = path.join(releases, name), a = appOf(rel);
  await mkdir(a, {recursive: true});
  await writeFile(path.join(a, 'package.json'), JSON.stringify({version}));
  await writeFile(path.join(a, 'mcp.mjs'), '// synthetic\n');
  if (scripts) await stageScripts(rel);
  return rel;
}
// Real, byte-identical copies of the maintenance scripts inside a fake release (so $PSScriptRoot is that release).
export async function stageScripts(rel, list = ['Prune-PCNXReleases.ps1', 'Rollback-PCNX.ps1', 'Install-PCNX.ps1', 'Update-PCNX.ps1']) {
  await mkdir(appOf(rel), {recursive: true});
  await copyFile(common, path.join(appOf(rel), 'PCNX-Common.ps1'));
  await copyFile(claudeScript, path.join(appOf(rel), 'claude-config.mjs'));
  for (const s of list) await copyFile(path.join(root, s), path.join(rel, s));
}
export async function fakeRuntime(dir) {
  await mkdir(path.join(dir, 'runtime', 'python'), {recursive: true});
  await writeFile(path.join(dir, 'runtime', 'python', 'python.exe'), 'SYNTHETIC');
}
export const claudeJson = (rel, {state, downloads, python = process.execPath} = {}) => {
  const env = {PCNX_PYTHON: python};
  if (state) env.PCNX_STATE_DIR = state;
  if (downloads) env.PCNX_DOWNLOADS_DIR = downloads;
  return JSON.stringify({mcpServers: {'divine-pcnx': {type: 'stdio', command: process.execPath, args: [mcpOf(rel)], env}}});
};
export const codexToml = (rel, {state, downloads} = {}) => {
  const env = [`PCNX_PYTHON = ${tomlStr(process.execPath)}`];
  if (state) env.push(`PCNX_STATE_DIR = ${tomlStr(state)}`);
  if (downloads) env.push(`PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}`);
  return `[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(rel))}]\nenv = { ${env.join(', ')} }\n`;
};

// ---- Packages for Update-PCNX.ps1, which runs Verify-PCNXPackage.ps1 on the download first (since Dec 5 2026) ----------------
// A zip written here (stored entries, UTF-8 names exactly as given, so a test can put any name in, duplicates and backslashes
// included) and a package that passes the verifier: the 13 required helpers, the generic public config.json, package.json and
// package-lock.json of `version`, PCNX-Common.ps1 and claude-config.mjs, each listed once in manifest.json with its SHA-256.
export const PACKAGE_HELPERS = ['.gitignore', 'README.md', 'Install-PCNX.ps1', 'Install PCNX.cmd', 'Start PCNX.cmd', 'Update-PCNX.ps1', 'Update PCNX.cmd', 'requirements.txt', 'Build-PCNX.ps1', 'Verify-PCNXPackage.ps1', 'Test-PCNXInstall.ps1', 'Rollback-PCNX.ps1', 'Prune-PCNXReleases.ps1'];
export async function writeZip(file, entries) {
  const {crc32} = await import('node:zlib');
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), data = Buffer.from(e.data), crc = crc32(data) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(0, 8);
    head.writeUInt16LE(0, 10); head.writeUInt16LE(0x0021, 12); head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22); head.writeUInt16LE(name.length, 26); head.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x0021, 14); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt16LE(0, 30); cen.writeUInt16LE(0, 32); cen.writeUInt16LE(0, 34); cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38); cen.writeUInt32LE(offset, 42);
    locals.push(head, name, data); centrals.push(cen, name);
    offset += head.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  await writeFile(file, Buffer.concat([...locals, cd, end]));
}
// files: [{path, entry (zip name, default path), content}] added to the package; one whose path or entry names a default file
// (ignoring case) replaces it. install / claudeConfig: contents of the packaged Install-PCNX.ps1 / claude-config.mjs.
// edit({entries, manifest}) may change the entries ({name, data}) and the manifest object before they are written; sums(hash)
// returns the SHA256SUMS.txt text (default: the real hash). Returns the gh stand-in (a .cmd that copies both into --dir) and paths.
export async function verifiedPackage(dir, tag, version, files = [], {install, claudeConfig, edit, sums, repository = 'owner/repo'} = {}) {
  const bin = path.join(dir, `ghbin-${tag}`);
  await mkdir(bin, {recursive: true});
  const defaults = [
    ...PACKAGE_HELPERS.map(p => ({path: p, content: p === 'Install-PCNX.ps1' ? null : Buffer.from(`// SYNTHETIC ${p}\n`)})),
    {path: 'outputs/pcnx-report-runner/PCNX-Common.ps1', content: await readFile(common)},
    {path: 'outputs/pcnx-report-runner/claude-config.mjs', content: claudeConfig ?? await readFile(claudeScript)},
    {path: 'outputs/pcnx-report-runner/package.json', content: Buffer.from(JSON.stringify({version}))},
    {path: 'outputs/pcnx-report-runner/package-lock.json', content: Buffer.from(JSON.stringify({version, packages: {'': {version}}}))},
    {path: 'outputs/pcnx-report-runner/config.json', content: await readFile(path.join(app, 'config.json'))}];
  defaults[PACKAGE_HELPERS.indexOf('Install-PCNX.ps1')].content = install ?? await readFile(path.join(root, 'Install-PCNX.ps1'));
  const low = s => s.toLowerCase(), names = f => [low(f.path), low(f.entry ?? f.path)];
  const all = [...defaults.filter(d => !files.some(f => names(f).some(n => names(d).includes(n)))), ...files];
  const entries = all.map(f => ({name: f.entry ?? f.path, data: Buffer.from(f.content)}));
  const manifest = {version, repository, files: all.map(f => ({path: f.path, sha256: sha(Buffer.from(f.content))}))};
  edit?.({entries, manifest});
  entries.push({name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest))});
  const zip = path.join(bin, 'pcnx-mcp-windows.zip'), sumsFile = path.join(bin, 'SHA256SUMS.txt');
  await writeZip(zip, entries);
  const hash = sha(await readFile(zip));
  await writeFile(sumsFile, sums ? sums(hash) : `${hash}  pcnx-mcp-windows.zip\n`);
  const gh = path.join(bin, 'gh.cmd');
  await writeFile(gh, ['@echo off', 'set "DIR="', ':next', 'if "%~1"=="" goto done', 'if "%~1"=="--dir" set "DIR=%~2"', 'shift', 'goto next', ':done', `copy /y "${zip}" "%DIR%\\" >nul`, `copy /y "${sumsFile}" "%DIR%\\" >nul`, ''].join('\r\n'));
  return {gh, zip, sums: sumsFile, manifest, paths: all.map(f => f.path)};
}
