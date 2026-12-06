// Datain bug properties: CSV parsing, checking and ingest (csv.mjs, store.mjs ingest, catalog-plans-drafts.mjs columns).
// Each test generalises one or more past bugs (B-DOC-*, B-HIST-*); see reports\bugs-datain.md in the pcnx-x100 work folder.
// Invented data only. Node-only; runs in a few seconds at the default 200 runs.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fc} from './prop.mjs';
import {inspectCsv, dateScope, parseCsv, decodeCsv, printedScopeVerdict, preambleCells, PRINTED_SCOPE_LABELS, csvRowVerdict, CSV_ROW_CHECKS, CSV_ROW_LAYOUT_REPORTS, CSV_ROW_KINDS} from './csv.mjs';
import {inspectHistory, medCols, dxCols} from './history.mjs';
import {reportById} from './catalog.mjs';
import {provider, programs, readExport, ReportError} from './report.mjs';
import {requiredColumns} from './catalog-plans-drafts.mjs';
import {validYmd, ymd} from './proof-datain-support.mjs';
import {csvBytes, writerOptions, hardCell, idText, pipeline, accepted} from './prop-datain-support.mjs';

let P;
before(async () => { P = await pipeline(); });
after(async () => { await P.close(); });

const PNS = reportById('progress-note-status');
const PNS_HEAD = ['Patient ID', 'Patient Name', 'Date of Service', 'Form Status'];
const preamble = (title = 'Progress Note Status Report') => [[title], ['Date Range: 01/01/2026 - 01/31/2026']];

// ---- B-DOC-096: the real parser, end to end through inspectCsv -------------------------------------------------------
const row096 = fc.tuple(idText, hardCell(), hardCell(), hardCell());
test('B-DOC-096 | for every table of client rows whose cells mix quotes, commas, CR, LF, tabs, empty cells and unicode, written with any quoting, line ending, BOM and UTF-8/UTF-16LE, inspectCsv returns exactly those rows (identifier zeros kept) as its data rows', () => {
  fc.assert(fc.property(fc.array(row096, {minLength: 1, maxLength: 6}), writerOptions, (rows, opt) => {
    const csv = inspectCsv(csvBytes([...preamble(), PNS_HEAD, ...rows], opt), PNS);
    assert.deepEqual(csv.dataRows, rows);
    assert.equal(csv.records, rows.length);
    assert.deepEqual(csv.dataRows.map(r => r[0]), rows.map(r => r[0]));
  }), {examples: [[[['0012', 'Sample, "Ana"', 'line one\r\nline two', 'Draft'], ['000999', '', ',', '"']], {quote: 'minimal', eol: '\r\n', trailing: true, bom: true, utf16: false}]]});
});

// ---- B-DOC-097: every row kept, dates classified like a reference calendar --------------------------------------------
const day = fc.record({y: fc.integer({min: 2025, max: 2027}), m: fc.integer({min: 1, max: 12}), d: fc.integer({min: 1, max: 31})}).filter(({y, m, d}) => validYmd(y, m, d));
const dateCell = fc.oneof(
  fc.tuple(day, fc.boolean(), fc.constantFrom('', ' 10:00 AM', '\t08:15'), fc.constantFrom('', ' ', '  ')).map(([{y, m, d}, pad, time, sp]) =>
    `${sp}${pad ? String(m).padStart(2, '0') : m}/${pad ? String(d).padStart(2, '0') : d}/${y}${time}${sp}`),
  fc.constantFrom('2/30/2026', '2/29/2026', '2/29/2024', '13/01/2026', '0/5/2026', '1/0/2026', '1/2/26', '2026-01-05', '', 'N/A', '1/2/2026x', '01/31/2026', '1/1/2026', '12/31/2025', '2/1/2026')
);
// Reference: the first whitespace-free token must be M/D/YYYY (1-2 digit month and day, 4-digit year) naming a real day.
function classify(cell, start, end) {
  const t = cell.trim().split(/\s/)[0], parts = t.split('/');
  if (parts.length !== 3 || !/^\d{1,2}$/.test(parts[0]) || !/^\d{1,2}$/.test(parts[1]) || !/^\d{4}$/.test(parts[2])) return 'missing_or_unreadable';
  const [m, d, y] = parts.map(Number);
  if (!validYmd(y, m, d)) return 'missing_or_unreadable';
  const iso = ymd(y, m, d);
  return iso < start ? 'before_start' : iso > end ? 'after_end' : 'in_range';
}
// Two layouts: Progress Note Status (Date of Service) and the census (Site Admission Date; PCNX returns older admissions).
const scopeLayouts = {
  'progress-note-status': {field: 'Date of Service', table: rows => [...preamble(), PNS_HEAD, ...rows.map(([id, d]) => [id, 'Sample', d, 'Final'])]},
  census: {field: 'Site Admission Date', table: rows => [['Census Report'], ['Patient ID', 'Program', 'Site Admission Date'], ...rows.map(([id, d]) => [id, 'Site A', d])]}
};
test('B-DOC-097 | for every export (progress notes or census) and requested range, every client row is kept whatever its date, and dateScope classifies each row exactly as a reference calendar does (bounds, M/D vs MM/DD, times, two-digit years, impossible days, older admissions)', () => {
  fc.assert(fc.property(fc.constantFrom(...Object.keys(scopeLayouts)), fc.array(fc.tuple(idText, dateCell), {minLength: 1, maxLength: 8}), day, day, (report, rows, a, b) => {
    const [start, end] = [ymd(a.y, a.m, a.d), ymd(b.y, b.m, b.d)].sort(), L = scopeLayouts[report];
    const csv = inspectCsv(csvBytes(L.table(rows)), reportById(report));
    assert.equal(csv.records, rows.length);
    assert.deepEqual(csv.dataRows.map(r => r[0]), rows.map(r => r[0]));
    const want = {field: L.field, in_range: 0, before_start: 0, after_end: 0, missing_or_unreadable: 0};
    for (const [, d] of rows) want[classify(d, start, end)]++;
    assert.deepEqual(dateScope(csv, L.field, {start_date: start, end_date: end}), want);
  }), {examples: [
    ['progress-note-status', [['000999', '12/31/2025'], ['000998', '2/30/2026'], ['000997', '1/15/2026']], {y: 2026, m: 1, d: 1}, {y: 2026, m: 1, d: 31}],
    // test.mjs "census scope check retains and counts older admissions returned by PCNX"
    ['census', [['00123', '7/1/2024'], ['00456', '9/2/2026'], ['00789', '']], {y: 2026, m: 9, d: 1}, {y: 2026, m: 9, d: 21}]
  ]});
});

// ---- B-DOC-098: Provider Services empty exports and batch status --------------------------------------------------------
const PS_HEAD = ['Client ID', 'Date of Service', 'Date Billed', 'CPT Code', 'Voided?', 'Status', 'Contracting Provider Program'];
const psCase = fc.record({
  report: fc.constantFrom('provider-services-closed', 'provider-services-submitted'),
  label: fc.constantFrom('Open', 'Closed', 'Submitted', null),
  n: fc.nat({max: 3}),
  total: fc.constantFrom('absent', 'zero', 'n', 'n+1', 'blank', 'two-zero'),
  drop: fc.option(fc.nat({max: 4}), {nil: null}),
  placeholder: fc.boolean()
});
test('B-DOC-098 | for every Provider Services export (rows, Totals line, batch label, columns), the ingest pipeline accepts it iff the printed batch status matches the request and either it has client rows and no zero total, or no client rows, the five service columns and exactly one explicit "Services: 0" total', async () => {
  await fc.assert(fc.asyncProperty(psCase, async c => {
    const head = c.drop === null ? PS_HEAD : PS_HEAD.filter((_, i) => i !== c.drop);
    const w = head.length, row = id => [id, '01/05/2026', '01/06/2026', 'H0001', 'No', 'Closed', programs[1]].filter((_, i) => i !== c.drop);
    const t = {absent: null, zero: 0, n: c.n, 'n+1': c.n + 1, blank: '', 'two-zero': 0}[c.total];
    const table = [c.label ? ['Provider Services Detail Report', `Batch Status: ${c.label}`] : ['Provider Services Detail Report'], head,
      ...Array.from({length: c.n}, (_, i) => row(String(999 - i).padStart(6, '0'))),
      ...(c.placeholder ? [Array.from({length: w}, (_, i) => i === 4 ? 'No' : '')] : []),
      ...(t === null ? [] : c.total === 'two-zero' ? [['Totals:', 'Services: 0'], ['Totals:', 'Services: 0']] : [['Totals:', `Services: ${t}`]])];
    const spec = reportById(c.report);
    const statusOk = spec.status === 'Closed' ? c.label === 'Closed' : ['Open', 'Submitted'].includes(c.label);
    const zero = c.total === 'zero' || (c.total === 'n' && c.n === 0);
    // Client ID (column 0) is the identifier header; the five service columns are the zero-total proof (csv.mjs).
    const serviceCols = c.drop === null;
    const want = statusOk && (c.n > 0 ? !zero && c.drop !== 0 : zero && serviceCols);
    const got = await accepted(P.ingest(c.report, csvBytes(table)));
    assert.equal(got, want, JSON.stringify(c));
  }), {examples: [[{report: 'provider-services-submitted', label: 'Open', n: 0, total: 'zero', drop: null, placeholder: true}], [{report: 'provider-services-closed', label: 'Closed', n: 1, total: 'zero', drop: null, placeholder: false}], [{report: 'provider-services-submitted', label: 'Open', n: 0, total: 'absent', drop: null, placeholder: true}]]});
});

// ---- B-DOC-099: financial eligibility audit rows --------------------------------------------------------------------------
const FE_HEAD = ['Client', 'Audit Value', 'Date of Change', 'Episode Number', 'Guarantor', 'Guarantor Plan', 'Plan Level Start Date', 'Plan Level End Date', 'Coverage Effective Date', 'Coverage Expiration Date', 'Previous Guarantor'];
const feRow = fc.tuple(idText, fc.constantFrom('Add', 'Edit', 'Delete', 'Review', 'EDIT', 'review'), fc.array(hardCell(6), {minLength: 8, maxLength: 8}))
  .map(([id, action, prior]) => [`Example, Alpha (${id})`, action, '01/05/2026', ...prior]);
