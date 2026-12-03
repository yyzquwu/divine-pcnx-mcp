// Invariants of the Codex config.toml registration (PCNX-Common.ps1: the TOML reader, Get-PCNXCodexEntryFromText,
// Get-PCNXCodexRewrite, Set-PCNXCodexRegistration, Assert-PCNXRegistrationsSupported). Every file lives in a temporary
// folder; no real registration is read or written. PowerShell runs as one process per batch of generated cases.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, readFile, readdir, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fc, product} from './prop.mjs';
import {isWin, fixture, cleanup, psBatch, PWSH, PS51, tomlOracle, hasTomlOracle, DEEP, runs, sampleOf, domainNote, once, onFileEnd, concurrentSuite, PROCS} from './proof-scripts-support.mjs';
const T = concurrentSuite('proof-scripts-codex', test, describe, after);
import {buildDoc, arbSpec, arbValues, REFUSALS} from './proof-scripts-tomlgen.mjs';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const enc = (text, bom) => Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(text, 'utf8')]);
const dec = buf => (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf).toString('utf8');
const nul = s => (s === '' || s === undefined ? null : s);
const SUM = `function Sum($e) { if (!$e) { return $null }; @{ command = $e.Command; mcp = $e.Mcp; python = $e.Python; state = $e.StateDir; downloads = $e.DownloadsDir; style = $e.Layout.EnvStyle; top = @($e.Layout.TopExtras); envx = @($e.Layout.EnvExtras) } }`;
// Rewrite to new values (Set), read back, check idempotence on the rewritten text, then rewrite back to the old values.
const ROUNDTRIP = `
$f = $c.file; $n = $c.n
$old = Get-PCNXCodexEntry -ConfigPath $f
$bak = Set-PCNXCodexRegistration -ConfigPath $f -NodePath $n.command -McpPath $n.mcp -PythonPath $n.python -StateDir $n.state -DownloadsDir $n.downloads
[IO.File]::Copy($f, $c.out1, $true)
$e1 = Get-PCNXCodexEntry -ConfigPath $f
$t1 = [IO.File]::ReadAllText($f)
$t1 = $t1.TrimStart([char]0xFEFF)
$t2 = Get-PCNXCodexRewrite -Text $t1 -ConfigPath $f -NodePath $n.command -McpPath $n.mcp -PythonPath $n.python -StateDir $n.state -DownloadsDir $n.downloads
$bak2 = $null; $e2 = $null
if ($old) { $bak2 = Set-PCNXCodexRegistration -ConfigPath $f -NodePath $old.Command -McpPath $old.Mcp -PythonPath $old.Python -StateDir $old.StateDir -DownloadsDir $old.DownloadsDir; $e2 = Get-PCNXCodexEntry -ConfigPath $f }
@{ old = (Sum $old); e1 = (Sum $e1); t1 = $t1; t2 = $t2; bak = $bak; bak2 = $bak2; e2 = (Sum $e2) }`;

// True when b is a with exactly one extra line ending inserted.
const insertedOneEol = (a, b, eol) => {
  if (b.length !== a.length + eol.length) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  for (let k = Math.max(0, i - eol.length); k <= i; k++) if (b.slice(k, k + eol.length) === eol && b.slice(0, k) + b.slice(k + eol.length) === a) return true;
  return false;
};
const stripEntry = doc => { const d = structuredClone(doc); if (d.mcp_servers) { delete d.mcp_servers['divine-pcnx']; if (!Object.keys(d.mcp_servers).length) delete d.mcp_servers; } return d; };

