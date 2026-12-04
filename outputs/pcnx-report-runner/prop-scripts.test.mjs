// Bug properties for the scripts area (recon\bugs-by-area\scripts.json) that the proof-scripts files do not already cover:
// the handover shutdown-status table (B-DOC-171), refusal of a handover while the source service is not idle (B-HIST-069, the
// part present in the base), the install all-or-nothing rule over every failure point (B-DOC-169), and package determinism plus
// single-character manifest tampering (B-DOC-081). Isolation as in proof-scripts-support.mjs: temporary home, temporary config
// paths, fake releases, synthetic services on port 0 started and stopped here by their own pid; nothing real is touched.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, writeFile, readFile, copyFile, rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {isWin, fixture, cleanup, ps, psBatch, PWSH, root, app, isolatedEnv, appOf, mcpOf, makeRelease, stageScripts, fakeRuntime,
  claudeJson, codexToml, startFakeService, exists, sha, concurrentSuite, onFileEnd, once} from './proof-scripts-support.mjs';

const T = concurrentSuite('prop-scripts', test, describe, after);
const codexMcp = async f => { const t = await readFile(f, 'utf8').catch(() => null); const m = t && t.match(/args = \["((?:[^"\\]|\\.)*)"/); return m ? JSON.parse(`"${m[1]}"`) : null; };
const claudeMcp = async f => { const t = await readFile(f, 'utf8').catch(() => null); return t ? JSON.parse(t).mcpServers?.['divine-pcnx']?.args?.[0] ?? null : null; };
const low = p => (p ? path.resolve(p).toLowerCase() : null);

// ---- A rollback against a synthetic running service ------------------------------------------------------------------------
// The current release (registered in both clients, version 0.15.1) is served by a synthetic service from its own app folder,
// so the handover's source identity check passes; FAKE_* settings choose the shutdown reply and the reported status.
async function rollbackAgainst(label, serviceEnv) {
  const dir = await fixture(`prop-rb-${label.replace(/\W+/g, '-').slice(0, 20)}`), releases = path.join(dir, 'pcnx-releases');
  const cur = await makeRelease(releases, '0.15.1-aaaaaaa', '0.15.1');
  await stageScripts(cur, ['Rollback-PCNX.ps1']);
  const target = await makeRelease(releases, '0.15.0-bbbbbbb', '0.15.0');
  await mkdir(path.join(target, 'python', 'Scripts'), {recursive: true}); await writeFile(path.join(target, 'python', 'Scripts', 'python.exe'), 'SYNTHETIC');
  await writeFile(path.join(appOf(target), 'Start.ps1'), 'param([switch]$NoOpen)\n');
  const state = path.join(dir, 'state'), claude = path.join(dir, 'claude.json'), codex = path.join(dir, 'codex', 'config.toml');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(claude, claudeJson(cur, {state})); await writeFile(codex, codexToml(cur, {state}));
  const before = [await readFile(claude, 'utf8'), await readFile(codex, 'utf8')];
  const svc = await startFakeService(appOf(cur), '0.15.1', state, {spawn, env: serviceEnv});
  onFileEnd(async () => { svc.stop(); await svc.exited; await cleanup(dir); });
  const res = await ps(PWSH, path.join(cur, 'Rollback-PCNX.ps1'), ['-To', '0.15.0-bbbbbbb', '-ReleasesRoot', releases, '-ClaudeConfigPath', claude, '-CodexConfigPath', codex, '-WaitSeconds', '3'], isolatedEnv(dir))
    .then(r => ({ok: true, out: r.stdout}), e => ({ok: false, out: (e.stdout + e.stderr).replace(/\s+/g, ' ')}));
  await new Promise(r => setTimeout(r, 300));
  const after = [await readFile(claude, 'utf8'), await readFile(codex, 'utf8')];
  return {res, unchanged: after[0] === before[0] && after[1] === before[1], alive: svc.alive(),
    bothOnTarget: low(await claudeMcp(claude)) === low(mcpOf(target)) && low(await codexMcp(codex)) === low(mcpOf(target))};
}

