// Shared fixtures for the store-area invariant proofs (proof-store*.test.mjs). Development only; invented data only.
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {key} from './store.mjs';
import {provider} from './report.mjs';
import {fc, RUNS} from './prop.mjs';

export async function tempDir(t, prefix = 'pcnx-proof-store-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, {recursive: true, force: true, maxRetries: 5}));
  return dir;
}

export const censusColumns = ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge'];
export const censusFilters = (extra = {}) => ({report: 'census', start_date: '2020-01-01', end_date: '2026-10-31', programs: ['ALL'], format: 'csv', ...extra});
const q = v => `"${String(v).replace(/"/g, '""')}"`;

// Writes an invented census CSV export plus its metadata sidecar and runs the real Store.ingest on it.
// rows: arrays of 6 cell strings in censusColumns order. Returns the batch.
export async function ingestCensus(store, dir, id, rows, {filters = censusFilters(), generatedAt = new Date(Date.now() - 600000).toISOString()} = {}) {
  const name = `census_${id}.csv`;
  const text = [q('Census Report'), censusColumns.map(q).join(','), ...rows.map(r => r.map(q).join(','))].join('\r\n') + '\r\n';
  await writeFile(path.join(dir, name), text);
  await writeFile(path.join(dir, `${name}.json`), JSON.stringify({report: filters.report, provider, start_date: filters.start_date, end_date: filters.end_date, records: rows.length, generated_at: generatedAt, programs: filters.programs}));
  const j = {id, filters, state: 'running', result: {name, records: rows.length}};
  store.save(j);
  return store.ingest(j, dir);
}

// Inserts a saved batch and its rows directly (the shape Store.ingest writes), as the existing comparison tests do.
export function seedBatch(store, id, rows, {report = 'census', filters: f = {}, columns, generatedAt = new Date(Date.now() - 600000).toISOString(), extra = {}} = {}) {
  const filters = {report, start_date: '2026-01-01', end_date: '2026-10-15', programs: ['ALL'], format: 'csv', ...f};
  const cols = columns ?? [...new Set(rows.flatMap(r => Object.keys(r.d ?? r)))];
  const b = {id, report, filters, generated_at: generatedAt, records: rows.length, unique_clients: new Set(rows.map(r => r.patid)).size, columns: cols, sha256: 'a'.repeat(64), empty: !rows.length, warnings: [], ...extra};
  store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), generatedAt, JSON.stringify(b));
  store.save({id, filters, state: 'complete', result: {snapshot_id: id}});
  const ins = store.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');
  rows.forEach((r, i) => ins.run(id, i, r.patid, '', '', '', null, JSON.stringify(r.d ?? r)));
  return b;
}

// Everything the store holds about one capture, byte for byte.
export function fingerprint(store, id) {
  return JSON.stringify({
    batch: store.db.prepare('SELECT id,report,k,at,d FROM batches WHERE id=?').get(id) ?? null,
    rows: store.db.prepare('SELECT batch,seq,patid,site,status,loc,end_date,d FROM rows WHERE batch=? ORDER BY seq').all(id),
    history: store.db.prepare('SELECT * FROM history_entries WHERE batch=? ORDER BY seq,slot').all(id),
  });
}

export function dump(db, tables = ['jobs', 'batches', 'rows', 'history_entries', 'archive_outbox', 'store_migrations', 'queue_review_hold']) {
  return Object.fromEntries(tables.map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map(r => ({...r}))]));
}

// Cell text for CSV round trips: any well-formed Unicode including quotes, commas, CR/LF and spaces, minus the few
// phrases the parsers give meaning to (empty-result markers and HTML sniffing).
const forbidden = /no\s+data\s+found|no\s+records\s+found|<!doctype\s+html|<html\b|<body\b/i;
export const cellArb = fc.oneof(
  {weight: 3, arbitrary: fc.string({unit: 'binary', maxLength: 12})},
  {weight: 2, arbitrary: fc.constantFrom('', ' ', '  x  ', 'a,b', '"', '""', 'line1\r\nline2', '\n', '0', '00', '007', 'null', 'é', 'é', ' ', '😀', 'Active', 'ACTIVE')},
).filter(s => s.isWellFormed() && !forbidden.test(s.replace(/\s+/g, ' ')) && !s.startsWith('﻿'));
// Digit-string identifiers with significant leading zeros (obviously synthetic).
export const patidArb = fc.oneof(fc.constantFrom('000999', '999', '0999', '00999', '7', '07', '0'), fc.stringMatching(/^0{0,3}[0-9]{1,6}$/));

// Run count for expensive (file-backed) properties: a small fixed number in the committed suite, the requested
// PCNX_PROP_RUNS when a deep hunt sets it.
export const runs = n => process.env.PCNX_PROP_RUNS ? RUNS : Math.min(RUNS, n);
