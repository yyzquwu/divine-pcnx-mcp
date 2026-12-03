// Invariants of Build-PCNX.ps1 / Verify-PCNXPackage.ps1, of the .cmd launchers and of parsing under both PowerShell engines.
// Packages are built from a temporary copy holding synthetic sources; nothing is published or installed.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, writeFile, readFile, copyFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fc} from './prop.mjs';
import {isWin, fixture, cleanup, ps, psBatch, PWSH, PS51, root, app, isolatedEnv, sha, exists, DEEP, runs, sampleOf, domainNote, once, onFileEnd, concurrentSuite, PROCS} from './proof-scripts-support.mjs';
const T = concurrentSuite('proof-scripts-package', test, describe, after);

const SCRIPTS = ['PCNX-Common.ps1', 'Start.ps1', 'Connect-PCNX.ps1', 'Configure-Login.ps1', 'Export-PCNX.ps1', 'Export-Reconciliation.ps1'].map(f => path.join(app, f))
  .concat(['Install-PCNX.ps1', 'Update-PCNX.ps1', 'Rollback-PCNX.ps1', 'Prune-PCNXReleases.ps1', 'Build-PCNX.ps1', 'Verify-PCNXPackage.ps1', 'Test-PCNXInstall.ps1'].map(f => path.join(root, f)));

// INV-SCRIPTS-33. Domain: the 13 scripts x {PowerShell 7, Windows PowerShell 5.1} = 26 parses.
T('INV-SCRIPTS-33 | PROVED-EXHAUSTIVE | every script in the area parses without errors under both Windows PowerShell 5.1 and PowerShell 7 (26 parses)', {skip: !isWin, timeout: 600000}, async t => {
  const dir = await fixture('parse');
  t.after(() => cleanup(dir));
  for (const engine of [PWSH, PS51]) {
    const out = await psBatch({dir, engine, cases: SCRIPTS.map(f => ({f})), body: `$tk = $null; $er = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile($c.f, [ref]$tk, [ref]$er); @{ errors = @($er | ForEach-Object { $_.Message }) }`});
    out.forEach((r, i) => assert.deepEqual(r.errors, [], `${engine} ${SCRIPTS[i]}`));
  }
});

// INV-SCRIPTS-34. Domain: the four .cmd launchers. Each runs a script that exists next to it (relative to %~dp0) with
// -NoProfile, through Windows PowerShell (the engine every end-user machine has).
T('INV-SCRIPTS-34 | PROVED-EXHAUSTIVE | every .cmd launcher starts an existing script through powershell.exe -NoProfile (4 launchers)', async () => {
  const launchers = [[root, 'Install PCNX.cmd'], [root, 'Start PCNX.cmd'], [root, 'Update PCNX.cmd'], [app, 'Start PCNX Reports.cmd']];
  for (const [d, f] of launchers) {
    const text = await readFile(path.join(d, f), 'utf8');
    const m = [...text.matchAll(/powershell\.exe -NoProfile[^\r\n]*-File "%~dp0([^"]+)"/g)];
    assert.equal(m.length, 1, f);
    assert.equal(await exists(path.join(d, ...m[0][1].split('\\'))), true, `${f} runs ${m[0][1]}, which does not exist`);
  }
});

// INV-SCRIPTS-37. Configure-Login.ps1 never puts the password on a command line or in output: the only process it starts gets
// the secret on stdin, the payload variable is cleared right after, and nothing prints it. Argument: Configure-Login.ps1:5-13
// builds $payload from Get-Credential and pipes it to `powershell.exe ... -File Vault.ps1 -Mode save -Path $file` (arguments:
// fixed words and the file path), sets $payload = $null, and only Write-Output's a fixed sentence. Checked mechanically below.
T('INV-SCRIPTS-37 | PROVED-BY-ARGUMENT | the saved PCNX login reaches the vault helper only through stdin and is never in a command line or output', async () => {
  const lines = (await readFile(path.join(app, 'Configure-Login.ps1'), 'utf8')).split(/\r?\n/);
  const uses = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /\$(cred|payload)\b/.test(l));
  assert.deepEqual(uses.map(([n]) => n), [5, 6, 7, 10, 11], uses.map(u => u.join(': ')).join('\n'));
  assert.match(lines[9], /^\$payload \| powershell\.exe -NoProfile -NonInteractive -File \$helper -Mode save -Path \$file \| Out-Null$/);
  assert.equal(lines[10], '$payload = $null');
  for (const l of lines) if (/Write-(Output|Host|Verbose|Warning)|throw/.test(l)) assert.doesNotMatch(l, /\$(cred|payload)|password/i, l);
});