// B-DOC-171. Domain: every shutdown reply the handover can meet = {200 stopping, 200 not stopping, 404, 409, 500, connection
// dropped}. Table (PCNX-Common.ps1:165-176): 200 stopping -> the service stops and the rollback re-points both registrations;
// every other reply -> the rollback stops with that reply's instruction, the service keeps running, no registration changes.
const SHUTDOWN = {
  '200': null, '200-nostop': /did not confirm shutdown/, '404': /predates graceful shutdown.*Stop that process once by hand/,
  '409': /is busy .*Nothing was changed/, '500': /did not accept the shutdown request \(HTTP 500\)/, 'drop': /did not accept the shutdown request \(HTTP 0\)/
};
const statusRuns = once(() => Promise.all(Object.keys(SHUTDOWN).map(async mode => [mode, await rollbackAgainst(`sd-${mode}`, {FAKE_SHUTDOWN: mode})])));
T('B-DOC-171 | for every shutdown reply (200 stopping, 200 not stopping, 404, 409, 500, dropped connection) the rollback outcome follows the table: only a confirmed stop proceeds and re-points both registrations; every other reply stops with its own instruction, the service keeps running and no registration changes', {skip: !isWin, timeout: 900000}, async () => {
  for (const [mode, r] of await statusRuns()) {
    const ctx = `${mode}: ${r.res.out}`;
    if (SHUTDOWN[mode] === null) {
      assert.equal(r.alive, false, ctx);
      assert.equal(r.bothOnTarget, true, ctx);
      continue;
    }
    assert.equal(r.res.ok, false, ctx);
    assert.match(r.res.out, SHUTDOWN[mode], ctx);
    assert.equal(r.unchanged, true, `${ctx}: a registration changed`);
    assert.equal(r.alive, true, `${ctx}: the service was stopped`);
  }
});

// B-HIST-069 (the part present in the base). Domain: one idle status (positive control: 'closed' is allowed too) and every
// single way the source can be busy that Invoke-PCNXHandover inspects (PCNX-Common.ps1:158-161).
const BUSY = {
  'running job': {FAKE_STATUS: '{"current_job":{"id":"000999"}}'}, 'queued work': {FAKE_STATUS: '{"queued":1}'},
  'hold': {FAKE_STATUS: '{"hold":{"reason":"synthetic"}}'}, 'report review pause': {FAKE_STATUS: '{"paused_for_report_review":true}'},
  'sign-in pause': {FAKE_STATUS: '{"paused_for_sign_in":true}'}, 'not ready': {FAKE_STATUS: '{"state":"connecting"}'},
  'not at Home': {FAKE_STATUS: '{"session_surface":{"at_home":false,"discard_visible":false}}'},
  'discard dialog': {FAKE_STATUS: '{"session_surface":{"at_home":true,"discard_visible":true}}'}, 'workflow pending': {FAKE_WF_PENDING: '1'}
};
// Every kind goes through Invoke-PCNXHandover with the service's own release as SourceApp (one PowerShell process, one service
// per kind); one kind (hold) also goes through a full rollback to show that no registration changes. Rollback calls the
// handover before any registration write (INV-SCRIPTS-17).
const busyRuns = once(async () => {
  const dir = await fixture('prop-busy');
  const kinds = [...Object.entries(BUSY), ['idle closed (control)', {FAKE_STATUS: '{"state":"closed"}'}]];
  const svcs = await Promise.all(kinds.map(async ([k, env], i) => {
    const S = appOf(path.join(dir, `c${i}`, 'relS')), T2 = appOf(path.join(dir, `c${i}`, 'relT')), state = path.join(dir, `c${i}`, 'state');
    await mkdir(T2, {recursive: true});
    return {k, S, T: T2, state, svc: await startFakeService(S, '0.15.1', state, {spawn, env})};
  }));
  onFileEnd(async () => { for (const x of svcs) x.svc.stop(); await Promise.all(svcs.map(x => x.svc.exited)); await cleanup(dir); });
  const out = await psBatch({dir, cases: svcs.map(x => ({S: x.S, T: x.T, state: x.state})), body: `try { @{ r = (Invoke-PCNXHandover -StateDir $c.state -TargetVersion '0.15.0' -TargetApp $c.T -SourceApp $c.S -WaitSeconds 5) } } catch { @{ r = 'threw'; m = $_.Exception.Message } }`});
  await new Promise(r => setTimeout(r, 300));
  return {kinds: svcs.map((x, i) => ({k: x.k, r: out[i].r, m: out[i].m, alive: x.svc.alive()})), full: await rollbackAgainst('busy-hold', BUSY.hold)};
});
T('B-HIST-069 | a handover never stops the running source service while it has a job, queued work, a hold, a review or sign-in pause, a pending workflow, or is not idle at Home (9 kinds), and a rollback then changes no registration; an idle (or closed) source is handed over', {skip: !isWin, timeout: 900000}, async () => {
  const {kinds, full} = await busyRuns();
  for (const x of kinds) {
    const ctx = JSON.stringify(x);
    if (x.k.startsWith('idle')) { assert.equal(x.r, 'stopped', ctx); assert.equal(x.alive, false, ctx); continue; }
    assert.equal(x.r, 'threw', ctx);
    assert.match(x.m, /Handover requires idle Home, no hold, an empty queue and no workflow work/, ctx);
    assert.equal(x.alive, true, `${ctx}: the busy service was stopped`);
  }
  assert.equal(full.res.ok, false, full.res.out);
  assert.match(full.res.out, /Handover requires idle Home/, full.res.out);
  assert.equal(full.unchanged, true, 'a registration changed');
  assert.equal(full.alive, true);
});