// Writes each document, runs the round trip in one PowerShell process, and checks every case. Returns the number checked.
async function roundTrip(t, specs, engine = PWSH) {
  const dir = await fixture('codex-rt');
  t.after(() => cleanup(dir));
  const cases = [];
  for (const [i, {spec, n}] of specs.entries()) {
    const doc = buildDoc(spec), d = path.join(dir, `c${i}`);
    await mkdir(d, {recursive: true});
    const file = path.join(d, 'config.toml');
    await writeFile(file, enc(doc.text, doc.bom));
    cases.push({file, out1: path.join(dir, `c${i}.out1`), n, doc, spec, orig: enc(doc.text, doc.bom)});
  }
  const results = await psBatch({dir, engine, procs: PROCS, prelude: SUM, body: ROUNDTRIP, cases: cases.map(({file, out1, n}) => ({file, out1, n}))});
  const finals = [];
  for (const [i, c] of cases.entries()) {
    const r = results[i], ctx = `case ${i} ${JSON.stringify(c.spec)}\n--- input ---\n${c.doc.text}`;
    assert.ok(!r.threw, `${ctx}\nthrew: ${r.threw}`);
    const out1 = await readFile(c.out1), fin = await readFile(c.file);
    // BOM kept exactly; text outside the entry kept byte for byte, in place.
    for (const [label, buf] of [['rewrite', out1], ['restore', fin]]) {
      assert.equal(buf.subarray(0, 3).equals(BOM), c.doc.bom, `${label}: BOM changed\n${ctx}`);
      const text = dec(buf), keep = c.doc.between + c.doc.after;
      assert.ok(text.startsWith(c.doc.before) && text.endsWith(keep) && text.length >= c.doc.before.length + keep.length, `${label}: other content moved or changed\n${ctx}\n--- output ---\n${text}`);
    }
    // The new values read back, the layout style and the other keys of the entry are kept.
    const want = {command: c.n.command, mcp: c.n.mcp, python: nul(c.n.python), state: nul(c.n.state), downloads: nul(c.n.downloads)};
    for (const k of Object.keys(want)) assert.equal(nul(r.e1[k]), want[k], `${k} after rewrite\n${ctx}`);
    assert.equal(r.e1.style, c.doc.style === 'table' ? 'table' : 'inline', ctx);
    assert.deepEqual([...(r.e1.top ?? [])].sort(), [...c.doc.topExtras].sort(), `top-level extras\n${ctx}`);
    assert.deepEqual([...(r.old.top ?? [])].sort(), [...c.doc.topExtras].sort(), `top-level extras as read\n${ctx}`);
    assert.equal((r.e1.envx ?? []).length, c.doc.envExtrasCount, `env extras\n${ctx}`);
    assert.deepEqual(r.e1.envx ?? [], r.e2.envx ?? [], ctx);
    // Idempotence: a second rewrite with the same values gives the same text, except DEFECT-SCRIPTS-02: an env sub-table
    // entry gains exactly one more line ending on each rewrite (pinned here, asserted as a todo in INV-SCRIPTS-10).
    if (r.e1.style === 'table') assert.ok(insertedOneEol(r.t1, r.t2, c.spec.eol), `table rewrite changed more than one blank line\n${ctx}`);
    else assert.equal(r.t2, r.t1, `rewrite is not idempotent\n${ctx}`);
    // The backup is the exact original; the restore reads back as the original values.
    assert.ok((await readFile(r.bak)).equals(c.orig), `backup differs from the original\n${ctx}`);
    for (const k of ['command', 'mcp', 'python', 'state', 'downloads']) assert.equal(nul(r.e2[k]), nul(r.old[k]), `${k} after restore\n${ctx}`);
    const names = (await readdir(path.dirname(c.file))).sort();
    assert.equal(names.length, 3, `only the file and its two backups: ${names}`);
    assert.ok(names.every(nm => nm === 'config.toml' || /^config\.toml\.pcnx-\d{8}-\d{9}\.bak$/.test(nm)), names.join(','));
    finals.push(c);
  }
  // Independent strict TOML 1.0 reading (Python tomllib): input, rewrite and restore are valid TOML, the entry holds exactly
  // the values written, and everything outside the entry has the same meaning in all three.
  if (hasTomlOracle) {
    for (const c of cases) await writeFile(c.out1 + '.orig', c.orig);
    const files = cases.flatMap(c => [c.out1 + '.orig', c.out1, c.file]);
    const parsed = await tomlOracle(dir, files);
    for (const [i, c] of cases.entries()) {
      const [o, a, b] = parsed.slice(3 * i, 3 * i + 3), ctx = `case ${i}\n${c.doc.text}`;
      assert.ok(o.ok, `generator produced invalid TOML: ${o.error}\n${ctx}`);
      assert.ok(a.ok && b.ok, `rewrite is not valid TOML: ${a.error ?? b.error}\n${ctx}`);
      assert.deepEqual(stripEntry(a.doc), stripEntry(o.doc), `meaning outside the entry changed\n${ctx}`);
      assert.deepEqual(stripEntry(b.doc), stripEntry(o.doc), ctx);
      const e = a.doc.mcp_servers['divine-pcnx'];
      assert.equal(e.command, c.n.command, ctx);
      assert.equal(e.args[0], c.n.mcp, ctx);
      const env = e.env ?? {};
      for (const [k, v] of [['PCNX_PYTHON', c.n.python], ['PCNX_STATE_DIR', c.n.state], ['PCNX_DOWNLOADS_DIR', c.n.downloads]]) assert.equal(env[k], v || undefined, `${k}\n${ctx}`);
      // Every key of the entry other than command, args and the three PCNX_ paths keeps its meaning.
      const oe = o.doc.mcp_servers['divine-pcnx'], strip = x => { const y = structuredClone(x); delete y.command; delete y.args; if (y.env) { for (const k of ['PCNX_PYTHON', 'PCNX_STATE_DIR', 'PCNX_DOWNLOADS_DIR']) delete y.env[k]; if (!Object.keys(y.env).length) delete y.env; } return y; };
      assert.deepEqual(strip(e), strip(oe), `other keys of the entry changed\n${ctx}`);
      assert.deepEqual(strip(b.doc.mcp_servers['divine-pcnx']), strip(oe), ctx);
    }
  }
  return finals.length;
}