test('B-DOC-099 | for every financial-eligibility audit export, one damaged action row (a missing or extra cell, a non-numeric or unbracketed client ID) makes the ingest pipeline refuse it, and an undamaged export is saved with every prior value unchanged and every client ID exact', async () => {
  await fc.assert(fc.asyncProperty(fc.array(feRow, {minLength: 1, maxLength: 4}), fc.constantFrom('none', 'dropLast', 'addCell', 'letterId', 'noParens', 'spacedId'), fc.nat(), async (rows, damage, k) => {
    const i = k % rows.length, bad = rows.map(r => [...r]);
    const id = rows[i][0].match(/\((\d+)\)$/)[1];
    if (damage === 'dropLast') bad[i].pop();
    if (damage === 'addCell') bad[i].push('extra');
    if (damage === 'letterId') bad[i][0] = `Example, Alpha (${id}a)`;
    if (damage === 'noParens') bad[i][0] = `Example, Alpha ${id}`;
    if (damage === 'spacedId') bad[i][0] = `Example, Alpha ( ${id} )`;
    const run = P.ingest('financial-eligibility-change', csvBytes([['SAPC Financial Eligibility Change Report'], ['Changes for 01/01/2026 - 01/31/2026'], FE_HEAD, ...bad]));
    if (damage !== 'none') { assert.equal(await accepted(run), false, damage); return; }
    const b = await run;
    assert.deepEqual(P.savedRows(b.id), rows.map(r => Object.fromEntries(FE_HEAD.map((h, j) => [h, r[j]]))));
    assert.deepEqual(P.patids(b.id), rows.map(r => r[0].match(/\((\d+)\)$/)[1]));
  }), {examples: [[[['Example, Alpha (000999)', 'Edit', '01/05/2026', 'Old plan', '', '"x"', 'a,b', '', '', '', '']], 'letterId', 0]]});
});

// ---- B-DOC-100: one inspection feeds the saved metadata; the hash is of the original bytes ---------------------------------
test('B-DOC-100 | for every valid export (preamble, quoted line breaks, or an explicit empty marker), the saved snapshot hashes the original bytes and its record count and rows equal the single inspection of those bytes', async () => {
  await fc.assert(fc.asyncProperty(fc.array(row096, {maxLength: 5}), writerOptions, async (rows, opt) => {
    const table = rows.length ? [...preamble(), PNS_HEAD, ...rows] : [...preamble(), ['No Data Found for Selected Parameters'], PNS_HEAD];
    const bytes = csvBytes(table, opt), csv = inspectCsv(bytes, PNS), b = await P.ingest('progress-note-status', bytes);
    assert.equal(b.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(b.records, csv.records); assert.equal(b.records, rows.length);
    assert.deepEqual(P.savedRows(b.id), csv.dataRows.map(r => Object.fromEntries(PNS_HEAD.map((h, j) => [h, r[j]]))));
  }));
});

// ---- B-DOC-084: plans/drafts identifiers and required columns -------------------------------------------------------------
const DR_HEAD = ['Patient Name (ID)', 'Form', 'Program', 'Form Status', 'Note Date'];
const drName = fc.string({unit: fc.constantFrom('A', 'n', 'a', ' ', ',', '(', ')', '1', '2', '0', '-', "'"), maxLength: 12});
test('B-DOC-084 | for every Documents in Draft export, the saved ID of each row is exactly the trailing "(digits)" of its "Name (ID)" cell, leading zeros kept, whatever parentheses or digits the name holds; and dropping or renaming any one required column makes the ingest refuse it', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(drName, idText), {minLength: 1, maxLength: 4}), fc.option(fc.tuple(fc.nat(), fc.boolean()), {nil: null}), async (people, perturb) => {
    const head = [...DR_HEAD], src = [...DR_HEAD];
    if (perturb) {
      const req = requiredColumns['documents-in-draft'], j = head.indexOf(req[perturb[0] % req.length]);
      if (perturb[1]) { head.splice(j, 1); src.splice(j, 1); } else head[j] = head[j].toLowerCase() + ' x';
    }
    const rows = people.map(([name, id]) => ({'Patient Name (ID)': `${name.trim()} (${id})`, Form: 'Progress Note', Program: programs[2], 'Form Status': 'Draft', 'Note Date': '01/05/2026'}))
      .map(o => src.map(h => o[h]));
    const run = P.ingest('documents-in-draft', csvBytes([['Documents in Draft and for Co Signature'], ['Start Date: 01/01/2026 End Date: 01/31/2026'], head, ...rows]));
    if (perturb) { assert.equal(await accepted(run), false, JSON.stringify(head)); return; }
    const b = await run;
    assert.deepEqual(P.patids(b.id), people.map(([, id]) => id));
  }), {examples: [[[['Example (Alpha) 2nd', '000123'], ['Ann (12)', '000999']], null]]});
});

// ---- B-HIST-040 (open): the returned file's printed scope is never compared with the request ------------------------------
const scopeCase = fc.record({field: fc.constantFrom('year', 'month', 'provider', 'program'), site: fc.nat({max: programs.length - 2})});
function scopeFile({field, site}) {
  const prog = programs[site], other = programs[site + 1];
  const range = field === 'year' ? '01/01/2025 - 01/31/2025' : field === 'month' ? '02/01/2026 - 02/28/2026' : '01/01/2026 - 01/31/2026';
  return {prog, bytes: csvBytes([['Progress Note Status Report'], [`Date Range: ${range}`], [`Provider: ${field === 'provider' ? 'OTHER AGENCY, INC.' : provider}`], [`Program: ${field === 'program' ? other : prog}`],
    PNS_HEAD, ['000999', 'Sample', '01/15/2026', 'Final']])};
}
// The whole acceptance pipeline as a job runs it: report.mjs readExport with the request (csv.mjs inspectCsv and the printed
// scope check), then store.mjs ingest. A file readExport refuses never reaches ingest.
let fileNo = 0;
async function full(report, bytes, {start_date = '2026-01-01', end_date = '2026-01-31', programs: progs = ['ALL'], date_basis} = {}) {
  const file = path.join(P.dir, `full-${++fileNo}.csv.partial`);
  await writeFile(file, bytes);
  await readExport(file, 'csv', reportById(report), {report, start_date, end_date, programs: progs, format: 'csv', ...(date_basis ? {date_basis} : {})});
  return P.ingest(report, bytes, {start_date, end_date, programs: progs, date_basis});
}
const batchCount = () => P.store.db.prepare('SELECT COUNT(*) n FROM batches').get().n;
test('B-HIST-040 | TESTED, fixed Dec 3 2026 (period part) | for every export whose printed period differs from the request (another year or another month), the acceptance pipeline (readExport with the request, then ingest) refuses the file as REPORT_MISMATCH and saves nothing', async () => {
  await fc.assert(fc.asyncProperty(scopeCase.filter(c => c.field === 'year' || c.field === 'month'), async c => {
    const {prog, bytes} = scopeFile(c), before = batchCount();
    await assert.rejects(full('progress-note-status', bytes, {programs: [prog]}), e => e instanceof ReportError && e.code === 'REPORT_MISMATCH' && e.status === 502, JSON.stringify(c));
    assert.equal(batchCount(), before);
  }), {numRuns: 20});
});
// Provider and program: no real export prints a program label, and only County and Aid Code prints a provider value (masked
// in the measurements, so its exact text is unknown). Recognising either would be a guess, so this half stays open.
test('B-HIST-040 | OPEN DEFECT (provider and program part, still open) | for every export whose printed provider or program differs from the request, the acceptance pipeline refuses the file', {todo: 'DEFECT-DATAIN-09'}, async () => {
  await fc.assert(fc.asyncProperty(scopeCase.filter(c => c.field === 'provider' || c.field === 'program'), async c => {
    const {prog, bytes} = scopeFile(c);
    assert.equal(await accepted(full('progress-note-status', bytes, {programs: [prog]})), false, JSON.stringify(c));
  }), {numRuns: 20});
});
test('DEFECT-DATAIN-09 pin (fixed Dec 3 2026) | a Progress Note Status file printing "Date Range: 01/01/2025 - 01/31/2025" for a January 2026 request is refused as REPORT_MISMATCH naming the start date, and nothing is saved', async () => {
  const {bytes} = scopeFile({field: 'year', site: 0}), before = batchCount();
  await assert.rejects(full('progress-note-status', bytes, {programs: [programs[0]]}), e => {
    assert.equal(e.code, 'REPORT_MISMATCH'); assert.equal(e.status, 502);
    assert.deepEqual(e.mismatch, {field: 'start_date', expected: '01/01/2026', observed: '01/01/2025'});
    return true;
  });
  assert.equal(batchCount(), before);
  // The rows themselves are dated inside the request, so the row-date check alone could not have caught it.
  assert.equal(dateScope(inspectCsv(bytes, PNS), 'Date of Service', {start_date: '2026-01-01', end_date: '2026-01-31'}).in_range, 1);
  // Without the request (store.ingest re-reading a saved file) the printed scope is not checked, as before.
  assert.equal(inspectCsv(bytes, PNS).records, 1);
});

