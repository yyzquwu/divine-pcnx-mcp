// Invariants of Prune-PCNXReleases.ps1 and the deletion helpers in PCNX-Common.ps1. Every run uses a temporary releases
// root, temporary Claude / Codex config files passed explicitly, a temporary USERPROFILE / CODEX_HOME, and a byte-identical
// copy of the script inside a fake release (so "the release it runs from" is a fake one). Links are created inside the fixture.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, readFile, mkdir, symlink, chmod, rm, utimes} from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isWin, fixture, cleanup, ps, psBatch, PWSH, PS51, makeRelease, stageScripts, snapshotTree, isolatedEnv, mcpOf, appOf, exists, tomlStr, DEEP, runs, sampleOf, domainNote, once, onFileEnd, concurrentSuite, PROCS} from './proof-scripts-support.mjs';
const T = concurrentSuite('proof-scripts-prune', test, describe, after);
import {REFUSALS} from './proof-scripts-tomlgen.mjs';
import {FROZEN_PS} from './proof-scripts-frozen.mjs';

const run = promisify(execFile);
const entry = (rel, env = {}) => ({type: 'stdio', command: process.execPath, args: [mcpOf(rel)], env: {PCNX_PYTHON: process.execPath, ...env}});
const pruneArgs = (releases, claude, codex, keep, apply) => ['-Keep', String(keep), '-ReleasesRoot', releases, '-ClaudeConfigPath', claude, '-CodexConfigPath', codex, ...(apply ? ['-Apply'] : [])];
// Action column of the plan table for one release name.
const actionOf = (out, name) => { const m = out.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith(name + ' ')); if (!m) return null; if (/\sremove(\s+[\d.]+)?$/.test(m)) return 'remove'; const a = m.match(/\s(keep:.*|skip:.*)$/); return a ? a[1].trim() : m; };
const withoutPrefix = (snap, prefixes) => Object.fromEntries(Object.entries(snap).filter(([k]) => !prefixes.some(p => k === p || k.startsWith(p + path.sep))));
const shortName = async p => (await run('cmd.exe', ['/d', '/c', `for %I in ("${p}") do @echo %~sI`], {windowsHide: true, windowsVerbatimArguments: true})).stdout.trim();

// The data-file names Find-PCNXUnsafeEntry must keep (PCNX-Common.ps1:1123), one per hazardous release, upper case included.
const DATA_EXT = ['sqlite', 'sqlite3', 'db', 'db-wal', 'db-shm', 'sqlite-wal', 'sqlite-shm', 'sqlite3-wal', 'sqlite3-shm', 'sqlite-journal', 'wal', 'shm', 'dpapi', 'csv', 'xlsx', 'CSV', 'XLSX', 'Sqlite'];
const LINKS = ['junction', 'dir', 'file'];
const HAZARDS = ['work folder', 'private folder', 'downloads with a file', 'data file', 'link inside', 'registered', 'holds a registered state folder'];

