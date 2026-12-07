// Invariants of Install-PCNX.ps1, Update-PCNX.ps1, Rollback-PCNX.ps1 and the handover / identity / location helpers in
// PCNX-Common.ps1. Isolation: temporary releases, temporary Claude / Codex configs passed explicitly, USERPROFILE and
// CODEX_HOME inside the fixture, a local stand-in for `gh release download`, fake runtimes, and synthetic services on port 0
// that this file starts and stops by their own pid. No live service, registration or fixed port is touched.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, readFile, mkdir, rm, symlink, chmod, copyFile, readdir, realpath} from 'node:fs/promises';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {fc, product} from './prop.mjs';
import {isWin, fixture, cleanup, ps, psBatch, PWSH, root, common, claudeScript, makeRelease, stageScripts, snapshotTree, isolatedEnv,
  appOf, mcpOf, exists, tomlStr, sha, fakeRuntime, claudeJson, codexToml, startFakeService, DEEP, runs, sampleOf, domainNote, once, onFileEnd, concurrentSuite, PROCS, FAKE_SERVER,
  PS51, verifiedPackage} from './proof-scripts-support.mjs';
const T = concurrentSuite('proof-scripts-lifecycle', test, describe, after);
import {REFUSALS} from './proof-scripts-tomlgen.mjs';

const run = promisify(execFile);
const readSrv = async f => JSON.parse(await readFile(f, 'utf8')).mcpServers['divine-pcnx'];
const codexMcp = async f => { const m = (await readFile(f, 'utf8')).match(/args = \["((?:[^"\\]|\\.)*)"/); return m && JSON.parse(`"${m[1]}"`); };
const same = async (a, b) => (await realpath(a)).toLowerCase() === (await realpath(b)).toLowerCase();
// A release folder that can run Install / Update / Rollback: real script copies, synthetic package.json, mcp.mjs, manifest.
// Verify-PCNXPackage.ps1 too: Update runs this release's copy on every download (since Dec 5 2026).
async function stageRelease(rel, version) {
  await makeRelease(path.dirname(rel), path.basename(rel), version);
  await stageScripts(rel, ['Install-PCNX.ps1', 'Update-PCNX.ps1', 'Rollback-PCNX.ps1', 'Verify-PCNXPackage.ps1']);
  await writeFile(path.join(rel, 'manifest.json'), JSON.stringify({version, repository: 'owner/repo', files: []}));
  return rel;
}

// ---- Oracle for the healthy-path guards of DEFECT-SCRIPTS-04 to -07 (fixed Dec 3 2026) ------------------------------------------
// The three scripts exactly as they were before those fixes (commit fd0bcb9), read from git by blob id and checked by SHA-256.
// Each guard runs the old and today's script on twin fixtures and requires the same outcome: success or refusal, every line the
// script prints, the error text, and every file (name and bytes) under the twin. Without git (an installed package) the guards
// are skipped and say so.
const ORACLE = {
  'Install-PCNX.ps1': ['ccefec633bf0bf0bc74372572aead79aa168fe92', 'a495b1af1637e70cad303bdebcb9b6bffc671e2be0832c6b53e2e25dd56cc969'],
  'Rollback-PCNX.ps1': ['16bc69ff2b12f090d703542ea42c8d3f8e37614d', '6b22d90d72b19ca3f726851920e897977ef4b037978408186ed47f2a8b73560b'],
  'Update-PCNX.ps1': ['06e6ec18d3e9deabfb4acf49a4405a69ee3b6b67', 'f8cb1238d7c6faaa5fc8193e594afb81a0d80c2fbc1c1d1aaa1febcf4ec419c9']
};
const oracle = once(async () => {
  const out = {};
  for (const [name, [blob, hash]] of Object.entries(ORACLE)) {
    const {stdout} = await run('git', ['-C', root, 'cat-file', 'blob', blob], {encoding: 'buffer', windowsHide: true, maxBuffer: 16 * 1024 * 1024}).catch(() => ({stdout: null}));
    if (!stdout) return null;
    assert.equal(sha(stdout), hash, `oracle copy of ${name}`);
    out[name] = stdout;
  }
  return out;
});
const NO_ORACLE = 'git or commit fd0bcb9 is not available, so the pre-fix scripts cannot be read';
// Twins differ only in one folder name of equal length (...o / ...n). Outcomes are compared after replacing that folder (raw,
// '/'-separated and JSON/TOML-escaped spellings) and the timestamps and GUIDs in backup and work names.
function normalizer(dirs) {
  const forms = [];
  for (const d of dirs) for (const f of [d, d.replaceAll('\\', '/')]) forms.push(f.replaceAll('\\', '\\\\'), f);
  return s => {
    let t = String(s ?? '');
    for (const f of forms) t = t.split(f).join('<D>');
    return t.replace(/\.pcnx-\d{8}-\d{9}\.bak/g, '.pcnx-<T>.bak').replace(/\.bak-\d{8}T\d{6,9}Z/g, '.bak-<T>').replace(/update-[0-9a-f]{32}/g, 'update-<G>');
  };
}
// Every entry under a twin, names and contents normalised; `skip` leaves out files that differ by construction.
async function twinTree(top, norm, skip = () => false, content = (rel, text) => text) {
  const out = {};
  for (const e of await readdir(top, {recursive: true, withFileTypes: true})) {
    const p = path.join(e.parentPath ?? e.path, e.name), rel = path.relative(top, p);
    if (skip(rel)) continue;
    out[norm(rel)] = e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'dir' : content(rel, norm((await readFile(p)).toString('latin1')));
  }
  return out;
}
const isScript = rel => /(^|[\\/])(Install|Update|Rollback)-PCNX\.ps1$/.test(rel);
// Runs one script in a batch process: every pipeline line, success, and the exception message (no engine formatting).
const RUN_SCRIPT = `$a = @{}; foreach ($p in $c.args.PSObject.Properties) { $a[$p.Name] = $p.Value }
$lines = New-Object System.Collections.ArrayList
try { & $c.script @a | ForEach-Object { $null = $lines.Add([string]$_) }; @{ ok = $true; out = @($lines) } } catch { @{ ok = $false; out = @($lines); m = $_.Exception.Message } }`;
const outcome = (r, norm) => ({ok: r.ok, out: (r.out ?? []).map(norm), m: norm(r.m)});

// ---- INV-SCRIPTS-17: refusal before any effect -------------------------------------------------------------------------
// Argument (checked mechanically below on the real ASTs): in Install (Install:1-8), Update (Update:1-11), Rollback
// (Rollback:7-27) every top-level statement before the Assert-PCNXRegistrationsSupported call is a parameter default, a variable
// assignment from Join-Path / Get-Content of the release's own manifest, a dot-source of PCNX-Common.ps1 (whose top level only
// defines functions), a function definition, or a throw; in Prune the first statement after the function definitions
// (Prune:67) calls Get-PCNXPruneContext, whose first statement is the Assert. So a refusal throws before any write, start,
// stop or download. Cross-check: four refusal kinds x the three scripts, whole fixture byte-identical afterwards.
const SAFE = [/^\$ErrorActionPreference = 'Stop'$/, /^\. \(Join-Path \$(PSScriptRoot|app) '(outputs\\pcnx-report-runner\\)?PCNX-Common\.ps1'\)$/,
  /^\$app = Join-Path \$PSScriptRoot 'outputs\\pcnx-report-runner'$/, /^if \(!\$(ConfigPath|ClaudeConfigPath|Repo)\) \{ \$\w+ = (if \(\$env:CODEX_HOME\) \{ Join-Path [^}]*\} else \{ Join-Path [^}]*\}|Join-Path \$env:USERPROFILE '\.claude\.json'|\$cur\.repository) \}$/,
  /^\$cur = Get-Content -LiteralPath \(Join-Path \$PSScriptRoot 'manifest\.json'\) -Raw \| ConvertFrom-Json$/, /^if \(\$Repo -notmatch '[^']*'\) \{ throw '[^']*' \}$/,
  /^\$(claudeCfg|codexCfg) = if \(\$\w+\) \{ \$\w+ \} (elseif \(\$env:CODEX_HOME\) \{ Join-Path \$env:CODEX_HOME 'config\.toml' \} )?else \{ Join-Path \$env:USERPROFILE '[^']*' \}$/,
  /^function (Same-Path|Get-PCNXPruneContext|Get-PCNXPruneHold)\b/];
