// Datain bug properties: catalog request validation for the plans/drafts reports and derived status/site columns
// (report.mjs validate with catalog-plans-drafts.mjs entries; derived-columns.mjs through store.mjs ingest and query).
// Invented data only. Node-only.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {validate, programs} from './report.mjs';
import {reports, reportById} from './catalog.mjs';
import {todayPacific} from './catalog-plans-drafts.mjs';
import {csvBytes, pipeline} from './prop-datain-support.mjs';

let P;
before(async () => { P = await pipeline(); });
after(async () => { await P.close(); });

const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// ---- B-DOC-083 ---------------------------------------------------------------------------------------------------------
// The clock is read, not set: each run takes today (Pacific) before and after validate and is skipped if the day changed.
test('B-DOC-083 | for every catalog report and date pair around today (Pacific), validate accepts iff start <= end and, for a report whose end date is an as-of date or capped at today (documents-in-draft), end <= today; future end dates stay accepted for every other report', () => {
  const drafts = reportById('documents-in-draft');
  assert.equal(drafts.form, 'Documents in Draft and for Co Signature'); assert.equal(drafts.form_id, 'USER_Report114');
  assert.equal(drafts.end_max_today, true); assert.equal(typeof drafts.end, 'string'); assert.equal(typeof drafts.start, 'string');
  fc.assert(fc.property(fc.constantFrom(...reports.map(r => r.id)), fc.integer({min: -40, max: 5}), fc.integer({min: -40, max: 5}), (id, a, b) => {
    const today = todayPacific(), spec = reportById(id);
    const v = {report: id, start_date: addDays(today, a), end_date: addDays(today, b), programs: ['ALL'], ...(spec.date_bases ? {date_basis: Object.keys(spec.date_bases)[0]} : {})};
    let got; try { validate(v); got = 'ok'; } catch (e) { got = e.code; }
    if (todayPacific() !== today) return;
    const capped = spec.end === null || spec.end_max_today === true;
    const want = v.start_date > v.end_date ? 'INVALID_RANGE' : capped && v.end_date > today ? 'INVALID_DATE' : 'ok';
    assert.equal(got, want, JSON.stringify(v));
  }), {examples: [['documents-in-draft', 0, 1], ['documents-in-draft', 0, 0], ['problem-list-reminder', 0, 5], ['documents-in-draft', 1, 0]]});
});

// ---- B-DOC-101: status/site filters on new captures and on old captures stored with empty derived columns -------------
const PS_HEAD = ['Client ID', 'Date of Service', 'Date Billed', 'CPT Code', 'Voided?', 'Status', 'Contracting Provider Program'];
const layouts = {
  'progress-note-status': {status: 'Form Status', head: ['Patient ID', 'Patient Name', 'Date of Service', 'Form Status'], pre: [['Progress Note Status Report']], row: (id, s) => [id, 'Sample', '01/05/2026', s]},
  'discharge-reason': {status: 'Form Status', head: ['PATID', 'Patient Name', 'Date of Discharge', 'Form Status'], pre: [['Discharge Reason Report'], ['Parameters Selected: 01/01/2026 - 01/31/2026']], row: (id, s) => [id, 'Sample', '01/05/2026', s]},
  'provider-services-closed': {status: 'Status', site: 'Contracting Provider Program', head: PS_HEAD, pre: [['Provider Services Detail Report', 'Batch Status: Closed']], row: (id, s, p) => [id, '01/05/2026', '01/06/2026', 'H0001', 'No', s, p]},
  'provider-services-submitted': {status: 'Status', site: 'Contracting Provider Program', head: PS_HEAD, pre: [['Provider Services Detail Report', 'Batch Status: Open']], row: (id, s, p) => [id, '01/05/2026', '01/06/2026', 'H0001', 'No', s, p]}
};
const words = ['final', 'Draft', 'CLOSED', 'in progress', 'Routed for Approval', 'Pending'];
const flipCase = (s, mask) => [...s].map((c, i) => (mask >> (i % 30)) & 1 ? c.toUpperCase() : c.toLowerCase()).join('');
const pad = fc.constantFrom('', ' ', '  ');
// Covered domain: values whose internal whitespace is single spaces (leading/trailing spaces allowed). The wider domain (tabs,
// line breaks, double spaces) is DEFECT-DATAIN-08, fixed Dec 3 2026 (derived-columns.mjs fallbackSql calls the ingest norm).
const spaced = fc.tuple(fc.constantFrom(...words), fc.nat(), pad, pad).map(([w, m, l, r]) => l + flipCase(w, m) + r);
const messy = fc.tuple(fc.constantFrom(...words), fc.nat(), fc.constantFrom('', ' ', '\t', '\n', ' \t'), fc.constantFrom('', '\t', '\n', '\r\n'), fc.boolean())
  .map(([w, m, l, r, dbl]) => l + (dbl ? flipCase(w, m).replace(/ /g, '  ').replace(/^(\w+)$/, '$1\t') : flipCase(w, m)) + r);
