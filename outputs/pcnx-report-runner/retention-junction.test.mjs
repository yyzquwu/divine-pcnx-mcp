import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile, access } from 'node:fs/promises';
import { symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from './store.mjs';
import { runRetention } from './retention.mjs';

// Fixed clock: 30-day cutoff is 2026-09-21. OLD batches are before it.
const NOW = Date.parse('2026-10-21T00:00:00.000Z');
const OLD = '2026-08-01T00:00:00.000Z';

const exists = p => access(p).then(() => true, () => false);

// Removes a link without recursing into its target. Junctions need rmdir on Windows.
async function unlinkAny(p) { await rm(p, { force: true }).catch(() => rmdir(p).catch(() => {})); }

async function fixture(t) {
  const state = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-junc-'));
  const victim = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-victim-'));
  const links = [];
  const priv = path.join(state, 'private');
  await mkdir(priv, { recursive: true });
  const store = new Store(path.join(priv, 'reports.sqlite'));
  t.after(async () => {
    try { store.close(); } catch { /* already closed by the test */ }
    for (const l of links) await unlinkAny(l);
    await rm(state, { recursive: true, force: true });
    await rm(victim, { recursive: true, force: true });
  });
  return { state, priv, victim, store, db: store.db, links };
}

function addBatch(db, { id, at, file, sha }) {
  db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, 'census', '{"programs":["ALL"]}', at, JSON.stringify({ id, source_file: file, sha256: sha, imported_at: at, records: 1 }));
  db.prepare('UPDATE archive_outbox SET state=? WHERE snapshot_id=?').run('published', id);
  db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, 0, '123', 'SITE', 'Active', null, null, '{}');
}

// Creates a file-level symlink. Returns false (caller skips) where Windows denies symlink privilege.
async function linkFileOrSkip(t, target, link) {
  try { await symlink(target, link, 'file'); return true; } catch (e) {
    if (e.code !== 'EPERM') throw e;
    t.skip('symlink privilege unavailable');
    return false;
  }
}

test('update-backups that is a junction to an outside folder is refused and the victim survives', async t => {
  const f = await fixture(t);
  f.store.close();
  for (const n of ['20261001T000000Z', '20261002T000000Z', '20261003T000000Z']) {
    await mkdir(path.join(f.victim, n));
    await writeFile(path.join(f.victim, n, 'x.bin'), 'keep me');
  }
  const link = path.join(f.priv, 'update-backups');
  symlinkSync(f.victim, link, 'junction');
  f.links.push(link);

  const dry = await runRetention({ stateDir: f.state, keepBackups: 0, now: NOW });
  assert.match(dry.update_backups.refused, /is a link/);
  assert.equal(dry.update_backups.candidates.length, 0);
  assert.equal(dry.errors.length, 1);

  const r = await runRetention({ stateDir: f.state, keepBackups: 0, apply: true, now: NOW });
  assert.match(r.update_backups.refused, /is a link/);
  assert.equal(r.update_backups.removed, undefined);
  assert.equal(await readFile(path.join(f.victim, '20261001T000000Z', 'x.bin'), 'utf8'), 'keep me');
  assert.equal(await exists(path.join(f.victim, '20261003T000000Z', 'x.bin')), true);
});

test('update-backups under a junctioned parent (private -> outside folder) is refused', async t => {
  const state = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-parent-'));
  const victim = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-victim-'));
  const link = path.join(state, 'private');
  t.after(async () => {
    await unlinkAny(link);
    await rm(state, { recursive: true, force: true });
    await rm(victim, { recursive: true, force: true });
  });
  const store = new Store(path.join(victim, 'reports.sqlite'));
  store.close();
  const ub = path.join(victim, 'update-backups');
  for (const n of ['20261001T000000Z', '20261002T000000Z']) {
    await mkdir(path.join(ub, n), { recursive: true });
    await writeFile(path.join(ub, n, 'x.bin'), 'keep me');
  }
  symlinkSync(victim, link, 'junction');

  const r = await runRetention({ stateDir: state, keepBackups: 0, apply: true, now: NOW });
  assert.match(r.update_backups.refused, /is a link/);
  assert.equal(r.update_backups.removed, undefined);
  assert.equal(await readFile(path.join(ub, '20261001T000000Z', 'x.bin'), 'utf8'), 'keep me');
  assert.equal(await readFile(path.join(ub, '20261002T000000Z', 'x.bin'), 'utf8'), 'keep me');
});

test('a junction inside an update backup entry is never followed for deletion', async t => {
  const f = await fixture(t);
  f.store.close();
  const ub = path.join(f.priv, 'update-backups');
  const old = path.join(ub, '20261001T000000Z');
  await mkdir(old, { recursive: true });
  await writeFile(path.join(old, 'own.bin'), 'own');
  await mkdir(path.join(f.victim, 'deep'));
  await writeFile(path.join(f.victim, 'deep', 'x.bin'), 'keep me');
  const inner = path.join(old, 'escape');
  symlinkSync(f.victim, inner, 'junction');
  f.links.push(inner);
  await mkdir(path.join(ub, '20261010T000000Z'), { recursive: true });

  const r = await runRetention({ stateDir: f.state, keepBackups: 1, apply: true, now: NOW });
  assert.deepEqual(r.update_backups.skipped_links, ['20261001T000000Z']);
  assert.equal(r.update_backups.removed, 0);
  assert.equal(await readFile(path.join(f.victim, 'deep', 'x.bin'), 'utf8'), 'keep me');
  assert.equal(await exists(path.join(old, 'own.bin')), true);
});