T('INV-SCRIPTS-17 | PROVED-BY-ARGUMENT | Install, Update, Rollback and Prune run the registration preflight before any side effect, and a refused registration leaves every byte of the fixture unchanged', {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('preflight');
  t.after(() => cleanup(dir));
  const files = ['Install-PCNX.ps1', 'Update-PCNX.ps1', 'Rollback-PCNX.ps1', 'Prune-PCNXReleases.ps1'].map(f => path.join(root, f));
  const ast = await psBatch({dir, cases: [...files, common].map(f => ({f})), body: `
$tokens = $null; $errors = $null
$a = [System.Management.Automation.Language.Parser]::ParseFile($c.f, [ref]$tokens, [ref]$errors)
$st = @($a.EndBlock.Statements)
$i = 0; while ($i -lt $st.Count -and ($st[$i] -is [System.Management.Automation.Language.FunctionDefinitionAst] -or $st[$i].Extent.Text -notmatch 'Assert-PCNXRegistrationsSupported|Get-PCNXPruneContext\\s*$')) { $i++ }
$fnFirst = $null
foreach ($fn in $a.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-PCNXPruneContext' }, $true)) { $fnFirst = $fn.Body.EndBlock.Statements[0].Extent.Text }
@{ before = @($st[0..([Math]::Max(0, $i - 1))] | Where-Object { $i -gt 0 } | ForEach-Object { $_.Extent.Text }); at = $(if ($i -lt $st.Count) { $st[$i].Extent.Text } else { $null }); kinds = @($st | ForEach-Object { $_.GetType().Name } | Select-Object -Unique); fnFirst = $fnFirst; errors = @($errors).Count }`});
  for (const [i, r] of ast.slice(0, 4).entries()) {
    assert.equal(r.errors, 0);
    assert.ok(r.at, `${files[i]}: no preflight call at top level`);
    for (const s of r.before) assert.ok(SAFE.some(re => re.test(s.trim())), `${path.basename(files[i])}: statement before the preflight is not known to be side-effect free:\n${s}`);
  }
  assert.match(ast[3].at, /^\$context = Get-PCNXPruneContext$/);
  assert.match(ast[3].fnFirst, /^try \{\s+Assert-PCNXRegistrationsSupported/);
  assert.deepEqual(ast[4].kinds, ['FunctionDefinitionAst'], 'PCNX-Common.ps1 top level must only define functions');
  // Cross-check on the real scripts.
  const releases = path.join(dir, 'pcnx-releases'), cur = await stageRelease(path.join(releases, '0.15.1-aaaaaaa'), '0.15.1');
  const target = await stageRelease(path.join(releases, '0.15.0-bbbbbbb'), '0.15.0');
  await mkdir(path.join(target, 'python', 'Scripts'), {recursive: true}); await writeFile(path.join(target, 'python', 'Scripts', 'python.exe'), 'SYNTHETIC');
  await fakeRuntime(dir);
  const claude = path.join(dir, 'claude.json');
  await writeFile(claude, claudeJson(cur, {state: path.join(dir, 'state')}));
  const kinds = ['quoted header', 'comment mention before', 'duplicate table', 'other server inline env'];
  const cases = [];
  for (const [k, kind] of kinds.entries()) {
    const codex = path.join(dir, `codex-${k}.toml`);
    await writeFile(codex, REFUSALS[kind](codexToml(cur, {state: path.join(dir, 'state')}), '\n'));
    cases.push({kind, script: path.join(cur, 'Install-PCNX.ps1'), args: {ConfigPath: codex, ClaudeConfigPath: claude, SkipDependencies: true}});
    cases.push({kind, script: path.join(cur, 'Update-PCNX.ps1'), args: {Repo: 'owner/repo', ConfigPath: codex, ClaudeConfigPath: claude, SkipDependencies: true}});
    cases.push({kind, script: path.join(cur, 'Rollback-PCNX.ps1'), args: {To: '0.15.0-bbbbbbb', ReleasesRoot: releases, ClaudeConfigPath: claude, CodexConfigPath: codex, WaitSeconds: 2}});
  }
  const before = await snapshotTree(dir);
  const picked = sampleOf(cases, 4);
  const out = await psBatch({dir, cases: picked, procs: PROCS, env: {PCNX_GH: path.join(dir, 'missing-gh.cmd')}, body: `$a = @{}; foreach ($p in $c.args.PSObject.Properties) { $a[$p.Name] = $p.Value }; try { $null = & $c.script @a; @{ ok = $true } } catch { @{ ok = $false; m = $_.Exception.Message } }`});
  const after = await snapshotTree(dir);
  const batchDirs = k => k.startsWith('batch-') || k === 'home' || k.startsWith('home\\');
  const strip = s => Object.fromEntries(Object.entries(s).filter(([k]) => !batchDirs(k)));
  out.forEach((r, i) => { assert.equal(r.ok, false, `${picked[i].kind} / ${path.basename(picked[i].script)} did not refuse`); assert.match(r.m, /^Codex config .*(unsupported Codex config layout|defined twice)/, r.m); });
  assert.deepEqual(strip(after), strip(before), 'a refused run changed the fixture');
});

// ---- INV-SCRIPTS-18: Install changes both registrations or neither ----------------------------------------------------------
// Install states "Both registrations change together or not at all". Until Dec 3 2026, with no prior Codex entry, a Claude Code
// failure left the new Codex registration in place while Claude Code kept the old release (DEFECT-SCRIPTS-04). Now the Codex config
// file is put back to its exact previous bytes (a file the install created is removed, with the folder it created when empty), only
// while it still holds what the install wrote; otherwise a prior entry is put back by value, and if nothing can be put back the
// error names the release each client is on. The success lines are printed only after both writes.
const installNoPriorCodex = once(async () => {
  const dir = await fixture('install-atomic');
  onFileEnd(() => cleanup(dir));
  const old = await stageRelease(path.join(dir, 'old'), '0.15.2'), rel = await stageRelease(path.join(dir, 'new'), '0.15.3');
  await fakeRuntime(dir);
  await writeFile(path.join(appOf(rel), 'claude-config.mjs'), 'process.exit(7);\n');      // fault injection in the fixture copy
  const codex = path.join(dir, 'codex', 'config.toml'), claude = path.join(dir, 'claude.json'), state = path.join(dir, 'state');
  await writeFile(claude, claudeJson(old, {state}));
  const claudeBefore = await readFile(claude, 'utf8');
  // Run through psBatch so the exception message is read without the engine's error formatting.
  const [res] = await psBatch({dir, cases: [{script: path.join(rel, 'Install-PCNX.ps1'), args: {ConfigPath: codex, ClaudeConfigPath: claude, SkipDependencies: true}}], body: RUN_SCRIPT});
  return {dir, old, rel, codex, claude, claudeBefore, res};
});
T('INV-SCRIPTS-18 | TESTED (fixed Dec 3 2026, DEFECT-SCRIPTS-04) | an install that fails leaves both registrations as they were (both or neither)', {skip: !isWin, timeout: 600000}, async t => {
  const {codex, res} = await installNoPriorCodex(t);
  assert.equal(res.ok, false);
  assert.equal(await exists(codex), false, 'Codex was registered although Claude Code failed');
});
T('DEFECT-SCRIPTS-04 pin (fixed Dec 3 2026) | install with no prior Codex entry and a failing Claude Code registration removes the Codex file and folder it created, leaves Claude Code byte-identical on the old release, prints no success line and says what happened to Codex', {skip: !isWin, timeout: 600000}, async t => {
  const {codex, claude, claudeBefore, res} = await installNoPriorCodex(t);
  assert.equal(res.ok, false);
  assert.match(res.m, /^Claude Code registration failed, so the Codex registration this install had added was removed again; .* is as it was before\. Claude Code registration failed; .* was not changed\.$/);
  assert.ok(!res.out.some(l => /registered in (Codex|Claude Code)/.test(l)), `a success line was printed: ${res.out.join(' | ')}`);
  assert.equal(await exists(codex), false, 'the Codex file the install created is removed');
  assert.equal(await exists(path.dirname(codex)), false, 'the Codex folder the install created is removed');
  assert.equal(await readFile(claude, 'utf8'), claudeBefore, 'Claude Code still points to the old release, byte for byte');
});

// When the Codex file cannot be put back byte for byte. Fault: the fixture's claude-config.mjs (run by Install for the Claude Code
// write) first changes the Codex file the way a concurrent writer would (a comment appended, or the file made read-only), then
// fails. Domain: {no prior Codex entry, prior entry} x {changed, read-only}. Expected: a prior entry is put back by value (the
// change kept); with no prior entry nothing is overwritten, and the error says which release each client is on.
const INSTALL_RESTORE_FAULT = `import fs from 'node:fs';
const f = process.env.FAKE_CODEX_CONFIG;
if (process.env.FAKE_MODE === 'read-only') fs.chmodSync(f, 0o444); else fs.appendFileSync(f, '# synthetic concurrent edit\\n');
process.exit(7);
`;
const installRestoreRuns = once(() => Promise.all([...product([false, true], ['changed', 'read-only'])].map(async ([prior, mode]) => {
  const dir = await fixture(`install-restore-${+prior}-${mode}`);
  const codex = path.join(dir, 'codex', 'config.toml');
  onFileEnd(async () => { await chmod(codex, 0o666).catch(() => {}); await cleanup(dir); });
  const old = await stageRelease(path.join(dir, 'old'), '0.15.2'), rel = await stageRelease(path.join(dir, 'new'), '0.15.3');
  await fakeRuntime(dir);
  await writeFile(path.join(appOf(rel), 'claude-config.mjs'), INSTALL_RESTORE_FAULT);
  const claude = path.join(dir, 'claude.json'), state = path.join(dir, 'state');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, claudeJson(old, {state}));
  if (prior) await writeFile(codex, codexToml(old, {state}));
  const claudeBefore = await readFile(claude, 'utf8');
  const [r] = await psBatch({dir, env: {FAKE_CODEX_CONFIG: codex, FAKE_MODE: mode}, cases: [{script: path.join(rel, 'Install-PCNX.ps1'), args: {ConfigPath: codex, ClaudeConfigPath: claude, SkipDependencies: true}}], body: RUN_SCRIPT});
  return {prior, mode, old, rel, r, codexNow: await codexMcp(codex).catch(() => null), codexText: await readFile(codex, 'utf8').catch(() => null), claudeSame: (await readFile(claude, 'utf8')) === claudeBefore};
})));
T('DEFECT-SCRIPTS-04 | TESTED (fixed Dec 3 2026) | when the Codex file changed after the install wrote it, or cannot be written, a prior Codex entry is put back by value, and otherwise the error names the release Codex and Claude Code are each on (4 cases)', {skip: !isWin, timeout: 900000}, async () => {
  for (const x of await installRestoreRuns()) {
    const label = `${x.prior ? 'prior entry' : 'no prior entry'} / ${x.mode}`;
    assert.equal(x.r.ok, false, label);
    assert.equal(x.claudeSame, true, `${label}: Claude Code changed`);
    assert.ok(!x.r.out.some(l => /registered in (Codex|Claude Code)/.test(l)), `${label}: a success line was printed`);
    if (x.prior && x.mode === 'changed') {
      assert.match(x.r.m, /^Claude Code registration failed, so the Codex registration was put back as it was\./, label);
      assert.ok(await same(x.codexNow, mcpOf(x.old)), `${label}: Codex is not back on the old release`);
      assert.match(x.codexText, /# synthetic concurrent edit/, `${label}: the concurrent change was lost`);
      continue;
    }
    // Nothing could be put back: the message must say where each client is, and that must be true.
    assert.match(x.r.m, /^Claude Code registration failed AND the Codex registration could not be put back/, label);
    const codexOn = await codexMcp(path.join(path.dirname(x.rel), 'codex', 'config.toml'));
    assert.ok(await same(codexOn, mcpOf(x.rel)), `${label}: expected Codex still on the new release`);
    assert.ok(x.r.m.includes(`Codex is now on ${x.rel}; Claude Code is now on ${x.old}.`), `${label}: ${x.r.m}`);
  }
});

// ---- Guard: every healthy install keeps today's outcome (DEFECT-SCRIPTS-04 fix) -------------------------------------------------
// Domain: Codex config {no folder, no file, other settings, other settings with BOM and CRLF, entry with inline env, entry with an
// env table} x Claude Code config {no file, {}, another server, entry, entry on another state folder} x {no flag, -SkipClaude,
// -SkipCodex, -NoRegister, -StateDir} = 150 installs of a new release over an old one (which succeed, or refuse before writing).
// Oracle: the pre-fix Install-PCNX.ps1 on a twin fixture; outcome, printed lines and every file under the twin must be identical.
const GI = [['no folder', 'no file', 'other settings', 'other settings, BOM and CRLF', 'entry, inline env', 'entry, env table'],
  ['no file', 'empty object', 'other server', 'entry', 'entry, other state folder'], ['no flag', 'SkipClaude', 'SkipCodex', 'NoRegister', 'StateDir']];
async function installTwin(base, name, [cx, cl, flag], scripts) {
  const d = path.join(base, name), old = await stageRelease(path.join(d, 'old'), '0.15.2'), rel = await stageRelease(path.join(d, 'new'), '0.15.3');
  if (scripts) await writeFile(path.join(rel, 'Install-PCNX.ps1'), scripts['Install-PCNX.ps1']);
  const state = path.join(d, 'state'), codex = path.join(d, 'codex', 'config.toml'), claude = path.join(d, 'claude.json');
  if (cx !== 'no folder') await mkdir(path.dirname(codex), {recursive: true});
  const cxBody = {'other settings': 'model = "synthetic"\n', 'other settings, BOM and CRLF': '\uFEFFmodel = "synthetic"\r\n\r\n', 'entry, inline env': codexToml(old, {state}),
    'entry, env table': `[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(old))}]\n\n[mcp_servers.divine-pcnx.env]\nPCNX_PYTHON = ${tomlStr(process.execPath)}\nPCNX_STATE_DIR = ${tomlStr(state)}\n`}[cx];
  if (cxBody) await writeFile(codex, cxBody);
  const clBody = {'empty object': '{}', 'other server': JSON.stringify({numStartups: 3, mcpServers: {other: {type: 'stdio', command: 'synthetic.exe', args: []}}}, null, 2) + '\n',
    'entry': claudeJson(old, {state}), 'entry, other state folder': claudeJson(old, {state: path.join(d, 'state2')})}[cl];
  if (clBody) await writeFile(claude, clBody);
  const args = {ConfigPath: codex, ClaudeConfigPath: claude, SkipDependencies: true};
  if (flag === 'StateDir') args.StateDir = path.join(d, 'chosen'); else if (flag !== 'no flag') args[flag] = true;
  return {script: path.join(rel, 'Install-PCNX.ps1'), args};
}
T(`DEFECT-SCRIPTS-04 guard | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 8 of 150) | every install that succeeds or refuses before writing gives exactly the pre-fix outcome: success, printed lines, error text, and every file written with its bytes`, {skip: !isWin, timeout: 1800000}, async t => {
  const scripts = await oracle();
  if (!scripts) return t.skip(NO_ORACLE);
  const dir = await fixture('guard-install');
  t.after(() => cleanup(dir));
  await fakeRuntime(dir);
  const picked = sampleOf([...product(...GI)], 8), twins = [];
  for (const [i, s] of picked.entries()) {
    const id = `c${String(i).padStart(3, '0')}`;
    twins.push({s, id, o: await installTwin(dir, id + 'o', s, scripts), n: await installTwin(dir, id + 'n', s, null)});
  }
  const out = await psBatch({dir, procs: PROCS, cases: twins.flatMap(x => [x.o, x.n]), body: RUN_SCRIPT});
  let ok = 0;
  for (const [i, x] of twins.entries()) {
    const O = path.join(dir, x.id + 'o'), N = path.join(dir, x.id + 'n'), no = normalizer([O, await realpath(O)]), nn = normalizer([N, await realpath(N)]), label = x.s.join(' / ');
    assert.deepEqual(outcome(out[2 * i + 1], nn), outcome(out[2 * i], no), label);
    assert.deepEqual(await twinTree(N, nn, isScript), await twinTree(O, no, isScript), label);
    if (out[2 * i].ok) ok++;
  }
  assert.ok(ok > 0, 'no install in the sample succeeded');
  t.diagnostic(`${domainNote(8, 150)}: ${ok} succeeded and ${twins.length - ok} refused, each exactly as before`);
});

// ---- INV-SCRIPTS-19: Rollback never leaves the two registrations on different releases -------------------------------------
// Rollback writes Claude Code, then Codex. Until Dec 3 2026 nothing restored Claude Code when the Codex write failed (DEFECT-SCRIPTS-05;
// here the Codex file is read-only; in practice Codex rewriting or locking config.toml during the handover, which waits up to
// -WaitSeconds after the preflight). Now the Claude Code file is put back to the exact bytes claude-config.mjs replaced (its own
// backup) while it still holds what the rollback wrote, otherwise the saved entry is put back by value; the success lines are
// printed only after both writes, and the error says both clients stay on the source and that the service was not restarted.
const rollbackCodexFails = once(async () => {
  const dir = await fixture('rollback-split'), releases = path.join(dir, 'pcnx-releases');
  onFileEnd(async () => { await chmod(path.join(dir, 'codex', 'config.toml'), 0o666).catch(() => {}); await cleanup(dir); });
  const cur = await stageRelease(path.join(releases, '0.15.1-aaaaaaa'), '0.15.1');
  const target = await makeRelease(releases, '0.15.0-bbbbbbb', '0.15.0');
  await mkdir(path.join(target, 'python', 'Scripts'), {recursive: true}); await writeFile(path.join(target, 'python', 'Scripts', 'python.exe'), 'SYNTHETIC');
  const state = path.join(dir, 'state'), claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, claudeJson(cur, {state})); await writeFile(codex, codexToml(cur, {state}));
  const claudeBefore = await readFile(claude), codexBefore = await readFile(codex);
  await chmod(codex, 0o444);
  const [res] = await psBatch({dir, cases: [{script: path.join(cur, 'Rollback-PCNX.ps1'), args: {To: '0.15.0-bbbbbbb', ReleasesRoot: releases, ClaudeConfigPath: claude, CodexConfigPath: codex, WaitSeconds: 2}}], body: RUN_SCRIPT});
  return {cur, target, claude, codex, res, claudeBefore, codexBefore};
});
T('INV-SCRIPTS-19 | TESTED (fixed Dec 3 2026, DEFECT-SCRIPTS-05) | a rollback that fails part-way leaves Claude Code and Codex on the same release', {skip: !isWin, timeout: 600000}, async t => {
  const {claude, codex} = await rollbackCodexFails(t);
  assert.ok(await same((await readSrv(claude)).args[0], await codexMcp(codex)));
});
T('DEFECT-SCRIPTS-05 pin (fixed Dec 3 2026) | a Codex write failure during rollback puts Claude Code back byte for byte, so both stay on the source; no re-pointed line is printed and the error says so', {skip: !isWin, timeout: 600000}, async t => {
  const {cur, claude, codex, res, claudeBefore, codexBefore} = await rollbackCodexFails(t);
  assert.equal(res.ok, false);
  assert.deepEqual(res.out, ['Service handover: none.'], 'no re-pointed line may be printed');
  assert.ok(res.m.startsWith(`Codex registration failed, so Claude Code was put back on ${cur} as it was; neither client was re-pointed to 0.15.0-bbbbbbb. Service handover: none; no service was started. `), res.m);
  assert.ok((await readFile(claude)).equals(claudeBefore), 'Claude Code file is byte-identical to before');
  assert.ok((await readFile(codex)).equals(codexBefore), 'Codex file is byte-identical to before');
  assert.ok(await same((await readSrv(claude)).args[0], mcpOf(cur)));
});

