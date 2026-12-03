// Bug properties for saved history parsing (history.mjs) and the date-basis rules that guard history imports.
// Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectHistory, entries, quality, dxCols, medCols, clean, isoDate} from './history.mjs';
import {reportById, reports} from './catalog.mjs';
import {validate, headerMatches} from './report.mjs';
import {fc, product} from './prop.mjs';
import {cellArb, tempDir, memStore, ingestText, censusColumns, censusFilters, uid, mdy} from './prop-store-support.mjs';

const dxSpec = reportById('diagnosis-history'), medSpec = reportById('medication-history');
const PRACT = dxCols.indexOf('Diagnosing Practitioner'); // 12
const title = spec => [spec.form];
const dateCell = fc.oneof(fc.integer({min: -400, max: 400}).map(mdy), fc.constantFrom('', '2/30/2026', '13/1/2026', '1/1/2026 10:00 AM', '12/31/9999', '1/1/0001'), cellArb);
// One 18-field diagnosis record: identity cells are valid (the parser refuses rows without them), the rest is arbitrary.
const dxRecord = fc.record({cells: fc.array(cellArb, {minLength: 18, maxLength: 18}), patid: fc.stringMatching(/^0{0,2}[1-9][0-9]{0,5}$/), rid: fc.stringMatching(/^[0-9]{1,7}$/), dates: fc.array(dateCell, {minLength: 4, maxLength: 4})})
  .map(({cells, patid, rid, dates}) => {
    const r = [...cells];
    r[1] = `Invented Person (${patid})`; r[2] = rid;
    [4, 14, 16, 17].forEach((c, i) => { r[c] = dates[i]; });
    return r;
  });
const asObject = row => Object.fromEntries(dxCols.map((k, i) => [k, row[i]]));
const drop = r => [...r.slice(0, PRACT), ...r.slice(PRACT + 1)];

// Odd widths start at 3: rows of 1-2 cells may be blank or 'Page n' lines, which are skipped by design.
// The original failure: the current Crystal CSV has 17 fields (no Diagnosing Practitioner). Without the adapter every
// later date would move one column left. The original example is pinned through `examples`.
const original = [['DIVINE HEALTHCARE SERVICES, INC.', 'Invented Person (000999)', '17', 'Primary', '3/4/2026', 'F11.20', 'Invented dx', 'Active', '1', '1', 'Main', 'Y', 'Invented Doctor', 'Invented Clerk', '5/6/2026', '', '3/5/2026', '3/6/2026']];
test('B-DOC-133 | a diagnosis export in the known 17-field layout reads exactly as the 18-field export with the practitioner null (no date moves column); mixed or other widths are refused', () => {
  fc.assert(fc.property(fc.array(dxRecord, {minLength: 1, maxLength: 6}), fc.nat(), fc.integer({min: 3, max: 30}).filter(w => w !== 17 && w !== 18), (recs, pick, width) => {
    const full = inspectHistory([title(dxSpec), dxCols, ...recs], dxSpec);
    const short = inspectHistory([title(dxSpec), dxCols, ...recs.map(drop)], dxSpec);
    assert.deepStrictEqual(short.dataRows, recs.map(r => r.map((c, i) => i === PRACT ? null : c)));
    assert.equal(short.source_layout, 'diagnosis-csv-17-no-practitioner');
    assert.deepStrictEqual(short.omitted_fields, ['Diagnosing Practitioner']);
    assert.equal(full.source_layout, 'full-width');
    // Normalized entries: every date and field equal, practitioner null.
    short.dataRows.forEach((r, i) => {
      const [a] = entries('diagnosis-history', asObject(full.dataRows[i]), i), [b] = entries('diagnosis-history', asObject(r), i);
      const {source: sa, practitioner: pa, ...ra} = a, {source: sb, practitioner: pb, ...rb} = b;
      assert.deepStrictEqual(rb, ra); assert.equal(pb, null);
      for (const k of ['diagnosis_date', 'resolved_date', 'entry_date', 'submission_date']) assert.equal(b[k], isoDate(recs[i][{diagnosis_date: 4, resolved_date: 14, entry_date: 16, submission_date: 17}[k]]));
    });
    // Mixing the two layouts in one export is refused.
    if (recs.length > 1) { const k = 1 + pick % (recs.length - 1); assert.throws(() => inspectHistory([title(dxSpec), dxCols, ...recs.slice(0, k).map(drop), ...recs.slice(k)], dxSpec), /Mixed|width/); }
    // One record of any other width is refused.
    const odd = [...recs]; const at = pick % odd.length; const r = odd[at]; odd[at] = width < 18 ? r.slice(0, width) : [...r, ...Array(width - 18).fill('x')];
    assert.throws(() => inspectHistory([title(dxSpec), dxCols, ...odd], dxSpec), /width|identity/);
  }), {examples: [[original, 0, 16]]});
});

