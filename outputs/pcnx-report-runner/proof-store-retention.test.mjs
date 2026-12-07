// Retention invariants (retention.mjs) on real temporary state folders: what may be removed, what never is, idempotence.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {mkdir, writeFile, readdir, symlink, utimes, stat, access} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {Store, key} from './store.mjs';
import {runRetention} from './retention.mjs';
import {product} from './prop.mjs';
import {tempDir, dump} from './proof-store-support.mjs';

const exists = p => access(p).then(() => true, () => false);
const NOW = Date.parse('2026-12-01T12:00:00.000Z');

// Domain (exhaustive): one capture for every (outbox state in 6) x (age: older / newer than --days) x (recorded hash:
// matches / differs / absent) x (file location: downloads root, state folder, outside both, inside the state folder but
// through a junction to outside, relative path, already gone) x (sidecar present / absent) = 432 captures in one store.
// The removal loop treats each capture separately (retention.mjs:154-185; a failure is caught per file), so one run over
// all 432 covers every combination. Checked: a raw file is removed exactly when the capture is published, older than the
// cutoff, its bytes still match the recorded hash (or none is recorded), and it resolves inside the state or downloads
// folder without a link; its sidecar goes only with it; the SQLite database is not changed at all (so no capture, and in
// particular no report's newest capture, is ever removed); a second run removes nothing more.
test('INV-STORE-50 | PROVED-EXHAUSTIVE | retention removes only verified, published, old raw files inside its own folders, never a database record, and a second run removes nothing', async t => {
  const root = await tempDir(t), state = path.join(root, 'state'), downloads = path.join(root, 'downloads'), outside = path.join(root, 'outside');
  for (const d of [path.join(state, 'private'), path.join(state, 'raw'), downloads, outside]) await mkdir(d, {recursive: true});
  await symlink(outside, path.join(state, 'linked'), 'junction');
  const s = new Store(path.join(state, 'private', 'reports.sqlite'));
  const cases = [];
  let i = 0;
  for (const [ostate, age, hash, where, sidecar] of product(['pending', 'retry', 'running', 'published', 'held', 'deferred'], ['old', 'new'], ['match', 'mismatch', 'none'], ['downloads', 'state', 'outside', 'junction', 'relative', 'gone'], [true, false])) {
    const id = `r${i++}`, bytes = Buffer.from(`invented export ${id}\r\n`), name = `${id}.csv`;
    const dir = {downloads, state: path.join(state, 'raw'), outside, junction: path.join(state, 'linked'), gone: downloads}[where];
    const file = where === 'relative' ? name : path.join(dir, name);
    if (!['relative', 'gone'].includes(where)) { await writeFile(file, bytes); if (sidecar) await writeFile(`${file}.json`, '{}'); }
    const sha = hash === 'none' ? undefined : hash === 'match' ? createHash('sha256').update(bytes).digest('hex') : 'f'.repeat(64);
    const at = age === 'old' ? '2026-09-01T00:00:00.000Z' : '2026-11-30T00:00:00.000Z', filters = {report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'csv'};
    s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, 'census', key(filters), at, JSON.stringify({id, report: 'census', filters, generated_at: at, source_file: file, ...(sha ? {sha256: sha} : {})}));
    s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, 0, '000999', '', '', '', null, '{"Patient ID":"000999"}');
    s.db.prepare('UPDATE archive_outbox SET state=? WHERE snapshot_id=?').run(ostate, id);
    cases.push({id, file, ostate, age, hash, where, sidecar, removable: ostate === 'published' && age === 'old' && hash !== 'mismatch' && ['downloads', 'state'].includes(where)});
  }
  const before = dump(s.db); s.close();
  const opts = {stateDir: state, downloads, days: 30, keepBackups: 2, now: NOW};
  const dry = await runRetention(opts);
  assert.deepStrictEqual(dry.raw_files.candidates.map(c => c.batch).sort(), cases.filter(c => c.removable).map(c => c.id).sort());
  for (const c of cases.filter(c => !['relative', 'gone'].includes(c.where))) assert.ok(await exists(c.file), `dry run kept ${c.id}`);
  const first = await runRetention({...opts, apply: true});
  assert.deepStrictEqual(first.errors, []);
  assert.equal(first.raw_files.removed, cases.filter(c => c.removable).length);
  for (const c of cases.filter(c => !['relative', 'gone'].includes(c.where))) {
    assert.equal(await exists(c.file), !c.removable, `${c.id} ${c.ostate}/${c.age}/${c.hash}/${c.where}`);
    if (c.sidecar) assert.equal(await exists(`${c.file}.json`), !c.removable, `sidecar of ${c.id}`);
  }
  const second = await runRetention({...opts, apply: true, vacuum: true});
  assert.equal(second.raw_files.removed, 0); assert.deepStrictEqual(second.errors, []);
  const db = new DatabaseSync(path.join(state, 'private', 'reports.sqlite'));
  try { assert.deepStrictEqual(dump(db), before, 'the database is unchanged by retention'); } finally { db.close(); }
  assert.ok(await exists(path.join(outside)), 'nothing outside was touched');
  assert.equal((await readdir(outside)).length, cases.filter(c => ['outside', 'junction'].includes(c.where)).length * 1 + cases.filter(c => ['outside', 'junction'].includes(c.where) && c.sidecar).length);
});

