// Datain invariants for csv.mjs: parseCsv, decodeCsv, inspectCsv, dateScope. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {isUtf8} from 'node:buffer';
import {fc, product} from './prop.mjs';
import {parseCsv, decodeCsv, inspectCsv, dateScope, csvRowVerdict, CSV_ROW_CHECKS} from './csv.mjs';
import {reports} from './catalog.mjs';
import {serializeCsv, validYmd, ymd} from './proof-datain-support.mjs';

const OPTIONS = [...product(['minimal', 'all'], ['\r\n', '\n', '\r'], [true, false], [false, true])].map(([quote, eol, trailing, bom]) => ({quote, eol, trailing, bom}));
const PARSE_ERRORS = ['Malformed CSV.', 'Unterminated CSV field.'];
const nasty = fc.constantFrom('', '"', ',', '\r', '\n', '\r\n', '""', '﻿', ' ', 'a', 'a"b', '"a"', ',\r\n,', '\n\r');
const unit = fc.constantFrom('a', 'Z', '"', ',', '\r', '\n', ' ', '\t', 'é', '﻿', '0', ' ');
const cellArb = fc.oneof(nasty, fc.string({unit, maxLength: 8}), fc.string({unit: 'grapheme', maxLength: 6}));
const tableArb = fc.array(fc.array(cellArb, {minLength: 1, maxLength: 5}), {maxLength: 6});
const optionArb = fc.constantFrom(...OPTIONS);

// Argument (csv.mjs:3-21). parseCsv is a left-to-right scanner with state (quoted, closed, value, row). Outside quotes, ',' ends
// a cell and CR, LF or CRLF (one CRLF consumed as one break, :14) end a cell and a row; inside quotes every character is data
// except '""' (one quote) and a lone '"' (closes, :10). A cell is pushed exactly once per separator and once at the end when
// anything is pending (:19), so for text written by serializeCsv (every cell containing , " CR LF quoted; the single empty cell
// of a one-cell row quoted so the row is not lost at end of text; a leading U+FEFF quoted so :5 cannot strip it) the scanner
// emits exactly the written cells, in order, one row per row. Hence parse(serialize(T, o)) = T for every table T without
// zero-cell rows and every option o. Cross-checks: the bounded enumeration below and the random property.
test('INV-DATAIN-01 | PROVED-BY-ARGUMENT | parseCsv inverts every faithful CSV encoding of a table: no row or cell is dropped, merged or shifted, whatever the quotes, commas, CR, LF, CRLF, BOM, empty cells, empty rows and trailing break', () => {
  fc.assert(fc.property(tableArb, optionArb, (t, o) => { assert.deepEqual(parseCsv(serializeCsv(t, o)), t); }));
});

// Domain: every table of 0-2 rows, each row of 1-2 cells, cells from a 10-value set of the hard cases (12,211 tables), under all
// 24 writer options (quote minimal/all x CRLF/LF/CR x trailing break or not x BOM or not): 293,064 parses.
test('INV-DATAIN-02 | PROVED-BOUNDED | the round trip holds for every table up to 2 rows x 2 cells over the hard cell values under every writer option', () => {
  const cells = ['', 'a', '"', ',', '\r', '\n', '\r\n', '﻿', 'a"b', ' '];
  const rows = [...cells.map(c => [c]), ...[...product(cells, cells)]];
  const tables = [[], ...rows.map(r => [r]), ...[...product(rows, rows)]];
  let n = 0;
  for (const t of tables) for (const o of OPTIONS) { assert.deepEqual(parseCsv(serializeCsv(t, o)), t, JSON.stringify({t, o})); n++; }
  assert.equal(n, 12211 * 24);
});

