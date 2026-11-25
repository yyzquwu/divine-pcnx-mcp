import { inspectHistory } from './history.mjs';
import { allCatalogPatients, reportProvider, reports } from './catalog.mjs';
import { requiredColumns } from './catalog-plans-drafts.mjs';
export class CsvLimit extends Error {}
export class CatalogSectionMismatch extends Error {}
export class CsvSchemaError extends Error {}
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
  if (spec?.id === 'county-aid-code') return ['Patid-Ep'];
  return ['PATID', 'Patient ID', 'Member ID', 'Client ID', 'PATID-EP'];
}
export function catalogRecordIdentifier(spec) {
  if (spec?.id_in_parens || ['financial-eligibility-change', 'diagnosis-history'].includes(spec?.id)) return /\(\d+\)$/;
  return spec?.id === 'county-aid-code' ? /^\d+-\d+$/ : /^\d+$/;
}
export const catalogSectionRecord = spec => new RegExp(catalogRecordIdentifier(spec).source + String.raw`|^\d+(?:-\d+)?$|^[a-z]{1,12}-\d+$`, 'i');
const reportTitles = spec => spec.csv_titles ?? (spec.id === 'census' ? ['Census Report', spec.form] : [spec.form]);
const titleKey = s => norm(s).replace(/ report$/, '');
const titles = new Set(reports.flatMap(reportTitles).map(titleKey));
export const catalogTitles = spec => [...new Set([...reports.flatMap(reportTitles), ...reportTitles(spec)])];
export const catalogTitleQualifier = String.raw`(?:[-–—]\s+\S[^\r\n]*|\([^()\r\n]+\)|by\s+program|for\s+\S[^\r\n]*|\d{1,2}/\d{1,2}/\d{4}(?:[ \t][^\r\n]*)?)`;
const qualifiedTitle = new RegExp(String.raw`^(.+?\sreport)\s+(${catalogTitleQualifier})$`, 'i');

function sectionHeading(text, spec, ownTitles) {
  const line = text.replace(/\s+/g, ' ').trim();
  const exact = titleKey(line);
  if (ownTitles.has(exact) || titles.has(exact)) return { name: exact };
  const match = qualifiedTitle.exec(line);
  if (!match) return;
  const name = titleKey(match[1]), qualifier = match[2];
  if (!ownTitles.has(name)) return titles.has(name) ? { name } : undefined;
  if (spec.id === 'census') {
    const agency = qualifier.match(/^[-–—]\s+(.+)$/);
    if (agency) return { name, field: 'Provider: ' + agency[1] };
    if (spec.reporting_criteria && norm(qualifier) === '(' + norm(spec.reporting_criteria) + ')') {
      return { name, field: 'Report Criteria: ' + spec.reporting_criteria };
    }
  }
  if (spec.id === 'progress-note-status') {
    const range = qualifier.match(/^for\s+(.+)$/i);
    if (range) return { name, field: 'Date Range: ' + range[1] };
    if (norm(qualifier) === 'by program') return { name };
  }
  return { name, ambiguous: true };
}
export const catalogWorkbookIdentifierLabels = spec => [...catalogIdentifierLabels(spec),
  ...(!spec.id_column && !spec.history && spec.id !== 'county-aid-code' ? ['PATID #'] : [])];
