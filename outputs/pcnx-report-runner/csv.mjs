import { inspectHistory } from './history.mjs';
export class CsvLimit extends Error {}
// Crystal CSV contains metadata and quoted multiline fields. Never split it by line.
export function parseCsv(text, bounded = false) {
  const rows = []; let row = [], escaped = '', quoted = false, end = -1, cells = 0;
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const field = i => {
    if (bounded && ++cells > 6_000_000) throw new CsvLimit();
    row.push(escaped + text.slice(start, end < 0 ? i : end));
    start = i + 1; end = -1; escaped = '';
  };
  const record = () => {
    if (bounded && rows.length >= 1_500_000) throw new CsvLimit();
    // Short rows otherwise retain the unused capacity grown by Array.push.
    rows.push(bounded ? row.slice() : row); row = [];
  };
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { escaped += text.slice(start,i) + '"'; start = i + 2; i++; }
      else if (c === '"') { quoted = false; end = i; }
    } else if (c === ',' || c === '\r' || c === '\n') {
      field(i);
      if (c !== ',') { record(); if (c === '\r' && text[i + 1] === '\n') start = ++i + 1; }
    } else if (c === '"' && i === start && end < 0) { quoted = true; start++; }
    else if (end >= 0 || c === '"') throw new Error('Malformed CSV.');
  }
  if (quoted) throw new Error('Unterminated CSV field.');
  if (start < text.length || end >= 0 || row.length) { field(text.length); record(); }
  return rows;
}
export function decodeCsv(data) {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le');
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}
const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
export function catalogIdentifierLabels(spec) {
  if (spec?.id_column) return [spec.id_column];
  if (spec?.id === 'financial-eligibility-change') return ['Client'];
  if (spec?.id === 'diagnosis-history') return ['Client Name (PATID)'];
  return ['PATID', 'Patient ID', 'Member ID', 'Client ID', 'PATID-EP'];
}
export function catalogRecordIdentifier(spec) {
  if (spec?.id_in_parens || ['financial-eligibility-change', 'diagnosis-history'].includes(spec?.id)) return /\(\d+\)$/;
  return spec?.id === 'county-aid-code' ? /^\d+-\d+$/ : /^\d+$/;
}
export function inspectCsv(data, spec) {
  const text = decodeCsv(data);
  if (/<!doctype\s+html|<html\b|<body\b/i.test(text)) throw new Error('HTML is not a CSV report.');
  const rows = parseCsv(text, true);
  if (spec?.history) return {...inspectHistory(rows,spec),charset:data[0]===0xff&&data[1]===0xfe?'utf-16le':'utf-8'};
  const flat = rows.map(r => r.join(' ')).join(' ').replace(/\s{2,}|[^\S ]/g, ' ').trim().toLowerCase();
  const title = spec?.id === 'census' ? 'Census Report' : spec?.form;
  if (title && spec?.id !== 'county-aid-code' && !(spec?.csv_titles ?? [title]).some(x => flat.includes(norm(x)))) throw new Error('Wrong report.');
  const batchStatus = flat.match(/batch status:\s*(open|closed|submitted)\b/)?.[1];
  if (spec?.status && !(spec.status === 'Closed' ? batchStatus === 'closed' : ['open','submitted'].includes(batchStatus))) throw new Error('Source batch status does not match the selected filter.');
  const totals = spec?.id?.startsWith('provider-services-') ? rows.filter(r => norm(r[0] || '') === 'totals:') : [];
  const zeroServices = totals.length === 1 && totals[0].some(c => /^services:\s*0$/.test(norm(c)));
  const empty = /no data found|no records found/i.test(flat) || zeroServices;
  const fe = spec?.id === 'financial-eligibility-change';
  const ids = new Set(catalogIdentifierLabels(spec).map(norm)), idCol = cell => ids.has(norm(cell));
  const header = rows.findIndex(r => r.some(idCol));
  if (!empty && header < 0) throw new Error('Report identifier header missing.');
  if (!rows.length || (!empty && rows[header].length < 3)) throw new Error('Incomplete report.');
  const id = header < 0 ? -1 : rows[header].findIndex(idCol);
  if (zeroServices && (header < 0 || !['client id','date of service','date billed','cpt code','voided?'].every(c => rows[header].some(x => norm(x) === c)))) throw new Error('Zero-service report columns missing.');
  if (zeroServices && rows.slice(header + 1).some(r => r.length === rows[header].length && norm(r[id]))) throw new Error('Zero-service total contradicts client records.');
  const recordId = catalogRecordIdentifier(spec);
  const dataRows = header < 0 ? [] : rows.slice(header + 1).filter(r => r.length === rows[header].length && recordId.test((r[id] || '').trim()));
  if (fe && !empty && !['client','audit value','date of change','episode number','guarantor','guarantor plan','plan level start date','plan level end date','coverage effective date','coverage expiration date'].every(c => rows[header].some(x => norm(x) === c))) throw new Error('Financial eligibility audit columns missing.');
  if (fe && !empty) {
    const action = rows[header].findIndex(x => norm(x) === 'audit value');
    if (rows.slice(header + 1).some(r => /^(add|edit|delete|review)$/i.test(norm(r[action])) && (r.length !== rows[header].length || !/\(\d+\)$/.test(norm(r[id]))))) throw new Error('Financial eligibility audit row has an invalid client identifier or width.');
  }
  if (spec?.id === 'county-aid-code' && !empty && (!flat.includes('parameters selected') || !['patid-ep','eligibility period','271 posted date'].every(c => rows[header].some(x => norm(x) === c)) || !rows[header].some(x => /^eligibil[i]?ty info$/.test(norm(x))))) throw new Error('Eligibility report columns or parameter header missing.');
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
