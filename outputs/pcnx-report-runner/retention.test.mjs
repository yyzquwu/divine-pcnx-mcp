import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { parseArgs, runRetention, formatReport, defaultDownloads, checkCliPaths } from './retention.mjs';

// Fixed clock: 30-day cutoff is 2026-09-21. OLD batches are before it, NEW after it.
const NOW = Date.parse('2026-10-21T00:00:00.000Z');
const OLD = '2026-08-01T00:00:00.000Z';
const NEW = '2026-10-15T00:00:00.000Z';

async function fixture(t) {
  const state = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const priv = path.join(state, 'private');
  await mkdir(priv, { recursive: true });
  const downloads = path.join(state, 'downloads');
  await mkdir(downloads);
  // Store builds the real schema, including the archive_capture trigger.
  const store = new Store(path.join(priv, 'reports.sqlite'));
  return { state, priv, downloads, store, db: store.db };
}

async function csv(dir, name, body, { sidecar = true } = {}) {
  const file = path.join(dir, name);
  await writeFile(file, body);
  if (sidecar) await writeFile(`${file}.json`, JSON.stringify({ report: 'census', records: 1 }));
  return { file, sha: createHash('sha256').update(body).digest('hex') };
}

function addBatch(db, { id, at, file, sha, published, job = false }) {
  db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, 'census', '{"programs":["ALL"]}', at, JSON.stringify({ id, source_file: file, sha256: sha, imported_at: at, records: 1 }));
  db.prepare('UPDATE archive_outbox SET state=? WHERE snapshot_id=?').run(published ? 'published' : 'pending', id);
  db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, 0, '123', 'SITE', 'Active', null, null, '{}');
  if (job) db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(id, '{}', 'complete', JSON.stringify({ id, filters: {} }));
}

const exists = p => access(p).then(() => true, () => false);

test('parseArgs applies defaults and rejects bad input', () => {
  assert.deepEqual(parseArgs(['--state', 'S']), { stateDir: 'S', days: 30, keepBackups: 2, apply: false, vacuum: false });
  assert.deepEqual(parseArgs(['--state', 'S', '--days', '7', '--keep-backups', '0', '--apply', '--vacuum']), { stateDir: 'S', days: 7, keepBackups: 0, apply: true, vacuum: true });
  assert.throws(() => parseArgs([]), /--state is required/);
  assert.throws(() => parseArgs(['--state', 'S', '--days', '0']), /--days must be an integer >= 1/);
  assert.throws(() => parseArgs(['--state', 'S', '--keep-backups', '-1']), /--keep-backups/);
  assert.throws(() => parseArgs(['--state', 'S', '--bogus']), /Unknown argument/);
  assert.throws(() => parseArgs(['--state']), /needs a value/);
});

test('dry run classifies raw files and removes nothing', async t => {
  const f = await fixture(t);
  const ok = await csv(f.downloads, 'ok.csv', 'a\n1\n');
  const pending = await csv(f.downloads, 'pending.csv', 'a\n2\n');
  const newer = await csv(f.downloads, 'new.csv', 'a\n3\n');
  const drift = await csv(f.downloads, 'drift.csv', 'a\n4\n');
  addBatch(f.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true, job: true });
  addBatch(f.db, { id: 'b-pending', at: OLD, file: pending.file, sha: pending.sha, published: false });
  addBatch(f.db, { id: 'b-new', at: NEW, file: newer.file, sha: newer.sha, published: true });
  addBatch(f.db, { id: 'b-drift', at: OLD, file: drift.file, sha: 'deadbeef', published: true });
  addBatch(f.db, { id: 'b-gone', at: OLD, file: path.join(f.downloads, 'missing.csv'), sha: 'x', published: true });
  f.store.close();

  const before = await readFile(path.join(f.priv, 'reports.sqlite'));
  const r = await runRetention({ stateDir: f.state, days: 30, now: NOW });

  assert.equal(r.mode, 'dry-run');
  assert.deepEqual(r.raw_files.candidates.map(c => c.batch), ['b-ok']);
  assert.equal(r.raw_files.candidates[0].sidecar_bytes > 0, true);
  assert.equal(r.raw_files.skipped.hash_mismatch, 1);
  assert.equal(r.raw_files.gone, 1);
  assert.deepEqual(r.raw_files.kept_unpublished, { pending: 1 });
  assert.equal(await exists(ok.file), true);
  assert.equal(await exists(`${ok.file}.json`), true);
  assert.equal(await exists(drift.file), true);
  assert.equal((await readFile(path.join(f.priv, 'reports.sqlite'))).equals(before), true, 'dry run must not modify the database');
});