// INV-SCRIPTS-35. Verify-PCNXPackage accepts a package only when the zip entries other than manifest.json are exactly the
// manifest's files (ignoring case, no duplicates), every hash matches, and no entry is private data. Random tampering of a
// freshly built package: replaced content, added entries (declared or not; allowed, data or case-variant names), deleted
// entries, wrong or duplicated manifest items, case changes, with SHA256SUMS always recomputed so content checks are reached.
const DATA = /(^|\/)(work|downloads|node_modules|private|sessions?)\/|\.(sqlite(-wal|-shm)?|db|db-wal|wal|shm|dpapi|csv|xlsx)$|(^|\/)connection\.json$/i;
const HELPERS = ['.gitignore', 'README.md', 'OPTIMIZATION.md', 'Install-PCNX.ps1', 'Install PCNX.cmd', 'Start PCNX.cmd', 'Update-PCNX.ps1', 'Update PCNX.cmd', 'requirements.txt', 'Build-PCNX.ps1', 'Verify-PCNXPackage.ps1', 'Test-PCNXInstall.ps1', 'Rollback-PCNX.ps1', 'Prune-PCNXReleases.ps1'];
const MUTATE = `
Add-Type -AssemblyName System.IO.Compression
Copy-Item -LiteralPath $c.base -Destination $c.zip -Force
$enc = [Text.UTF8Encoding]::new($false)
function Put($z, $name, [byte[]]$bytes) { $e = $z.CreateEntry($name); $s = $e.Open(); $s.Write($bytes, 0, $bytes.Length); $s.Dispose() }
function Hex([byte[]]$b) { $h = [Security.Cryptography.SHA256]::Create(); try { [Convert]::ToHexString($h.ComputeHash($b)).ToLowerInvariant() } finally { $h.Dispose() } }
$z = [IO.Compression.ZipFile]::Open($c.zip, 'Update')
try {
  $me = $z.GetEntry('manifest.json'); $r = [IO.StreamReader]::new($me.Open()); $m = $r.ReadToEnd() | ConvertFrom-Json; $r.Dispose()
  $items = [Collections.ArrayList]@($m.files)
  $x = $enc.GetBytes('SYNTHETIC TAMPER')
  foreach ($op in $c.ops) {
    switch ($op.op) {
      'content' { $e = $z.GetEntry($op.name); if ($e) { $e.Delete(); Put $z $op.name $x } }
      'add' { Put $z $op.name $x; if ($op.declare) { $null = $items.Add([pscustomobject]@{ path = $op.name; sha256 = (Hex $x) }) } }
      'delete' { $e = $z.GetEntry($op.name); if ($e) { $e.Delete() }; if ($op.undeclare) { $items = [Collections.ArrayList]@($items | Where-Object { $_.path -ne $op.name }) } }
      'sha' { foreach ($i in $items) { if ($i.path -eq $op.name) { $i.sha256 = (Hex $x) } } }
      'dupitem' { $i = $items | Where-Object { $_.path -eq $op.name } | Select-Object -First 1; if ($i) { $null = $items.Add([pscustomobject]@{ path = $i.path; sha256 = $i.sha256 }) } }
      'casepath' { foreach ($i in $items) { if ($i.path -eq $op.name) { $i.path = $i.path.ToUpperInvariant() } } }
      'caseentry' { $e = $z.GetEntry($op.name); if ($e) { $s = $e.Open(); $ms = [IO.MemoryStream]::new(); $s.CopyTo($ms); $s.Dispose(); $e.Delete(); Put $z $op.name.ToUpperInvariant() $ms.ToArray() } }
    }
  }
  $m.files = @($items); $me.Delete(); Put $z 'manifest.json' ($enc.GetBytes(($m | ConvertTo-Json -Depth 8)))
} finally { $z.Dispose() }
[IO.File]::WriteAllText($c.sums, (Get-FileHash -LiteralPath $c.zip -Algorithm SHA256).Hash.ToLowerInvariant() + '  pcnx-mcp-windows.zip' + "\`n", $enc)
$z = [IO.Compression.ZipFile]::OpenRead($c.zip)
try { $entries = @($z.Entries | ForEach-Object { $s = $_.Open(); $ms = [IO.MemoryStream]::new(); $s.CopyTo($ms); $s.Dispose(); @{ name = $_.FullName; sha = (Hex $ms.ToArray()) } }) } finally { $z.Dispose() }
$verdict = try { $null = & $c.verify -PackagePath $c.zip -ChecksumPath $c.sums; 'accepted' } catch { 'refused: ' + $_.Exception.Message }
@{ entries = $entries; items = @($items | ForEach-Object { @{ path = $_.path; sha = $_.sha256 } }); verdict = $verdict }`;
T('INV-SCRIPTS-35 | TESTED | Verify-PCNXPackage accepts only packages whose entries are exactly the manifest files with matching hashes and no private data (random tampering of a real build)', {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('package'), src = path.join(dir, 'src'), a = path.join(src, 'outputs', 'pcnx-report-runner'), out = path.join(dir, 'out');
  t.after(() => cleanup(dir));
  await mkdir(a, {recursive: true});
  for (const f of HELPERS) await copyFile(path.join(root, f), path.join(src, f));
  await copyFile(path.join(app, 'config.json'), path.join(a, 'config.json'));
  for (const f of ['mcp.mjs', 'server.mjs', 'store.mjs']) await writeFile(path.join(a, f), `// synthetic ${f}\n`);
  await writeFile(path.join(a, 'package.json'), JSON.stringify({version: '1.2.3'}));
  await writeFile(path.join(a, 'package-lock.json'), JSON.stringify({version: '1.2.3', packages: {'': {version: '1.2.3'}}}));
  await writeFile(path.join(src, 'manifest.json'), JSON.stringify({repository: 'fixture/repo'}));
  await ps(PWSH, path.join(src, 'Build-PCNX.ps1'), ['-OutputDirectory', out, '-SourceDateEpoch', '1000000000'], isolatedEnv(dir));
  const base = path.join(out, 'pcnx-mcp-windows.zip'), names = JSON.parse(await readFile(path.join(src, 'manifest.json'), 'utf8')).files.map(f => f.path);
  const extra = ['outputs/pcnx-report-runner/extra.mjs', 'outputs/pcnx-report-runner/private/x.mjs', 'work/pcnx-runner/x.json', 'outputs/pcnx-report-runner/reports.sqlite', 'outputs/pcnx-report-runner/connection.json', 'outputs/pcnx-report-runner/x.csv', 'downloads/a.xlsx', 'README.MD', 'notes.txt', 'outputs/'];
  const op = fc.oneof(
    fc.record({op: fc.constant('content'), name: fc.constantFrom(...names)}),
    fc.record({op: fc.constant('add'), name: fc.constantFrom(...extra), declare: fc.boolean()}),
    fc.record({op: fc.constant('delete'), name: fc.constantFrom(...names), undeclare: fc.boolean()}),
    fc.record({op: fc.constantFrom('sha', 'dupitem', 'casepath', 'caseentry'), name: fc.constantFrom(...names)}));
  const plans = [[], ...fc.sample(fc.array(op, {minLength: 1, maxLength: 3}), {numRuns: runs(10, 40)})];
  const cases = plans.map((ops, i) => ({ops, base, zip: path.join(dir, `p${i}.zip`), sums: path.join(dir, `p${i}.sums`), verify: path.join(src, 'Verify-PCNXPackage.ps1')}));
  const res = await psBatch({dir, cases, procs: PROCS, body: MUTATE});
  let accepted = 0;
  res.forEach((r, i) => {
    assert.ok(!r.threw, r.threw);
    const ctx = `${JSON.stringify(plans[i])} -> ${r.verdict}`;
    if (i === 0) assert.equal(r.verdict, 'accepted', 'positive control: the untouched build verifies');
    if (r.verdict !== 'accepted') return;
    accepted++;
    const entries = r.entries.filter(e => e.name !== 'manifest.json'), low = s => s.toLowerCase();
    assert.equal(new Set(entries.map(e => low(e.name))).size, entries.length, `duplicate entries accepted: ${ctx}`);
    assert.deepEqual(entries.map(e => low(e.name)).sort(), r.items.map(it => low(it.path)).sort(), `entries and manifest differ: ${ctx}`);
    for (const it of r.items) assert.equal(entries.find(e => low(e.name) === low(it.path)).sha, it.sha.toLowerCase(), `hash mismatch accepted: ${ctx}`);
    for (const e of entries) assert.doesNotMatch(e.name, DATA, `data entry accepted: ${ctx}`);
  });
  t.diagnostic(`${plans.length} packages, ${accepted} accepted`);
});

T.flush();
