#!/usr/bin/env node
// Retention for the PCNX state directory. Dry run unless --apply is given.
//
//   node retention.mjs --state <stateDir> [--downloads <dir>] [--days 30] [--keep-backups 2] [--apply] [--vacuum]
//
// (a) Raw report files in downloads that are already published to the database archive. Downloads may live outside
//     the state dir: the default is the server's (PCNX_DOWNLOADS_DIR, else downloads beside the code). Files are only
//     removed when they resolve inside the state dir or that downloads root; a link at either root is refused.
//     Only removed when the archive outbox says 'published', the batch is older than --days,
//     the file is a regular file (not a link), and its bytes still match the sha256 recorded at
//     import. The JSON sidecar next to it is removed with it. --apply refuses while the
//     service's connection.json points at a live pid.
// (b) private/update-backups: keeps the newest --keep-backups entries by modification time.
// (c) SQLite job/batch/row records: REPORT ONLY. Older snapshots are still addressed by id
//     (snapshot comparisons, document parent links, history), so deleting them is a product
//     decision, not a retention default.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, realpath, rm, stat, unlink, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFullyQualified, envPath } from './paths.mjs';

const DAY = 86400000;
const USAGE = 'Usage: node retention.mjs --state <stateDir> [--downloads <dir>] [--days 30] [--keep-backups 2] [--apply] [--vacuum]';

// Same resolution as server.mjs: PCNX_DOWNLOADS_DIR when set, otherwise the downloads folder beside the code.
// A set but relative PCNX_DOWNLOADS_DIR throws (INVALID_CONFIG) rather than resolving against the cwd.
export const defaultDownloads = ({ env = process.env, codeDir = path.dirname(fileURLToPath(import.meta.url)) } = {}) =>
  path.resolve(envPath('PCNX_DOWNLOADS_DIR', env) || path.join(codeDir, 'downloads'));

// CLI --state and --downloads must be fully qualified; a relative value would resolve against the cwd.
export function checkCliPaths(opts) {
  for (const [flag, value] of [['--state', opts.stateDir], ['--downloads', opts.downloads]]) {
    if (value !== undefined && !isFullyQualified(value)) {
      throw new Error(`${flag} must be a fully qualified path (drive letter, UNC or device path); a relative or root-relative value is refused.\n${USAGE}`);
    }
  }
  return opts;
}

