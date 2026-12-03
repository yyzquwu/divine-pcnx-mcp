// Datain bug properties: CSV parsing, checking and ingest (csv.mjs, store.mjs ingest, catalog-plans-drafts.mjs columns).
// Each test generalises one or more past bugs (B-DOC-*, B-HIST-*); see reports\bugs-datain.md in the pcnx-x100 work folder.
// Invented data only. Node-only; runs in a few seconds at the default 200 runs.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fc} from './prop.mjs';
import {inspectCsv, dateScope} from './csv.mjs';
import {reportById} from './catalog.mjs';
import {provider, programs} from './report.mjs';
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
test('B-HIST-040 | OPEN DEFECT | for every export whose printed parameter block names a provider, program or period other than the request (only one field differing), the acceptance pipeline (inspectCsv and ingest) refuses the file', {todo: 'DEFECT-DATAIN-09'}, async () => {
  await fc.assert(fc.asyncProperty(scopeCase, async c => {
    const {prog, bytes} = scopeFile(c);
    assert.equal(await accepted(P.ingest('progress-note-status', bytes, {programs: [prog]})), false, JSON.stringify(c));
  }), {numRuns: 20});
});
test('DEFECT-DATAIN-09 pin | a Progress Note Status file printing "Date Range: 01/01/2025 - 01/31/2025" for a January 2026 request is accepted and saved with its row', async () => {
  const {bytes} = scopeFile({field: 'year', site: 0});
  const b = await P.ingest('progress-note-status', bytes, {programs: [programs[0]]});
  assert.equal(b.records, 1);
  assert.equal(dateScope(inspectCsv(bytes, PNS), 'Date of Service', {start_date: '2026-01-01', end_date: '2026-01-31'}).in_range, 1);
});

// ---- B-HIST-041 (open): rows silently dropped, and a second table imported as records ---------------------------------------
// Record-like = a row after the header with at least one non-blank cell that is not a Totals/page line.
const anomaly = fc.constantFrom('short', 'long', 'blankId', 'shifted');
test('B-HIST-041 | OPEN DEFECT | for every export with one record-like row that is not a well-formed record (short, long, blank ID, or shifted so its ID column holds text), the ingest pipeline either refuses the file or saves that row; it never disappears silently', {todo: 'DEFECT-DATAIN-03'}, async () => {
  await fc.assert(fc.asyncProperty(fc.array(idText, {minLength: 1, maxLength: 3}), anomaly, async (ids, kind) => {
    const good = ids.map(id => [id, 'Sample', '01/02/2026', 'Final']);
    const odd = {short: ['000124', 'Sample', '01/03/2026'], long: ['000124', 'Sample', '01/03/2026', 'Final', 'x'], blankId: ['', 'Sample', '01/03/2026', 'Final'], shifted: ['Sample', '01/03/2026', 'Final', '000124']}[kind];
    const run = P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ...good, odd]));
    try { const b = await run; assert.equal(b.records, good.length + 1, `${kind}: row dropped silently`); } catch (e) { if (e instanceof assert.AssertionError) throw e; }
  }), {numRuns: 40});
});
test('DEFECT-DATAIN-03 pin (pipeline) | a blank-ID row and a shifted row pass both inspectCsv and ingest and are not saved', async () => {
  for (const odd of [['', 'Sample', '01/03/2026', 'Final'], ['Sample', '01/03/2026', 'Final', '000124']]) {
    const b = await P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ['000123', 'Sample', '01/02/2026', 'Final'], odd]));
    assert.equal(b.records, 1);
  }
  // Short and long rows with a numeric ID are refused at ingest (the job result still drops them: see DEFECT-DATAIN-03).
  await assert.rejects(P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ['000123', 'Sample', '01/02/2026', 'Final'], ['000124', 'Sample']])));
});
test('B-HIST-041 | OPEN DEFECT | for every export followed by a second table (blank line, its own header, numeric first cells), no row of the second table is saved as a record of the report; the file is refused or those rows are left out', {todo: 'DEFECT-DATAIN-10'}, async () => {
  await fc.assert(fc.asyncProperty(fc.array(idText, {minLength: 1, maxLength: 3}), fc.array(fc.integer({min: 1, max: 99999}), {minLength: 1, maxLength: 3}), fc.boolean(), async (ids, refs, sameWidth) => {
    const second = sameWidth ? [['Referral No', 'Reason', 'Status', 'Date'], ...refs.map(r => [String(r), 'Declined', 'Closed', '01/04/2026'])] : [['Referral No', 'Reason'], ...refs.map(r => [String(r), 'Declined'])];
    const run = P.ingest('progress-note-status', csvBytes([...preamble(), PNS_HEAD, ...ids.map(id => [id, 'Sample', '01/02/2026', 'Final']), [''], ...second]));
    try { const b = await run; assert.equal(b.records, ids.length, 'second-table rows imported as client records'); } catch (e) { if (e instanceof assert.AssertionError) throw e; }
  }), {numRuns: 40});
});
test('DEFECT-DATAIN-10 pin | the reproduction from the history review: a same-width second table row "555,Declined,01/04/2026" is saved as client 555', async () => {
  const head = ['Patient ID', 'Name', 'Date of Service'];
  const csv = inspectCsv(Buffer.from('Progress Note Status\nPatient ID,Name,Date of Service\n000123,A,01/02/2026\n,A,01/03/2026\n000124,B\nReferral No,Reason,Status\n555,Declined,01/04/2026\n'), {id: 'progress-note-status', form: 'Progress Note Status'});
  assert.deepEqual(csv.dataRows.map(r => r.join(',')), ['000123,A,01/02/2026', '555,Declined,01/04/2026']);
  const b = await P.ingest('progress-note-status', csvBytes([...preamble(), [...head, 'Form Status'], ['000123', 'A', '01/02/2026', 'Final'], [''], ['Referral No', 'Reason', 'Status', 'Date'], ['555', 'Declined', 'Closed', '01/04/2026']]));
  assert.deepEqual(P.patids(b.id), ['000123', '555']);
});