// ---- B-DOC-169: Install changes both registrations or neither, at every failure point ---------------------------------------
// Domain: Claude Code failure {claude-config.mjs exits non-zero, claude-config.mjs missing} x prior Codex config {no file, a file
// without a divine-pcnx entry, an entry} x prior Claude Code entry {absent, present} = 12 installs of a new release over an old one.
// Since the DEFECT-SCRIPTS-04 fix (Dec 3 2026) both config files must also be byte-identical to before.
const installRuns = once(() => Promise.all(['exit', 'missing'].flatMap(fail => ['no file', 'file without entry', 'entry'].flatMap(codexPrior => [false, true].map(async claudePrior => {
  const label = `${fail}/codex=${codexPrior}/claude=${claudePrior}`;
  const dir = await fixture(`prop-inst-${fail}-${codexPrior.length}${+claudePrior}`);
  onFileEnd(() => cleanup(dir));
  const old = await makeRelease(dir, 'old', '0.15.2'), rel = await makeRelease(dir, 'new', '0.15.3');
  await stageScripts(rel, ['Install-PCNX.ps1']);
  await fakeRuntime(dir);
  const cc = path.join(appOf(rel), 'claude-config.mjs');
  if (fail === 'exit') await writeFile(cc, 'process.exit(7);\n'); else await rm(cc);
  const state = path.join(dir, 'state'), codex = path.join(dir, 'codex', 'config.toml'), claude = path.join(dir, 'claude.json');
  await mkdir(path.dirname(codex), {recursive: true});
  if (codexPrior === 'entry') await writeFile(codex, codexToml(old, {state}));
  if (codexPrior === 'file without entry') await writeFile(codex, '# synthetic settings\r\nmodel = "synthetic"\r\n');
  await writeFile(claude, claudePrior ? claudeJson(old, {state}) : '{}');
  const before = {codex: await codexMcp(codex), claude: await claudeMcp(claude)};
  const bytesBefore = [await readFile(codex).catch(() => null), await readFile(claude)];
  const res = await ps(PWSH, path.join(rel, 'Install-PCNX.ps1'), ['-ConfigPath', codex, '-ClaudeConfigPath', claude, '-SkipDependencies'], isolatedEnv(dir)).then(() => ({ok: true}), e => ({ok: false, out: e.stdout + e.stderr}));
  const afterR = {codex: await codexMcp(codex), claude: await claudeMcp(claude)};
  const bytesAfter = [await readFile(codex).catch(() => null), await readFile(claude)];
  const same = (a, b) => low(a) === low(b), sameBytes = (a, b) => (a === null || b === null ? a === b : a.equals(b));
  return {label, codexPrior, res, before, after: afterR, neither: same(afterR.codex, before.codex) && same(afterR.claude, before.claude),
    both: same(afterR.codex, mcpOf(rel)) && same(afterR.claude, mcpOf(rel)), bytesSame: sameBytes(bytesAfter[0], bytesBefore[0]) && sameBytes(bytesAfter[1], bytesBefore[1])};
})))));
T('B-DOC-169 | TESTED (fixed Dec 3 2026, DEFECT-SCRIPTS-04) | at every Claude Code failure point an install leaves both registrations as they were or both on the new release (12 failure points)', {skip: !isWin, timeout: 900000}, async () => {
  for (const r of await installRuns()) assert.ok(r.neither || r.both, `${r.label}: codex ${r.after.codex} claude ${r.after.claude}`);
});
T('B-DOC-169 | where a Codex entry existed before, a Claude Code failure (non-zero exit or missing claude-config.mjs) puts Codex back, so both registrations stay as they were', {skip: !isWin, timeout: 900000}, async () => {
  for (const r of (await installRuns()).filter(x => x.codexPrior === 'entry')) {
    assert.equal(r.res.ok, false, r.label);
    assert.ok(r.neither, `${r.label}: codex ${r.after.codex} (was ${r.before.codex}), claude ${r.after.claude} (was ${r.before.claude})`);
  }
});
T('B-DOC-169 pin (DEFECT-SCRIPTS-04, fixed Dec 3 2026) | with no prior Codex entry (no file, or a file without one), every Claude Code failure point leaves both config files byte-identical to before and says the Codex entry was removed again', {skip: !isWin, timeout: 900000}, async () => {
  for (const r of await installRuns()) {
    assert.equal(r.res.ok, false, r.label);
    assert.equal(r.bytesSame, true, `${r.label}: a config file is not byte-identical to before`);
    if (r.codexPrior === 'entry') continue;
    assert.equal(r.after.codex, null, r.label);
    assert.match(r.res.out.replace(/\s+/g, ' '), /removed again/, r.label);
  }
});

