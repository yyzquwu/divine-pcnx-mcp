import { inspectHistory } from './history.mjs';
// Crystal CSV contains metadata and quoted multiline fields. Never split it by line.
// Grammar (unchanged since 0.18.x): ',' CR LF CRLF end a cell; a '"' opens a quoted cell only as the first character of an
// empty, not-yet-closed cell; '""' inside quotes is one quote; any other character after a closing quote, or a '"' inside
// an unquoted cell, is 'Malformed CSV.'; end of text inside quotes is 'Unterminated CSV field.'. Cells are copied as
// slices (Dec 3 2026: 1.6-1.9x faster than per-character concatenation, identical output and errors).
export function parseCsv(text) {
  const rows = []; let row = [], value = '', closed = false, i = 0;
  text = text.replace(/^\uFEFF/, '');
  const n = text.length;
  const bareCell = /[^,"\r\n]*/y;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 34 && !value && !closed) {
      let j = i + 1;
      for (;;) {
        const k = text.indexOf('"', j);
        if (k < 0) throw new Error('Unterminated CSV field.');
        value += text.slice(j, k);
        if (text.charCodeAt(k + 1) === 34) { value += '"'; j = k + 2; continue; }
        i = k + 1; break;
      }
      closed = true; continue;
    }
    if (c === 44 || c === 13 || c === 10) {
      row.push(value); value = ''; closed = false; i++;
      if (c !== 44) { rows.push(row); row = []; if (c === 13 && text.charCodeAt(i) === 10) i++; }
      continue;
    }
    if (closed || c === 34) throw new Error('Malformed CSV.');
    bareCell.lastIndex = i;
    bareCell.test(text); // Advances lastIndex without allocating a match array.
    value += text.slice(i, bareCell.lastIndex); i = bareCell.lastIndex;
  }
  if (value || closed || row.length) { row.push(value); rows.push(row); }
  return rows;
}
// Dec 3 2026 (DEFECT-DATAIN-01): the UTF-16LE branch is strict like the UTF-8 one. An odd byte count after the byte order mark
// (a download cut inside a code unit) or an unpaired surrogate throws the same TypeError (ERR_ENCODING_INVALID_ENCODED_DATA);
// every well-formed UTF-16LE body decodes exactly as Buffer.toString('utf16le') did (ignoreBOM keeps a second FEFF as text).
export function decodeCsv(data) {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(data.subarray(2));
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}
// DEFECT-DATAIN-09 and DEFECT-DATAIN-11 (fixed Dec 3 2026): the scope a report prints above its column header is compared with
// the request. Only these labels are recognised, each only inside one cell and on one line, and each can be switched off alone
// by removing it here. Observed on real exports (Dec 3 2026, 995 readable files): census prints "Provider Site Admission Dates:
// M/D/YYYY to M/D/YYYY"; authorization-status "Patient: All Patients ... Date Range: M/D/YYYY to M/D/YYYY"; county-aid-code
// "PATID: N/A, Provider: ... From: M/D/YYYY to M/D/YYYY"; medication-history "Date Range: M/D/YYYY to M/D/YYYY";
// progress-note-status "Patient:" with nothing after it. Every printed range equalled the request; every PATID was N/A and
// every Patient was All Patients or empty. No program label, no comparable provider value and no "Client ID:" parameter was
// observed, so none is recognised. "Print Date:" and "Run Date:" are never a range.
export const PRINTED_SCOPE_LABELS = Object.freeze([
  'admission_dates', // Provider Site Admission Dates: <date> to <date>
  'date_range',      // Date Range: <date> to <date>
  'from_range',      // From: <date> to <date>
  'patid',           // PATID: <value>   a value with a digit names one patient; N/A, All or nothing is all patients
  'patient',         // Patient: <value> a value with a digit names one patient; All Patients or nothing is all patients
]);
// DEFECT-DATAIN-12 (fixed Dec 3 2026): store.ingest applies its history site check to a census requested for named sites (a
// row whose Program names another site is refused). Measured: 2 readable one-site census exports, every row the requested site.
export const CENSUS_SITE_CHECK = true;
const SCOPE_LABELS = {
  admission_dates: ['range', 'Provider Site Admission Dates:'], date_range: ['range', 'Date Range:'], from_range: ['range', 'From:'],
  patid: ['patient', 'PATID:'], patient: ['patient', 'Patient:']
};
const DATE = String.raw`(\d{1,2})/(\d{1,2})/(\d{4})(?![\d/])`;
const scopeRx = {};
for (const [name, [kind, label]] of Object.entries(SCOPE_LABELS)) {
  const head = String.raw`(?:^|[ \t,;(])` + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, String.raw`[ \t]+`);
  scopeRx[name] = new RegExp(head + (kind === 'range' ? String.raw`[ \t]*${DATE}[ \t]*(?:to|through|thru|-|–|—)[ \t]*${DATE}` : String.raw`([^:\r\n]*)`), 'gi');
}
const isoOf = (m, d, y) => { const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`; return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString().slice(0, 10) === iso ? iso : null; };
// The cells above the column header (the whole file when there is no header), as inspectCsv passes them to printedScopeVerdict.
export const preambleCells = (rows, header) => rows.slice(0, header < 0 ? rows.length : header).flat();
// Pure. preamble: a string, an array of cells, or an array of rows of cells. request: {start_date, end_date} as YYYY-MM-DD
// (a catalog request always selects all patients). spec: the catalog entry (spec.end === null: the end date is not printed
// as a parameter, so only the start is compared). Returns what was recognised and every positive contradiction. A patient
// value (the text after the label up to the next colon or line end) is never returned, only whether it names one patient.
// enabled: the labels to recognise (PRINTED_SCOPE_LABELS).
export function printedScopeVerdict(preamble, request, spec, enabled = PRINTED_SCOPE_LABELS) {
  const cells = typeof preamble === 'string' ? [preamble] : Array.isArray(preamble) ? preamble.flat() : [];
  const on = new Set(enabled), recognised = [], contradictions = [];
  for (const cell of cells) for (const line of String(cell ?? '').split(/\r\n|\r|\n/)) for (const name of Object.keys(SCOPE_LABELS)) {
    if (!on.has(name)) continue;
    for (const m of line.matchAll(scopeRx[name])) {
      if (SCOPE_LABELS[name][0] === 'patient') {
        const one = /\d/.test(m[1]);
        recognised.push({label: name, kind: 'patient', one_patient: one});
        if (one) contradictions.push({label: name, field: 'patient'});
        continue;
      }
      const start = isoOf(m[1], m[2], m[3]), end = isoOf(m[4], m[5], m[6]);
      if (!start || !end) { recognised.push({label: name, kind: 'range', readable: false}); continue; }
      recognised.push({label: name, kind: 'range', start, end});
      if (typeof request?.start_date === 'string' && start !== request.start_date) contradictions.push({label: name, field: 'start_date', expected: request.start_date, printed: start});
      if (typeof request?.end_date === 'string' && spec?.end !== null && end !== request.end_date) contradictions.push({label: name, field: 'end_date', expected: request.end_date, printed: end});
    }
  }
  return {recognised, contradictions, contradicts: contradictions.length > 0};
}
// Thrown by inspectCsv when request is given and the printed scope contradicts it; readExport maps it to REPORT_MISMATCH.
const refuseScope = (rows, header, request, spec) => {
  if (!request) return;
  const verdict = printedScopeVerdict(preambleCells(rows, header), request, spec);
  if (verdict.contradicts) throw Object.assign(new Error('Printed report parameters differ from the request.'), {printed_scope: verdict});
};
// DEFECT-DATAIN-02, DEFECT-DATAIN-03, DEFECT-DATAIN-10 (fixed Dec 3 2026): the rows below the column header of a non-history
// export are classified, and a file whose rows positively contradict the measured layouts is refused instead of being
// returned as a valid (possibly empty) export with rows left out or foreign rows counted. Measured on 994 real exports of 8
// reports (Dec 3 2026, counts only): the client records always form one contiguous run; the only other rows are blank rows,
// one row narrower than the header after the last record (or alone) whose ID cell holds no client ID, and, in Provider
// Services files without client rows only, one header-width totals row with a blank ID cell and 2 or 3 filled cells. No row
// wider than the header, no repeated header, no empty-result marker together with client records. Each check can be
// switched off alone by removing it here (then that shape is accepted exactly as before):
export const CSV_ROW_CHECKS = Object.freeze([
  'other_width_record',        // a row of another width whose ID cell holds a client ID (store.ingest refused it already)
  'empty_marker_with_records', // "No data found" / "No records found" anywhere in a file that has client records (ingest refused it already)
  'header_width_non_record',   // layout reports only: a non-blank header-width row that is not a record (blank, shifted or
                               // unreadable ID) and not the Provider Services totals row (blank ID, 1 to 3 filled cells)
  'record_after_non_record',   // layout reports only: a client record below a non-blank row that is not a record (a second table)
]);
// The two structural checks apply only to the reports whose real layout was measured. Problem List Reminder and Documents in
// Draft had no saved export (their real files may group records under heading or subtotal rows), the history reports take
// inspectHistory, and a call without a catalog entry is not a report layout.
export const CSV_ROW_LAYOUT_REPORTS = Object.freeze(['census', 'authorization-status', 'progress-note-status', 'county-aid-code',
  'provider-services-closed', 'provider-services-submitted', 'discharge-reason', 'financial-eligibility-change']);
// What csvRowVerdict counts for each row below the header (names only; the classification itself is fixed).
export const CSV_ROW_KINDS = Object.freeze(['record', 'blank', 'other_width', 'other_width_record', 'totals_row', 'header_width_non_record']);
const ROW_MESSAGES = {
  other_width_record: 'A client record has an unexpected column count.',                       // = store.ingest's message
  empty_marker_with_records: 'Report has contradictory empty-result and client rows.',            // = store.ingest's message
  header_width_non_record: 'A row shaped like a client record has no valid client identifier.',
  record_after_non_record: 'Client records continue below a row that is not a record (a second table).'
};
const normCell = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
// Same result as normCell() of the whole text: only whitespace runs other than a single ' ' are rewritten (replacing a lone
// ' ' with ' ' is a no-op), so the whole-file pass does not build one replacement per cell separator.
const flatText = rows => rows.map(row => row.join(' ')).join(' ').replace(/\s{2,}|[^\S ]/g, ' ').trim().toLowerCase();
const EMPTY_MARKER = /no data found|no records found/i;
const idColumnOf = spec => {
  const fe = spec?.id === 'financial-eligibility-change';
  return c => spec?.id_column ? normCell(c) === normCell(spec.id_column) : fe ? normCell(c) === 'client' : /^(patid|patient id|member id|client id|patid-ep)$/i.test(normCell(c));
};
const idPatternOf = spec => spec?.id === 'financial-eligibility-change' || spec?.id_in_parens ? /\(\d+\)$/ : spec?.id === 'county-aid-code' ? /^\d+-\d+$/ : /^\d+$/;
// Pure. rows: parseCsv output; header: the header row index inspectCsv uses (-1: none); spec: the catalog entry; enabled: the
// checks to apply (CSV_ROW_CHECKS); flat (optional): flatText(rows) when the caller already has it. A record is exactly what
// inspectCsv counts in dataRows (header width, ID cell matching the report's ID pattern). Returns the count of each row kind
// below the header and one entry per contradicted check: {check, first_row (0-based index in rows; null for the marker),
// rows (how many rows)}, in the fixed order other_width_record, empty_marker_with_records, header_width_non_record,
// record_after_non_record (the first one names the refusal). No cell text is returned.
export function csvRowVerdict(rows, header, spec, enabled = CSV_ROW_CHECKS, flat) {
  const kinds = Object.fromEntries(CSV_ROW_KINDS.map(k => [k, 0])), found = {};
  const none = {kinds, contradictions: [], contradicts: false};
  if (spec?.history || !Array.isArray(rows) || !(header >= 0) || !rows[header]) return none;
  const on = new Set(enabled), width = rows[header].length, id = rows[header].findIndex(idColumnOf(spec)), rx = idPatternOf(spec);
  const layout = CSV_ROW_LAYOUT_REPORTS.includes(spec?.id), ps = !!spec?.id?.startsWith('provider-services-');
  const hit = (check, i) => { if (!on.has(check)) return; (found[check] ??= {check, first_row: i, rows: 0}).rows++; };
  let broken = false;
  for (let i = header + 1; i < rows.length; i++) {
    const r = rows[i], idCell = (r[id] || '').trim(), idOk = rx.test(idCell);
    if (r.length === width && idOk) { kinds.record++; if (broken && layout) hit('record_after_non_record', i); continue; }
    if (r.every(c => !String(c).trim())) { kinds.blank++; continue; }
    broken = true;
    if (r.length !== width) { if (idOk) { kinds.other_width_record++; hit('other_width_record', i); } else kinds.other_width++; continue; }
    if (ps && !idCell && r.filter(c => String(c).trim()).length <= 3) { kinds.totals_row++; continue; }
    kinds.header_width_non_record++; if (layout) hit('header_width_non_record', i);
  }
  if (kinds.record && on.has('empty_marker_with_records') && EMPTY_MARKER.test(flat ?? flatText(rows))) found.empty_marker_with_records = {check: 'empty_marker_with_records', first_row: null, rows: kinds.record};
  const contradictions = Object.keys(ROW_MESSAGES).filter(c => found[c]).map(c => found[c]);
  return {kinds, contradictions, contradicts: contradictions.length > 0};
}
// request (optional): the validated export request. Without it (store.ingest re-reads saved files) the printed scope is not checked.
export function inspectCsv(data, spec, request) {
  const text = decodeCsv(data);
  if (/<!doctype\s+html|<html\b|<body\b/i.test(text)) throw new Error('HTML is not a CSV report.');
  const rows = parseCsv(text);
  if (spec?.history) { const h = inspectHistory(rows,spec); refuseScope(h.rows, h.header, request, spec); return {...h,charset:data[0]===0xff&&data[1]===0xfe?'utf-16le':'utf-8'}; }
  const norm = normCell;
  const flat = flatText(rows);
  const title = spec?.id === 'census' ? 'Census Report' : spec?.form;
  if (title && spec?.id !== 'county-aid-code' && !(spec?.csv_titles ?? [title]).some(x => flat.includes(norm(x)))) throw new Error('Wrong report.');
  const batchStatus = flat.match(/batch status:\s*(open|closed|submitted)\b/)?.[1];
  if (spec?.status && !(spec.status === 'Closed' ? batchStatus === 'closed' : ['open','submitted'].includes(batchStatus))) throw new Error('Source batch status does not match the selected filter.');
  const totals = spec?.id?.startsWith('provider-services-') ? rows.filter(r => norm(r[0] || '') === 'totals:') : [];
  const zeroServices = totals.length === 1 && totals[0].some(c => /^services:\s*0$/.test(norm(c)));
  const empty = /no data found|no records found/i.test(flat) || zeroServices;
  const fe = spec?.id === 'financial-eligibility-change';
  const idCol = idColumnOf(spec);
  const header = rows.findIndex(r => r.some(idCol));
  if (!empty && header < 0) throw new Error('Report identifier header missing.');
  if (!rows.length || (!empty && rows[header].length < 3)) throw new Error('Incomplete report.');
  const id = header < 0 ? -1 : rows[header].findIndex(idCol);
  if (zeroServices && (header < 0 || !['client id','date of service','date billed','cpt code','voided?'].every(c => rows[header].some(x => norm(x) === c)))) throw new Error('Zero-service report columns missing.');
  if (zeroServices && rows.slice(header + 1).some(r => r.length === rows[header].length && norm(r[id]))) throw new Error('Zero-service total contradicts client records.');
  const idRx = idPatternOf(spec), dataRows = header < 0 ? [] : rows.slice(header + 1).filter(r => r.length === rows[header].length && idRx.test((r[id] || '').trim()));
  if (fe && !empty && !['client','audit value','date of change','episode number','guarantor','guarantor plan','plan level start date','plan level end date','coverage effective date','coverage expiration date'].every(c => rows[header].some(x => norm(x) === c))) throw new Error('Financial eligibility audit columns missing.');
  if (fe && !empty) {
    const action = rows[header].findIndex(x => norm(x) === 'audit value');
    // FINDING-DATAIN-01 (Dec 5 2026): a row narrower than the "Audit Value" column has no action cell; it used to end in a
    // TypeError (normCell(undefined)). It is refused with the message a row of the wrong width already got. Every other row
    // is checked exactly as before, in the same order.
    if (rows.slice(header + 1).some(r => r.length <= action || /^(add|edit|delete|review)$/i.test(norm(r[action])) && (r.length !== rows[header].length || !/\(\d+\)$/.test(norm(r[id]))))) throw new Error('Financial eligibility audit row has an invalid client identifier or width.');
  }
  if (spec?.id === 'county-aid-code' && !empty && (!flat.includes('parameters selected') || !['patid-ep','eligibility period','271 posted date'].every(c => rows[header].some(x => norm(x) === c)) || !rows[header].some(x => /^eligibil[i]?ty info$/.test(norm(x))))) throw new Error('Eligibility report columns or parameter header missing.');
  refuseScope(rows, header, request, spec);
  // DEFECT-DATAIN-02/-03/-10: after every other check, so a file refused before keeps its error. code and status are those
  // store.ingest gives the two shapes it already refused; readExport reports any inspectCsv refusal as INVALID_DOWNLOAD.
  const rowCheck = csvRowVerdict(rows, header, spec, CSV_ROW_CHECKS, flat);
  if (rowCheck.contradicts) throw Object.assign(new Error(ROW_MESSAGES[rowCheck.contradictions[0].check]), {code: 'IMPORT_INVALID', status: 502, row_check: rowCheck});
  return { rows, header, dataRows, empty: empty || dataRows.length === 0, empty_marker: zeroServices ? 'Services: 0' : null, source_batch_status: batchStatus || null, records: dataRows.length, charset: data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : 'utf-8' };
}
export function dateScope(csv, field, filters) {
  if (csv.header < 0 || !field) return null;
  const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const col = csv.rows[csv.header].findIndex(c => norm(c) === norm(field));
  if (col < 0) return { field, unavailable: true };
  const counts = { field, in_range: 0, before_start: 0, after_end: 0, missing_or_unreadable: 0 };
  for (const row of csv.dataRows) {
    const m = row[col].trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/);
    const d = m && `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    if (!d || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) counts.missing_or_unreadable++;
    else if (d < filters.start_date) counts.before_start++;
    else if (d > filters.end_date) counts.after_end++;
    else counts.in_range++;
  }
  return counts;
}