const FIXED = {command: 'C:\\Program Files\\nodejs\\node.exe', mcp: 'C:\\r\\0.15.0-aaaaaaa\\outputs\\pcnx-report-runner\\mcp.mjs', python: 'C:\\py\\python.exe', state: 'D:/state dir/#1', downloads: ''};
const NEW = {command: 'C:\\x\\"q"\\node.exe', mcp: 'C:\\releases\\divine-pcnx\\0.15.1-bbbbbbb\\outputs\\pcnx-report-runner\\mcp.mjs', python: '', state: '\\\\srv\\share\\\u00e9\u{1F600}', downloads: "C:\\dl\\'x'"};

// INV-SCRIPTS-01. Domain (320 layouts): env style {none, inline, env table right after, env table before the main table,
// env table after another table} x line ending {LF, CRLF} x UTF-8 BOM {no, yes} x trailing blanks and a header comment
// {no, yes} x entry position {only, first, middle, last} x newline at end of file {yes, no}; values fixed (NEW, FIXED cover
// quotes, backslashes, UNC, non-BMP, '#', spaces). Values are handled by INV-SCRIPTS-02; the layout code does not look at them.
T(`INV-SCRIPTS-01 | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 16 of 320) | every accepted Codex layout in the 320-layout domain round-trips: other bytes kept in place, BOM and line endings kept, new values read back, idempotent, restorable, backup exact`, {skip: !isWin, timeout: 1800000}, async t => {
  let specs = [];
  for (const [envStyle, eol, bom, trail, pos, eofNewline] of product(['none', 'inline', 'table', 'table-before', 'table-later'], ['\n', '\r\n'], [false, true], [false, true], ['only', 'first', 'middle', 'last'], [true, false])) {
    const values = envStyle === 'none' ? {...FIXED, python: '', state: '', downloads: ''} : FIXED;
    specs.push({spec: {eol, bom, trail, headerComment: trail ? 'divine-pcnx entry' : null, envStyle, pos, eofNewline, values, valueQuote: trail ? 'literal' : 'basic', keyQuote: trail ? 'basic' : 'bare',
      topExtras: ['startup_timeout_sec = 30', "note = 'x # y'"], envExtras: envStyle === 'none' ? [] : [['EXTRA_FLAG', '"1"']], argsExtra: [], internalBlank: bom, tailComment: !eofNewline, otherCount: 2, order: pos.length}, n: NEW});
  }
  assert.equal(specs.length, 320);
  specs = sampleOf(specs, 16);
  assert.equal(await roundTrip(t, specs), specs.length);
});