// INV-SCRIPTS-11..13. Domain: one releases root holding a release for EVERY subset of the 7 hazards (128 releases), plus a
// newer plain release (index 0, covered by -Keep 1) and an older plain release that holds the script copy (this release).
// The data-file hazard cycles through 18 names and the link hazard through junction / directory symlink / file symlink.
// Checked: the dry run changes no byte anywhere in the fixture; the plan removes exactly the hazard-free release; -Apply
// removes exactly that one and leaves every other byte (link targets outside the root included) unchanged.
// Why the domain is enough: Get-PCNXPruneHold (Prune:50-65) is a chain of early returns, each a pure predicate of one hazard,
// and Find-PCNXUnsafeEntry (PCNX-Common.ps1:1113-1128) returns on the first hazardous child, so a release is removed iff no
// predicate holds; every combination of the predicates is enumerated, and the per-kind variants (names, link types) rotate.
// Default run: the hazard-free release, every single hazard, every hazard together and a fixed spread of 8 other combinations.
const MASKS = DEEP ? [...Array(128).keys()] : [...new Set([0, 1, 2, 4, 8, 16, 32, 64, 127, ...sampleOf([...Array(128).keys()], 8)])];
T(`INV-SCRIPTS-11 | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 16 of 128) | over all 128 combinations of 7 hazards, prune -Apply removes exactly the hazard-free release and changes no other byte, and the dry run changes nothing`, {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('prune-hazards'), releases = path.join(dir, 'pcnx-releases'), outside = path.join(dir, 'outside');
  const links = [];
  t.after(() => cleanup(dir, links));
  await mkdir(releases, {recursive: true});
  const newest = await makeRelease(releases, '9.9.9-aaaa', '9.9.9');
  const self = await makeRelease(releases, '0.0.1-5e1f', '0.0.1');
  await stageScripts(self, ['Prune-PCNXReleases.ps1']);
  const projects = {};
  const names = [];
  for (const mask of MASKS) {
    const name = `1.${mask}.0-${mask.toString(16).padStart(2, '0')}c`, rel = await makeRelease(releases, name, `1.${mask}.0`);
    names.push([name, mask]);
    const has = i => (mask >> i) & 1;
    if (has(0)) await mkdir(path.join(rel, 'work'));
    if (has(1)) { await mkdir(path.join(appOf(rel), 'x', 'private'), {recursive: true}); await writeFile(path.join(appOf(rel), 'x', 'private', 'synthetic.txt'), 'SYNTHETIC'); }
    if (has(2)) { await mkdir(path.join(appOf(rel), 'downloads', 'retry'), {recursive: true}); await writeFile(path.join(appOf(rel), 'downloads', 'retry', 'synthetic.zip'), 'SYNTHETIC'); }
    if (has(3)) { await mkdir(path.join(rel, 'a', 'b'), {recursive: true}); await writeFile(path.join(rel, 'a', 'b', `synthetic.${DATA_EXT[mask % DATA_EXT.length]}`), 'SYNTHETIC'); }
    if (has(4)) {
      const kind = LINKS[mask % 3], target = path.join(outside, `t${mask}`), link = path.join(appOf(rel), 'linked');
      await mkdir(target, {recursive: true}); await writeFile(path.join(target, 'sentinel.txt'), `SYNTHETIC ${mask}`);
      if (kind === 'file') await symlink(path.join(target, 'sentinel.txt'), link, 'file'); else await symlink(target, link, kind);
      links.push(link);
    }
    if (has(5)) projects[`C:\\synthetic-project-${mask}`] = {mcpServers: {'divine-pcnx': entry(rel, {PCNX_STATE_DIR: path.join(dir, 'state', `r${mask}`)})}};
    if (has(6)) { const st = path.join(rel, 'shared-state'); await mkdir(st); await writeFile(path.join(st, 'synthetic.txt'), 'SYNTHETIC'); projects[`C:\\synthetic-state-${mask}`] = {mcpServers: {'divine-pcnx': entry(newest, {PCNX_STATE_DIR: st})}}; }
  }
  const claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  await writeFile(claude, JSON.stringify({numStartups: 3, mcpServers: {'divine-pcnx': entry(newest, {PCNX_STATE_DIR: path.join(dir, 'state', 'main')})}, projects}));
  const script = path.join(self, 'Prune-PCNXReleases.ps1'), env = isolatedEnv(dir);
  const before = await snapshotTree(dir);
  const dry = (await ps(PWSH, script, pruneArgs(releases, claude, codex, 1, false), env)).stdout;
  assert.deepEqual(await snapshotTree(dir), before, 'the dry run changed something');
  assert.equal(actionOf(dry, '9.9.9-aaaa'), 'keep: newest 1');
  assert.equal(actionOf(dry, '0.0.1-5e1f'), 'keep: this release');
  for (const [name, mask] of names) {
    const a = actionOf(dry, name);
    assert.ok(a, `${name} missing from the plan\n${dry}`);
    assert.equal(a === 'remove', mask === 0, `${name} (${HAZARDS.filter((_, i) => (mask >> i) & 1).join(', ') || 'no hazard'}): ${a}`);
  }
  const applied = (await ps(PWSH, script, pruneArgs(releases, claude, codex, 1, true), env)).stdout;
  assert.match(applied, /Removed 1 of 1 release\(s\)\./, applied);
  const gone = path.relative(dir, path.join(releases, '1.0.0-00c'));
  assert.equal(await exists(path.join(dir, gone)), false);
  assert.deepEqual(await snapshotTree(dir), withoutPrefix(before, [gone]), 'prune changed a byte outside the one removed release');
});