// ---- B-HIST-041: rows silently dropped (DEFECT-DATAIN-03), and a second table imported as records (DEFECT-DATAIN-10) ---------
// Record-like = a row after the header with at least one non-blank cell that is not a Totals/page line.
const anomaly = fc.constantFrom('short', 'long', 'blankId', 'shifted');
test('B-HIST-041 | TESTED, fixed Dec 3 2026 | for every export with one record-like row that is not a well-formed record (short, long, blank ID, or shifted so its ID column holds text), the ingest pipeline either refuses the file or saves that row; it never disappears silently', async () => {
  await fc.assert(fc.asyncProperty(fc.array(idText, {minLength: 1, maxLength: 3}), anomaly, async (ids, kind) => {
    const good = ids.map(id => [id, 'Sample', '01/02/2026', 'Final']);
    const odd = {short: ['000124', 'Sample', '01/03/2026'], long: ['000124', 'Sample', '01/03/2026', 'Final', 'x'], blankId: ['', 'Sample', '01/03/2026', 'Final'], shifted: ['Sample', '01/03/2026', 'Final', '000124']}[kind];
    const run = P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ...good, odd]));
    try { const b = await run; assert.equal(b.records, good.length + 1, `${kind}: row dropped silently`); } catch (e) { if (e instanceof assert.AssertionError) throw e; }
  }), {numRuns: 40});
});
// FIXED PROPERTY, wider than the record: on every report whose layout was measured, one damaged client row (a cell missing or
// added with its ID kept; the ID blanked; the ID replaced by text; the row shifted one cell so its ID column holds text) placed
// anywhere among 1 to 4 records is refused by inspectCsv itself, so the job never reports a valid export for the file.
const DAMAGE = ['short', 'long', 'blankId', 'textId', 'shifted'];
function damage(row, kind, idx) {
  const r = [...row];
  if (kind === 'short') r.splice(r.length - 1 === idx ? 0 : r.length - 1, 1);
  if (kind === 'long') r.push('extra');
  if (kind === 'blankId') r[idx] = '';
  if (kind === 'textId') r[idx] = 'Sample, Ana';
  if (kind === 'shifted') { r.splice(idx, 1); r.push(row[idx]); if (r[idx] === row[idx]) r[idx] = 'Final'; }
  return r;
}
test('DEFECT-DATAIN-03 | TESTED, fixed Dec 3 2026 | on every measured report layout, one damaged client row anywhere among the records makes inspectCsv refuse the file (IMPORT_INVALID, 502) and readExport refuse the download', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...CSV_ROW_LAYOUT_REPORTS), fc.array(idText, {minLength: 1, maxLength: 4}), fc.constantFrom(...DAMAGE), fc.nat(), async (report, ids, kind, at) => {
    const t = TEMPLATES[report], spec = reportById(report), idx = t.head.findIndex(c => /^(patient id|member id|client id|patid-ep|client)$/i.test(c));
    const recs = ids.map(id => t.row(id, 'Sample')), i = at % recs.length;
    recs[i] = damage(recs[i], kind, idx);
    const bytes = csvBytes([...t.title, t.head, ...recs]);
    assert.throws(() => inspectCsv(bytes, spec), e => rowsRefused(e) || /Financial eligibility audit row/.test(e.message), `${report} ${kind}`);
    await assert.rejects(full(report, bytes), e => e.code === 'INVALID_DOWNLOAD' && e.status === 502);
  }), {numRuns: 200});
});
// Still open (split from DEFECT-DATAIN-03): the two reports with no saved real export, whose layout is not checked, and a row
// that lost a cell AND its ID at the end of the file, which looks exactly like the measured footer row (narrower, no ID).
test('DEFECT-DATAIN-03 | OPEN DEFECT (Problem List Reminder, Documents in Draft, and a narrow ID-less row at the end, still open) | a damaged client row is never dropped silently', {todo: 'DEFECT-DATAIN-03'}, () => {
  for (const [report, kind] of [['problem-list-reminder', 'blankId'], ['documents-in-draft', 'shifted'], ['progress-note-status', 'lostId']]) {
    const t = TEMPLATES[report], recs = [t.row('000123', 'Sample'), t.row('000124', 'Sample')];
    recs[1] = kind === 'lostId' ? recs[1].slice(1) : damage(recs[1], kind, 0);
    assert.throws(() => inspectCsv(csvBytes([...t.title, t.head, ...recs]), reportById(report)), report);
  }
});
// Pin rewritten: the same files are now refused by inspectCsv (so also by the pipeline), and nothing is saved.
test('DEFECT-DATAIN-03 pin (pipeline, fixed Dec 3 2026) | a blank-ID row and a shifted row are refused by inspectCsv; a short row with a numeric ID is refused with store.ingest\'s own message', async () => {
  for (const odd of [['', 'Sample', '01/03/2026', 'Final'], ['Sample', '01/03/2026', 'Final', '000124']]) {
    const bytes = csvBytes([...preamble(), PNS_HEAD, ['000123', 'Sample', '01/02/2026', 'Final'], odd]), before = batchCount();
    assert.throws(() => inspectCsv(bytes, PNS), e => rowsRefused(e) && e.message === 'A row shaped like a client record has no valid client identifier.');
    await assert.rejects(P.ingest('progress-note-status', bytes), rowsRefused);
    assert.equal(batchCount(), before);
  }
  await assert.rejects(P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ['000123', 'Sample', '01/02/2026', 'Final'], ['000124', 'Sample']])), e => rowsRefused(e) && e.message === 'A client record has an unexpected column count.');
});
test('B-HIST-041 | TESTED, fixed Dec 3 2026 | for every export followed by a second table (blank line, its own header, numeric first cells), no row of the second table is saved as a record of the report; the file is refused or those rows are left out', async () => {
  await fc.assert(fc.asyncProperty(fc.array(idText, {minLength: 1, maxLength: 3}), fc.array(fc.integer({min: 1, max: 99999}), {minLength: 1, maxLength: 3}), fc.boolean(), async (ids, refs, sameWidth) => {
    const second = sameWidth ? [['Referral No', 'Reason', 'Status', 'Date'], ...refs.map(r => [String(r), 'Declined', 'Closed', '01/04/2026'])] : [['Referral No', 'Reason'], ...refs.map(r => [String(r), 'Declined'])];
    const run = P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ...ids.map(id => [id, 'Sample', '01/02/2026', 'Final']), [''], ...second]));
    try { const b = await run; assert.equal(b.records, ids.length, 'second-table rows imported as client records'); } catch (e) { if (e instanceof assert.AssertionError) throw e; }
  }), {numRuns: 40});
});
// FIXED PROPERTY, wider than the record: on every measured report layout, a second table after the records (with or without a
// blank line; its heading of the header's width, narrower, or absent; its rows of the header's width with numbers in the ID
// column) is refused by inspectCsv, so none of its rows becomes a client record.
test('DEFECT-DATAIN-10 | TESTED, fixed Dec 3 2026 | on every measured report layout, a second table of the header\'s width after the records is refused by inspectCsv and nothing is saved', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...CSV_ROW_LAYOUT_REPORTS), fc.array(idText, {minLength: 1, maxLength: 3}), fc.array(idText, {minLength: 1, maxLength: 3}), fc.constantFrom('wide', 'narrow', 'none'), fc.boolean(), async (report, ids, others, heading, gap) => {
    const t = TEMPLATES[report], spec = reportById(report), W = t.head.length;
    const head2 = heading === 'wide' ? Array.from({length: W}, (_, i) => `Referral Field ${i + 1}`) : heading === 'narrow' ? ['Referral No', 'Reason'] : null;
    // Without a heading, the gap must be a non-blank row: a blank line alone between two runs of records is not a contradiction.
    const sep = heading === 'none' ? [['Other Activity']] : gap ? [['']] : [];
    const bytes = csvBytes([...t.title, t.head, ...ids.map(id => t.row(id, 'Sample')), ...sep, ...(head2 ? [head2] : []), ...others.map(id => t.row(id, 'Declined'))]), before = batchCount();
    // Financial Eligibility: a row narrower than the "Audit Value" column (here the blank line) made its audit check throw a
    // TypeError before Dec 5 2026; since FINDING-DATAIN-01 it is refused with the wrong-width message. Refused either way.
    const fe = report === 'financial-eligibility-change', why = e => rowsRefused(e) ? e.row_check.contradictions.some(c => c.check === 'record_after_non_record') : fe && !(e instanceof TypeError) && e.message === FE_ROW_MESSAGE;
    assert.throws(() => inspectCsv(bytes, spec), why, `${report} ${heading}`);
    await assert.rejects(P.ingest(report, bytes), why);
    assert.equal(batchCount(), before);
  }), {numRuns: 120});
});
test('DEFECT-DATAIN-10 pin (fixed Dec 3 2026) | the reproduction from the history review is refused by inspectCsv: the blank-ID row, the short row with an ID, and the second table row "555" are each recognised', async () => {
  const head = ['Patient ID', 'Name', 'Date of Service'];
  const spec = {id: 'progress-note-status', form: 'Progress Note Status'};
  assert.throws(() => inspectCsv(Buffer.from('Progress Note Status\nPatient ID,Name,Date of Service\n000123,A,01/02/2026\n,A,01/03/2026\n000124,B\nReferral No,Reason,Status\n555,Declined,01/04/2026\n'), spec), e => {
    assert.ok(rowsRefused(e));
    assert.equal(e.message, 'A client record has an unexpected column count.');
    assert.deepEqual(e.row_check.contradictions, [{check: 'other_width_record', first_row: 4, rows: 1}, {check: 'header_width_non_record', first_row: 3, rows: 2}, {check: 'record_after_non_record', first_row: 6, rows: 1}]);
    assert.deepEqual(e.row_check.kinds, {record: 2, blank: 0, other_width: 0, other_width_record: 1, totals_row: 0, header_width_non_record: 2});
    return true;
  });
  const before = batchCount();
  await assert.rejects(P.ingest('progress-note-status', csvBytes([...preamble(), [...head, 'Form Status'], ['000123', 'A', '01/02/2026', 'Final'], [''], ['Referral No', 'Reason', 'Status', 'Date'], ['555', 'Declined', 'Closed', '01/04/2026']])), rowsRefused);
  assert.equal(batchCount(), before);
});

// ---- B-HIST-042 (open): an all-patient County and Aid Code file narrowed to one patient -------------------------------------
const CA_HEAD = ['PATID-EP', 'Patient Name', 'Eligibility Period', '271 Posted Date', 'Eligibility Info'];
const county = sentence => csvBytes([['County and Aid Code Report'], [`Parameters Selected: ${sentence}`], CA_HEAD, ['000999-1', 'Sample', '01/01/2026 - 01/31/2026', '01/05/2026', 'Eligible']]);
const narrowedBy = labels => fc.tuple(fc.constantFrom(...labels), idText, fc.constantFrom('', ', Provider: DIVINE HEALTHCARE SERVICES, INC.', ' Date Range: 01/01/2026 - 01/31/2026'))
  .map(([label, id, tail]) => `${label}: ${id}${tail}`);