// ---- B-HIST-042 (open): an all-patient County and Aid Code file narrowed to one patient -------------------------------------
const CA_HEAD = ['PATID-EP', 'Patient Name', 'Eligibility Period', '271 Posted Date', 'Eligibility Info'];
const county = sentence => csvBytes([['County and Aid Code Report'], [`Parameters Selected: ${sentence}`], CA_HEAD, ['000999-1', 'Sample', '01/01/2026 - 01/31/2026', '01/05/2026', 'Eligible']]);
const narrowed = fc.tuple(fc.constantFrom('PATID', 'Client ID', 'Client', 'Selected PATID', 'PATID [Leave Blank to Select All]'), idText, fc.constantFrom('', ', Provider: DIVINE HEALTHCARE SERVICES, INC.', ' Date Range: 01/01/2026 - 01/31/2026'))
  .map(([label, id, tail]) => `${label}: ${id}${tail}`);
test('B-HIST-042 | OPEN DEFECT | for every all-patient County and Aid Code request, a returned file whose parameter line selects one patient (PATID/Client forms, padded IDs) is refused', {todo: 'DEFECT-DATAIN-11'}, async () => {
  await fc.assert(fc.asyncProperty(narrowed, async s => { assert.equal(await accepted(P.ingest('county-aid-code', county(s))), false, s); }), {numRuns: 30});
});
test('DEFECT-DATAIN-11 pin | "Parameters Selected: PATID: 00123" is accepted for an all-patient County and Aid Code request, like the all-patient form', async () => {
  for (const s of ['PATID: 00123', 'PATID: All', 'PATID:']) assert.equal((await P.ingest('county-aid-code', county(s))).records, 1, s);
});

// ---- B-HIST-043 (open): census rows for sites outside a site-scoped request ---------------------------------------------------
const CEN_HEAD = ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge'];
const census = sites => csvBytes([['Census Report'], ['Provider Site Admission Dates: 01/01/2026 - 01/31/2026'], CEN_HEAD, ...sites.map((s, i) => [String(999 - i).padStart(6, '0'), 'Sample', s, 'Active', '01/05/2026', ''])]);
test('B-HIST-043 | OPEN DEFECT | for every census request naming a set S of sites, a returned file with a record whose Program is outside S is refused', {todo: 'DEFECT-DATAIN-12'}, async () => {
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...programs), {minLength: 1, maxLength: 3}), fc.array(fc.constantFrom(...programs), {minLength: 1, maxLength: 4}), async (S, rows) => {
    fc.pre(rows.some(s => !S.includes(s)));
    assert.equal(await accepted(P.ingest('census', census(rows), {programs: S})), false);
  }), {numRuns: 30});
});
test('DEFECT-DATAIN-12 pin | a census request for one site accepts and saves a row of another site', async () => {
  const b = await P.ingest('census', census([programs[2], programs[3]]), {programs: [programs[2]]});
  assert.equal(b.records, 2);
});