// INV-SCRIPTS-02. Random documents and values (fast-check): random layouts as above plus random extras, quoting of values and
// keys, other servers and tables, and values drawn from path pieces with quotes, backslashes, '#', unicode and the name itself.
T('INV-SCRIPTS-02 | TESTED | random accepted Codex documents and random values round-trip (strict TOML oracle agrees: same meaning outside the entry, exactly the written values inside)', {skip: !isWin, timeout: 1800000}, async t => {
  const n = runs(12, 60);
  const specs = fc.sample(fc.record({spec: arbSpec, n: arbValues}), {numRuns: n});
  assert.equal(await roundTrip(t, specs), n);
});

// INV-SCRIPTS-03. Domain: 37 refused layouts (REFUSALS in proof-scripts-tomlgen.mjs) applied to 12 accepted base documents
// (env inline / table / none x LF / CRLF x BOM / no BOM) = 444 files, plus the 12 bases as positive controls.
const BASE_VALUES = {command: 'C:\\n\\node.exe', mcp: 'C:\\r\\0.15.0-aaaaaaa\\outputs\\pcnx-report-runner\\mcp.mjs', python: 'C:\\py\\python.exe', state: 'C:\\s', downloads: ''};
const bases = () => [...product(['inline', 'table', 'none'], ['\n', '\r\n'], [false, true])].map(([envStyle, eol, bom]) => ({eol, bom, envStyle, doc: buildDoc({eol, bom, trail: false, headerComment: null, envStyle, pos: 'middle', eofNewline: true,
  values: envStyle === 'none' ? {...BASE_VALUES, python: '', state: ''} : BASE_VALUES, valueQuote: 'basic', keyQuote: 'bare', topExtras: [], envExtras: [], argsExtra: [], internalBlank: false, tailComment: false, otherCount: 2, order: 0})}));