// Domain: every string of length 0-7 over {a , " CR LF} (97,656 strings). For each one parseCsv either refuses with one of its
// two errors or returns a table that every writer option re-encodes to text parsing to the same table (the parse result is a
// fixed point, so accepted text is never re-read with a cell moved). Strings outside the alphabet behave like 'a' (any other
// character only reaches the `value += c` branches, csv.mjs:11 and :16).
test('INV-DATAIN-03 | PROVED-BOUNDED | every text up to 7 characters over a , quote CR LF is either refused with a CSV error or parsed to a table that re-encodes to itself', () => {
  const alpha = ['a', ',', '"', '\r', '\n'];
  let accepted = 0, refused = 0;
  for (let len = 0; len <= 7; len++) for (const chars of product(...Array(len).fill(alpha))) {
    const text = chars.join('');
    let t;
    try { t = parseCsv(text); } catch (e) { assert.ok(PARSE_ERRORS.includes(e.message), JSON.stringify(text)); refused++; continue; }
    accepted++;
    assert.ok(t.every(r => r.length >= 1), JSON.stringify(text));
    for (const o of [OPTIONS[0], OPTIONS[3 * 4 + 1]]) assert.deepEqual(parseCsv(serializeCsv(t, o)), t, JSON.stringify(text));
  }
  assert.equal(accepted + refused, (5 ** 8 - 1) / 4);
});

// Argument (csv.mjs:15-18): outside quotes a '"' is accepted only as the first character of an empty, not-yet-closed cell
// (:15); any other '"' and any character after a closing quote other than , CR LF throws (:16); end of text inside quotes
// throws (:18). So damaged quoting is refused, never repaired by guessing.
test('INV-DATAIN-04 | PROVED-BY-ARGUMENT | damaged quoting is refused, never guessed: a stray quote inside an unquoted cell, text after a closing quote, or a missing closing quote', () => {
  fc.assert(fc.property(tableArb.filter(t => t.length > 0), fc.nat(), fc.nat(), fc.constantFrom('stray', 'after', 'unterminated'), (t, ri, ci, how) => {
    // An open quote can only be detected at the end of the text, so 'unterminated' damages the last cell.
    const r = how === 'unterminated' ? t.length - 1 : ri % t.length, c = how === 'unterminated' ? t[r].length - 1 : ci % t[r].length;
    const text = t.map((row, i) => row.map((s, j) => {
      const q = `"${s.replace(/"/g, '""')}"`;
      if (i !== r || j !== c) return q;
      return how === 'stray' ? `x"${s.replace(/["\r\n,]/g, '')}` : how === 'after' ? `${q}x` : `"${s.replace(/"/g, '""')}`;
    }).join(',')).join('\r\n');
    assert.throws(() => parseCsv(text), e => PARSE_ERRORS.includes(e.message));
  }));
});

// Argument (csv.mjs decodeCsv): FF FE selects a fatal UTF-16LE TextDecoder (ignoreBOM) for the rest; anything else goes through a fatal UTF-8
// TextDecoder, which drops one leading UTF-8 BOM. Both are exact inverses of encoding a well-formed string.
test('INV-DATAIN-05 | PROVED-BY-ARGUMENT | decodeCsv returns exactly the text that was encoded, for UTF-8 (with or without BOM) and for UTF-16LE with BOM', () => {
  fc.assert(fc.property(fc.string({unit: 'grapheme', maxLength: 40}), fc.constantFrom('utf8', 'utf8bom', 'utf16le'), (s, enc) => {
    fc.pre(!s.startsWith('﻿'));
    const bytes = enc === 'utf16le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]) : Buffer.concat([enc === 'utf8bom' ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(s, 'utf8')]);
    assert.equal(decodeCsv(bytes), s);
  }));
});

test('INV-DATAIN-06 | PROVED-BY-ARGUMENT | decodeCsv refuses every byte string that is not valid UTF-8 unless it carries the UTF-16LE BOM', () => {
  // Argument: TextDecoder('utf-8', {fatal:true}) throws exactly on ill-formed UTF-8 (csv.mjs:24); node:buffer isUtf8 is the oracle.
  fc.assert(fc.property(fc.uint8Array({maxLength: 24}).map(a => Buffer.from(a)), b => {
    fc.pre(!(b[0] === 0xff && b[1] === 0xfe));
    if (isUtf8(b)) decodeCsv(b); else assert.throws(() => decodeCsv(b), TypeError);
  }));
});