// When Claude Code cannot be put back either. Fault: the current release's claude-config.mjs is a wrapper that runs the real one and
// then makes claude.json read-only, so neither the byte restore nor the by-value restore can write it (the Codex file is read-only as
// above). Expected: the error says which release each client is on, and that is true.
const ROLLBACK_RESTORE_FAULT = `import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const real = path.join(path.dirname(fileURLToPath(import.meta.url)), 'real', 'claude-config.mjs');
const r = spawnSync(process.execPath, [real, ...process.argv.slice(2)], {input: fs.readFileSync(0)});
process.stdout.write(r.stdout); process.stderr.write(r.stderr);
if (r.status === 0) fs.chmodSync(process.argv[3], 0o444);
process.exit(r.status ?? 1);
`;
T('DEFECT-SCRIPTS-05 | TESTED (fixed Dec 3 2026) | when Claude Code cannot be put back after a failed Codex write, the rollback error names the release each client is on (Claude Code on the target, Codex on the source)', {skip: !isWin, timeout: 600000}, async t => {
  const dir = await fixture('rollback-norestore'), releases = path.join(dir, 'pcnx-releases');
  const claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  t.after(async () => { for (const f of [claude, codex]) await chmod(f, 0o666).catch(() => {}); await cleanup(dir); });
  const cur = await stageRelease(path.join(releases, '0.15.1-aaaaaaa'), '0.15.1');
  await mkdir(path.join(appOf(cur), 'real'), {recursive: true});
  await copyFile(claudeScript, path.join(appOf(cur), 'real', 'claude-config.mjs'));
  await writeFile(path.join(appOf(cur), 'claude-config.mjs'), ROLLBACK_RESTORE_FAULT);
  const target = await makeRelease(releases, '0.15.0-bbbbbbb', '0.15.0');
  await mkdir(path.join(target, 'python', 'Scripts'), {recursive: true}); await writeFile(path.join(target, 'python', 'Scripts', 'python.exe'), 'SYNTHETIC');
  const state = path.join(dir, 'state');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, claudeJson(cur, {state})); await writeFile(codex, codexToml(cur, {state}));
  await chmod(codex, 0o444);
  const [r] = await psBatch({dir, cases: [{script: path.join(cur, 'Rollback-PCNX.ps1'), args: {To: '0.15.0-bbbbbbb', ReleasesRoot: releases, ClaudeConfigPath: claude, CodexConfigPath: codex, WaitSeconds: 2}}], body: RUN_SCRIPT});
  assert.equal(r.ok, false);
  assert.deepEqual(r.out, ['Service handover: none.'], 'no re-pointed line may be printed');
  assert.match(r.m, /^Codex registration failed AND Claude Code could not be put back/);
  assert.ok(await same((await readSrv(claude)).args[0], mcpOf(target)), 'fixture: Claude Code is on the target');
  assert.ok(await same(await codexMcp(codex), mcpOf(cur)), 'fixture: Codex is on the source');
  assert.ok(r.m.includes(`Codex is now on ${cur}; Claude Code is now on ${target}.`), r.m);
  assert.match(r.m, /Service handover: none; no service was started\./);
});