const REFUSE = `
$f = $c.file; $r = @{}
try { $null = Get-PCNXCodexEntry -ConfigPath $f; $r.read = 'accepted' } catch { $r.read = 'refused'; $r.msg = $_.Exception.Message }
try { $null = Set-PCNXCodexRegistration -ConfigPath $f -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\0.15.1-bbbbbbb\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath 'C:\\py.exe' -StateDir 'C:\\s' -DownloadsDir ''; $r.set = 'wrote' } catch { $r.set = 'refused' }
try { Assert-PCNXRegistrationsSupported -ClaudeConfigPath $c.absent -CodexConfigPath $f; $r.pre = 'accepted' } catch { $r.pre = 'refused' }
$r`;
async function refusalCases(dir) {
  const cases = [];
  let i = 0;
  const kinds = Object.entries(REFUSALS);
  for (const [bi, b] of bases().entries()) {
    const variants = [['base', b.doc.text], ...kinds.filter((_, k) => DEEP || k % 12 === bi).map(([name, f]) => [name, f(b.doc.text, b.eol)])];
    for (const [name, text] of variants) {
      if (name !== 'base') assert.notEqual(text, b.doc.text, `mutation ${name} did not apply`);
      const d = path.join(dir, `r${i++}`);
      await mkdir(d, {recursive: true});
      const file = path.join(d, 'config.toml'), bytes = enc(text, b.bom);
      await writeFile(file, bytes);
      cases.push({file, absent: path.join(d, 'absent-claude.json'), name, want: name === 'base' ? 'accepted' : 'refused', bytes, label: `${name} / ${b.envStyle} / ${JSON.stringify(b.eol)} / bom=${b.bom}`});
    }
  }
  return cases;
}
async function checkRefusals(engine, n = Infinity) {
  const dir = await fixture('codex-refuse');
  onFileEnd(() => cleanup(dir));
  const cases = sampleOf(await refusalCases(dir), n);
  const out = await psBatch({dir, engine, procs: PROCS, body: REFUSE, cases: cases.map(({file, absent}) => ({file, absent}))});
  for (const [i, c] of cases.entries()) {
    const r = out[i];
    assert.ok(!r.threw, `${c.label}: ${r.threw}`);
    assert.equal(r.read, c.want, `${c.label}: read ${r.read} ${r.msg ?? ''}`);
    assert.equal(r.pre, c.want, `${c.label}: preflight ${r.pre}`);
    if (c.want === 'refused') {
      assert.equal(r.set, 'refused', c.label);
      assert.ok((await readFile(c.file)).equals(c.bytes), `${c.label}: a refused file was changed`);
      assert.deepEqual(await readdir(path.dirname(c.file)), ['config.toml'], `${c.label}: a refusal left a backup or another file`);
    } else assert.equal(r.set, 'wrote', c.label);
  }
  return out.map((r, i) => `${cases[i].label}|${r.read}|${r.set}|${r.pre}`);
}
const pwshVerdicts = once(() => checkRefusals(PWSH));
T(`INV-SCRIPTS-03 | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 49 of 456: every refusal kind once, every base once) | every layout outside the documented one (444 files: quoted, escaped, spaced or array headers, inline parents, dotted keys, duplicates, mentions in comments or other values, sibling names, profile scope, CR, bad values, other-server violations) is refused by the reader, the writer and the preflight, with the file and its folder unchanged`, {skip: !isWin, timeout: 1800000}, async () => {
  await pwshVerdicts();
});

// INV-SCRIPTS-04. Same 456 files under Windows PowerShell 5.1 (the engine the .cmd launchers use): identical verdicts, and
// every INV-SCRIPTS-03 check holds under 5.1 too.
T(`INV-SCRIPTS-04 | PROVED-EXHAUSTIVE (full domain with PCNX_PROP_DEEP=1; default run samples 16 of 456) | Windows PowerShell 5.1 and PowerShell 7 give the same read / write / preflight verdict on the refusal-domain files`, {skip: !isWin, timeout: 1800000}, async () => {
  const [a, b] = await Promise.all([pwshVerdicts(), checkRefusals(PS51, 16)]);
  for (const v of b) assert.ok(a.includes(v), `5.1 verdict differs from 7: ${v}`);
});

// INV-SCRIPTS-05. Same round trip under Windows PowerShell 5.1 on random documents.
T('INV-SCRIPTS-05 | TESTED | the Codex round trip holds under Windows PowerShell 5.1 as well (random documents and values)', {skip: !isWin, timeout: 1800000}, async t => {
  const n = runs(3, 25);
  const specs = fc.sample(fc.record({spec: arbSpec, n: arbValues}), {numRuns: n});
  assert.equal(await roundTrip(t, specs, PS51), n);
});