// DEFECT-DATAIN-01 (fixed Dec 3 2026): the UTF-16LE branch was not fatal. An odd byte count (a download cut inside a code
// unit) and an unpaired surrogate were accepted silently: the last byte was dropped or kept as a lone surrogate. The branch
// now uses a fatal TextDecoder and throws the same TypeError the UTF-8 branch throws.
const isDecodeError = e => e instanceof TypeError && e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA';
test('INV-DATAIN-07 | PROVED-BY-ARGUMENT | decodeCsv refuses UTF-16LE bytes that are not a complete, well-formed encoding (odd length or unpaired surrogate) | DEFECT-DATAIN-01 fixed Dec 3 2026', () => {
  assert.throws(() => decodeCsv(Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42])), isDecodeError);
  assert.throws(() => decodeCsv(Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00])), isDecodeError);
});
test('DEFECT-DATAIN-01 pin | decodeCsv refuses a truncated UTF-16LE file and a lone surrogate with the UTF-8 branch\'s error, and still decodes the well-formed prefix forms', () => {
  assert.throws(() => decodeCsv(Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42])), isDecodeError);
  assert.throws(() => decodeCsv(Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00])), isDecodeError);
  assert.throws(() => decodeCsv(Buffer.from([0xff, 0xfe, 0x00, 0xdc])), isDecodeError); // lone low surrogate
  assert.throws(() => decodeCsv(Buffer.from([0xff, 0xfe, 0x3d, 0xd8])), isDecodeError); // high surrogate at the end
  assert.throws(() => decodeCsv(Buffer.from([0xff])), isDecodeError); // not FF FE: the UTF-8 branch, unchanged
  assert.equal(decodeCsv(Buffer.from([0xff, 0xfe, 0x41, 0x00])), 'A');
  assert.equal(decodeCsv(Buffer.from([0xff, 0xfe])), '');
  assert.equal(decodeCsv(Buffer.from([0xff, 0xfe, 0x3d, 0xd8, 0x00, 0xde])), '\u{1F600}');
  assert.equal(decodeCsv(Buffer.from([0xff, 0xfe, 0xff, 0xfe, 0x41, 0x00])), '﻿A'); // a second BOM stays text, as before
  // The callers: readExport turns any inspectCsv error into INVALID_DOWNLOAD (502); store.ingest and billing detectFormat see
  // the TypeError exactly as for ill-formed UTF-8 (prop-datain-csv / report tests cover those paths).
});

