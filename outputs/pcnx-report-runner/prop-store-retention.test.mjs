// Bug properties for retention (retention.mjs) and path qualification (paths.mjs). Real temporary trees with junctions and
// file symlinks; invented content only. Nothing outside the test's own temporary folder is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {mkdir, writeFile, readFile, symlink, readdir, access} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Store, key} from './store.mjs';
import {runRetention, parseArgs, checkCliPaths, defaultDownloads} from './retention.mjs';
import {isFullyQualifiedWindows, isFullyQualified, envPath} from './paths.mjs';
import {fc, subsets} from './prop.mjs';
import {tempDir} from './prop-store-support.mjs';

const B = '\\';
const exists = p => access(p).then(() => true, () => false);
const NOW = Date.parse('2026-12-01T12:00:00.000Z'), OLD = '2026-09-01T00:00:00.000Z';
const sha = b => createHash('sha256').update(b).digest('hex');

// ------------------------------------------------------------------ B-DOC-229 links never lead retention outside its trees
// Domain (exhaustive): every subset of six documented link positions (64 trees):
//   ub-junction       private/update-backups is a junction to an outside folder of backups
//   link-in-backup    a real update-backups entry contains a junction to an outside folder
//   private-junction  the state's private folder is a junction to an outside folder (database and backups live there)
//   dl-junction       the downloads root is a junction to an outside folder holding a published, old, hash-matching export
//   dl-entry-link     a published raw file is a file symlink to an outside file with the recorded bytes
//   sidecar-link      a deletable raw file's JSON sidecar is a file symlink to an outside file
// Each tree also holds a plain published old export and plain backups, which must be removed (the run did work), with
// --keep-backups 0 so every backup is a deletion candidate. Checked: every outside ("victim") file still exists with its bytes.
const POSITIONS = ['ub-junction', 'link-in-backup', 'private-junction', 'dl-junction', 'dl-entry-link', 'sidecar-link'];
test('B-DOC-229 | for every combination of links at the documented positions, retention --apply leaves every file outside the state and downloads trees byte-identical, while still removing what it should', async t => {
  const root = await tempDir(t, 'pcnx-prop-store-ret-');
  let n = 0, checked = 0;
  for (const on of subsets(POSITIONS)) {
    const has = p => on.includes(p), c = path.join(root, `c${n++}`), victim = path.join(c, 'victim'), state = path.join(c, 'state'), dlReal = path.join(c, 'dl'), raw = path.join(state, 'raw');
    const victims = [];
    const plant = async (dir, name, text) => { await mkdir(dir, {recursive: true}); const f = path.join(dir, name); await writeFile(f, text); victims.push([f, text]); return f; };
    await mkdir(raw, {recursive: true}); await mkdir(dlReal, {recursive: true});
    // private (real or a junction to an outside folder)
    const privTarget = has('private-junction') ? path.join(victim, 'private') : path.join(state, 'private');
    await mkdir(privTarget, {recursive: true});
    if (has('private-junction')) await symlink(privTarget, path.join(state, 'private'), 'junction');
    const s = new Store(path.join(state, 'private', 'reports.sqlite'));
    const ub = path.join(privTarget, 'update-backups');
    if (has('ub-junction')) { const vb = path.join(victim, 'backups'); await plant(path.join(vb, 'b0'), 'f.txt', 'victim backup 0'); await plant(path.join(vb, 'b1'), 'f.txt', 'victim backup 1'); await symlink(vb, ub, 'junction'); }
    else {
      await mkdir(path.join(ub, 'plain0'), {recursive: true}); await writeFile(path.join(ub, 'plain0', 'f.txt'), 'plain');
      if (has('link-in-backup')) { const vb = path.join(victim, 'inner'); await plant(vb, 'keep.txt', 'victim inner'); await mkdir(path.join(ub, 'linked'), {recursive: true}); await symlink(vb, path.join(ub, 'linked', 'inner'), 'junction'); }
    }
    if (has('private-junction')) for (const e of ['plain0', 'linked']) if (await exists(path.join(ub, e, 'f.txt'))) victims.push([path.join(ub, e, 'f.txt'), 'plain']);
    // downloads root (real or a junction to an outside folder)
    const dl = has('dl-junction') ? path.join(c, 'dl-link') : dlReal;
    const captures = [];
    const capture = (id, file, bytes) => captures.push({id, file, bytes});
    if (has('dl-junction')) { const vd = path.join(victim, 'downloads'); const f = await plant(vd, 'r3.csv', 'victim export 3'); await plant(vd, 'r3.csv.json', '{}'); await symlink(vd, dl, 'junction'); capture('r3', path.join(dl, 'r3.csv'), 'victim export 3'); void f; }
    if (has('dl-entry-link')) { const vf = await plant(path.join(victim, 'files'), 'r4.csv', 'victim export 4'); await symlink(vf, path.join(dlReal, 'r4.csv'), 'file'); capture('r4', path.join(dlReal, 'r4.csv'), 'victim export 4'); }
    const plainFile = path.join(raw, 'ok.csv'); await writeFile(plainFile, 'plain export'); capture('ok', plainFile, 'plain export');
    if (has('sidecar-link')) { const vs = await plant(path.join(victim, 'side'), 'side.json', 'victim sidecar'); await symlink(vs, `${plainFile}.json`, 'file'); }
    for (const cp of captures) {
      const filters = {report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'csv'};
      s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(cp.id, 'census', key(filters), OLD, JSON.stringify({id: cp.id, report: 'census', filters, generated_at: OLD, source_file: cp.file, sha256: sha(Buffer.from(cp.bytes))}));
    }
    s.db.exec("UPDATE archive_outbox SET state='published'"); s.close();
    const r = await runRetention({stateDir: state, downloads: dl, days: 30, keepBackups: 0, apply: true, now: NOW});
    for (const [f, text] of victims) { assert.ok(await exists(f), `${on.join('+') || 'none'}: ${f} survives`); assert.equal(await readFile(f, 'utf8'), text, f); checked++; }
    assert.equal(await exists(plainFile), false, `${on.join('+')}: the plain published export was removed`);
    if (!has('ub-junction') && !has('private-junction')) assert.equal(await exists(path.join(ub, 'plain0')), false, 'plain backups are removed');
    if (has('ub-junction') || has('private-junction')) assert.ok(r.update_backups.refused, 'a linked update-backups path is refused');
    if (has('dl-junction')) assert.ok(r.raw_files.downloads_refused, 'a linked downloads root is refused');
  }
  assert.equal(n, 64); assert.ok(checked > 100);
});