// Fixed part: the PATID label measured on every real County and Aid Code export ("PATID: N/A"), and the Patient label measured
// on Authorization Status and Progress Note Status ("Patient: All Patients", "Patient:"), also as "LAST, FIRST (ID)".
test('B-HIST-042 | TESTED, fixed Dec 3 2026 (PATID and Patient labels) | for every all-patient County and Aid Code request, a returned file whose PATID or Patient parameter names one patient (padded IDs, names with IDs, any tail) is refused as REPORT_MISMATCH and nothing is saved', async () => {
  const forms = fc.oneof(narrowedBy(['PATID', 'Selected PATID', 'Patient']), fc.tuple(idText, fc.constantFrom('SAMPLE, ANA', 'Example-Name, B. Jr')).map(([id, name]) => `Patient: ${name} (${id})`));
  await fc.assert(fc.asyncProperty(forms, async s => {
    const before = batchCount();
    await assert.rejects(full('county-aid-code', county(s)), e => e.code === 'REPORT_MISMATCH' && e.status === 502 && e.mismatch === undefined, s);
    assert.equal(batchCount(), before);
  }), {numRuns: 30});
});
// Still open: "Client ID:", "Client:" and "PATID [Leave Blank to Select All]:" parameter lines. None was seen on a real export,
// and "Client ID" is also a column heading, so they are not recognised.
test('B-HIST-042 | OPEN DEFECT (Client ID, Client and bracketed PATID labels, still open) | for every all-patient County and Aid Code request, a returned file whose parameter line selects one patient with these labels is refused', {todo: 'DEFECT-DATAIN-11'}, async () => {
  await fc.assert(fc.asyncProperty(narrowedBy(['Client ID', 'Client', 'PATID [Leave Blank to Select All]']), async s => { assert.equal(await accepted(full('county-aid-code', county(s))), false, s); }), {numRuns: 30});
});
test('DEFECT-DATAIN-11 pin (fixed Dec 3 2026) | "Parameters Selected: PATID: 00123" is refused for an all-patient County and Aid Code request; the all-patient forms PATID: N/A, PATID: All and PATID: are accepted', async () => {
  await assert.rejects(full('county-aid-code', county('PATID: 00123')), e => e.code === 'REPORT_MISMATCH');
  for (const s of ['PATID: N/A', 'PATID: All', 'PATID:', 'PATID: N/A, Provider: DIVINE HEALTHCARE SERVICES, INC. From: 1/1/2026 to 1/31/2026']) assert.equal((await full('county-aid-code', county(s))).records, 1, s);
});

// ---- B-HIST-043 (open): census rows for sites outside a site-scoped request ---------------------------------------------------
const CEN_HEAD = ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge'];
const census = sites => csvBytes([['Census Report'], ['Provider Site Admission Dates: 01/01/2026 - 01/31/2026'], CEN_HEAD, ...sites.map((s, i) => [String(999 - i).padStart(6, '0'), 'Sample', s, 'Active', '01/05/2026', ''])]);
test('B-HIST-043 | TESTED, fixed Dec 3 2026 | for every census request naming a set S of sites, a returned file with a record whose Program is another site outside S is refused (IMPORT_INVALID) and nothing is saved', async () => {
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...programs), {minLength: 1, maxLength: 3}), fc.array(fc.constantFrom(...programs), {minLength: 1, maxLength: 4}), async (S, rows) => {
    fc.pre(rows.some(s => !S.includes(s)));
    const before = batchCount();
    await assert.rejects(full('census', census(rows), {programs: S}), e => e.code === 'IMPORT_INVALID' && e.message === 'Census site identity differs from the request.');
    assert.equal(batchCount(), before);
  }), {numRuns: 30});
});
test('DEFECT-DATAIN-12 pin (fixed Dec 3 2026) | a census request for one site refuses a file with a row of another site', async () => {
  await assert.rejects(P.ingest('census', census([programs[2], programs[3]]), {programs: [programs[2]]}), e => e.code === 'IMPORT_INVALID' && e.status === 502);
});
// GUARD for DEFECT-DATAIN-12. Oracle: before the fix a census was saved whatever its Program cells, so every census below must
// still be saved with every row, its IDs and its sites. Domain: ALL requests with rows of any sites (and blank or unknown
// Program cells); named-site requests (1 to 3 sites) whose rows are all inside the request, written with extra spaces inside
// and around the site name, or blank; any number of rows (0 with the empty marker). History reports keep their own check.
test('DEFECT-DATAIN-12 guard | TESTED | every census whose rows all belong to the requested sites (or an ALL census of any rows) is saved exactly as before', async () => {
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...programs), {minLength: 1, maxLength: 3}), fc.boolean(), fc.array(fc.tuple(fc.nat(), fc.constantFrom('site', 'site', 'spaced', 'blank', 'other', 'unknown')), {maxLength: 5}), async (S, all, picks) => {
    const cells = picks.map(([i, kind]) => kind === 'site' ? S[i % S.length] : kind === 'spaced' ? (all ? programs[i % programs.length] : S[i % S.length]).replace(' ', '  ') + ' ' : kind === 'blank' ? '' : all ? (kind === 'other' ? programs[i % programs.length] : 'DIVI 9 Unknown St') : S[i % S.length]);
    const bytes = cells.length ? census(cells) : csvBytes([['Census Report'], ['Provider Site Admission Dates: 01/01/2026 - 01/31/2026'], CEN_HEAD, ['No Data Found']]);
    const b = await full('census', bytes, {programs: all ? ['ALL'] : S});
    assert.equal(b.records, cells.length);
    assert.deepEqual(P.savedRows(b.id).map(r => r.Program), cells);
    assert.deepEqual(P.patids(b.id), cells.map((_, i) => String(999 - i).padStart(6, '0')));
  }), {numRuns: 120, examples: [[[programs[8]], false, [[0, 'spaced'], [0, 'blank']]]]});
});

// ==== DEFECT-DATAIN-09 / DEFECT-DATAIN-11: the printed scope check ========================================================
// GUARD. Oracle: inspectCsv exactly as it was before the fix (csv.mjs at a114eba), frozen here; parseCsv, decodeCsv and
// inspectHistory are unchanged by the fix. Domain: every catalog report except billing, every request range from 2000 to
// 2030 (up to 400 days), the printed parameter shapes measured on real exports with the request's own dates (padded or not,
// any of eight separators, any letter case), or none at all; noise cells above the header (print and run dates, page lines,
// unlabelled or two-digit-year or single-date ranges, admission and discharge dates, staff names with credentials and staff
// numbers, phone numbers, addresses, group names, dosage lines, provider and program lines, free text with quotes, commas and
// line breaks); data rows whose free text holds labelled ranges and patient numbers of other periods and patients; empty
// exports with and without a header; any quoting, line ending, BOM and UTF-8/UTF-16LE. The new inspectCsv given the request
// must return exactly what the old one returned without it (the same result, or the same error message).
function inspectCsvThen(data, spec) {
  const text = decodeCsv(data);
  if (/<!doctype\s+html|<html\b|<body\b/i.test(text)) throw new Error('HTML is not a CSV report.');
  const rows = parseCsv(text);
  if (spec?.history) return {...inspectHistory(rows,spec),charset:data[0]===0xff&&data[1]===0xfe?'utf-16le':'utf-8'};
  const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const flat = rows.flat().join(' ').replace(/\s{2,}|[^\S ]/g, ' ').trim().toLowerCase();
  const title = spec?.id === 'census' ? 'Census Report' : spec?.form;
  if (title && spec?.id !== 'county-aid-code' && !(spec?.csv_titles ?? [title]).some(x => flat.includes(norm(x)))) throw new Error('Wrong report.');
  const batchStatus = flat.match(/batch status:\s*(open|closed|submitted)\b/)?.[1];
  if (spec?.status && !(spec.status === 'Closed' ? batchStatus === 'closed' : ['open','submitted'].includes(batchStatus))) throw new Error('Source batch status does not match the selected filter.');
  const totals = spec?.id?.startsWith('provider-services-') ? rows.filter(r => norm(r[0] || '') === 'totals:') : [];
  const zeroServices = totals.length === 1 && totals[0].some(c => /^services:\s*0$/.test(norm(c)));
  const empty = /no data found|no records found/i.test(flat) || zeroServices;
  const fe = spec?.id === 'financial-eligibility-change';
  const idCol = c => spec?.id_column ? norm(c) === norm(spec.id_column) : fe ? norm(c) === 'client' : /^(patid|patient id|member id|client id|patid-ep)$/i.test(norm(c));
  const header = rows.findIndex(r => r.some(idCol));
  if (!empty && header < 0) throw new Error('Report identifier header missing.');
  if (!rows.length || (!empty && rows[header].length < 3)) throw new Error('Incomplete report.');
  const id = header < 0 ? -1 : rows[header].findIndex(idCol);
  if (zeroServices && (header < 0 || !['client id','date of service','date billed','cpt code','voided?'].every(c => rows[header].some(x => norm(x) === c)))) throw new Error('Zero-service report columns missing.');
  if (zeroServices && rows.slice(header + 1).some(r => r.length === rows[header].length && norm(r[id]))) throw new Error('Zero-service total contradicts client records.');
  const dataRows = header < 0 ? [] : rows.slice(header + 1).filter(r => r.length === rows[header].length && (fe || spec?.id_in_parens ? /\(\d+\)$/ : spec?.id === 'county-aid-code' ? /^\d+-\d+$/ : /^\d+$/).test((r[id] || '').trim()));
  if (fe && !empty && !['client','audit value','date of change','episode number','guarantor','guarantor plan','plan level start date','plan level end date','coverage effective date','coverage expiration date'].every(c => rows[header].some(x => norm(x) === c))) throw new Error('Financial eligibility audit columns missing.');
  if (fe && !empty) {
    const action = rows[header].findIndex(x => norm(x) === 'audit value');
    if (rows.slice(header + 1).some(r => /^(add|edit|delete|review)$/i.test(norm(r[action])) && (r.length !== rows[header].length || !/\(\d+\)$/.test(norm(r[id]))))) throw new Error('Financial eligibility audit row has an invalid client identifier or width.');
  }
  if (spec?.id === 'county-aid-code' && !empty && (!flat.includes('parameters selected') || !['patid-ep','eligibility period','271 posted date'].every(c => rows[header].some(x => norm(x) === c)) || !rows[header].some(x => /^eligibil[i]?ty info$/.test(norm(x))))) throw new Error('Eligibility report columns or parameter header missing.');
  return { rows, header, dataRows, empty: empty || dataRows.length === 0, empty_marker: zeroServices ? 'Services: 0' : null, source_batch_status: batchStatus || null, records: dataRows.length, charset: data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : 'utf-8' };
}
const dayOf = n => new Date(Date.UTC(2000, 0, 1) + n * 86400000).toISOString().slice(0, 10);
const mdy = (iso, pad = true) => { const [y, m, d] = iso.split('-'); return pad ? `${m}/${d}/${y}` : `${+m}/${+d}/${y}`; };
const requestArb = fc.tuple(fc.integer({min: 0, max: 11000}), fc.integer({min: 0, max: 400})).map(([s, n]) => ({start_date: dayOf(s), end_date: dayOf(s + n)}));
const anyDay = fc.integer({min: 0, max: 12000}).map(dayOf);
const SEPS = [' to ', ' TO ', ' to  ', ' - ', '-', ' through ', ' thru ', ' – '];
const caseOf = (c, s) => c === 'upper' ? s.toUpperCase() : c === 'lower' ? s.toLowerCase() : s;
// The printed parameter shapes measured on real exports (CSV preamble shapes, Dec 3 2026), with the request's own dates.
const SHAPES = ['census', 'auth', 'county', 'med', 'pns', 'discharge', 'two', 'none'];
const shapeArb = fc.record({shape: fc.constantFrom(...SHAPES), pad: fc.boolean(), sep: fc.constantFrom(...SEPS), basis: fc.constantFrom('End Date', 'Begin Date', 'Entry Date'), letters: fc.constantFrom('as-is', 'as-is', 'upper', 'lower')});
function shapeRows({shape, pad, sep, basis, letters}, req) {
  const r = `${mdy(req.start_date, pad)}${sep}${mdy(req.end_date, pad)}`;
  const rows = {
    census: [['Provider Site Admission Dates: ' + r]],
    auth: [['Parameters Selected: Patient: All Patients Date Selector: ' + basis + ' Date Range: ' + r]],
    county: [['Parameters Selected: PATID: N/A, Provider: ' + provider + ' From: ' + r]],
    med: [['Date Range: ' + r]],
    pns: [['Parameters Selected:\nPatient:']],
    discharge: [['Parameters Selected:\nAll Programs']],
    two: [['Date Range: ' + r, 'Date: ' + basis + ', From: ' + r]],
    none: []
  }[shape];
  return rows.map(row => row.map(c => caseOf(letters, c)));
}
// Noise above the header: nothing here is a recognised label followed by two four-digit-year dates.
const twoDigit = d => mdy(d).slice(0, 6) + d.slice(2, 4);
const noiseCell = fc.oneof(
  anyDay.map(d => `Print Date: ${mdy(d)}`), anyDay.map(d => `Print Date:${mdy(d, false)}`),
  fc.tuple(anyDay, fc.integer({min: 1, max: 12}), fc.integer({min: 0, max: 59})).map(([d, h, m]) => `Run Date: ${mdy(d)} ${h}:${String(m).padStart(2, '0')} PM`),
  fc.integer({min: 1, max: 40}).map(n => `Page 1 of ${n}`),
  fc.tuple(anyDay, anyDay).map(([a, b]) => `Dates of Service ${mdy(a)} to ${mdy(b)}`),
  fc.tuple(anyDay, anyDay).map(([a, b]) => `From ${mdy(a, false)} to ${mdy(b, false)}`),
  fc.tuple(anyDay, anyDay).map(([a, b]) => `Date Range ${mdy(a)} - ${mdy(b)}`),
  fc.tuple(anyDay, anyDay).map(([a, b]) => `Date Range: ${twoDigit(a)} to ${twoDigit(b)}`),
  anyDay.map(d => `Date Range: ${mdy(d)}`),
  anyDay.map(d => `Admission Date: ${mdy(d)}`), anyDay.map(d => `Discharge Date: ${mdy(d, false)}`),
  fc.integer({min: 1000, max: 9999}).map(n => `Printed by SAMPLE, STAFF LCSW #${n}`),
  fc.integer({min: 0, max: 9999}).map(n => `Phone: (555) 010-${String(n).padStart(4, '0')}`),
  fc.constantFrom('Address: 405 W Manchester Blvd, Ste A+4', 'Group: Relapse Prevention (12 wk) 4:00-5:30 PM', 'Dosage: 8 mg/2 mg SL daily x 30 days',
    'Confidential', provider, 'Provider: ' + provider, 'Program: All Programs', 'Date: Diagnosis Date', 'Report Criteria: All Active Clients During Selected Date Range', ...programs,
    // All-patient selections and words that only look like the patient labels.
    'PATID: N/A', 'PATID: All', 'PATID:', 'PATID: N/A, Provider: ' + provider, 'Patient: All Patients', 'Patient:', 'Patient: ALL', 'Parameters Selected:\nPatient:\nPATID: N/A',
    'Patients Seen: 12', 'Patient Status: Active', 'Total Patients: 40', 'In-Patient: 2', 'Inpatient: 3', 'Patient Type: Outpatient', 'PATID [Leave Blank to Select All]:', 'PATIDs: 4'),
  fc.integer({min: 0, max: 999}).map(n => `Patients: ${n}`), fc.integer({min: 0, max: 99}).map(n => `Patient:\nPage ${n} of ${n + 1}`),
  hardCell(12));
