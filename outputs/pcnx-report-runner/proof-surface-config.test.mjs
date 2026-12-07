// Invariant proofs, area SURFACE: claude-config.mjs (the MCP registration editor). Temporary folders only; never the real
// Claude configuration file.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, readdir, rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fc} from './prop.mjs';
import {setServerFile, setServer, validateEntry} from './claude-config.mjs';

const roots = [];
after(() => Promise.all(roots.map(d => rm(d, {recursive: true, force: true}))));
const fresh = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-proof-surface-cfg-')); roots.push(d); return d; };
const entry = {type: 'stdio', command: 'C:\\synthetic\\node.exe', args: ['C:\\synthetic\\mcp.mjs'], env: {PCNX_TOOLSET: 'compact'}};
const others = async (dir, file) => (await readdir(dir)).filter(n => n !== path.basename(file));
const canonical = x => JSON.stringify(x, null, 2) + '\n';

// JSON values that survive JSON.parse(JSON.stringify(x)) exactly: what Claude Code itself writes.
const jsonDoc = fc.dictionary(fc.string({minLength: 1, maxLength: 8}).filter(k => k !== 'mcpServers' && k !== '__proto__'), fc.jsonValue({maxDepth: 3}), {maxKeys: 6});
const servers = fc.dictionary(fc.string({minLength: 1, maxLength: 8}).filter(k => k !== '__proto__'), fc.jsonValue({maxDepth: 2}), {maxKeys: 4});

// INV-SURFACE-06. Argument (claude-config.mjs:198-222): the file is read once per attempt, parsed, one key is assigned
// (setServer, :173-179), and the whole document is re-serialised with JSON.stringify(doc, null, 2) + '\n'. JSON.stringify
// keeps insertion order of string keys, and parse∘stringify is the identity on finite JSON values whose numbers are exactly
// representable doubles. So for a file already in that canonical form (the form Claude Code writes), every other entry is
// byte-for-byte unchanged and the only text that differs is the divine-pcnx entry. Cross-check: fast-check documents.
test('INV-SURFACE-06 | PROVED-BY-ARGUMENT | on a canonically formatted configuration, setting the registration changes only the divine-pcnx entry; every other entry and the key order stay byte for byte', async () => {
  const dir = await fresh();
  let i = 0;
  await fc.assert(fc.asyncProperty(jsonDoc, fc.option(servers, {nil: undefined}), fc.boolean(), async (doc, mcp, withOld) => {
    const before = {...doc, ...(mcp !== undefined ? {mcpServers: {...mcp, ...(withOld ? {'divine-pcnx': {old: true}} : {})}} : {})};
    const file = path.join(dir, `c${i++}.json`);
    await writeFile(file, canonical(before));
    const {backup} = await setServerFile(file, entry);
    const out = await readFile(file, 'utf8');
    const expected = structuredClone(before); setServer(expected, entry);
    assert.equal(out, canonical(expected));
    // Every other entry: same text when the divine-pcnx entry is put back to what it was.
    const back = JSON.parse(out);
    if (withOld && mcp !== undefined) back.mcpServers['divine-pcnx'] = {old: true}; else if (mcp !== undefined) delete back.mcpServers['divine-pcnx']; else delete back.mcpServers;
    assert.equal(canonical(back), canonical(before));
    assert.equal(await readFile(backup, 'utf8'), canonical(before));
  }), {numRuns: 60});
});