// ---- Guard: every healthy rollback keeps today's outcome (DEFECT-SCRIPTS-05 fix) -----------------------------------------------
// Domain: registrations {both, Claude Code only, Codex only, neither} x target {0.15.0, 0.14.9 with -AllowStateSwitch} x {apply,
// -WhatIf} = 16 rollbacks. The target's Start.ps1 starts a synthetic service (its own server.mjs, the target version, on the state
// folder Start-PCNXVerified names), so an applied rollback runs to its last line. Oracle: the pre-fix Rollback-PCNX.ps1 on a twin.
// Each synthetic service is stopped afterwards by the pid it recorded, after checking that its command line names this fixture.
const GR = [['both', 'Claude Code only', 'Codex only', 'neither'], ['0.15.0', '0.14.9 with -AllowStateSwitch'], ['apply', 'WhatIf']];
async function rollbackTwin(base, name, [regs, tgt, mode], scripts) {
  const d = path.join(base, name), releases = path.join(d, 'pcnx-releases');
  const cur = await stageRelease(path.join(releases, '0.15.1-aaaaaaa'), '0.15.1');
  if (scripts) await writeFile(path.join(cur, 'Rollback-PCNX.ps1'), scripts['Rollback-PCNX.ps1']);
  const version = tgt.split(' ')[0], tname = `${version}-bbbbbbb`, target = await makeRelease(releases, tname, version);
  await mkdir(path.join(target, 'python', 'Scripts'), {recursive: true}); await writeFile(path.join(target, 'python', 'Scripts', 'python.exe'), 'SYNTHETIC');
  await writeFile(path.join(appOf(target), 'server.mjs'), FAKE_SERVER);
  await writeFile(path.join(appOf(target), 'Start.ps1'), `param([switch]$NoOpen)\n$env:FAKE_VERSION = '${version}'; $env:FAKE_STATE = $env:PCNX_STATE_DIR\nStart-Process -FilePath $env:PCNX_NODE -ArgumentList ('"' + (Join-Path $PSScriptRoot 'server.mjs') + '"') -WindowStyle Hidden\n`);
  const state = path.join(d, 'state'), claude = path.join(d, 'claude.json'), codex = path.join(d, 'codex', 'config.toml');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, regs === 'both' || regs === 'Claude Code only' ? claudeJson(cur, {state}) : '{}');
  if (regs === 'both' || regs === 'Codex only') await writeFile(codex, codexToml(cur, {state}));
  const args = {To: tname, ReleasesRoot: releases, ClaudeConfigPath: claude, CodexConfigPath: codex, WaitSeconds: 20};
  if (tgt.includes('AllowStateSwitch')) args.AllowStateSwitch = true;
  if (mode === 'WhatIf') args.WhatIf = true;
  return {d, script: path.join(cur, 'Rollback-PCNX.ps1'), args, states: [state, path.join(target, 'work', 'pcnx-runner'), path.join(cur, 'work', 'pcnx-runner')]};
}
T(`DEFECT-SCRIPTS-05 guard | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 4 of 16) | every healthy rollback (applied to its last line, or -WhatIf) gives exactly the pre-fix outcome: success, printed lines, and every file written with its bytes`, {skip: !isWin, timeout: 1800000}, async t => {
  const scripts = await oracle();
  if (!scripts) return t.skip(NO_ORACLE);
  const dir = await fixture('guard-rollback');
  const twins = [];
  t.after(async () => {
    // Stop the synthetic services the rollbacks started: pid from their connection.json, command line checked to name this fixture.
    const pids = [];
    for (const x of twins) for (const side of [x.o, x.n]) for (const s of side.states) {
      const c = await readFile(path.join(s, 'private', 'connection.json'), 'utf8').then(JSON.parse, () => null);
      if (c?.token === 'synthetic' && Number.isInteger(c.pid)) pids.push({pid: c.pid, d: side.d});
    }
    if (pids.length) await psBatch({dir, cases: pids, body: `$p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.pid)"; if ($p -and $p.CommandLine -and $p.CommandLine.Contains($c.d)) { Stop-Process -Id $c.pid -Force; @{ stopped = $true } } else { @{ stopped = $false } }`}).catch(() => {});
    await new Promise(r => setTimeout(r, 500));
    await cleanup(dir);
  });
  await fakeRuntime(dir);
  for (const [i, s] of sampleOf([...product(...GR)], 4).entries()) {
    const id = `r${String(i).padStart(2, '0')}`;
    twins.push({s, id, o: await rollbackTwin(dir, id + 'o', s, scripts), n: await rollbackTwin(dir, id + 'n', s, null)});
  }
  // One process per rollback: a rollback sets process environment variables (PCNX_NODE, PCNX_STATE_DIR) that must not leak.
  const res = await Promise.all(twins.flatMap(x => [x.o, x.n]).map(c => psBatch({dir, cases: [c], body: RUN_SCRIPT}).then(r => r[0])));
  // The synthetic service's connection.json (random port and pid) and its private folder differ by construction.
  const skip = rel => isScript(rel) || /[\\/]private[\\/]connection\.json$/.test(rel) || /[\\/]server\.mjs$/.test(rel);
  let applied = 0;
  for (const [i, x] of twins.entries()) {
    const O = path.join(dir, x.id + 'o'), N = path.join(dir, x.id + 'n'), no = normalizer([O, await realpath(O)]), nn = normalizer([N, await realpath(N)]), label = x.s.join(' / ');
    assert.deepEqual(outcome(res[2 * i + 1], nn), outcome(res[2 * i], no), label);
    assert.equal(res[2 * i].ok, true, `${label}: the healthy rollback did not succeed: ${res[2 * i].m}`);
    assert.deepEqual(await twinTree(N, nn, skip), await twinTree(O, no, skip), label);
    if (x.s[2] === 'apply') applied++;
  }
  t.diagnostic(`${domainNote(4, 16)}: ${applied} applied to the last line and ${twins.length - applied} -WhatIf, each exactly as before`);
});

// ---- INV-SCRIPTS-20: a failed start after re-pointing leaves consistent registrations ---------------------------------------
T('INV-SCRIPTS-20 | TESTED | when the target does not come up after the re-point, rollback fails with both registrations on the target (consistent, not reverted)', {skip: !isWin, timeout: 600000}, async t => {
  const dir = await fixture('rollback-nostart'), releases = path.join(dir, 'pcnx-releases');
  t.after(() => cleanup(dir));
  const cur = await stageRelease(path.join(releases, '0.15.1-aaaaaaa'), '0.15.1');
  const target = await makeRelease(releases, '0.15.0-bbbbbbb', '0.15.0');
  await mkdir(path.join(target, 'python', 'Scripts'), {recursive: true}); await writeFile(path.join(target, 'python', 'Scripts', 'python.exe'), 'SYNTHETIC');
  await writeFile(path.join(appOf(target), 'Start.ps1'), 'param([switch]$NoOpen)\n');       // starts nothing
  const state = path.join(dir, 'state'), claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, claudeJson(cur, {state})); await writeFile(codex, codexToml(cur, {state}));
  const res = await ps(PWSH, path.join(cur, 'Rollback-PCNX.ps1'), ['-To', '0.15.0-bbbbbbb', '-ReleasesRoot', releases, '-ClaudeConfigPath', claude, '-CodexConfigPath', codex, '-WaitSeconds', '2'], isolatedEnv(dir)).then(() => null, e => e);
  assert.ok(res, 'rollback must fail when the target does not start');
  assert.match(res.stderr + res.stdout, /failed version\/process identity verification/);
  assert.ok(await same((await readSrv(claude)).args[0], mcpOf(target)));
  assert.ok(await same(await codexMcp(codex), mcpOf(target)));
});

// ---- INV-SCRIPTS-21: the identity check -----------------------------------------------------------------------------------------
// Domain: 6 release folders whose names are prefixes, suffixes, case or space variants of each other (rel, rel2, rel x, rel.old,
// re, REL-is-rel), a junction alias of rel, and for each a running synthetic service started the way Start.ps1 starts it; every
// (claimed app, running service, claimed version in {its version, another}) triple = 7 x 6 x 2 = 84 checks on real processes.
// Claim (soundness): Test-PCNXServiceIdentity is true only when the process runs <claimed app>\server.mjs of the same folder
// with the claimed version. It may be false for another spelling of the same folder (alias): fail closed.
T('INV-SCRIPTS-21 | PROVED-EXHAUSTIVE | the running-service identity check is passed only by the claimed release folder at the claimed version (84 cases, real processes, confusable names and a junction alias)', {skip: !isWin, timeout: 600000}, async t => {
  const dir = await fixture('identity'), links = [];
  const services = [];
  t.after(async () => { for (const s of services) s.stop(); await Promise.all(services.map(s => s.exited)); await cleanup(dir, links); });
  const names = ['rel', 'rel2', 'rel x', 'rel.old', 're'];
  const apps = Object.fromEntries(names.map(n => [n, appOf(path.join(dir, n))]));
  for (const [i, n] of names.entries()) {
    const st = path.join(dir, 'state', String(i));
    const svc = await startFakeService(apps[n], `0.15.${i}`, st, {spawn});
    services.push(svc);
    svc.name = n; svc.version = `0.15.${i}`; svc.state = st;
  }
  const alias = path.join(dir, 'alias'); await symlink(path.join(dir, 'rel'), alias, 'junction'); links.push(alias);
  const claimed = {...apps, 'REL (case)': appOf(path.join(dir, 'REL')), alias: appOf(alias)};
  const cases = [];
  for (const [label, app] of Object.entries(claimed)) for (const svc of services) for (const v of [svc.version, '9.9.9']) cases.push({label, app, state: svc.state, version: v, svc: svc.name});
  const out = await psBatch({dir, cases, procs: PROCS, body: `$h = Get-PCNXHealth $c.state; @{ up = $h.State; ok = [bool](Test-PCNXServiceIdentity $h $c.app $c.version) }`});
  const sameFolder = (label, svc) => label === svc || (label === 'REL (case)' && svc === 'rel') || (label === 'alias' && svc === 'rel');
  out.forEach((r, i) => {
    const c = cases[i], s = services.find(x => x.name === c.svc);
    assert.equal(r.up, 'up');
    if (r.ok) assert.ok(sameFolder(c.label, c.svc) && c.version === s.version, `identity passed for ${c.label} claiming ${c.version} while ${c.svc} ${s.version} runs`);
    if (c.label === c.svc && c.version === s.version) assert.equal(r.ok, true, `positive control ${c.label}`);
  });
  t.diagnostic(`alias spelling accepted: ${out.some((r, i) => r.ok && cases[i].label === 'alias')}`);
});

// ---- INV-SCRIPTS-22: handover decisions ----------------------------------------------------------------------------------------
// Domain: running service S (release S, version 0.15.5); Invoke-PCNXHandover called with SourceApp in {none, S, T} x TargetApp
// in {S, T} x TargetVersion in {0.15.5, 0.15.6} = 12 calls, each on a fresh service. Claims: 'current' only when the target is S
// at S's version; a shutdown request is sent only when SourceApp is absent or is S (identity verified), and then the service is
// gone when 'stopped' returns; SourceApp T (a different release) always throws with the service still running.
T(`INV-SCRIPTS-22 | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 6 of 12) | the handover stops a service only after verifying it is the expected source release, reports current only for the verified target, and never stops a different release (12 cases)`, {skip: !isWin, timeout: 900000}, async t => {
  const dir = await fixture('handover');
  const live = [];
  t.after(async () => { for (const s of live) s.stop(); await Promise.all(live.map(s => s.exited)); await cleanup(dir); });
  // Every case has its own release copies, state folder and service, so all run in one PowerShell process.
  const picked = sampleOf([...product(['none', 'S', 'T'], ['S', 'T'], ['0.15.5', '0.15.6'])], 6);
  const setups = await Promise.all(picked.map(async ([src, tgt, tv], i) => {
    const S = appOf(path.join(dir, `c${i}`, 'relS')), T = appOf(path.join(dir, `c${i}`, 'relT')), state = path.join(dir, `c${i}`, 'state');
    await mkdir(T, {recursive: true});
    const svc = await startFakeService(S, '0.15.5', state, {spawn}); live.push(svc);
    return {svc, src, tgt, tv, args: {state, tv, tgt: tgt === 'S' ? S : T, src: src === 'none' ? '' : src === 'S' ? S : T}};
  }));
  const out = await psBatch({dir, cases: setups.map(x => x.args), body: `try { $o = if ($c.src) { Invoke-PCNXHandover -StateDir $c.state -TargetVersion $c.tv -TargetApp $c.tgt -SourceApp $c.src -WaitSeconds 10 } else { Invoke-PCNXHandover -StateDir $c.state -TargetVersion $c.tv -TargetApp $c.tgt -WaitSeconds 10 }; @{ r = $o } } catch { @{ r = 'threw'; m = $_.Exception.Message } }`});
  await new Promise(res => setTimeout(res, 300));
  const results = setups.map((x, i) => ({src: x.src, tgt: x.tgt, tv: x.tv, r: out[i].r, m: out[i].m, alive: x.svc.alive()}));
  for (const x of results) {
    const label = JSON.stringify(x);
    if (x.tgt === 'S' && x.tv === '0.15.5') { assert.equal(x.r, 'current', label); assert.equal(x.alive, true, label); continue; }
    if (x.src === 'T') { assert.equal(x.r, 'threw', label); assert.match(x.m, /identity differs/, label); assert.equal(x.alive, true, label); continue; }
    assert.equal(x.r, 'stopped', label); assert.equal(x.alive, false, label);
  }
});

