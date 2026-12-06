// Bug-history property tests, area SURFACE: pure helpers (paths.mjs, mcp-common.mjs project, mcp-server.mjs resolveToolset,
// claude-config.mjs, worklists.mjs coverWindow/columnMap and the authorizations-ending / drafts-aging rules).
// Node only; in-memory stores and temporary folders. Invented data only.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fc} from './prop.mjs';
import {isFullyQualifiedWindows, isFullyQualified, envPath} from './paths.mjs';
import {project} from './mcp-common.mjs';
import {resolveToolset} from './mcp-server.mjs';
import {setServer, setServerFile, validateEntry} from './claude-config.mjs';
import {coverWindow, columnMap, worklist, draftColumns, problemListColumns} from './worklists.mjs';
import {addDays, addBusinessDays} from './worklist-rules.mjs';
import {withStore, seed, mdyOf} from './prop-surface-support.mjs';

const roots = [];
after(() => Promise.all(roots.map(d => rm(d, {recursive: true, force: true}))));
const win = process.platform === 'win32';
// Store-backed properties use fewer runs at the default settings; deep runs set PCNX_PROP_RUNS.
const RUNS_DB = Number(process.env.PCNX_PROP_RUNS ?? 120);

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-162. The bug: node's path.win32.isAbsolute accepts root-relative (\x, /x) values, and drive-relative (C:x) values
// resolve against the current directory of that drive. Generators build each class of value by construction (not with the
// code's own regexes): root-relative, drive-relative and relative values are never fully qualified, and envPath refuses each
// with INVALID_CONFIG naming the variable; drive-absolute, UNC (\\server\share) and device (\\?\x) values are accepted and
// returned unchanged; unset and empty give undefined; non-strings are never qualified. The bare device prefix (\\?\ followed
// only by separators) resolves against the current drive and is refused (DEFECT-STORE-04, Dec 3 2026).
// Catalog correction: the code's UNC rule needs two BACKslashes (paths.mjs:6); //server/share is refused (fail-closed).
const segChar = fc.constantFrom('a', 'b', 'Z', '0', '.', ' ', '-', '$', ':', '?', '~');
const seg = fc.string({unit: segChar, minLength: 1, maxLength: 6});
const tail = fc.string({unit: fc.constantFrom('a', 'b', '.', ' ', '\\', '/', ':', '?', 'c'), maxLength: 10});
const sep = fc.constantFrom('\\', '/');
const letter = fc.constantFrom(...'ACDZacdz');
const noLeadSep = tail.filter(t => !/^[\\/]/.test(t));
const unqualified = fc.oneof(
  fc.tuple(sep, noLeadSep).map(([s, t]) => s + t),                                   // root-relative \x or /x
  fc.tuple(letter, noLeadSep).map(([l, t]) => `${l}:${t}`),                         // drive-relative C:x, C:
  fc.tuple(seg, tail).map(([a, t]) => a + t).filter(t => !/^[A-Za-z]:/.test(t) && !/^[\\/]/.test(t)), // relative
  fc.constantFrom('\\x', '/x', 'C:', 'C:x', 'x\\y', '.\\x', '..\\x', '//srv/share', '/\\srv\\share', '\\/srv/share'));
const qualified = fc.oneof(
  fc.tuple(letter, sep, tail).map(([l, s, t]) => `${l}:${s}${t}`),                       // C:\x
  fc.tuple(seg.filter(x => x !== '?'), sep, seg, tail).map(([a, s, b, t]) => `\\\\${a}${s}${b}${t}`), // \\server\share
  tail.filter(t => !/^[\\/]*$/.test(t)).map(t => `\\\\?\\${t}`)); // \\?\x; not the bare prefix (refused since DEFECT-STORE-04, Dec 3 2026)