const noiseRows = fc.array(fc.array(noiseCell, {minLength: 1, maxLength: 3}), {maxLength: 4});
// Data-row free text that would be a contradiction if it were above the header.
const trapCell = fc.oneof(hardCell(10), fc.constantFrom('Date Range: 01/01/1999 to 01/02/1999', 'From: 2/2/2002 to 3/3/2003', 'PATID: 000999', 'Patient: SAMPLE, ANA (000999)',
  'Provider Site Admission Dates: 5/5/2005 to 6/6/2006', 'Seen 01/02/2026 - 01/03/2026; next 2/1/2026', 'Client ID: 000123'));
const DR_TITLES = reportById('documents-in-draft').csv_titles;
// One valid export layout per report: title rows (and any rows the report itself requires), header, and a data row.
const TEMPLATES = {
  census: {title: [['Census Report ']], head: ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge'], row: (id, t) => [id, t, programs[0], 'Active', '01/05/2026', '']},
  'progress-note-status': {title: [['Print Date:12/01/2026', 'Progress Note Status ', 'Report ']], head: PNS_HEAD, row: (id, t) => [id, t, '01/15/2026', 'Final']},
  'authorization-status': {title: [['Authorization Request\nStatus Report ', 'Print Date: 12/01/2026']], head: ['Member ID', 'Program', 'Request Status', 'Begin Date', 'End Date', 'Notes'], row: (id, t) => [id, programs[1], 'Approved', '01/01/2026', '03/31/2026', t]},
  'discharge-reason': {title: [['Discharge Reason Report ', 'Report ', 'Print Date: 12/01/2026']], head: ['Patient ID', 'Patient Name', 'Program', 'Date of Discharge', 'Reason'], row: (id, t) => [id, 'Sample', programs[2], '01/10/2026', t]},
  'county-aid-code': {title: [['County and Aid Code Report ', 'Print Date: 12/01/2026'], ['Parameters Selected: PATID: N/A']], head: CA_HEAD, row: (id, t) => [`${id}-1`, t, '01/01/2026 - 01/31/2026', '01/05/2026', 'Eligible']},
  'provider-services-closed': {title: [['Provider Services Detail Report'], ['Batch Status: Closed']], head: ['Client ID', 'Client Name', 'Date of Service', 'Date Billed', 'CPT Code', 'Voided?'], row: (id, t) => [id, t, '01/03/2026', '01/09/2026', 'H0004', 'No']},
  'provider-services-submitted': {title: [['Provider Services Detail Report'], ['Batch Status: Submitted']], head: ['Client ID', 'Client Name', 'Date of Service', 'Date Billed', 'CPT Code', 'Voided?'], row: (id, t) => [id, t, '01/03/2026', '01/09/2026', 'H0004', 'No']},
  'financial-eligibility-change': {title: [['SAPC Financial Eligibility Change Report']], head: ['Client', 'Audit Value', 'Date of Change', 'Episode Number', 'Guarantor', 'Guarantor Plan', 'Plan Level Start Date', 'Plan Level End Date', 'Coverage Effective Date', 'Coverage Expiration Date', 'Comment'], row: (id, t) => [`Sample, A (${id})`, 'Add', '01/04/2026', '1', 'Medi-Cal', 'DMC', '01/01/2026', '', '01/01/2026', '', t]},
  'problem-list-reminder': {title: [['Problem List Reminder Report']], head: ['PATID', 'Patient Name', 'Program', 'Date Created', 'Problem List Type', 'Next Review Date', 'Next Update Date'], row: (id, t) => [id, t, programs[0], '01/02/2026', 'Initial', '03/02/2026', '04/01/2026']},
  'documents-in-draft': {title: [[DR_TITLES[3]]], head: ['Patient Name (ID)', 'Form', 'Program', 'Form Status', 'Note Date'], row: (id, t) => [`Sample, A (${id})`, t, programs[2], 'Draft', '01/05/2026']},
  'medication-history': {title: [['Patient Medication History Export ', 'Report ', 'Print Date: 12/01/2026']], head: medCols, row: (id, t) => medCols.map(k => ({'Patient ID': id, Program: programs[0], 'Medication Review Date': '7/1/2026', 'Medication Name 1': 'Sample Drug', 'Medication 1 Dosage': '8 mg', 'Symptoms being treated': t, 'Form Status': 'Final'})[k] ?? '')},
  'diagnosis-history': {title: [['Diagnosis History Report ', 'Report ', 'Print Date: 12/01/2026']], head: dxCols, row: (id, t) => dxCols.map(k => ({'Provider': provider, 'Client Name (PATID)': `Sample, A (${id})`, 'Record ID': '987', 'Diagnosis Date': '6/1/2026', 'ICD-10 Code': 'F11.20', 'Diagnosis Description': t, 'Status': 'Active'})[k] ?? '')}
};
const exportArb = fc.record({
  report: fc.constantFrom(...Object.keys(TEMPLATES)), req: requestArb, shape: shapeArb, noise: noiseRows, noiseFirst: fc.boolean(),
  rows: fc.array(fc.tuple(idText, trapCell), {maxLength: 3}), empty: fc.constantFrom('no', 'no', 'no', 'marker', 'marker-no-header'), opt: writerOptions
});
function exportBytes({report, req, shape, noise, noiseFirst, rows, empty, opt}) {
  const t = TEMPLATES[report], scope = shapeRows(shape, req);
  const pre = [...t.title, ...(noiseFirst ? [...noise, ...scope] : [...scope, ...noise])];
  const body = empty === 'marker-no-header' ? [['No Data Found for Selected Parameters']] : empty === 'marker' ? [t.head, ['No Data Found']] : [t.head, ...rows.map(([id, text]) => t.row(id, text))];
  return csvBytes([...pre, ...body], opt);
}
const outcomeOf = f => { try { return {ok: f()}; } catch (e) { return {err: e.message}; } };
const asRequest = (report, req) => ({report, ...req, programs: ['ALL'], format: 'csv'});
test('DEFECT-DATAIN-09 DEFECT-DATAIN-11 guard | TESTED | every ordinary export whose printed scope is the request\'s own (or absent) gets exactly the inspectCsv outcome it got before the fix', () => {
  let accepted = 0, n = 0;
  fc.assert(fc.property(exportArb, x => {
    const bytes = exportBytes(x), spec = reportById(x.report);
    const then = outcomeOf(() => inspectCsvThen(bytes, spec)), now = outcomeOf(() => inspectCsv(bytes, spec, asRequest(x.report, x.req)));
    assert.deepEqual(now, then);
    n++; if (then.ok) accepted++;
  }), {numRuns: 400});
  assert.ok(accepted >= n * 0.6, `only ${accepted} of ${n} generated exports were valid`);
});
test('DEFECT-DATAIN-09 DEFECT-DATAIN-11 guard (readExport) | TESTED | readExport with the request gives the same result or the same error code and message as without it for every ordinary export', async () => {
  await fc.assert(fc.asyncProperty(exportArb, async x => {
    const bytes = exportBytes(x), spec = reportById(x.report), file = path.join(P.dir, `guard-${++fileNo}.csv.partial`);
    await writeFile(file, bytes);
    const run = r => readExport(file, 'csv', spec, r).then(ok => ({ok}), e => ({code: e.code, status: e.status, message: e.message}));
    assert.deepEqual(await run(asRequest(x.report, x.req)), await run(undefined));
  }), {numRuns: 80});
});
// The exact preamble shapes measured on the real exports (labels kept, values invented), with the request's own dates: each is
// accepted, and the labels the verdict recognises are the ones the measurements found.
test('DEFECT-DATAIN-09 DEFECT-DATAIN-11 | TESTED | the measured real preamble shapes are accepted and recognised as measured', () => {
  const req = {start_date: '2026-11-01', end_date: '2026-11-30'};
  const cases = [
    ['census', [['Census Report '], ['Provider Site Admission Dates: 11/1/2026 to 11/30/2026'], ['']], ['admission_dates']],
    ['authorization-status', [['Authorization Request\nStatus Report ', 'Print Date: 12/1/2026'], ['Parameters Selected: Patient: All Patients Date Selector: End Date Date Range: 11/1/2026 to 11/30/2026']], ['date_range']],
    ['county-aid-code', [['County and Aid Code Report ', 'Print Date: 12/1/2026', `Parameters Selected: PATID: N/A, Provider: ${provider} From: 11/1/2026 to 11/30/2026`]], ['from_range']],
    ['progress-note-status', [['Print Date:12/1/2026', 'Progress Note Status ', 'Report '], ['Parameters Selected:\nPatient:']], []],
    ['discharge-reason', [['Discharge Reason Report ', 'Report ', 'Print Date: 12/1/2026'], ['Parameters Selected:\nAll Programs']], []],
    ['provider-services-closed', [['Provider Services Detail Report'], ['1 Batch Status: Closed']], []],
    ['medication-history', [['Patient Medication History Export ', 'Report ', 'Print Date: 12/1/2026', 'Date Range: 11/1/2026 to 11/30/2026']], ['date_range']]
  ];
  for (const [report, pre, labels] of cases) {
    const t = TEMPLATES[report], bytes = csvBytes([...pre, t.head, t.row('000999', 'Sample')]), spec = reportById(report);
    assert.deepEqual(inspectCsv(bytes, spec, asRequest(report, req)), inspectCsvThen(bytes, spec), report);
    const v = printedScopeVerdict(preambleCells(parseCsv(decodeCsv(bytes)), inspectCsv(bytes, spec).header), req, spec);
    assert.deepEqual(v.recognised.filter(r => r.kind === 'range').map(r => r.label), labels, report);
    assert.equal(v.contradicts, false, report);
  }
});
// FIXED PROPERTY. Every recognised range label (one switch each), padded or not, any separator and letter case, the start, the
// end or both moved by 1 to 800 days, on the report that prints that label: readExport refuses as REPORT_MISMATCH, the
// diagnostic names the first differing field with its two dates, and nothing is saved. With the label switched off, the same
// file is accepted exactly as before.
const LABEL_SHAPE = {admission_dates: ['census', 'census'], date_range: ['authorization-status', 'auth'], from_range: ['county-aid-code', 'county']};
test('B-HIST-040 | TESTED, fixed Dec 3 2026 | for every recognised printed range label whose start or end differs from the request, readExport refuses the file (REPORT_MISMATCH) and nothing is saved; switched off, it is accepted as before', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...Object.keys(LABEL_SHAPE)), requestArb, fc.constantFrom('start', 'end', 'both'), fc.integer({min: 1, max: 800}), fc.boolean(), shapeArb, async (label, req, which, k, back, shape) => {
    const [report, shapeName] = LABEL_SHAPE[label], move = d => dayOf((Date.parse(d) - Date.UTC(2000, 0, 1)) / 86400000 + (back ? -k : k));
    const printed = {start_date: which === 'end' ? req.start_date : move(req.start_date), end_date: which === 'start' ? req.end_date : move(req.end_date)};
    const t = TEMPLATES[report], bytes = csvBytes([...t.title, ...shapeRows({...shape, shape: shapeName}, printed), t.head, t.row('000999', 'Sample')]);
    const before = batchCount(), field = which === 'end' ? 'end_date' : 'start_date';
    await assert.rejects(full(report, bytes, req), e => {
      assert.equal(e.code, 'REPORT_MISMATCH'); assert.equal(e.status, 502);
      assert.deepEqual(e.mismatch, {field, expected: mdy(req[field]), observed: mdy(printed[field])});
      return true;
    });
    assert.equal(batchCount(), before);
    const off = printedScopeVerdict(preambleCells(parseCsv(decodeCsv(bytes)), inspectCsv(bytes, reportById(report)).header), req, reportById(report), PRINTED_SCOPE_LABELS.filter(l => l !== label));
    assert.equal(off.contradicts, false);
  }), {numRuns: 60});
});
test('DEFECT-DATAIN-11 | TESTED | the measured all-patient forms are recognised as all patients, a numbered one is a contradiction, and the verdict never repeats the patient value', () => {
  const req = {start_date: '2026-11-01', end_date: '2026-11-30'}, spec = reportById('county-aid-code');
  const kinds = cell => printedScopeVerdict([cell], req, spec).recognised.filter(r => r.kind === 'patient').map(r => `${r.label}:${r.one_patient}`);
  assert.deepEqual(kinds('Parameters Selected: Patient: All Patients Date Selector: End Date Date Range: 11/1/2026 to 11/30/2026'), ['patient:false']);
  assert.deepEqual(kinds(`Parameters Selected: PATID: N/A, Provider: ${provider} From: 11/1/2026 to 11/30/2026`), ['patid:false']);
  assert.deepEqual(kinds('Parameters Selected:\nPatient:'), ['patient:false']);
  fc.assert(fc.property(idText, fc.constantFrom('PATID: ', 'Patient: ', 'Patient: SAMPLE, ANA ('), (id, label) => {
    const v = printedScopeVerdict([`Parameters Selected: ${label}${id}${label.endsWith('(') ? ')' : ''}`], req, spec);
    assert.equal(v.contradicts, true);
    assert.ok(!JSON.stringify(v).includes(id) && !JSON.stringify(v).includes('SAMPLE'), 'the patient value was repeated');
  }));
});
test('DEFECT-DATAIN-09 | TESTED | "Print Date:" and "Run Date:" are never a range: any dates after them never contradict the request', () => {
  fc.assert(fc.property(requestArb, anyDay, anyDay, fc.constantFrom(' to ', ' - '), (req, a, b, sep) => {
    for (const label of ['Print Date:', 'Run Date:', 'Print Date', 'Printed:'])
      assert.equal(printedScopeVerdict([`${label} ${mdy(a)}${sep}${mdy(b)}`], req, PNS).contradicts, false);
  }));
});

