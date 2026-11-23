import { inspectHistory } from './history.mjs';
// Crystal CSV contains metadata and quoted multiline fields. Never split it by line.
export function parseCsv(text) {
  const rows = []; let row = [], value = '', quoted = false, closed = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { value += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else value += c;
    } else if (c === ',' || c === '\r' || c === '\n') {
      row.push(value); value = ''; closed = false;
      if (c !== ',') { rows.push(row); row = []; if (c === '\r' && text[i + 1] === '\n') i++; }
    } else if (c === '"' && !value && !closed) quoted = true;
    else { if (closed || c === '"') throw new Error('Malformed CSV.'); value += c; }
  }
  if (quoted) throw new Error('Unterminated CSV field.');
  if (value || closed || row.length) { row.push(value); rows.push(row); }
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
  const rows = parseCsv(text);
  if (spec?.history) return {...inspectHistory(rows,spec),charset:data[0]===0xff&&data[1]===0xfe?'utf-16le':'utf-8'};
  const flat = norm(rows.flat().join(' '));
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