test('batches without an outbox row are surfaced, never treated as published', async t => {
  const f = await fixture(t);
  const ok = await csv(f.downloads, 'ok.csv', 'a\n1\n');
  addBatch(f.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true });
  addBatch(f.db, { id: 'b-orphan', at: OLD, file: ok.file, sha: ok.sha, published: true });
  f.db.prepare('DELETE FROM archive_outbox WHERE snapshot_id=?').run('b-orphan');
  f.store.close();
  const r = await runRetention({ stateDir: f.state, now: NOW });
  assert.deepEqual(r.raw_files.batches_older_by_state, { published: 1, '(no outbox row)': 1 });
  assert.deepEqual(r.raw_files.candidates.map(c => c.batch), ['b-ok']);
});

test('a recorded source_file that is root- or drive-relative is skipped as relative, never looked up against the cwd', async t => {
  const f = await fixture(t);
  const name = `pcnx-retention-${randomUUID()}.csv`;
  addBatch(f.db, { id: 'b-root', at: OLD, file: `\\${name}`, sha: 'x', published: true });
  addBatch(f.db, { id: 'b-drive', at: OLD, file: `C:${name}`, sha: 'x', published: true });
  f.store.close();
  const r = await runRetention({ stateDir: f.state, now: NOW });
  assert.equal(r.raw_files.skipped.relative_path, 2);
  assert.equal(r.raw_files.gone, 0);
  assert.deepEqual(r.raw_files.candidates, []);
});

test('apply removes only published, old, hash-matching files and their sidecars', async t => {
  const f = await fixture(t);
  const ok = await csv(f.downloads, 'ok.csv', 'a\n1\n');
  const pending = await csv(f.downloads, 'pending.csv', 'a\n2\n');
  const newer = await csv(f.downloads, 'new.csv', 'a\n3\n');
  addBatch(f.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true });
  addBatch(f.db, { id: 'b-pending', at: OLD, file: pending.file, sha: pending.sha, published: false });
  addBatch(f.db, { id: 'b-new', at: NEW, file: newer.file, sha: newer.sha, published: true });
  f.store.close();

  const r = await runRetention({ stateDir: f.state, days: 30, apply: true, now: NOW });

  assert.equal(r.mode, 'apply');
  assert.equal(r.raw_files.removed, 1);
  assert.equal(await exists(ok.file), false);
  assert.equal(await exists(`${ok.file}.json`), false);
  assert.equal(await exists(pending.file), true);
  assert.equal(await exists(newer.file), true);
  assert.deepEqual(r.errors, []);
});

test('update-backups keeps the newest K by modification time', async t => {
  const f = await fixture(t);
  f.store.close();
  const ub = path.join(f.priv, 'update-backups');
  const names = ['20261001T000000Z', '20261010T000000Z', '20261015T000000Z', '20261020T000000Z'];
  const base = Date.parse('2026-10-01T00:00:00Z') / 1000;
  for (let i = 0; i < names.length; i++) {
    const d = path.join(ub, names[i]);
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, 'x.bin'), 'y'.repeat(100 * (i + 1)));
    await utimes(d, base + i * 86400, base + i * 86400);
  }
  const dry = await runRetention({ stateDir: f.state, keepBackups: 2, now: NOW });
  assert.deepEqual(dry.update_backups.candidates.map(c => c.name).sort(), ['20261001T000000Z', '20261010T000000Z']);
  assert.equal(dry.update_backups.bytes, 100 + 200);
  assert.equal(await exists(path.join(ub, names[0])), true);

  const applied = await runRetention({ stateDir: f.state, keepBackups: 2, apply: true, now: NOW });
  assert.equal(applied.update_backups.removed, 2);
  assert.equal(await exists(path.join(ub, names[0])), false);
  assert.equal(await exists(path.join(ub, names[1])), false);
  assert.equal(await exists(path.join(ub, names[2])), true);
  assert.equal(await exists(path.join(ub, names[3])), true);
});