// ==== DEFECT-DATAIN-02 / DEFECT-DATAIN-03 / DEFECT-DATAIN-10: the rows below the column header =============================
// GUARD. Oracle: inspectCsvThen above (inspectCsv before these fixes; without a request it equals inspectCsv at 2df5613, and
// with the request's own printed range the DATAIN-09/-11 guard shows the same). Domain: every non-history catalog report; the
// body shapes measured on 994 real exports (Dec 3 2026, counts only): one contiguous run of records; census with one fully
// blank row before the first record and nothing after; six reports with one row narrower than the header (no client ID in
// its ID cell, digits allowed in its other cells, as Discharge Reason prints) after the last record or alone; Provider
// Services without client rows with one header-width row whose ID cell is blank and 1 to 3 other cells filled (the totals
// row; 1 filled cell is the B-DOC-098 placeholder); Financial Eligibility with records only; an explicit empty marker row;
// trailing blank rows. Records carry wide clinical free text (staff names with credentials and numbers, phone numbers,
// addresses, group times, dosage lines, digits-only cells, labelled ranges). The two reports with no real export (Problem
// List Reminder, Documents in Draft) also get group heading rows and same-width rows with a blank ID between records.
// Excluded, because they are the recorded defect shapes that store.ingest already refuses: an empty-result marker together
// with client records, and a row of another width whose ID cell holds a client ID.
// A refusal by the row checks (csv.mjs csvRowVerdict): the code and status store.ingest uses, and the verdict attached.
const rowsRefused = e => e.code === 'IMPORT_INVALID' && e.status === 502 && !!e.row_check;
const ROW_MEASURED_FOOTER = new Set(['authorization-status', 'progress-note-status', 'county-aid-code', 'provider-services-closed', 'provider-services-submitted', 'discharge-reason']);
const anyIdShape = s => /^\d+$|^\d+-\d+$|\(\d+\)$/.test(s.trim());
const clinicalText = fc.oneof(trapCell, fc.integer({min: 0, max: 999999}).map(String), fc.constantFrom('SAMPLE, STAFF LCSW #1234', 'EXAMPLE, ALPHA MD (1234)', '(555) 010-0000',
  '405 W Manchester Blvd, Ste A+4', 'Relapse Prevention (12 wk) 4:00-5:30 PM', 'Buprenorphine 8 mg/2 mg SL daily x 30 days', '000123', '0', 'Seen 2x; no show 1/5/2026',
  'Records reviewed', 'Data found in chart', 'No', '', 'Totals:', 'Page 2 of 3', 'Client ID', 'Patient ID: 000999'));