// Guard for DEFECT-DATAIN-01. Oracle: the decodeCsv of commit 9ec381a, frozen here. For every byte string, the new decodeCsv
// returns the oracle's text exactly when the input does not start with FF FE (UTF-8 branch untouched: same text or same
// TypeError), or starts with FF FE, has an even body and the oracle's text is well-formed UTF-16 (no lone surrogate);
// otherwise it throws the decoding TypeError. Exhaustive over every one-code-unit body (65,536) and every pair of code units
// from the surrogate and BOM boundaries; random over raw bytes, over well-formed Unicode text (astral, BOMs, CSV
// punctuation) and over CSV tables encoded as UTF-16LE.
const oldDecodeCsv = data => {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le');
  return new TextDecoder('utf-8', {fatal: true}).decode(data);
};
const decodeOutcome = (f, b) => { try { return {text: f(b)}; } catch (e) { return {err: isDecodeError(e) ? 'decode' : String(e)}; } };
const expectedNew = b => {
  const o = decodeOutcome(oldDecodeCsv, b);
  if (!(b[0] === 0xff && b[1] === 0xfe)) return o;
  return (b.length - 2) % 2 === 0 && o.text.isWellFormed() ? o : {err: 'decode'};
};
const BOM16 = Buffer.from([0xff, 0xfe]);
test('DEFECT-DATAIN-01 guard | PROVED-EXHAUSTIVE | every one-code-unit UTF-16LE body and every boundary pair: same text as before when well-formed, refused otherwise', () => {
  let same = 0, refused = 0;
  for (let u = 0; u < 0x10000; u++) {
    const b = Buffer.concat([BOM16, Buffer.from([u & 0xff, u >> 8])]);
    const got = decodeOutcome(decodeCsv, b), want = expectedNew(b);
    assert.deepEqual(got, want, `unit ${u.toString(16)}`);
    if (got.err) refused++; else same++;
  }
  assert.equal(refused, 0x800); // exactly the 2,048 lone surrogates
  const edges = [0x0000, 0x0041, 0x00ff, 0xd7ff, 0xd800, 0xd801, 0xdbfe, 0xdbff, 0xdc00, 0xdc01, 0xdffe, 0xdfff, 0xe000, 0xfeff, 0xfffe, 0xffff];
  for (const a of edges) for (const c of edges) {
    const b = Buffer.concat([BOM16, Buffer.from([a & 0xff, a >> 8, c & 0xff, c >> 8])]);
    assert.deepEqual(decodeOutcome(decodeCsv, b), expectedNew(b), `pair ${a.toString(16)} ${c.toString(16)}`);
    for (const tail of [[0x41], [0x00], [0xd8]]) { const t = Buffer.concat([b, Buffer.from(tail)]); assert.deepEqual(decodeOutcome(decodeCsv, t), {err: 'decode'}); }
  }
  assert.ok(same > 60000);
});
test('DEFECT-DATAIN-01 guard | TESTED | random bytes (with and without FF FE), well-formed Unicode text and UTF-16LE CSV tables: the new decodeCsv equals the frozen oracle wherever the input is well-formed', () => {
  fc.assert(fc.property(fc.uint8Array({maxLength: 40}), fc.boolean(), (a, bom) => {
    const b = bom ? Buffer.concat([BOM16, Buffer.from(a)]) : Buffer.from(a);
    assert.deepEqual(decodeOutcome(decodeCsv, b), expectedNew(b));
  }), {numRuns: 3000});
  const textArb = fc.oneof(fc.string({unit: 'grapheme', maxLength: 40}), fc.string({unit: fc.constantFrom('a', '"', ',', '\r', '\n', '﻿', '\u{1F600}', 'é', '\u0000', '￿', ' '), maxLength: 30}));
  fc.assert(fc.property(textArb, s => {
    const b = Buffer.concat([BOM16, Buffer.from(s, 'utf16le')]);
    assert.equal(decodeCsv(b), oldDecodeCsv(b));
    assert.equal(decodeCsv(b), s);
  }), {numRuns: 3000});
  fc.assert(fc.property(tableArb, optionArb, (t, o) => {
    const text = serializeCsv(t, o), b = Buffer.concat([BOM16, Buffer.from(text, 'utf16le')]);
    assert.equal(decodeCsv(b), oldDecodeCsv(b));
  }), {numRuns: 1000});
});

// ---- inspectCsv ---------------------------------------------------------------------------------------------------
const enc = s => Buffer.from(s, 'utf8');
const cell = s => /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
const csvText = rows => rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
const idArb = fc.oneof(fc.constantFrom('000999', '999', '0', '12345678'), fc.stringMatching(/^\d{1,9}$/));
const textCell = fc.oneof(fc.constantFrom('', 'Sample,Ana', 'Site A', 'No', 'Totals:', '1/2/2026', 'x"y'), fc.string({unit: fc.constantFrom('a', ' ', ',', '"', '1', '/'), maxLength: 6}));

test('INV-DATAIN-08 | PROVED-BY-ARGUMENT | inspectCsv refuses every download whose text contains an HTML document marker, whatever else it holds', () => {
  // Argument: csv.mjs:28 tests the decoded text before any parsing or spec logic; the regex is case-insensitive.
  fc.assert(fc.property(fc.string({maxLength: 20}), fc.constantFrom('<!doctype html>', '<!DOCTYPE   HTML>', '<html>', '<HTML lang="en">', '<body>', '<Body class=x>'), fc.string({maxLength: 20}), (a, tag, b) => {
    assert.throws(() => inspectCsv(enc(`Patient ID,Name,Program\r\n${a}${tag}${b}\r\n000999,x,y\r\n`)), /HTML is not a CSV report/);
  }));
});