test('apply refuses while the service connection points at a live pid', async t => {
  const f = await fixture(t);
  f.store.close();
  await writeFile(path.join(f.priv, 'connection.json'), JSON.stringify({ base: 'http://127.0.0.1:4127', token: 't', pid: process.pid }));
  await assert.rejects(runRetention({ stateDir: f.state, apply: true, now: NOW }), /appears to be running/);
  const dry = await runRetention({ stateDir: f.state, now: NOW });
  assert.equal(dry.service_running, true);
});

test('SQLite section is report-only and counts published linked records', async t => {
  const f = await fixture(t);
  addBatch(f.db, { id: 'b-old', at: OLD, file: path.join(f.downloads, 'none.csv'), sha: 'x', published: true, job: true });
  addBatch(f.db, { id: 'b-old-pending', at: OLD, file: path.join(f.downloads, 'none2.csv'), sha: 'x', published: false });
  addBatch(f.db, { id: 'b-new', at: NEW, file: path.join(f.downloads, 'none3.csv'), sha: 'x', published: true });
  f.store.close();
  const r = await runRetention({ stateDir: f.state, apply: true, vacuum: true, now: NOW });
  assert.equal(r.sqlite.report_only, true);
  assert.equal(r.sqlite.published_batches, 1);
  assert.equal(r.sqlite.rows, 1);
  assert.equal(r.sqlite.linked_jobs, 1);
  assert.equal(r.vacuum.before_bytes > 0, true);
  assert.equal(r.vacuum.after_bytes > 0, true);
  const b = (await runRetention({ stateDir: f.state, now: NOW })).sqlite;
  assert.equal(b.published_batches, 1);
});

test('CLI dry run end to end: --state is wired through and nothing is removed', async t => {
  const f = await fixture(t);
  const ok = await csv(f.downloads, 'ok.csv', 'a\n1\n');
  addBatch(f.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true });
  f.store.close();
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'retention.mjs');
  const run = spawnSync(process.execPath, [cli, '--state', f.state], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /dry run \(nothing removed\)/);
  assert.match(run.stdout, /\(a\) Raw downloads already archive-published: 1 files/);
  assert.equal(await exists(ok.file), true, 'dry run must not remove the file');
});

test('the default layout keeps the state dir and downloads as separate trees; the downloads root is passed explicitly', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-sibling-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = path.join(base, 'pcnx-runner'), dl = path.join(base, 'downloads');
  await mkdir(path.join(state, 'private'), { recursive: true });
  await mkdir(dl);
  const store = new Store(path.join(state, 'private', 'reports.sqlite'));
  const ok = await csv(dl, 'ok.csv', 'a\n1\n');
  addBatch(store.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true });
  store.close();

  // Without the downloads root the file is outside the state tree, so nothing is ever a candidate.
  const without = await runRetention({ stateDir: state, downloads: path.join(base, 'absent'), now: NOW });
  assert.equal(without.raw_files.candidates.length, 0);
  assert.equal(without.raw_files.skipped.outside_state, 1);

  const dry = await runRetention({ stateDir: state, downloads: dl, now: NOW });
  assert.deepEqual(dry.raw_files.candidates.map(c => c.batch), ['b-ok']);
  assert.equal(dry.raw_files.skipped.outside_state, 0);
  assert.equal(await exists(ok.file), true);

  const r = await runRetention({ stateDir: state, downloads: dl, apply: true, now: NOW });
  assert.equal(r.raw_files.removed, 1);
  assert.equal(await exists(ok.file), false);
  assert.equal(await exists(`${ok.file}.json`), false);
  assert.deepEqual(r.errors, []);
});

test('defaultDownloads resolves like the server: PCNX_DOWNLOADS_DIR first, else downloads beside the code', () => {
  const codeDir = path.join(tmpdir(), 'code');
  const downloadsDir = path.join(tmpdir(), 'exports');
  assert.equal(defaultDownloads({ env: {}, codeDir }), path.resolve(codeDir, 'downloads'));
  assert.equal(defaultDownloads({ env: { PCNX_DOWNLOADS_DIR: downloadsDir }, codeDir }), path.resolve(downloadsDir));
  assert.equal(defaultDownloads({ env: { PCNX_DOWNLOADS_DIR: '' }, codeDir }), path.resolve(codeDir, 'downloads'));
});

test('parseArgs takes an optional downloads root and leaves it unset otherwise', () => {
  assert.equal(parseArgs(['--state', 'S', '--downloads', 'D']).downloads, 'D');
  assert.equal('downloads' in parseArgs(['--state', 'S']), false);
  assert.throws(() => parseArgs(['--state', 'S', '--downloads']), /needs a value/);
});