// ------------------------------------------------------------------ B-DOC-230 CLI parsing and path rules
// Reference contract: value flags take the next token; --days needs a plain decimal integer >= 1 and --keep-backups one >= 0;
// unknown flags, a missing value and a missing --state are refused. --state/--downloads must be fully qualified (checkCliPaths).
const tokens = ['--state', '--downloads', '--days', '--keep-backups', '--apply', '--vacuum', '--bogus', `C:${B}s`, 'rel', '30', '7', '0', '-1', '1.5', '', ' 7', '1e3', '0x10', '007', '9007199254740993'];
function reference(argv) {
  const o = {stateDir: null, days: 30, keepBackups: 2, apply: false, vacuum: false};
  const int = (v, min) => { if (!/^[0-9]+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < min) throw new Error('bad int'); return Number(v); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (i + 1 >= argv.length) throw new Error('needs a value'); return argv[++i]; };
    if (a === '--state') o.stateDir = next(); else if (a === '--downloads') o.downloads = next();
    else if (a === '--days') o.days = int(next(), 1); else if (a === '--keep-backups') o.keepBackups = int(next(), 0);
    else if (a === '--apply') o.apply = true; else if (a === '--vacuum') o.vacuum = true; else throw new Error('unknown');
  }
  if (!o.stateDir) throw new Error('--state is required');
  return o;
}
const outcome = fn => { try { return fn(); } catch { return 'refused'; } };
const argvArb = fc.array(fc.constantFrom(...tokens), {maxLength: 8}).map(a => ['--state', `C:${B}s`, ...a]);
// Frozen copy of parseArgs as it was before Dec 3 2026 (retention.mjs): the oracle of the DEFECT-STORE-05 guard.
const USAGE_TEXT = 'Usage: node retention.mjs --state <stateDir> [--downloads <dir>] [--days 30] [--keep-backups 2] [--apply] [--vacuum]';
function oldParseArgs(argv) {
  const o = {stateDir: null, days: 30, keepBackups: 2, apply: false, vacuum: false};
  const intArg = (name, value, min) => { const n = Number(value); if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}.`); return n; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value.\n${USAGE_TEXT}`); return argv[++i]; };
    if (a === '--state') o.stateDir = next();
    else if (a === '--downloads') o.downloads = next();
    else if (a === '--days') o.days = intArg(a, next(), 1);
    else if (a === '--keep-backups') o.keepBackups = intArg(a, next(), 0);
    else if (a === '--apply') o.apply = true;
    else if (a === '--vacuum') o.vacuum = true;
    else throw new Error(`Unknown argument ${a}.\n${USAGE_TEXT}`);
  }
  if (!o.stateDir) throw new Error(`--state is required.\n${USAGE_TEXT}`);
  return o;
}
const result = fn => { try { return {ok: fn()}; } catch (e) { return {error: e.message}; } };
const NUMERIC_FLAGS = ['--days', '--keep-backups'];
// The values the parser reads for the numeric flags (a flag's value is the next token, whatever it looks like).
const numericArgs = argv => { const out = []; for (let i = 0; i < argv.length; i++) if (['--state', '--downloads', ...NUMERIC_FLAGS].includes(argv[i]) && i + 1 < argv.length) { if (NUMERIC_FLAGS.includes(argv[i])) out.push(argv[i + 1]); i++; } return out; };
const plainDigits = argv => numericArgs(argv).every(v => /^[0-9]+$/.test(v));
// Wide value domain for the numeric flags: blanks and padding of every common kind, signs, exponents, hex/octal/binary,
// decimals, leading zeros, the safe-integer edge, non-ASCII digits, plus arbitrary short strings.
const numericValues = ['', ' ', '\t', ' 7', '7 ', '\t7', '7\n', '+7', '-7', '-0', '+0', '1e3', '1E3', '0x10', '0X10', '0b1', '0o7', '1.0', '1.5', '.5', '5.', '007', '0', '1', '2', '30', '365',
  '9007199254740991', '9007199254740992', '1_000', 'Infinity', 'NaN', '٧', '７', '7 ', '​7'];