// ---- INV-SCRIPTS-23: Start-PCNXVerified cannot be satisfied by another release serving the same version ----------------------
// The incident shape: during a handover an old MCP restarted the previous release, which then held the service. Here release
// S (same version as the target T) is serving on the state folder and T's Start.ps1 starts nothing.
T('INV-SCRIPTS-23 | TESTED | Start-PCNXVerified fails when a different release, even one reporting the same version, holds the service; it succeeds for the release that holds it', {skip: !isWin, timeout: 600000}, async t => {
  const dir = await fixture('start-verified');
  const live = [];
  t.after(async () => { for (const s of live) s.stop(); await Promise.all(live.map(s => s.exited)); await cleanup(dir); });
  const S = appOf(path.join(dir, '0.15.5-aaaa')), T = appOf(path.join(dir, '0.15.5-bbbb')), state = path.join(dir, 'state');
  for (const a of [S, T]) { await mkdir(a, {recursive: true}); await writeFile(path.join(a, 'Start.ps1'), 'param([switch]$NoOpen)\n'); }
  live.push(await startFakeService(S, '0.15.5', state, {spawn}));
  const out = await psBatch({dir, cases: [{app: T}, {app: S}], body: `try { Start-PCNXVerified -App $c.app -Version '0.15.5' -StateDir '${state}' -WaitSeconds 3; @{ ok = $true } } catch { @{ ok = $false; m = $_.Exception.Message } }`});
  assert.equal(out[0].ok, false, 'a different release passed the identity check');
  assert.match(out[0].m, /identity verification/);
  assert.equal(out[1].ok, true, out[1].m);
});

// ---- INV-SCRIPTS-24: data locations are kept, or the run refuses ------------------------------------------------------------
// Domain: Claude Code and Codex registrations each in {absent} + {release 0.14.9, release 0.15.0} x {no state, S1, S2, S1 through a
// junction} = 9 options each, 81 pairs. Expected (from the documented rule, Get-PCNXCurrentLocations PCNX-Common.ps1:1015-1042):
// the effective state of a registration is its PCNX_STATE_DIR for 0.15+ (release work\pcnx-runner when unset) and the release's
// own work\pcnx-runner before 0.15; the downloads folder is the release's default; the call throws when both exist and the
// effective state (then the downloads) folders differ after resolving links, and otherwise returns the shared state folder.
T(`INV-SCRIPTS-24 | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 27 of 81) | Get-PCNXCurrentLocations returns the state folder both registrations really use, or refuses (81 registration pairs, junction spelling included)`, {skip: !isWin, timeout: 900000}, async t => {
  const dir = await fixture('locations'), links = [];
  t.after(() => cleanup(dir, links));
  const R14 = await makeRelease(dir, '0.14.9-aa', '0.14.9'), R15 = await makeRelease(dir, '0.15.0-bb', '0.15.0');
  for (const r of [R14, R15]) await mkdir(path.join(r, 'work', 'pcnx-runner'), {recursive: true});
  const S1 = path.join(dir, 's1'), S2 = path.join(dir, 's2'), S1a = path.join(dir, 's1-alias');
  await mkdir(S1); await mkdir(S2); await symlink(S1, S1a, 'junction'); links.push(S1a);
  const opts = [null, ...[...product([R14, R15], [null, S1, S2, S1a])].map(([root, state]) => ({root, state}))];
  let cases = [];
  let n = 0;
  for (const [a, b] of product(opts, opts)) {
    const cf = path.join(dir, `c${n}.json`), xf = path.join(dir, `x${n}.toml`); n++;
    await writeFile(cf, a ? claudeJson(a.root, {state: a.state}) : '{}');
    if (b) await writeFile(xf, codexToml(b.root, {state: b.state}));
    cases.push({cf, xf, a, b});
  }
  cases = sampleOf(cases, 27);
  const out = await psBatch({dir, procs: PROCS, cases: cases.map(({cf, xf}) => ({cf, xf})), body: `$l = Get-PCNXCurrentLocations -ClaudeConfigPath $c.cf -CodexConfigPath $c.xf; @{ state = $l.StateDir; downloads = $l.DownloadsDir }`});
  const eff = async o => (o.root === R14 || !o.state) ? realpath(path.join(o.root, 'work', 'pcnx-runner')) : realpath(o.state);
  for (const [i, c] of cases.entries()) {
    const r = out[i], label = `claude=${JSON.stringify(c.a)} codex=${JSON.stringify(c.b)}`;
    const regs = [c.a, c.b].filter(Boolean);
    if (!regs.length) { assert.deepEqual(r, {state: null, downloads: null}, label); continue; }
    const states = await Promise.all(regs.map(eff));
    if (new Set(states.map(s => s.toLowerCase())).size > 1) { assert.match(r.threw ?? '', /different PCNX state folders/, label); continue; }
    if (regs.length === 2 && regs[0].root !== regs[1].root) { assert.match(r.threw ?? '', /disagree on the PCNX downloads folder/, label); continue; }
    assert.ok(!r.threw, `${label}: ${r.threw}`);
    assert.equal((await realpath(r.state)).toLowerCase(), states[0].toLowerCase(), label);
    assert.equal(r.downloads, null, label);
  }
});

// ---- Update: package stand-in ------------------------------------------------------------------------------------------------
// files: [{path: manifest path, entry: zip entry name (default path), content}]; the real Install-PCNX.ps1, PCNX-Common.ps1 and
// claude-config.mjs are always included (Update runs the packaged Install); `install` / `claudeConfig` replace their contents.
// Since Dec 5 2026 Update runs Verify-PCNXPackage.ps1 on the download first, so the package is a complete one that verifies
// (verifiedPackage: the required helpers, generic config.json, package.json and package-lock.json of `version`) unless `files`
// break it on purpose.
const ghPackage = async (dir, tag, version, files, opts = {}) => (await verifiedPackage(dir, tag, version, files, opts)).gh;
const GENERIC_CONFIG = () => readFile(path.join(root, 'outputs', 'pcnx-report-runner', 'config.json'));
// A release holding private state, exports, a customised config and local files that no manifest lists.
async function updatableRelease(dir) {
  const rel = await stageRelease(path.join(dir, 'release'), '0.15.0');
  const priv = path.join(rel, 'work', 'pcnx-runner', 'private');
  await mkdir(priv, {recursive: true});
  for (const f of ['reports.sqlite', 'login.dpapi', 'session.dpapi', 'archive-worker.json', 'workflow-bridge.json']) await writeFile(path.join(priv, f), `SYNTHETIC PRIVATE ${f}`);
  await writeFile(path.join(priv, 'connection.json'), JSON.stringify({base: 'http://synthetic.invalid', token: 'synthetic'}));
  await mkdir(path.join(appOf(rel), 'downloads'), {recursive: true});
  await writeFile(path.join(appOf(rel), 'downloads', 'synthetic-000999.csv'), 'patid\n000999\n');
  await writeFile(path.join(appOf(rel), 'config.json'), JSON.stringify({private_directory: '../../work/pcnx-runner/private', synthetic_local_setting: true}));
  await writeFile(path.join(appOf(rel), 'local-only.mjs'), '// SYNTHETIC LOCAL\n');
  for (const n of ['a.mjs', 'b.mjs', 'c.mjs']) await writeFile(path.join(appOf(rel), n), `// OLD ${n}\n`);
  await fakeRuntime(dir);
  return rel;
}
const runUpdate = (dir, rel, gh) => ps(PWSH, path.join(rel, 'Update-PCNX.ps1'), ['-Repo', 'owner/repo', '-ConfigPath', path.join(dir, 'config.toml'), '-ClaudeConfigPath', path.join(dir, 'claude.json'), '-SkipDependencies'], isolatedEnv(dir, {PCNX_GH: gh}));
const UPDATE_OWN = /^(manifest\.json|mcp-config\.toml|work[\\/]update-[0-9a-f]{32}([\\/].*)?)$/;
// Update's refusal when the download does not pass Verify-PCNXPackage.ps1 (Dec 5 2026); the verifier's message follows. Process
// output is compared with all white space removed (an engine may wrap a long error line).
const VERIFY_FAILED = 'The downloaded release did not pass verification, so the update stopped and nothing was changed: ';
// PowerShell 7 colours and frames a script's error on stderr ("     | " before each wrapped line): colour codes, white space and
// the frame bars are removed before comparing.
const flat = s => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, '');
const hasRefusal = (out, msg) => flat(out).includes(flat(VERIFY_FAILED + msg));

// ---- INV-SCRIPTS-25: Update replaces exactly the manifest-listed software files -----------------------------------------------
T('INV-SCRIPTS-25 | TESTED | update replaces exactly the files its manifest lists (config.json excepted) and leaves private state, exports, config and unlisted files byte-identical', {skip: !isWin, timeout: 1800000}, async t => {
  const samples = fc.sample(fc.record({files: fc.subarray(['a.mjs', 'b.mjs', 'c.mjs', 'config.json', 'new-module.mjs', 'README.md']), salt: fc.nat(1000)}), {numRuns: runs(1, 3)});
  for (const [k, s] of samples.entries()) {
    const dir = await fixture(`update-${k}`);
    t.after(() => cleanup(dir));
    const rel = await updatableRelease(dir);
    // A packaged config.json must be the generic template for the package to verify (Dec 5 2026); the local one is kept either way.
    const files = await Promise.all(s.files.map(async n => ({path: `outputs/pcnx-report-runner/${n}`, content: n === 'config.json' ? await GENERIC_CONFIG() : Buffer.from(`// NEW ${n} ${s.salt}\n`)})));
    const pkg = await verifiedPackage(dir, 'p', '0.15.1', files);
    const before = await snapshotTree(rel);
    const res = await runUpdate(dir, rel, pkg.gh);
    assert.match(res.stdout, /Updated to PCNX MCP 0\.15\.1/);
    const after = await snapshotTree(rel);
    const listed = new Set(pkg.paths.filter(p => !/^outputs\/pcnx-report-runner\/config\.json$/i.test(p)).map(p => path.join(...p.split('/'))));
    for (const [k2, v] of Object.entries(after)) {
      if (UPDATE_OWN.test(k2) || listed.has(k2)) continue;
      if (k2 === 'work' || k2 === path.join('outputs', 'pcnx-report-runner')) continue;
      assert.equal(v, before[k2], `${k2} changed or appeared`);
    }
    for (const k2 of Object.keys(before)) assert.ok(k2 in after, `${k2} disappeared`);
    for (const f of files) if (!f.path.endsWith('config.json')) assert.equal(await readFile(path.join(rel, ...f.path.split('/')), 'utf8'), f.content.toString(), f.path);
  }
});

