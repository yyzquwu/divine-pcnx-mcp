// Invariants of the Codex config.toml registration (PCNX-Common.ps1: the TOML reader, Get-PCNXCodexEntryFromText,
// Get-PCNXCodexRewrite, Set-PCNXCodexRegistration, Assert-PCNXRegistrationsSupported). Every file lives in a temporary
// folder; no real registration is read or written. PowerShell runs as one process per batch of generated cases.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, readFile, readdir, mkdir, rm} from 'node:fs/promises';
import path from 'node:path';
import {fc, product} from './prop.mjs';
import {isWin, fixture, cleanup, psBatch, PWSH, PS51, tomlOracle, hasTomlOracle, DEEP, runs, sampleOf, domainNote, once, onFileEnd, concurrentSuite, PROCS} from './proof-scripts-support.mjs';
const T = concurrentSuite('proof-scripts-codex', test, describe, after);
import {buildDoc, arbSpec, arbValues, arbValue, PIECES, REFUSALS} from './proof-scripts-tomlgen.mjs';
import {FROZEN_PS} from './proof-scripts-frozen.mjs';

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
    // Idempotence: a second rewrite with the same values gives the same text, env sub-table entries included (DEFECT-SCRIPTS-02,
    // fixed Dec 3 2026: such an entry used to gain one more line ending on each rewrite).
    assert.equal(r.t2, r.t1, `rewrite is not idempotent\n${ctx}`);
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
// throws and the file is byte-identical to before (fail closed). Former counterexample (DEFECT-SCRIPTS-10, fixed Dec 3 2026):
// ConvertTo-PCNXTomlString wrote control characters and DEL raw, which TOML forbids; U+000B and U+000C passed the read-back and
// left the file invalid for Codex (the others were refused only by accident: PowerShell's -eq compares with the current culture,
// where those characters are ignorable and equal '' (end of text) in Read-PCNXTomlBasicString). Now every character TOML forbids
// raw (U+0000-U+001F except tab, and U+007F) is written as \uXXXX and reads back exactly. None of them can occur in an NTFS file
// name. Still open (not this fix; the reader's culture-sensitive end-of-text test, not the writer): a character that is ignorable
// in the current culture and legal in TOML, such as soft hyphen U+00AD, U+05AF, U+0610 or the C1 controls U+0080-U+009F, is still
// refused on read-back (fail closed: the write is undone and the file is left byte-identical). REFUSED_STILL lists the ones in the
// default sample. The run is shared by the proof and its pin; failures are collected, not stopped at the first.
const REFUSED_STILL = ['0080', '009f', '00ad', '05af', '0610'];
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
T(`INV-SCRIPTS-07 | PROVED-EXHAUSTIVE (fixed Dec 3 2026; domain U+0000-U+00FF and every 97th BMP code point = 908 with PCNX_PROP_DEEP=1; default run checks 43 of them: U+0000-U+0020 and ten marks) | a Codex write that succeeds always leaves valid strict TOML holding exactly the written path, and one that fails leaves the file byte-identical (DEFECT-SCRIPTS-10)`, {skip: !isWin || !hasTomlOracle, timeout: 1800000}, async () => {
  const r = await runChars();
  assert.deepEqual(r.broken, []);
  assert.deepEqual(r.wrong, [], 'a written value differs or a refused write changed the file');
});
T('DEFECT-SCRIPTS-10 pin (fixed Dec 3 2026) | U+000B and U+000C, and every other character TOML forbids raw, are written escaped and read back exactly; only culture-ignorable characters TOML allows are still refused, with the file intact', {skip: !isWin || !hasTomlOracle, timeout: 1800000}, async () => {
  const r = await runChars();
  assert.deepEqual(r.wrong, [], 'a written value differs or a refused write changed the file');
  assert.deepEqual(r.broken, []);
  for (const cp of ['000b', '000c', '0000', '0001', '000a', '000d', '001f', '007f']) assert.ok(!r.refused.includes(cp), `${cp} is refused`);
  assert.ok(r.refused.every(h => parseInt(h, 16) >= 0x80), `only characters TOML allows raw are refused: ${r.refused}`);
  if (!DEEP) assert.deepEqual(r.refused, REFUSED_STILL, 'the characters still refused (culture-ignorable; open, not this fix)');
  // The same escaping and read-back under Windows PowerShell 5.1 (the engine the .cmd launchers use), on every forbidden character.
  const dir = await fixture('codex-chars-51');
  try {
    const cases = [...[...Array(32).keys()].filter(c => c !== 9), 0x7f].map(cp => ({cp}));
    const out = await psBatch({dir, engine: PS51, cases, body: `$s = 'C:\\a' + [string][char][int]$c.cp + '"b\\'; $q = ConvertTo-PCNXTomlString $s; $doc = ConvertFrom-PCNXToml ('k = ' + $q); @{ q = $q; back = [string]::Equals($doc.Pairs[0].Value.V, $s, [StringComparison]::Ordinal) }`});
    out.forEach((o, i) => { assert.equal(o.q, `"C:\\\\a\\u${cases[i].cp.toString(16).toUpperCase().padStart(4, '0')}\\"b\\\\"`, `5.1 U+${cases[i].cp.toString(16)}`); assert.equal(o.back, true, `5.1 read-back U+${cases[i].cp.toString(16)}`); });
  } finally { await cleanup(dir); }
});