export const catalogWorkbookIdentifiers = [...new Set(reports.flatMap(catalogWorkbookIdentifierLabels))];
const knownIds = new Set(catalogWorkbookIdentifiers.map(norm));
const emptyLine = /^(?:no data found|no records found)\b/i;
const countyParameters = /^parameters?\s+selected(?:\s*:|\s*$)/i;
const hasSelectedParameters = row => row.some(cell => countyParameters.test(cell.trim()));
const censusColumns = ['Patient ID', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge'];
const censusKeys = censusColumns.map(norm);
export const censusProgramLine = /^\s*program\s*:\s*([^\r\n]+?)\s*$/i;
const censusProgramCaption = /^\s*program\s*:?\s*$/i;
const censusLevelLine = /^\s*level of care\s*:\s*ASAM\s+\d(?:\.\d)?\s*$/i;
const censusTotalLine = /^\s*total for (.+?):\s*$/i;
export const censusWorkbookNeighbors = new RegExp(censusProgramLine.source + '|' + censusLevelLine.source + '|' + censusTotalLine.source, 'i');
export const catalogColumnCaption = /^[\p{Zs}\t\r\n]*[\p{L}][\p{L}\p{M}\p{N}\p{Zs}\t\r\n._()/&#?%'\u2019-]*$/u;
export const catalogPageNumber = /^\s*page\s+(\d{1,7})\s+of\s+(\d{1,7})\s*$/i;
const agencyCaption = norm(reportProvider).replace(/\.$/, '');
const pageCaptions = new Set(['confidential', agencyCaption, agencyCaption.replace(/,\s*inc$/, '')]);
const staffRole = /^(?:counselor|practitioner)\s*:?$/i;
const staffName = /^[\p{L}\p{M}.'’-]+(?:[ \t]+[\p{L}\p{M}.'’-]+){1,4}$/u;
const summaryName = /^[^:\r\n]+$/;
const rowDate = /^(?:\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})(?:$|[ T]\d{1,2}:\d{2})/;
const fieldLabel = /^(?:[\p{L}][\p{L}\p{Zs}()/#-]*\s*:|(?:printed(?: on| by)?|run date|report date|date range|(?:(?:enter|data entry) )?(?:start|begin|end) date|provider|programs?(?:\(s\))?)$)/iu;
const dataValue = value => {
  const text = value?.trim();
  return text && !fieldLabel.test(text);
};
const recordShape = (row, dates) => row.filter(dataValue).length >= 2 &&
  dates.some(index => rowDate.test(row[index]?.trim() ?? ''));
const censusSummaryRow = (row, program, clients) =>
  row.filter(cell => cell.trim()).length === 2 && summaryName.test(row[program]?.trim() ?? '') &&
  /^\d+$/.test(row[clients]?.trim() ?? '');

function censusSummaryHeader(names, next = []) {
  const named = names.flatMap((name, index) => name ? [index] : []);
  const [program, clients] = named;
  if (named.length === 2 && names[program] === 'program' && names[clients] === 'clients' &&
    censusSummaryRow(next, program, clients)) return named;
}

function pageFooter([caption, page]) {
  const numbers = catalogPageNumber.exec(page);
  return pageCaptions.has(norm(caption).replace(/\.$/, '')) && numbers && +numbers[1] > 0 && +numbers[1] <= +numbers[2];
}

const comparableProgramLabels = (a, b) => a === b || a === 'divi ' + b || b === 'divi ' + a;

// The active Census schema binds the group's label to the next record and a
// continuation's Program cell to the immediately preceding record.
function censusGroupProgram(rows, at, { width, id, program, status }, workbook) {
  const row = rows[at];
  const populated = row.flatMap((cell, index) => cell.trim() ? [index] : []);
  const [atColumn, valueColumn] = populated;
  if (populated.length !== 1 && !(populated.length === 2 && atColumn === 0 && censusProgramCaption.test(row[0]))) return;
  const text = valueColumn === undefined ? row[atColumn] : 'Program: ' + row[valueColumn].trim();
  const match = censusProgramLine.exec(text);
  const name = match?.[1] ?? text;
  if (/[\r\n]/.test(text) || /[:;]/.test(name)) return;
  const record = r => r && (workbook ? r.length <= width : r.length === width) &&
    /^\d+$/.test(r[id]?.trim() ?? '') && r[program]?.trim() && r[status]?.trim();
  const next = rows[at + 1], previous = rows[at - 1], label = norm(name);
  const level = match && next?.[0] && censusLevelLine.test(next[0]) && next.slice(1).every(cell => !cell.trim());
  const first = level ? rows[at + 2] : next;
  if (atColumn === 0 && (match ? row.length <= width : row.length < width) &&
    record(first) && comparableProgramLabels(norm(first[program]), label)) return { label, observed: norm(first[program]), heading: true };
  if (match && valueColumn === undefined && atColumn === program && (workbook || row.length === width) && record(previous) && record(next) &&
    comparableProgramLabels(norm(previous[program]), label)) return { label, observed: norm(previous[program]), heading: false };
}

// Catalog metadata and detail tables share one row stream. A repeated heading
// starts a new section and an uncaptioned repeated table must use the same columns.
export function scanCatalogSections(rows, spec, workbook = false) {
  const ownTitles = new Set(reportTitles(spec).map(titleKey));
  const ids = new Set((workbook ? catalogWorkbookIdentifierLabels(spec) : catalogIdentifierLabels(spec)).map(norm));
  const recordId = catalogRecordIdentifier(spec);
  const sectionRecord = catalogSectionRecord(spec);
  const sections = [], details = [], summaryHeaders = new Set(), groupPrograms = new Map(), censusPrograms = new Set(), censusGroupBindings = new Map(), censusProviders = new Set();
  let censusFlatRows = 0, providerColumn = -1, flatProgramColumn = -1, flatRows = 0;
  const flatPrograms = new Set();
  const bindPrograms = (label, observed) => {
    if (label === observed) return;
    if (!comparableProgramLabels(label, observed)) throw new CatalogSectionMismatch('A Census row differs from its program group.');
    if (!censusGroupBindings.has(label)) censusGroupBindings.set(label, new Set());
    censusGroupBindings.get(label).add(observed);
  };
  const census = spec.id === 'census';
  let section = { title: false, rows: [] }, canonical, columns, order, id = -1, header = -1, sawTitle = false;
  let censusTable, summary, group, programColumn, recordFields, censusRecords = false, unbound = false;
  const finish = () => {
    if (section.rows.length || section.table) sections.push(section);
    section = { title: false, rows: [] };
  };
  for (const [i, row] of rows.entries()) {
    if (summary && censusSummaryRow(row, ...summary)) {
      censusPrograms.add(norm(row[summary[0]]));
      continue;
    }
    if ((unbound || summary) && (row.some(cell => sectionRecord.test(cell.trim())) ||
      unbound && row.filter(dataValue).length >= 3 && row.some(cell => rowDate.test(cell.trim())))) {
      throw new CatalogSectionMismatch('Catalog data followed an unrecognized table header.');
    }
    if (id >= 0 && recordId.test((row[id] ?? '').trim())) {
      if (section.rows.length) {
        if (section.title) throw new CsvSchemaError('A report section has no column header.');
        finish();
      }
      if (!workbook && !spec.history) {
        if (row.length !== columns.length) throw new CsvSchemaError('A client record has an unexpected column count.');
        details.push(order ? order.map(index => row[index]) : row);
      }
      // Authorization status prints no program line; each row names its site.
      if (flatProgramColumn >= 0) { flatPrograms.add(norm(row[flatProgramColumn] ?? '')); flatRows++; }
      if (census) {
        const program = norm(row[programColumn] ?? '');
        censusPrograms.add(program);
        // Live census CSV: one flat table whose rows print their own Provider and Program.
        if (providerColumn >= 0 && programColumn >= 0) { censusProviders.add(norm(row[providerColumn] ?? '')); censusFlatRows++; }
        if (group) bindPrograms(group, program);
        if (censusTable && program && row[censusTable.status]?.trim()) censusRecords = true;
      }
      continue;
    }
    const names = row.map(norm);
    const joinedTitle = titleKey(row.join(' ')), rowTitles = [];
    if (ownTitles.has(joinedTitle) || titles.has(joinedTitle)) rowTitles.push({ name: joinedTitle });
    const metadata = row.map(cell => cell.split(/\r\n?|\n/).map(line => {
      const heading = sectionHeading(line, spec, ownTitles);
      if (!heading) return line;
      rowTitles.push(heading);
      return heading.field ? line + '\n' + heading.field : line;
    }).join('\n'));
    if (rowTitles.some(title => !ownTitles.has(title.name))) throw new CatalogSectionMismatch('Wrong report in a catalog section.');
    if (rowTitles.some(title => title.ambiguous)) throw new CatalogSectionMismatch('Ambiguous text follows a report title.');
    const printedOutput = census && /^report output\s*:?$/.test(names.find(Boolean) ?? '');
    if (rowTitles.length && !printedOutput) {
      if (section.title || header >= 0) finish();
      section.title = sawTitle = true;
      section.titleKey = joinedTitle;
      group = undefined;
      summary = undefined;
    }
    const indices = names.flatMap((name, index) => ids.has(name) ? [index] : []);
    const populatedColumns = names.filter(Boolean).length;
    const dischargeParameter = spec.id === 'discharge-reason' && indices.length && populatedColumns <= 2 &&
      (hasSelectedParameters(row) || (header < 0 || section.title) && section.rows.some(hasSelectedParameters) &&
        (populatedColumns === 1 || row.some(cell => cell.trim() && (!catalogColumnCaption.test(cell) || allCatalogPatients(cell.trim())))));
    const hasHeader = !dischargeParameter && (indices.length && (populatedColumns > 1 || !workbook) ||
      names.some(name => knownIds.has(name)) && populatedColumns >= 3);
    if (hasHeader) {
      if (workbook) {
        // Excel layout can use spacer columns. Compare named columns across
        // recognized tables on this sheet, leaving original workbook bytes intact.
        const labels = names.filter(Boolean), unique = new Set(labels);
        if (indices.length !== 1 || unique.size !== labels.length ||
          canonical && (labels.length !== canonical.length || canonical.some(name => !unique.has(name)))) {
          throw new CatalogSectionMismatch('Report workbook section columns changed.');
        }
        canonical ??= labels;
      } else {
        if (header < 0 && !section.title && (spec.id !== 'county-aid-code' ||
          !section.rows.some(hasSelectedParameters))) throw new Error('Wrong report.');
        const position = new Map(names.map((name, index) => [name, index]));
        if (indices.length !== 1 || names.length < 3 || position.has('') || position.size !== names.length) {
          throw new CsvSchemaError('Invalid or ambiguous report section columns.');
        }
        canonical ??= names;
        if (names.length !== canonical.length || canonical.some(name => !position.has(name))) {
          throw new CsvSchemaError('Report section columns changed.');
        }
        order = canonical.every((name, index) => name === names[index]) ? null : canonical.map(name => position.get(name));
      }
      id = indices[0];
      unbound = false;
      summary = undefined;
      group = undefined;
      if (header < 0) header = i;
      columns = names;
      programColumn = census ? names.indexOf('program') : -1;
      providerColumn = census ? names.indexOf('provider') : -1;
      flatProgramColumn = spec.id === 'authorization-status' ? names.indexOf('program') : -1;
      recordFields = { dates: names.flatMap((name, index) => /\bdate\b/.test(name) ? [index] : []),
        status: census ? names.indexOf('patient status') : -1 };
      censusTable = census && censusKeys.every(name => names.includes(name)) ?
        { width: names.length, id, program: programColumn, status: names.indexOf('patient status') } : null;
      section.table = row;
      finish();
      continue;
    }
    // Financial eligibility actions also identify a malformed detail row when
    // the identifier was lost. Check the active schema in each section.
    if (!workbook && spec.id === 'financial-eligibility-change' && id >= 0 &&
        /^(add|edit|delete|review)$/i.test(row[columns.indexOf('audit value')]?.trim() ?? '')) {
      throw new CsvSchemaError('Financial eligibility audit row has an invalid client identifier.');
    }
    if (census) {
      const aggregate = censusSummaryHeader(names, rows[i + 1]);
      if (aggregate) {
        summaryHeaders.add(row);
        // This two-column aggregate has its own layout. A later detail table
        // must supply an identifier header before it can produce more rows.
        id = -1;
        censusTable = null;
        group = undefined;
        summary = aggregate;
      }
      if (censusTable && !section.title) {
        const description = censusGroupProgram(rows, i, censusTable, workbook);
        if (description) {
          bindPrograms(description.label, description.observed);
          if (!description.heading && group) bindPrograms(group, description.label);
          groupPrograms.set(row, description.label);
          group = description.heading ? description.label : undefined;
        } else {
          const fields = row.filter(cell => cell.trim()).length;
          if (fields === 1 && (censusProgramLine.test(row[0] ?? '') || censusProgramLine.test(row[programColumn] ?? '')) ||
            fields === 2 && censusProgramCaption.test(row[0] ?? '')) {
            throw new CatalogSectionMismatch('A Census program label has no matching adjacent record.');
          }
          const total = censusTotalLine.exec(row[0] ?? '');
          if (total && fields === 2 && row.slice(1).some(cell => /^\d+$/.test(cell.trim()))) {
            const label = norm(total[1]);
            if (group) bindPrograms(group, label);
            group = undefined;
            censusPrograms.add(label);
          }
        }
      }
    }
    const populated = row.filter(cell => cell.trim());
    if (id >= 0 && !spec.history && !section.title && !rowTitles.length && populated.length === 2) {
      const record = candidate => candidate && (workbook ? candidate.length <= columns.length : candidate.length === columns.length) &&
        recordId.test(candidate[id]?.trim() ?? '');
      if (record(rows[i - 1])) {
        if (pageFooter(populated)) continue;
        if (spec.id === 'progress-note-status' && staffRole.test(populated[0].trim()) &&
          staffName.test(populated[1].trim()) && !/\b(?:report|table)\s*$/i.test(populated[1]) && record(rows[i + 1]) &&
          [rows[i - 1], rows[i + 1]].every(candidate => rowDate.test(candidate[columns.indexOf('date of service')]?.trim() ?? ''))) continue;
      }
    }
    // A row with detail values under bound columns still needs its own
    // identifier. A blank CSV cell carries no evidence of a repeated ID.
    const detachedProgram = census && programColumn > 0 && !row[0]?.trim() && dataValue(row[programColumn]);
    if (id >= 0 && !rowTitles.length && (recordShape(row, recordFields.dates) || detachedProgram ||
      census && dataValue(row[programColumn]) && dataValue(row[recordFields.status]) &&
      !censusTotalLine.test(row[0] ?? ''))) {
      throw new CatalogSectionMismatch('A report detail row has no verifiable identifier.');
    }
    if (!summaryHeaders.has(row) && !groupPrograms.has(row) && (populated.length > 1 && populated.every(cell => catalogColumnCaption.test(cell)) ||
      populated.length === 1 && /\b(?:report|table)\s*$/i.test(populated[0].trim()) && !rowTitles.length)) {
      unbound = true;
      id = -1;
      censusTable = null;
      group = undefined;
      summary = undefined;
    }
    section.rows.push(rowTitles.some(title => title.field) ? metadata : row);
  }
  finish();
  return { sections, details, header, sawTitle, canonical, layout: { summaryHeaders, groupPrograms, censusRecords, censusPrograms, censusGroupBindings, censusProviders, censusFlatRows, flatPrograms, flatRows } };
}

const importColumns = {
  ...requiredColumns,
  census: censusColumns,
  'authorization-status': ['Member ID', 'Program', 'Request Status', 'Begin Date', 'End Date']
};
export function assertCatalogCsv(csv, spec) {
  const header = csv.rows[csv.header]?.map(cell => cell.replace(/\s+/g, ' ').trim()) ?? [];
  if (csv.records && (importColumns[spec.id] ?? []).some(column => !header.includes(column))) {
    throw new CsvSchemaError('Required report columns changed. Previous data retained.');
  }
  if (csv.empty && csv.records) throw new CsvSchemaError('Report has contradictory empty-result and client rows.');
  if (!csv.records && !csv.empty_marker) throw new CsvSchemaError('Zero rows without an explicit PCNX empty-result marker. Previous data retained.');
}

export function inspectCsv(data, spec) {
  const text = decodeCsv(data);
  if (/<!doctype\s+html|<html\b|<body\b/i.test(text)) throw new Error('HTML is not a CSV report.');
  const rows = parseCsv(text, true);
  const charset = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : 'utf-8';
  const { sections, details: dataRows, header, sawTitle, canonical, layout } = scanCatalogSections(rows, spec);
  if (!sawTitle && spec.id !== 'county-aid-code') throw new Error('Wrong report.');
  if (spec.history) return { ...inspectHistory(rows, spec), sections, charset, layout };
  const metadata = sections.flatMap(section => section.rows);
  const batchStatus = spec.status && metadata.flat().join(' ').match(/batch status(?:\s*:\s*|\s+)(open|closed|submitted)\b/i)?.[1].toLowerCase();
  const totals = spec.status ? metadata.filter(r => norm(r[0] || '') === 'totals:') : [];
  const zeroServices = totals.length === 1 && totals[0].some(c => /^services:\s*0$/.test(norm(c)));
  const emptyMarker = metadata.some(row => row.some(cell => cell.split(/\r\n?|\n/).some(line => emptyLine.test(line.trim()))));
  const empty = emptyMarker || zeroServices;
  if (!empty && header < 0) throw new Error('Report identifier header missing.');
  if (spec.status && !(spec.status === 'Closed' ? batchStatus === 'closed' : ['open','submitted'].includes(batchStatus))) throw new Error('Source batch status does not match the selected filter.');
  if (zeroServices && !['client id','date of service','date billed','cpt code','voided?'].every(c => canonical?.includes(c))) throw new Error('Zero-service report columns missing.');
  if (zeroServices && (dataRows.length || metadata.some(row => row.length === canonical.length && norm(row[canonical.indexOf('client id')])))) throw new Error('Zero-service total contradicts client records.');
  if (spec.id === 'financial-eligibility-change' && !empty && !['client','audit value','date of change','episode number','guarantor','guarantor plan','plan level start date','plan level end date','coverage effective date','coverage expiration date'].every(c => canonical.includes(c))) throw new Error('Financial eligibility audit columns missing.');
  if (spec.id === 'county-aid-code' && !empty && (!sections[0]?.rows.some(hasSelectedParameters) ||
    !['patid-ep','eligibility period','271 posted date'].every(c => canonical.includes(c)) || !canonical.some(x => /^eligibil[i]?ty info$/.test(x)))) throw new Error('Eligibility report columns or parameter header missing.');
  return { rows, sections, header, dataRows, empty: empty || dataRows.length === 0, empty_marker: zeroServices ? 'Services: 0' : emptyMarker ? 'No Data Found' : null, source_batch_status: batchStatus || null, records: dataRows.length, charset, layout };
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
