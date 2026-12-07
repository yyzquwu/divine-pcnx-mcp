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
const HELPERS = ['.gitignore', 'README.md', 'Install-PCNX.ps1', 'Install PCNX.cmd', 'Start PCNX.cmd', 'Update-PCNX.ps1', 'Update PCNX.cmd', 'requirements.txt', 'Build-PCNX.ps1', 'Verify-PCNXPackage.ps1', 'Test-PCNXInstall.ps1', 'Rollback-PCNX.ps1', 'Prune-PCNXReleases.ps1'];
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
  // Since Dec 5 2026 the verifier also runs under Windows PowerShell 5.1 (Update runs it): the same packages, the same verdicts.
  const v51 = await psBatch({dir, engine: PS51, cases, procs: PROCS, body: VERIFY_ONLY});
  v51.forEach((r, i) => assert.equal(r.verdict, res[i].verdict, `Windows PowerShell 5.1 differs: ${JSON.stringify(plans[i])}`));
  t.diagnostic(`${plans.length} packages, ${accepted} accepted; Windows PowerShell 5.1 gave the same verdict and message for all`);
});

// ---- DEFECT-SCRIPTS-06 (Dec 5 2026): one verifier for both engines -------------------------------------------------------------
// Verify-PCNXPackage.ps1 required PowerShell 7.2 (#requires, Dictionary.TryAdd, Convert.ToHexString, ConvertFrom-Json -AsHashtable,
// ZipFile without System.IO.Compression.FileSystem), so Update PCNX.cmd (Windows PowerShell 5.1) could not run it. Oracle: the
// verifier exactly as it was at commit 394e43c, read from git by blob id and checked by SHA-256, run under PowerShell 7. Domain: a
// package built by Build-PCNX.ps1 from this branch's files, the same package rewritten entry by entry, and one tampered package per
// refusal (every `throw` in the verifier: checksum, entry paths, allow-list and duplicates, missing manifest, manifest entries, hash,
// packaged source, undeclared files, helpers, missing module, versions, config), plus JSON shapes either reader could treat
// differently (a top-level one-element array, keys differing in case, a missing lock entry, null). Expected: today's verifier gives
// the oracle's verdict and message under PowerShell 7 and under Windows PowerShell 5.1, and the same exit code and output as a process.
// KNOWN_DIVERGENT: inputs no build writes on which the two engines' JSON readers differ (recorded, not hidden): PowerShell 7 reads
// a trailing comma and nesting deeper than 100 levels; Windows PowerShell 5.1 refuses them. Invalid JSON is refused by both, each in
// its reader's own words.
const VERIFY_ONLY = `$a = @{ PackagePath = $c.zip; ChecksumPath = $c.sums }; if ($c.src) { $a.SourceRoot = $c.src }
$verdict = try { $null = & $c.verify @a; 'accepted' } catch { 'refused: ' + $_.Exception.Message }
@{ verdict = $verdict }`;
const ORACLE_VERIFY = ['ab8e1c88be3b65cfbdcf5ec735e0448562ac0d87', 'ff35bb9ff745ff44a7cb8ffbf9dccc97efdabef5b4f3109f405d593688fda31c'];
const BUILD_EXT = /\.(mjs|js|ps1|cmd|css|html|py)$/;
const BUILD_NAMES = ['README.md', 'package.json', 'package-lock.json', 'config.json', 'requirements-pdf.txt'];
async function copySource(to) {
  const a = path.join(to, 'outputs', 'pcnx-report-runner');
  await mkdir(a, {recursive: true});
  for (const f of [...HELPERS, 'manifest.json']) await copyFile(path.join(root, f), path.join(to, f));
  for (const e of await readdir(app, {withFileTypes: true})) if (e.isFile() && (BUILD_EXT.test(e.name) || BUILD_NAMES.includes(e.name))) await copyFile(path.join(app, e.name), path.join(a, e.name));
  return to;
}
const jsonOf = b => JSON.parse(b.toString('utf8'));
const lockPath = 'outputs/pcnx-report-runner/package-lock.json', pkgPath = 'outputs/pcnx-report-runner/package.json', cfgPath = 'outputs/pcnx-report-runner/config.json';
// Each case changes {entries: [{name, data}], manifest, sums(hash)}; `redeclare` rewrites a file and its manifest hash together.
const redeclare = (x, name, data) => { x.entries.find(e => e.name === name).data = Buffer.from(data); x.manifest.files.find(f => f.path === name).sha256 = sha(Buffer.from(data)); };
const addEntry = (x, name, data = '// SYNTHETIC\n', declare = true) => { x.entries.push({name, data: Buffer.from(data)}); if (declare) x.manifest.files.push({path: name, sha256: sha(Buffer.from(data))}); };
const TAMPER = {
  'positive control: rewritten entry by entry': () => {},
  'checksum: another hash': x => { x.sums = () => `${'a'.repeat(64)}  pcnx-mcp-windows.zip\n`; },
  'checksum: the line twice': x => { x.sums = h => `${h}  pcnx-mcp-windows.zip\n${h}  pcnx-mcp-windows.zip\n`; },
  'checksum: another file name': x => { x.sums = h => `${h}  other.zip\n`; },
  'checksum: upper-case hash and name (accepted)': x => { x.sums = h => `${h.toUpperCase()}  PCNX-MCP-WINDOWS.ZIP\r\n`; },
  'path: backslash': x => addEntry(x, 'outputs\\pcnx-report-runner\\x.mjs'),
  'path: leading slash': x => addEntry(x, '/x.mjs'),
  'path: dot-dot': x => addEntry(x, 'outputs/../x.mjs'),
  'path: colon': x => addEntry(x, 'outputs/pcnx-report-runner/a:b.mjs'),
  'path: data folder': x => addEntry(x, 'outputs/pcnx-report-runner/downloads/x.mjs'),
  'path: database file': x => addEntry(x, 'outputs/pcnx-report-runner/reports.sqlite'),
  'path: connection file': x => addEntry(x, 'outputs/pcnx-report-runner/connection.json'),
  'allow-list: a file no build packages': x => addEntry(x, 'notes.txt'),
  'allow-list: a module in a sub-folder': x => addEntry(x, 'outputs/pcnx-report-runner/lib/x.mjs'),
  'duplicate: the same entry twice': x => x.entries.push({name: 'README.md', data: Buffer.from(x.entries.find(e => e.name === 'README.md').data)}),
  'duplicate: an entry in another case': x => x.entries.push({name: 'readme.md', data: Buffer.from('// SYNTHETIC\n')}),
  'manifest: missing': x => { x.noManifest = true; },
  'manifest entry: listed twice': x => x.manifest.files.push({...x.manifest.files[0]}),
  'manifest entry: listed twice in another case': x => x.manifest.files.push({path: x.manifest.files[1].path.toUpperCase(), sha256: x.manifest.files[1].sha256}),
  'manifest entry: not in the package': x => x.manifest.files.push({path: 'outputs/pcnx-report-runner/absent.mjs', sha256: 'a'.repeat(64)}),
  'manifest entry: manifest.json': x => x.manifest.files.push({path: 'manifest.json', sha256: 'a'.repeat(64)}),
  'manifest entry: hash not 64 hex': x => { x.manifest.files[2].sha256 = 'xyz'; },
  'manifest entry: path not a string': x => { x.manifest.files[3].path = 7; },
  'hash: content changed': x => { x.entries.find(e => e.name === 'outputs/pcnx-report-runner/mcp.mjs').data = Buffer.from('// TAMPERED\n'); },
  'hash: upper-case hex (accepted)': x => { for (const f of x.manifest.files) f.sha256 = f.sha256.toUpperCase(); },
  'packaged source differs from -SourceRoot': x => { x.src = 'changed'; },
  'undeclared file': x => addEntry(x, 'outputs/pcnx-report-runner/undeclared.mjs', '// SYNTHETIC\n', false),
  'helper missing': x => { x.entries.splice(x.entries.findIndex(e => e.name === 'Start PCNX.cmd'), 1); x.manifest.files = x.manifest.files.filter(f => f.path !== 'Start PCNX.cmd'); },
  'source module missing from the package (-SourceRoot)': x => { x.src = 'extra'; },
  'versions: manifest': x => { x.manifest.version = '9.9.9'; },
  'versions: package-lock.json': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); l.version = '9.9.9'; redeclare(x, lockPath, JSON.stringify(l)); },
  'versions: package-lock.json root package': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); l.packages[''].version = '9.9.9'; redeclare(x, lockPath, JSON.stringify(l)); },
  'versions: package-lock.json key in another case': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); l.Version = l.version; delete l.version; redeclare(x, lockPath, JSON.stringify(l)); },
  'versions: package-lock.json both key cases (accepted)': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); redeclare(x, lockPath, JSON.stringify(l).replace('{', '{"Version":"0.0.0",')); },
  'versions: package-lock.json key twice, last wins': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); redeclare(x, lockPath, JSON.stringify(l).replace(/}$/, ',"version":"9.9.9"}')); },
  'versions: numbers on both sides (accepted)': x => { x.manifest.version = 1; for (const p of [pkgPath, lockPath]) { const j = jsonOf(x.entries.find(e => e.name === p).data); j.version = 1; if (j.packages) j.packages[''].version = 1; redeclare(x, p, JSON.stringify(j)); } },
  'config: an extra setting': x => redeclare(x, cfgPath, JSON.stringify({...jsonOf(x.entries.find(e => e.name === cfgPath).data), extra: 1})),
  'config: private folder': x => redeclare(x, cfgPath, JSON.stringify({...jsonOf(x.entries.find(e => e.name === cfgPath).data), private_directory: 'C:/private'})),
  'config: file name in another case': x => redeclare(x, cfgPath, JSON.stringify({...jsonOf(x.entries.find(e => e.name === cfgPath).data), credential_file: 'Login.dpapi'})),
  'config: headless off': x => redeclare(x, cfgPath, JSON.stringify({...jsonOf(x.entries.find(e => e.name === cfgPath).data), headless: false})),
  'config: "true" as text (accepted)': x => redeclare(x, cfgPath, JSON.stringify({...jsonOf(x.entries.find(e => e.name === cfgPath).data), auto_sign_in: 'true'})),
  'shape: manifest as a one-element array (accepted)': x => { x.wrapManifest = true; },
  'shape: package-lock.json as a one-element array (accepted)': x => redeclare(x, lockPath, '[' + x.entries.find(e => e.name === lockPath).data.toString('utf8') + ']'),
  'shape: config.json as a one-element array (accepted)': x => redeclare(x, cfgPath, '[' + x.entries.find(e => e.name === cfgPath).data.toString('utf8') + ']'),
  'shape: package-lock.json without its root package': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); delete l.packages['']; redeclare(x, lockPath, JSON.stringify(l)); },
  'shape: package-lock.json without packages': x => { const l = jsonOf(x.entries.find(e => e.name === lockPath).data); delete l.packages; redeclare(x, lockPath, JSON.stringify(l)); },
  'shape: package-lock.json null': x => redeclare(x, lockPath, 'null'),
  'shape: package.json with an empty key': x => redeclare(x, pkgPath, JSON.stringify({...jsonOf(x.entries.find(e => e.name === pkgPath).data), '': 1})),
  'shape: config.json keys differing in case': x => redeclare(x, cfgPath, x.entries.find(e => e.name === cfgPath).data.toString('utf8').replace('{', '{"Headless": true,')),
  'json: invalid manifest': x => { x.rawManifest = '{"version":'; },
  'json: package.json with a trailing comma': x => redeclare(x, pkgPath, JSON.stringify(jsonOf(x.entries.find(e => e.name === pkgPath).data)).replace(/}$/, ',}')),
  'json: manifest nested 150 levels': x => { x.rawManifest = JSON.stringify(x.manifest).replace(/}$/, ',"deep":' + '['.repeat(150) + ']'.repeat(150) + '}'); },
  'zip: not a zip file': x => { x.notZip = true; }
};
// Messages that come from each engine's own JSON reader or zip reader, not from the verifier: the verdict must agree, the words may not.
const READER_WORDS = new Set(['shape: package.json with an empty key', 'shape: config.json keys differing in case', 'json: invalid manifest', 'zip: not a zip file']);
// PowerShell 7 accepts, Windows PowerShell 5.1 refuses (its reader is stricter); no build writes either form.
const KNOWN_DIVERGENT = new Set(['json: package.json with a trailing comma', 'json: manifest nested 150 levels']);
T('DEFECT-SCRIPTS-06 | TESTED (fixed Dec 5 2026) | Verify-PCNXPackage.ps1 runs under Windows PowerShell 5.1 and PowerShell 7 and gives the verdict and message of the frozen verifier of 394e43c (PowerShell 7) for a package built from this branch and one tampered package per refusal, with the same exit code and output as a process', {skip: !isWin, timeout: 1800000}, async t => {
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {writeZip} = await import('./proof-scripts-support.mjs');
  const frozen = await promisify(execFile)('git', ['-C', root, 'cat-file', 'blob', ORACLE_VERIFY[0]], {encoding: 'buffer', windowsHide: true, maxBuffer: 16 * 1024 * 1024}).then(r => r.stdout, () => null);
  if (!frozen) return t.skip('git or commit 394e43c is not available, so the verifier of Dec 5 2026 cannot be read');
  assert.equal(sha(frozen), ORACLE_VERIFY[1], 'oracle copy of Verify-PCNXPackage.ps1 at 394e43c');
  const dir = await fixture('verify-engines');
  t.after(() => cleanup(dir));
  const oracleDir = path.join(dir, 'oracle-verify'); await mkdir(oracleDir);
  const oracle = path.join(oracleDir, 'Verify-PCNXPackage.ps1'); await writeFile(oracle, frozen);
  const src = await copySource(path.join(dir, 'src')), out = path.join(dir, 'out');
  await ps(PWSH, path.join(src, 'Build-PCNX.ps1'), ['-OutputDirectory', out, '-SourceDateEpoch', '1000000000'], isolatedEnv(dir));
  const built = JSON.parse(await readFile(path.join(src, 'manifest.json'), 'utf8'));
  // -SourceRoot copies: one with a packaged file changed after the build, one with an extra module the package lacks.
  const changed = await copySource(path.join(dir, 'src-changed')); await copyFile(path.join(src, 'manifest.json'), path.join(changed, 'manifest.json'));
  const changedFile = built.files.find(f => f.path.endsWith('/mcp.mjs')).path;
  await writeFile(path.join(changed, ...changedFile.split('/')), '// CHANGED AFTER THE BUILD\n');
  const extra = await copySource(path.join(dir, 'src-extra')); await writeFile(path.join(extra, 'outputs', 'pcnx-report-runner', 'zz-extra.mjs'), '// SYNTHETIC\n');
  const verify = path.join(root, 'Verify-PCNXPackage.ps1');
  const cases = [{label: 'the package Build-PCNX.ps1 wrote', zip: path.join(out, 'pcnx-mcp-windows.zip'), sums: path.join(out, 'SHA256SUMS.txt')},
    {label: 'the package Build-PCNX.ps1 wrote, with -SourceRoot', zip: path.join(out, 'pcnx-mcp-windows.zip'), sums: path.join(out, 'SHA256SUMS.txt'), src}];
  for (const [i, [label, change]] of Object.entries(TAMPER).entries()) {
    const x = {entries: [], manifest: structuredClone(built), sums: null};
    for (const f of built.files) x.entries.push({name: f.path, data: await readFile(path.join(src, ...f.path.split('/')))});
    change(x);
    const zip = path.join(dir, `t${i}.zip`), sums = path.join(dir, `t${i}.sums`);
    const manifestText = x.rawManifest ?? (x.wrapManifest ? JSON.stringify([x.manifest]) : JSON.stringify(x.manifest, null, 2));
    if (x.notZip) await writeFile(zip, 'SYNTHETIC NOT A ZIP');
    else await writeZip(zip, x.noManifest ? x.entries : [...x.entries, {name: 'manifest.json', data: Buffer.from(manifestText)}]);
    const h = sha(await readFile(zip));
    await writeFile(sums, x.sums ? x.sums(h) : `${h}  pcnx-mcp-windows.zip\n`);
    cases.push({label, zip, sums, src: x.src === 'changed' ? changed : x.src === 'extra' ? extra : undefined});
  }
  const verdicts = async (engine, v) => (await psBatch({dir, engine, procs: PROCS, cases: cases.map(c => ({...c, verify: v})), body: VERIFY_ONLY})).map(r => r.verdict ?? `threw: ${r.threw}`);
  const want = await verdicts(PWSH, oracle), now7 = await verdicts(PWSH, verify), now51 = await verdicts(PS51, verify);
  const table = cases.map((c, i) => ({label: c.label, oracle: want[i], ps7: now7[i], ps51: now51[i]}));
  const cut = s => s.replace(/\s+/g, ' ').slice(0, 160);
  for (const r of table) t.diagnostic(r.ps7 === r.oracle && r.ps51 === r.oracle ? `same on all three | ${r.label} | ${cut(r.oracle)}` : `DIFFERS | ${r.label} | oracle ${cut(r.oracle)} | PowerShell 7 ${cut(r.ps7)} | Windows PowerShell 5.1 ${cut(r.ps51)}`);
  for (const r of table) {
    assert.equal(r.ps7, r.oracle, `PowerShell 7 differs from the frozen verifier: ${r.label}`);
    if (KNOWN_DIVERGENT.has(r.label)) { assert.equal(r.oracle, 'accepted', r.label); assert.match(r.ps51, /^refused: /, r.label); continue; }
    if (READER_WORDS.has(r.label)) { assert.match(r.oracle, /^refused: /, r.label); assert.match(r.ps51, /^refused: /, r.label); continue; }
    assert.equal(r.ps51, r.oracle, `Windows PowerShell 5.1 differs from the frozen verifier: ${r.label}`);
  }
  // The throws: every `throw` text in the verifier is reached by some case, on both engines.
  const throws = [...(await readFile(verify, 'utf8')).matchAll(/throw ['"]([^'"$]+)/g)].map(m => m[1]);
  for (const m of throws) assert.ok(table.some(r => r.ps51.startsWith('refused: ' + m) && r.ps7.startsWith('refused: ' + m)), `no case reaches: ${m}`);
  assert.equal(table[0].ps51, 'accepted', 'positive control: the build verifies under Windows PowerShell 5.1');
  // As a process (Build-PCNX.ps1 and Update run it in-process; a person may run it with -File): exit code and output, both engines.
  const proc = (engine, c) => ps(engine, verify, ['-PackagePath', c.zip, '-ChecksumPath', c.sums], isolatedEnv(dir)).then(r => ({code: 0, out: r.stdout.trim()}), e => ({code: e.code, out: e.stdout.trim()}));
  const picked = [0, ...['checksum: another hash', 'hash: content changed', 'versions: package-lock.json'].map(l => cases.findIndex(c => c.label === l))];
  for (const i of picked) {
    const [a, b, o] = [await proc(PS51, cases[i]), await proc(PWSH, cases[i]), await ps(PWSH, oracle, ['-PackagePath', cases[i].zip, '-ChecksumPath', cases[i].sums], isolatedEnv(dir)).then(r => ({code: 0, out: r.stdout.trim()}), e => ({code: e.code, out: e.stdout.trim()}))];
    assert.deepEqual(a, o, `Windows PowerShell 5.1 process: ${cases[i].label}`);
    assert.deepEqual(b, o, `PowerShell 7 process: ${cases[i].label}`);
  }
  t.diagnostic(`${cases.length} packages, ${throws.length} throw messages reached on both engines, ${table.filter(r => r.ps51 === 'accepted').length} accepted`);
});

T.flush();