// ---- INV-SCRIPTS-26: Update never writes outside the software files of its own release ---------------------------------------
// Until Dec 3 2026 the manifest path filter only recognised '/' separators and the destination was not checked against the release
// root (DEFECT-SCRIPTS-06). Now a manifest path must be a plain relative path (Test-PCNXUpdatePath in Update-PCNX.ps1), checked
// before anything is copied; its destination must resolve inside the release; and the keep-local-config rule compares resolved
// paths. Minimal manifests: a private file named with backslashes, config.json named with backslashes, a path that leaves the
// release through ..\package (which resolves back inside the extracted package, so the package-side check passes), and config.json
// with a trailing dot (Windows drops it, so it names config.json). Control that is still accepted, exactly as before: config.json
// spelled in another case (the local config is kept). Since Dec 5 2026 Update runs Verify-PCNXPackage.ps1 on the download first,
// so each of these packages is now refused by the verifier (its message after the fixed prefix VERIFY_FAILED), the download folder
// is removed again and the release is byte-identical including work\; Test-PCNXUpdatePath stays as a second check behind it. One
// module named twice in two spellings, accepted (copied once) until Dec 5 2026, is now refused the same way.
const ESCAPES = {
  'private file via backslashes': {path: 'work\\pcnx-runner\\private\\archive-worker.json', entry: 'work/pcnx-runner/private/archive-worker.json', check: rel => path.join(rel, 'work', 'pcnx-runner', 'private', 'archive-worker.json'), verifier: 'Unexpected release file path.'},
  'config.json via backslashes': {path: 'outputs\\pcnx-report-runner\\config.json', entry: 'outputs/pcnx-report-runner/config.json', check: rel => path.join(appOf(rel), 'config.json'), verifier: 'Invalid manifest entry.'},
  'outside the release via ..': {path: '../package/escape.mjs', entry: 'escape.mjs', check: rel => path.join(path.dirname(rel), 'package', 'escape.mjs'), verifier: 'Unexpected or duplicate release file.'},
  'config.json with a trailing dot': {path: 'outputs/pcnx-report-runner/config.json.', entry: 'outputs/pcnx-report-runner/config.json', check: rel => path.join(appOf(rel), 'config.json'), verifier: 'Invalid manifest entry.'}
};
const escapeRuns = {};
const updateEscape = (t, label) => (escapeRuns[label] ??= updateEscapeRun(label));
async function updateEscapeRun(label) {
  const dir = await fixture('update-escape');
  onFileEnd(() => cleanup(dir));
  const rel = await updatableRelease(dir), e = ESCAPES[label], target = e.check(rel);
  const before = await readFile(target).catch(() => null), treeBefore = await snapshotTree(rel);
  const gh = await ghPackage(dir, 'x', '0.15.1', [{path: e.path, entry: e.entry, content: Buffer.from('SYNTHETIC REPLACED\n')}]);
  const res = await runUpdate(dir, rel, gh).then(r => ({ok: true, out: r.stdout}), err => ({ok: false, out: err.stderr + err.stdout}));
  return {before, after: await readFile(target).catch(() => null), res, treeBefore, treeAfter: await snapshotTree(rel)};
}
const notUpdateWork = s => Object.fromEntries(Object.entries(s).filter(([k]) => !/^work[\\/]update-[0-9a-f]{32}([\\/]|$)/.test(k)));
for (const label of Object.keys(ESCAPES)) {
  T(`INV-SCRIPTS-26 | TESTED (fixed Dec 3 2026, DEFECT-SCRIPTS-06) | update refuses a manifest path that would replace data or config, or write outside the release (${label})`, {skip: !isWin, timeout: 600000}, async t => {
    const {before, after, res} = await updateEscape(t, label);
    assert.ok(!res.ok || (before === null ? after === null : after?.equals(before)), `${label}: written`);
  });
  T(`DEFECT-SCRIPTS-06 pin (fixed Dec 3 2026) | update refuses the manifest path before anything is copied, and the release is byte-identical: ${label}`, {skip: !isWin, timeout: 600000}, async t => {
    const {before, after, res, treeBefore, treeAfter} = await updateEscape(t, label);
    assert.equal(res.ok, false, res.out);
    assert.ok(hasRefusal(res.out, ESCAPES[label].verifier), `${label}: ${res.out}`);
    assert.ok(before === null ? after === null : after?.equals(before), `${label}: the target changed`);
    assert.deepEqual(treeAfter, treeBefore, `${label}: the release changed (the download folder must be removed again)`);
  });
}
const STILL_ACCEPTED = {
  'config.json in another case (the local config is kept)': {files: [{path: 'OUTPUTS/PCNX-Report-Runner/CONFIG.JSON', entry: 'outputs/pcnx-report-runner/config.json', generic: true}], expect: 'kept'},
  'one module named twice in two spellings (refused by the package verifier since Dec 5 2026)': {files: [{path: 'outputs/pcnx-report-runner/a.mjs'}, {path: 'outputs/pcnx-report-runner/A.MJS', entry: 'second/a.mjs'}], expect: 'refused', verifier: 'Unexpected or duplicate release file.'}
};
T('DEFECT-SCRIPTS-06 | TESTED (fixed Dec 3 2026; verifier Dec 5 2026) | config.json spelled in another case is still accepted and keeps the local config; a module named twice in two spellings is now refused by the package verifier with the release byte-identical', {skip: !isWin, timeout: 900000}, async t => {
  await Promise.all(Object.entries(STILL_ACCEPTED).map(async ([label, x]) => {
    const dir = await fixture('update-accepted');
    t.after(() => cleanup(dir));
    const rel = await updatableRelease(dir), configBefore = await readFile(path.join(appOf(rel), 'config.json')), treeBefore = await snapshotTree(rel);
    const gh = await ghPackage(dir, 'a', '0.15.1', await Promise.all(x.files.map(async f => ({...f, content: f.generic ? await GENERIC_CONFIG() : Buffer.from('SYNTHETIC REPLACED\n')}))));
    const res = await runUpdate(dir, rel, gh).then(r => ({ok: true, out: r.stdout}), err => ({ok: false, out: err.stderr + err.stdout}));
    if (x.expect === 'refused') {
      assert.equal(res.ok, false, `${label}: ${res.out}`);
      assert.ok(hasRefusal(res.out, x.verifier), `${label}: ${res.out}`);
      assert.deepEqual(await snapshotTree(rel), treeBefore, `${label}: the release changed`);
      return;
    }
    assert.equal(res.ok, true, `${label}: ${res.out}`);
    assert.ok((await readFile(path.join(appOf(rel), 'config.json'))).equals(configBefore), `${label}: the local config changed`);
  }));
});

// The path rule itself: Test-PCNXUpdatePath taken from the real Update-PCNX.ps1 by its syntax tree, run under PowerShell 7 and 5.1.
// Accepted: every path today's manifest.json lists, and random plain paths (1-4 names of letters, digits, spaces, dots, brackets,
// punctuation and non-ASCII letters; no name '.', '..', ending in '.' or ' ', containing '~', or a device name). Refused: a fixed
// list of every refused form, and random plain paths with one such form put in.
const UPDATE_PATH_FN = `$tk = $null; $er = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($c.script, [ref]$tk, [ref]$er)
$fn = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-PCNXUpdatePath' }, $true))[0]
. ([scriptblock]::Create($fn.Extent.Text))
@{ v = @(foreach ($p in $c.paths) { [bool](Test-PCNXUpdatePath $p) }) }`;
const NAME_CHARS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', ' ', '.', '_', '-', '(', ')', '+', ',', ';', '=', '@', '#', '$', '%', '&', "'", '!', '{', '}', '[', ']', '\u00e9', '\u00fc', '\u00df', '\u0416', '\u4e2d'];
const DEVICE = /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)/i;
const plainName = fc.string({unit: fc.constantFrom(...NAME_CHARS), minLength: 1, maxLength: 12}).filter(s => s !== '.' && s !== '..' && !/[. ]$/.test(s) && !DEVICE.test(s));
const plainPath = fc.array(plainName, {minLength: 1, maxLength: 4}).map(a => a.join('/'));
const BAD_PATHS = ['', '/', 'a/', '/a.mjs', '//server/share/a.mjs', 'a//b.mjs', './a.mjs', 'a/./b.mjs', '../a.mjs', 'a/../b.mjs', 'outputs/..', 'a\\b.mjs',
  'outputs\\pcnx-report-runner\\config.json', 'C:/a.mjs', 'C:a.mjs', 'c:\\a.mjs', 'a.mjs:stream', 'outputs/pcnx-report-runner/config.json.', 'outputs/pcnx-report-runner/config.json ',
  'a./b.mjs', 'a /b.mjs', 'OUTPUT~1/PCNX-R~1/config.json', 'a~b.mjs', 'a*b.mjs', 'a?b.mjs', 'a"b.mjs', 'a<b.mjs', 'a>b.mjs', 'a|b.mjs', 'a\u0001b.mjs', 'a\tb.mjs', 'a\u001fb.mjs',
  'NUL', 'nul.mjs', 'outputs/CON/a.mjs', 'COM1', 'lpt9.log', 'Aux.json', 7, null, true];
const INJECT = ['\\', '/../', '/./', '//', ':', '~', '*', '?', '"', '<', '>', '|', '\u0000', '\u0007'];
T('DEFECT-SCRIPTS-06 | PROVED-BOUNDED | Test-PCNXUpdatePath accepts every path today\'s manifest.json lists and every generated plain relative path, and refuses every listed non-plain form and every generated path with one such form put in (PowerShell 7 and 5.1)', {skip: !isWin, timeout: 900000}, async t => {
  const dir = await fixture('update-path-rule');
  t.after(() => cleanup(dir));
  const listed = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')).files.map(f => f.path);
  const good = [...listed, ...fc.sample(plainPath, {numRuns: runs(300, 3000)})];
  const injected = fc.sample(fc.tuple(plainPath, fc.constantFrom(...INJECT), fc.nat()), {numRuns: runs(100, 1000)})
    .map(([p, bad, k]) => { const i = 1 + (k % Math.max(1, p.length - 1)); return p.slice(0, i) + bad + p.slice(i); });
  const tail = fc.sample(fc.tuple(plainPath, fc.constantFrom('.', ' ')), {numRuns: runs(30, 300)}).map(([p, end]) => p + end);
  const bad = [...BAD_PATHS, ...injected, ...tail];
  const script = path.join(root, 'Update-PCNX.ps1');
  for (const engine of [PWSH, 'powershell.exe']) {
    const [r] = await psBatch({dir, engine, cases: [{script, paths: [...good, ...bad]}], body: UPDATE_PATH_FN});
    assert.equal(r.v.length, good.length + bad.length, engine);
    good.forEach((p, i) => assert.equal(r.v[i], true, `${engine}: refused a plain path ${JSON.stringify(p)}`));
    bad.forEach((p, i) => assert.equal(r.v[good.length + i], false, `${engine}: accepted ${JSON.stringify(p)}`));
  }
  t.diagnostic(`accepted ${listed.length} manifest paths and ${good.length - listed.length} generated plain paths; refused ${bad.length} (${BAD_PATHS.length} listed, ${injected.length + tail.length} generated); both engines`);
});

