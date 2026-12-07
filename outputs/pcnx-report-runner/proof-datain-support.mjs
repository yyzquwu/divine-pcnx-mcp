// Helpers for the datain invariant proofs (proof-datain-*.test.mjs). Development-only; nothing in the service imports this file.
// Invented data only: synthetic ids look like 000999, names are made up.
import {Store, key} from './store.mjs';

// Reference RFC 4180 writer used to state the parser's round-trip law. csv.mjs has no writer of its own, so the law is
// "parseCsv inverts every faithful encoding of a table". A row with zero cells cannot be written in CSV and is excluded.
//   quote: 'minimal' quotes only where the grammar needs it; 'all' quotes every cell.
//   eol: '\r\n' | '\n' | '\r'; trailing: end the text with eol; bom: prefix U+FEFF.
export function serializeCsv(table, {quote = 'minimal', eol = '\r\n', trailing = true, bom = false} = {}) {
  const cell = (s, ri, ci, row) => {
    const need = quote === 'all' || /[",\r\n]/.test(s) || (s === '' && row.length === 1) || (ri === 0 && ci === 0 && s.startsWith('﻿'));
    return need ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = table.map((row, ri) => row.map((s, ci) => cell(s, ri, ci, row)).join(',')).join(eol);
  return (bom ? '﻿' : '') + body + (trailing && table.length ? eol : '');
}

// Gregorian calendar reference, independent of Date.
export const isLeap = y => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
export const daysIn = (y, m) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
export const validYmd = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m);
export const ymd = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// Saved-snapshot seeding for identity-match (same table layout the store creates).
export function seedSnapshot(s, id, report, rows, {start = '2026-01-01', end = '2026-11-10', at = new Date().toISOString(), programs = ['ALL']} = {}) {
  const filters = {report, start_date: start, end_date: end, programs, format: 'csv'};
  const b = {id, report, filters, generated_at: at, records: rows.length, columns: [...new Set(rows.flatMap(Object.keys))].filter(k => k !== 'patid'), sha256: 'd'.repeat(64), empty: !rows.length};
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), at, JSON.stringify(b));
  s.save({id, filters, state: 'complete'});
  rows.forEach((r, i) => { const {patid, ...d} = r; s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, i, patid, '', '', '', null, JSON.stringify(d)); });
}
export const memoryStore = () => new Store(':memory:');

// Fake event target with on/off/emit and a listener count, enough for download.mjs.
export class Emitter {
  constructor(name) { this.name = name; this.handlers = new Map(); }
  on(e, f) { (this.handlers.get(e) ?? this.handlers.set(e, []).get(e)).push(f); return this; }
  off(e, f) { const l = this.handlers.get(e); if (l) { const i = l.indexOf(f); if (i >= 0) l.splice(i, 1); } return this; }
  emit(e, ...a) { for (const f of [...(this.handlers.get(e) ?? [])]) f(...a); }
  count() { let n = 0; for (const l of this.handlers.values()) n += l.length; return n; }
}

// Every permutation of a short list.
export function* permutations(list) {
  if (list.length <= 1) { yield [...list]; return; }
  for (let i = 0; i < list.length; i++) for (const p of permutations([...list.slice(0, i), ...list.slice(i + 1)])) yield [list[i], ...p];
}