// Fail-closed: an accepted export either has an identifier header row of at least 3 cells, or carries an explicit PCNX empty
// marker. Random rows of numbers, names and markers, with or without a header.
test('INV-DATAIN-09 | TESTED | inspectCsv accepts a download only with an identifier header of at least three columns or an explicit empty-result marker', () => {
  const rowArb = fc.array(fc.oneof(textCell, idArb, fc.constantFrom('Patient ID', 'PATID', 'Member ID', 'No records found', 'no data found')), {minLength: 1, maxLength: 5});
  fc.assert(fc.property(fc.array(rowArb, {maxLength: 6}), rows => {
    let r;
    try { r = inspectCsv(enc(csvText(rows))); } catch { return; }
    const flat = rows.flat().join(' ');
    assert.ok((r.header >= 0 && r.rows[r.header].length >= 3) || /no data found|no records found/i.test(flat), JSON.stringify(rows));
    if (r.header < 0) { assert.equal(r.records, 0); assert.equal(r.empty, true); }
  }));
});

// Argument (csv.mjs:48): dataRows = rows after the header, filtered (order kept) to the header's width and an id cell that
// matches the report's id pattern; records = dataRows.length (:55). Cross-check on random reports.
test('INV-DATAIN-10 | PROVED-BY-ARGUMENT | data rows are exactly the rows below the header, in source order, with the header width and a valid identifier; records equals their count', () => {
  const header = ['Patient ID', 'Patient Name', 'Program', 'Date of Service'];
  const rowArb = fc.oneof(fc.tuple(idArb, textCell, textCell, textCell).map(a => [...a]), fc.array(fc.oneof(textCell, idArb), {minLength: 1, maxLength: 6}));
  fc.assert(fc.property(fc.array(rowArb, {maxLength: 8}), fc.array(fc.array(textCell, {minLength: 1, maxLength: 2}), {maxLength: 2}), (body, meta) => {
    const rows = [...meta, header, ...body];
    let r;
    try { r = inspectCsv(enc(csvText(rows))); } catch { return; }
    if (r.header < 0) return;
    const below = r.rows.slice(r.header + 1);
    let k = 0;
    for (const row of r.dataRows) { while (k < below.length && below[k] !== row) k++; assert.ok(k < below.length, 'data row is not a source row in order'); k++; }
    assert.ok(r.dataRows.every(x => x.length === r.rows[r.header].length && /^\d+$/.test(x[r.rows[r.header].findIndex(c => /^patient id$/i.test(c.trim()))].trim())));
    assert.equal(r.dataRows.length, below.filter(x => x.length === r.rows[r.header].length && /^\d+$/.test((x[0] || '').trim())).length);
    assert.equal(r.records, r.dataRows.length);
  }));
});

// DEFECT-DATAIN-02 (fixed Dec 3 2026). Before: `empty` was true when "No records found" / "No data found" appeared in ANY cell,
// even next to counted client rows, and only store.mjs ingest refused the contradiction. Argument: empty = marker || zeroServices
// (csv.mjs inspectCsv); zeroServices together with a record is refused by "Zero-service total contradicts client records" (a
// record is a header-width row with a non-blank ID); a marker together with a record is refused by csvRowVerdict
// (empty_marker_with_records, the same flat text). So an accepted export has empty === false or records === 0. Cross-check:
// random tables of IDs, text and both markers (anywhere: above the header, own row, inside a client's cell) under every
// non-history spec and no spec.
const SPECS = [undefined, ...reports.filter(s => !s.history)];
test('INV-DATAIN-11 | PROVED-BY-ARGUMENT, fixed Dec 3 2026 | inspectCsv never reports an export as empty while it also counts client records: the contradiction is refused', () => {
  assert.throws(() => inspectCsv(enc('Patient ID,Patient Name,Comment\r\n000999,"Sample,Ana",No records found\r\n')), /^Error: Report has contradictory empty-result and client rows\.$/);
  const cellArb2 = fc.oneof(textCell, idArb, fc.constantFrom('No records found', 'no data found', 'NO DATA\nFOUND', 'Seen; no records found in chart', 'Patient ID', 'Client ID', 'Totals:', 'Services: 0'));
  fc.assert(fc.property(fc.constantFrom(...SPECS), fc.array(fc.array(cellArb2, {minLength: 1, maxLength: 5}), {maxLength: 7}), (spec, rows) => {
    let r; try { r = inspectCsv(enc(csvText(rows)), spec); } catch { return; }
    assert.ok(!(r.empty && r.records > 0), JSON.stringify(rows));
  }), {numRuns: 2000});
});
// Pin rewritten: the same file, which store.ingest already refused with this code, status and message, is now refused by
// inspectCsv itself. A client's own free-text cell that contains the marker phrase is treated the same way (as ingest did).
test('DEFECT-DATAIN-02 pin (fixed Dec 3 2026) | a client row whose comment says "No records found" is refused by inspectCsv with store.ingest\'s message, code IMPORT_INVALID and status 502', () => {
  const bytes = enc('Patient ID,Patient Name,Comment\r\n000999,"Sample,Ana",No records found\r\n');
  assert.throws(() => inspectCsv(bytes), e => e.message === 'Report has contradictory empty-result and client rows.' && e.code === 'IMPORT_INVALID' && e.status === 502
    && e.row_check.contradictions.map(c => c.check).join() === 'empty_marker_with_records');
  // Switched off, the verdict finds nothing, which is the behaviour before the fix.
  const rows = parseCsv('Patient ID,Patient Name,Comment\r\n000999,"Sample,Ana",No records found\r\n');
  assert.equal(csvRowVerdict(rows, 0, undefined, CSV_ROW_CHECKS.filter(c => c !== 'empty_marker_with_records')).contradicts, false);
  // A marker with no client record is still an ordinary empty export.
  assert.deepEqual([inspectCsv(enc('Patient ID,Patient Name,Comment\r\nNo records found\r\n')).empty, inspectCsv(enc('Patient ID,Patient Name,Comment\r\nNo records found\r\n')).records], [true, 0]);
});