// Domain (exhaustive): 0..4 backup entries with distinct modification times, --keep-backups 0..3 (20 cases).
test('INV-STORE-51 | PROVED-EXHAUSTIVE | update-backup retention keeps exactly the newest --keep-backups entries and running it twice changes nothing more', async t => {
  const root = await tempDir(t);
  let n = 0;
  for (const [count, keep] of product([0, 1, 2, 3, 4], [0, 1, 2, 3])) {
    const state = path.join(root, `s${n++}`), ub = path.join(state, 'private', 'update-backups');
    await mkdir(ub, {recursive: true}); new Store(path.join(state, 'private', 'reports.sqlite')).close();
    for (let i = 0; i < count; i++) { const e = path.join(ub, `backup-${i}`); await mkdir(e); await writeFile(path.join(e, 'f.txt'), 'x'); await utimes(e, new Date(NOW - (i + 1) * 86400000), new Date(NOW - (i + 1) * 86400000)); }
    const want = Array.from({length: Math.min(count, keep)}, (_, i) => `backup-${i}`);
    const r = await runRetention({stateDir: state, downloads: path.join(state, 'none'), keepBackups: keep, apply: true, now: NOW});
    assert.deepStrictEqual(r.errors, []);
    assert.deepStrictEqual((await readdir(ub)).sort(), want, `count ${count} keep ${keep}`);
    const again = await runRetention({stateDir: state, downloads: path.join(state, 'none'), keepBackups: keep, apply: true, now: NOW});
    assert.equal(again.update_backups.removed, 0); assert.deepStrictEqual((await readdir(ub)).sort(), want);
  }
});

test('INV-STORE-52 | TESTED | retention refuses to apply while the service it belongs to is running, and then removes nothing', async t => {
  const root = await tempDir(t), state = path.join(root, 'state'), downloads = path.join(root, 'dl');
  await mkdir(path.join(state, 'private'), {recursive: true}); await mkdir(downloads);
  const s = new Store(path.join(state, 'private', 'reports.sqlite'));
  const file = path.join(downloads, 'x.csv'), bytes = Buffer.from('invented');
  await writeFile(file, bytes);
  const filters = {report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'csv'};
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run('x', 'census', key(filters), '2026-01-01T00:00:00.000Z', JSON.stringify({id: 'x', filters, source_file: file, sha256: createHash('sha256').update(bytes).digest('hex')}));
  s.db.exec("UPDATE archive_outbox SET state='published'"); s.close();
  await writeFile(path.join(state, 'private', 'connection.json'), JSON.stringify({pid: process.pid}));
  await assert.rejects(runRetention({stateDir: state, downloads, apply: true, now: NOW}), /appears to be running/);
  assert.ok(await exists(file));
  assert.equal((await stat(file)).size, bytes.length);
});