// INV-SCRIPTS-06. A config with no divine-pcnx entry gets the entry appended: the original text is an exact prefix.
T('INV-SCRIPTS-06 | TESTED | registering into a Codex config without an entry appends: the original bytes are an exact prefix and the result is valid TOML with the same meaning plus the entry', {skip: !isWin, timeout: 1800000}, async t => {
  const dir = await fixture('codex-append');
  t.after(() => cleanup(dir));
  const specs = fc.sample(fc.record({spec: arbSpec, n: arbValues}), {numRuns: runs(8, 30)});
  const cases = [];
  for (const [i, {spec, n}] of specs.entries()) {
    const doc = buildDoc(spec), text = doc.before + doc.between + doc.after, file = path.join(dir, `a${i}.toml`);
    if (/divine-pcnx/i.test(text)) continue;
    await writeFile(file, enc(text, spec.bom));
    cases.push({file, n, text, bom: spec.bom});
  }
  cases.push({file: path.join(dir, 'empty.toml'), n: specs[0].n, text: '', bom: false});
  await writeFile(cases.at(-1).file, '');
  const out = await psBatch({dir, prelude: SUM, cases: cases.map(({file, n}) => ({file, n})), body: `$n = $c.n; $b = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath $n.command -McpPath $n.mcp -PythonPath $n.python -StateDir $n.state -DownloadsDir $n.downloads; @{ e = (Sum (Get-PCNXCodexEntry -ConfigPath $c.file)); b = $b }`});
  for (const [i, c] of cases.entries()) {
    assert.ok(!out[i].threw, out[i].threw);
    const after = await readFile(c.file);
    assert.ok(after.subarray(0, enc(c.text, c.bom).length).equals(enc(c.text, c.bom)), `not a prefix:\n${c.text}`);
    assert.equal(out[i].e.mcp, c.n.mcp);
  }
  if (hasTomlOracle) {
    const parsed = await tomlOracle(dir, cases.map(c => c.file));
    parsed.forEach((p, i) => { assert.ok(p.ok, `${p.error}\n${cases[i].text}`); assert.equal(p.doc.mcp_servers['divine-pcnx'].command, cases[i].n.command); });
  }
});

// INV-SCRIPTS-07. Domain: every code point U+0000..U+00FF and U+0100..U+FFFF minus surrogates (the full domain with
// PCNX_PROP_DEEP=1; the default run checks U+0000-U+0020 and ten marks) as a one-character path inside a longer path.
// Claim: when Set-PCNXCodexRegistration succeeds, the file is valid strict TOML 1.0 and holds exactly the value; otherwise it
// throws and the file is byte-identical to before (fail closed). ConvertTo-PCNXTomlString (PCNX-Common.ps1:219-221) writes control
// characters and DEL raw, which TOML forbids. The read-back (:312-320) rejects most of them only by accident: PowerShell's -eq
// compares with the current culture, where those characters are ignorable and equal '' (end of text) in
// Read-PCNXTomlBasicString (:392). The ones that are not ignorable (PINNED_BROKEN) pass the read-back and the file is left
// invalid for Codex. None of them can occur in an NTFS file name (U+0001..U+001F are forbidden there). The culture rule also refuses soft hyphen and other ignorable characters (fail closed).
// The run is shared by the counterexample and its pin; failures are collected, not stopped at the first.
const PINNED_BROKEN = ['000b', '000c'];
const runChars = once(async () => {
  const dir = await fixture('codex-chars');
  onFileEnd(() => cleanup(dir));
  const cps = [];
  for (let cp = 0; cp <= 0xffff; cp++) if ((cp < 0xd800 || cp > 0xdfff) && (DEEP ? cp <= 0xff || cp % 97 === 0 : cp <= 0x20 || [0x7f, 0x80, 0x85, 0x9f, 0xa0, 0xad, 0xe9, 0x5af, 0x610, 0x4e2d].includes(cp))) cps.push(cp);
  const orig = '[mcp_servers.other]\ncommand = "uvx"\n';
  const cases = [];
  for (const cp of cps) { const file = path.join(dir, `c${cp.toString(16)}.toml`); await writeFile(file, orig); cases.push({file, cp}); }
  const out = await psBatch({dir, procs: PROCS, prelude: SUM, cases, body: `$p = 'C:\\pcnx' + [string][char][int]$c.cp + 'x\\outputs\\pcnx-report-runner\\mcp.mjs'; try { $null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath $p -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; @{ ok = $true; e = (Sum (Get-PCNXCodexEntry -ConfigPath $c.file)) } } catch { @{ ok = $false; m = $_.Exception.Message } }`});
  const written = [], refused = [], broken = [], wrong = [];
  for (const [i, c] of cases.entries()) {
    const want = `C:\\pcnx${String.fromCharCode(c.cp)}x\\outputs\\pcnx-report-runner\\mcp.mjs`;
    if (out[i].ok) { if (out[i].e.mcp !== want) wrong.push(c.cp); written.push(c); }
    else { if (await readFile(c.file, 'utf8') !== orig) wrong.push(c.cp); refused.push(c.cp); }
  }
  if (hasTomlOracle) {
    const parsed = await tomlOracle(dir, written.map(c => c.file));
    parsed.forEach((p, i) => { const cp = written[i].cp; if (!p.ok) broken.push(cp); else if (p.doc.mcp_servers['divine-pcnx'].args[0] !== `C:\\pcnx${String.fromCharCode(cp)}x\\outputs\\pcnx-report-runner\\mcp.mjs`) wrong.push(cp); });
  }
  const hex = a => a.map(cp => cp.toString(16).padStart(4, '0'));
  console.log(`[INV-SCRIPTS-07] checked ${cps.length}: written ${written.length}, refused ${refused.length} (${hex(refused).join(' ')}), written-but-invalid ${hex(broken).join(' ')}`);
  return {broken: hex(broken), wrong: hex(wrong), refused: hex(refused), checked: cps.length};
});
T(`INV-SCRIPTS-07 | COUNTEREXAMPLE (domain U+0000-U+00FF and every 97th BMP code point = 908 with PCNX_PROP_DEEP=1; default run checks 43 of them: U+0000-U+0020 and ten marks) | a Codex write that succeeds always leaves valid strict TOML holding exactly the written path, and one that fails leaves the file byte-identical `, {todo: 'DEFECT-SCRIPTS-10'}, async () => {
  if (!isWin || !hasTomlOracle) return;
  const r = await runChars();
  assert.deepEqual(r.broken, []);
});
T('DEFECT-SCRIPTS-10 pin | the characters written raw that pass the read-back but break strict TOML; nothing else written wrongly, every refusal leaves the file intact', {skip: !isWin || !hasTomlOracle, timeout: 1800000}, async () => {
  const r = await runChars();
  assert.deepEqual(r.wrong, [], 'a written value differs or a refused write changed the file');
  assert.deepEqual(r.broken, PINNED_BROKEN);
});