// Exhaustive over every report with a selectable date basis x every basis key of any report (plus missing and junk).
// validate is the request gate; headerMatches is the import gate that compares the export header with the request.
// Header labels: what PCNX prints for each basis (diagnosis: "Diagnosis Date" / "Submission Date"; authorization: the
// catalog labels). Domain: 2 diagnosis bases x 2 labels + 3 authorization bases x 3 labels (13 header checks), and
// 13 reports x 8 basis values for validate.
test('B-DOC-134 | the date basis is mandatory for reports that have one, and an export header naming one basis is never accepted for a request of another basis', () => {
  const printed = {'diagnosis-date': 'Diagnosis Date', 'diagnosis-entry': 'Submission Date', 'authorization-end': 'End Date of Auth', 'authorization-start': 'Begin Date of Auth', 'authorization-entry': 'Data Entry Date'};
  const allBases = [...new Set(reports.flatMap(r => Object.keys(r.date_bases ?? {})))];
  let checked = 0;
  for (const spec of reports) for (const basis of [undefined, '', 'made-up', ...allBases]) {
    const v = {report: spec.id, start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'csv', ...(basis === undefined ? {} : {date_basis: basis})};
    const ok = spec.date_bases ? Object.hasOwn(spec.date_bases, basis) : basis === undefined;
    let accepted; try { validate(v); accepted = true; } catch (e) { accepted = false; if (ok) throw e; }
    assert.equal(accepted, ok, `${spec.id} ${basis}`); checked++;
  }
  for (const spec of reports.filter(r => ['diagnosis-history', 'authorization-status'].includes(r.id))) for (const [want, got] of product(Object.keys(spec.date_bases), Object.keys(spec.date_bases))) {
    const header = `${printed[got]}, 01/01/2026 to 01/31/2026`;
    assert.equal(headerMatches(header, {report: spec.id, start_date: '2026-01-01', end_date: '2026-01-31', date_basis: want}), want === got, `${spec.id} request ${want} header ${got}`);
    checked++;
  }
  assert.equal(checked, reports.length * (3 + allBases.length) + 13, 'domain size');
});