test('CLI --downloads is wired through to the raw-file roots', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-cli-dl-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = path.join(base, 'pcnx-runner'), dl = path.join(base, 'exports');
  await mkdir(path.join(state, 'private'), { recursive: true });
  await mkdir(dl);
  const store = new Store(path.join(state, 'private', 'reports.sqlite'));
  const ok = await csv(dl, 'ok.csv', 'a\n1\n');
  addBatch(store.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true });
  store.close();
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'retention.mjs');
  const run = spawnSync(process.execPath, [cli, '--state', state, '--downloads', dl], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\(a\) Raw downloads already archive-published: 1 files/);
  assert.equal(await exists(ok.file), true, 'dry run must not remove the file');
});

test('missing state database is an error', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-retention-empty-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(runRetention({ stateDir: dir, now: NOW }), /No reports\.sqlite/);
});

test('formatReport states the mode and never claims deletion in dry run', async t => {
  const f = await fixture(t);
  const ok = await csv(f.downloads, 'ok.csv', 'a\n1\n');
  addBatch(f.db, { id: 'b-ok', at: OLD, file: ok.file, sha: ok.sha, published: true });
  f.store.close();
  const text = formatReport(await runRetention({ stateDir: f.state, now: NOW }));
  assert.match(text, /dry run \(nothing removed\)/);
  assert.match(text, /would remove/);
  assert.match(text, /report only, nothing deleted/);
  assert.equal((await stat(ok.file)).size > 0, true);
});

// Relative, drive-relative and root-relative values: refused on every platform.
const REFUSED_PATHS = ['rel\\x', 'rel/x', './x', 'C:rel', 'C:', '\\rel', '\\\\server'];

test('checkCliPaths: --state and --downloads must be fully qualified; an unset --downloads is fine', () => {
  const state = path.join(tmpdir(), 'pcnx-state');
  const ok = { stateDir: state, days: 30, keepBackups: 2, apply: false, vacuum: false };
  assert.equal(checkCliPaths(ok), ok);
  assert.equal(checkCliPaths({ ...ok, downloads: path.join(tmpdir(), 'pcnx-dl') }).downloads, path.join(tmpdir(), 'pcnx-dl'));
  for (const v of REFUSED_PATHS) {
    assert.throws(() => checkCliPaths({ ...ok, stateDir: v }), /--state must be a fully qualified path/, JSON.stringify(v));
    assert.throws(() => checkCliPaths({ ...ok, downloads: v }), /--downloads must be a fully qualified path/, JSON.stringify(v));
  }
});

test('defaultDownloads: a relative or drive-relative PCNX_DOWNLOADS_DIR throws INVALID_CONFIG; a qualified one is used as given', () => {
  for (const v of REFUSED_PATHS) {
    assert.throws(() => defaultDownloads({ env: { PCNX_DOWNLOADS_DIR: v }, codeDir: 'C:\\code' }),
      e => e.code === 'INVALID_CONFIG' && /PCNX_DOWNLOADS_DIR/.test(e.message), JSON.stringify(v));
  }
  const abs = path.join(tmpdir(), 'pcnx-dl');
  assert.equal(defaultDownloads({ env: { PCNX_DOWNLOADS_DIR: abs }, codeDir: 'C:\\code' }), path.resolve(abs));
});

test('retention CLI exits 1 with a message, and prints nothing, for a relative --state, --downloads or PCNX_DOWNLOADS_DIR', () => {
  // Each case is refused before any state or download folder is opened.
  const script = fileURLToPath(new URL('./retention.mjs', import.meta.url));
  const state = path.join(tmpdir(), 'pcnx-state-not-used');
  const cases = [
    { args: ['--state', 'rel\\state'], env: {}, message: '--state must be a fully qualified path' },
    { args: ['--state', state, '--downloads', 'C:dl'], env: {}, message: '--downloads must be a fully qualified path' },
    { args: ['--state', state], env: { PCNX_DOWNLOADS_DIR: 'rel\\dl' }, message: 'PCNX_DOWNLOADS_DIR must be a fully qualified path' },
  ];
  for (const c of cases) {
    const env = { ...process.env };
    delete env.PCNX_DOWNLOADS_DIR;
    Object.assign(env, c.env);
    const r = spawnSync(process.execPath, [script, ...c.args], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(c.message));
    assert.equal(r.stdout, '');
  }
});