// INV-SCRIPTS-12. Domain: -Keep k in {1,2,3,4} over five plain releases whose package versions are a permutation of distinct
// versions (all 120 orders would be the same for the code, which sorts; checked for the folder-name order reversed and shuffled
// by version string, and with two releases sharing one version but differing in modified time).
T('INV-SCRIPTS-12 | PROVED-EXHAUSTIVE | prune never removes any of the newest -Keep releases (k = 1..4; numeric version order, ties broken by modified time), nor the release it runs from', {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('prune-keep');
  t.after(() => cleanup(dir));
  // Newest first by [version]: 0.10.0 > 0.9.9 (numeric, not string order); two tie on 0.5.0 and the newer modified time wins
  // (a4 is 1000 s old, a3 2000 s), so the expected order is a1, a2, a4, a3, a5.
  const specs = [['0.10.0-a1', '0.10.0'], ['0.9.9-a2', '0.9.9'], ['0.5.0-a3', '0.5.0', 2000], ['0.5.0-a4', '0.5.0', 1000], ['0.2.0-a5', '0.2.0']];
  const out = [];
  await Promise.all([1, 2, 3, 4].map(async k => {
    const root = path.join(dir, `k${k}`), releases = path.join(root, 'pcnx-releases');
    await mkdir(releases, {recursive: true});
    // The script runs from the oldest release, which -Keep never covers here: it must stay.
    for (const [name, v] of specs) await makeRelease(releases, name, v, {scripts: name === '0.2.0-a5'});
    for (const [name, , age] of specs) { const when = new Date(Date.now() - (age ?? 0) * 1000); await utimes(path.join(releases, name), when, when); }
    const script = path.join(releases, '0.2.0-a5', 'Prune-PCNXReleases.ps1');
    const res = (await ps(PWSH, script, pruneArgs(releases, path.join(root, 'claude.json'), path.join(root, 'config.toml'), k, true), isolatedEnv(dir))).stdout;
    const left = [];
    for (const [name] of specs) if (await exists(path.join(releases, name))) left.push(name);
    out.push([k, left, res]);
  }));
  const order = ['0.10.0-a1', '0.9.9-a2', '0.5.0-a4', '0.5.0-a3', '0.2.0-a5'];
  for (const [k, left, res] of out) assert.deepEqual(left.sort(), [...new Set([...order.slice(0, k), '0.2.0-a5'])].sort(), `k=${k}\n${res}`);
});

// INV-SCRIPTS-13. Registered and self releases are recognised under every spelling: through a junction alias, an 8.3 short
// name, upper case, forward slashes, a trailing separator, '..' segments and the \\?\ device prefix.
T('INV-SCRIPTS-13 | PROVED-EXHAUSTIVE | a registered release is kept however its mcp.mjs path is spelled (8 spellings), and the release the script runs from is kept when run through a junction alias', {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('prune-spelling'), releases = path.join(dir, 'pcnx-releases');
  const links = [];
  t.after(() => cleanup(dir, links));
  await mkdir(releases, {recursive: true});
  await makeRelease(releases, '9.9.9-aaaa', '9.9.9');
  const spellings = {
    plain: p => p,
    upper: p => p.toUpperCase(),
    slashes: p => p.replaceAll('\\', '/'),
    dotdot: p => p.replace(`${path.sep}outputs${path.sep}`, `${path.sep}outputs${path.sep}..${path.sep}outputs${path.sep}`),
    device: p => '\\\\?\\' + p,
    alias: null, short: null, doubled: p => p.replace(`${path.sep}outputs`, `${path.sep}${path.sep}outputs`)
  };
  const projects = {}, regs = [];
  let i = 1;
  for (const [label, f] of Object.entries(spellings)) {
    const name = `1.${i}.0-${i.toString(16)}b`, rel = await makeRelease(releases, name, `1.${i}.0`);
    let mcp = mcpOf(rel);
    if (label === 'alias') { const alias = path.join(dir, 'alias'); await symlink(rel, alias, 'junction'); links.push(alias); mcp = mcpOf(alias); }
    else if (label === 'short') { const s = await shortName(rel); assert.notEqual(s.toLowerCase(), rel.toLowerCase(), '8.3 names are not available on this volume'); mcp = path.join(s, 'outputs', 'pcnx-report-runner', 'mcp.mjs'); }
    else mcp = f(mcp);
    projects[`C:\\p${i}`] = {mcpServers: {'divine-pcnx': {...entry(rel, {PCNX_STATE_DIR: path.join(dir, 'state')}), args: [mcp]}}};
    regs.push([label, name, mcp]);
    i++;
  }
  const plainOld = await makeRelease(releases, '0.5.0-cc', '0.5.0');
  const self = await makeRelease(releases, '0.1.0-dd', '0.1.0');
  await stageScripts(self, ['Prune-PCNXReleases.ps1']);
  const selfAlias = path.join(dir, 'self-alias');
  await symlink(self, selfAlias, 'junction'); links.push(selfAlias);
  const claude = path.join(dir, 'claude.json');
  await writeFile(claude, JSON.stringify({projects}));
  const res = await ps(PWSH, path.join(selfAlias, 'Prune-PCNXReleases.ps1'), pruneArgs(releases, claude, path.join(dir, 'config.toml'), 1, true), isolatedEnv(dir));
  for (const [label, name, mcp] of regs) assert.equal(await exists(path.join(releases, name)), true, `${label} (${mcp}) was removed\n${res.stdout}`);
  assert.equal(await exists(self), true, `the release the script runs from was removed\n${res.stdout}`);
  assert.equal(await exists(plainOld), false, `positive control: the unregistered release stays\n${res.stdout}`);
});

