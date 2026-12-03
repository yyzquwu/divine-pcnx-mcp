// Invariants of the Claude Code registration: claude-config.mjs (node-only, the writer used by Set-PCNXClaudeRegistration and
// Restore-PCNXRegistrations) and the PowerShell readers in PCNX-Common.ps1 (Get-PCNXClaudeEntry, Find-PCNXClaudeEntries).
// Every file is temporary; the real ~/.claude.json is never read or written.
import test, {describe, after} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fc} from './prop.mjs';
import {setServer, setServerFile, validateEntry} from './claude-config.mjs';
import {isWin, fixture, cleanup, psBatch, PWSH, PS51, mcpOf, DEEP, runs, sampleOf, domainNote, once, onFileEnd, concurrentSuite, PROCS} from './proof-scripts-support.mjs';
const T = concurrentSuite('proof-scripts-claude', test, describe, after);

const SERVER = 'divine-pcnx';
// JSON values that survive JSON.parse(JSON.stringify(x)) exactly (no -0, no unsafe integers, no integer-like keys).
const safeKey = fc.string({maxLength: 8}).filter(k => !/^(0|[1-9]\d*)$/.test(k) && k !== '__proto__');
const leaf = fc.oneof(fc.string({maxLength: 12}), fc.boolean(), fc.constant(null), fc.integer({min: -1e9, max: 1e9}), fc.double({noNaN: true, noDefaultInfinity: true}).filter(d => !Object.is(d, -0)));
const value = fc.letrec(tie => ({v: fc.oneof({depthSize: 'small'}, leaf, fc.array(tie('v'), {maxLength: 4}), fc.dictionary(safeKey, tie('v'), {maxKeys: 4}))})).v;
const doc = fc.record({top: fc.dictionary(safeKey, value, {maxKeys: 5}), servers: fc.option(fc.dictionary(safeKey.filter(k => k !== SERVER), value, {maxKeys: 4})), hadEntry: fc.boolean()})
  .map(({top, servers, hadEntry}) => { const d = {...top}; if (servers) { d.mcpServers = {...servers}; if (hadEntry) d.mcpServers[SERVER] = {type: 'stdio', command: 'old', args: []}; } return d; });
const entry = fc.record({type: fc.constant('stdio'), command: fc.string({minLength: 1, maxLength: 20}), args: fc.array(fc.string({maxLength: 20}), {maxLength: 3}), env: fc.dictionary(fc.string({minLength: 1, maxLength: 12}), fc.string({maxLength: 20}), {maxKeys: 4})});
const withoutEntry = d => { const c = structuredClone(d); if (c.mcpServers) delete c.mcpServers[SERVER]; return c; };

// INV-SCRIPTS-28. Argument: setServer (claude-config.mjs:25-31) assigns exactly one property, doc.mcpServers['divine-pcnx'],
// creating mcpServers only when it is undefined; it reads no other key. Object key order is insertion order for non-integer
// keys, so every other key keeps its place. Cross-check with fast-check.
T('INV-SCRIPTS-28 | PROVED-BY-ARGUMENT | setServer changes only mcpServers["divine-pcnx"]: every other key, value and key order is unchanged', () => {
  fc.assert(fc.property(doc, entry, (d, e) => {
    const before = JSON.stringify(withoutEntry(d)), keys = JSON.stringify(Object.keys(d));
    const out = setServer(structuredClone(d), e);
    assert.deepEqual(out.mcpServers[SERVER], e);
    const rest = withoutEntry(out);
    if (!d.mcpServers) { assert.deepEqual(rest.mcpServers, {}); delete rest.mcpServers; }
    assert.equal(JSON.stringify(rest), before);
    assert.equal(JSON.stringify(Object.keys(out).filter(k => d.mcpServers || k !== 'mcpServers')), keys);
  }));
});

// INV-SCRIPTS-29. validateEntry accepts exactly the stdio entries Claude Code can run: type "stdio", a non-empty string command,
// an array of strings as args, and env (when present) a plain object of strings.
T('INV-SCRIPTS-29 | TESTED | validateEntry accepts exactly the well-formed stdio entries', () => {
  const anyVal = fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.constant(undefined), fc.array(fc.oneof(fc.string(), fc.integer())), fc.dictionary(fc.string(), fc.oneof(fc.string(), fc.integer())));
  fc.assert(fc.property(fc.record({type: fc.oneof(fc.constant('stdio'), anyVal), command: anyVal, args: anyVal, env: anyVal}, {requiredKeys: []}), e => {
    const ok = e.type === 'stdio' && typeof e.command === 'string' && e.command.length > 0 && Array.isArray(e.args) && e.args.every(a => typeof a === 'string') &&
      (e.env === undefined || (e.env !== null && typeof e.env === 'object' && !Array.isArray(e.env) && Object.values(e.env).every(v => typeof v === 'string')));
    let accepted = true; try { validateEntry(e); } catch { accepted = false; }
    assert.equal(accepted, ok, JSON.stringify(e));
  }));
});