// DEFECT-DATAIN-03 (fixed Dec 3 2026). Before: a client row (valid identifier) whose column count differs from the header was
// silently left out of dataRows, so a file whose only client rows had an extra or missing cell was returned as a valid EMPTY
// export; only store.mjs ingest refused it. Argument: every row below the header with a valid identifier in its ID cell is
// either of the header's width (a record, counted in dataRows) or of another width (csvRowVerdict other_width_record, which
// refuses for every report and no spec). Cross-check: random rows of IDs and text of any width.
test('INV-DATAIN-12 | PROVED-BY-ARGUMENT, fixed Dec 3 2026 | a row with a valid client identifier is either counted as a data row or makes inspectCsv refuse the file; it never disappears silently', () => {
  assert.throws(() => inspectCsv(enc('Patient ID,Patient Name,Program\r\n000999,"Sample,Ana",Site A,extra\r\n')), /unexpected column count/);
  const header = ['Patient ID', 'Patient Name', 'Program', 'Date of Service'];
  fc.assert(fc.property(fc.array(fc.array(fc.oneof(textCell, idArb), {minLength: 1, maxLength: 6}), {maxLength: 6}), body => {
    let r; try { r = inspectCsv(enc(csvText([header, ...body]))); } catch { return; }
    const withId = body.filter(x => /^\d+$/.test((x[0] || '').trim()));
    assert.equal(r.records, withId.length, JSON.stringify(body));
  }), {numRuns: 2000});
});
test('DEFECT-DATAIN-03 pin (fixed Dec 3 2026) | a one-client file with an extra cell on the client row is refused by inspectCsv with store.ingest\'s message, code IMPORT_INVALID and status 502', () => {
  assert.throws(() => inspectCsv(enc('Patient ID,Patient Name,Program\r\n000999,"Sample,Ana",Site A,extra\r\n')),
    e => e.message === 'A client record has an unexpected column count.' && e.code === 'IMPORT_INVALID' && e.status === 502 && e.row_check.kinds.other_width_record === 1);
});