// INV-SCRIPTS-08. Encoding: a file that is not valid UTF-8 (or is UTF-16) is decoded leniently, so bytes outside the entry change.
T('INV-SCRIPTS-08 | COUNTEREXAMPLE | an accepted Codex config keeps every byte outside the entry, whatever its encoding', {todo: 'DEFECT-SCRIPTS-01'}, async t => {
  if (!isWin) return;
  const dir = await fixture('codex-enc');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'config.toml');
  const orig = Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from('\n[mcp_servers.other]\ncommand = "uvx"\n')]);
  await writeFile(file, orig);
  await psBatch({dir, cases: [{file}], body: `$null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; @{}`});
  const after = await readFile(file);
  assert.ok(after.subarray(0, orig.length).equals(orig), 'the comment byte 0xE9 was replaced');
});
T('DEFECT-SCRIPTS-01 pin | a Latin-1 byte in a comment is accepted and rewritten as U+FFFD; a UTF-16 file is accepted and rewritten as UTF-8', {skip: !isWin, timeout: 300000}, async t => {
  const dir = await fixture('codex-enc-pin');
  t.after(() => cleanup(dir));
  const latin = path.join(dir, 'latin.toml'), utf16 = path.join(dir, 'utf16.toml');
  await writeFile(latin, Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from('\n[mcp_servers.other]\ncommand = "uvx"\n')]));
  await writeFile(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[mcp_servers.other]\ncommand = "uvx"\n', 'utf16le')]));
  const out = await psBatch({dir, cases: [{file: latin}, {file: utf16}], body: `$null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; @{ ok = $true }`});
  assert.deepEqual(out, [{ok: true}, {ok: true}]);
  assert.ok((await readFile(latin)).subarray(0, 8).equals(Buffer.from('# caf\uFFFD', 'utf8')));
  const u = await readFile(utf16);
  assert.ok(u.subarray(0, 19).equals(Buffer.from('[mcp_servers.other]')), 'UTF-16 became UTF-8 without a byte order mark');
});