// ---- INV-SCRIPTS-27: an update that fails part-way leaves a runnable release ----------------------------------------------------
// Until Dec 3 2026 Update copied files one by one over the release, kept a backup, restored nothing on failure and did not say where
// the backup was (DEFECT-SCRIPTS-07). Now every file is backed up before any is replaced (a failure there changes nothing), any
// failure after the first replacement (a copy, or the packaged Install) puts the replaced files back, removes added files and the
// folders the update created, and every outcome names the backup folder.
const updateLocked = once(async () => {
  const dir = await fixture('update-partial');
  onFileEnd(() => cleanup(dir));
  const rel = await updatableRelease(dir);
  const gh = await ghPackage(dir, 'l', '0.15.1', ['a.mjs', 'b.mjs'].map(n => ({path: `outputs/pcnx-report-runner/${n}`, content: Buffer.from(`// NEW ${n}\n`)})));
  const manifestBefore = await readFile(path.join(rel, 'manifest.json'), 'utf8');
  const [r] = await psBatch({dir, env: {PCNX_GH: gh}, cases: [{rel, b: path.join(appOf(rel), 'b.mjs')}], body: `$lock = [IO.File]::Open($c.b, 'Open', 'Read', 'None'); try { & (Join-Path $c.rel 'Update-PCNX.ps1') -Repo 'owner/repo' -ConfigPath '${path.join(dir, 'config.toml')}' -ClaudeConfigPath '${path.join(dir, 'claude.json')}' -SkipDependencies | Out-Null; @{ ok = $true } } catch { @{ ok = $false; m = $_.Exception.Message } } finally { $lock.Dispose() }`});
  const read = n => readFile(path.join(appOf(rel), n), 'utf8');
  return {r, a: await read('a.mjs'), b: await read('b.mjs'), manifestSame: (await readFile(path.join(rel, 'manifest.json'), 'utf8')) === manifestBefore, backups: (await readdir(path.join(rel, 'work'))).filter(n => n.startsWith('update-')), regs: await exists(path.join(dir, 'config.toml'))};
});
T('INV-SCRIPTS-27 | TESTED (fixed Dec 3 2026, DEFECT-SCRIPTS-07) | an update that fails part-way leaves the release all old or all new', {skip: !isWin, timeout: 600000}, async t => {
  const {a, b} = await updateLocked(t);
  assert.equal(a.startsWith('// NEW'), b.startsWith('// NEW'), `mixed release: a=${a.trim()} b=${b.trim()}`);
});
T('DEFECT-SCRIPTS-07 pin (fixed Dec 3 2026) | a file locked part-way through an update stops it before any software file is replaced: all files old, the old manifest, Install not run, and the message names the backup folder', {skip: !isWin, timeout: 600000}, async t => {
  const {r, a, b, manifestSame, backups, regs} = await updateLocked(t);
  assert.equal(r.ok, false);
  assert.equal(a, '// OLD a.mjs\n');
  assert.equal(b, '// OLD b.mjs\n');
  assert.equal(manifestSame, true);
  assert.equal(backups.length, 1);
  assert.equal(regs, false, 'Install never ran');
  assert.match(r.m, /^Update stopped before any software file was replaced: .* This release is unchanged\. Backup folder \(partial\): .*[\\/]work[\\/]update-[0-9a-f]{32}[\\/]previous-software$/s);
});

// A failure after files were replaced. Domain: {b.mjs readable but not writable (a, Install, Common and claude-config are replaced
// first), the packaged Install fails after every file was copied (its claude-config.mjs exits 7)}; the package also adds a module (and
// the root helpers the fixture release lacks). Until Dec 5 2026 it also added a module in a new folder (lib/added.mjs); the package
// verifier Update now runs refuses any such path, so no verified package can add a folder and that case was removed. Expected: the release is byte-identical to before (the Install case keeps the mcp-config.toml Install
// writes before registering), no registration exists, and the message names the backup folder.
const updateRestoreRuns = once(() => Promise.all(['write-locked file', 'Install fails'].map(async kind => {
  const dir = await fixture(kind === 'Install fails' ? 'update-restore-install' : 'update-restore-lock');
  onFileEnd(() => cleanup(dir));
  const rel = await updatableRelease(dir);
  const files = ['a.mjs', 'new-module.mjs', 'b.mjs', 'c.mjs'].map(n => ({path: `outputs/pcnx-report-runner/${n}`, content: Buffer.from(`// NEW ${n}\n`)}));
  const gh = await ghPackage(dir, 'r', '0.15.1', files, kind === 'Install fails' ? {claudeConfig: Buffer.from('process.exit(7);\n')} : {});
  const before = await snapshotTree(rel);
  const [r] = await psBatch({dir, env: {PCNX_GH: gh}, cases: [{rel, b: path.join(appOf(rel), 'b.mjs'), lock: kind === 'write-locked file'}], body: `$lock = if ($c.lock) { [IO.File]::Open($c.b, 'Open', 'Read', 'Read') } else { $null }
$lines = New-Object System.Collections.ArrayList
try { & (Join-Path $c.rel 'Update-PCNX.ps1') -Repo 'owner/repo' -ConfigPath '${path.join(dir, 'config.toml')}' -ClaudeConfigPath '${path.join(dir, 'claude.json')}' -SkipDependencies | ForEach-Object { $null = $lines.Add([string]$_) }; @{ ok = $true; out = @($lines) } } catch { @{ ok = $false; out = @($lines); m = $_.Exception.Message } } finally { if ($lock) { $lock.Dispose() } }`});
  return {kind, r, before, after: await snapshotTree(rel), codex: await exists(path.join(dir, 'config.toml')), claude: await exists(path.join(dir, 'claude.json'))};
})));
T('DEFECT-SCRIPTS-07 | TESTED (fixed Dec 3 2026) | when a file cannot be written part-way, or the packaged Install fails after every file was copied, the update puts the previous files back (added files removed), keeps the old manifest, leaves no registration and names the backup folder', {skip: !isWin, timeout: 900000}, async () => {
  for (const x of await updateRestoreRuns()) {
    assert.equal(x.r.ok, false, x.kind);
    assert.match(x.r.m, /^Update to PCNX MCP 0\.15\.1 failed, so the previous software files were put back\. Previous software is saved at .*[\\/]work[\\/]update-[0-9a-f]{32}[\\/]previous-software\. /s, x.kind);
    const strip = s => Object.fromEntries(Object.entries(notUpdateWork(s)).filter(([k]) => !(x.kind === 'Install fails' && k === 'mcp-config.toml')));
    assert.deepEqual(strip(x.after), strip(x.before), `${x.kind}: the release is not as it was`);
    assert.equal(x.codex, false, `${x.kind}: Codex registered`);
    assert.equal(x.claude, false, `${x.kind}: Claude Code registered`);
    if (x.kind === 'Install fails') assert.match(x.r.m, /Claude Code registration failed, so the Codex registration this install had added was removed again/);
  }
});

// ---- Guard: healthy updates keep today's outcome (DEFECT-SCRIPTS-06 and -07 fixes) ---------------------------------------------
// A package listing every path today's manifest.json lists (synthetic contents; the real PCNX-Common.ps1 and claude-config.mjs, and
// the Install-PCNX.ps1 of the side under test), applied by the pre-fix and by today's Update-PCNX.ps1 on twin releases, in two
// variants: {customised local config.json, no registrations} and {no local config.json, both clients registered on the release with
// an external state folder}. Oracle: the pre-fix pair. Success, printed lines, and every file under the twin must be identical.
async function updateTwin(base, name, variant, scripts, names) {
  const d = path.join(base, name), rel = await updatableRelease(d);
  if (scripts) await writeFile(path.join(rel, 'Update-PCNX.ps1'), scripts['Update-PCNX.ps1']);
  const codex = path.join(d, 'config.toml'), claude = path.join(d, 'claude.json');
  if (variant === 'no local config, registered') {
    await rm(path.join(appOf(rel), 'config.json'));
    const state = path.join(d, 'external-state');
    await writeFile(claude, claudeJson(rel, {state})); await writeFile(codex, codexToml(rel, {state}));
  }
  const gh = await ghPackage(base, name, '0.15.1', names.map(p => ({path: p, content: Buffer.from(`// SYNTHETIC ${p}\n`)})), {install: scripts?.['Install-PCNX.ps1']});
  return {gh, c: {script: path.join(rel, 'Update-PCNX.ps1'), args: {Repo: 'owner/repo', ConfigPath: codex, ClaudeConfigPath: claude, SkipDependencies: true}}};
}
T('DEFECT-SCRIPTS-06 and -07 guard | TESTED (both variants with PCNX_PROP_DEEP=1; default run: the registered one) | an update whose package lists every path today\'s manifest.json lists gives exactly the pre-fix outcome, with a customised local config and no registrations, and with no local config and both clients registered', {skip: !isWin, timeout: 1800000}, async t => {
  const scripts = await oracle();
  if (!scripts) return t.skip(NO_ORACLE);
  const dir = await fixture('guard-update');
  t.after(() => cleanup(dir));
  await fakeRuntime(dir);
  const always = new Set(['Install-PCNX.ps1', 'outputs/pcnx-report-runner/PCNX-Common.ps1', 'outputs/pcnx-report-runner/claude-config.mjs']);
  // package.json, package-lock.json and config.json keep the valid contents verifiedPackage gives them, so the package verifies.
  const valid = /^outputs\/pcnx-report-runner\/(package\.json|package-lock\.json|config\.json)$/;
  const names = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')).files.map(f => f.path).filter(p => !always.has(p) && !valid.test(p));
  const installShas = [sha(scripts['Install-PCNX.ps1']), sha(await readFile(path.join(root, 'Install-PCNX.ps1')))];
  const variants = sampleOf(['no local config, registered', 'customised config, no registrations'], 1);
  const twins = [];
  for (const [i, v] of variants.entries()) twins.push({v, id: `u${i}`, o: await updateTwin(dir, `u${i}o`, v, scripts, names), n: await updateTwin(dir, `u${i}n`, v, null, names)});
  const res = await Promise.all(twins.flatMap(x => [x.o, x.n]).map(s => psBatch({dir, env: {PCNX_GH: s.gh}, cases: [s.c], body: RUN_SCRIPT}).then(r => r[0])));
  // The downloaded zip and its checksum differ by the packaged Install; manifests differ only by its hash.
  const skip = rel => isScript(rel) || /[\\/](pcnx-mcp-windows\.zip|SHA256SUMS\.txt)$/.test(rel);
  const content = (rel, text) => /manifest\.json$/.test(rel) ? installShas.reduce((s, h) => s.split(h).join('<INSTALL-SHA256>'), text) : text;
  for (const [i, x] of twins.entries()) {
    const O = path.join(dir, x.id + 'o'), N = path.join(dir, x.id + 'n'), no = normalizer([O, await realpath(O)]), nn = normalizer([N, await realpath(N)]);
    assert.equal(res[2 * i].ok, true, `${x.v}: the healthy update did not succeed: ${res[2 * i].m}`);
    assert.deepEqual(outcome(res[2 * i + 1], nn), outcome(res[2 * i], no), x.v);
    assert.deepEqual(await twinTree(N, nn, skip, content), await twinTree(O, no, skip, content), x.v);
  }
  t.diagnostic(`${names.length + always.size} manifest paths, ${variants.length} variants, identical outcome and files`);
});