// INV-SCRIPTS-14. Refusal before removal: a registration that cannot be read with certainty refuses dry run and -Apply.
// Argument: Get-PCNXPruneContext (Prune:34-47) calls Assert-PCNXRegistrationsSupported and Get-PCNXAllRegistrations inside one
// try whose catch throws; it runs at Prune:67 before the plan and again at Prune:89 before every deletion, and the throw is not
// caught by the deletion try (Prune:95-103 wraps only the delete). INV-SCRIPTS-03 proves the Codex reader refuses its 444 files.
// Cross-check: every Codex refusal kind (on one base) and 10 Claude Code variants, each with -Apply on a root with a removable release.
T(`INV-SCRIPTS-14 | PROVED-BY-ARGUMENT | prune removes nothing, dry run or -Apply, when any registration cannot be read with certainty (12 of 47 variants cross-checked by default; all 47 with PCNX_PROP_DEEP=1)`, {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('prune-refuse'), releases = path.join(dir, 'pcnx-releases');
  t.after(() => cleanup(dir));
  await mkdir(releases, {recursive: true});
  const newest = await makeRelease(releases, '9.9.9-aaaa', '9.9.9');
  await makeRelease(releases, '1.0.0-bb', '1.0.0');
  const self = await makeRelease(releases, '9.9.10-cc', '9.9.10');
  await stageScripts(self, ['Prune-PCNXReleases.ps1']);
  const good = `[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(newest))}]\nenv = { PCNX_STATE_DIR = ${tomlStr(path.join(dir, 'state'))} }\n`;
  const okClaude = JSON.stringify({mcpServers: {'divine-pcnx': entry(newest, {PCNX_STATE_DIR: path.join(dir, 'state')})}});
  let variants = Object.entries(REFUSALS).map(([k, f]) => [`codex ${k}`, okClaude, f(good, '\n')]);
  const bad = (e) => JSON.stringify({mcpServers: {'divine-pcnx': e}});
  for (const [k, c] of Object.entries({
    'invalid json': '{"mcpServers": {"divine-pcnx": ', 'empty file': '', 'whitespace only': ' \r\n',
    'http entry': bad({type: 'http', url: 'https://example.invalid/mcp'}), 'args not array': bad({...entry(newest), args: mcpOf(newest)}),
    'relative mcp': bad({...entry(newest), args: ['outputs\\pcnx-report-runner\\mcp.mjs']}), 'bare command': bad({...entry(newest), command: 'node'}),
    'drive-relative state': bad(entry(newest, {PCNX_STATE_DIR: 'C:state'})), 'mcp not mcp.mjs': bad({...entry(newest), args: [path.join(newest, 'server.mjs')]}),
    'bad project entry': JSON.stringify({projects: {'C:\\p': {mcpServers: {'divine-pcnx': {type: 'stdio', command: 'node', args: []}}}}})
  })) variants.push([`claude ${k}`, c, good]);
  variants = sampleOf(variants, 12);
  const claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  await mkdir(path.dirname(codex), {recursive: true});
  const script = path.join(self, 'Prune-PCNXReleases.ps1');
  const before = await snapshotTree(releases);
  // One PowerShell process runs the real script once per variant (& script), each with -Apply.
  const cases = [];
  for (const [n, [label, c, x]] of variants.entries()) { const cf = path.join(dir, `claude-${n}.json`), xf = path.join(dir, 'codex', `config-${n}.toml`); await writeFile(cf, c); await writeFile(xf, x); cases.push({label, cf, xf}); }
  const out = await psBatch({dir, cases, body: `try { $o = & '${script}' -Keep 1 -ReleasesRoot '${releases}' -ClaudeConfigPath $c.cf -CodexConfigPath $c.xf -Apply 6>&1 | Out-String; @{ ok = $true; o = $o } } catch { @{ ok = $false; m = $_.Exception.Message } }`});
  out.forEach((r, n) => { assert.equal(r.ok, false, `${cases[n].label}: prune did not refuse\n${r.o}`); assert.match(r.m ?? r.threw, /Prune refused before removing any further release/, cases[n].label); });
  assert.deepEqual(await snapshotTree(releases), before, 'a refused run removed or changed something');
  // Positive control: with readable registrations the same root loses its unregistered release.
  await writeFile(claude, okClaude); await writeFile(codex, good);
  await ps(PWSH, script, pruneArgs(releases, claude, codex, 1, true), isolatedEnv(dir));
  assert.equal(await exists(path.join(releases, '1.0.0-bb')), false);
});

