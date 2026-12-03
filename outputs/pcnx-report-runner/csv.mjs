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
  while (i < n) {
    let c = text.charCodeAt(i);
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
    let j = i + 1;
    while (j < n) { c = text.charCodeAt(j); if (c === 44 || c === 13 || c === 10 || c === 34) break; j++; }
    value += text.slice(i, j); i = j;
  }
  if (value || closed || row.length) { row.push(value); rows.push(row); }
  return rows;
}
export function decodeCsv(data) {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le');
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}
export function inspectCsv(data, spec) {
  const text = decodeCsv(data);
  if (/<!doctype\s+html|<html\b|<body\b/i.test(text)) throw new Error('HTML is not a CSV report.');
  const rows = parseCsv(text);
  if (spec?.history) return {...inspectHistory(rows,spec),charset:data[0]===0xff&&data[1]===0xfe?'utf-16le':'utf-8'};
  const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  // Same result as norm(): only whitespace runs other than a single ' ' are rewritten (replacing a lone ' ' with ' ' is
  // a no-op), so the whole-file pass no longer builds one replacement per cell separator.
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