const wideArgvArb = fc.array(fc.oneof(
  {weight: 3, arbitrary: fc.constantFrom(...tokens)},
  {weight: 2, arbitrary: fc.tuple(fc.constantFrom(...NUMERIC_FLAGS), fc.oneof(fc.constantFrom(...numericValues), fc.string({maxLength: 6}), fc.nat({max: 100000}).map(String))).map(([f, v]) => [f, v])}),
  {maxLength: 6}).map(a => ['--state', `C:${B}s`, ...a.flat()]);
// GUARD for DEFECT-STORE-05 (passes before and after the fix): every argument list whose numeric values are plain decimal
// digits, and every argument list refused before Dec 3 2026, gets exactly today's answer (same values, same message).
test('B-DOC-230 guard | TESTED | parseArgs keeps the old answer (values or message) for every argument list with plain-digit numeric values, and every list the old parser refused stays refused', () => {
  let plain = 0, refused = 0;
  fc.assert(fc.property(wideArgvArb, argv => {
    const before = result(() => oldParseArgs(argv)), now = result(() => parseArgs(argv));
    if (plainDigits(argv)) { plain++; assert.deepStrictEqual(now, before); }
    else if (before.error) {
      // Still refused. The message is today's too unless the list also holds a value that is newly refused (non-plain text
      // the old parser read as a number), which can now be reported first.
      refused++; assert.ok(now.error);
      if (!numericArgs(argv).some(v => !/^[0-9]+$/.test(v) && Number.isSafeInteger(Number(v)))) assert.deepStrictEqual(now, before);
    }
    // Otherwise: a non-plain value the old parser accepted. That is the defect; the fixed test below decides it.
  }), {numRuns: 4000, examples: [[['--state', `C:${B}s`, '--days', '7', '--keep-backups', '0', '--apply']], [['--state', `C:${B}s`, '--keep-backups', '007']]]});
  assert.ok(plain > 500 && refused > 200, `plain ${plain} refused ${refused}`);
});
test('B-DOC-230 | TESTED | parseArgs accepts a numeric flag only when its value is a plain decimal integer in range (an empty or spaced --keep-backups value is refused, never read as 0) (DEFECT-STORE-05, fixed Dec 3 2026)', () => {
  fc.assert(fc.property(argvArb, argv => { assert.deepStrictEqual(outcome(() => parseArgs(argv)), outcome(() => reference(argv))); }), {examples: [[['--state', `C:${B}s`, '--keep-backups', '']]]});
  fc.assert(fc.property(wideArgvArb, argv => { assert.deepStrictEqual(outcome(() => parseArgs(argv)), outcome(() => reference(argv))); }), {numRuns: 4000});
});
test('B-DOC-230 | TESTED | the retention command refuses --apply with a blank, padded, signed or exponent --keep-backups value before touching anything (DEFECT-STORE-05, fixed Dec 3 2026)', async t => {
  const state = await tempDir(t, 'pcnx-prop-retention-cli-'), backups = path.join(state, 'private', 'update-backups');
  for (const n of ['0.18.50-a', '0.18.51-b', '0.18.52-c']) { await mkdir(path.join(backups, n), {recursive: true}); await writeFile(path.join(backups, n, 'package.json'), '{"synthetic":true}'); }
  const before = (await readdir(backups)).sort(), cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'retention.mjs');
  for (const value of ['', ' ', '+1', '1e0']) {
    const run = spawnSync(process.execPath, [cli, '--state', state, '--keep-backups', value, '--apply'], {encoding: 'utf8', timeout: 60000});
    assert.equal(run.status, 1, JSON.stringify(value));
    assert.equal(run.stdout, '');
    assert.ok(run.stderr.includes(`--keep-backups must be written as plain decimal digits`) && run.stderr.includes(USAGE_TEXT), run.stderr);
    assert.deepEqual((await readdir(backups)).sort(), before);
  }
});
test('B-DOC-230 pin | DEFECT-STORE-05 fixed Dec 3 2026: --keep-backups "" and " " and --days "1e3" / "0x10" / " 7" are refused with the usage line', () => {
  for (const [flag, value] of [['--keep-backups', ''], ['--keep-backups', ' '], ['--days', '1e3'], ['--days', '0x10'], ['--days', ' 7']])
    assert.throws(() => parseArgs(['--state', 'S', flag, value]), e => e.message === `${flag} must be written as plain decimal digits (no sign, spaces, exponent, decimal point or hex); got ${JSON.stringify(value)}.\n${USAGE_TEXT}`);
});
test('B-DOC-230 | parseArgs agrees with the reference on every argument vector whose numeric values are plain decimal text; numeric fields are always integers in range; checkCliPaths and defaultDownloads never resolve against the cwd', () => {
  const plain = argv => argv.every((a, i) => !['--days', '--keep-backups'].includes(argv[i - 1]) || /^-?[0-9.]+$/.test(a));
  fc.assert(fc.property(argvArb, argv => {
    const got = outcome(() => parseArgs(argv));
    if (got !== 'refused') { assert.ok(Number.isSafeInteger(got.days) && got.days >= 1); assert.ok(Number.isSafeInteger(got.keepBackups) && got.keepBackups >= 0); }
    if (plain(argv)) assert.deepStrictEqual(got, outcome(() => reference(argv)));
    if (got !== 'refused') {
      const bad = [got.stateDir, got.downloads].some(v => v !== undefined && !isFullyQualified(v));
      assert.equal(outcome(() => checkCliPaths(got)) === 'refused', bad);
    }
  }));
  const pathArb = fc.constantFrom(undefined, '', 'rel', `${B}rooted`, '/rooted', 'C:drive-relative', `C:${B}abs`, 'D:/abs', `${B}${B}srv${B}share`, `${B}${B}?${B}C:${B}x`);
  fc.assert(fc.property(pathArb, v => {
    const env = v === undefined ? {} : {PCNX_DOWNLOADS_DIR: v}, codeDir = `C:${B}code`;
    const got = outcome(() => defaultDownloads({env, codeDir}));
    const server = outcome(() => envPath('PCNX_DOWNLOADS_DIR', env)); // server.mjs:742 resolves the same variable with envPath
    if (server === 'refused') assert.equal(got, 'refused');
    else assert.equal(got, path.resolve(server || path.join(codeDir, 'downloads')));
  }));
});