// A medication form row: each of the six slots is empty (every slot cell blank, whitespace or missing) or populated
// (some slot cell has text; sometimes only the unlisted name).
const SLOT = ['Start Date', 'End Date', 'Status', 'Dosage', 'Frequency', 'Route', 'Additional'];
const slotCols = i => [`Medication Name ${i}`, `Unlisted Medication ${i}`, ...SLOT.map(k => `Medication ${i} ${k}`)];
const blankArb = fc.constantFrom(undefined, '', ' ', '\t', '\r\n');
const textArb = fc.oneof(fc.constantFrom('Invented Drug', 'x', '0', 'null', ' padded '), fc.integer({min: -40, max: 40}).map(mdy), cellArb.filter(s => !!clean(s)));
const slotArb = fc.oneof(
  fc.array(blankArb, {minLength: 9, maxLength: 9}).map(cells => ({kind: "empty", cells})),
  fc.array(fc.oneof(blankArb, textArb), {minLength: 9, maxLength: 9}).filter(c => c.some(v => v !== undefined && clean(v))).map(cells => ({kind: 'full', cells})),
  textArb.map(t => ({kind: 'full', cells: [undefined, t, ...Array(7).fill('')]})), // populated only by the unlisted name
);
const formArb = fc.record({slots: fc.array(slotArb, {minLength: 6, maxLength: 6}), symptoms: fc.oneof(blankArb, textArb), program: fc.oneof(blankArb, textArb)}).map(({slots, symptoms, program}) => {
  const r = {'Patient ID': '000999', 'Symptoms being treated': symptoms, Program: program, 'Medication Review Date': '3/4/2026', 'Form Status': 'Final'};
  slots.forEach((s, i) => slotCols(i + 1).forEach((k, j) => { if (s.cells[j] !== undefined) r[k] = s.cells[j]; }));
  return {r, populated: slots.flatMap((s, i) => s.kind === 'full' ? [i + 1] : [])};
});
test('B-DOC-135 | every populated medication slot yields exactly its own entry from its own columns; shared symptoms are identical across a form; forms without slots count as forms, not entries', () => {
  fc.assert(fc.property(fc.array(formArb, {minLength: 1, maxLength: 5}), forms => {
    let total = 0;
    forms.forEach(({r, populated}, seq) => {
      const ee = entries('medication-history', r, seq);
      assert.deepStrictEqual(ee.map(e => e.slot), populated);
      total += populated.length;
      for (const e of ee) {
        const [name, unlisted, start, end, status, dosage, frequency, route, additional] = slotCols(e.slot).map(k => r[k]);
        assert.deepStrictEqual({name: e.name, unlisted_name: e.unlisted_name, start_date: e.start_date, end_date: e.end_date, status: e.status, dosage: e.dosage, frequency: e.frequency, route: e.route, additional: e.additional},
          {name: name || null, unlisted_name: unlisted || null, start_date: isoDate(start), end_date: isoDate(end), status: status || null, dosage: dosage || null, frequency: frequency || null, route: route || null, additional: additional || null});
        assert.equal(e.symptoms, r['Symptoms being treated'] || null);
        assert.equal(e.symptoms_scope, 'all medications on source form; not drug-specific indication');
        assert.equal(e.source_row, seq + 1);
      }
    });
    const qy = quality('medication-history', forms.map(f => f.r));
    assert.equal(qy.entries, total);
    assert.equal(qy.source_rows, forms.length);
    assert.equal(qy.forms_without_medication, forms.filter(f => !f.populated.length).length);
  }));
});

// Zero data rows: accepted only with an explicit PCNX empty-result marker, in any casing or spacing; header-only output is
// unverified. Also for a plain (non-history) import through Store.ingest. A marker is the phrase in any casing with any
// surrounding whitespace; Store.ingest (store.mjs:158) does not collapse whitespace inside the phrase ("No   Data Found"), while
// inspectCsv and inspectHistory do. That disagreement refuses the import (fail-safe), so it is noted, not a defect.
const markers = ['No Data Found', 'no data found for selected parameters', 'NO RECORDS FOUND', '  no data found  ', '\tNo Data Found for Selected Parameters\t','No Data', 'Data Found', 'No Records', 'Nothing found', ''];
const isMarker = m => /no data found|no records found/i.test(clean(m));
test('B-DOC-136 | an export with no data rows is accepted as validated-empty only when it carries the explicit empty-result marker', async t => {
  // PCNX prints the marker between the title and the column header (history.test.mjs builds it the same way).
  fc.assert(fc.property(fc.constantFrom(dxSpec, medSpec), fc.constantFrom(...markers), fc.array(fc.constantFrom([], [''], ['', ' '], ['Page 1'], ['Page 2', 'of 3']), {maxLength: 3}), (spec, marker, filler) => {
    const cols = spec === dxSpec ? dxCols : medCols, rows = [title(spec), ...(marker ? [[marker]] : []), cols, ...filler];
    const marked = isMarker(marker);
    let r; try { r = inspectHistory(rows, spec); } catch (e) { assert.ok(!marked, `${JSON.stringify(marker)} refused: ${e.message}`); assert.match(e.message, /explicit empty-result marker/); return; }
    assert.ok(marked, `${JSON.stringify(marker)} accepted`); assert.equal(r.records, 0); assert.equal(r.empty, true);
  }), {examples: [[dxSpec, '', []]]});
  const s = memStore(t), dir = await tempDir(t, 'pcnx-prop-store-');
  for (const marker of markers) {
    const lines = [["Census Report"], ...(marker ? [[marker]] : []), censusColumns];
    const p = ingestText(s, dir, uid('e'), censusFilters(), lines, 0);
    if (isMarker(marker)) assert.equal((await p).records, 0, marker); else await assert.rejects(p, e => e.code === 'IMPORT_INVALID', JSON.stringify(marker));
  }
});