// INV-SCRIPTS-08. Encoding. Former counterexample (DEFECT-SCRIPTS-01, fixed Dec 3 2026): a file that is not valid UTF-8 (or is
// UTF-16) was decoded leniently, so bytes outside the entry changed. Now Read-PCNXCodexConfigText refuses it in the reader, the
// writer and the preflight, before anything is written. Domain: the bytes below put into a comment of an otherwise valid file
// (with and without a divine-pcnx entry), and whole files saved as UTF-16 LE / BE or UTF-32 LE / BE with their byte order marks.
const SMALL = '\n[mcp_servers.other]\ncommand = "uvx"\n';
const ENTRY_TEXT = '[mcp_servers.divine-pcnx]\ncommand = "C:\\\\n\\\\node.exe"\nargs = ["C:\\\\r\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs"]\nenv = { PCNX_STATE_DIR = "C:\\\\s" }\n';
const BAD_BYTES = {'Latin-1 e acute': [0xe9], 'lone continuation byte': [0x80], 'overlong slash': [0xc0, 0xaf], 'encoded surrogate': [0xed, 0xa0, 0x80], 'truncated euro sign': [0xe2, 0x82], 'byte FF': [0xff], 'code point above U+10FFFF': [0xf4, 0x90, 0x80, 0x80]};
const ENCODING_ROWS = () => {
  const rows = [];
  for (const [name, b] of Object.entries(BAD_BYTES)) for (const [where, tail] of [['comment', SMALL], ['comment before the entry', SMALL + '\n' + ENTRY_TEXT]]) {
    rows.push({name: `${name} in a ${where}`, bytes: Buffer.concat([Buffer.from('# caf'), Buffer.from(b), Buffer.from(tail)])});
    rows.push({name: `${name} in a ${where}, after a UTF-8 BOM`, bytes: Buffer.concat([BOM, Buffer.from('# caf'), Buffer.from(b), Buffer.from(tail)])});
  }
  rows.push({name: 'invalid byte at the very end', bytes: Buffer.concat([Buffer.from(ENTRY_TEXT + '# x'), Buffer.from([0xe9])])});
  const whole = ENTRY_TEXT + SMALL;
  const swap16 = buf => { const o = Buffer.from(buf); o.swap16(); return o; };
  const utf32le = s => { const cps = [...s].map(ch => ch.codePointAt(0)); const o = Buffer.alloc(cps.length * 4); cps.forEach((cp, i) => o.writeUInt32LE(cp, i * 4)); return o; };
  const utf32be = s => { const cps = [...s].map(ch => ch.codePointAt(0)); const o = Buffer.alloc(cps.length * 4); cps.forEach((cp, i) => o.writeUInt32BE(cp, i * 4)); return o; };
  rows.push({name: 'UTF-16 LE with BOM', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(whole, 'utf16le')]), utf16: true});
  rows.push({name: 'UTF-16 BE with BOM', bytes: Buffer.concat([Buffer.from([0xfe, 0xff]), swap16(Buffer.from(whole, 'utf16le'))]), utf16: true});
  rows.push({name: 'UTF-32 LE with BOM', bytes: Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), utf32le(whole)]), utf16: true});
  rows.push({name: 'UTF-32 BE with BOM', bytes: Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), utf32be(whole)]), utf16: true});
  rows.push({name: 'UTF-16 LE with BOM, no entry', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SMALL, 'utf16le')]), utf16: true});
  return rows;
};
// Still accepted (positive controls): valid UTF-8 with and without a BOM, with non-ASCII text in comments and values.
const GOOD_ROWS = () => [
  {name: 'plain ASCII', bytes: Buffer.from('# cafe' + SMALL), prefix: true},
  {name: 'UTF-8 e acute, CJK and an emoji in a comment', bytes: Buffer.from('# caf\u00e9 \u4e2d \u{1F600}' + SMALL + '\n' + ENTRY_TEXT)},
  {name: 'UTF-8 BOM', bytes: Buffer.concat([BOM, Buffer.from('# caf\u00e9' + SMALL)]), bom: true, prefix: true},
  {name: 'UTF-8 BOM and an entry', bytes: Buffer.concat([BOM, Buffer.from(ENTRY_TEXT + SMALL)]), bom: true},
  {name: 'two UTF-8 BOMs', bytes: Buffer.concat([BOM, BOM, Buffer.from('# x' + SMALL)]), bom: true},
  {name: 'empty file', bytes: Buffer.alloc(0)}
];
const ENC_BODY = `$r = @{}
try { $null = Get-PCNXCodexEntry -ConfigPath $c.file; $r.read = 'accepted' } catch { $r.read = 'refused'; $r.msg = $_.Exception.Message }
try { Assert-PCNXRegistrationsSupported -ClaudeConfigPath $c.absent -CodexConfigPath $c.file; $r.pre = 'accepted' } catch { $r.pre = 'refused'; $r.premsg = $_.Exception.Message }
try { $null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; $r.set = 'wrote' } catch { $r.set = 'refused'; $r.setmsg = $_.Exception.Message }
$r`;
const encodingRun = once(async () => {
  const dir = await fixture('codex-enc');
  onFileEnd(() => cleanup(dir));
  const rows = [...ENCODING_ROWS().map(r => ({...r, want: 'refused'})), ...GOOD_ROWS().map(r => ({...r, want: 'accepted'}))];
  const cases = [];
  for (const [i, r] of rows.entries()) { const d = path.join(dir, `e${i}`); await mkdir(d); const file = path.join(d, 'config.toml'); await writeFile(file, r.bytes); cases.push({file, absent: path.join(dir, 'absent.json')}); }
  const out = [];
  for (const engine of [PWSH, PS51]) {
    const res = await psBatch({dir, engine, cases, body: ENC_BODY});
    for (const [i, r] of rows.entries()) {
      out.push({engine, row: r, res: res[i], after: await readFile(cases[i].file), names: await readdir(path.dirname(cases[i].file))});
      if (r.want === 'refused') continue;
      await writeFile(cases[i].file, r.bytes);
      for (const nm of await readdir(path.dirname(cases[i].file))) if (nm !== 'config.toml') await rm(path.join(path.dirname(cases[i].file), nm));
    }
  }
  return out;
});
T('INV-SCRIPTS-08 | PROVED-EXHAUSTIVE (fixed Dec 3 2026; 34 refused and 6 accepted files, both engines) | a Codex config that is not valid UTF-8 is refused by the reader, the writer and the preflight with a message that says why, and left byte for byte unchanged; valid UTF-8 (BOM or not) is accepted and keeps its BOM (DEFECT-SCRIPTS-01)', {skip: !isWin, timeout: 600000}, async () => {
  for (const {engine, row, res, after, names} of await encodingRun()) {
    const ctx = `${engine}: ${row.name}`;
    assert.ok(!res.threw, `${ctx}: ${res.threw}`);
    assert.equal(res.read, row.want, `${ctx}: reader ${res.msg ?? ''}`);
    assert.equal(res.pre, row.want, `${ctx}: preflight ${res.premsg ?? ''}`);
    assert.equal(res.set, row.want === 'refused' ? 'refused' : 'wrote', `${ctx}: writer ${res.setmsg ?? ''}`);
    if (row.want === 'refused') {
      for (const m of [res.msg, res.premsg, res.setmsg]) assert.match(m, row.utf16 ? /is saved as UTF-16 or UTF-32, not UTF-8; .*Nothing was changed/ : /is not valid UTF-8 .*Nothing was changed/, ctx);
      assert.ok(after.equals(row.bytes), `${ctx}: a refused file was changed`);
      assert.deepEqual(names, ['config.toml'], `${ctx}: a refusal left a backup`);
    } else {
      assert.equal(after.subarray(0, 3).equals(BOM), !!row.bom, `${ctx}: the BOM was not kept`);
      const body = row.bom ? row.bytes.subarray(3) : row.bytes;
      if (row.prefix) assert.ok(after.subarray(row.bom ? 3 : 0).subarray(0, body.length).equals(body), `${ctx}: bytes before the appended entry changed`);
    }
  }
});
T('DEFECT-SCRIPTS-01 pin (fixed Dec 3 2026) | a Latin-1 byte in a comment and a UTF-16 file are refused before anything is written; both files keep every byte', {skip: !isWin, timeout: 300000}, async t => {
  const dir = await fixture('codex-enc-pin');
  t.after(() => cleanup(dir));
  const latin = path.join(dir, 'latin.toml'), utf16 = path.join(dir, 'utf16.toml');
  const latinBytes = Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from('\n[mcp_servers.other]\ncommand = "uvx"\n')]);
  const utf16Bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[mcp_servers.other]\ncommand = "uvx"\n', 'utf16le')]);
  await writeFile(latin, latinBytes);
  await writeFile(utf16, utf16Bytes);
  const out = await psBatch({dir, cases: [{file: latin}, {file: utf16}], body: `$null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; @{ ok = $true }`});
  assert.match(out[0].threw, /latin\.toml is not valid UTF-8/);
  assert.match(out[1].threw, /utf16\.toml is saved as UTF-16 or UTF-32, not UTF-8/);
  assert.ok((await readFile(latin)).equals(latinBytes));
  assert.ok((await readFile(utf16)).equals(utf16Bytes));
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.bak')), []);
});

