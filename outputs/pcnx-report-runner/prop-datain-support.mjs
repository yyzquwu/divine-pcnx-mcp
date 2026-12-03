// Helpers for the datain bug properties (prop-datain-*.test.mjs). Development-only; nothing in the service imports this file.
// Invented data only: synthetic ids look like 000999, names are made up. Reuses the invariant agent's CSV writer.
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fc} from './prop.mjs';
import {serializeCsv} from './proof-datain-support.mjs';
import {inspectCsv} from './csv.mjs';
import {reportById} from './catalog.mjs';
import {provider} from './report.mjs';
import {Store} from './store.mjs';

export {serializeCsv};

// CSV bytes for a table, optionally as UTF-16LE with its BOM (PCNX/Crystal writes both).
export function csvBytes(table, {utf16 = false, ...opts} = {}) {
  const text = serializeCsv(table, opts);
  return utf16 ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) : Buffer.from(text, 'utf8');
}
export const writerOptions = fc.record({
  quote: fc.constantFrom('minimal', 'all'), eol: fc.constantFrom('\r\n', '\n', '\r'), trailing: fc.boolean(), bom: fc.boolean(), utf16: fc.boolean()
});

// Cell text biased to everything that broke line splitting: quotes, commas, CR, LF, tabs, leading zeros, empty, unicode.
export const HARD = ['a', 'Z', 'x', '0', '1', '9', ',', '"', '\r', '\n', ' ', '\t', 'é', '—', "'", '(', ')'];
export const hardCell = (maxLength = 8) => fc.string({unit: fc.constantFrom(...HARD), maxLength});
// Numeric source ids with leading zeros kept (000999 style).
export const idText = fc.tuple(fc.nat({max: 4}), fc.integer({min: 1, max: 999999})).map(([z, n]) => '0'.repeat(z) + n);

// One shared in-memory store and temp folder per test file; ingest() runs the real acceptance pipeline:
// csv.mjs inspectCsv (as report.mjs readExport does) and then store.mjs ingest with matching export metadata.
export async function pipeline() {
  const dir = await mkdtemp(path.join(tmpdir(), 'prop-datain-'));
  const store = new Store(':memory:');
  let n = 0;
  return {
    dir, store,
    async close() { try { store.close(); } catch { /* already closed */ } await rm(dir, {recursive: true, force: true}); },
    // Resolves with the saved batch, or rejects (inspectCsv refusal or ingest refusal).
    async ingest(report, bytes, {start_date = '2026-01-01', end_date = '2026-01-31', programs = ['ALL'], date_basis} = {}) {
      const id = `prop-datain-${process.pid}-${++n}`, name = `${id}.csv`;
      const csv = inspectCsv(bytes, reportById(report));
      await writeFile(path.join(dir, name), bytes);
      const filters = {report, start_date, end_date, programs, format: 'csv', ...(date_basis ? {date_basis} : {})};
      await writeFile(path.join(dir, `${name}.json`), JSON.stringify({report, provider, start_date, end_date, programs, records: csv.records, generated_at: new Date().toISOString()}));
      return store.ingest({id, filters, state: 'running', result: {name, records: csv.records, format: 'csv'}}, dir);
    },
    patids(batch) { return store.db.prepare('SELECT patid FROM rows WHERE batch=? ORDER BY seq').all(batch).map(r => r.patid); },
    savedRows(batch) { return store.db.prepare('SELECT d FROM rows WHERE batch=? ORDER BY seq').all(batch).map(r => JSON.parse(r.d)); }
  };
}
// true when the pipeline accepted the file, false when it refused it.
export const accepted = p => p.then(() => true, () => false);