const key = s => s.replace(/\s+/g, ' ').trim().toLowerCase();

async function filtersAgree(report, cells, filterField, pick, filterCase) {
  const L = layouts[report], ids = cells.map((_, i) => String(999 - i).padStart(6, '0'));
  const bytes = csvBytes([...L.pre, L.head, ...cells.map(([s, p], i) => L.row(ids[i], s, p))]);
  const fresh = await P.ingest(report, bytes), old = await P.ingest(report, bytes);
  P.store.db.prepare("UPDATE rows SET status='', site='' WHERE batch=?").run(old.id); // an old capture: derived columns never filled
  const target = cells[pick % cells.length][filterField === 'status' ? 0 : 1], value = flipCase(key(target), filterCase);
  fc.pre(value.trim() !== '');
  const q = id => P.store.query(report, {snapshot_id: id, [filterField]: ` ${value} `, limit: 500});
  const a = q(fresh.id), b = q(old.id), want = cells.filter(c => key(c[filterField === 'status' ? 0 : 1]) === key(target)).length;
  assert.equal(a.records, want, `new capture ${filterField}=${JSON.stringify(value)}`);
  assert.equal(b.records, want, `old capture ${filterField}=${JSON.stringify(value)}`);
  assert.deepEqual(b.rows, a.rows);
}
const capture = values => fc.tuple(fc.constantFrom(...Object.keys(layouts)), fc.array(fc.tuple(values, fc.constantFrom(...programs.slice(0, 5)).chain(p => fc.nat().map(m => flipCase(p, m)))), {minLength: 1, maxLength: 5}), fc.nat(), fc.nat(), fc.boolean());

test('B-DOC-101 | for every Progress Note Status, Discharge Reason and Provider Services capture and every status or site filter (any case, padded), the query returns every row whose value matches, and the same rows whether the capture was ingested with derived columns or (an old capture) left them empty', async () => {
  await fc.assert(fc.asyncProperty(capture(spaced), async ([report, cells, pick, fcase, bySite]) => {
    await filtersAgree(report, cells, bySite && layouts[report].site ? 'site' : 'status', pick, fcase);
  }), {examples: [[['progress-note-status', [['Final', programs[0]], ['Draft', programs[1]]], 0, 0, false]]]});
});
test('B-DOC-101 | TESTED | fixed Dec 3 2026 (DEFECT-DATAIN-08) | the same holds for status values with tabs, line breaks or double spaces (old captures filter like new ones)', async () => {
  await fc.assert(fc.asyncProperty(capture(messy), async ([report, cells, pick, fcase]) => { await filtersAgree(report, cells, 'status', pick, fcase); }), {numRuns: 60});
});
test('DEFECT-DATAIN-08 pin (query) | fixed Dec 3 2026: an old Discharge Reason capture whose Form Status is "Closed\\t" is found by status=Closed, as the new capture is, and groups under "Closed"', async () => {
  const L = layouts['discharge-reason'], bytes = csvBytes([...L.pre, L.head, L.row('000999', 'Closed\t')]);
  const fresh = await P.ingest('discharge-reason', bytes), old = await P.ingest('discharge-reason', bytes);
  P.store.db.prepare("UPDATE rows SET status='' WHERE batch=?").run(old.id);
  assert.equal(P.store.query('discharge-reason', {snapshot_id: fresh.id, status: 'Closed'}).records, 1);
  assert.equal(P.store.query('discharge-reason', {snapshot_id: old.id, status: 'Closed'}).records, 1);
  assert.deepEqual(P.store.query('discharge-reason', {snapshot_id: old.id}).groups.map(g => g.status), ['Closed']);
});