// ------------------------------------------------------------------ B-HIST-063 fully qualified Windows paths
// Oracle: a path is fully qualified when it names its location without the current drive or folder, so path.win32.resolve
// gives the same answer from two working folders on different drives. Accepted paths must satisfy that.
const seg = fc.constantFrom('a', 'srv', 'share', '..', '.', '?', 'C:', 'x y', '');
const sep = fc.constantFrom(B, '/');
const pathStr = fc.oneof(
  fc.array(fc.oneof(seg, sep), {maxLength: 7}).map(a => a.join('')),
  fc.tuple(fc.constantFrom('', B, B + B, '//', `${B}${B}?${B}`, `${B}${B}.${B}`, 'C:', `C:${B}`, 'c:/', 'CC:', '1:'), fc.array(fc.oneof(seg, sep), {maxLength: 5})).map(([p, a]) => p + a.join('')));
// DEFECT-STORE-04 class: the device prefix followed only by separators (two backslashes, '?', then only \ or /).
const bareDevice = p => p.startsWith(`${B}${B}?${B}`) && /^[\\/]*$/.test(p.slice(4));
const cwdFree = p => path.win32.resolve(`C:${B}work${B}here`, p) === path.win32.resolve(`D:${B}other`, p);
test('B-HIST-063 | TESTED | every path isFullyQualifiedWindows accepts resolves the same from any working folder on any drive | DEFECT-STORE-04 fixed Dec 3 2026', () => {
  fc.assert(fc.property(pathStr, p => { if (isFullyQualifiedWindows(p)) assert.ok(cwdFree(p), JSON.stringify(p)); }), {examples: [[`${B}${B}?${B}`]]});
});
test('B-HIST-063 pin | the bare device prefix \\\\?\\ (plus separators only) is refused; it would resolve against the current drive', () => {
  assert.equal(isFullyQualifiedWindows(`${B}${B}?${B}`), false);
  for (const p of [`${B}${B}?${B}`, `${B}${B}?${B}${B}`, `${B}${B}?${B}/`]) { assert.equal(isFullyQualifiedWindows(p), false, p); assert.notEqual(path.win32.resolve(`C:${B}a`, p), path.win32.resolve(`D:${B}a`, p), p); }
  assert.equal(isFullyQualifiedWindows(`${B}${B}?${B}C:${B}x`), true);
});
test('B-HIST-063 | drive-relative and root-relative paths (\\foo, /foo, C:foo) are never accepted, and every accepted path other than a bare device prefix (\\?\ plus separators only) resolves the same from any working folder', () => {
  fc.assert(fc.property(pathStr, p => {
    const accepted = isFullyQualifiedWindows(p);
    if (/^[\\/](?![\\/])/.test(p) || /^[A-Za-z]:(?![\\/])/.test(p) || p === '') assert.equal(accepted, false, JSON.stringify(p));
    if (accepted && !bareDevice(p)) assert.ok(cwdFree(p), JSON.stringify(p));
    assert.equal(isFullyQualifiedWindows(p.replace(/^[A-Za-z]:/, m => m.toLowerCase())), isFullyQualifiedWindows(p.replace(/^[A-Za-z]:/, m => m.toUpperCase())));
  }), {examples: [[`${B}foo`], ['/foo'], ['C:foo'], [`${B}${B}srv${B}share`], ['//srv/share']]});
});