const footerIdCell = fc.oneof(fc.constantFrom('Total Records:', 'Total:', 'Grand Total', '', 'Page 1 of 2', 'Totals:', 'Count of Discharges', 'Report End', 'Confidential'), hardCell(8)).filter(s => !anyIdShape(s));
const footerOther = fc.oneof(fc.integer({min: 0, max: 9999}).map(String), fc.constantFrom('Services: 3', 'Services: 0', '$0.00', 'Total:', '', 'Page 1 of 1'), hardCell(6));
const bodyArb = fc.record({
  report: fc.constantFrom(...Object.keys(TEMPLATES).filter(r => !reportById(r).history)), req: requestArb, shape: shapeArb, noise: noiseRows, opt: writerOptions,
  rows: fc.array(fc.tuple(idText, clinicalText), {maxLength: 5}), lead: fc.constantFrom('none', 'cell', 'wide'), footer: fc.boolean(), footerWidth: fc.nat(), footerId: footerIdCell,
  footerCells: fc.array(footerOther, {maxLength: 8}), marker: fc.boolean(), totals: fc.array(fc.tuple(fc.nat(), fc.constantFrom('Services: 0', 'Totals:', '0', '$0.00', 'Services: 12')), {minLength: 1, maxLength: 3}),
  trailing: fc.nat({max: 2}), groups: fc.array(fc.tuple(fc.nat(), fc.constantFrom('heading', 'subtotal')), {maxLength: 3})
});
function bodyBytes(x) {
  const t = TEMPLATES[x.report], W = t.head.length, recs = x.rows.map(([id, text]) => t.row(id, text)), body = [];
  if (x.report === 'census' && x.lead !== 'none') body.push(x.lead === 'cell' ? [''] : Array(W).fill(''));
  body.push(...recs);
  if (['problem-list-reminder', 'documents-in-draft'].includes(x.report)) for (const [at, kind] of x.groups)
    body.splice(Math.min(at % (body.length + 1), body.length), 0, kind === 'heading' ? ['Staff: SAMPLE, STAFF LCSW #1234'] : ['', ...Array(W - 2).fill('Subtotal'), '3']);
  if (!recs.length && x.marker) body.push(['No Data Found']);
  if (ROW_MEASURED_FOOTER.has(x.report) && x.footer) { const k = 1 + x.footerWidth % (W - 1); body.push([x.footerId, ...x.footerCells].concat(Array(W).fill('')).slice(0, k)); }
  if (x.report.startsWith('provider-services-') && !recs.length) { const row = Array(W).fill(''); for (const [at, v] of x.totals) row[1 + at % (W - 1)] = v; body.push(row); }
  for (let i = 0; i < x.trailing; i++) body.push(['']);
  return csvBytes([...t.title, ...shapeRows(x.shape, x.req), ...x.noise, t.head, ...body], x.opt);
}
test('DEFECT-DATAIN-02 DEFECT-DATAIN-03 DEFECT-DATAIN-10 guard | TESTED | every export of a measured body shape (and every Problem List Reminder or Documents in Draft export with group rows between records) gets exactly the inspectCsv outcome it got before the fix, with and without the request', () => {
  let ok = 0, n = 0;
  fc.assert(fc.property(bodyArb, x => {
    // FINDING-DATAIN-01 (Dec 5 2026): the oracle's TypeError for a Financial Eligibility row narrower than its "Audit Value"
    // column (a trailing blank row here) is now the wrong-width refusal; every other outcome is compared unchanged.
    const bytes = bodyBytes(x), spec = reportById(x.report), raw = outcomeOf(() => inspectCsvThen(bytes, spec));
    const then = x.report === 'financial-eligibility-change' && /^Cannot read properties of undefined/.test(raw.err ?? '') ? {err: FE_ROW_MESSAGE} : raw;
    assert.deepEqual(outcomeOf(() => inspectCsv(bytes, spec)), then);
    assert.deepEqual(outcomeOf(() => inspectCsv(bytes, spec, asRequest(x.report, x.req))), then);
    n++; if (then.ok) ok++;
  }), {numRuns: 400});
  assert.ok(ok >= n * 0.8, `only ${ok} of ${n} generated exports were valid`);
});
// The body shapes measured on the real exports (counts only; values invented): each is accepted exactly as before, and the verdict
// counts the kinds of rows the measurements found.
test('DEFECT-DATAIN-02 DEFECT-DATAIN-03 DEFECT-DATAIN-10 | TESTED | the measured real body shapes are accepted as before and classified as measured', () => {
  const k = o => Object.fromEntries(CSV_ROW_KINDS.map(x => [x, o[x] ?? 0]));
  const rec = (r, n) => Array.from({length: n}, (_, i) => TEMPLATES[r].row(String(999 - i).padStart(6, '0'), 'Sample'));
  const W = r => TEMPLATES[r].head.length;
  const cases = [
    ['census', [[''], ...rec('census', 3)], {record: 3, blank: 1}],
    ['census', [Array(W('census')).fill(''), ...rec('census', 2)], {record: 2, blank: 1}],
    ['authorization-status', [...rec('authorization-status', 2), ['Total Requests:', '2']], {record: 2, other_width: 1}],
    ['authorization-status', [['No Data Found']], {other_width: 1}],
    ['progress-note-status', [...rec('progress-note-status', 2), ['Total Notes', '', '2']], {record: 2, other_width: 1}],
    ['county-aid-code', [...rec('county-aid-code', 1), ['Records:', '1']], {record: 1, other_width: 1}],
    ['provider-services-closed', [...rec('provider-services-closed', 2), ['Totals:', 'Services: 2']], {record: 2, other_width: 1}],
    ['provider-services-submitted', [['', '', 'Totals:', '', 'Services: 0', '0'], ['Totals:', 'Services: 0']], {totals_row: 1, other_width: 1}],
    ['provider-services-closed', [['', 'Totals:', 'Services: 0', '', '', '']], {totals_row: 1}],
    ['discharge-reason', [...rec('discharge-reason', 2), ['Total Discharges:', '2', '']], {record: 2, other_width: 1}],
    ['financial-eligibility-change', rec('financial-eligibility-change', 3), {record: 3}]
  ];
  for (const [report, body, kinds] of cases) {
    const t = TEMPLATES[report], spec = reportById(report), bytes = csvBytes([...t.title, t.head, ...body]);
    assert.deepEqual(outcomeOf(() => inspectCsv(bytes, spec)), outcomeOf(() => inspectCsvThen(bytes, spec)), report);
    const rows = parseCsv(decodeCsv(bytes)), v = csvRowVerdict(rows, inspectCsvThen(bytes, spec).header, spec);
    assert.deepEqual(v, {kinds: k(kinds), contradictions: [], contradicts: false}, report);
  }
});
// One switch per check: with a check removed from the enabled list, the verdict no longer reports it, and the remaining checks
// are unaffected. With every check removed, inspectCsv's acceptance would be exactly the frozen copy's (the verdict is the only
// new refusal in inspectCsv).
test('DEFECT-DATAIN-02 DEFECT-DATAIN-03 DEFECT-DATAIN-10 | TESTED | each row check is one switch in CSV_ROW_CHECKS', () => {
  const t = TEMPLATES['progress-note-status'], spec = PNS;
  const files = {
    other_width_record: [t.row('000123', 'A'), ['000124', 'B']],
    empty_marker_with_records: [t.row('000123', 'No records found')],
    header_width_non_record: [t.row('000123', 'A'), ['', 'B', '01/15/2026', 'Final']],
    record_after_non_record: [t.row('000123', 'A'), ['Other table'], t.row('000124', 'B')]
  };
  assert.ok(CSV_ROW_CHECKS.length && CSV_ROW_CHECKS.every(c => files[c]), 'a check without a test file');
  for (const check of CSV_ROW_CHECKS) {
    const body = files[check];
    const rows = [...t.title, t.head, ...body], header = t.title.length;
    assert.deepEqual(csvRowVerdict(rows, header, spec).contradictions.map(c => c.check), [check], check);
    assert.equal(csvRowVerdict(rows, header, spec, CSV_ROW_CHECKS.filter(c => c !== check)).contradicts, false, check);
    assert.equal(csvRowVerdict(rows, header, spec, []).contradicts, false, check);
    assert.throws(() => inspectCsv(csvBytes(rows), spec), rowsRefused, check);
    assert.equal(inspectCsvThen(csvBytes(rows), spec).records, body.filter(r => r.length === 4 && /^\d+$/.test(r[0])).length, check);
  }
  // The structural checks apply only to the measured layouts: the same shapes in a Problem List Reminder are left as before.
  const p = TEMPLATES['problem-list-reminder'], prl = reportById('problem-list-reminder');
  for (const body of [[p.row('000123', 'A'), ['Staff: SAMPLE, STAFF'], p.row('000124', 'B')], [p.row('000123', 'A'), ['', 'Subtotal', '', '', '', '', '2']]]) {
    const bytes = csvBytes([...p.title, p.head, ...body]);
    assert.deepEqual(inspectCsv(bytes, prl), inspectCsvThen(bytes, prl));
  }
});
// What a caller sees. store.ingest of a file that it already refused before the fix (a marker with client rows; a client ID on a
// row of another width) gives the same code, status and message as before; readExport (the job) now refuses the same bytes
// before any result is reported, as INVALID_DOWNLOAD like every other inspectCsv refusal. Nothing is saved either way.
let rawNo = 0;
async function ingestRaw(report, bytes) {
  const id = `raw-${process.pid}-${++rawNo}`, name = `${id}.csv`, records = inspectCsvThen(bytes, reportById(report)).records;
  await writeFile(path.join(P.dir, name), bytes);
  await writeFile(path.join(P.dir, `${name}.json`), JSON.stringify({report, provider, start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], records, generated_at: new Date().toISOString()}));
  return P.store.ingest({id, filters: {report, start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'csv'}, state: 'running', result: {name, records, format: 'csv'}}, P.dir);
}
test('DEFECT-DATAIN-02 DEFECT-DATAIN-03 | TESTED | store.ingest keeps its code, status and message for the two shapes it already refused; readExport refuses them as INVALID_DOWNLOAD; nothing is saved', async () => {
  const t = TEMPLATES['progress-note-status'];
  const cases = [
    ['empty_marker_with_records', [t.row('000123', 'Seen; no records found in chart')], 'Report has contradictory empty-result and client rows.'],
    ['other_width_record', [t.row('000123', 'A'), ['000124', 'B', '01/15/2026']], 'A client record has an unexpected column count.']
  ].filter(([check]) => CSV_ROW_CHECKS.includes(check));
  assert.ok(cases.length);
  for (const [, body, message] of cases) {
    const bytes = csvBytes([...t.title, ['Parameters Selected:\nPatient:'], t.head, ...body]), before = batchCount();
    await assert.rejects(ingestRaw('progress-note-status', bytes), e => e.code === 'IMPORT_INVALID' && e.status === 502 && e.message === message);
    await assert.rejects(full('progress-note-status', bytes), e => e.code === 'INVALID_DOWNLOAD' && e.status === 502 && e.message === 'PCNX did not return a recognizable CSV report.');
    assert.equal(batchCount(), before);
  }
});