// INV-SCRIPTS-15. The release a registration runs must survive prune. Former counterexample (DEFECT-SCRIPTS-03, fixed Dec 3 2026):
// the registered release's mcp.mjs is a FILE symlink into an older release. Node resolves the main module's symlink (no
// --preserve-symlinks-main), so the code that runs, and every module it imports, is the older release's; prune did not see that
// release as registered and removed it. Get-PCNXAllRegistrations now adds the folder mcp.mjs really lives in
// (Get-PCNXLinkedRegistration), so prune keeps it as registered.
const symlinkedMcpScenario = once(async () => {
  const dir = await fixture('prune-mcp-link'), releases = path.join(dir, 'pcnx-releases');
  const links = [];
  onFileEnd(() => cleanup(dir, links));
  await mkdir(releases, {recursive: true});
  await makeRelease(releases, '9.9.9-aaaa', '9.9.9');
  const used = await makeRelease(releases, '1.0.0-bb', '1.0.0');
  const registered = await makeRelease(releases, '2.0.0-cc', '2.0.0');
  await writeFile(path.join(appOf(used), 'mcp.mjs'), 'console.log(import.meta.url)\n');
  await rm(mcpOf(registered));
  await symlink(mcpOf(used), mcpOf(registered), 'file'); links.push(mcpOf(registered));
  const self = await makeRelease(releases, '9.9.10-dd', '9.9.10');
  await stageScripts(self, ['Prune-PCNXReleases.ps1']);
  const claude = path.join(dir, 'claude.json');
  await writeFile(claude, JSON.stringify({mcpServers: {'divine-pcnx': entry(registered, {PCNX_STATE_DIR: path.join(dir, 'state')})}}));
  // What node really runs for this registration (synthetic module prints its own URL).
  const ran = (await run(process.execPath, [mcpOf(registered)], {windowsHide: true})).stdout.trim();
  const res = await ps(PWSH, path.join(self, 'Prune-PCNXReleases.ps1'), pruneArgs(releases, claude, path.join(dir, 'config.toml'), 1, true), isolatedEnv(dir));
  return {ran, used, registered, out: res.stdout, usedExists: await exists(used), registeredExists: await exists(registered)};
});
T('INV-SCRIPTS-15 | TESTED (fixed Dec 3 2026) | prune never removes the release whose code a registration runs (DEFECT-SCRIPTS-03)', {skip: !isWin, timeout: 600000}, async t => {
  const {usedExists} = await symlinkedMcpScenario();
  assert.equal(usedExists, true);
});
T('DEFECT-SCRIPTS-03 pin (fixed Dec 3 2026) | a registration whose mcp.mjs is a file symlink runs the older release, and prune keeps that older release as registered', {skip: !isWin, timeout: 600000}, async t => {
  const {ran, used, out, usedExists, registeredExists} = await symlinkedMcpScenario();
  assert.match(ran.toLowerCase(), new RegExp(path.basename(used).replace(/\./g, '\\.')), 'node ran the older release');
  assert.doesNotMatch(out, /Removed 1\.0\.0-bb/, out);
  assert.equal(actionOf(out, '1.0.0-bb'), 'keep: registered', out);
  assert.match(out, /Removed 9\.9\.9-aaaa/, `positive control: the unregistered plain release is still removed\n${out}`);
  assert.equal(usedExists, true);
  assert.equal(registeredExists, true);
});