test('a downloads junction that points outside the state dir is not deleted through', async t => {
  const f = await fixture(t);
  const outsideDl = path.join(f.victim, 'dl');
  await mkdir(outsideDl);
  await rm(path.join(f.state, 'downloads'), { recursive: true, force: true }).catch(() => {});
  symlinkSync(outsideDl, path.join(f.state, 'downloads'), 'junction');
  f.links.push(path.join(f.state, 'downloads'));
  const body = 'a\n1\n';
  const file = path.join(f.state, 'downloads', 'ok.csv');
  await writeFile(file, body);
  await writeFile(`${file}.json`, '{"report":"census"}');
  addBatch(f.db, { id: 'b-ok', at: OLD, file, sha: createHash('sha256').update(body).digest('hex') });
  f.store.close();

  const r = await runRetention({ stateDir: f.state, apply: true, now: NOW });
  assert.equal(r.raw_files.skipped.outside_state, 1);
  assert.equal(r.raw_files.candidates.length, 0);
  assert.equal(r.raw_files.removed, 0);
  assert.equal(await exists(path.join(outsideDl, 'ok.csv')), true);
  assert.equal(await exists(path.join(outsideDl, 'ok.csv.json')), true);
});

test('a downloads entry that is a link to an outside file is not deleted', async t => {
  const f = await fixture(t);
  const outside = path.join(f.victim, 'outside.csv');
  await writeFile(outside, 'a\n1\n');
  const body = 'a\n1\n';
  const link = path.join(f.state, 'downloads-link.csv');
  if (!(await linkFileOrSkip(t, outside, link))) return;
  f.links.push(link);
  addBatch(f.db, { id: 'b-link', at: OLD, file: link, sha: createHash('sha256').update(body).digest('hex') });
  f.store.close();

  const r = await runRetention({ stateDir: f.state, apply: true, now: NOW });
  assert.equal(r.raw_files.candidates.length, 0);
  assert.equal(r.raw_files.skipped.not_regular_file, 1);
  assert.equal(await readFile(outside, 'utf8'), body);
});

test('a sidecar that is a link to an outside file is not deleted', async t => {
  const f = await fixture(t);
  const file = path.join(f.state, 'downloads', 'ok.csv');
  await mkdir(path.join(f.state, 'downloads'), { recursive: true });
  const body = 'a\n1\n';
  await writeFile(file, body);
  const outsideSidecar = path.join(f.victim, 'sidecar.json');
  await writeFile(outsideSidecar, '{"outside":true}');
  const sidecar = `${file}.json`;
  if (!(await linkFileOrSkip(t, outsideSidecar, sidecar))) return;
  f.links.push(sidecar);
  addBatch(f.db, { id: 'b-ok', at: OLD, file, sha: createHash('sha256').update(body).digest('hex') });
  f.store.close();

  const r = await runRetention({ stateDir: f.state, apply: true, now: NOW });
  assert.equal(r.raw_files.removed, 1);
  assert.equal(await exists(file), false);
  assert.equal(await readFile(outsideSidecar, 'utf8'), '{"outside":true}');
  assert.deepEqual(r.errors, []);
});

test('a downloads root that is a junction is refused even beside the state dir; its files are never removed', async t => {
  const f = await fixture(t);
  const base = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-dlroot-'));
  const dl = path.join(base, 'downloads');
  t.after(async () => { await unlinkAny(dl); await rm(base, { recursive: true, force: true }); });
  const outsideDl = path.join(f.victim, 'exports');
  await mkdir(outsideDl);
  symlinkSync(outsideDl, dl, 'junction');
  const body = 'a\n1\n';
  const file = path.join(dl, 'ok.csv');
  await writeFile(file, body);
  await writeFile(`${file}.json`, '{"report":"census"}');
  addBatch(f.db, { id: 'b-ok', at: OLD, file, sha: createHash('sha256').update(body).digest('hex') });
  f.store.close();

  const dry = await runRetention({ stateDir: f.state, downloads: dl, now: NOW });
  assert.match(dry.raw_files.downloads_refused, /is a link/);
  assert.equal(dry.raw_files.candidates.length, 0);
  assert.equal(dry.raw_files.skipped.outside_state, 1);
  assert.match(dry.errors.join(' '), /downloads refused/);

  const r = await runRetention({ stateDir: f.state, downloads: dl, apply: true, now: NOW });
  assert.equal(r.raw_files.candidates.length, 0);
  assert.equal(r.raw_files.removed, 0);
  assert.equal(await exists(path.join(outsideDl, 'ok.csv')), true);
  assert.equal(await exists(path.join(outsideDl, 'ok.csv.json')), true);
});