// ---- B-DOC-081: deterministic package; any single-character change of any manifest hash is refused -------------------------
// Domain: every declared file of a real Build-PCNX output (one hex character of its sha256 changed, SHA256SUMS recomputed so
// the manifest check is what refuses), plus two builds of the same tree.
T('B-DOC-081 | building the same tree twice gives byte-identical packages, and changing one character of any declared file hash is refused by Verify-PCNXPackage', {skip: !isWin, timeout: 900000}, async t => {
  const dir = await fixture('prop-pkg'), src = path.join(dir, 'src'), a = path.join(src, 'outputs', 'pcnx-report-runner'), out = path.join(dir, 'out');
  t.after(() => cleanup(dir));
  await mkdir(a, {recursive: true});
  for (const f of ['.gitignore', 'README.md', 'Install-PCNX.ps1', 'Install PCNX.cmd', 'Start PCNX.cmd', 'Update-PCNX.ps1', 'Update PCNX.cmd', 'requirements.txt', 'Build-PCNX.ps1', 'Verify-PCNXPackage.ps1', 'Test-PCNXInstall.ps1', 'Rollback-PCNX.ps1', 'Prune-PCNXReleases.ps1']) await copyFile(path.join(root, f), path.join(src, f));
  await copyFile(path.join(app, 'config.json'), path.join(a, 'config.json'));
  for (const f of ['mcp.mjs', 'server.mjs']) await writeFile(path.join(a, f), `// synthetic ${f}\n`);
  await writeFile(path.join(a, 'package.json'), JSON.stringify({version: '1.2.3'}));
  await writeFile(path.join(a, 'package-lock.json'), JSON.stringify({version: '1.2.3', packages: {'': {version: '1.2.3'}}}));
  await writeFile(path.join(src, 'manifest.json'), JSON.stringify({repository: 'fixture/repo'}));
  const build = () => ps(PWSH, path.join(src, 'Build-PCNX.ps1'), ['-OutputDirectory', out, '-SourceDateEpoch', '1000000000'], isolatedEnv(dir));
  const zip = path.join(out, 'pcnx-mcp-windows.zip');
  await build(); const first = sha(await readFile(zip));
  await new Promise(r => setTimeout(r, 1100));                     // a different wall-clock second for the second build
  await build(); assert.equal(sha(await readFile(zip)), first, 'two builds of one tree differ');
  const items = JSON.parse(await readFile(path.join(src, 'manifest.json'), 'utf8')).files.map(f => f.path);
  const cases = items.map((p, i) => ({p, pos: (i * 7) % 64, zip: path.join(dir, `t${i}.zip`), sums: path.join(dir, `t${i}.sums`), base: zip, verify: path.join(src, 'Verify-PCNXPackage.ps1')}));
  const res = await psBatch({dir, cases: [{control: true, zip, sums: path.join(out, 'SHA256SUMS.txt'), verify: path.join(src, 'Verify-PCNXPackage.ps1')}, ...cases], body: `
Add-Type -AssemblyName System.IO.Compression
if (!$c.control) {
  Copy-Item -LiteralPath $c.base -Destination $c.zip -Force
  $z = [IO.Compression.ZipFile]::Open($c.zip, 'Update')
  try {
    $e = $z.GetEntry('manifest.json'); $r = [IO.StreamReader]::new($e.Open()); $m = $r.ReadToEnd() | ConvertFrom-Json; $r.Dispose(); $e.Delete()
    foreach ($i in $m.files) { if ($i.path -eq $c.p) { $h = $i.sha256.ToCharArray(); $h[$c.pos] = if ($h[$c.pos] -eq 'a') { 'b' } else { 'a' }; $i.sha256 = -join $h } }
    $n = $z.CreateEntry('manifest.json'); $w = [IO.StreamWriter]::new($n.Open()); $w.Write(($m | ConvertTo-Json -Depth 8)); $w.Dispose()
  } finally { $z.Dispose() }
  [IO.File]::WriteAllText($c.sums, (Get-FileHash -LiteralPath $c.zip -Algorithm SHA256).Hash.ToLowerInvariant() + '  pcnx-mcp-windows.zip' + [char]10)
}
try { $null = & $c.verify -PackagePath $c.zip -ChecksumPath $c.sums; @{ v = 'accepted' } } catch { @{ v = 'refused'; m = $_.Exception.Message } }`});
  assert.equal(res[0].v, 'accepted', `control: ${res[0].m}`);
  res.slice(1).forEach((r, i) => { assert.equal(r.v, 'refused', `${cases[i].p}: a changed hash was accepted`); assert.match(r.m, /Manifest hash failed/, cases[i].p); });
});

T.flush();