// ==== FINDING-DATAIN-01: Financial Eligibility, a row narrower than the "Audit Value" column =================================
// Before Dec 5 2026 the audit check read the action cell of every row below the header with normCell, so a row without that
// cell (a blank line, a footer of one cell, a row cut short) threw a TypeError instead of a refusal. Now such a row is refused
// with the message a row of the wrong width already got. The file stays refused; every file accepted before is accepted with
// the same result (guard below, oracle inspectCsvThen).
const FE_ROW_MESSAGE = 'Financial eligibility audit row has an invalid client identifier or width.';
const FE = reportById('financial-eligibility-change');
// What inspectCsvThen threw for such a row: the TypeError of normCell(undefined).
const feNarrowThen = e => e instanceof TypeError && /Cannot read properties of undefined/.test(e.message);
const outcomeKind = f => { try { return {ok: f()}; } catch (e) { return {err: e.message, typeError: e instanceof TypeError, rows: !!e.row_check}; } };
// The oracle for inspectCsv at 394e43c without a request: inspectCsvThen (above) followed by the row checks added on Dec 3
// (csvRowVerdict, not changed by this fix), which ran after every other check and refused with IMPORT_INVALID and a verdict.
function inspectCsvAt394(data, spec) {
  const r = inspectCsvThen(data, spec), v = csvRowVerdict(r.rows, r.header, spec, CSV_ROW_CHECKS);
  if (v.contradicts) throw Object.assign(new Error(`row check ${v.contradictions[0].check}`), {row_check: v});
  return r;
}
// Financial Eligibility exports as wide as can be imagined from the catalog's columns: the ten required columns and 0-3 more
// in any order (so the action column can be anywhere), a title and noise rows above the header, 0-4 action rows (any action
// word and letter case, wide clinical free text in the other cells, client names with credentials, numbers and commas),
// non-action rows of the header's width (prior values, totals with a blank client), an empty-result marker, 0-2 trailing
// blank rows, rows damaged as in B-DOC-099, and rows narrower than the action column anywhere below the header.
const FE_REQUIRED = ['Client', 'Audit Value', 'Date of Change', 'Episode Number', 'Guarantor', 'Guarantor Plan', 'Plan Level Start Date', 'Plan Level End Date', 'Coverage Effective Date', 'Coverage Expiration Date'];
const feCell = fc.oneof(hardCell(6), fc.constantFrom('Medi-Cal', 'DMC-ODS', '01/01/2026', '', '1', 'SAMPLE, STAFF LCSW #1234', '(555) 010-0000', 'Buprenorphine 8 mg/2 mg SL daily', '405 W Manchester Blvd, Ste A+4', 'Totals:', 'Records: 3'));
const feExport = fc.record({
  extra: fc.subarray(['Previous Guarantor', 'Comment', 'Program', 'Staff'], {maxLength: 3}), order: fc.array(fc.nat(), {minLength: 14, maxLength: 14}),
  rows: fc.array(fc.record({kind: fc.constantFrom('action', 'action', 'action', 'action', 'prior', 'prior', 'totals'), id: idText, name: fc.constantFrom('Example, Alpha', 'SAMPLE, ANA M. (JR)', 'Doe, John 2nd'), word: fc.constantFrom('Add', 'Edit', 'Delete', 'Review', 'EDIT', 'review', 'Added', 'Prior'), cells: fc.array(feCell, {minLength: 16, maxLength: 16}),
    damage: fc.constantFrom(...Array(12).fill('none'), 'dropLast', 'addCell', 'letterId', 'noParens')}), {maxLength: 4}),
  narrow: fc.array(fc.record({at: fc.nat(), width: fc.nat(), cells: fc.array(fc.constantFrom('', 'Total Changes:', '3', 'Report End', 'Page 1 of 1', 'Example, Alpha (000999)', 'Add'), {minLength: 12, maxLength: 12})}), {maxLength: 2}),
  noise: fc.array(fc.array(feCell, {minLength: 1, maxLength: 3}), {maxLength: 2}), marker: fc.constantFrom('no', 'no', 'no', 'no', 'no', 'yes'), trailing: fc.constantFrom(0, 0, 0, 0, 1, 2), opt: writerOptions
});
function feBytes(x, {narrow = true} = {}) {
  const head = [...FE_REQUIRED, ...x.extra];
  for (let i = head.length - 1; i > 0; i--) { const j = x.order[i] % (i + 1); [head[i], head[j]] = [head[j], head[i]]; }
  const W = head.length, col = h => head.indexOf(h), action = col('Audit Value'), body = [];
  for (const r of x.rows) {
    const row = r.cells.slice(0, W);
    row[col('Client')] = r.kind === 'totals' ? '' : `${r.name} (${r.id})`; row[col('Audit Value')] = r.kind === 'action' ? r.word : r.kind === 'totals' ? 'Totals:' : 'Prior Value';
    if (r.kind === 'action') {
      if (r.damage === 'dropLast') row.pop(); if (r.damage === 'addCell') row.push('extra');
      if (r.damage === 'letterId') row[col('Client')] = `${r.name} (${r.id}a)`; if (r.damage === 'noParens') row[col('Client')] = `${r.name} ${r.id}`;
    }
    body.push(row);
  }
  if (x.marker === 'yes') body.push(['No Data Found for Selected Parameters']);
  if (narrow) for (const n of x.narrow) body.splice(n.at % (body.length + 1), 0, n.cells.slice(0, 1 + n.width % Math.max(1, action)).slice(0, Math.max(1, action)));
  for (let i = 0; i < x.trailing; i++) body.push(['']);
  return {bytes: csvBytes([['SAPC Financial Eligibility Change Report'], ...x.noise, ['Changes for 01/01/2026 - 01/31/2026'], head, ...body], x.opt), action, narrowRows: body.filter(r => r.length <= action).length};
}
test('FINDING-DATAIN-01 | guard | every Financial Eligibility export accepted before the fix is accepted with the identical result, every refusal keeps its message (a row-check refusal stays a row-check refusal), and an export that ended in the narrow-row TypeError stays refused', t => {
  let ok = 0, typeErrors = 0, n = 0;
  fc.assert(fc.property(feExport, fc.constantFrom(false, false, true), (x, narrow) => {
    const {bytes} = feBytes(x, {narrow}), then = outcomeKind(() => inspectCsvAt394(bytes, FE)), now = outcomeKind(() => inspectCsv(bytes, FE));
    n++; if (then.ok) ok++;
    // The narrow-row TypeError (the flip this fix intends, asserted by the TESTED test below): the file stays refused.
    if (then.typeError) { typeErrors++; assert.ok(/Cannot read properties of undefined/.test(then.err), then.err); assert.ok(now.err !== undefined); }
    else if (then.rows) { assert.equal(now.rows, true); assert.equal(now.typeError, false); }
    else assert.deepEqual(now, then);
  }), {numRuns: 600});
  assert.ok(ok >= n * 0.25, `only ${ok} of ${n} accepted`); assert.ok(typeErrors >= n * 0.1, `only ${typeErrors} of ${n} reached the narrow-row case`); t.diagnostic(`${n} exports: ${ok} accepted before, ${typeErrors} ended in the narrow-row TypeError before`);
});
test('FINDING-DATAIN-01 | TESTED fixed Dec 5 2026 | a Financial Eligibility export with a row narrower than the "Audit Value" column below the header (a blank line, a one-cell footer, a row cut short; before, between or after the records) is refused by inspectCsv with the wrong-width message instead of a TypeError; readExport refuses it as before and nothing is saved', async () => {
  await fc.assert(fc.asyncProperty(feExport.map(x => ({...x, marker: 'no', rows: x.rows.map(r => ({...r, damage: 'none'})), narrow: x.narrow.length ? x.narrow : [{at: 99, width: 0, cells: Array(12).fill('')}]})).filter(x => feBytes(x).narrowRows > 0), async x => {
    const {bytes, narrowRows} = feBytes(x);
    assert.ok(narrowRows > 0);
    assert.throws(() => inspectCsvThen(bytes, FE), feNarrowThen);
    assert.throws(() => inspectCsv(bytes, FE), e => !(e instanceof TypeError) && e.message === FE_ROW_MESSAGE);
    const file = path.join(P.dir, `fe-narrow-${++fileNo}.csv.partial`); await writeFile(file, bytes);
    await assert.rejects(readExport(file, 'csv', FE), e => e.code === 'INVALID_DOWNLOAD' && e.message === 'PCNX did not return a recognizable CSV report.');
    const before = batchCount();
    await assert.rejects(P.ingest('financial-eligibility-change', bytes), e => e.message === FE_ROW_MESSAGE);
    assert.equal(batchCount(), before);
  }), {numRuns: 80});
  // The record's shape: records, then one blank line.
  const t = TEMPLATES['financial-eligibility-change'], bytes = csvBytes([...t.title, t.head, t.row('000999', 'Sample'), ['']]);
  assert.throws(() => inspectCsvThen(bytes, FE), feNarrowThen);
  assert.throws(() => inspectCsv(bytes, FE), {message: FE_ROW_MESSAGE});
});