// INV-SURFACE-07. COUNTEREXAMPLE (DEFECT-SURFACE-01). The registration editor does not keep other entries byte for byte, and does
// not refuse a file it cannot represent exactly: JSON.parse silently keeps the last of duplicate keys, rounds integers beyond
// 2^53, turns 1e400 into Infinity (written back as null) and drops formatting. claude-config.mjs:201 and :218.
const lossy = [
  ['integer beyond 2^53', '{\n  "numStartups": 12345678901234567890\n}\n'],
  ['duplicate key', '{\n  "theme": "dark",\n  "theme": "light"\n}\n'],
  ['overflowing number', '{\n  "limit": 1e400\n}\n'],
];
test('INV-SURFACE-07 | TESTED | editing the registration keeps every other entry byte for byte, or refuses the file (DEFECT-SURFACE-01 = DEFECT-SCRIPTS-08, fixed Dec 3 2026)', async () => {
  const dir = await fresh();
  for (const [name, text] of lossy) {
    const file = path.join(dir, name.replace(/\W/g, '_') + '.json');
    await writeFile(file, text);
    let refused = false;
    try { await setServerFile(file, entry); } catch { refused = true; }
    const out = await readFile(file, 'utf8');
    const kept = text.trim().slice(1, -1).trim(); // the original members, verbatim
    assert.ok(refused || out.includes(kept), `${name}: other entries changed and the file was not refused`);
  }
});
test('DEFECT-SURFACE-01 pinned (fixed Dec 3 2026, = DEFECT-SCRIPTS-08): a file whose other entries would change is refused before anything is written', async () => {
  const dir = await fresh();
  const got = {};
  for (const [name, text] of lossy) {
    const sub = path.join(dir, name.replace(/\W/g, '_')), file = path.join(sub, 'claude.json');
    await mkdir(sub); await writeFile(file, text);
    await assert.rejects(setServerFile(file, entry), e => { got[name] = e.message.slice(e.message.indexOf('(') + 1, e.message.indexOf(')')); return e.message.startsWith(`${file} was not changed: `); });
    assert.equal(await readFile(file, 'utf8'), text);
    assert.deepEqual(await readdir(sub), ['claude.json']);
  }
  assert.deepEqual(got, {
    'integer beyond 2^53': 'the number 12345678901234567890 would be written as 12345678901234567000',
    'duplicate key': 'the key "theme" appears more than once in one object',
    'overflowing number': 'the number 1e400 would be written as null',
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// DEFECT-SURFACE-01 = DEFECT-SCRIPTS-08 (fixed Dec 3 2026). Oracle: the bytes the editor wrote before Dec 3 2026 (frozen copy
// below) and an independent token comparison: the old rewrite keeps every other entry exactly when the file's JSON tokens
// (strings by value, numbers by exact decimal value with the sign of zero, keys in text order, duplicates included) equal the
// tokens of the rewritten text. Files always hold the entry being set (same value), so any token difference is another entry.
const SERVER = 'divine-pcnx';
const oldWrite = (buf, e) => {
  const doc = JSON.parse(buf.toString('utf8').replace(/^\ufeff/, ''));
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Claude config root must be an object.');
  if (doc.mcpServers === undefined) doc.mcpServers = {};
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) throw new Error('mcpServers must be an object.');
  doc.mcpServers[SERVER] = e; return JSON.stringify(doc, null, 2) + '\n';
};
const oldRefusal = bytes => { try { oldWrite(bytes, entry); return null; } catch (e) { return e.message; } };
const exactDecimal = s => {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s), frac = m[3] || '';
  let d = (m[2] + frac).replace(/^0+/, ''), e = parseInt(m[4] || '0', 10) - frac.length;
  if (d === '') return m[1] + '0';
  while (d.endsWith('0')) { d = d.slice(0, -1); e++; }
  return `${m[1]}${d}E${e}`;
};
const TOKEN = /[ \t\r\n]*("(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]|true|false|null)/y;
const tokens = text => { const out = []; TOKEN.lastIndex = 0; let m; while ((m = TOKEN.exec(text))) { const t = m[1]; out.push(t[0] === '"' ? 's' + JSON.stringify(JSON.parse(t)) : /^[-\d]/.test(t) ? 'n' + exactDecimal(t) : t); } return out.join(' '); };
const keptByOldRewrite = bytes => tokens(bytes.toString('utf8').replace(/^\ufeff/, '')) === tokens(oldWrite(bytes, entry));

// Hand-edit-shaped JSON text: JSON whitespace of every kind between tokens, number spellings that are exact (1.0, 1E2, 0.10,
// 100e-2, 0e10) and not (beyond 2^53, -0, overflow, underflow, too many digits), keys that are integer-like or repeated,
// '__proto__', escapes, Windows paths, and a nested mcpServers / divine-pcnx that is not the top-level one.
const W = fc.constantFrom('', '', ' ', '  ', '\n', '\r\n', '\t', '\n    ');
const exactNumber = fc.oneof(fc.integer({min: -1e12, max: 1e12}).map(String), fc.double({noNaN: true, noDefaultInfinity: true}).filter(d => !Object.is(d, -0)).map(String),
  fc.constantFrom('0', '1.0', '1E2', '1e+2', '0.10', '100e-2', '-1.50', '0e10', '9007199254740991', '9007199254740992', '1e21', '5e-324', '1.7976931348623157e308', '0.1', '1765000000000', '12.345678'));
const lossyNumber = fc.constantFrom('12345678901234567890', '9007199254740993', '-0', '-0.0', '-0e3', '1e400', '-1e400', '1e-400', '0.10000000000000000000000001', '1.7976931348623159e308', '2e-324', '123456789012345678901234567890');
const keyText = fc.oneof({weight: 4, arbitrary: fc.string({maxLength: 6})}, {weight: 1, arbitrary: fc.constantFrom('0', '1', '2', '10', '01', '-1', '1.5', ' 1', '4294967294', '4294967295', '__proto__', 'theme', SERVER, 'mcpServers', 'C:\\p')});
const stringText = fc.oneof(fc.string({maxLength: 10}).map(s => JSON.stringify(s)), fc.constantFrom('"\\u0041"', '"a\\/b"', '"\\ud800"', '"C:\\\\Users\\\\x"', '"tab\\there"', '""'));
const textArb = lossy => fc.letrec(tie => ({
  value: fc.oneof({depthSize: 'small'}, tie('leaf'), tie('arr'), tie('obj')),
  leaf: fc.oneof({weight: 3, arbitrary: exactNumber}, {weight: lossy ? 1 : 0, arbitrary: lossyNumber}, {weight: 3, arbitrary: stringText}, {weight: 1, arbitrary: fc.constantFrom('true', 'false', 'null')}),
  arr: fc.tuple(fc.array(fc.tuple(W, tie('value'), W), {maxLength: 4}), W).map(([items, w]) => '[' + (items.length ? items.map(x => x.join('')).join(',') : w) + ']'),
  obj: fc.tuple(fc.array(fc.tuple(W, keyText, W, W, tie('value'), W), {maxLength: 4}), W).map(([ms, w]) => '{' + (ms.length ? ms.map(([a, k, b, c, v, d]) => a + JSON.stringify(k) + b + ':' + c + v + d).join(',') : w) + '}'),
})).value;
const member = (lossy, keyOk = () => true) => fc.tuple(W, keyText.filter(k => keyOk(k) && (lossy || k !== 'mcpServers')), W, W, textArb(lossy), W).map(([a, k, b, c, v, d]) => a + JSON.stringify(k) + b + ':' + c + v + d);
const entryText = fc.constantFrom(JSON.stringify(entry), JSON.stringify(entry, null, 2), JSON.stringify(entry, null, '\t'));
// A whole file: random members, one top-level mcpServers holding random servers plus the entry being set, optional BOM and
// trailing whitespace. lossy=false never uses a lossy number and never repeats mcpServers (keys can still repeat or be integer-like).
const fileArb = lossy => fc.record({
  top: fc.array(member(lossy), {maxLength: 5}), at: fc.nat(), servers: fc.array(member(lossy, k => k !== SERVER), {maxLength: 3}), sat: fc.nat(),
  e: entryText, w: fc.tuple(W, W, W, W), bom: fc.boolean(), tail: fc.constantFrom('', '\n', '\r\n', ' \n'),
}).map(({top, at, servers, sat, e, w, bom, tail}) => {
  const s = [...servers]; s.splice(sat % (s.length + 1), 0, `${w[0]}"${SERVER}"${w[1]}:${w[2]}${e}${w[3]}`);
  const t = [...top]; t.splice(at % (t.length + 1), 0, `${w[3]}"mcpServers":${w[0]}{${s.join(',')}}${w[1]}`);
  return Buffer.from((bom ? '\ufeff' : '') + '{' + t.join(',') + '}' + tail, 'utf8');
});
// The form the real file has (measured Dec 3 2026): JSON.stringify(value, null, 2), LF, no BOM, no trailing newline.
const realShapeArb = fc.record({doc: jsonDoc, servers, project: fc.dictionary(fc.string({minLength: 1, maxLength: 6}), fc.jsonValue({maxDepth: 3}), {maxKeys: 5}), n: fc.integer({min: 0, max: 1e13})})
  .map(({doc, servers: mcp, project, n}) => Buffer.from(JSON.stringify({numStartups: n, ...doc, projects: {'C:\\Users\\synthetic\\repo': {...project, lastCost: 0.5, lastAPIDuration: 12345}}, mcpServers: {...mcp, [SERVER]: entry}}, null, 2)));

const tryWrite = async (dir, bytes, n) => {
  const sub = path.join(dir, `f${n}`), file = path.join(sub, 'claude.json');
  await mkdir(sub); await writeFile(file, bytes);
  let error = null, res = null;
  try { res = await setServerFile(file, entry); } catch (e) { error = e; }
  return {sub, file, error, res, after: await readFile(file), names: (await readdir(sub)).sort()};
};
// GUARD (passes before and after the fix): every file the old rewrite keeps exactly is still written, with exactly the bytes it
// was written with before, and its backup holds the old bytes. Domain: hand-edit-shaped texts without lossy numbers, and the
// real file's shape.
test('INV-SURFACE-07 guard | TESTED | for every file whose other entries the old rewrite kept, set writes exactly the old bytes and an exact backup (DEFECT-SURFACE-01 / DEFECT-SCRIPTS-08)', async () => {
  const dir = await fresh();
  let n = 0, exact = 0;
  await fc.assert(fc.asyncProperty(fc.oneof(fileArb(false), realShapeArb, fileArb(true)), async bytes => {
    const was = oldRefusal(bytes);
    if (was !== null) { const r = await tryWrite(dir, bytes, n++); assert.equal(r.error?.message, was); assert.ok(r.after.equals(bytes)); return; }
    if (!keptByOldRewrite(bytes)) return;
    exact++;
    const r = await tryWrite(dir, bytes, n++);
    assert.equal(r.error, null, r.error?.message);
    assert.equal(r.after.toString('utf8'), oldWrite(bytes, entry));
    assert.ok((await readFile(r.res.backup)).equals(bytes));
    assert.equal(r.names.length, 2);
  }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 600)});
  assert.ok(exact > 200, `exact files ${exact}`);
});
test('INV-SURFACE-07b | TESTED | set refuses a file exactly when the old rewrite would change another entry, and then writes nothing: no backup, no temporary file (DEFECT-SURFACE-01 = DEFECT-SCRIPTS-08, fixed Dec 3 2026)', async () => {
  const dir = await fresh();
  let n = 0, refused = 0;
  await fc.assert(fc.asyncProperty(fc.oneof(fileArb(true), fileArb(false)), async bytes => {
    const was = oldRefusal(bytes), r = await tryWrite(dir, bytes, n++);
    if (was !== null) { assert.equal(r.error?.message, was); return; } // refused before Dec 3 too, with the same message
    const kept = keptByOldRewrite(bytes);
    assert.equal(r.error === null, kept, `${bytes.toString('utf8')} -> ${r.error?.message}`);
    if (!kept) { refused++; assert.ok(r.after.equals(bytes)); assert.deepEqual(r.names, ['claude.json']); assert.match(r.error.message, / was not changed: it cannot be rewritten without altering another entry \(/); }
  }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 600)});
  assert.ok(refused > 50, `refused ${refused}`);
  // Bytes that are not UTF-8 would be replaced by U+FFFD: refused. A byte order mark alone is not a change.
  const bad = Buffer.concat([Buffer.from('{"a":"x'), Buffer.from([0xff, 0xfe]), Buffer.from('","mcpServers":{}}')]), r = await tryWrite(dir, bad, n++);
  assert.match(r.error.message, /\(it is not valid UTF-8\)/); assert.ok(r.after.equals(bad)); assert.deepEqual(r.names, ['claude.json']);
  assert.equal((await tryWrite(dir, Buffer.from('\ufeff{"a":1}'), n++)).error, null);
});
test('INV-SURFACE-07c | TESTED | the command line: a refused file exits 1 with the reason on stderr and nothing on stdout; an ordinary file prints the same JSON line as before (DEFECT-SURFACE-01 = DEFECT-SCRIPTS-08, fixed Dec 3 2026)', async () => {
  const dir = await fresh(), script = fileURLToPath(new URL('./claude-config.mjs', import.meta.url));
  const run = file => spawnSync(process.execPath, [script, 'set', file], {input: JSON.stringify(entry), encoding: 'utf8', timeout: 60000});
  const lossyFile = path.join(dir, 'lossy', 'claude.json'); await mkdir(path.dirname(lossyFile)); await writeFile(lossyFile, lossy[0][1]);
  const a = run(lossyFile);
  assert.equal(a.status, 1); assert.equal(a.stdout, '');
  assert.equal(a.stderr, `${lossyFile} was not changed: it cannot be rewritten without altering another entry (the number 12345678901234567890 would be written as 12345678901234567000). Correct that entry by hand, or let Claude Code rewrite the file, and retry.\n`);
  assert.equal(await readFile(lossyFile, 'utf8'), lossy[0][1]); assert.deepEqual(await readdir(path.dirname(lossyFile)), ['claude.json']);
  const okFile = path.join(dir, 'ok', 'claude.json'); await mkdir(path.dirname(okFile)); await writeFile(okFile, JSON.stringify({numStartups: 3, mcpServers: {}}, null, 2));
  const b = run(okFile), out = JSON.parse(b.stdout);
  assert.equal(b.status, 0, b.stderr); assert.equal(b.stderr, '');
  assert.deepEqual(Object.keys(out), ['file', 'backup', 'server']); assert.equal(out.file, okFile); assert.equal(out.server, SERVER); assert.match(path.basename(out.backup), /^claude\.json\.bak-\d{8}T\d{9}Z$/);
  assert.equal(await readFile(okFile, 'utf8'), canonical({numStartups: 3, mcpServers: {[SERVER]: entry}}));
});

// INV-SURFACE-08. Domain: every number c = 0..6 of concurrent writes that land between the read and the re-check (the
// beforeReplace hook, claude-config.mjs:203-209), MAX_ATTEMPTS = 5. Each attempt has exactly two outcomes (changed, unchanged),
// so the explored sequences are all of them.
test('INV-SURFACE-08 | PROVED-BOUNDED | a concurrent writer is never overwritten: the change is re-applied on top of its bytes, or after 5 changed attempts nothing is written, no backup is made and no temporary file is left', async () => {
  for (let c = 0; c <= 6; c++) {
    const dir = await fresh(), file = path.join(dir, 'claude.json');
    await writeFile(file, canonical({first: 1}));
    let k = 0;
    const hook = async () => { if (k < c) { k++; await writeFile(file, canonical({first: 1, writer: k})); } };
    let error = null;
    try { await setServerFile(file, entry, {beforeReplace: hook}); } catch (e) { error = e; }
    const out = JSON.parse(await readFile(file, 'utf8')), rest = await others(dir, file);
    if (c < 5) {
      assert.equal(error, null, `c=${c}`);
      assert.deepEqual(out, {first: 1, ...(c ? {writer: c} : {}), mcpServers: {'divine-pcnx': entry}});
      assert.equal(rest.length, 1, 'exactly one backup');
      assert.deepEqual(JSON.parse(await readFile(path.join(dir, rest[0]), 'utf8')), {first: 1, ...(c ? {writer: c} : {})});
    } else {
      assert.match(error?.message ?? '', /kept changing/, `c=${c}`);
      assert.deepEqual(out, {first: 1, writer: 5}, 'the concurrent writer\'s bytes stay');
      assert.deepEqual(rest, [], 'no backup or temporary file');
    }
  }
});

// INV-SURFACE-09. Refusal: anything JSON.parse rejects, a non-object root and a non-object mcpServers leave the file exactly as it
// was, with no backup and no temporary file (the parse and setServer run before any write, claude-config.mjs:201-202).
test('INV-SURFACE-09 | TESTED | a file that is not a JSON object with an object mcpServers is refused and left byte for byte, with no backup or temporary file', async () => {
  const dir = await fresh();
  const bad = ['', ' ', '{', '{"a":1,}', '// comment\n{}', '[]', '"text"', 'null', '3', '{"mcpServers":[]}', '{"mcpServers":null}', '{"mcpServers":"x"}', '\uFEFF{', '{"a":1}garbage'];
  const truncations = fc.tuple(jsonDoc, fc.nat()).map(([d, n]) => { const t = canonical(d); return t.slice(0, n % t.length); }).filter(t => { try { JSON.parse(t.replace(/^\uFEFF/, '')); return false; } catch { return true; } });
  let i = 0;
  const check = async text => {
    const sub = path.join(dir, `r${i++}`); await (await import('node:fs/promises')).mkdir(sub);
    const file = path.join(sub, 'claude.json');
    await writeFile(file, text);
    await assert.rejects(setServerFile(file, entry));
    assert.equal(await readFile(file, 'utf8'), text);
    assert.deepEqual(await others(sub, file), []);
  };
  for (const t of bad) await check(t);
  await fc.assert(fc.asyncProperty(truncations, check), {numRuns: 60});
  // The entry itself is validated before the CLI writes anything.
  for (const e of [null, [], {}, {type: 'sse', command: 'x', args: []}, {type: 'stdio', command: '', args: []}, {type: 'stdio', command: 'x', args: [1]}, {type: 'stdio', command: 'x', args: [], env: {A: 1}}, {type: 'stdio', command: 'x', args: [], env: []}])
    assert.throws(() => validateEntry(e));
  assert.equal(validateEntry(entry), entry);
});
