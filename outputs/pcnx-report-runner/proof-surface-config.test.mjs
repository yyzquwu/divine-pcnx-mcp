// Invariant proofs, area SURFACE: claude-config.mjs (the MCP registration editor). Temporary folders only; never the real
// Claude configuration file.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, readdir, rm} from 'node:fs/promises';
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
test('INV-SURFACE-07 | COUNTEREXAMPLE | editing the registration keeps every other entry byte for byte, or refuses the file', {todo: 'DEFECT-SURFACE-01'}, async () => {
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
test('DEFECT-SURFACE-01 pinned: current behaviour loses or rewrites other entries without refusing', async () => {
  const dir = await fresh();
  const got = {};
  for (const [name, text] of lossy) {
    const file = path.join(dir, name.replace(/\W/g, '_') + '.json');
    await writeFile(file, text);
    await setServerFile(file, entry);
    const doc = JSON.parse(await readFile(file, 'utf8'));
    delete doc.mcpServers; got[name] = doc;
  }
  assert.deepEqual(got, {
    'integer beyond 2^53': {numStartups: 12345678901234567000},
    'duplicate key': {theme: 'light'},
    'overflowing number': {limit: null},
  });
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
