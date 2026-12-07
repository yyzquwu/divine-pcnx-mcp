// Shared helpers for the store-area bug properties (prop-store*.test.mjs). Development only; invented data only.
// Store-building helpers come from the invariant agent's proof-store-support.mjs and are re-exported here.
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {Store} from './store.mjs';
import {provider} from './report.mjs';
import {fc} from './prop.mjs';
export {tempDir, seedBatch, ingestCensus, censusColumns, censusFilters, cellArb, patidArb, runs, dump, fingerprint} from './proof-store-support.mjs';

// One in-memory Store for a whole test, closed after it.
export const memStore = t => { const s = new Store(':memory:'); t.after(() => s.close()); return s; };

// Unique ids across one process, so many generated cases can share one store.
let counter = 0;
export const uid = (p = 'x') => `${p}${++counter}`;

const q = v => `"${String(v).replace(/"/g, '""')}"`;
// A CSV text from rows of cells (any line ending CRLF), as PCNX Crystal exports are written.
export const csvText = rows => rows.map(r => r.map(q).join(',')).join('\r\n') + '\r\n';

// Ingest arbitrary CSV lines for one report through the real Store.ingest (metadata sidecar written to match).
export async function ingestText(store, dir, id, filters, lines, records, extraMeta = {}) {
  const name = `${filters.report}_${id}.csv`;
  await writeFile(path.join(dir, name), csvText(lines));
  await writeFile(path.join(dir, `${name}.json`), JSON.stringify({report: filters.report, provider, start_date: filters.start_date, end_date: filters.end_date, records, generated_at: new Date(Date.now() - 600000).toISOString(), programs: filters.programs, ...extraMeta}));
  const j = {id, filters, state: 'running', result: {name, records}};
  store.save(j);
  return store.ingest(j, dir);
}

// M/D/YYYY text for a day offset from 2026-01-01 (PCNX date cells).
export const mdy = day => { const d = new Date(Date.UTC(2026, 0, 1) + day * 86400000); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`; };
export const ymdOf = day => new Date(Date.UTC(2026, 0, 1) + day * 86400000).toISOString().slice(0, 10);

// Deep equality as a boolean, for use inside fc properties.
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export {fc};