test('B-DOC-162 | only drive-absolute, UNC and device values are fully qualified; root-relative, drive-relative and relative values are refused by envPath with INVALID_CONFIG naming the variable', () => {
  const name = 'PCNX_SYNTHETIC_DIR';
  // The examples include every value paths.test.mjs lists (its accepted, refused and envPath lists).
  const refusedExamples = ['\\\\?\\', '\\\\?\\\\', '\\\\?\\/', '\\x', '/x','C:x', 'C:', 'rel', 'C:foo', 'c:relative\\x', '\\foo', '\\pcnx\\python.exe', '/foo', '/pcnx/python.exe', '\\\\server', '\\\\server\\', 'foo\\bar', 'foo/bar', './x', '..\\x', ' C:\\x', 'ab:\\x', 'rel\\x', 'rel/x', '\\rel', '/pcnx/x', 'rel\\state', 'C:state'];
  const acceptedExamples = ['C:\\x', '\\\\srv\\share', '\\\\?\\C:\\x', 'C:\\runtime\\node.exe', 'c:/runtime/node.exe', 'D:\\pcnx-releases\\0.15.0', 'Z:\\', '\\\\server\\share\\pcnx', '\\\\server\\share', '\\\\?\\C:\\pcnx', '\\\\?\\UNC\\server\\share\\pcnx', 'C:\\pcnx\\x'];
  fc.assert(fc.property(unqualified, s => {
    assert.equal(isFullyQualifiedWindows(s), false, JSON.stringify(s));
    if (win) {
      assert.equal(isFullyQualified(s), false);
      assert.throws(() => envPath(name, {[name]: s}), e => e.code === 'INVALID_CONFIG' && e.message.includes(name) && e.message.includes('fully qualified'));
    }
  }), {examples: refusedExamples.map(x => [x])});
  fc.assert(fc.property(qualified, s => {
    assert.equal(isFullyQualifiedWindows(s), true, JSON.stringify(s));
    if (win) { assert.equal(isFullyQualified(s), true); assert.equal(envPath(name, {[name]: s}), s); }
  }), {examples: acceptedExamples.map(x => [x])});
  fc.assert(fc.property(fc.oneof(fc.anything().filter(x => typeof x !== 'string'), fc.constantFrom(Buffer.from('C:\\x'), ['C:\\x'])), x => { assert.equal(isFullyQualifiedWindows(x), false); assert.equal(isFullyQualified(x), false); }));
  assert.equal(envPath(name, {}), undefined);
  assert.equal(envPath(name, {[name]: ''}), undefined);
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-152. A misspelled field name silently produced empty rows. For every row array R (rows may be null, arrays or
// objects, keys from a small pool so names collide) and field list F (with repeats and unknown names): each projected row has
// exactly the keys of F that the row owns, in F's order, with the same values; fields_not_found lists, in F's order, every
// name no row owns, and is absent when there is none; empty rows or no F return the data unchanged.
// Catalog correction: fields_not_found is not de-duplicated (a repeated unknown name is listed twice; cosmetic).
const KEYS = ['Patient ID', 'Program', 'Status', 'Date', 'x', 'constructor', 'toString'];
const pRow = fc.oneof({weight: 8, arbitrary: fc.dictionary(fc.constantFrom(...KEYS), fc.jsonValue({maxDepth: 1}), {maxKeys: 5})}, {weight: 1, arbitrary: fc.constantFrom(null, 7, 'text')});
test('B-DOC-152 | projection keeps exactly the requested keys each row owns and names every requested field that matches no row', () => {
  fc.assert(fc.property(fc.array(pRow, {maxLength: 6}), fc.option(fc.array(fc.constantFrom(...KEYS, 'Patient Id', 'Statsu'), {minLength: 1, maxLength: 6}), {nil: undefined}), (rows, fields) => {
    const data = {state: 'complete', rows: structuredClone(rows), extra: 1};
    const out = project(data, fields);
    if (!fields || rows.length === 0) { assert.equal(out, data); return; }
    const owns = (r, k) => r !== null && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, k);
    assert.equal(out.extra, 1); assert.equal(out.state, 'complete');
    assert.equal(out.rows.length, rows.length);
    rows.forEach((r, i) => {
      const want = [...new Set(fields.filter(k => owns(r, k)))];
      assert.deepEqual(Object.keys(out.rows[i]), want);
      for (const k of want) assert.deepEqual(out.rows[i][k], r[k]);
    });
    const missing = fields.filter(k => !rows.some(r => owns(r, k)));
    if (missing.length) assert.deepEqual(out.fields_not_found, missing); else assert.equal('fields_not_found' in out, false);
  }), {examples: [[[{'Patient ID': '000999', Program: 'Cedar Alpha'}], ['Patient Id']]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-161. A mistyped PCNX_TOOLSET could silently select a toolset. For every string t: compact when t trimmed and
// lower-cased is '' or 'compact'; otherwise an error. Dec 5 2026: the legacy surface was removed in 0.19.0, so 'legacy' (trimmed,
// any case) is now refused too, with its own message saying it was removed and to unset the variable or use "compact".
// Catalog correction: the code trims and folds case on purpose (mcp-server.mjs:13; mcp-compact-surface.test.mjs accepts ' Legacy ').
const near = fc.oneof(fc.constantFrom('compact', 'legacy', 'COMPACT', ' Legacy ', 'compac', 'legacy2', 'full', 'compact\n', '\u00a0legacy', 'legacy,compact', 'l', 'legacy_v1', 'ćompact'),
  fc.tuple(fc.constantFrom('compact', 'legacy'), fc.string({unit: fc.constantFrom(' ', '\t', 'x', 'C', '-', '\n'), maxLength: 3}), fc.string({unit: fc.constantFrom(' ', '\t', 'x', 'C', '-'), maxLength: 3}))
    .map(([w, a, b]) => a + w.split('').map((c, i) => i % 2 ? c.toUpperCase() : c).join('') + b), fc.string({maxLength: 10}));
test('B-DOC-161 | PCNX_TOOLSET selects compact only for blank or "compact" (trimmed, any case); "legacy" is refused as removed in 0.19.0 and every other value is refused', () => {
  const saved = process.env.PCNX_TOOLSET;
  try {
    delete process.env.PCNX_TOOLSET;
    assert.equal(resolveToolset(undefined), 'compact');
    fc.assert(fc.property(near, t => {
      const n = t.trim().toLowerCase();
      if (n === '' || n === 'compact') assert.equal(resolveToolset(t), 'compact');
      else if (n === 'legacy') assert.throws(() => resolveToolset(t), /^Error: PCNX_TOOLSET=legacy is no longer available: the legacy tool set was removed in 0.19.0. Unset PCNX_TOOLSET or set it to "compact".$/, JSON.stringify(t));
      else assert.throws(() => resolveToolset(t), /^Error: PCNX_TOOLSET must be "compact" or unset.$/, JSON.stringify(t));
    }), {examples: [['full'], ['compac'], [' Legacy ']]});
  } finally { if (saved === undefined) delete process.env.PCNX_TOOLSET; else process.env.PCNX_TOOLSET = saved; }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-089. Editing the Claude Code config. (1) setServer changes only mcpServers['divine-pcnx']: every other key keeps its
// value and position (mcpServers is appended when absent, divine-pcnx appended inside it when absent), and it is idempotent.
// (2) validateEntry accepts exactly the entries an independent predicate accepts (type stdio, non-empty string command, args
// strings only, env absent or a string map). (3) A UTF-8 BOM at the start of the file gives the same result as no BOM.
// Order and byte preservation of the written file are INV-SURFACE-06/07 (proof-surface-config); not repeated here.
const cfgKey = fc.constantFrom('theme', 'numStartups', 'projects', 'mcpServers', 'z', 'a', '10', '2');
const cfg = fc.dictionary(cfgKey, fc.jsonValue({maxDepth: 2}), {maxKeys: 6}).filter(d => d.mcpServers === undefined || (d.mcpServers && typeof d.mcpServers === 'object' && !Array.isArray(d.mcpServers)));
const srvs = fc.dictionary(fc.constantFrom('divine-pcnx', 'other', 'zeta', '1'), fc.jsonValue({maxDepth: 1}), {maxKeys: 3});
const entryArb = fc.record({
  type: fc.oneof({weight: 4, arbitrary: fc.constant('stdio')}, {weight: 1, arbitrary: fc.constantFrom('sse', 'http', '', undefined, 1)}),
  command: fc.oneof({weight: 4, arbitrary: fc.constant('C:\\synthetic\\node.exe')}, {weight: 1, arbitrary: fc.constantFrom('', undefined, 0, null, ['x'])}),
  args: fc.oneof({weight: 4, arbitrary: fc.array(fc.string({maxLength: 5}), {maxLength: 3})}, {weight: 1, arbitrary: fc.constantFrom(undefined, 'x', [1], ['a', null], {})}),
  env: fc.oneof({weight: 3, arbitrary: fc.constant(undefined)}, {weight: 3, arbitrary: fc.dictionary(fc.constantFrom('PCNX_TOOLSET', 'A'), fc.string({maxLength: 4}))}, {weight: 1, arbitrary: fc.constantFrom(null, [], {A: 1}, 'x', {A: null})}),
}, {requiredKeys: []});
const validRef = e => e.type === 'stdio' && typeof e.command === 'string' && e.command.length > 0 && Array.isArray(e.args) && e.args.every(a => typeof a === 'string')
  && (e.env === undefined || (e.env !== null && typeof e.env === 'object' && !Array.isArray(e.env) && Object.values(e.env).every(v => typeof v === 'string')));
const goodEntry = {type: 'stdio', command: 'C:\\synthetic\\node.exe', args: ['C:\\synthetic\\mcp.mjs'], env: {PCNX_TOOLSET: 'compact'}};
test('B-DOC-089 | setServer touches only the divine-pcnx entry and is idempotent; validateEntry accepts exactly the well-formed stdio entries; a leading BOM changes nothing', async () => {
  fc.assert(fc.property(cfg, fc.option(srvs, {nil: undefined}), (base, mcp) => {
    const before = structuredClone(mcp === undefined ? base : {...base, mcpServers: mcp});
    const out = setServer(structuredClone(before), goodEntry);
    const keys = Object.keys(before);
    assert.deepEqual(Object.keys(out), keys.includes('mcpServers') ? keys : [...keys, 'mcpServers']);
    for (const k of keys) if (k !== 'mcpServers') assert.deepEqual(out[k], before[k]);
    const inner = Object.keys(before.mcpServers ?? {});
    assert.deepEqual(Object.keys(out.mcpServers), inner.includes('divine-pcnx') ? inner : [...inner, 'divine-pcnx']);
    for (const k of inner) if (k !== 'divine-pcnx') assert.deepEqual(out.mcpServers[k], before.mcpServers[k]);
    assert.deepEqual(out.mcpServers['divine-pcnx'], goodEntry);
    assert.deepEqual(setServer(structuredClone(out), goodEntry), out);
  }));
  // The refusal names the first field that is wrong, checked in the order type, command, args, env.
  const firstWrong = e => e.type !== 'stdio' ? /stdio/ : !(typeof e.command === 'string' && e.command) ? /command/ : !(Array.isArray(e.args) && e.args.every(a => typeof a === 'string')) ? /args/ : /env/;
  fc.assert(fc.property(entryArb, e => {
    let ok = true; try { assert.equal(validateEntry(e), e); } catch (err) { if (err.code === 'ERR_ASSERTION') throw err; ok = false; assert.match(err.message, firstWrong(e)); }
    assert.equal(ok, validRef(e), JSON.stringify(e));
  }), {examples: [[goodEntry], [{type: 'stdio', command: 'x', args: []}], [{type: 'stdio', command: 'x', args: [1]}], [{...goodEntry, type: 'http'}], [{...goodEntry, args: 'x'}], [{...goodEntry, env: {A: 1}}], [{...goodEntry, command: ''}]]});
  for (const x of [null, [], 'x', 3]) assert.throws(() => validateEntry(x));
  // A non-object root or a non-object mcpServers is refused, never replaced.
  fc.assert(fc.property(cfg, fc.oneof(fc.constant(null), fc.array(fc.jsonValue({maxDepth: 1}), {maxLength: 2}), fc.string({maxLength: 3}), fc.integer(), fc.boolean()), (base, bad) => {
    assert.throws(() => setServer({...base, mcpServers: bad}, goodEntry), /mcpServers must be an object/);
    assert.throws(() => setServer(bad, goodEntry), /root must be an object/);
  }));
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-prop-surface-cfg-')); roots.push(dir);
  let i = 0;
  await fc.assert(fc.asyncProperty(cfg, fc.boolean(), async (doc, pretty) => {
    const text = pretty ? JSON.stringify(doc, null, 2) + '\n' : JSON.stringify(doc);
    const a = path.join(dir, `a${i}.json`), b = path.join(dir, `b${i++}.json`);
    await writeFile(a, text); await writeFile(b, '\uFEFF' + text);
    await setServerFile(a, goodEntry); await setServerFile(b, goodEntry);
    assert.equal(await readFile(b, 'utf8'), await readFile(a, 'utf8'));
  }), {numRuns: Math.min(2000, Number(process.env.PCNX_PROP_RUNS ?? 40))});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-276 (part 1). coverWindow combines the newest ALL-sites windows and reports gaps. For every list of snapshots (some
// site-limited, some with unreadable dates) and target [from,to]: the gaps are disjoint, ordered, inside the target and
// covered by no chosen window; every target day is either in a gap or in a chosen window; only ALL-sites, dated windows are
// chosen, in list order, each one shrinking the gaps; at most max are chosen, and when fewer were chosen every remaining
// ALL-sites window adds nothing.
const D0 = '2026-09-01';
const dayN = n => addDays(D0, n);
const win2 = fc.tuple(fc.integer({min: 0, max: 60}), fc.integer({min: 0, max: 20})).map(([a, l]) => [dayN(a), dayN(a + l)]);
const batchArb = fc.record({w: win2, all: fc.boolean(), bad: fc.integer({min: 0, max: 9})}).map(({w, all, bad}, i) => ({id: 'b' + i, filters: {start_date: bad === 0 ? '9/1/2026' : w[0], end_date: bad === 1 ? '' : w[1], programs: all ? ['ALL'] : ['Cedar Alpha']}}));
const inside = (d, [a, z]) => a <= d && d <= z;
test('B-DOC-276 | coverWindow chooses the newest ALL-sites windows that shrink the gaps, and the reported gaps are exactly the target days no chosen window covers', () => {
  fc.assert(fc.property(fc.array(batchArb, {maxLength: 10}).map(l => l.map((b, i) => ({...b, id: 'b' + i}))), win2, fc.integer({min: 1, max: 8}), (list, [from, to], max) => {
    const {chosen, gaps} = coverWindow(list, from, to, max);
    const ymdOk = b => /^\d{4}-\d{2}-\d{2}$/.test(b.filters.start_date) && /^\d{4}-\d{2}-\d{2}$/.test(b.filters.end_date);
    const usable = b => b.filters.programs.length === 1 && b.filters.programs[0] === 'ALL' && ymdOk(b);
    assert.ok(chosen.length <= max);
    let last = -1;
    for (const b of chosen) { assert.ok(usable(b), b.id); const at = list.indexOf(b); assert.ok(at > last); last = at; }
    for (let k = 0; k < gaps.length; k++) { assert.ok(gaps[k][0] <= gaps[k][1] && from <= gaps[k][0] && gaps[k][1] <= to); if (k) assert.ok(gaps[k - 1][1] < gaps[k][0]); }
    const cw = b => [b.filters.start_date, b.filters.end_date];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const inGap = gaps.some(g => inside(d, g)), covered = chosen.some(b => inside(d, cw(b)));
      assert.notEqual(inGap, covered, `${d}: gap ${inGap}, covered ${covered}`);
    }
    // Each chosen window covers some day the earlier chosen ones did not.
    chosen.forEach((b, k) => { let adds = false; for (let d = from; d <= to && !adds; d = addDays(d, 1)) adds = inside(d, cw(b)) && !chosen.slice(0, k).some(c => inside(d, cw(c))); assert.ok(adds, `${b.id} added nothing`); });
    if (chosen.length < max) for (const b of list.filter(usable)) for (const g of gaps) assert.ok(cw(b)[1] < g[0] || cw(b)[0] > g[1], `${b.id} would cover a reported gap`);
  }), {examples: [[[{id: 'new', filters: {start_date: '2026-11-01', end_date: '2026-11-10', programs: ['ALL']}}, {id: 'dup', filters: {start_date: '2026-11-02', end_date: '2026-11-09', programs: ['ALL']}}, {id: 'site', filters: {start_date: '2026-10-01', end_date: '2026-10-31', programs: ['Site A']}}, {id: 'old', filters: {start_date: '2026-10-05', end_date: '2026-10-31', programs: ['ALL']}}], ['2026-10-01', '2026-11-10'], 8]]});
});

// B-DOC-276 (part 2). columnMap: for every header list and alias spec, each key maps to the first alias (in alias order) that
// has an exact header, or else a header equal to it ignoring case, spaces and punctuation (the first such header in column
// order); a key with no such header maps to null and is listed in missing. Note: two headers that differ only in case or
// punctuation are not reported as ambiguous; the first one in column order is used (no PCNX export has such pairs).
const squashRef = s => [...String(s).toLowerCase()].filter(c => /[a-z0-9]/.test(c)).join('');
const variant = fc.tuple(fc.constantFrom(...Object.values(draftColumns).flat(), ...Object.values(problemListColumns).flat(), 'Other Column'), fc.constantFrom('same', 'upper', 'lower', 'snake', 'spaced'))
  .map(([a, how]) => how === 'same' ? a : how === 'upper' ? a.toUpperCase() : how === 'lower' ? a.toLowerCase() : how === 'snake' ? a.replace(/\W+/g, '_') : ` ${a} `);
test('B-DOC-276 | columnMap picks, per key, the first alias with an exact header or else a case-, space- and punctuation-insensitive header, and never guesses beyond that', () => {
  fc.assert(fc.property(fc.array(variant, {maxLength: 12}), fc.constantFrom(draftColumns, problemListColumns), (columns, spec) => {
    const {map, missing} = columnMap(columns, spec);
    for (const [k, aliases] of Object.entries(spec)) {
      let want = null;
      for (const a of aliases) { want = columns.find(c => c === a) ?? columns.find(c => squashRef(c) === squashRef(a)) ?? null; if (want !== null) break; }
      assert.equal(map[k], want, k);
      assert.equal(missing.includes(k), want === null);
    }
  }), {examples: [[['patient name (id)', 'FORM STATUS', 'Note_Date'], draftColumns], [['Next Review'], problemListColumns]]});
});

// B-DOC-276 (part 3). authorizations-ending replacement detection. For every saved authorization set and as_of: a row is
// listed iff its status is in the filter (default Approved), its end date is in [as_of, as_of + days], and no other row of the
// same patient with a filtered status at the same program or the same level of care (trimmed, case-insensitive, non-blank) is
// later (later end date; when undated, later begin date; when both undated, later request date).
const POOLA = ['000999', '0999', '000998'];
const authRow = fc.record({patid: fc.constantFrom(...POOLA), Program: fc.constantFrom('Cedar Alpha', 'cedar alpha ', 'Birch Beta', ''), 'Request Status': fc.constantFrom('Approved', 'Approved', 'Denied', 'Pending'), 'Authorization Level Of Care': fc.constantFrom('ASAM 1.0', 'asam 1.0', 'RBH', ''), 'Auth No.': fc.constantFrom('', 'A1', 'A2'),
  'Begin Date': fc.oneof(fc.integer({min: -60, max: 40}).map(i => mdyOf(addDays('2026-11-10', i))), fc.constant('')), 'End Date': fc.oneof({weight: 5, arbitrary: fc.integer({min: -10, max: 45}).map(i => mdyOf(addDays('2026-11-10', i)))}, {weight: 1, arbitrary: fc.constantFrom('', '2/30/2026')}),
  'Request Date / Time': fc.oneof(fc.integer({min: -60, max: 40}).map(i => mdyOf(addDays('2026-11-10', i))), fc.constant(''))}).map(r => ({...r}));
const iso = s => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s ?? ''); if (!m) return null; const d = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; return new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d ? d : null; };
const eq = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const nonblank = x => String(x ?? '').trim() !== '';
test('B-DOC-276 | authorizations-ending lists an ending authorization iff no later same-patient authorization with a selected status shares its program or its level of care', () => {
  fc.assert(fc.property(fc.array(authRow, {maxLength: 12}), fc.integer({min: 0, max: 40}), (rows, days) => withStore(s => {
    seed(s, 'a', 'authorization-status', rows, {filters: {start_date: '2026-01-01', end_date: '2026-12-31'}});
    const as_of = '2026-11-10', to = addDays(as_of, days);
    const q = worklist(s, {list: 'authorizations-ending', as_of, days, limit: 500});
    const x = rows.map((r, i) => ({i, patid: r.patid, program: r.Program, loc: r['Authorization Level Of Care'], status: r['Request Status'], begin: iso(r['Begin Date']), end: iso(r['End Date']), request: iso(r['Request Date / Time'])}));
    const later = (o, c) => o.end ? o.end > c.end : o.begin ? o.begin > (c.begin ?? '') : !!(o.request && c.request && o.request > c.request);
    const listed = x.filter(c => c.status === 'Approved' && c.end && c.end >= as_of && c.end <= to
      && !x.some(o => o !== c && o.patid === c.patid && o.status === 'Approved' && ((nonblank(c.program) && eq(o.program, c.program)) || (nonblank(c.loc) && eq(o.loc, c.loc))) && later(o, c)));
    const want = [...new Set(listed.map(c => JSON.stringify([c.patid, c.program, c.loc, c.end])))].sort();
    const got = (q.items ?? []).map(it => JSON.stringify([it.patid, it.program, it.level_of_care, it.end_date])).sort();
    assert.deepEqual(got, want);
    assert.equal(q.counts?.replaced_rows ?? 0, x.filter(c => c.status === 'Approved' && c.end && c.end >= as_of && c.end <= to).length - listed.length);
  })), {numRuns: RUNS_DB});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-275. drafts-aging used a flat day count instead of the SAPC progress-note rule. With rules on (the default when days
// is not given), a Progress Note draft dated by its Note Date is listed iff as_of is after its completion deadline: 3 business
// days after the service date (Monday-Friday, service date = day 0), or 1 calendar day for a Crisis note; every other dated
// draft is listed iff it is more than 7 days old. Every listed item names the rule that listed it.
// The calendar helpers themselves are INV-SURFACE-03/04/05 (proof-surface-dates); not repeated here.
const draftRow = fc.record({patid: fc.constantFrom('000999', '000998'), Program: fc.constantFrom('Cedar Alpha'), Form: fc.constantFrom('Progress Note', 'progress  note (group)', 'Problem List', 'Discharge Summary'),
  'Form Status': fc.constantFrom('Draft', 'Routed for Approval'), 'Note Type': fc.constantFrom('Crisis', 'crisis intervention', 'Individual', ''), 'Note Date': fc.oneof({weight: 6, arbitrary: fc.integer({min: 0, max: 20}).map(i => mdyOf(addDays('2026-11-20', -i)))}, {weight: 1, arbitrary: fc.constant('')}),
  'Data Entry Date': fc.integer({min: 0, max: 20}).map(i => mdyOf(addDays('2026-11-20', -i)))}).map(r => ({...r}));
test('B-DOC-275 | drafts-aging lists a progress-note draft exactly when it is past its SAPC completion deadline (3 business days, crisis 1 calendar day) and names that rule', () => {
  fc.assert(fc.property(fc.array(draftRow, {maxLength: 10}), fc.integer({min: 0, max: 10}).map(i => addDays('2026-11-20', -i)), (rows, as_of) => withStore(s => {
    seed(s, 'd', 'documents-in-draft', rows, {filters: {start_date: '2026-01-01', end_date: '2026-12-31'}});
    const q = worklist(s, {list: 'drafts-aging', as_of, limit: 500});
    const want = [];
    rows.forEach((r, i) => {
      const nd = iso(r['Note Date']), date = nd ?? iso(r['Data Entry Date']);
      const note = !!nd && /progress\s*note/i.test(r.Form), crisis = note && /^crisis\b/i.test(r['Note Type'].trim());
      const deadline = note ? (crisis ? addDays(date, 1) : addBusinessDays(date, 3)) : null;
      const age = Math.round((Date.parse(as_of) - Date.parse(date)) / 864e5);
      if (note ? as_of > deadline : age > 7) want.push([i + 1, note ? (crisis ? 'sapc-crisis-note-1-calendar-day' : 'sapc-progress-note-3-business-days') : 'days']);
    });
    const got = (q.items ?? []).map(it => [it.source_row_number, it.listed_by?.rule]).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(got, want);
  })), {numRuns: RUNS_DB, examples: [[[{patid: '000999', Program: 'Cedar Alpha', Form: 'Progress Note', 'Form Status': 'Draft', 'Note Type': 'Individual', 'Note Date': '11/13/2026', 'Data Entry Date': '11/13/2026'}], '2026-11-18']]});
});