// INV-SCRIPTS-30. setServerFile on a real file: the backup holds the exact previous bytes, no temporary file remains, and the
// new file parses to the old document with only the entry changed (for JSON that survives a parse / stringify round trip).
T('INV-SCRIPTS-30 | TESTED | setServerFile keeps an exact backup, leaves no temporary file, and the written file differs from the old one only in the entry', async t => {
  const dir = await fixture('claude-file');
  t.after(() => cleanup(dir));
  let n = 0;
  await fc.assert(fc.asyncProperty(doc, entry, fc.boolean(), fc.constantFrom('  ', '\t', ''), async (d, e, bom, indent) => {
    const file = path.join(dir, `c${n++}.json`), bytes = Buffer.from((bom ? '\ufeff' : '') + JSON.stringify(d, null, indent));
    await writeFile(file, bytes);
    const {backup} = await setServerFile(file, e);
    assert.ok((await readFile(backup)).equals(bytes));
    const out = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(out.mcpServers[SERVER], JSON.parse(JSON.stringify(e)));
    const rest = withoutEntry(out), was = JSON.parse(JSON.stringify(withoutEntry(d)));
    if (!d.mcpServers) delete rest.mcpServers;
    assert.deepEqual(rest, was);
  }), {numRuns: Math.min(5000, Number(process.env.PCNX_PROP_RUNS ?? 200))});
  assert.deepEqual((await readdir(dir)).filter(f => f.endsWith('.tmp')), []);
});

// INV-SCRIPTS-31. The same, for any JSON a hand edit can produce. Counterexample: numbers and keys that JavaScript does not
// keep (integers beyond 2^53, -0, 1e400, integer-like keys reordered) change outside the entry. Claude Code is a JavaScript
// program and rewrites this file the same way, so only hand-edited content can be affected.
const LOSSY = '{"big": 12345678901234567890, "neg0": -0, "huge": 1e400, "b": 1, "2": 2, "mcpServers": {}}';
T('INV-SCRIPTS-31 | COUNTEREXAMPLE | setServerFile changes nothing outside the entry for any valid JSON file', {todo: 'DEFECT-SCRIPTS-08'}, async t => {
  const dir = await fixture('claude-lossy');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'claude.json');
  await writeFile(file, LOSSY);
  await setServerFile(file, {type: 'stdio', command: 'C:\\n\\node.exe', args: []});
  const after = await readFile(file, 'utf8');
  for (const lit of ['12345678901234567890', '-0', '1e400']) assert.ok(after.includes(lit), `${lit} was rewritten`);
});
T('DEFECT-SCRIPTS-08 pin | a hand-edited big integer, -0 and 1e400 are rewritten and integer-like keys move first', async t => {
  const dir = await fixture('claude-lossy-pin');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'claude.json');
  await writeFile(file, LOSSY);
  await setServerFile(file, {type: 'stdio', command: 'C:\\n\\node.exe', args: []});
  const out = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(out.big, 12345678901234567000);
  assert.equal(out.huge, null);
  assert.deepEqual(Object.keys(out).slice(0, 2), ['2', 'big']);
});

// INV-SCRIPTS-32. The PowerShell readers must see the entry Claude Code runs under the exact (case-sensitive) name.
// Domain: mcpServers holding, at top level or in a project, a server named divine-pcnx, Divine-PCNX, DIVINE-PCNX, divine-pcnx
// plus a case variant, or none; both engines. Claude Code keys are case-sensitive JavaScript property names.
const VARIANTS = {exact: ['divine-pcnx'], title: ['Divine-PCNX'], upper: ['DIVINE-PCNX'], both: ['divine-pcnx', 'Divine-PCNX'], none: ['other']};
const READ = `try { $e = Get-PCNXClaudeEntry -ConfigPath $c.f; $l = New-Object System.Collections.ArrayList; Find-PCNXClaudeEntries (Read-PCNXClaudeConfig $c.f) $l; @{ top = [bool]$e; found = $l.Count } } catch { @{ err = $_.Exception.Message } }`;
const variantRuns = {};
const readVariants = (t, engine) => (variantRuns[engine] ??= readVariantsRun(engine));
async function readVariantsRun(engine) {
  const dir = await fixture('claude-case');
  onFileEnd(() => cleanup(dir));
  const e = {type: 'stdio', command: process.execPath, args: [mcpOf(path.join(dir, 'r'))], env: {}};
  const cases = [];
  for (const [label, names] of Object.entries(VARIANTS)) for (const where of ['top', 'project']) {
    const servers = Object.fromEntries(names.map(nm => [nm, e])), f = path.join(dir, `${label}-${where}.json`);
    await writeFile(f, JSON.stringify(where === 'top' ? {mcpServers: servers} : {projects: {'C:\\p': {mcpServers: servers}}}));
    cases.push({f, label, where, exact: names.includes('divine-pcnx')});
  }
  return {cases, out: await psBatch({dir, engine, cases, body: READ})};
}
T('INV-SCRIPTS-32 | COUNTEREXAMPLE | the PowerShell readers report a divine-pcnx registration exactly when Claude Code has a server named divine-pcnx', {todo: 'DEFECT-SCRIPTS-09'}, async t => {
  if (!isWin) return;
  for (const engine of [PWSH, PS51]) {
    const {cases, out} = await readVariants(t, engine);
    out.forEach((r, i) => { const c = cases[i]; assert.ok(!r.err, `${c.label}/${c.where}: ${r.err}`); assert.equal(c.where === 'top' ? r.top : r.found > 0, c.exact, `${engine} ${c.label}/${c.where}`); });
  }
});
T('DEFECT-SCRIPTS-09 pin | a server named Divine-PCNX is read as the divine-pcnx registration (both engines), and a file holding both spellings cannot be read at all', {skip: !isWin, timeout: 300000}, async t => {
  for (const engine of [PWSH, PS51]) {
    const {cases, out} = await readVariants(t, engine);
    const get = (label, where) => out[cases.findIndex(c => c.label === label && c.where === where)];
    assert.equal(get('title', 'top').top, true, engine);
    assert.equal(get('upper', 'project').found, 1, engine);
    assert.ok(get('both', 'top').err, `${engine}: ${JSON.stringify(get('both', 'top'))}`);
  }
});

T.flush();