export function parseArgs(argv) {
  const o = { stateDir: null, days: 30, keepBackups: 2, apply: false, vacuum: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value.\n${USAGE}`); return argv[++i]; };
    if (a === '--state') o.stateDir = next();
    else if (a === '--downloads') o.downloads = next();
    else if (a === '--days') o.days = intArg(a, next(), 1);
    else if (a === '--keep-backups') o.keepBackups = intArg(a, next(), 0);
    else if (a === '--apply') o.apply = true;
    else if (a === '--vacuum') o.vacuum = true;
    else throw new Error(`Unknown argument ${a}.\n${USAGE}`);
  }
  if (!o.stateDir) throw new Error(`--state is required.\n${USAGE}`);
  return o;
}

// --days and --keep-backups (the only numeric flags). A value refused before Dec 3 2026 keeps its message. DEFECT-STORE-05:
// a value must also be plain ASCII decimal digits, so a blank or padded value (once read as 0: --keep-backups "" with --apply
// removed every update backup), a sign, an exponent, a decimal point or hex/octal/binary is refused, before anything runs.
function intArg(name, value, min) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}.`);
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be written as plain decimal digits (no sign, spaces, exponent, decimal point or hex); got ${JSON.stringify(value)}.\n${USAGE}`);
  return n;
}

const isAlive = pid => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

async function exists(p) { try { await access(p); return true; } catch { return false; } }

async function sha256File(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    createReadStream(file).on('data', d => hash.update(d)).on('end', resolve).on('error', reject);
  });
  return hash.digest('hex');
}

// First link (symlink or junction) on the way from dir up to stateRoot, inclusive; null if none.
async function linkedAncestor(dir, stateRoot) {
  for (let p = dir; ; p = path.dirname(p)) {
    if ((await lstat(p).catch(() => null))?.isSymbolicLink()) return p;
    if (p === stateRoot || path.dirname(p) === p) return null;
  }
}

// Deletion guard: returns a reason when target is a link or resolves outside every canonical root it may live under.
async function unsafeTarget(target, roots) {
  if ((await lstat(target)).isSymbolicLink()) return 'is a link';
  const real = await realpath(target);
  return roots.some(root => real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) ? null : 'resolves outside the state or downloads directory';
}

// The downloads root is a trusted location only when it is itself a real folder. A link there could point anywhere, so it
// is refused, the same way a linked update-backups folder is. Files beneath it then fall outside every root and are skipped.
async function downloadsRoot(dir) {
  const st = await lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st) return { real: null, refused: null };
  if (st.isSymbolicLink()) return { real: null, refused: `${dir} is a link` };
  if (!st.isDirectory()) return { real: null, refused: `${dir} is not a folder` };
  return { real: await realpath(dir), refused: null };
}

// Sums regular-file bytes without following links. Reports whether any link was seen.
async function treeSize(p) {
  const st = await lstat(p);
  if (st.isSymbolicLink()) return { bytes: 0, links: true };
  if (!st.isDirectory()) return { bytes: st.size, links: false };
  let bytes = 0, links = false;
  for (const e of await readdir(p)) {
    const r = await treeSize(path.join(p, e));
    bytes += r.bytes; links ||= r.links;
  }
  return { bytes, links };
}

export const fmtBytes = n => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
};

// Core. Returns a structured report; performs deletions only when apply is true.
export async function runRetention({ stateDir, downloads = defaultDownloads(), days = 30, keepBackups = 2, apply = false, vacuum = false, now = Date.now() }) {
  const privateDir = path.join(path.resolve(stateDir), 'private');
  const dbFile = path.join(privateDir, 'reports.sqlite');
  if (!(await exists(dbFile))) throw new Error(`No reports.sqlite under ${privateDir}.`);
  const stateRoot = path.resolve(stateDir);
  const stateReal = await realpath(stateRoot);
  const dl = await downloadsRoot(path.resolve(downloads));
  const rawRoots = [stateReal, ...(dl.real ? [dl.real] : [])];
  const conn = await readFile(path.join(privateDir, 'connection.json'), 'utf8').then(JSON.parse, () => null);
  const serviceRunning = !!conn?.pid && isAlive(conn.pid);
  if (apply && serviceRunning) throw new Error(`The PCNX service appears to be running (pid ${conn.pid}). Stop it while idle, then run --apply again.`);

  const cutoff = new Date(now - days * DAY).toISOString();
  const db = new DatabaseSync(dbFile, { readOnly: !apply });
  db.exec('PRAGMA busy_timeout=5000;');
  const report = {
    mode: apply ? 'apply' : 'dry-run', state: path.resolve(stateDir), downloads: path.resolve(downloads), cutoff, days, keep_backups: keepBackups,
    service_running: serviceRunning, raw_files: {}, update_backups: {}, sqlite: {}, vacuum: null, errors: [],
  };
  try {
    const hasOutbox = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='archive_outbox'").get();
    if (!hasOutbox) throw new Error('archive_outbox is missing. Start the PCNX service once so the store migrates, then rerun.');

    // (a) raw downloads linked to published batches
    const published = db.prepare(`SELECT b.id, b.at, json_extract(b.d,'$.source_file') AS source_file, json_extract(b.d,'$.sha256') AS sha256
      FROM batches b JOIN archive_outbox o ON o.snapshot_id=b.id WHERE o.state='published' AND b.at < ? ORDER BY b.at`).all(cutoff);
    const raw = { candidates: [], gone: 0, bytes: 0, sidecar_bytes: 0, downloads_refused: dl.refused, skipped: { not_regular_file: 0, hash_mismatch: 0, relative_path: 0, outside_state: 0 } };
    if (dl.refused) report.errors.push(`downloads refused: ${dl.refused}`);
    const inspectRaw = async row => {
      if (!row.source_file || !isFullyQualified(row.source_file)) { raw.skipped.relative_path++; return; }
      let st;
      try { st = await lstat(row.source_file); } catch (e) { if (e.code === 'ENOENT') { raw.gone++; return; } throw e; }
      if (!st.isFile()) { raw.skipped.not_regular_file++; return; }
      if (await unsafeTarget(row.source_file, rawRoots)) { raw.skipped.outside_state++; return; }
      if (row.sha256 && (await sha256File(row.source_file)) !== row.sha256) { raw.skipped.hash_mismatch++; return; }
      const sidecar = `${row.source_file}.json`;
      const sc = await lstat(sidecar).catch(() => null);
      const sidecarOk = !!sc?.isFile() && !(await unsafeTarget(sidecar, rawRoots));
      return { batch: row.id, file: row.source_file, bytes: st.size, sidecar: sidecarOk ? sidecar : null, sidecar_bytes: sidecarOk ? sc.size : 0 };
    };
    const scanWidth = apply ? 1 : 8;
    for (let i = 0; i < published.length; i += scanWidth) {
      const inspected = await Promise.allSettled(published.slice(i, i + scanWidth).map(inspectRaw));
      for (const result of inspected) {
        if (result.status === 'rejected') throw result.reason;
        const candidate = result.value;
        if (!candidate) continue;
        raw.candidates.push(candidate);
        raw.bytes += candidate.bytes; raw.sidecar_bytes += candidate.sidecar_bytes;
      }
    }
    // Left join so batches without an outbox row are visible, not silently dropped.
    const byState = db.prepare(`SELECT COALESCE(o.state,'(no outbox row)') s, COUNT(*) n FROM batches b LEFT JOIN archive_outbox o ON o.snapshot_id=b.id WHERE b.at < ? GROUP BY s`).all(cutoff);
    raw.batches_older_by_state = Object.fromEntries(byState.map(r => [r.s, r.n]));
    raw.kept_unpublished = Object.fromEntries(byState.filter(r => r.s !== 'published').map(r => [r.s, r.n]));
    if (apply) {
      raw.removed = 0; raw.removed_bytes = 0;
      for (const c of raw.candidates) {
        try {
          const why = await unsafeTarget(c.file, rawRoots);
          if (why) throw new Error(why);
          await unlink(c.file); raw.removed++; raw.removed_bytes += c.bytes;
          if (c.sidecar) {
            if (await unsafeTarget(c.sidecar, rawRoots)) throw new Error(`sidecar ${c.sidecar} is unsafe`);
            await unlink(c.sidecar);
          }
        } catch (e) { report.errors.push(`raw ${c.file}: ${e.code || e.message}`); }
      }
    }
    report.raw_files = raw;

    // (b) update backups
    const ubDir = path.join(privateDir, 'update-backups');
    const ub = { keep: keepBackups, entries: 0, candidates: [], bytes: 0, skipped_links: [], refused: null };
    const ubLink = await linkedAncestor(ubDir, stateRoot);
    if (ubLink) {
      ub.refused = `${ubLink} is a link`;
      report.errors.push(`update-backups refused: ${ub.refused}`);
    } else if (await exists(ubDir)) {
      const items = [];
      for (const name of await readdir(ubDir)) {
        const p = path.join(ubDir, name);
        const st = await lstat(p);
        items.push({ name, path: p, mtime: st.mtimeMs });
      }
      items.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
      ub.entries = items.length;
      for (const it of items.slice(keepBackups)) {
        const size = await treeSize(it.path);
        if (size.links || await unsafeTarget(it.path, [stateReal])) { ub.skipped_links.push(it.name); continue; }
        ub.candidates.push({ name: it.name, bytes: size.bytes });
        ub.bytes += size.bytes;
      }
      if (apply) {
        ub.removed = 0;
        for (const c of ub.candidates) {
          try {
            const why = await unsafeTarget(path.join(ubDir, c.name), [stateReal]);
            if (why) throw new Error(why);
            await rm(path.join(ubDir, c.name), { recursive: true, force: false }); ub.removed++;
          }
          catch (e) { report.errors.push(`update-backup ${c.name}: ${e.code || e.message}`); }
        }
      }
    }
    report.update_backups = ub;

    // (c) SQLite: report only
    const linked = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(length(b.d)),0) bytes FROM batches b JOIN archive_outbox o ON o.snapshot_id=b.id WHERE o.state='published' AND b.at < ?`).get(cutoff);
    const rowCount = db.prepare(`SELECT COUNT(*) n FROM rows r JOIN batches b ON b.id=r.batch JOIN archive_outbox o ON o.snapshot_id=b.id WHERE o.state='published' AND b.at < ?`).get(cutoff);
    const histCount = db.prepare(`SELECT COUNT(*) n FROM history_entries h JOIN batches b ON b.id=h.batch JOIN archive_outbox o ON o.snapshot_id=b.id WHERE o.state='published' AND b.at < ?`).get(cutoff);
    const jobCount = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(length(j.d)),0) bytes FROM jobs j JOIN batches b ON b.id=j.id JOIN archive_outbox o ON o.snapshot_id=b.id WHERE o.state='published' AND b.at < ?`).get(cutoff);
    const span = db.prepare('SELECT MIN(at) oldest, MAX(at) newest, COUNT(*) n FROM batches').get();
    const dbBytes = (await stat(dbFile)).size;
    const freelist = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const pageSize = db.prepare('PRAGMA page_size').get().page_size;
    report.sqlite = {
      report_only: true, batches_total: span.n, oldest_batch_at: span.oldest, newest_batch_at: span.newest,
      published_batches: linked.n, approx_batch_json_bytes: linked.bytes, rows: rowCount.n, history_entries: histCount.n,
      linked_jobs: jobCount.n, approx_job_json_bytes: jobCount.bytes, db_bytes: dbBytes, free_bytes: freelist * pageSize,
    };
    if (apply && vacuum) {
      const before = dbBytes;
      db.exec('VACUUM');
      report.vacuum = { before_bytes: before, after_bytes: (await stat(dbFile)).size };
    } else if (vacuum) {
      report.vacuum = { skipped: 'dry run; use --apply --vacuum' };
    }
  } finally {
    db.close();
  }
  return report;
}

export function formatReport(r) {
  const L = [];
  L.push(`Retention ${r.mode === 'apply' ? 'APPLIED' : 'dry run (nothing removed)'} for ${r.state}`);
  L.push(`Cutoff ${r.cutoff} (${r.days} days); keep newest ${r.keep_backups} update backups.`);
  if (r.service_running) L.push('Note: the PCNX service appears to be running; dry-run figures can change.');
  const f = r.raw_files;
  const verb = r.mode === 'apply' ? 'removed' : 'would remove';
  L.push(`(a) Raw downloads already archive-published: ${f.candidates.length} files, ${fmtBytes(f.bytes)} (+ ${fmtBytes(f.sidecar_bytes)} sidecars) -> ${verb}${r.mode === 'apply' ? ` ${f.removed}` : ''}.`);
  L.push(`    downloads root ${r.downloads}${f.downloads_refused ? ` (refused: ${f.downloads_refused})` : ''}.`);
  L.push(`    skipped: not a regular file ${f.skipped.not_regular_file}, bytes differ from import hash ${f.skipped.hash_mismatch}, relative path ${f.skipped.relative_path}, outside state or downloads dir or link ${f.skipped.outside_state}; already gone ${f.gone}; batches older than cutoff by archive state ${JSON.stringify(f.batches_older_by_state)}.`);
  const u = r.update_backups;
  L.push(`(b) private/update-backups: ${u.entries} entries; ${verb} ${u.candidates.length} (${fmtBytes(u.bytes)})${r.mode === 'apply' ? ` -> removed ${u.removed}` : ''}${u.skipped_links.length ? `; skipped with links: ${u.skipped_links.join(', ')}` : ''}${u.refused ? `; refused: ${u.refused}` : ''}.`);
  const s = r.sqlite;
  L.push(`(c) SQLite (report only, nothing deleted): ${s.batches_total} batches (${s.oldest_batch_at ?? 'none'} .. ${s.newest_batch_at ?? 'none'}); ${s.published_batches} published batches older than cutoff, ${s.rows} rows, ${s.history_entries} history entries, ${s.linked_jobs} linked jobs (~${fmtBytes(s.approx_batch_json_bytes + s.approx_job_json_bytes)} JSON).`);
  L.push(`    database file ${fmtBytes(s.db_bytes)}; free pages ${fmtBytes(s.free_bytes)}.`);
  if (r.vacuum) L.push(`VACUUM: ${r.vacuum.skipped ? r.vacuum.skipped : `${fmtBytes(r.vacuum.before_bytes)} -> ${fmtBytes(r.vacuum.after_bytes)}`}`);
  if (r.errors.length) L.push(`Errors (${r.errors.length}): ${r.errors.slice(0, 10).join('; ')}`);
  return L.join('\n');
}

async function main(argv) {
  const opts = checkCliPaths(parseArgs(argv));
  const report = await runRetention(opts);
  process.stdout.write(formatReport(report) + '\n');
  if (report.errors.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