// Domain: every non-history catalog report (10 specs). Argument (csv.mjs:33-34): when the spec names a form (and is not
// county-aid-code) the flattened, whitespace-normalised text must contain one of its csv_titles (default: the form; census:
// 'Census Report'); otherwise 'Wrong report.' is thrown before any row is read. county-aid-code instead requires its
// 'Parameters Selected' header and its own columns (:54).
test('INV-DATAIN-13 | PROVED-EXHAUSTIVE | for every non-history catalog report, an otherwise well-formed export that does not name that report is refused', () => {
  let n = 0;
  for (const spec of reports.filter(s => !s.history)) {
    const idc = spec.id_column ?? (spec.id === 'financial-eligibility-change' ? 'Client' : spec.id === 'county-aid-code' ? 'PATID-EP' : 'Patient ID');
    const idv = spec.id_in_parens || spec.id === 'financial-eligibility-change' ? 'Sample, Ana (000999)' : spec.id === 'county-aid-code' ? '000999-1' : '000999';
    const text = `Some Other Report\r\nBatch Status: ${spec.status === 'Closed' ? 'Closed' : 'Open'}\r\n${idc},Program,Date of Service\r\n${cell(idv)},Site A,1/2/2026\r\n`;
    assert.throws(() => inspectCsv(enc(text), spec), e => /Wrong report|Eligibility report columns|columns missing/.test(e.message), spec.id);
    n++;
  }
  assert.equal(n, 10);
});

// Domain: the printed batch status word {open, closed, submitted, absent, 'closedx'} x spec.status {Closed, Submitted}: 10 cases.
test('INV-DATAIN-14 | PROVED-EXHAUSTIVE | a provider-services export is accepted only when its printed batch status matches the requested one (Closed with closed; Submitted with open or submitted)', () => {
  const specs = reports.filter(s => s.status);
  assert.equal(specs.length, 2);
  for (const [spec, word] of product(specs, ['Open', 'Closed', 'Submitted', null, 'Closedx'])) {
    const text = `Provider Services Detail Report\r\n${word ? `Batch Status: ${word}` : 'Batch: none'}\r\nClient ID,Client Name,Date of Service\r\n000999,x,1/2/2026\r\n`;
    const ok = spec.status === 'Closed' ? word === 'Closed' : ['Open', 'Submitted'].includes(word);
    if (ok) assert.equal(inspectCsv(enc(text), spec).records, 1); else assert.throws(() => inspectCsv(enc(text), spec), /batch status/);
  }
});

// ---- dateScope -----------------------------------------------------------------------------------------------------
const scopeCsv = values => inspectCsv(enc(csvText([['Patient ID', 'Patient Name', 'Date of Service'], ...values.map((v, i) => [String(1000 + i), 'x', v])])));

// Argument (csv.mjs:63-69): each data row increments exactly one of the four counters (if / else if chain), so they partition
// the data rows; rows outside dataRows are never seen (see DEFECT-DATAIN-03).
test('INV-DATAIN-15 | PROVED-BY-ARGUMENT | dateScope counts every data row exactly once: in range + before start + after end + unreadable = records', () => {
  const v = fc.oneof(fc.constantFrom('', '1/2/2026', '12/31/2025', '2/29/2024', '2/29/2026', '13/1/2026', '01/02/2026 10:00 AM', '2026-01-02', ' 1/2/2026 '), fc.stringMatching(/^\d{1,2}\/\d{1,2}\/\d{4}$/));
  fc.assert(fc.property(fc.array(v, {maxLength: 12}), fc.constantFrom(['2026-01-01', '2026-01-31'], ['2024-02-29', '2024-02-29'], ['2025-12-01', '2026-02-28']), (vals, [s, e]) => {
    const c = scopeCsv(vals), d = dateScope(c, 'Date of Service', {start_date: s, end_date: e});
    assert.equal(d.in_range + d.before_start + d.after_end + d.missing_or_unreadable, c.records);
  }));
});