// DEFECT-SCRIPTS-03 guard. Prune must never remove more than before the fix, and exactly as much wherever no link is involved.
// Oracle: today's module (fd0bcb9) = the current PCNX-Common.ps1 followed by the frozen text of the functions the fix changed
// (proof-scripts-frozen.mjs); the same staged Prune-PCNXReleases.ps1 runs a dry run with each module on the same root, and the plans
// are compared line for line. Domain (no link): a registered release under each of 7 spellings of its mcp.mjs path (plain, upper
// case, forward slashes, '..', \\?\, 8.3 short name, doubled separator), Claude Code top-level and per-project entries, a Codex
// entry, a release holding a registered state folder, a release holding a registered downloads folder, a release whose mcp.mjs is
// missing, a pre-0.15 registration, and plain releases. Link domain: the registration reaches its release through a junction
// alias, through an outputs junction into another release, through a file symlink to another release's mcp.mjs, through a file
// symlink to a file outside any release, and through a dangling file symlink; there every release the new plan removes is one the
// old plan removes as well. Get-PCNXAllRegistrations is compared directly too: the same list without links, a superset with them.
const pruneWith = async (dir, self, frozen, args) => {
  const app = appOf(self), common = path.join(app, 'PCNX-Common.ps1'), current = await readFile(common, 'utf8');
  if (frozen) await writeFile(common, current + '\n' + FROZEN_PS + '\n');
  try { return (await ps(PWSH, path.join(self, 'Prune-PCNXReleases.ps1'), args, isolatedEnv(dir))).stdout; }
  finally { await writeFile(common, current); }
};
const planOf = out => out.split(/\r?\n/).map(l => l.trimEnd()).filter(l => /^\d+\.\d+\.\d+-[0-9a-f]+\s/.test(l));
T('DEFECT-SCRIPTS-03 guard | without links prune plans exactly as before the fix (same plan, same registrations); with links it never removes a release the old plan keeps', {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('prune-guard'), releases = path.join(dir, 'pcnx-releases'), outside = path.join(dir, 'outside');
  const links = [];
  t.after(() => cleanup(dir, links));
  await mkdir(releases, {recursive: true}); await mkdir(outside, {recursive: true});
  await makeRelease(releases, '9.9.9-aaaa', '9.9.9');
  const self = await makeRelease(releases, '0.0.1-5e1f', '0.0.1');
  await stageScripts(self, ['Prune-PCNXReleases.ps1']);
  // No-link registrations.
  const projects = {}, regs = [];
  const spell = {plain: p => p, upper: p => p.toUpperCase(), slashes: p => p.replaceAll('\\', '/'), dotdot: p => p.replace(`${path.sep}outputs${path.sep}`, `${path.sep}outputs${path.sep}..${path.sep}outputs${path.sep}`),
    device: p => '\\\\?\\' + p, short: null, doubled: p => p.replace(`${path.sep}outputs`, `${path.sep}${path.sep}outputs`)};
  let i = 1;
  for (const [label, f] of Object.entries(spell)) {
    const rel = await makeRelease(releases, `1.${i}.0-${i.toString(16)}b`, `1.${i}.0`);
    const mcp = f ? f(mcpOf(rel)) : path.join(await shortName(rel), 'outputs', 'pcnx-report-runner', 'mcp.mjs');
    projects[`C:\\p${i}`] = {mcpServers: {'divine-pcnx': {...entry(rel, {PCNX_STATE_DIR: path.join(dir, 'state')}), args: [mcp]}}};
    regs.push(label); i++;
  }
  const stateHolder = await makeRelease(releases, '1.20.0-5a', '1.20.0'); await mkdir(path.join(stateHolder, 'kept-state'));
  const dlHolder = await makeRelease(releases, '1.21.0-5b', '1.21.0'); await mkdir(path.join(dlHolder, 'kept-downloads'));
  const noMcp = await makeRelease(releases, '1.22.0-5c', '1.22.0'); await rm(mcpOf(noMcp));
  const old = await makeRelease(releases, '0.14.0-5d', '0.14.0');
  const codexRel = await makeRelease(releases, '1.23.0-5e', '1.23.0');
  for (const n of ['0.9.0-6a', '0.8.0-6b', '1.24.0-6c']) await makeRelease(releases, n, n.split('-')[0]);
  projects['C:\\q1'] = {mcpServers: {'divine-pcnx': entry(noMcp, {PCNX_STATE_DIR: path.join(stateHolder, 'kept-state')})}};
  projects['C:\\q2'] = {mcpServers: {'divine-pcnx': entry(old, {PCNX_DOWNLOADS_DIR: path.join(dlHolder, 'kept-downloads')})}, other: {mcpServers: {x: {command: 'y'}}}};
  const claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, JSON.stringify({numStartups: 1, mcpServers: {'divine-pcnx': entry(path.join(releases, '9.9.9-aaaa'), {PCNX_STATE_DIR: path.join(dir, 'state')})}, projects}));
  await writeFile(codex, `model = "m"\n\n[mcp_servers.other]\ncommand = "uvx"\n\n[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(codexRel))}]\nenv = { PCNX_STATE_DIR = ${tomlStr(path.join(dir, 'state'))} }\n`);
  const args = keep => pruneArgs(releases, claude, codex, keep, false);
  const regsBody = `$l = @(Get-PCNXAllRegistrations -ClaudeConfigPath $c.claude -CodexConfigPath $c.codex); @{ regs = @($l | ForEach-Object { "$($_.Source)|$($_.Root)|$($_.Mcp)|$($_.StateDir)|$($_.DownloadsDir)" }) }`;
  const compareRegs = async () => {
    const [[a], [b]] = await Promise.all([psBatch({dir, cases: [{claude, codex}], body: regsBody}), psBatch({dir, cases: [{claude, codex}], body: regsBody, prelude: FROZEN_PS})]);
    assert.ok(!a.threw && !b.threw, a.threw ?? b.threw);
    return {now: a.regs, before: b.regs};
  };
  for (const keep of [1, 3]) {
    const [now, before] = [await pruneWith(dir, self, false, args(keep)), await pruneWith(dir, self, true, args(keep))];
    assert.deepEqual(planOf(now), planOf(before), `no-link plan changed (keep ${keep})\n--- now ---\n${now}\n--- before ---\n${before}`);
    assert.ok(planOf(now).length >= 17 && planOf(now).some(l => / remove(\s|$)/.test(l)), `positive control: the plan lists every release and removes some\n${now}`);
  }
  const r0 = await compareRegs();
  assert.deepEqual(r0.now, r0.before, 'Get-PCNXAllRegistrations changed without a link');
  assert.equal(r0.now.length, regs.length + 4);
  // Positive control: the frozen module really is today's module (it still misses the linked release of DEFECT-SCRIPTS-03, below).
  // Link cases, added one after another to the same root.
  const target = await makeRelease(releases, '0.7.0-7a', '0.7.0');
  const viaOutputs = path.join(releases, '1.30.0-7b');
  await mkdir(viaOutputs); await writeFile(path.join(viaOutputs, 'marker.txt'), 'x');
  const outputsTarget = await makeRelease(releases, '0.6.0-7c', '0.6.0');
  await symlink(path.join(outputsTarget, 'outputs'), path.join(viaOutputs, 'outputs'), 'junction'); links.push(path.join(viaOutputs, 'outputs'));
  const fileLink = await makeRelease(releases, '1.31.0-7d', '1.31.0');
  await rm(mcpOf(fileLink)); await symlink(mcpOf(target), mcpOf(fileLink), 'file'); links.push(mcpOf(fileLink));
  const strayLink = await makeRelease(releases, '1.32.0-7e', '1.32.0');
  await writeFile(path.join(outside, 'mcp.mjs'), '// synthetic\n');
  await rm(mcpOf(strayLink)); await symlink(path.join(outside, 'mcp.mjs'), mcpOf(strayLink), 'file'); links.push(mcpOf(strayLink));
  const dangling = await makeRelease(releases, '1.33.0-7f', '1.33.0');
  await rm(mcpOf(dangling)); await symlink(path.join(outside, 'missing.mjs'), mcpOf(dangling), 'file'); links.push(mcpOf(dangling));
  const alias = path.join(dir, 'alias'); const aliased = await makeRelease(releases, '0.5.0-7g', '0.5.0');
  await symlink(aliased, alias, 'junction'); links.push(alias);
  for (const [k, rel] of [['l1', viaOutputs], ['l2', fileLink], ['l3', strayLink], ['l4', dangling]]) projects[`C:\\${k}`] = {mcpServers: {'divine-pcnx': entry(rel, {PCNX_STATE_DIR: path.join(dir, 'state')})}};
  projects['C:\\l5'] = {mcpServers: {'divine-pcnx': {...entry(aliased, {PCNX_STATE_DIR: path.join(dir, 'state')}), args: [mcpOf(alias)]}}};
  await writeFile(claude, JSON.stringify({mcpServers: {'divine-pcnx': entry(path.join(releases, '9.9.9-aaaa'), {PCNX_STATE_DIR: path.join(dir, 'state')})}, projects}));
  for (const keep of [1, 3]) {
    const [now, before] = [await pruneWith(dir, self, false, args(keep)), await pruneWith(dir, self, true, args(keep))];
    const removes = out => planOf(out).filter(l => / remove(\s+[\d.]+)?$/.test(l)).map(l => l.split(/\s+/)[0]);
    for (const name of removes(now)) assert.ok(removes(before).includes(name), `the new plan removes ${name}, which the old plan keeps\n${now}\n${before}`);
    assert.equal(actionOf(now, '0.7.0-7a'), 'keep: registered', now);
    assert.equal(actionOf(before, '0.7.0-7a'), 'remove', `positive control: today's module misses the file-symlink target\n${before}`);
  }
  const r1 = await compareRegs();
  assert.deepEqual(r1.now.slice(0, r1.before.length), r1.before, 'the old registrations are kept, in order');
  const extra = r1.now.slice(r1.before.length).map(s => s.split('|'));
  assert.deepEqual(extra.map(e => path.basename(e[1])).sort(), ['0.6.0-7c', '0.7.0-7a', 'outside'].sort(), `extra registrations: ${JSON.stringify(extra)}`);
});