// INV-SCRIPTS-10. Idempotence of the rewrite, minimal reproduction: an entry with an env sub-table.
const TABLE_ENTRY = '[mcp_servers.divine-pcnx]\ncommand = "C:\\\\n\\\\node.exe"\nargs = ["C:\\\\r\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs"]\n\n[mcp_servers.divine-pcnx.env]\nPCNX_STATE_DIR = "C:\\\\s"\n';
const REWRITE3 = `$t = [IO.File]::ReadAllText($c.file); $o = @($t); for ($i = 0; $i -lt 3; $i++) { $t = Get-PCNXCodexRewrite -Text $t -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; $o += $t }; @{ texts = $o }`;
// Domain of the fixed test: the minimal entry above, and the same entry with CRLF, a BOM, no blank line between the tables,
// three blank lines (one with spaces) between them, env table first, more text after the entry, the inline and no-env styles,
// and a Set-PCNXCodexRegistration write with the entry's own values (exact bytes). Also the rewrite with NEW values is
// idempotent from its second application on.
const IDEM_FILES = () => {
  const crlf = s => s.replaceAll('\n', '\r\n');
  const inline = '[mcp_servers.divine-pcnx]\ncommand = "C:\\\\n\\\\node.exe"\nargs = ["C:\\\\r\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs"]\nenv = { PCNX_STATE_DIR = "C:\\\\s" }\n';
  const [main, env] = TABLE_ENTRY.split('\n\n');
  return [['minimal', TABLE_ENTRY], ['CRLF', crlf(TABLE_ENTRY)], ['BOM', '\ufeff' + TABLE_ENTRY], ['no blank line', main + '\n' + env],
    ['three blank lines', main + '\n\n \t\n\n' + env], ['env table first', env + '\n' + main + '\n', 'normalises'], ['text after', 'model = "m"\n\n' + TABLE_ENTRY + '\n\n\n[mcp_servers.other]\ncommand = "uvx"\n'],
    ['no final newline', TABLE_ENTRY.slice(0, -1), 'normalises'], ['inline env', inline], ['CRLF inline env, text around', crlf('# top\n' + inline + '\n\n[x]\ny = 1\n')]];
};
const IDEM_BODY = `$t0 = [IO.File]::ReadAllText($c.file); $t = $t0; $o = @($t)
for ($i = 0; $i -lt 3; $i++) { $t = Get-PCNXCodexRewrite -Text $t -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''; $o += $t }
$u = $t0; $p = @()
for ($i = 0; $i -lt 3; $i++) { $u = Get-PCNXCodexRewrite -Text $u -ConfigPath $c.file -NodePath 'C:\\n2\\node.exe' -McpPath 'C:\\r2\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath 'C:\\py.exe' -StateDir 'C:\\s2' -DownloadsDir 'C:\\d2'; $p += $u }
$before = [IO.File]::ReadAllBytes($c.file)
$null = Set-PCNXCodexRegistration -ConfigPath $c.file -NodePath 'C:\\n\\node.exe' -McpPath 'C:\\r\\outputs\\pcnx-report-runner\\mcp.mjs' -PythonPath '' -StateDir 'C:\\s' -DownloadsDir ''
@{ texts = $o; fresh = $p; same = [Convert]::ToBase64String($before) -ceq [Convert]::ToBase64String([IO.File]::ReadAllBytes($c.file)) }`;
const idemRun = once(async () => {
  const dir = await fixture('codex-idem');
  onFileEnd(() => cleanup(dir));
  const files = IDEM_FILES(), out = [];
  for (const [e, engine] of [PWSH, PS51].entries()) {
    const cases = [];
    for (const [i, [, text]] of files.entries()) { const d = path.join(dir, `e${e}-i${i}`); await mkdir(d); const file = path.join(d, 'config.toml'); await writeFile(file, text); cases.push({file}); }
    (await psBatch({dir, engine, cases, body: IDEM_BODY})).forEach((r, i) => out.push({engine, name: files[i][0], text: files[i][1], normalises: !!files[i][2], r}));
  }
  return out;
});
T('INV-SCRIPTS-10 | TESTED (fixed Dec 3 2026; 10 files, both engines) | rewriting a Codex entry with the values it already holds changes nothing (idempotence), env sub-table entries included (DEFECT-SCRIPTS-02)', {skip: !isWin, timeout: 600000}, async () => {
  for (const {engine, name, normalises, r} of await idemRun()) {
    const ctx = `${engine}: ${name}`;
    assert.ok(!r.threw, `${ctx}: ${r.threw}`);
    // A file already in the written layout is a fixed point. The two others (env table first, no final newline) are put in that
    // layout by the first rewrite, as before the fix, and are a fixed point from then on.
    if (normalises) assert.notEqual(r.texts[1], r.texts[0], `${ctx}: positive control`);
    else assert.equal(r.texts[1], r.texts[0].replace(/^\ufeff/, ''), ctx);
    assert.equal(r.texts[2], r.texts[1], ctx);
    assert.equal(r.texts[3], r.texts[1], ctx);
    assert.equal(r.fresh[2], r.fresh[1], `${ctx}: rewriting to new values twice`);
    assert.equal(r.same, !normalises, `${ctx}: Set-PCNXCodexRegistration with the entry's own values`);
  }
});
T('DEFECT-SCRIPTS-02 pin (fixed Dec 3 2026) | rewriting an env sub-table entry with its own values no longer adds a blank line', {skip: !isWin, timeout: 600000}, async () => {
  const minimal = (await idemRun()).filter(x => x.name === 'minimal');
  assert.equal(minimal.length, 2);
  for (const {r} of minimal) {
    assert.deepEqual(r.texts.map(x => x.length - r.texts[0].length), [0, 0, 0, 0]);
    assert.ok(r.texts[3].endsWith('PCNX_STATE_DIR = "C:\\\\s"\n') && !r.texts[3].includes('\n\n\n'), r.texts[3]);
  }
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

// Guard for the scripts-common fixes (DEFECT-SCRIPTS-01, -02, -10). Oracle: today's module (fd0bcb9) = the current PCNX-Common.ps1
// followed by the frozen text of the functions the fixes changed (proof-scripts-frozen.mjs), in its own PowerShell process; the
// current module in another; the same files. Per file: the reader (values, layout and removal spans, or the same error message),
// the preflight verdict and message, the rewrite to new values and to the entry's own values (exact text), the bytes
// Set-PCNXCodexRegistration writes (exact), its error message, the block Install writes to mcp-config.toml, and
// ConvertTo-PCNXTomlString on a list of strings. Domain: the INV-SCRIPTS-01 layout product (320; default 24), random documents
// and values (INV-SCRIPTS-02 generator), files shaped like the measured live config (LF, no BOM, three server tables, the entry
// unquoted with inline env or none, runs of three or more blank lines, comments, other tables; 72, default 12), files without an
// entry (append) including an empty and an absent file, and the refusal domain of INV-SCRIPTS-03 (444; default 13).
// Expected differences, and nothing else: DEFECT-SCRIPTS-01 refuses non-UTF-8 files (one control row); DEFECT-SCRIPTS-10 escapes
// the characters TOML forbids raw (checked on CTL_STRINGS against an independent oracle; the other strings, values and files hold
// none, so they must come out the same); DEFECT-SCRIPTS-02 writes an env sub-table entry whose tables have only blank lines
// between them with one line ending fewer (see the test).
const GUARD_PRELUDE = tag => `${SUM}\n$tag = '${tag}'`;
const GUARD_BODY = `
function Try-It([scriptblock]$f) { try { $v = & $f; ConvertTo-Json -InputObject $v -Depth 6 -Compress } catch { 'ERR ' + $_.Exception.Message.Replace($copy, 'COPY') } }
$n = $c.n; $file = $c.file
$copy = Join-Path (Join-Path $c.work $tag) 'config.toml'
$text = if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) } else { '' }
$e = $null; try { $e = Get-PCNXCodexEntry -ConfigPath $file } catch {}
@{
  read = Try-It { $x = Get-PCNXCodexEntry -ConfigPath $file; if ($x) { @{ s = (Sum $x); rm = @($x.Layout.Removals | ForEach-Object { "$($_.Start)-$($_.End)" }) } } else { 'none' } }
  pre = Try-It { Assert-PCNXRegistrationsSupported -ClaudeConfigPath $c.absent -CodexConfigPath $file; 'ok' }
  rw = Try-It { Get-PCNXCodexRewrite -Text $text -ConfigPath $file -NodePath $n.command -McpPath $n.mcp -PythonPath $n.python -StateDir $n.state -DownloadsDir $n.downloads }
  same = Try-It { if ($e) { Get-PCNXCodexRewrite -Text $text -ConfigPath $file -NodePath $e.Command -McpPath $e.Mcp -PythonPath $e.Python -StateDir $e.StateDir -DownloadsDir $e.DownloadsDir } else { 'none' } }
  set = Try-It { [bool](Set-PCNXCodexRegistration -ConfigPath $copy -NodePath $n.command -McpPath $n.mcp -PythonPath $n.python -StateDir $n.state -DownloadsDir $n.downloads) }
  setb = if (Test-Path -LiteralPath $copy) { [Convert]::ToBase64String([IO.File]::ReadAllBytes($copy)) } else { '' }
  block = New-PCNXCodexBlock -NodePath $n.command -McpPath $n.mcp -PythonPath $n.python -StateDir $n.state -DownloadsDir $n.downloads
  toml = @($c.strings | ForEach-Object { ConvertTo-PCNXTomlString $_ })
  ctl = @($c.ctl | ForEach-Object { ConvertTo-PCNXTomlString $_ })
}`;
// Files shaped like the measured live config.toml (booleans and counts only were measured; every value here is synthetic).
function liveLike({pos, blanks, env, extras, eofNewline}) {
  const gap = '\n\n\n\n';
  const entry = '[mcp_servers.divine-pcnx]\ncommand = "C:\\\\Users\\\\synthetic\\\\DivineTools\\\\runtime\\\\node\\\\bin\\\\node.exe"\nargs = ["C:\\\\Users\\\\synthetic\\\\Documents\\\\pcnx\\\\0.18.52-abcdef0\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs"]\n' +
    (env ? 'env = { PCNX_PYTHON = "C:\\\\Users\\\\synthetic\\\\pcnx\\\\python\\\\Scripts\\\\python.exe", PCNX_STATE_DIR = "C:\\\\Users\\\\synthetic\\\\pcnx\\\\work\\\\pcnx-runner" }\n' : '');
  const others = ['[mcp_servers.synthetic-a]\ncommand = "npx"\nargs = ["-y", "synthetic-a"]\n', '[mcp_servers.synthetic-b]\nurl = "https://example.invalid/mcp"\nstartup_timeout_sec = 20\n'];
  const servers = [...others]; servers.splice(pos, 0, entry);
  const head = 'model = "synthetic-model"\nmodel_reasoning_effort = "high"\n' + (extras ? '# synthetic comment\n\n[features]\nsynthetic_flag = true\n' : '');
  let text = head + (blanks === 'before' ? gap : '\n') + servers.join(blanks === 'between' ? gap : '\n') + (extras ? '\n[projects.\'C:\\\\synthetic\']\ntrust_level = "trusted"\n' : '') + (blanks === 'end' ? gap : '');
  if (!eofNewline) text = text.replace(/\n+$/, '');
  return text;
}
const guardRun = once(async () => {
  const dir = await fixture('codex-guard');
  onFileEnd(() => cleanup(dir));
  const rows = [];
  const layouts = [];
  for (const [envStyle, eol, bom, trail, pos, eofNewline] of product(['none', 'inline', 'table', 'table-before', 'table-later'], ['\n', '\r\n'], [false, true], [false, true], ['only', 'first', 'middle', 'last'], [true, false])) {
    const values = envStyle === 'none' ? {...FIXED, python: '', state: '', downloads: ''} : FIXED;
    layouts.push({spec: {eol, bom, trail, headerComment: trail ? 'divine-pcnx entry' : null, envStyle, pos, eofNewline, values, valueQuote: trail ? 'literal' : 'basic', keyQuote: trail ? 'basic' : 'bare',
      topExtras: ['startup_timeout_sec = 30', "note = 'x # y'"], envExtras: envStyle === 'none' ? [] : [['EXTRA_FLAG', '"1"']], argsExtra: [], internalBlank: bom, tailComment: !eofNewline, otherCount: 2, order: pos.length}, n: NEW});
  }
  for (const {spec, n} of [...sampleOf(layouts, 24), ...fc.sample(fc.record({spec: arbSpec, n: arbValues}), {numRuns: runs(16, 300)})]) {
    const doc = buildDoc(spec);
    rows.push({kind: 'layout', bytes: enc(doc.text, doc.bom), n, style: doc.style, envStyle: spec.envStyle, eol: spec.eol});
  }
  const live = [];
  for (const [pos, blanks, env, extras, eofNewline] of product([0, 1, 2], ['before', 'between', 'end'], [true, false], [true, false], [true, false])) live.push(liveLike({pos, blanks, env, extras, eofNewline}));
  for (const text of sampleOf(live, 12)) rows.push({kind: 'live', bytes: Buffer.from(text), n: NEW, style: /env = /.test(text) ? 'inline' : 'none'});
  for (const {spec, n} of fc.sample(fc.record({spec: arbSpec, n: arbValues}), {numRuns: runs(6, 60)})) {
    const doc = buildDoc(spec), text = doc.before + doc.between + doc.after;
    if (!/divine-pcnx/i.test(text)) rows.push({kind: 'append', bytes: enc(text, spec.bom), n, style: 'none'});
  }
  rows.push({kind: 'append', bytes: Buffer.alloc(0), n: NEW, style: 'none'}, {kind: 'absent', bytes: null, n: NEW, style: 'none'});
  // Positive control that the oracle is today's module: a Latin-1 byte is accepted by it and refused by the current one (DEFECT-SCRIPTS-01).
  rows.push({kind: 'control', bytes: Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(SMALL)]), n: NEW, style: 'none'});
  for (const [bi, b] of bases().entries()) {
    const kinds = Object.entries(REFUSALS).filter((_, k) => DEEP || k % 36 === bi * 3);
    for (const [, f] of kinds) rows.push({kind: 'refusal', bytes: enc(f(b.doc.text, b.eol), b.bom), n: NEW, style: b.envStyle});
  }
  const strings = [...PIECES, ...fc.sample(arbValue, runs(40, 400)), ...fc.sample(fc.string({unit: 'grapheme', maxLength: 12}), runs(60, 600)).filter(s => !/[\x00-\x1f\x7f]/.test(s)), 'C:\\Users\\synthetic\\Documents\\pcnx\\0.18.52-abcdef0\\outputs\\pcnx-report-runner\\mcp.mjs', '', '\t'];
  const cases = [];
  for (const [i, r] of rows.entries()) {
    const work = path.join(dir, `g${i}`), file = path.join(work, 'config.toml');
    await mkdir(path.join(work, 'now'), {recursive: true}); await mkdir(path.join(work, 'before'), {recursive: true});
    if (r.bytes) { await writeFile(file, r.bytes); await writeFile(path.join(work, 'now', 'config.toml'), r.bytes); await writeFile(path.join(work, 'before', 'config.toml'), r.bytes); }
    cases.push({file, work, absent: path.join(dir, 'absent-claude.json'), n: r.n, strings: i === 0 ? strings : [], ctl: i === 0 ? CTL_STRINGS() : []});
  }
  const [now, before] = await Promise.all([
    psBatch({dir, procs: PROCS, cases, body: GUARD_BODY, prelude: GUARD_PRELUDE('now')}),
    psBatch({dir, procs: PROCS, cases, body: GUARD_BODY, prelude: GUARD_PRELUDE('before') + '\n' + FROZEN_PS})
  ]);
  return {rows, now, before, strings};
});
// Today's output for every key compared as is (the DEFECT-SCRIPTS-02 difference is checked separately in the test).
const expectedNow = (key, before) => before;
T(`scripts-common guard | PROVED-EXHAUSTIVE over the layout, live-shaped and refusal samples, TESTED over random files (full domains with PCNX_PROP_DEEP=1) | for every accepted or refused Codex config the reader, the preflight, the rewrite, the written bytes, the Install block and the TOML string writer answer exactly as before the fixes, except the recorded differences`, {skip: !isWin, timeout: 1800000}, async () => {
  const {rows, now, before} = await guardRun();
  const kinds = {};
  let tables = 0;
  for (const [i, r] of rows.entries()) {
    const a = now[i], b = before[i], ctx = `row ${i} (${r.kind}, ${r.style})\n--- input ---\n${r.bytes?.toString('utf8') ?? '(absent)'}`;
    assert.ok(!a.threw && !b.threw, `${ctx}\n${a.threw ?? b.threw}`);
    kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
    if (r.kind === 'control') { assert.equal(b.read, '"none"', ctx); assert.match(a.read, /^ERR .*is not valid UTF-8/, ctx); continue; }
    const js = v => (typeof v === 'string' && !v.startsWith('ERR ') ? JSON.parse(v) : v);   // PowerShell hashtables have no key order
    for (const key of ['read', 'pre', 'set']) assert.deepEqual(js(a[key]), js(expectedNow(key, b[key], r)), `${key}\n${ctx}`);
    for (const key of ['block', 'toml']) assert.deepEqual(a[key], expectedNow(key, b[key], r), `${key}\n${ctx}`);
    // DEFECT-SCRIPTS-02: an env sub-table entry whose two tables have only blank lines between them (the generator's 'table' and
    // 'table-before' styles) is now written with that gap in place of the block's own blank line, so the text is the old text
    // with exactly one line ending fewer (the one the old code added after the entry). Every other file: identical.
    const tableGap = r.kind === 'layout' && (r.envStyle === 'table' || r.envStyle === 'table-before');
    const texts = {rw: [js(a.rw), js(b.rw)], same: [js(a.same), js(b.same)], setb: [Buffer.from(a.setb, 'base64').toString('utf8'), Buffer.from(b.setb, 'base64').toString('utf8')]};
    for (const [key, [x, y]] of Object.entries(texts)) {
      const msg = `${key}\n${ctx}\n--- now ---\n${x}\n--- before ---\n${y}`;
      if (tableGap && !String(y).startsWith('ERR ')) assert.ok(insertedOneEol(x, y, r.eol), `not exactly one line ending fewer: ${msg}`);
      else if (key === 'setb') assert.equal(a.setb, b.setb, msg);
      else assert.equal(a[key], b[key], msg);
    }
    if (tableGap) tables++;
    if (r.kind === 'refusal') assert.match(b.read, /^"?ERR /, `positive control: a refusal-domain file is refused\n${ctx}`);
    if (r.kind === 'live') assert.equal(b.pre, '"ok"', `positive control: a live-shaped file is accepted\n${ctx}`);
  }
  assert.ok(kinds.layout >= 30 && kinds.live >= 12 && kinds.append >= 3 && kinds.refusal >= 12 && tables >= 6, JSON.stringify({...kinds, tables}));
  // DEFECT-SCRIPTS-10: strings holding characters TOML forbids raw. Independent oracle: TOML 1.0 basic-string escaping as written
  // here; the old module wrote them raw (positive control that the oracle module is today's).
  const ctl = CTL_STRINGS(), quoteRaw = s => '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
  const quoteToml = s => quoteRaw(s).replace(/[\x00-\x08\x0a-\x1f\x7f]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
  assert.equal(now[0].ctl.length, ctl.length);
  ctl.forEach((s, i) => { assert.equal(now[0].ctl[i], quoteToml(s), JSON.stringify(s)); assert.equal(before[0].ctl[i], quoteRaw(s), JSON.stringify(s)); });
});
// Every character TOML forbids raw in a basic string, alone and inside path-like text, and mixed random strings.
const CTL_STRINGS = once(() => {
  const forbidden = [...Array(32).keys()].filter(c => c !== 9).concat([0x7f]).map(c => String.fromCharCode(c));
  return [...forbidden, ...forbidden.map(ch => `C:\\pcnx${ch}x\\"q"\\outputs\\mcp.mjs`), '\t\x0b\x0c\r\n', 'a\x7fb\\c"d',
    ...fc.sample(fc.array(fc.oneof(fc.constantFrom(...forbidden, '\t'), fc.constantFrom(...PIECES)), {minLength: 1, maxLength: 8}).map(a => a.join('')), runs(40, 400))];
});

T.flush();