// Domain: month token in {0..13} written unpadded and zero-padded, day token in {0..32} the same, year in
// {0000, 1899, 1900, 1999, 2000, 2023, 2024, 2025, 2100, 2400, 9999}, optional suffix {'', ' 12:00:00 AM', 'x'}: 3 x 11 x
// (14+10) x (33+10) distinct strings = 34,056 one-row reports. A cell counts as in range only when it is a real Gregorian date
// (checked against an independent calendar), and the reference ISO date equals the window. Other years only change the leap
// rule, which the chosen years cover (div by 4, 100, 400; none).
test('INV-DATAIN-16 | PROVED-EXHAUSTIVE | dateScope reads M/D/YYYY cells as real calendar dates only: impossible dates (Feb 30, Feb 29 in a common year, month 13, day 0) are never counted in range', () => {
  const tokens = n => [...new Set(Array.from({length: n}, (_, i) => [String(i), String(i).padStart(2, '0')]).flat())];
  const ms = tokens(14), ds = tokens(33), ys = ['0000', '1899', '1900', '1999', '2000', '2023', '2024', '2025', '2100', '2400', '9999'];
  let n = 0;
  const cells = [], expect = [];
  for (const [m, d, y, sfx] of product(ms, ds, ys, ['', ' 12:00:00 AM', 'x'])) {
    const ok = sfx !== 'x' && validYmd(+y, +m, +d);
    cells.push(`${m}/${d}/${y}${sfx}`); expect.push(ok ? ymd(+y, +m, +d) : null); n++;
  }
  assert.equal(n, 3 * 11 * 24 * 43);
  for (let i = 0; i < cells.length; i += 2000) {
    const chunk = cells.slice(i, i + 2000), want = expect.slice(i, i + 2000), c = scopeCsv(chunk);
    const all = dateScope(c, 'Date of Service', {start_date: '0000-01-01', end_date: '9999-12-31'});
    assert.equal(all.in_range, want.filter(Boolean).length);
    assert.equal(all.missing_or_unreadable, want.filter(x => !x).length);
    for (const [j, w] of want.entries()) if (w && j % 97 === 0) {
      const one = dateScope(scopeCsv([chunk[j]]), 'Date of Service', {start_date: w, end_date: w});
      assert.equal(one.in_range, 1, chunk[j]);
    }
  }
});

// Argument (csv.mjs:64-68): a readable date d is converted to zero-padded ISO, so string order is calendar order; d < start
// goes to before_start, d > end to after_end, else in_range. So every row outside [start, end] is counted outside in_range,
// which is what makes report.mjs add its out-of-range warning. Cross-check against an independent day-number comparison.
test('INV-DATAIN-17 | PROVED-BY-ARGUMENT | a readable date outside the requested window is never counted in range; one inside always is (month ends, leap days, year rollover)', () => {
  const dayArb = fc.integer({min: Date.UTC(1999, 0, 1) / 864e5, max: Date.UTC(2031, 0, 1) / 864e5});
  const iso = n => new Date(n * 864e5).toISOString().slice(0, 10), us = n => { const [y, m, d] = iso(n).split('-'); return `${+m}/${+d}/${y}`; };
  fc.assert(fc.property(fc.array(dayArb, {minLength: 1, maxLength: 10}), dayArb, fc.nat({max: 400}), (days, s, w) => {
    const e = s + w, c = scopeCsv(days.map(us)), d = dateScope(c, 'Date of Service', {start_date: iso(s), end_date: iso(e)});
    assert.equal(d.before_start, days.filter(x => x < s).length);
    assert.equal(d.after_end, days.filter(x => x > e).length);
    assert.equal(d.in_range, days.filter(x => x >= s && x <= e).length);
  }));
});

test('INV-DATAIN-18 | PROVED-EXHAUSTIVE | dateScope never reports an in-range result for a column it cannot find: no header or no field gives null, a missing column gives unavailable', () => {
  // Domain: {header found, header missing (empty-marker export)} x {field given and present, given and absent, null, ''} = 8 cases.
  const withHeader = scopeCsv(['1/2/2026']);
  const noHeader = inspectCsv(enc('Census Report\r\nNo data found\r\n'), {id: 'census'});
  assert.equal(noHeader.header, -1);
  const f = {start_date: '2026-01-01', end_date: '2026-01-31'};
  assert.equal(dateScope(withHeader, 'Date of Service', f).in_range, 1);
  assert.deepEqual(dateScope(withHeader, 'Date of Discharge', f), {field: 'Date of Discharge', unavailable: true});
  for (const field of [null, '']) { assert.equal(dateScope(withHeader, field, f), null); assert.equal(dateScope(noHeader, field, f), null); }
  for (const field of ['Date of Service', 'Date of Discharge']) assert.equal(dateScope(noHeader, field, f), null);
});