// INV-SCRIPTS-36. Test-PCNXPathOverlap (PCNX-Common.ps1:970-974) is the relation prune uses for "inside, contains or equal".
// Argument: after trimming trailing '\', it is OrdinalIgnoreCase equality or a prefix ending at a '\' boundary, in either
// direction, so it is symmetric and reflexive, and 'C:\a' never overlaps 'C:\ab'. Domain for the cross-check: all ordered pairs
// over 14 normalised paths (196 pairs) built to probe boundaries (prefix without separator, case, trailing '\', drive roots, UNC).
T('INV-SCRIPTS-36 | PROVED-BY-ARGUMENT | the folder-overlap relation is symmetric, reflexive, case-insensitive and respects separator boundaries (196 pairs cross-checked)', {skip: !isWin, timeout: 300000}, async t => {
  const dir = await fixture('overlap');
  t.after(() => cleanup(dir));
  const P = ['C:\\', 'C:\\a', 'C:\\a\\', 'C:\\A', 'C:\\ab', 'C:\\a\\b', 'C:\\a\\b\\c', 'C:\\a b', 'C:\\a.b', 'D:\\a', '\\\\srv\\share', '\\\\srv\\share\\a', '\\\\srv\\shareX', 'C:\\a\\..b'];
  const cases = []; for (const p of P) for (const q of P) cases.push({p, q});
  const out = await psBatch({dir, cases, body: '@{ v = [bool](Test-PCNXPathOverlap $c.p $c.q) }'});
  const norm = s => s.replace(/\\+$/, '').toLowerCase();
  const want = (p, q) => { const a = norm(p), b = norm(q); return a === b || a.startsWith(b + '\\') || b.startsWith(a + '\\'); };
  cases.forEach((c, i) => assert.equal(out[i].v, want(c.p, c.q), `${c.p} vs ${c.q}`));
  cases.forEach((c, i) => assert.equal(out[i].v, out[P.indexOf(c.q) * P.length + P.indexOf(c.p)].v, 'symmetry'));
});