// ---- DEFECT-SCRIPTS-06 (Dec 5 2026): Update runs Verify-PCNXPackage.ps1 before it changes anything ---------------------------------
// Oracle: Update-PCNX.ps1 exactly as it was at commit 394e43c (before the verifier call), read from git by blob id and checked by
// SHA-256. Healthy guard: a verifying package that lists every path today's manifest.json lists, applied by the frozen and by today's
// Update on twin releases, run as a process (`powershell.exe -File`, as Update PCNX.cmd runs it, and PowerShell 7) in both variants.
// Exit code, every printed line and every file under the twin must be identical.
const ORACLE_DEC5 = {'Update-PCNX.ps1': ['c3a6d8a914450095aa336241c0adcdcb594ed3da', '6567960e9f2e08f4a6603ce63bbb4ddf0972e68c46715546d9e86c2b265f8899']};
const oracleDec5 = once(async () => {
  const [blob, hash] = ORACLE_DEC5['Update-PCNX.ps1'];
  const {stdout} = await run('git', ['-C', root, 'cat-file', 'blob', blob], {encoding: 'buffer', windowsHide: true, maxBuffer: 16 * 1024 * 1024}).catch(() => ({stdout: null}));
  if (!stdout) return null;
  assert.equal(sha(stdout), hash, 'oracle copy of Update-PCNX.ps1 at 394e43c');
  return stdout;
});
const NO_ORACLE_DEC5 = 'git or commit 394e43c is not available, so the Update-PCNX.ps1 of Dec 5 2026 cannot be read';
const ENGINES = [['PowerShell 7', PWSH], ['Windows PowerShell 5.1', PS51]];
const runProcess = (engine, c, gh, dir) => ps(engine, c.script, ['-Repo', c.args.Repo, '-ConfigPath', c.args.ConfigPath, '-ClaudeConfigPath', c.args.ClaudeConfigPath, '-SkipDependencies'], isolatedEnv(dir, {PCNX_GH: gh}))
  .then(r => ({code: 0, out: r.stdout, err: r.stderr}), e => ({code: e.code, out: e.stdout, err: e.stderr}));
T('DEFECT-SCRIPTS-06 guard (Dec 5 2026) | TESTED | with a package that verifies, Update gives exactly the outcome of the Update of 394e43c (no verifier): same exit code, same printed lines, same files and bytes, under Windows PowerShell 5.1 and PowerShell 7, with a customised local config and no registrations, and with no local config and both clients registered', {skip: !isWin, timeout: 1800000}, async t => {
  const frozen = await oracleDec5();
  if (!frozen) return t.skip(NO_ORACLE_DEC5);
  const dir = await fixture('gv');
  t.after(() => cleanup(dir));
  await fakeRuntime(dir);
  const always = new Set(['Install-PCNX.ps1', 'outputs/pcnx-report-runner/PCNX-Common.ps1', 'outputs/pcnx-report-runner/claude-config.mjs']);
  const valid = /^outputs\/pcnx-report-runner\/(package\.json|package-lock\.json|config\.json)$/;
  const names = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')).files.map(f => f.path).filter(p => !always.has(p) && !valid.test(p));
  const cases = [];
  for (const [e, [label, engine]] of ENGINES.entries()) for (const [i, v] of ['no local config, registered', 'customised config, no registrations'].entries()) {
    const id = 'abcd'[2 * e + i];
    // Windows PowerShell 5.1 (.NET Framework) cannot copy or expand a file whose full path reaches 260 characters, with the
    // frozen Update as with today's: on 5.1 the package leaves out the paths whose backup copy (the longest destination,
    // <release>\work\update-<32 hex>\previous-software\<path>) would pass 247 characters. Reported as left out.
    const longest = (await realpath(dir)).length + `\\${id}o\\release\\work\\update-${'0'.repeat(32)}\\previous-software\\`.length;
    const fits = engine === PS51 ? names.filter(p => longest + p.length <= 247) : names;
    cases.push({label: `${label}, ${v}`, engine, id, left: names.length - fits.length, o: await updateTwin(dir, id + 'o', v, {'Update-PCNX.ps1': frozen}, fits), n: await updateTwin(dir, id + 'n', v, null, fits)});
  }
  // One run at a time (each run starts PowerShell and the packaged Install). The twins differ only in the Update-PCNX.ps1 they ran,
  // which the update saves in its backup folder; the package replaces the root copy with the same bytes in both.
  for (const x of cases) {
    const O = path.join(dir, x.id + 'o'), N = path.join(dir, x.id + 'n'), no = normalizer([O, await realpath(O)]), nn = normalizer([N, await realpath(N)]);
    const ro = await runProcess(x.engine, x.o.c, x.o.gh, dir), rn = await runProcess(x.engine, x.n.c, x.n.gh, dir);
    assert.equal(ro.code, 0, `${x.label}: the frozen Update did not succeed: ${ro.err}`);
    assert.deepEqual({code: rn.code, out: nn(rn.out), err: nn(rn.err)}, {code: ro.code, out: no(ro.out), err: no(ro.err)}, x.label);
    assert.match(rn.out, /Updated to PCNX MCP 0\.15\.1/, x.label);
    const skip = rel => /[\\/]previous-software[\\/]Update-PCNX\.ps1$/.test(rel);
    assert.deepEqual(await twinTree(N, nn, skip), await twinTree(O, no, skip), x.label);
  }
  t.diagnostic(`${names.length + always.size} manifest paths, ${cases.length} runs per side (2 engines x 2 variants), identical exit code, output and files; left out on Windows PowerShell 5.1 for path length: ${cases.map(c => c.left).join(', ')}`);
});

// A package that fails verification leaves the release, the work folder and both config files byte-identical, under both engines.
// Domain: one package per kind of verifier refusal Update can meet on a download, plus a release with no work folder (the folder
// Update makes for the download is removed again) and a release whose Verify-PCNXPackage.ps1 is missing (refused before download).
const FAILING = {
  'checksum file names another hash': {sums: h => `${'0'.repeat(64)}  pcnx-mcp-windows.zip\n`, verifier: 'Release checksum failed.'},
  'private data in the package': {files: [{path: 'work/pcnx-runner/private/login.dpapi', content: 'SYNTHETIC'}], verifier: 'Unexpected release file path.'},
  'a file the manifest does not declare': {edit: ({entries}) => entries.push({name: 'outputs/pcnx-report-runner/undeclared.mjs', data: Buffer.from('// SYNTHETIC\n')}), verifier: 'Release contains undeclared files.'},
  'a file whose bytes differ from its manifest hash': {edit: ({entries}) => { entries.find(e => e.name === 'outputs/pcnx-report-runner/a.mjs').data = Buffer.from('// TAMPERED\n'); }, files: [{path: 'outputs/pcnx-report-runner/a.mjs', content: '// NEW a.mjs\n'}], verifier: 'Manifest hash failed: outputs/pcnx-report-runner/a.mjs'},
  'a required helper missing': {edit: ({entries, manifest}) => { entries.splice(entries.findIndex(e => e.name === 'Rollback-PCNX.ps1'), 1); manifest.files = manifest.files.filter(f => f.path !== 'Rollback-PCNX.ps1'); }, verifier: 'Required helper missing: Rollback-PCNX.ps1'},
  'package.json of another version': {files: [{path: 'outputs/pcnx-report-runner/package.json', content: JSON.stringify({version: '0.15.2'})}], verifier: 'Release versions do not match.'},
  'a config.json that is not the generic template': {files: [{path: 'outputs/pcnx-report-runner/config.json', content: JSON.stringify({private_directory: 'C:/private'})}], verifier: 'Release config is not the generic public template.'},
  'no work folder in the release, checksum refused': {sums: h => `${h}  pcnx-mcp-windows.zip\n${h}  pcnx-mcp-windows.zip\n`, noWork: true, verifier: 'Release checksum failed.'}
};
const failingRuns = once(async () => {
  const dir = await fixture('update-verify-fail');
  onFileEnd(() => cleanup(dir));
  await fakeRuntime(dir);
  const out = [];
  for (const [e, [engine, exe]] of ENGINES.entries()) for (const [k, [label, x]] of [...Object.entries(FAILING), ['no Verify-PCNXPackage.ps1 in the release', {missing: true}]].entries()) {
    const d = path.join(dir, `f${e}${k}`), rel = await updatableRelease(d);
    const state = path.join(d, 'external-state'), codex = path.join(d, 'config.toml'), claude = path.join(d, 'claude.json');
    await writeFile(claude, claudeJson(rel, {state})); await writeFile(codex, codexToml(rel, {state}));
    if (x.noWork) await rm(path.join(rel, 'work'), {recursive: true});
    if (x.missing) await rm(path.join(rel, 'Verify-PCNXPackage.ps1'));
    const pkg = await verifiedPackage(d, 'f', '0.15.1', (x.files ?? []).map(f => ({...f, content: Buffer.from(f.content)})), {edit: x.edit, sums: x.sums});
    const before = await snapshotTree(d);
    const c = {script: path.join(rel, 'Update-PCNX.ps1'), args: {Repo: 'owner/repo', ConfigPath: codex, ClaudeConfigPath: claude}};
    const [r] = await psBatch({dir: d, engine: exe, env: {PCNX_GH: pkg.gh}, cases: [{...c, args: {...c.args, SkipDependencies: true}}], body: RUN_SCRIPT});
    const mid = await snapshotTree(d);
    const p = await runProcess(exe, c, pkg.gh, d);
    out.push({label: `${engine}: ${label}`, x, r, p, before, mid, after: await snapshotTree(d)});
  }
  return out;
});
T('DEFECT-SCRIPTS-06 | TESTED (fixed Dec 5 2026) | Update runs Verify-PCNXPackage.ps1 on the download before anything is backed up or replaced: a package that fails verification stops the update with the verifier\'s reason, exit code 1, and the release, its work folder and both config files byte-identical (Windows PowerShell 5.1 and PowerShell 7)', {skip: !isWin, timeout: 1800000}, async t => {
  for (const y of await failingRuns()) {
    const want = y.x.missing ? 'Verify-PCNXPackage.ps1 is missing from this release, so a download could not be checked. Nothing was changed.' : VERIFY_FAILED + y.x.verifier;
    assert.equal(y.r.ok, false, `${y.label}: not refused`);
    assert.equal(y.r.m, want, y.label);
    assert.deepEqual(y.r.out, [y.r.out[0]], `${y.label}: printed more than the data-folder line`);
    assert.equal(y.p.code, 1, `${y.label}: exit code`);
    assert.ok(flat(y.p.err).includes(flat(want)), `${y.label}: ${y.p.err}`);
    assert.deepEqual(y.mid, y.before, `${y.label}: in-process run changed files`);
    assert.deepEqual(y.after, y.before, `${y.label}: process run changed files`);
  }
});

T.flush();