// INV-SCRIPTS-10. Idempotence of the rewrite, minimal reproduction: an entry with an env sub-table.
const TABLE_ENTRY = '[mcp_servers.divine-pcnx]\ncommand = "C:\\\\n\\\\node.exe"\nargs = ["C:\\\\r\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs"]\n\n[mcp_servers.divine-pcnx.env]\nPCNX_STATE_DIR = "C:\\\\s"\n';
const REWRITE3 = `$t = [IO.File]::ReadAllText($c.file); $o = @($t); for ($i = 0; $i -lt 3; $i++) { $t = Get-PCNXCodexRewrite -Text $t -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; $o += $t }; @{ texts = $o }`;
T('INV-SCRIPTS-10 | COUNTEREXAMPLE | rewriting a Codex entry with the values it already holds changes nothing (idempotence)', {todo: 'DEFECT-SCRIPTS-02'}, async t => {
  if (!isWin) return;
  const dir = await fixture('codex-idem');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'config.toml');
  await writeFile(file, TABLE_ENTRY);
  const [{texts}] = await psBatch({dir, cases: [{file}], body: REWRITE3});
  assert.equal(texts[1], texts[0]);
});
T('DEFECT-SCRIPTS-02 pin | each rewrite of an env sub-table entry adds one blank line after the entry', {skip: !isWin, timeout: 300000}, async t => {
  const dir = await fixture('codex-idem-pin');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'config.toml');
  await writeFile(file, TABLE_ENTRY);
  const [{texts}] = await psBatch({dir, cases: [{file}], body: REWRITE3});
  assert.deepEqual(texts.map(x => x.length - texts[0].length), [0, 1, 2, 3]);
  assert.ok(texts[3].endsWith('PCNX_STATE_DIR = "C:\\\\s"\n\n\n\n') || texts[3].includes('\n\n\n'), texts[3]);
});

// INV-SCRIPTS-09. The rewrite keeps every key of the entry it does not set, except arguments after the first (mcp.mjs reads
// no argv, so the canonical layout writes args = [mcp.mjs]). Pinned so a change to that rule is a conscious one.
T('INV-SCRIPTS-09 | PROVED-BY-ARGUMENT | a rewrite keeps every other key of the entry verbatim and drops only args after the first (mcp.mjs reads no argv)', {skip: !isWin, timeout: 300000}, async t => {
  // Argument: Get-PCNXCodexEntryFromText (PCNX-Common.ps1:716-737) copies every main-table pair except command/args/env into
  // TopExtras and every env pair except the three PCNX_ paths into EnvExtras, as source text; New-PCNXCodexBlock (:226-249)
  // writes them back verbatim, and writes args = [<mcp>] only (:236). mcp.mjs has no process.argv use (grep), so extra args
  // never reached the server. Cross-check below on one file; INV-SCRIPTS-01/02 check the extras on generated files.
  const dir = await fixture('codex-args');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'config.toml');
  await writeFile(file, '[mcp_servers.divine-pcnx]\ncommand = "C:\\\\n\\\\node.exe"\nargs = ["C:\\\\r\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs", "--extra"]\nstartup_timeout_sec = 30\nenv = { PCNX_TOOLSET = "compact" }\n');
  await psBatch({dir, cases: [{file}], body: `$null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r2\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; @{}`});
  const text = await readFile(file, 'utf8');
  assert.match(text, /startup_timeout_sec = 30/);
  assert.match(text, /PCNX_TOOLSET = "compact"/);
  assert.doesNotMatch(text, /--extra/);
});

T.flush();