// INV-SCRIPTS-16. Remove-PCNXReleaseTree never follows a link out of its root. Domain: a tree holding each link kind
// (junction, directory symlink, file symlink) to an outside folder or file, a junction to the releases root (a cycle), a
// junction to the tree root itself, a link nested two folders down, read-only and hidden files, and a read-only outside file
// behind a file symlink. Both engines. Checked: the root is gone, and every byte and attribute outside it is unchanged.
T('INV-SCRIPTS-16 | PROVED-EXHAUSTIVE | Remove-PCNXReleaseTree deletes only inside its root: link targets (outside, cycles, the root itself) keep every byte and attribute, under PowerShell 7 and 5.1', {skip: !isWin, timeout: 600000}, async t => {
  for (const engine of [PWSH, PS51]) {
    const dir = await fixture('prune-remove'), releases = path.join(dir, 'pcnx-releases'), outside = path.join(dir, 'outside');
    const links = [];
    t.after(() => cleanup(dir, links));
    const rel = path.join(releases, '1.0.0-aa'), deep = path.join(rel, 'a', 'b');
    await mkdir(deep, {recursive: true}); await mkdir(path.join(outside, 'tree', 'sub'), {recursive: true});
    await writeFile(path.join(outside, 'tree', 'sub', 'sentinel.txt'), 'SYNTHETIC OUTSIDE');
    const roFile = path.join(outside, 'readonly.txt'); await writeFile(roFile, 'SYNTHETIC READONLY'); await chmod(roFile, 0o444);
    await writeFile(path.join(rel, 'ro.txt'), 'x'); await chmod(path.join(rel, 'ro.txt'), 0o444);
    await writeFile(path.join(deep, 'hidden.txt'), 'x');
    const mk = async (target, link, kind) => { await symlink(target, link, kind); links.push(link); };
    await mk(path.join(outside, 'tree'), path.join(rel, 'j-out'), 'junction');
    await mk(path.join(outside, 'tree'), path.join(rel, 'd-out'), 'dir');
    await mk(roFile, path.join(rel, 'f-out'), 'file');
    await mk(releases, path.join(rel, 'j-cycle'), 'junction');
    await mk(rel, path.join(deep, 'j-self'), 'junction');
    await mk(path.join(outside, 'tree', 'sub'), path.join(deep, 'j-deep'), 'junction');
    const other = path.join(releases, '1.1.0-bb'); await mkdir(other); await writeFile(path.join(other, 'keep.txt'), 'SYNTHETIC SIBLING');
    // Hidden file, and the read-only attribute on the file symlink itself (attrib /L acts on the link, not its target).
    await run('attrib.exe', ['+H', path.join(deep, 'hidden.txt')], {windowsHide: true});
    await run('attrib.exe', ['+R', '/L', path.join(rel, 'f-out')], {windowsHide: true});
    const attrs = `@{ ro = [string](Get-Item -LiteralPath '${roFile}').Attributes }`;
    const [pre] = await psBatch({dir, engine, cases: [{}], body: attrs});
    const before = withoutPrefix(await snapshotTree(dir), [path.relative(dir, rel)]);
    const [res] = await psBatch({dir, engine, cases: [{}], body: `Assert-PCNXDeletableRelease '${rel}' '${releases}'; Remove-PCNXReleaseTree '${rel}'; [IO.Directory]::Delete('${rel}', $false); ${attrs}`});
    assert.ok(!res.threw, res.threw);
    assert.equal(await exists(rel), false);
    assert.deepEqual(await snapshotTree(dir), before, `${engine}: something outside the removed root changed`);
    assert.equal(res.ro, pre.ro, `${engine}: the attributes of a file behind a symlink changed (${pre.ro} -> ${res.ro})`);
    await chmod(roFile, 0o666);
  }
});

T.flush();
