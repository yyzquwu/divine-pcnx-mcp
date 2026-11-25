// Catalog viewer proof uses the heading and its header region. Split headers
// can share labels and values across DOM nodes. Failed checks retain only
// structural diagnostics (headerDiagnostic / headerShape).
// Masking: letters become A, digits 9, other printable ASCII is kept, anything else is '?'. Only whole words from HEADER_WORDS (fixed
// report-parameter vocabulary, none of them a plausible personal name) survive, in our own spelling, and month names become
// {Month} (several are given names). A patient name, identifier or date of birth therefore cannot appear, whatever the layout.
import { headerBasisMatches, headerMatches, programs as configuredPrograms } from './report.mjs';
import { allCatalogPatients, hasCatalogPatientScope } from './catalog.mjs';
import { hasCatalogPeriodScope } from './catalog-evidence.mjs';
import { requiredColumns } from './catalog-plans-drafts.mjs';
import { catalogColumnCaption, catalogPageNumber, catalogSectionRecord, catalogTitleQualifier, catalogTitles, catalogWorkbookIdentifierLabels, catalogWorkbookIdentifiers, censusWorkbookNeighbors, scanCatalogSections } from './csv.mjs';
import { workbookFormulaScope, workbookFormulaValue } from './ooxml.mjs';
import { isBlankProgramRequest } from './program-scope.mjs';

export const MAX_MATCHES = 8, MAX_TEXT = 4000, MAX_TEMPLATE = 120, MAX_LINES = 12, MAX_SHAPES = 8;
const MAX_VIEWER_HEADINGS = 512, MAX_VIEWER_ROWS = 8192;
const VIEWER_DOM_TEXT = 8192;
export const HEADER_WORDS = ['Date', 'Dates', 'Range', 'Report', 'Reports', 'Type', 'Review', 'Update', 'Begin', 'End', 'Start', 'Enter',
  'to', 'through', 'thru', 'Parameters', 'Parameter', 'Selected', 'Select', 'Program', 'Programs', 'Provider', 'Providers', 'Counselor',
  'All', 'From', 'Document', 'Documents', 'Status', 'Draft', 'Ready', 'Submit', 'Routed', 'Approval', 'Rejected', 'Co', 'Signature',
  'Requiring', 'in', 'and', 'for', 'of', 'No', 'Data', 'Found', 'Problem', 'List', 'Reminder', 'Next', 'Plan', 'Basis', 'Run',
  'Printed', 'Print', 'Time', 'Total', 'Records', 'Agency', 'Form', 'Forms', 'Note', 'Notes', 'Blank', 'Leave', 'None', 'Divine',
  'Healthcare', 'Services', 'Inc', 'DIVI'];
const WORDS = new Map(HEADER_WORDS.map(w => [w.toLowerCase(), w]));
const CANON = new Set(HEADER_WORDS);
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTHS = new Set([...MONTH_NAMES, ...MONTH_NAMES.map(m => m.slice(0, 3)), 'sept']);
const PRINTABLE = /^[\x20-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]$/;

// One string as a masked template of at most max characters (cut only between tokens).
export function maskTemplate(s, max = MAX_TEMPLATE) {
  const t = String(s ?? '').slice(0, MAX_TEXT).replace(/\s+/g, ' ').trim();
  let out = '';
  for (const [x] of t.matchAll(/\p{L}+|\p{N}+|[^\p{L}\p{N}]/gu)) {
    const k = x.toLowerCase();
    const part = /^\p{L}/u.test(x) ? (MONTHS.has(k) ? '{Month}' : WORDS.get(k) ?? 'A'.repeat(x.length)) : /^\p{N}/u.test(x) ? '9'.repeat(x.length) : PRINTABLE.test(x) ? x : '?';
    if (out.length + part.length > max) break;
    out += part;
  }
  return out;
}
// A template is valid only if every letter run is A..A or an allowlisted word, and nothing else but 9 and printable punctuation.
export function validTemplate(s, max = MAX_TEMPLATE) {
  if (typeof s !== 'string' || s.length > max || !/^[\x20-\x7E]*$/.test(s)) return false;
  const rest = s.replace(/\{Month\}/g, '{}');
  if (/[0-8]/.test(rest)) return false;
  return [...rest.matchAll(/[A-Za-z]+/g)].every(([w]) => /^A+$/.test(w) || CANON.has(w));
}
const MONTH_RX = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_LIKE = new RegExp(`(?<![\\p{L}\\p{N}])(?:\\p{N}{1,4}[\\/.\\-]\\p{N}{1,2}[\\/.\\-]\\p{N}{1,4}|${MONTH_RX}\\.?\\s+\\p{N}{1,2},?\\s+\\p{N}{4}|\\p{N}{1,2}[\\s\\-]${MONTH_RX}[\\s\\-,]+\\p{N}{2,4})(?![\\p{L}\\p{N}])`, 'giu');
// Date-like tokens as shapes only (letters A, digits 9), e.g. 99/99/9999, 9999-99-99, AAA 99, 9999.
export function dateShapes(s, max = MAX_SHAPES) {
  const out = [];
  for (const [x] of String(s ?? '').slice(0, MAX_TEXT).matchAll(DATE_LIKE)) {
    out.push(x.replace(/\s+/g, ' ').replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9').slice(0, 24));
    if (out.length >= max) break;
  }
  return out;
}
const validShape = s => typeof s === 'string' && /^[A9 ,.\/-]{1,24}$/.test(s);
// The top-level alternatives of a regex source (our own catalog constants): split on | outside groups, classes and escapes.
export function headingAlternatives(source) {
  const out = []; let cur = '', depth = 0, cls = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') { cur += c + (source[i + 1] ?? ''); i++; continue; }
    if (cls) { if (c === ']') cls = false; } else if (c === '[') cls = true; else if (c === '(') depth++; else if (c === ')') depth--; else if (c === '|' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
const MDY = /(?<![\d/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/g;
const isoDate = m => `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
const dateLabel = String.raw`(?:(?:enter|data entry)\s+)?(?:start|begin|end)\s+date|date\s*range|provider\s+site\s+admission\s+dates`;
const dateParameter = new RegExp(String.raw`\b(${dateLabel})\s*:`, 'gi');
const dateValue = /^(?:(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])|(\d{4}-\d{2}-\d{2})(?![\d-]))/;
const namedDate = new RegExp(String.raw`^(${MONTH_RX})\.?\s+(\d{1,2}),?\s+(\d{4})(?!\d)`, 'i');
const printedClock = /^(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*(am|pm))?(?![\d:a-z]|\.\d|[+-]\d\d:)/i;
const isRange = label => /range|admission|^from$|^reporting period$/i.test(label);
const isEnd = label => /\bend\s+date$/i.test(label);
const toDate = /^(?:[-–—]|(?:to|through|thru)\b\s*:?)\s*/i;

function printedDate(text) {
  const numeric = text.match(dateValue), named = !numeric && text.match(namedDate);
  if (!numeric && !named) return null;
  const month = named && MONTH_NAMES.findIndex(name => name.startsWith(named[1].slice(0, 3).toLowerCase())) + 1;
  const date = numeric ? numeric[4] || isoDate(numeric) : `${named[3]}-${String(month).padStart(2, '0')}-${named[2].padStart(2, '0')}`;
  const suffix = text.slice((numeric || named)[0].length), clock = suffix.match(printedClock);
  if (!clock) return /^(?:T(?!o\b)|\s+\d{1,2}:)/i.test(suffix) ? null : { date, seconds: 0, rest: suffix.trim() };
  const [, hour, minute, second = '0', fraction = '', meridiem] = clock;
  const h = Number(hour), m = Number(minute), s = Number(second);
  if (m > 59 || s > 59 || (meridiem ? h < 1 || h > 12 : h > 23)) return null;
  const hours = meridiem ? h % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0) : h;
  return { date, seconds: /[1-9]/.test(fraction) ? NaN : hours * 3600 + m * 60 + s, rest: suffix.slice(clock[0].length).trim() };
}

function rangeDates(value) {
  const first = printedDate(value.replace(/^from(?:\s*:\s*|\s+)/i, ''));
  return [first, first && printedDate(first.rest.replace(toDate, ''))];
}

function dateParameterMatches(label, value, spec, v, complete = true) {
  const [first, last] = rangeDates(value);
  const end = isEnd(label), dayEnd = time => time === 0 || time === 86399;
  if (!first || first.date !== (end ? v.end_date : v.start_date) ||
      (end ? spec.end === null || !dayEnd(first.seconds) : first.seconds !== 0)) return false;
  const range = isRange(label) && spec.end !== null;
  if (range && (last?.date !== v.end_date || !dayEnd(last.seconds))) return false;
  const rest = (range ? last : first).rest;
  return !rest || (!complete && ![...rest.matchAll(DATE_LIKE)].length) ||
    Object.values(spec.date_bases ?? {}).some(basis => equal(rest, basis) && equal(rest, spec.date_bases[v.date_basis]));
}

// Viewer text can be flattened across line and cell boundaries. A valid stamp
// has exactly one value. A malformed stamp cannot conceal another date.
const viewerPrint = /(?:^|[\s,])(?:date printed|print date(?:\/time)?|report date(?!\s+range\b)|run (?:date(?:\/time)?|time)|generated|as of|printed(?: on| date)?)(?:[ \t]*:[ \t]*|[ \t]+|$)/i;
const viewerPrintedBy = /(?:^|[\s,])(?:printed|generated|run)[ \t]+by(?:[ \t]*:[ \t]*|[ \t]+|$)/i;
const viewerActor = /^[\p{L}][\p{L}\p{M}\p{N} .'’_@-]{0,79}$/u;
const viewerActorOn = /\s+on\s+(?=\d|[a-z]+(?:,|\s+\d))/i;
const viewerClock = /\b\d{1,2}:\d{2}/;
const zoneAbbreviation = String.raw`(?:(?:UTC|GMT)(?:[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?|[PMCE][DS]T)`;
const viewerPrintZone = new RegExp(String.raw`\s+(?:${zoneAbbreviation}|\((?:${zoneAbbreviation}|(?:Pacific|Mountain|Central|Eastern) (?:Standard|Daylight) Time)\))$`, 'i');
const viewerPageSuffix = /(?:^|\s)(?:[-–—]\s+)?page\s+(\d{1,7})\s+of\s+(\d{1,7})\s*$/i;
const viewerAddress = /^\d{1,7} +[\p{L}\p{N}][\p{L}\p{M}\p{N} .'-]* +(?:ave(?:nue)?|st(?:reet)?|blvd|boulevard|rd|road|dr|drive|way|ln|lane|ct|court)\.?, +[\p{L}\p{M} .'-]+, +(?:[a-z]{2}|California) +\d{5}(?:-\d{4})?$/iu;
const viewerRecord = /^(?:[\p{L}\p{M}.'’-]+(?: [\p{L}\p{M}.'’-]+)*,\s+[\p{L}\p{M}.'’ -]+[ \t]*\(\d+\)(?=\s|$)|\d+(?:-\d+)?[ \t]+[\p{L}\p{M}.'’ -]+,\s*[\p{L}\p{M}])/u;
const viewerColumn = /^(?:(?:patient|client) (?:name|id|identifier)(?: \((?:pat)?id\))?|patid(?:[- ]ep| #)?|episode|form(?: name| status)?|(?:entry|note|site admission|discharge) date|last name)$/i;
const viewerFlatColumns = /^(?:patient|client) (?:name|id)(?: \((?:pat)?id\))? (?:date of service|site admission date|signed date|note date|last name)\b/i;
const viewerPairLabel = /^(?:(?:select )?(?:providers?|programs?)(?:\(s\))?|document status|report type|date selector|total records)\s*:?$/i;
const viewerScopeLabel = /\b(?:report type|parameters selected|date selector|changes for)\b|(?:^|\s)(?:provider|program|document status|total records)(?:\(s\)|s)?\s*:/i;
const viewerOtherWindow = /\b(?:(?:prior|previous|second|additional|comparison|alternate)\s+(?:date(?:s|\s+range)?|period|range)|(?:admission|discharge)\s+dates)\b/i;
const viewerContinuation = /^[\s([{]*(?:(?:and|or|plus|either|alternatively|from|to|through|thru|also|another|additional|extend(?:s|ed)?|continuation|continued|until|ending|between)\b|[-–—+&,;])/i;
const viewerIntervalLead = /^\s*(?:[(\[]\s*)?(?:(?:and\s+the\s+period|and|or|plus|also(?:\s+includ(?:es?|ed|ing))?|as\s+well\s+as|including|with|report\s+run\s+for|(?:additional|comparison|alternate|prior|other)\s+period)\b\s*:?\s*|[&+]\s*)(?:from\b\s*:?\s*)?/i;
const viewerExtendedEnd = /^extended\s+(?:through|thru|to)\s+/i;
const extraViewerInterval = new RegExp('(?:' + viewerIntervalLead.source + ')' + DATE_LIKE.source +
  '\\s*(?:[-–—]|to\\s*:?|through|thru)\\s*' + DATE_LIKE.source + '\\s*[.)\\],;]?\\s*$|(?:' +
  viewerExtendedEnd.source + ')' + DATE_LIKE.source + '\\s*[.)\\],;]?\\s*$', 'iu');
const viewerScopeTail = new RegExp(extraViewerInterval.source + '|^(?:' + viewerPrint.source + ').*\\b(?:through|thru|until)\\s*:?\\s*' +
  DATE_LIKE.source + '(?:\\s+page\\s+\\d{1,7}(?:\\s+of\\s+\\d{1,7})?)?\\s*$', 'iu');
const viewerPeriodField = /(?:from|(?:report(?:ing)?\s+)?period)/i;
const viewerPeriodWords = /(?:for\s+the\s+period|reporting\s+period\s+from|period\s+covered|covering|dates)/i;
const viewerPeriodAlias = new RegExp('^\\s*' + viewerPeriodWords.source +
  '(?:\\s*:\\s*|\\s+(?=' + DATE_LIKE.source + '))', 'iu');
const viewerStartAlias = /(?:(?:report(?:ing)?\s+)?(?:start(?:\s*date)?|begin(?:ning|\s+date)?|first\s+date)|since)/i;
const viewerEndAlias = /(?:(?:report(?:ing)?\s+)?(?:end(?:\s*date|ing)?|last\s+date)|up\s+to)/i;
const viewerBoundLabel = new RegExp(viewerStartAlias.source + '|' + viewerEndAlias.source, 'i');
const viewerEndName = new RegExp('^(?:' + viewerEndAlias.source + ')$', 'i');
const viewerBoundName = new RegExp('^(?:' + viewerBoundLabel.source + ')$', 'i');
const viewerMonthLabel = /reporting\s+month/i;
const viewerMonth = new RegExp('(?:^|[;\\n])\\s*' + viewerMonthLabel.source +
  '(?:\\s*:\\s*|\\s+)([^;\\n]+)', 'gi');
const viewerShortBound = new RegExp('(^|[ \\t])(' + viewerBoundLabel.source +
  ')(?:[ \\t]*:[ \\t]*|[ \\t]+)(?=' + DATE_LIKE.source + ')', 'giu');
const viewerEndExtension = new RegExp('^\\s*(?:through|thru|until)(?:\\s*:\\s*|\\s+)(?=' + DATE_LIKE.source + ')', 'iu');
const viewerIntervalSeparator = String.raw`(?:[-–—]|(?:to|through|thru|until)\b\s*:?)\s*`;
const viewerCompleteInterval = new RegExp(DATE_LIKE.source + '(?:' + printedClock.source.slice(1) + ')?\\s*' +
  viewerIntervalSeparator + DATE_LIKE.source, 'giu');
const viewerFiscalOrContract = /^(?:fiscal year|contract period)\s*:\s*/i;
const viewerRunInterval = /^report ran(?:\s*:\s*|\s+)/i;
const viewerIntervalBoundary = new RegExp('^' + viewerIntervalSeparator, 'i');
const viewerBetween = new RegExp('\\bbetween\\s+(' + DATE_LIKE.source + '(?:' +
  printedClock.source.slice(1) + ')?)\\s+and\\s+(?=' + DATE_LIKE.source + ')', 'giu');
const viewerBoundComparison = new RegExp('\\b(' + dateLabel + '|' + viewerBoundLabel.source +
  ')\\s*(>=|<=|≥|≤|>|<)\\s*(?=' + DATE_LIKE.source + ')', 'giu');
const viewerScopeDates = text => text.replace(/(?<![\d/])(\d{1,2}\/\d{1,2}\/)(\d{2})(?![\d/])/g,
  (_, monthDay, year) => monthDay + '20' + year)
  .replace(/(\b\d{1,2}\/\d{1,2}\/\d{4}(?:T|[ \t]+)(?:11:59(?=[ \t]*pm\b)|23:59))(?![:.\d])/giu, '$1:59')
  .replace(viewerBetween, '$1 to ');
const viewerDates = new RegExp(dateParameter.source + '|\\b(' + viewerPeriodField.source + ')\\s*:', 'gi');
const viewerBarePeriod = new RegExp('^\\s*(' + dateLabel + '|' + viewerPeriodField.source + ')\\s+(?=\\d{1,2}/\\d{1,2}/\\d{4})', 'i');
const viewerAuxDate = new RegExp('(?:^|[\\n\\s])(?:' + dateLabel + '|' + viewerPeriodField.source +
  ')(?:\\s*:|\\s+(?=\\d{1,2}/\\d{1,2}/\\d{4}))', 'i');
const viewerAuxDateLabel = new RegExp('^(?:' + dateLabel + '|' + viewerPeriodField.source + '|' + viewerPeriodWords.source +
  '|' + viewerBoundLabel.source + ')\\s*:?$', 'i');

function normalizeViewerExtension(line) {
  if (!extraViewerInterval.test(line)) return line;
  const extended = viewerExtendedEnd.test(line);
  const value = line.replace(extended ? viewerExtendedEnd : viewerIntervalLead, '').replace(/\s*[.)\],;]\s*$/, '');
  return (extended ? 'End Date: ' : 'Period: ') + value;
}

function viewerStamp(text) {
  const day = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+/i.exec(text);
  const value = text.slice(day?.[0].length ?? 0)
    .replace(/^(\d{1,2}\/\d{1,2}\/)(\d{2})(?=\s|$)/, (_, prefix, year) => prefix + '20' + year)
    .replace(/^(\d{1,2})-([a-z]{3})-(\d{4})(?=\s|$)/i, '$2 $1, $3')
    .replace(/\s+at\s+(?=\d{1,2}:\d{2})/i, ' ');
  const stamp = printedDate(value);
  if (!stamp || stamp.rest || !Number.isFinite(stamp.seconds)) return false;
  const date = new Date(stamp.date);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === stamp.date &&
    (!day || equal(date.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }), day[1]));
}

function viewerPrintValue(text, label) {
  let value = text;
  const actor = /\s+by\s+(.+)$/i.exec(value);
  if (actor) {
    if (!viewerActor.test(actor[1]) || actor[1].search(DATE_LIKE) >= 0 || viewerOtherWindow.test(actor[1])) return false;
    value = value.slice(0, actor.index);
  }
  const zone = viewerPrintZone.exec(value);
  if (zone) {
    if (!viewerClock.test(value)) return false;
    value = value.slice(0, zone.index);
  }
  const time = /^\s*run date\s*:/i.test(label) && /[ \t]+run time\s*:\s*(\d{1,2}:\d{2}.*)$/i.exec(value);
  if (time) {
    const day = value.slice(0, time.index);
    if (viewerClock.test(day) || !viewerStamp(day)) return false;
    value = day + ' ' + time[1];
  }
  return viewerStamp(value);
}

function withoutViewerPageSuffix(line) {
  const page = viewerPageSuffix.exec(line);
  return page && +page[1] > 0 && +page[1] <= +page[2] ? line.slice(0, page.index).trimEnd() : line;
}

function operationalViewerInterval(line) {
  const fiscal = viewerFiscalOrContract.exec(line), run = viewerRunInterval.exec(line);
  if (!fiscal && !run) return false;
  const value = viewerScopeDates(line.slice((fiscal ?? run)[0].length));
  const first = printedDate(value);
  if (!first || !viewerIntervalBoundary.test(first.rest)) return false;
  const start = value.slice(0, value.length - first.rest.length).trimEnd();
  const end = first.rest.replace(viewerIntervalBoundary, '');
  const last = printedDate(end);
  return !!last && !last.rest && viewerStamp(start) && viewerStamp(end) && first.date <= last.date &&
    (!!fiscal || viewerClock.test(start) && viewerClock.test(end) &&
      (first.date < last.date || first.seconds <= last.seconds));
}

function viewerRecordLine(line, spec, dates) {
  if (viewerAddress.test(line)) return false;
  return viewerRecord.test(line) || (spec.id === 'census' && dates.length > 0 && /^\d{4,12}\s+\p{L}/u.test(line));
}

function viewerDateValue(raw, spec, structural = false) {
  // Structural scopes are bounded by VIEWER_DOM_TEXT and every line within it is examined; a line cutoff
  // would only refuse real reports whose header region carries detail rows (live: well past 96 lines).
  const maxText = structural ? VIEWER_DOM_TEXT : MAX_TEXT, maxLines = structural ? Infinity : MAX_PARENT_LINES;
  const rows = lines(raw.slice(0, maxText)), kept = [], columns = columnLabels(spec);
  const checkPatientScope = hasCatalogPatientScope(spec.id);
  const supplementalPair = checkPatientScope && supplementalPatientPair(spec);
  let detail = false, afterPair = false, patientParameters = false, invalid = raw.length > maxText || rows.length > maxLines;
  // Which rule marked the scope invalid (diagnostics only).
  const why = new Set(invalid ? [raw.length > maxText ? 'too_long' : 'too_many_lines'] : []);
  const mark = (code, bad) => { if (bad) why.add(code); return bad; };
  for (const [i, row] of rows.slice(0, maxLines).entries()) {
    let line = withoutViewerPageSuffix(row.trim());
    if (!line || operationalViewerInterval(line)) continue;
    const actor = viewerPrintedBy.exec(line), stamp = actor ?? viewerPrint.exec(line);
    if (stamp) {
      const value = line.slice(stamp.index + stamp[0].length);
      let valid;
      if (actor) {
        const on = viewerActorOn.exec(value);
        valid = viewerActor.test(value.slice(0, on?.index)) && (!on || viewerStamp(value.slice(on.index + on[0].length)));
      } else valid = viewerPrintValue(value, stamp[0]);
      const prose = !actor && !valid && stamp.index > 0 && /^(?:printed|generated)$/i.test(stamp[0].trim()) &&
        !/\d/.test(line.slice(0, stamp.index)) && /^\p{L}/u.test(value);
      if (!prose) {
        invalid ||= mark(actor ? 'printed_by' : 'print_stamp', !valid);
        line = withoutViewerPageSuffix(line.slice(0, stamp.index).trimEnd());
      }
    }
    if (!line || viewerAddress.test(line)) continue;
    line = viewerScopeDates(line).replace(viewerBoundComparison, (_, label, operator) => {
      const end = viewerEndName.test(label) || isEnd(label);
      invalid ||= mark('bound_operator', !(end ? /^(?:<=|≤)$/ : /^(?:>=|≥)$/).test(operator));
      return (viewerBoundName.test(label) ? (end ? 'End Date' : 'Start Date') : label) + ': ';
    });
    line = normalizeViewerExtension(line).replace(viewerPeriodAlias, 'Reporting Period: ').replace(viewerBarePeriod, '$1: ')
      .replace(viewerEndExtension, 'End Date: ').replace(viewerShortBound, (_, space, label) =>
        space + (viewerEndName.test(label) ? 'End Date: ' : 'Start Date: '));

    const dates = [...line.matchAll(DATE_LIKE)];
    const cells = line.split('\t').map(key).filter(Boolean);
    const pair = cells.length === 2 && (supplementalPair && supplementalPair.test(cells[0]) ||
      (viewerPairLabel.test(cells[0]) || spec.id === 'discharge-reason' && cells[0] === 'discharge reason') &&
      !columns.has(cells[1]) && !viewerColumn.test(cells[1]));
    patientParameters ||= checkPatientScope && patientParameterEnvelope.test(line);
    const patientField = checkPatientScope && !cells.slice(1).some(c => columns.has(c) || viewerColumn.test(c)) &&
      (patientSelectorStart.test(line) || unpunctuatedPatientSelector.test(line) || catalogPatientNames.has(cells[0]) || unprovedPatientLabel.test(cells[0] ?? '') ||
        viewerSelectedValue.test(line) || viewerPatientScope.test(line) ||
        patientParameters && patientReportMetadataField.test(line));
    const caption = !pair && !patientField && dates.length === 0 && cells.length > 0 && cells.every(c => catalogColumnCaption.test(c)) &&
      (columns.has(cells[0]) || cells.some(c => viewerColumn.test(c)) || viewerFlatColumns.test(line));
    const dateField = [...line.matchAll(viewerDates)].length > 0;
    const windowLabel = viewerOtherWindow.exec(line);
    const otherWindow = !!windowLabel && (dates.length > 0 || /:\s*$/.test(line) ||
      (windowLabel[0] === line && !/^(?:admission|discharge)/i.test(line)));
    if (otherWindow && !dateField) invalid = mark('other_window', true);
    const labelled = patientField || pair || dateField || otherWindow || viewerScopeLabel.test(line);
    const continuation = viewerContinuation.test(line) || cells.slice(1).some(c => viewerContinuation.test(c) &&
      (c.search(DATE_LIKE) >= 0 || dates[0]?.index === 0));
    const tabRow = cells.length > 1 && dates.length <= 1 && !/:\s*$/.test(cells[0]);
    const distinctDates = dates.length <= 1 || dates.length === 2 &&
      /^\s+$/.test(line.slice(dates[0].index + dates[0][0].length, dates[1].index));
    const record = !labelled && !continuation && ((viewerRecordLine(line, spec, dates) && distinctDates) || tabRow);
    const bareClock = /^\d{1,2}:\d{2}/.test(line);
    if (caption || record) { detail = true; continue; }
    // Text after a detail boundary cannot add positive proof. Explicit scope
    // and intervals there remain ambiguous when the DOM is unavailable.
    if (detail) {
      const next = rows[i + 1]?.trim() ?? '';
      if (/^program:\s+\S/i.test(line) && dates.length === 0 && viewerRecordLine(next, spec, [...next.matchAll(DATE_LIKE)])) continue;
      // A row's own time cell is a line with a clock and no date; it cannot state a date scope.
      const datedClock = bareClock && dates.length > 0;
      if (labelled || dates.length > 1 || continuation && dates.length || datedClock) invalid = mark(labelled ? 'detail_labelled' : dates.length > 1 ? 'detail_dates' : datedClock ? 'detail_clock' : 'detail_continuation', true);
      continue;
    }
    // A split provider/program row does not supply a date, even in a
    // legacy Parameters Selected heading with an unlabelled interval.
    afterPair = pair || (afterPair && !dateField);
    if ((pair && dates.length) || (afterPair && bareClock)) { invalid = mark(pair ? 'pair_dates' : 'pair_clock', true); continue; }

    const last = dates.at(-1);
    if (last) {
      const prefix = line.slice(0, last.index), value = line.slice(last.index);
      const previous = prefix.trim() || kept.at(-1) || '';
      // A bare date/time can be a print stamp after a completed date value.
      // Keep clocks on the parameter itself and after an open range connector.
      if (viewerClock.test(value) && viewerStamp(value) && (!prefix.trim() || /\s$/.test(prefix))) {
        const earlier = [...previous.matchAll(MDY)].at(-1);
        if (earlier && viewerStamp(previous.slice(earlier.index))) line = prefix.trimEnd();
      }
    }
    if (line) kept.push(line);
  }
  return { text: kept.join('\n'), invalid, invalid_why: [...why] };
}

function viewerDateParameters(text, spec, v) {
  let parameters = [...text.matchAll(viewerDates)].map(m => ({
    label: normalize(m[1] ?? m[2]).replace(/^(?:report(?:ing)? )?period$/i, 'Reporting Period'),
    start: m.index + m[0].length, index: m.index
  }));
  if (!parameters.length) {
    // These legacy headings can print the interval without a separate Date Range label.
    const heading = /\b(?:parameters selected\s*:|changes for\b)/i.exec(text);
    const date = heading && text.slice(heading.index + heading[0].length).search(DATE_LIKE);
    if (date >= 0 && heading) parameters = [{ label: 'Date Range', start: heading.index + heading[0].length + date }];
  }
  let start = false, end = false, agrees = true;
  const basisLabel = spec.id === 'census' ?
    parameters.some(({ label }) => /^provider site admission dates$/i.test(label)) : parameters.length > 0;
  for (const [i, field] of parameters.entries()) {
    const value = text.slice(field.start, parameters[i + 1]?.index).trim();
    if (!value && isRange(field.label) && parameters[i + 1]) continue;
    const [first, last] = rangeDates(value);
    const ending = isEnd(field.label), range = isRange(field.label);
    const mdy = /^\d{1,2}\/\d{1,2}\/\d{4}(?=T\d|[^\p{L}\d/]|$)/u;
    const firstMdy = mdy.test(value.replace(/^from(?:\s*:\s*|\s+)/i, ''));
    const lastMdy = first && mdy.test(first.rest.replace(toDate, ''));
    start ||= !ending && firstMdy && first?.date === v.start_date;
    end ||= (ending ? firstMdy && first?.date === v.end_date : range && lastMdy === true && last?.date === v.end_date);
    agrees &&= firstMdy && (!range || spec.end === null || lastMdy) && dateParameterMatches(field.label, value, spec, v, false);
  }
  return { valid: agrees && basisLabel && start && (spec.end === null || end), agrees, start_date: start, end_date: spec.end === null ? null : end };
}

export function catalogDateParameters(text, spec, v) {
  const scoped = viewerDateValue(String(text ?? ''), spec);
  return !scoped.invalid && viewerDateParameters(scoped.text, spec, v).valid &&
    !Object.entries(spec.basis_header ?? {}).some(([basis, rx]) => basis !== v.date_basis && new RegExp(rx, 'i').test(scoped.text));
}

const normalize = s => s.replace(/\s+/g, ' ').trim();
const key = s => normalize(s).toLowerCase();
const lines = s => s.split(/\r\n|\r|\n/);
const equal = (a, b) => typeof b === 'string' && a.localeCompare(b, 'en', { sensitivity: 'accent' }) === 0;
const columnLabels = spec => new Set([...(requiredColumns[spec.id] || []), ...(typeof spec.date_field === 'string' ?
  [spec.date_field] : Object.values(spec.date_field || {})), ...(spec.id === 'county-aid-code' ?
    ['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info','Eligibility Info'] :
    spec.id === 'discharge-reason' ? ['Date of Discharge','Reason for Discharge','Discharge Reason','Form Status'] : [])].map(key));
const providerLabels = ['Provider', 'Providers', 'Provider(s)', 'Select Provider', 'Select Provider(s)'];
const catalogPatientLabels = ['PATID #', 'PATID(s)', 'PATID', 'Select PATID', 'Patient ID(s)', 'Patient ID', 'Client ID', 'Select Client ID'];
const catalogPatientNames = new Set(catalogPatientLabels.map(key));
const patientLabelsFor = spec => hasCatalogPatientScope(spec.id) ? catalogPatientLabels : [];
const patientAdminLabels = ['Sort By', 'User', 'Prepared By'];
const patientAdminNames = new Set(patientAdminLabels.map(key));
const dischargeReasonLabels = ['Select Discharge Reason', 'Discharge Reason'];
const dischargeReasonNames = new Set(dischargeReasonLabels.map(key));
// The picker is cleared on submission. The report may print a blank value or All.
const allDischargeReasons = value => value === '' || equal(value, 'All');
const supplementalPatientLabels = spec => hasCatalogPatientScope(spec.id) ?
  [...patientAdminLabels, ...(spec.id === 'discharge-reason' ? dischargeReasonLabels : [])] : [];
// These captions may identify a patient, but do not attest the all-patient picker.
const unprovedPatientName = String.raw`(?:(?:select )?(?:patient|client|member)(?: (?:name|number|identifier|no\.?))?(?:\(s\))?|member id|mrn|medical record(?: number)?)`;
const unprovedPatientLabel = new RegExp('^' + unprovedPatientName + '\\s*:?$', 'i');
const inlineUnprovedPatientLabel = new RegExp(String.raw`(?<![\w/])${unprovedPatientName}\s*[:=]`, 'i');
const programLabels = ['Program', 'Programs', 'Program(s)', 'Select Program(s)', 'Select Program'];
const programNames = new Set(programLabels.map(key));
const allPrograms = /^all(?: programs)?$/i;
const providerName = name => name.replace(/\s+\(DIVI\)$/i, '').replace(/\.$/, '');
const choicesFor = spec => [
  ...(spec.choices ?? []).filter(([name]) => name !== 'Submitted/Closed?'),
  ...(spec.reporting_criteria ? [['Report Criteria', spec.reporting_criteria]] : [])
];
const basisLabel = spec => spec.basis_label ?? 'Date Selector';
const basisLabels = spec => spec.id === 'diagnosis-history' ? [basisLabel(spec), 'Date'] : [basisLabel(spec)];
const literal = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
// Discharge Reason is also a detail caption. Require its delimiter when the
// other cell could itself be a detail column.
const supplementalPatientPair = spec => {
  const labels = [...patientAdminLabels, ...(spec.id === 'discharge-reason' ? ['Select Discharge Reason'] : [])].map(literal).join('|');
  const reason = spec.id === 'discharge-reason' ? String.raw`|Discharge Reason\s*[:=]` : '';
  return new RegExp(String.raw`^(?:(?:${labels})\s*[:=]?${reason})$`, 'i');
};
const envelopeLabel = String.raw`(?:parameters?\s+selected|date)\s*:`;
const envelope = new RegExp('^' + envelopeLabel, 'i');
const dischargePositionalRange = new RegExp(String.raw`(^${envelopeLabel}\s*|[,;]\s*)(?=${DATE_LIKE.source})`, 'giu');
const patientParameterEnvelope = /^parameters?\s+selected(?:\s*:|$)/i;
const patientParameterFieldName = String.raw`[\p{L}][\p{L}\p{M}\p{N}\p{Zs}().#/?_'’-]{0,63}?`;
const namedPatientParameter = new RegExp(String.raw`(?:^|[,;]\s*)(${patientParameterFieldName})\s*[:=]`, 'giu');
const patientParameterStart = new RegExp(String.raw`^${patientParameterFieldName}\s*[:=]`, 'iu');
const patientParameterRange = /\b(?:from|date range|reporting period)\s*:\s*/i;
const patientReportPrintMetadata = /^(?:date (?:printed|generated)|(?:print|run|report) date(?:\/time)?|run time|(?:printed|generated|run)(?: on| date| by)?|page|total(?: records)?|date)$/i;
const unpunctuatedPatientField = String.raw`(${catalogPatientLabels.map(literal).join('|')})(?=[\s,;=]|$)(?!\s*#?\s*:)\s*=?\s*`;
const patientSelectorDelimiter = new RegExp(String.raw`(^${envelopeLabel}\s*|[,;]\s*)${unpunctuatedPatientField}`, 'gi');
const unpunctuatedPatientSelector = new RegExp('^' + unpunctuatedPatientField, 'i');
const patientSelectorStart = new RegExp(String.raw`^(?:${catalogPatientLabels.map(literal).join('|')})[ ]*(?::|=|\t)`, 'i');
const patientReportMetadataField = new RegExp(patientParameterStart.source + '|' + unprovedPatientLabel.source + '|' + unpunctuatedPatientSelector.source, 'iu');
const patientReportWorkbookMetadata = new RegExp(DATE_LIKE.source + '|' + patientReportMetadataField.source + '|' + patientParameterEnvelope.source, 'imu');
const dateLabels = spec => dateLabel + '|reporting period' + (hasCatalogPatientScope(spec.id) ? '|from' : '');
const catalogStartPhrase = new RegExp(String.raw`^\s*(?:starting|beginning)\s+(?:on\s+)?(?=${DATE_LIKE.source})`, 'iu');
const unpunctuatedBasis = spec => spec.basis_header ? String.raw`(${literal(basisLabel(spec))})\s+(?=[^:\s])` : '';

function parameterLabels(spec) {
  return [...providerLabels, ...patientLabelsFor(spec), ...supplementalPatientLabels(spec), ...(spec.program ? programLabels : []), ...(spec.status ? ['Batch Status'] : []),
    ...(spec.date_bases ? basisLabels(spec) : []), ...choicesFor(spec).map(([name]) => name),
    ...Object.values(spec.default_controls ?? {})];
}

// The worker scans all cells and retains rows that can affect this parser, preserving column positions.
export function catalogWorkbookMarkers(spec) {
  const labels = [...parameterLabels(spec).map(literal), dateLabels(spec), attachmentRangeName, catalogBoundNames].join('|');
  const headings = [...catalogTitles(spec).map(title => literal(title.replace(/ report$/i, '')) +
    String.raw`(?:\s+report)?(?:\s+${catalogTitleQualifier})?`),
    ...[...catalogWorkbookIdentifiers, ...columnLabels(spec)].map(literal), catalogPageNumber.source].join('|');
  const basis = unpunctuatedBasis(spec);
  const titleRange = spec.id === 'progress-note-status' ?
    String.raw`|^\s*${literal('Progress Note Status Report')}\s+for\b` : '';
  const identifiers = catalogWorkbookIdentifierLabels(spec);
  return {
    marker: new RegExp(String.raw`^\s*(?:(?:${labels})(?=\s*(?::|$))|(?:${headings})\s*$|${envelopeLabel}${basis ? '|' + basis : ''})`, 'im'),
    continuation: new RegExp(String.raw`^\s*(?:${labels})[\t ]*:?\s*$`, 'im'),
    dateFields: new RegExp(String.raw`(?<![\w/])(?:${dateLabels(spec)}|${attachmentRangeName})(?=[\t ]*(?::|$))${titleRange}|${catalogIntervalLead.source}|${catalogStartPhrase.source}|${catalogBoundLead.source}`, 'imu'),
    dateFollow: new RegExp(dateFollow.source + '|' + catalogDateSuffix.source, 'i'),
    // Keep separate patient parameter rows even when they have no date cell.
    metadataDate: new RegExp((hasCatalogPatientScope(spec.id) ?
      patientReportWorkbookMetadata.source.replace(DATE_LIKE.source, attachmentDateToken) : attachmentDateToken) +
      '|' + catalogPrintCaption.source, 'imu'),
    recordId: catalogSectionRecord(spec),
    headerId: new RegExp(String.raw`^\s*(?:${identifiers.map(literal).join('|')})\s*$`, 'i'),
    columnCaption: catalogColumnCaption,
    ...(spec.id === 'census' ? { neighbors: censusWorkbookNeighbors, census: true } : {})
  };
}

const otherField = /^[\p{L}][\w ()/#-]*:\s*/u;
const intervalText = String.raw`\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\b|\d{1,2}:\d{2}\b|${MONTH_RX}\.?\s+\d{1,2}\b`;
const intervalJoin = String.raw`(?:and|or|plus|either|alternatively|from|to|through|thru|also|another|additional|extended|continuation|continued)\b`;
const dateFollow = new RegExp(String.raw`^\s*(?:${intervalText}|[-–—]|${intervalJoin}|[,;&+]\s*(?:${intervalText}|${intervalJoin}))`, 'i');
const dateContinuation = text => text === workbookFormulaValue || text === workbookFormulaScope || dateFollow.test(text);
// These are boundary operators in report metadata. Detail cells are excluded
// by the section scan before the attachment parser assigns any date semantics.
// The workbook reader retains sub-second native serials as date + "T?".
// Keep that token and ISO date-times so the endpoint check can reject bad precision.
const attachmentDateToken = DATE_LIKE.source.replace(String.raw`(?![\p{L}\p{N}])`,
  String.raw`(?=T(?:\d|\?)|(?![\p{L}\p{N}]))`);
const attachmentDateTokens = new RegExp(attachmentDateToken, 'giu');
const catalogStartBounds = String.raw`(?:starts?|started|starting|begin|begins|beginning|first|from|effective|commencing)(?:\s+date)?|(?:posted\s+)?since|on\s+or\s+after|not\s+before|lower\s+date\s+limit|report(?:ing)?\s+period\s+(?:starts?|begins?)`;
const inclusion = String.raw`(?:and|&)\s+including`;
const catalogEndBounds = String.raw`(?:ends?|ended|ending|stop|last|(?:through|thru)(?:\s+${inclusion})?|until|cutoff)(?:\s+date)?|to\s+date|up\s+to|no\s+later\s+than|upper\s+date\s+limit|report(?:ing)?\s+period\s+ends?`;
const attachmentRangeName = String.raw`report\s+period`;
const qualifier = mode => String.raw`(?:\s*(?:\(\s*(?:${mode})\s*\)|\[\s*(?:${mode})\s*\]|\{\s*(?:${mode})\s*\}|（\s*(?:${mode})\s*）|［\s*(?:${mode})\s*］)|\s+(?:${mode}))`;
const inclusiveQualifier = qualifier(String.raw`inclusive|incl\.?|included`);
const exclusiveQualifier = qualifier(String.raw`exclusive|excl\.?|excluded|excluding|not\s+included`);
const displayQualifier = qualifier(String.raw`local(?:\s+time)?|${zoneAbbreviation}|(?:Pacific|Mountain|Central|Eastern)\s+(?:Standard|Daylight)\s+Time`);
const qualifierToken = `(?:${inclusiveQualifier}|${exclusiveQualifier}|${displayQualifier})`;
const catalogQualifier = `${qualifierToken}{0,3}`;
const catalogBoundNames = `(?:${catalogStartBounds}|${catalogEndBounds})${catalogQualifier}`;
const stripQualifier = new RegExp(qualifierToken + '{1,3}$', 'i');
const stripValueInclusion = new RegExp(inclusiveQualifier + '$', 'i');
const exclusiveBound = new RegExp(exclusiveQualifier + catalogQualifier + '$', 'i');
function attachmentParameterLabel(name) {
  if (name === 'report period') return 'reporting period';
  return catalogBoundLabel.test(name) && !exclusiveBound.test(name) ? name.replace(stripQualifier, '') : name;
}
const catalogBoundLabel = new RegExp(`^(?:${catalogBoundNames})$`, 'i');
const catalogEndBound = new RegExp(`^(?:${catalogEndBounds})${catalogQualifier}$`, 'i');
const catalogBoundLead = new RegExp(String.raw`(^|[,;]\s*)(${catalogBoundNames})(?=\s*(?::|$)|\s+(?:on\s+)?${attachmentDateToken})`, 'iu');
const catalogBoundPhrase = new RegExp(String.raw`(^|[,;]\s*)(${catalogBoundNames})\s+(?:on\s+)?(?=${attachmentDateToken})`, 'giu');
const catalogPairedBounds = String.raw`(?:ends?(?:\s+date)?|ended|ending|stop(?:\s+date)?|last\s+date|cutoff|(?:posted\s+)?since|on\s+or\s+after|not\s+before|no\s+later\s+than)${catalogQualifier}`;
const catalogPairedBoundPhrase = new RegExp(String.raw`(?<endpoint>${attachmentDateToken}(?:${printedClock.source.slice(1)})?)\s+(?<label>${catalogPairedBounds})\s+(?:on\s+)?(?=${attachmentDateToken})`, 'giu');
const catalogPrintName = String.raw`printed(?:\s+(?:on|date))?|(?:print|run)\s+date|report\s+run|last\s+run|generated(?:\s+on)?|as\s+of|data\s+through|last\s+updated`;
const printLabel = String.raw`(?:${catalogPrintName})\s*:`;
const catalogPrintStamp = new RegExp(String.raw`^(?:${catalogPrintName})(?:\s*:\s*|\s+)(.+)$`, 'i');
const catalogPrintCaption = new RegExp(String.raw`^(?:${catalogPrintName})\s*:?$`, 'i');
function isCatalogPrintStamp(text) {
  const m = catalogPrintStamp.exec(normalize(text));
  const date = m && printedDate(m[1]);
  return date && !date.rest && Number.isFinite(date.seconds) &&
    Number.isFinite(Date.parse(date.date)) && new Date(date.date).toISOString().slice(0, 10) === date.date;
}
const catalogDateSuffix = new RegExp(String.raw`^\s*(?:${printLabel}|page\s+\d+\s+of\s+\d+\s*$|inclusive\s*$|\(date of service\)\s*$)`, 'i');
const catalogIntervalLead = /^\s*(?:prior|previous|alternate|alternative|comparison|additional|other|earlier|extended)\s+(?:(?:reporting|date)\s+)?(?:period|range|window)\b/i;
const catalogIntervalSeparator = String.raw`(?:[-–—]|(?:to|(?:through|thru)(?:\s+${inclusion})?|until)\b\s*:?)\s*`;
const catalogInterval = new RegExp(String.raw`${attachmentDateToken}(?:${printedClock.source.slice(1)})?\s*${catalogIntervalSeparator}${attachmentDateToken}`, 'giu');
const hasCatalogInterval = text => text.search(catalogInterval) >= 0;
const catalogDateContinuation = text => dateContinuation(text) || catalogDateSuffix.test(text) ||
  catalogIntervalLead.test(text) || hasCatalogInterval(text);
const catalogIntervalBoundary = new RegExp('^' + catalogIntervalSeparator, 'i');
const printSuffix = new RegExp(String.raw`(?:^|\s)${printLabel}\s*(.+)$`, 'i');

// The table scanner has already excluded patient and service records. A label
// followed by a date here is scope-bearing unless it is a complete run stamp.
// Unknown labels can contradict the request but cannot establish its dates.
const dateCaptionShape = String.raw`[\p{L}][\p{L}\p{M}\p{N} ._'’()\[\]{}（）［］/&<>≤≥=–-]{0,119}`;
const dateCaption = new RegExp(String.raw`^${dateCaptionShape}\s*:?$`, 'u');
const dateCaptionSeparator = String.raw`(?:\s*:\s*|\s+|(?<=[<>≤≥=]))`;
const attachedDate = new RegExp(String.raw`^(?<caption>${dateCaptionShape}?)${dateCaptionSeparator}(?<value>${attachmentDateToken}.*)$`, 'iu');
const joinedDateFields = new RegExp(String.raw`[,;]\s*(?=${dateCaptionShape}(?:\s*:|${dateCaptionSeparator}${attachmentDateToken}))`, 'iu');
const leadingDate = new RegExp('^' + attachmentDateToken, 'iu');
const betweenDates = new RegExp(String.raw`\band\s+(?=${attachmentDateToken})`, 'iu');
const strictDateOperator = /(?:[<>]$|\b(?:before|after|prior to|earlier than|later than)$)/i;
const inclusiveDateOperator = /(?:\b(?:on or|not) (?:before|after)|\bno (?:earlier|later) than)$/i;
const unresolvedExclusion = /\b(?:exclusive|excl\.?|excluding|excluded|not\s+included)\b/i;

function supplementalAttachmentDatesMatch(rows, known, spec, filters) {
  const dateFits = (point, end) => point?.date === filters[end ? 'end_date' : 'start_date'] &&
    (point.seconds === 0 || end && point.seconds === 86399) && (!end || spec.end !== null);
  const check = (caption, text) => {
    if (known.test(caption) || isCatalogPrintStamp(caption + ': ' + text)) return true;
    const unqualified = caption.replace(stripQualifier, '');
    if (exclusiveBound.test(caption) || unresolvedExclusion.test(unqualified) ||
      strictDateOperator.test(unqualified) && !inclusiveDateOperator.test(unqualified)) return false;
    const first = printedDate(catalogDateValue(text, spec));
    if (!first) return false;
    if (!first.rest) {
      const label = unqualified.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      const lower = /(?:>=|≥)$|\b(?:not before|on or after|no earlier than|start|starting|begin|beginning|earliest|min(?:imum)?|from|since)\b/.test(label);
      const upper = /(?:<=|≤)$|\b(?:not after|on or before|no later than|end|ending|latest|last|cutoff|max(?:imum)?|until|through|thru|to)\b/.test(label);
      return (!upper && dateFits(first, false)) || (!lower && dateFits(first, true));
    }
    const value = /^between$/i.test(unqualified) ? first.rest.replace(betweenDates, '') :
      first.rest.replace(catalogIntervalBoundary, '');
    const last = value !== first.rest && printedDate(value);
    return dateFits(first, false) && dateFits(last, true) && !last.rest;
  };
  let previous = [];
  for (const row of rows) {
    if (!row.some(cell => cell.trim())) continue;
    let left = '';
    const captions = [];
    for (const [column, cell] of row.entries()) {
      for (const line of lines(cell).flatMap(part => normalize(part).split(joinedDateFields)).filter(Boolean)) {
        if (isCatalogPrintStamp(line)) continue;
        const inline = attachedDate.exec(line)?.groups;
        if (inline && !check(inline.caption.trim(), inline.value)) return false;
        if (leadingDate.test(line)) {
          const caption = left || captions[column] || previous[column] ||
            (previous.filter(Boolean).length === 1 ? previous.find(Boolean) : '');
          if (caption && !check(caption, line)) return false;
          if (!caption && !hasCatalogInterval(line) && !check('', line)) return false;
        }
        left = captions[column] = !inline && line.search(attachmentDateTokens) < 0 && dateCaption.test(line) ?
          line.replace(/\s*:\s*$/, '') : '';
      }
    }
    previous = captions;
  }
  return true;
}

// Detail rows have already been removed by the table scanner. Check complete
// intervals printed in metadata even when spacing or a caption separates them
// from the requested dates. They cannot supply proof of the selected filters.
function metadataIntervalsMatch(rows, spec, filters) {
  let pending, alternative = false;
  const check = text => {
    const intervals = [...text.matchAll(catalogInterval)];
    return intervals.length > 0 && intervals.every(({ index }) => {
      const start = printedDate(text.slice(index));
      const end = start && printedDate(start.rest.replace(catalogIntervalBoundary, ''));
      return spec.end !== null && start?.date === filters.start_date && start.seconds === 0 &&
        end?.date === filters.end_date && (end.seconds === 0 || end.seconds === 86399);
    });
  };
  const checkPending = () => {
    const dates = alternative ? [...pending.matchAll(attachmentDateTokens)].length : 0;
    if (dates && dates !== 2) return false;
    return pending && (dates || hasCatalogInterval(pending)) ? check(pending) : true;
  };
  for (const row of rows) {
    const text = normalize(row.join(' '));
    if (!text) continue;
    if (hasCatalogInterval(text) && !check(text)) return false;
    if (pending && dateContinuation(text)) {
      pending += ' ' + text;
    } else {
      if (!checkPending()) return false;
      alternative = catalogIntervalLead.test(text);
      pending = alternative || leadingDate.test(text) ? text : undefined;
    }
  }
  return checkPending();
}

function catalogDateValue(value, spec) {
  const printed = printSuffix.exec(value);
  if (printed) {
    const stamp = printedDate(printed[1]), date = new Date(stamp?.date);
    if (!stamp || stamp.rest || !Number.isFinite(stamp.seconds) || !Number.isFinite(+date) ||
      date.toISOString().slice(0, 10) !== stamp.date) return value;
    value = value.slice(0, printed.index).trim();
  }
  const page = /\s+page\s+(\d+)\s+of\s+(\d+)$/i.exec(value);
  if (page && +page[1] >= 1 && +page[1] <= +page[2]) value = value.slice(0, page.index);
  if (spec.date_basis === 'Date of Service') value = value.replace(/\s+\(date of service\)$/i, '');
  value = value.replace(/\b(through|thru)\s+(?:and|&)\s+including(?=\s*[:\d])/gi, '$1');
  return exclusiveBound.test(value) ? value : value.replace(stripValueInclusion, '');
}

const trimValue = value => value.trim().replace(/[,;]\s*$/, '');

function* printedFields(rows, bare, inline, plainBasis, dateName, patientNames, spec, catalogBounds = false) {
  const read = (row = []) => row.flatMap((cell, column) => lines(cell).map(line => {
    let text = normalize(plainBasis ? line.replace(plainBasis, '$1: ') : line).replace(catalogStartPhrase, 'Start Date: ');
    if (catalogBounds) text = text.replace(catalogBoundPhrase, '$1$2: ')
      .replace(catalogPairedBoundPhrase, '$<endpoint> $<label>: ');
    if (spec.id === 'discharge-reason' && (envelope.test(text) || patientSelectorStart.test(text) || unpunctuatedPatientSelector.test(text)))
      text = text.replace(dischargePositionalRange, '$1Date Range: ');
    if (patientNames.size) text = envelope.test(text) ? text.replace(patientSelectorDelimiter, '$1$2: ') :
      text.replace(unpunctuatedPatientSelector, '$1: ');
    const label = name => catalogBounds ? attachmentParameterLabel(key(name)) : key(name);
    if (bare.test(text)) return { column, text, fields: [{ label: label(text), value: '' }] };
    const found = [...text.matchAll(inline)];
    const fields = found.length && (!found[0].index || envelope.test(text.slice(0, found[0].index)))
      ? found.map((m, i) => ({ label: label(m[1]), value: trimValue(text.slice(m.index + m[0].length, found[i + 1]?.index)) })) : [];
    return { column, text, fields };
  }));
  const values = list => list.filter(cell => cell.text);
  const boundary = cell => cell.fields.length || otherField.test(cell.text);
  const dateBoundary = cell => cell.fields.length || otherField.test(cell.text) && !catalogDateContinuation(cell.text);
  let row = read(rows[0]);
  for (let at = 0; at < rows.length; at++) {
    const next = read(rows[at + 1]);
    for (const [i, { fields, column }] of row.entries()) {
      for (const [j, field] of fields.entries()) {
        let { label, value } = field;
        const date = dateName.test(label) || catalogBounds && catalogBoundLabel.test(label), range = date && isRange(label);
        const last = j + 1 === fields.length, stops = date ? dateBoundary : boundary;
        if (!last && !date) { yield field; continue; }
        const separator = programNames.has(label) ? '\n' : ' ';
        let valueColumn = value ? column : null;
        for (const cell of last ? values(row.slice(i + 1)) : []) {
          if (stops(cell) || date && !value && catalogDateSuffix.test(cell.text)) break;
          if (value && cell.column !== valueColumn && !patientNames.has(label) &&
              !(date && (range && !rangeDates(value)[1] || catalogDateContinuation(cell.text)))) break;
          value = value ? value + separator + cell.text : cell.text;
          valueColumn ??= cell.column;
        }
        if (!value || date) {
          const nextLabel = row.slice(i + 1).find(cell => cell.column > column && boundary(cell));
          const leftLabel = row.some(cell => cell.column < column && boundary(cell));
          for (let k = at + 1, following = values(next); k < rows.length; following = values(read(rows[++k]))) {
            if (date && !following.length) continue;
            const anchored = leftLabel || nextLabel || following.some(cell => cell.column === column);
            const candidates = [];
            let stopped = false;
            for (const cell of following) {
              if (cell.column < column && anchored) continue;
              if (cell.column >= (nextLabel?.column ?? Infinity) || stops(cell)) { stopped = true; break; }
              if (date && !value && !candidates.length && catalogDateSuffix.test(cell.text)) break;
              if (date && (!last || value || candidates.length) && !catalogDateContinuation(cell.text)) { stopped = true; break; }
              candidates.push(cell.text);
            }
            if (!candidates.length) break;
            const more = candidates.join(separator);
            value = value ? value + separator + more : more;
            if (!date || stopped) break;
          }
        }
        yield { label, value: trimValue(value), row: at };
      }
    }
    row = next;
  }
}

function parameterPatterns(spec, catalogBounds = false) {
  const dates = dateLabels(spec), labels = [...parameterLabels(spec).map(literal), dates, ...(catalogBounds ? [attachmentRangeName, catalogBoundNames] : [])].join('|');
  const extra = supplementalPatientLabels(spec).map(literal);
  const fields = extra.length ? String.raw`(?:${extra.join('|')})|(?:${labels})(?=\s*:)` : labels;
  return {
    bare: new RegExp(String.raw`^(?:${labels})$`, 'i'),
    inline: new RegExp(String.raw`(?<![\w/])(${fields})\s*${extra.length ? '[:=]' : ':'}`, 'gi'),
    dateName: new RegExp(String.raw`^(?:${dates})$`, 'i')
  };
}

function hasUnsupportedPatientParameter(rows, knownLabel) {
  let parameters = false, previousBlankField = false;
  const unsupported = text => {
    const fields = [...text.matchAll(namedPatientParameter)];
    for (const [i, field] of fields.entries()) {
      const [, label] = field;
      const name = key(label);
      if (!knownLabel.test(name) && !patientReportPrintMetadata.test(name) && (parameters || unprovedPatientLabel.test(name))) return true;
      // A comma-separated sort key or user value could be a bare PATID caption.
      if (patientAdminNames.has(name) &&
          text.slice(field.index + field[0].length, fields[i + 1]?.index).split(/[,;]/).slice(1).some(part => catalogPatientNames.has(key(part)))) return true;
    }
    return false;
  };
  for (const row of rows) {
    const cells = row.flatMap(lines).map(normalize).filter(Boolean);
    if (!cells.length) previousBlankField = false;
    for (const [i, text] of cells.entries()) {
      const name = key(text), label = key(text.replace(/[:=]$/, ''));
      if (previousBlankField && (catalogPatientNames.has(name) || dischargeReasonNames.has(name))) {
        // A new two-cell field owns its value even after a blank field above it.
        if (i !== 0 || cells.length !== 2 || knownLabel.test(cells[1]) || patientParameterStart.test(cells[1])) return true;
      }
      previousBlankField = patientAdminNames.has(label) || dischargeReasonNames.has(label) && knownLabel.test(label);
      const start = patientParameterEnvelope.exec(text);
      parameters ||= !!start;
      const body = text.slice(start?.[0].length ?? 0).trimStart();
      if (unsupported(body)) return true;
      if (parameters) {
        if (inlineUnprovedPatientLabel.test(body)) return true;
        const range = patientParameterRange.exec(body);
        // A flattened range can be followed by another labeled field without a comma.
        if (range) {
          const [, end] = rangeDates(body.slice(range.index + range[0].length));
          if (end?.rest && unsupported(end.rest)) return true;
        }
      }
      const sortCaption = i === 1 && cells.length === 2 && key(cells[0].replace(/[:=]$/, '')) === 'sort by' &&
        (name === 'patient name' || name === 'client name');
      if (!sortCaption && unprovedPatientLabel.test(text) && !knownLabel.test(text.replace(/\s*:\s*$/, '')) &&
          (parameters || cells.length > 1)) return true;
    }
  }
  return false;
}

const viewerPatientNoun = /(?:patients?|clients?|members?|patid|charts?|mrn)/i;
const viewerSelectedPatient = new RegExp(
  '(?:selected|enter|select)\\s+' + viewerPatientNoun.source + '|' +
  '(?:1\\s+)?' + viewerPatientNoun.source + '\\s+(?:selected|filter|selection|scope)|' +
  '(?:patient|client|member|chart)\\s+(?:id|identifier|no\\.?|number|#)|individual', 'i');
const viewerSelectedValue = new RegExp('^(' + viewerSelectedPatient.source + ')\\s*(?:[:=]\\s*|\\s+(?=\\d))([^\\n]*)', 'i');
const viewerPatientScope = new RegExp(
  '^(?:(?:(?:(?:report\\s+)?run\\s+)?for|(?:filtered|limited|restricted)\\s+(?:by|to)|only|filter\\s*:)\\s*|' +
  '(?:selected|select|enter)\\s+)' + viewerPatientNoun.source +
  '(?:\\s+(?:id|no\\.?|number|#)|\\s*#)?(?:\\s*[:=]\\s*|\\s+)(?:\\d+\\b|[^\\n]*\\(\\d+\\))|' +
  '^(?:patient|client|chart|patid)\\s+\\d+\\s+only\\b|^(?:patients|clients)\\s*:\\s*1\\s*\\(\\d+\\)', 'iu');

function viewerPatientSelector(text, spec) {
  const { bare, inline, dateName } = parameterPatterns(spec);
  const rows = [];
  for (const raw of lines(text)) {
    const line = raw.trim();
    const selected = viewerSelectedValue.exec(line);
    if (viewerPatientScope.test(line)) return 'conflict';
    if (selected && !catalogPatientNames.has(key(selected[1]))) {
      if (!allCatalogPatients(selected[2].trim())) return 'conflict';
    } else rows.push(raw.split('\t'));
  }
  if (hasUnsupportedPatientParameter(rows, bare)) return 'conflict';
  let state = 'omitted';
  for (const { label, value } of printedFields(rows, bare, inline, null, dateName, catalogPatientNames, spec)) {
    if (spec.id === 'discharge-reason' && dischargeReasonNames.has(label) && !allDischargeReasons(value)) return 'conflict';
    if (!catalogPatientNames.has(label)) continue;
    if (!allCatalogPatients(value)) return 'conflict';
    state = 'all';
  }
  return state;
}

function censusProgramScope(expectedPrograms = [], observedPrograms = []) {
  const known = new Map([...configuredPrograms, ...(observedPrograms ?? []), ...expectedPrograms]
    .map(name => ({ key: key(name), name: normalize(name) })).filter(site => site.key !== 'all').map(site => [site.key, site]));
  const scope = new Set(expectedPrograms.map(key));
  const unknownAll = scope.size === 1 && scope.has('all');
  return label => {
    if (!label || label === 'all' || label.includes('\0')) return;
    const site = known.get(label) ?? known.get('divi ' + label);
    if (site) return unknownAll || scope.has(site.key) ? site : undefined;
    // A legacy All export can lack the roster. Preserve its literal names;
    // a numeric suffix cannot identify a site without a recorded mapping.
    if (unknownAll && !/\(\s*\d+\s*\)$/.test(label)) return { key: label };
  };
}

// viewerDates: the requested dates were already proved by the verified header of the admitted viewer that
// produced this attachment; the attachment must still prove its title and required parameters, and any
// date it prints must still agree.
// formChoices: the dropdown choices were read back on the owned form right before the Process that produced this
// attachment (catalog-form-proof + verifyChoice). Used only for a census Report Criteria that the CSV never prints.
export function inspectCatalogParameters(source, spec, v, { provider, programs, defaults, viewerDates = false, formChoices = false }) {
  const workbook = v.format === 'xlsx';
  const rules = new Map(), required = new Set();
  const add = (names, expect, mandatory = true) => {
    const labels = names.map(key);
    if (mandatory) required.add(labels[0]);
    for (const label of labels) rules.set(label, { name: labels[0], expect });
  };
  add(providerLabels, value => equal(providerName(value), providerName(provider)));
  const patientLabels = patientLabelsFor(spec);
  const patientNames = new Set(patientLabels.map(key));
  // Some editions omit the selector. Every explicit selector must agree,
  // regardless of how many patients appear in the detail rows.
  if (patientLabels.length) add(patientLabels, allCatalogPatients, false);
  if (patientLabels.length) add(patientAdminLabels, () => true, false);
  if (spec.id === 'discharge-reason') add(dischargeReasonLabels, allDischargeReasons, false);
  const blank = isBlankProgramRequest(v.report, v.programs) || spec.all_blank && v.programs?.[0] === 'ALL';
  const expectedPrograms = v.programs?.[0] === 'ALL' ? programs : v.programs;
  const resolveProgram = spec.id === 'census' && censusProgramScope(expectedPrograms, programs);
  if (spec.program) add(programLabels, value => {
    if (blank) return !value || equal(value, 'Blank') || allPrograms.test(value);
    if (v.programs?.[0] === 'ALL' && allPrograms.test(value)) return true;
    if (resolveProgram && expectedPrograms?.length) {
      const names = expectedPrograms.length === 1 ? [value] : value.split(/[,;\n]/);
      const selected = new Set(names.map(name => resolveProgram(key(name))?.key));
      return names.length === expectedPrograms.length && expectedPrograms.every(name => selected.has(key(name)));
    }
    if (expectedPrograms?.length === 1 && equal(value, expectedPrograms[0])) return true;
    const names = value.split(/[,;\n]/).map(normalize);
    return names.length === expectedPrograms?.length && expectedPrograms.every(name => names.some(s => equal(s, name)));
  });
  const choices = choicesFor(spec);
  if (spec.status) add(['Batch Status'], value => equal(value, spec.status) || spec.status === 'Submitted' && equal(value, 'Open'));
  if (spec.date_bases) {
    const basis = spec.basis_header?.[v.date_basis], label = basisLabel(spec);
    const expected = basis && new RegExp(`^(?:${basis})$`, 'i');
    const printed = ({ 'diagnosis-date': 'Diagnosis Date', 'diagnosis-entry': 'Submission Date' })[v.date_basis];
    add(basisLabels(spec), value => expected ? expected.test(`${label}: ${value}`) : equal(value, spec.date_bases[v.date_basis]) || equal(value, printed));
  }
  let defaultsKnown = true;
  for (const [name, label] of Object.entries(spec.default_controls ?? {})) {
    if (defaults?.[name]?.state === 'read') choices.push([label, defaults[name].label]);
    else {
      defaultsKnown = false;
      add([label], () => true);
    }
  }
  for (const [label, value] of choices) add([label], seen => equal(seen, value));

  const { bare, inline, dateName } = parameterPatterns(spec, true);
  const basis = unpunctuatedBasis(spec), plainBasis = basis && new RegExp('^' + basis, 'i');
  const historyCsv = spec.history && !workbook;
  let patientSelector = patientLabels.length ? 'omitted' : undefined;
  let metadataProof = false, metadataDates = false, tables = 0, uncoveredTable = false, uncoveredDates = false, historyDates = false, workbookSchema;
  // Which part of the printed scope each section proved (fixed flags and rule names only).
  const scopeSections = [];
  const sheets = workbook ? source.map(rows => scanCatalogSections(rows, spec, true)) : [source];
  const censusRecords = sheets.some(sheet => sheet.layout.censusRecords);
  const censusSites = resolveProgram ? new Map() : undefined;
  for (const { sections, canonical, layout } of sheets) {
    for (const program of layout.censusPrograms) {
      const site = resolveProgram(program);
      if (!site) return { matches: false };
      if (site.name) censusSites.set(program, site.name);
    }
    for (const [label, bound] of layout.censusGroupBindings) {
      const site = resolveProgram(label);
      if (!site || [...bound].some(program => resolveProgram(program)?.key !== site.key)) return { matches: false };
    }
    if (canonical) {
      if (workbookSchema && (workbookSchema.size !== canonical.length || canonical.some(name => !workbookSchema.has(name)))) return { matches: false };
      workbookSchema ??= new Set(canonical);
    }
    let tableScope = false, tableDates = false;
    for (const { title, titleKey: sectionTitle, rows, table } of sections) {
      const seen = new Set();
      let start = false, end = false, rangeHeading = false, rangeContinuation;
      if (workbook && (table?.includes(workbookFormulaScope) || rows.some(row => row.includes(workbookFormulaScope)))) return { matches: false };
      if (table?.some(cell => lines(cell).some(line => [...line.matchAll(inline)].length))) return { matches: false };
      const metadata = layout.summaryHeaders.size || layout.groupPrograms.size ? rows.map(row => {
        if (censusRecords && layout.summaryHeaders.has(row)) return [];
        const group = layout.groupPrograms.get(row);
        return group && resolveProgram(group) ? [] : row;
      }) : rows;
      if (!metadataIntervalsMatch(metadata, spec, v) || !supplementalAttachmentDatesMatch(metadata, bare, spec, v)) return { matches: false };
      if (patientNames.size && hasUnsupportedPatientParameter(metadata.map(row =>
        isCatalogPrintStamp(row.join(' ')) ? [] : row.map(cell =>
          lines(cell).filter(line => !isCatalogPrintStamp(line)).join('\n'))), bare)) return { matches: false };
      for (const { label, value, row } of printedFields(metadata, bare, inline, plainBasis, dateName, patientNames, spec, true)) {
        if (workbook && value.includes(workbookFormulaValue)) return { matches: false };
        if (catalogBoundLabel.test(label) && exclusiveBound.test(label)) return { matches: false };
        const preceding = rangeContinuation;
        rangeContinuation = undefined;
        if (preceding && row <= preceding.row + 1) {
          if (!preceding.started && label === 'from' && !hasCatalogInterval(value)) {
            if (!dateParameterMatches('start date', catalogDateValue(value, spec), spec, v)) return { matches: false };
            rangeContinuation = { row, started: true };
            continue;
          }
          if (preceding.started && /^(?:through|thru)$/.test(label)) {
            if (!dateParameterMatches('end date', catalogDateValue(value, spec), spec, v)) return { matches: false };
            start = end = true;
            continue;
          }
        }
        if (label === 'from' && rangeHeading && hasCatalogInterval(value)) {
          if (!dateParameterMatches('date range', catalogDateValue(value, spec), spec, v)) return { matches: false };
          start = end = true;
          continue;
        }
        if (catalogBoundLabel.test(label) && (!dateName.test(label) || label === 'from' && !hasCatalogInterval(value))) {
          // A secondary endpoint can contradict a report window. It does
          // not count as proof that the report selected the requested dates.
          const bound = catalogEndBound.test(label) ? 'end date' : hasCatalogInterval(value) ? 'date range' : 'start date';
          if (!dateParameterMatches(bound, catalogDateValue(value, spec), spec, v)) return { matches: false };
          continue;
        }
        if (dateName.test(label)) {
          if (!value && isRange(label)) { rangeHeading = true; rangeContinuation = { row }; continue; }
          if (!dateParameterMatches(label, catalogDateValue(value, spec), spec, v)) return { matches: false };
          if (!isEnd(label)) start = true;
          if (isEnd(label) || isRange(label)) end = true;
          continue;
        }
        const rule = rules.get(label);
        if (!rule || !rule.expect(value)) return { matches: false };
        if (patientNames.has(label)) patientSelector = 'all';
        seen.add(rule.name);
      }
      // Live census CSV (round 25): title "Census Report", one "Provider Site Admission Dates:" line, then one flat table
      // whose every row prints its own Provider and Program. No provider, program, output or criteria lines are printed.
      // Provider: every row names the requested provider. Program: every row's site already resolved to the request
      // (layout.censusPrograms above). Report Output: the exact "Census Report" title. Report Criteria: never printed;
      // only the form read-back counts, and only while no printed value contradicts it (a wrong printed value fails above).
      if (spec.id === 'census' && table && title && layout.censusFlatRows > 0 && layout.censusRecords) {
        const providers = [...layout.censusProviders];
        if (providers.length && providers.every(name => equal(providerName(name), providerName(provider)))) seen.add(key(providerLabels[0]));
        if (spec.program && layout.censusPrograms.size && [...layout.censusPrograms].every(name => resolveProgram && resolveProgram(name))) seen.add(key(programLabels[0]));
        for (const [label, value] of choicesFor(spec)) {
          if (seen.has(key(label))) continue;
          if (label === 'Report Output' && equal(value, 'Census Report') && sectionTitle === 'census') seen.add(key(label));
          if (label === 'Report Criteria' && formChoices === true) seen.add(key(label));
        }
      }
      // Live authorization status CSV (round 25): "Parameters Selected:" prints clients, date selector and range only.
      // Every row prints its own Program. Each must be a requested site, or the result is a mismatch. Those site names
      // come only from the selected provider's program list on the verified form, so they also prove the provider.
      // Only for a request that names its sites: an all-program request may print blank row programs under "Program(s): All".
      if (spec.id === 'authorization-status' && table && title && layout.flatRows > 0 && spec.program && !blank && v.programs?.length && v.programs[0] !== 'ALL') {
        const wanted = expectedPrograms ?? [];
        if (!wanted.length || [...layout.flatPrograms].some(name => !wanted.some(w => equal(name, w)))) return { matches: false };
        seen.add(key(programLabels[0]));
        seen.add(key(providerLabels[0]));
      }
      const datesKnown = start && (end || spec.end === null);
      if (rangeHeading && !datesKnown) return { matches: false };
      const verified = title && (datesKnown || viewerDates === true && !rangeHeading) && defaultsKnown && [...required].every(name => seen.has(name));
      if (scopeSections.length < 8) scopeSections.push({ table: !!table, title: !!title, dates: !!datesKnown, defaults: !!defaultsKnown,
        missing: [...required].filter(name => !seen.has(name)).slice(0, 8), seen: [...seen].slice(0, 8) });
      if (table) {
        if (!tables && historyCsv) historyDates = headerMatches(rows.flat().join(' '), v);
        if (title) { tableScope = verified; tableDates = datesKnown; }
        uncoveredTable ||= !tableScope;
        uncoveredDates ||= !tableDates;
        tables++;
      } else { metadataProof ||= verified; metadataDates ||= !!title && datesKnown; }
    }
  }
  return { scopeSections, matches: !historyCsv || historyDates, complete: tables ? !uncoveredTable : metadataProof,
    datesComplete: tables ? !uncoveredDates : metadataDates,
    ...(censusSites && { censusSites }), ...(patientSelector && { patientSelector }) };
}
// The verdict on the combined header text and which part failed (booleans; null = not applicable to this report).
// Which sub-check decided a header result, kept off the enumerable result (diagnostics only).
const withWhy = (result, why) => Object.defineProperty(result, 'why', { value: why, enumerable: false });
export function headerChecks(text, v, spec, structural = false) {
  const { text: t, invalid, invalid_why } = viewerDateValue(String(text ?? ''), spec, structural);
  const { valid, start_date, end_date } = viewerDateParameters(t, spec, v);
  let basis = null;
  if (spec.date_bases && v.date_basis) {
    const want = spec.basis_header?.[v.date_basis];
    if (want) basis = new RegExp(want, 'i').test(t) && !Object.entries(spec.basis_header).some(([k, rx]) => k !== v.date_basis && new RegExp(rx, 'i').test(t));
    else basis = headerBasisMatches(t, v);
  }
  const patient_selector = hasCatalogPatientScope(spec.id) ? viewerPatientSelector(t, spec) : undefined;
  const matched = headerMatches(t, v);
  const ok = !invalid && valid && basis !== false && patient_selector !== 'conflict' && matched;
  return withWhy({ ok, start_date, end_date, basis, ...(patient_selector && { patient_selector }) }, { invalid: !!invalid, valid: !!valid, header_matches: !!matched, invalid_why });
}
function supplementalHeaderChecks(text, v, spec, patientScope) {
  const { text: scope, invalid } = viewerDateValue(text, spec, true);
  const { agrees, start_date, end_date } = viewerDateParameters(scope, spec, v);
  const patient_selector = patientScope ? viewerPatientSelector(scope, spec) : undefined;
  const basis = Object.entries(spec.basis_header ?? {}).some(([key, rx]) => key !== v.date_basis && new RegExp(rx, 'i').test(scope)) ? false : null;
  const displayedDates = viewerScopeDates(lines(text).map(line => line.trim())
    .filter(line => !operationalViewerInterval(withoutViewerPageSuffix(line))).join('\n'));
  const monthsAgree = [...displayedDates.matchAll(viewerMonth)].every(([, value]) => {
    const month = new RegExp('^(' + MONTH_RX + ')\\.?\\s+(\\d{4})$', 'i').exec(withoutViewerPageSuffix(value.trim()));
    if (!month) return false;
    const number = MONTH_NAMES.findIndex(name => name.startsWith(month[1].slice(0, 3).toLowerCase())) + 1;
    const prefix = month[2] + '-' + String(number).padStart(2, '0');
    const last = new Date(Date.UTC(+month[2], number, 0)).getUTCDate();
    return v.start_date === prefix + '-01' && v.end_date === prefix + '-' + last;
  });
  const intervalsAgree = [...displayedDates.matchAll(viewerCompleteInterval)].every(({ index }) => {
    const start = printedDate(displayedDates.slice(index));
    const end = start && printedDate(start.rest.replace(viewerIntervalBoundary, ''));
    return spec.end !== null && start?.date === v.start_date && start.seconds === 0 &&
      end?.date === v.end_date && (end.seconds === 0 || end.seconds === 86399);
  });
  return withWhy({ ok: !invalid && agrees && intervalsAgree && monthsAgree && basis !== false && patient_selector !== 'conflict',
    start_date, end_date, basis, ...(patient_selector && { patient_selector }) }, { invalid: !!invalid, agrees: !!agrees, intervals: !!intervalsAgree, months: !!monthsAgree, supplemental: true });
}
const block = (text, ownTemplate) => {
  const s = String(text ?? '').slice(0, MAX_TEXT);
  return { length: Math.min(1000000, String(text ?? '').length), ...(ownTemplate ? { template: maskTemplate(s) } : { lines: s.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, MAX_LINES).map(l => maskTemplate(l)) }), date_shapes: dateShapes(s) };
};
// Builds the raw (pre-sanitizer) diagnostic from texts this code already read.
export function headerDiagnostic({ spec, count, matches, empty, checks, scan }) {
  const alts = headingAlternatives(spec.heading || '');
  return { matches: Math.min(1000, count), read: matches.length, no_data_marker: empty === true, parent_read: spec.header_parent === true, checks,
    ...(scan && { examined: scan.examined, scan_limited: scan.limited, ...(scan.ambiguous && { scan_ambiguous: true }) }),
    elements: matches.slice(0, MAX_MATCHES).map(m => ({ alternatives: alts.map((a, i) => new RegExp(a, 'i').test(m.own) ? i : -1).filter(i => i >= 0), own: block(m.own, true), ...(m.parent !== null && m.parent !== undefined ? { parent: block(m.parent, false) } : {}) })) };
}
// Durable sanitizer (report-diagnostics.mjs reportFailure): fixed keys, bounded numbers, validated templates and shapes only.
export function headerShape(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return {};
  const n = (x, m) => Number.isSafeInteger(x) && x >= 0 ? Math.min(m, x) : 0, tri = x => x === true || x === false ? x : null;
  const tpl = x => validTemplate(x) ? x : '?', shapes = a => Array.isArray(a) ? a.slice(0, MAX_SHAPES).filter(validShape) : [];
  const blk = (b, own) => b && typeof b === 'object' ? { length: n(b.length, 1000000), ...(own ? { template: tpl(b.template) } : { lines: Array.isArray(b.lines) ? b.lines.slice(0, MAX_LINES).map(tpl) : [] }), date_shapes: shapes(b.date_shapes) } : null;
  const c = h.checks && typeof h.checks === 'object' ? h.checks : {};
  const sm = h.summary && typeof h.summary === 'object' ? h.summary : null, b = x => x === true;
  const summary = sm ? { complete: b(sm.complete), verified: b(sm.verified), matched: n(sm.matched, 64), additions: n(sm.additions, 64), mismatch: Number.isSafeInteger(sm.mismatch) ? Math.max(-1, Math.min(64, sm.mismatch)) : -1,
    limited: b(sm.limited), ambiguous: b(sm.ambiguous), elements: Array.isArray(sm.elements) ? sm.elements.slice(0, 8).filter(e => e && typeof e === 'object').map(e => Object.fromEntries(['ok','invalid','valid','header_matches','agrees','intervals','months','supplemental'].filter(k => typeof e[k] === 'boolean').map(k => [k, e[k]]).concat(Array.isArray(e.invalid_why) ? [['invalid_why', e.invalid_why.filter(c => typeof c === 'string' && /^[a-z_]{1,24}$/.test(c)).slice(0, 8)]] : []))) : [] } : null;
  return { ...(summary && { summary }), matches: n(h.matches, 1000), read: n(h.read, MAX_MATCHES), no_data_marker: h.no_data_marker === true, parent_read: h.parent_read === true,
    ...(Object.hasOwn(h, 'examined') && { examined: n(h.examined, MAX_VIEWER_HEADINGS), scan_limited: h.scan_limited === true }),
    ...(h.scan_ambiguous === true && { scan_ambiguous: true }),
    checks: { start_date: tri(c.start_date), end_date: tri(c.end_date), basis: tri(c.basis),
      ...(['all','omitted','conflict'].includes(c.patient_selector) && { patient_selector:c.patient_selector }) },
    elements: Array.isArray(h.elements) ? h.elements.slice(0, MAX_MATCHES).filter(e => e && typeof e === 'object').map(e => ({ alternatives: Array.isArray(e.alternatives) ? e.alternatives.filter(i => Number.isSafeInteger(i) && i >= 0 && i < 16).slice(0, 16) : [], own: blk(e.own, true), ...(e.parent ? { parent: blk(e.parent, false) } : {}) })) : [] };
}
// 0.18.48 (integration review): a heading's parent can be a large container (in the worst case the whole report page), so its text
// could include the detail rows, whose dates must never confirm the header. Only the part of the parent before the report's own
// column header line is used: the text is cut at the first line that is exactly one of the report's column labels (required columns
// and date fields), and at most MAX_PARENT_LINES lines are kept. In the report layout the parameter header precedes the column header,
// which precedes the rows, so rows cannot reach the check. The diagnostic still describes the whole parent (masked).
export const MAX_PARENT_LINES = 24;
export function headerPart(text, spec) {
  const marks = spec ? columnLabels(spec) : new Set();
  const lines = String(text ?? '').slice(0, MAX_TEXT).split(/\r?\n/), cut = lines.findIndex(l => marks.has(l.replace(/\s+/g, ' ').trim().toLowerCase()));
  return (cut < 0 ? lines : lines.slice(0, cut)).slice(0, MAX_PARENT_LINES).join('\n');
}
const viewerParent = spec => spec.header_parent || ['discharge-reason', 'county-aid-code', 'diagnosis-history'].includes(spec.id);
const viewerHeading = spec => spec.heading ?? (spec.id === 'financial-eligibility-change' ? 'Changes\\s+for\\s+' :
  spec.id === 'census' ? 'Provider\\s+Site\\s+Admission\\s+Dates\\s*:' :
    viewerParent(spec) ? 'Parameters\\s+Selected\\s*:' : 'Date\\s*Range\\s*:');
const viewerPageSelector = '.page,[data-page-number]';
const viewerBannerSelector = 'header,[role=banner]';
const viewerFooterSelector = 'footer,tfoot,[role=contentinfo]';
const viewerParameterCaption = /^\s*(?:(?:report\s+)?parameters|(?:report|selection)\s+criteria)\s*$/i;
const viewerParameterHeading = 'h1,h2,h3,h4,h5,h6,[role=heading]';
const viewerTableSelector = 'table,[role=table],[role=grid]';
const viewerParameterRegion = 'section,article,fieldset,[role=region],[role=group]';
export const CATALOG_SCOPE_REGIONS_REVISION = 8;

// Inspect one snapshot of the visible matches. Cache work by DOM container,
// then deduplicate equal scope text only after inspecting the elements.
function viewerDomHeaders(elements, { useParent, columns, titles, columnPattern, flatColumnPattern, captionPattern, pairPattern, supplementalPairPattern,
  datePattern, fieldPattern, patientPattern, dateTermPattern, patientTermPattern, recordPattern,
  heading, extraIntervalPattern, completeIntervalPattern, dateFragment, intervalSeparator, printPattern, numberedPageSelector, headerSelector, footerSelector,
  parameterCaption, parameterHeading, parameterRegion, tableSelector, parameterFields, reportId, maxText, maxScope, maxHeadings, maxRows }) {
  const scopes = new Map(), additions = new Map(), hosts = new WeakMap(), pageTables = new WeakMap(), boundaries = new WeakMap();
  const rowSelector = 'tr,[role=row]';
  const cellSelector = 'td,th,[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]';
  const valueCell = 'td,[role=cell],[role=gridcell]';
  const pageSelector = 'section,article,[role=region],' + numberedPageSelector;
  const pageCandidates = pageSelector + ',' + headerSelector;
  const pageNumber = /(?:^|\n)[ \t]*(?:page\s*:?\s*(\d{1,7})(?:[ \t]+of[ \t]+\d{1,7})?|(\d{1,7})[ \t]+of[ \t]+\d{1,7})[ \t]*(?=\n|$)/i;
  const pageMarkers = new RegExp(pageNumber.source, 'gi');
  const column = new RegExp(columnPattern, 'i'), record = new RegExp(recordPattern, 'u'), anchor = new RegExp(heading, 'i');
  const read = node => node?.innerText ?? '';
  const printed = node => node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const ownedBy = (node, childSelector, ownerSelector) =>
    [...node.querySelectorAll(childSelector)].filter(child => child.parentElement.closest(ownerSelector) === node);
  const rowsOf = table => table.rows ? [...table.rows] : ownedBy(table, rowSelector, tableSelector);
  const cellsOf = row => row.cells ? [...row.cells] : ownedBy(row, cellSelector, rowSelector);
  const references = (node, attribute) => (node.getAttribute(attribute) ?? '').trim().split(/\s+/).filter(Boolean)
    .map(id => node.getRootNode().getElementById(id));
  const colSpan = cell => cell.hasAttribute('aria-colspan') ? Number(cell.getAttribute('aria-colspan')) : cell.colSpan ?? 1;
  const rowSpan = cell => cell.hasAttribute('aria-rowspan') ? Number(cell.getAttribute('aria-rowspan')) : cell.rowSpan ?? 1;
  const footerBounds = el => {
    if (!el.closest(footerSelector)) return false;
    const [row] = rowsOf(el), cells = row ? cellsOf(row) : [];
    return cells.length === 2 && cells.every(cell => cell.matches('th,[role=columnheader]')) &&
      /^\s*from\s*:?\s*$/i.test(read(cells[0])) && /^\s*to\s*:?\s*$/i.test(read(cells[1]));
  };
  const parameterTableLabel = parameterCaption && new RegExp(parameterCaption, 'i');
  const parameters = new Map();
  const parameterLabelNodes = new Set();
  let remaining = maxRows;
  const directlyNamed = el => {
    const refs = references(el, 'aria-labelledby');
    if (refs.some(ref => parameterTableLabel.test(read(ref))) || parameterTableLabel.test(refs.map(read).join(' '))) {
      const local = refs.some(ref => printed(ref) && ref.parentElement === el.parentElement && parameterTableLabel.test(read(ref)));
      for (const ref of local ? refs.filter(printed) : []) {
        // A local auxiliary label can be part of the table's name without
        // declaring a second page. Leave labels on other pages in the flow.
        if (ref.parentElement === el.parentElement && ref.nextElementSibling === el &&
            !ref.closest(headerSelector + ',' + numberedPageSelector) && pageNumber.test(read(ref))) parameterLabelNodes.add(ref);
      }
      return true;
    }
    return parameterTableLabel.test(el.getAttribute('aria-label') ?? '');
  };
  if (parameterTableLabel) for (const el of elements) {
    if (el.matches(tableSelector)) {
      const first = el.rows?.[0] ?? el.querySelector(rowSelector);
      const cells = first ? cellsOf(first) : [];
      const titleRow = cells.length === 1 && printed(cells[0]) && colSpan(cells[0]) > 1 &&
        parameterTableLabel.test(read(cells[0]));
      if (titleRow || parameterTableLabel.test(read(el.caption)) || directlyNamed(el) ||
          parameterTableLabel.test(el.getAttribute('title') ?? '') || footerBounds(el)) parameters.set(el, el);
    } else if (el.matches(parameterRegion) && (directlyNamed(el) ||
        el.matches('fieldset') && parameterTableLabel.test(read(el.querySelector(':scope > legend'))))) {
      for (const table of el.querySelectorAll(tableSelector)) {
        if (remaining-- <= 0) return { count: 0, examined: 0, limited: true, matches: [] };
        if (printed(table) && table.parentElement.closest(tableSelector) === el.closest(tableSelector) && !parameters.has(table))
          parameters.set(table, el);
        if (parameters.size > maxHeadings) break;
      }
    } else if (el.matches(parameterHeading) && printed(el) && parameterTableLabel.test(read(el))) {
      const table = el.nextElementSibling;
      if (table?.matches(tableSelector) && printed(table) && !table.hasAttribute('aria-label') &&
          !table.hasAttribute('aria-labelledby') && !read(table.caption).trim() && !parameters.has(table))
        parameters.set(table, table);
    }
    if (parameters.size > maxHeadings) return { count: 0, examined: 0, limited: true, matches: [] };
  }
  const inParameters = el => parameters.has(el.closest(tableSelector));
  const primary = elements.filter(el => !el.matches(footerSelector) && !inParameters(el) && anchor.test(read(el)));
  const count = primary.length;
  if (elements.length > maxHeadings * 4 || count > maxHeadings) return { count, examined: 0, limited: true, matches: [] };
  const pair = new RegExp(pairPattern, 'iu'), date = new RegExp(datePattern, 'i');
  const field = new RegExp(fieldPattern, 'iu'), patient = patientPattern && new RegExp(patientPattern, 'iu');
  const dateTerm = dateTermPattern && new RegExp(dateTermPattern, 'i');
  const patientTerm = patientTermPattern && new RegExp(patientTermPattern, 'i');
  const supplementalPair = supplementalPairPattern && new RegExp(supplementalPairPattern, 'iu');
  const caption = new RegExp(captionPattern, 'u');
  const flatColumns = new RegExp(flatColumnPattern, 'i'), dateLike = new RegExp(dateFragment, 'iu');
  const printLabel = new RegExp('^(?:' + printPattern + ')', 'i');
  const idColumn = /^(?:(?:patient|client) (?:id|identifier)(?: \((?:pat)?id\))?|patid(?:[- ]ep| #)?)$/i;
  const idValue = /^\d+(?:-\d+)?$/;
  const bodySummary = /^(?:(?:total(?: records)?|grand total|record count)\s*:?\s+\d+|no (?:records|data)(?: found| for this program)?\.?|end of report\.?)$/i;
  const headingStart = new RegExp('^(?:' + heading + ')', 'i');
  const extraInterval = new RegExp(extraIntervalPattern, 'iu');
  const completeInterval = new RegExp(completeIntervalPattern, 'iu');
  const weekInterval = new RegExp('^' + dateFragment + '\\s*' + intervalSeparator + dateFragment + '$', 'iu');
  const headingLabel = new RegExp('^(?:' + heading + ')\\s*$', 'i');
  const limit = s => s.slice(0, maxText + 1);
  const limitScope = s => s.slice(0, maxScope + 1);
  const visibleCells = r => cellsOf(r).filter(c => c.getClientRects().length && read(c).trim());
  const cellKey = c => read(c).replace(/\s+/g, ' ').trim().toLowerCase();
  const isColumnHeader = c => c.matches('th[scope=col],[role=columnheader]');
  const isColumn = label => columns.includes(label) || column.test(label);
  const spansColumns = c => c.colSpan > 1 || +c.getAttribute('aria-colspan') > 1;
  const isRecord = (cells, text, first) => cells.length > 1 && (record.test(text) || idValue.test(first));
  const splitField = (label, value) => dateTerm?.test(label) && value.search(dateLike) === 0 ||
    patientTerm?.test(label) && /^(?:\S*\d|n\/a\b|[<(]?\s*(?:all|blank)\b|not selected\b)|\(\d+\)(?=\s|$)/i.test(value);
  const pairCells = cells => cells.length === 2 && !isColumnHeader(cells[0]) && cells[1].matches('td,[role=cell],[role=gridcell]') &&
    splitField(read(cells[0]).trim(), read(cells[1]).trim());
  const notesGrid = labels => labels[0] === 'client' && labels.length >= 3 &&
    labels.some(label => /^(?:service|date of service)$/.test(label)) && labels.some(label => /^(?:signed|signed date)$/.test(label)) ||
    labels[0] === 'name' && labels.includes('dos') && labels.includes('signature');
  const isPageBanner = (r, cells) => {
    if (!r?.getClientRects().length) return false;
    cells ??= visibleCells(r);
    const c = cells[0];
    if (!c || cells.some(isColumnHeader)) return false;
    if (cells.length > 1) {
      if (cells.length === 2 && r.children.length === 2 && headingLabel.test(cellKey(c))) return true;
      const values = cells.map(cell => read(cell).trim());
      const fields = values.filter(value => headingStart.test(value) || field.test(value));
      return fields.length === 1 && values.every(value => fields.includes(value) || pageNumber.test(value) ||
        titles.includes(value.toLowerCase()) || printLabel.test(value) || /^(?:provider\s*:\s*.+|[\p{L} .,&'-]+(?:inc\.?|llc))$/iu.test(value));
    }
    return cells.length === 1 && (r.children.length === 1 || spansColumns(c)) &&
      (titles.includes(cellKey(c)) || headingStart.test(read(c).trim()) ||
      spansColumns(c) && (anchor.test(read(c)) || field.test(read(c))));
  };
  const readBanner = row => visibleCells(row).map(read).join('\n');
  const headerText = node => node.matches(rowSelector) && isPageBanner(node) && visibleCells(node).length > 1 &&
    !headingLabel.test(cellKey(visibleCells(node)[0])) ? readBanner(node) : read(node);
  // Separate row groups count as pages only when each has its own banner.
  // A single grid can also have multiple tbody elements for its detail rows.
  const pageGroup = (table, row) => {
    const bodies = table?.tBodies;
    if (!bodies || bodies.length < 2 || bodies.length > maxHeadings) return null;
    if (!pageTables.has(table)) {
      if (bodies.length > remaining) { remaining = 0; return null; }
      remaining -= bodies.length;
      pageTables.set(table, !table.tHead && [...bodies].every(body => isPageBanner(body.rows[0])));
    }
    return pageTables.get(table) && row.parentElement.parentElement === table && row.parentElement.matches('tbody') ?
      row.parentElement : null;
  };
  const isDetail = r => {
    if (!r.getClientRects().length) return false;
    const cells = visibleCells(r), labels = cells.map(cellKey);
    const [first, second] = labels;
    if (!first) return false;
    const text = read(r);
    if (isRecord(cells, text, first)) return true;
    if (r.children.length === 2 && pairCells(cells)) return false;
    const columnHeader = cells.some(isColumnHeader);
    // A standalone title or spanning banner can be implemented with th.
    // A scope=col header or a known detail caption still marks the grid.
    if (cells.length === 1 && (titles.includes(first) ||
      (!columnHeader && !isColumn(first) && spansColumns(cells[0])))) return false;
    if (!columnHeader && cells.length === 2 && (supplementalPair && supplementalPair.test(first) || pair.test(first) && !isColumn(second)) &&
      !cells[1].matches('th:not([role=cell],[role=gridcell]),[role=rowheader]')) return false;
    // The Crystal notes grid can abbreviate its captions without changing
    // the columns. Require the schema's client, service and signature cells.
    if (isColumn(first) || columnHeader || (notesGrid(labels) || labels.some(isColumn)) && labels.every(label => caption.test(label))) return true;
    return !anchor.test(text) && !date.test(first) &&
      cells.some(c => c.matches('th:not([scope=row],[scope=rowgroup],[role=rowheader])'));
  };
  const precedes = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  // Read intact branches above the grid. Recurse into layout cells which
  // enclose the boundary so the detail table's text cannot enter the scope.
  function before(node, boundary) {
    if (parameterLabelNodes.has(node)) return '';
    if (!node.contains(boundary)) return headerText(node);
    const parts = [];
    for (const child of node.childNodes) {
      if (child === boundary) break;
      if (child.nodeType === Node.TEXT_NODE) parts.push(child.textContent);
      else if (child.nodeType === Node.ELEMENT_NODE && child.getClientRects().length) parts.push(before(child, boundary));
      if (child.contains(boundary)) break;
    }
    return parts.join('\n');
  }
  const flatBoundary = line => line.matches('div,p') && line.getClientRects().length &&
    flatColumns.test(read(line).trim()) && line.nextElementSibling?.getClientRects().length &&
    record.test(read(line.nextElementSibling).trim());
  function inFlatRecord(el) {
    const line = el.closest('div,p');
    if (!line || !record.test(read(line).trim())) return false;
    for (let previous = line.previousElementSibling; previous; previous = previous.previousElementSibling) {
      if (remaining-- <= 0) break;
      if (flatBoundary(previous)) return true;
      if (!record.test(read(previous).trim())) break;
    }
    return false;
  }
  function firstDetail(node) {
    if (boundaries.has(node)) return boundaries.get(node);
    let boundary = node.matches(rowSelector) && isDetail(node) ? node : null;
    if (!boundary) for (const r of node.querySelectorAll(rowSelector)) {
      if (remaining-- <= 0) break;
      if (isDetail(r)) { boundary = r; break; }
    }
    // Some rendered reports print the caption and first record as sibling
    // lines. Require both before treating the caption as a grid boundary.
    if (!boundary && !node.closest(tableSelector)) {
      if (flatBoundary(node)) boundary = node;
      else for (const child of node.children) {
        if (remaining-- <= 0) break;
        if (flatBoundary(child)) { boundary = child; break; }
      }
    }
    boundaries.set(node, boundary);
    return boundary;
  }
  const repeatingTables = new WeakMap(), addedTables = new WeakSet();
  const headerRowsByTable = new Map();
  // Captions may describe the entire table row group. Every printed page
  // still supplies its own parameters and identifiable body or summary.
  function repeatedTable(table) {
    if (repeatingTables.has(table)) return repeatingTables.get(table);
    const result = table.rows ? partitionTable(table) : null;
    repeatingTables.set(table, result);
    return result;
  }
  function partitionTable(table) {
    const firstGrid = firstDetail(table);
    if (!firstGrid || firstGrid.closest(tableSelector) !== table) return null;
    const matchedRows = headerRowsByTable.get(table) ?? new Set();
    const leadingHeading = row => headingStart.test(read(visibleCells(row)[0]).trim());
    let late = [...matchedRows].find(row => precedes(firstGrid, row) && (isPageBanner(row) || leadingHeading(row)));
    for (const cell of table.querySelectorAll('tr > :only-child,td[colspan],th[colspan],[aria-colspan]')) {
      if (remaining-- <= 0) return null;
      const row = cell.parentElement;
      if (row?.closest(tableSelector) !== table || !precedes(firstGrid, row)) continue;
      if (!late && isPageBanner(row)) late = row;
    }
    if (!late) return null;

    const pages = [], headers = new Map(), footer = [];
    let rows = [], captions = null, lastBodyGroup = null, localCaptions = false, body = false, banner = null, external = '';
    const addPage = (rows, banner, external = '') => {
      const scope = limitScope([external, ...rows.map(headerText)].filter(Boolean).join('\n'));
      const matched = rows.find(row => matchedRows.has(row));
      pages.push({ own: limit(read(matched ?? banner) || external), parent: useParent ? limit(scope) : null, scope, matched });
      for (const row of rows) headers.set(row, pages.length - 1);
    };
    const finish = () => {
      if (!(banner || external) || !(body || localCaptions)) return false;
      addPage(rows, banner, external);
      return true;
    };
    function bodyRow(row, cells, labels) {
      if (!captions) return false;
      if (cells.length <= 2 && bodySummary.test(labels.join(' ')) &&
          (row.cells.length === 1 || [...row.cells].reduce((n,c) => n + c.colSpan, 0) >= captions.length)) return true;
      if (row.cells.length !== captions.length) return false;
      if (isRecord(cells, read(row), labels[0])) return true;
      const values = [...row.cells].map(cellKey);
      if (captions.some((c, i) => idColumn.test(c) && idValue.test(values[i]))) return true;
      return captions.some((c, i) => /^(?:patient|client) name$/.test(c) && record.test(values[i])) &&
        captions.some((c, i) => /\bdate\b/.test(c) && dateLike.test(values[i]));
    }
    for (const row of table.rows) {
      if (remaining-- <= 0) return { late };
      if (!row.getClientRects().length) continue;
      const cells = visibleCells(row), labels = cells.map(cellKey);
      if (!labels.length) continue;
      // A declared table footer can repeat the parameters for the last
      // page. Check those rows as their own scope and require no detail.
      if (row.parentElement === table.tFoot) {
        footer.push(row);
        continue;
      }
      const evidence = bodyRow(row, cells, labels);
      const pageBanner = !evidence && isPageBanner(row, cells);
      if ((body || localCaptions) && pageBanner) {
        if (!finish()) return { late };
        rows = [];
        localCaptions = false;
        body = false;
        banner = null;
        external = '';
      }
      if (evidence) {
        if (!body && !localCaptions && row.parentElement !== lastBodyGroup) return { late };
        body = true;
        lastBodyGroup = row.parentElement;
        continue;
      }
      if (body) {
        if (matchedRows.has(row) && leadingHeading(row)) return { late: row };
        continue;
      }
      if (row.querySelector(tableSelector)) return { late };
      if (isDetail(row)) {
        const captionRow = labels.length > 1 && labels.every(label => isColumn(label) || caption.test(label)) &&
          (labels.some(isColumn) || notesGrid(labels) || cells.every(c => c.matches('th,[role=columnheader]')));
        if (!captionRow || captions && (labels.length !== captions.length || labels.some((label, i) => label !== captions[i]))) return { late };
        if (!banner && !captions) {
          const previous = table.previousElementSibling;
          external = previous?.matches(headerSelector) && !firstDetail(previous) ? read(previous) : adjacent(table, '', true);
          if (!anchor.test(external)) return { late };
        }
        captions = labels;
        localCaptions = true;
      } else {
        if (pageBanner) banner ??= row;
        rows.push(row);
      }
    }
    if (!finish()) return { late };
    const footerHeading = footer.find(row => matchedRows.has(row));
    if (footerHeading) {
      if (footer.some(row => isDetail(row) || row.querySelector(tableSelector))) return { late };
      addPage(footer, footerHeading);
    }
    return pages.length > 1 ? { pages, headers } : null;
  }
  // Unmarked layout blocks can share a header until a real grid or a marked
  // page delimits the flow. A split parameter can use only that local run.
  function adjacent(el, text, back = false) {
    const step = back ? 'previousElementSibling' : 'nextElementSibling';
    for (let n = el[step]; n && text.length <= maxScope; n = n[step]) {
      if (remaining-- <= 0) break;
      if (!n.getClientRects().length) continue;
      if (n.matches(pageSelector) || declared.has(n)) break;
      const boundary = firstDetail(n);
      if (boundary && back) break;
      const chunk = boundary ? (boundary === n ? '' : before(n, boundary)) : read(n);
      const numbered = pageNumber.test(chunk);
      if ((numbered && (back || anchor.test(chunk))) || (n.matches(headerSelector) && anchor.test(chunk))) break;
      if (chunk.trim()) text = back ? chunk + '\n' + text : text + '\n' + chunk;
      if (boundary || numbered) break;
    }
    return text;
  }
  function logicalHost(el, row, preferDeclared = true) {
    const table = row?.closest(tableSelector);
    const group = pageGroup(table, row);
    if (group) return { host: group, flow: false };
    if (preferDeclared) {
      for (let node = el.closest(pageCandidates); node; node = node.parentElement?.closest(pageCandidates)) {
        if (declared.has(node)) return { host: node, flow: declared.get(node) };
      }
    }
    const header = el.closest(headerSelector), page = el.closest(pageSelector);
    if (header && page &&
      (header.contains(page) && (page.matches(numberedPageSelector) || pageNumber.test(read(page))) ||
        page.contains(header) && page.querySelectorAll(headerSelector).length === 1)) return { host: page, flow: false };
    if (header) return { host: header, flow: true };
    if (page) return { host: page, flow: false };
    // Start at the entire layout table when present. A table that contains
    // its own grid already provides a structural limit for this page.
    let host = table ?? row ?? el;
    if (firstDetail(host) || pageNumber.test(read(host))) return { host, flow: false };
    while (host.parentElement && host.parentElement !== document.body) {
      if (remaining-- <= 0) break;
      const parent = host.parentElement;
      if (firstDetail(parent)) break;
      if (pageNumber.test(read(parent))) break;
      host = parent;
    }
    return { host, flow: true };
  }
  let examined = 0, ambiguous = null;
  const declared = new Map();
  // Read declared pages even when they have no match for the primary label.
  // A numbered semantic header can own its surrounding region and siblings.
  for (const node of document.querySelectorAll(pageCandidates)) {
    if (remaining-- <= 0) break;
    if (!node.getClientRects().length || getComputedStyle(node).visibility !== 'visible' ||
      node.closest('nav,[role=navigation]')) continue;
    if (node.matches(numberedPageSelector)) {
      declared.set(node, false);
    } else if (!node.closest(numberedPageSelector)) {
      const banner = node.matches(headerSelector);
      if (!banner && (node.querySelector(pageSelector) || node.querySelectorAll(headerSelector).length > 1)) continue;
      const boundary = firstDetail(node);
      const scope = limitScope(boundary ? before(node, boundary) : read(node));
      const tail = !banner && boundary ? node.lastElementChild : null;
      const numberedFooter = tail?.getClientRects().length && getComputedStyle(tail).visibility === 'visible' &&
        precedes(boundary, tail) && !tail.matches(tableSelector) &&
        !tail.querySelector(rowSelector) && pageNumber.test(limitScope(read(tail)));
      if (!pageNumber.test(scope) && !numberedFooter) continue;
      const host = banner ? logicalHost(node, null, false).host : node;
      declared.set(host, host === node && banner ? 'forward' : false);
    }
    if (declared.size > maxHeadings) return { count, examined: 0, limited: true, matches: [] };
  }
  function scopeFor(host, flow) {
    if (hosts.has(host)) return hosts.get(host);
    const boundary = firstDetail(host);
    let scope = boundary ? before(host, boundary) : read(host);
    if (flow === true) scope = adjacent(host, scope, true);
    if (flow && !boundary) scope = adjacent(host, scope);
    const entry = { boundary, scope: limitScope(scope) };
    hosts.set(host, entry);
    return entry;
  }
  function addScope(match) {
    const { scope } = match;
    if (scopes.has(scope)) return;
    const pages = new Set([...scope.matchAll(pageMarkers)].map(m => Number(m[1] ?? m[2])));
    if (pages.size > 1) ambiguous ??= match;
    scopes.set(scope, match);
  }
  for (const el of elements) {
    const row = el.closest(rowSelector), table = row?.closest(tableSelector);
    if (!table || parameters.has(table) || !(anchor.test(read(el)) || field.test(read(el)))) continue;
    if (!headerRowsByTable.has(table)) headerRowsByTable.set(table, new Set());
    headerRowsByTable.get(table).add(row);
  }
  for (const el of primary) {
    const own = limit(read(el)), row = el.closest(rowSelector);
    if (!row && inFlatRecord(el)) { examined++; continue; }
    const table = row?.closest(tableSelector);
    const repeat = table && !pageGroup(table, row) ? repeatedTable(table) : null;
    if (repeat?.pages) {
      // The first page still uses the enclosing scope so sibling
      // parameters outside the table are checked as before.
      const first = repeat.pages[0].matched ? 1 : 0;
      if (!addedTables.has(table)) {
        repeat.pages.slice(first).forEach(addScope);
        addedTables.add(table);
      }
      if (repeat.headers.get(row) >= first) { examined++; continue; }
    } else if (repeat?.late && !ambiguous) {
      const scope = limitScope(read(repeat.late));
      ambiguous = { own: limit(scope), parent: null, scope };
    }
    const { host, flow } = logicalHost(el, row);
    if (remaining <= 0) return { count, examined, limited: true, ambiguous, matches: [...scopes.values()] };
    const { boundary, scope } = scopeFor(host, flow);
    if (remaining < 0) return { count, examined, limited: true, ambiguous, matches: [...scopes.values()] };
    examined++;
    if (boundary && (boundary.contains(el) || precedes(boundary, el))) {
      // A banner after the detail boundary might introduce a page inside
      // this same grid. Require a separable header scope for that layout.
      if (repeat?.headers?.get(row) === 0) ambiguous ??= repeat.pages[0];
      else if (!ambiguous && row && row.closest(tableSelector) === boundary.closest(tableSelector) && !row.closest(footerSelector) &&
        (isPageBanner(row) || isPageBanner(row.previousElementSibling) ||
        visibleCells(row).length === 1 && anchor.test(own)))
        ambiguous = { own, scope: limit(read(row)), parent: useParent ? limit(read(el.parentElement)) : null };
      else if (!row && !boundary.contains(el)) {
        const local = limitScope(adjacent(el, read(el)));
        addScope({ own, parent: useParent ? limit(local) : null, scope: local });
      }
      continue;
    }
    if (!scopes.has(scope)) addScope({ own, parent: useParent ? limit(scope) : null, scope });
  }
  for (const [host, flow] of declared) {
    if (remaining <= 0) return { count, examined, limited: true, ambiguous, matches: [...scopes.values()] };
    const { scope, boundary } = scopeFor(host, flow);
    const lines = scope.split(/\r?\n/).map(line =>
      line.trim().replace(/\s*page\s+\d+(?:\s+of\s+\d+)?\s*$/i, '').trim()).filter(Boolean);
    const neutral = lines.every(text => pageNumber.test(text) || titles.includes(text.toLowerCase()) || bodySummary.test(text));
    if (neutral && (host.matches(headerSelector) ? !boundary && pageNumber.test(scope) :
      !host.querySelector(headerSelector) && (boundary || lines.some(text => bodySummary.test(text))))) continue;
    if (!scopes.has(scope)) addScope({ own: limit(scope), parent: useParent ? limit(scope) : null, scope });
  }
  const addSupplement = (raw, scope = raw) => {
    scope = limitScope(scope);
    if ((!scopes.has(scope) || completeInterval.test(scope)) && !additions.has(scope))
      additions.set(scope, { own: limit(raw), parent: null, scope });
  };
  const unresolved = raw => { ambiguous ??= { own: limit(raw), parent: null, scope: limitScope(raw) }; };
  const fieldLabel = raw => raw.trim().replace(/\s*[:=]\s*$/, '').replace(/\s+/g, ' ');
  const readonlyField = 'input[readonly]:not([type=hidden])';
  const inputValue = input => input.type === 'date' ? input.value.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3/$1') : input.value;
  // A parameter table has its own schema, including empty cells. A regular
  // detail table with the same column names stays in the record flow.
  if (parameters.size) {
    const parameterField = new RegExp(parameterFields, 'iu');
    const ancillaryField = /^(?:program(?:s|\(s\))?|note status|sort by)$/i;
    const displayOption = /^(?:include|show|display)\s+(?:drafts?|totals?|page numbers?|column (?:labels|headers))$/i;
    const knownField = name => parameterField.test(name) || ancillaryField.test(name) || displayOption.test(name);
    for (const [table, region] of parameters) {
      const outerRow = table.parentElement?.closest(rowSelector);
      const outerCells = outerRow ? visibleCells(outerRow) : [];
      if (outerRow && !table.closest(footerSelector) && isRecord(outerCells, read(outerRow), cellKey(outerCells[0]))) continue;
      const allRows = rowsOf(table);
      if (allRows.length > remaining) { remaining = -1; break; }
      remaining -= allRows.length;
      const rowCells = new Map(allRows.map(row => [row, cellsOf(row)]));
      const cells = row => rowCells.get(row);
      const rows = allRows.filter(row => printed(row) || cells(row).some(printed));
      const declaredRows = table.getAttribute('aria-rowcount'), declaredColumns = table.getAttribute('aria-colcount');
      if ((declaredRows !== null && Number(declaredRows) !== rows.length) ||
          table.hasAttribute('aria-owns') || rows.some((row, index) => row.hasAttribute('aria-owns') ||
            row.hasAttribute('aria-rowindex') && Number(row.getAttribute('aria-rowindex')) !== index + 1)) {
        unresolved(read(table));
        continue;
      }
      const wholeCell = cell => printed(cell) && colSpan(cell) === 1 && rowSpan(cell) === 1 && !cell.querySelector(tableSelector);
      const labelsOf = row => cells(row).map(cell => fieldLabel(read(cell)));
      const isColumnLabel = cell => cell.matches('td,th:not([scope=row],[scope=rowgroup]),[role=columnheader]');
      const fromTo = names => names.length === 2 && names[0].toLowerCase() === 'from' && names[1].toLowerCase() === 'to';
      const first = rows[0] ? cells(rows[0]) : [];
      if (first.length === 1 && printed(first[0]) && rowSpan(first[0]) === 1 && colSpan(first[0]) > 1 &&
          (/^dates$/i.test(read(first[0]).trim()) || parameterTableLabel.test(read(first[0]))) &&
          rows[1] && cells(rows[1]).length === colSpan(first[0])) rows.shift();
      const associations = value => [...new Set(['headers', 'aria-labelledby'].flatMap(attribute => references(value, attribute)))]
        .filter(label => !label || label !== value && knownField(fieldLabel(read(label))));
      const columnIndex = (cell, position) => cell.hasAttribute('aria-colindex') ? Number(cell.getAttribute('aria-colindex')) : position + 1;
      const columnMap = group => new Map(group.map((cell, index) => [columnIndex(cell, index), cell]));
      const align = (labels, values) => {
        if (labels.length !== values.length) return [];
        const headers = columnMap(labels), data = columnMap(values);
        if (headers.size !== labels.length || data.size !== values.length ||
            [...headers.keys()].some(index => !Number.isSafeInteger(index) || index < 1 || index > labels.length || !data.has(index))) return [];
        return [...headers.keys()].map(index => data.get(index));
      };
      const bind = (labels, values) => {
        if (!labels.length || labels.length !== values.length || !labels.every(printed) || !values.every(wholeCell)) return false;
        const names = labels.map(cell => fieldLabel(read(cell)));
        if (fromTo(names))
          names.splice(0, 2, 'Start Date', 'End Date');
        if (names.some(name => !knownField(name))) return false;
        for (const [i, name] of names.entries()) {
          const value = values[i];
          if (associations(value).some(label => label !== labels[i])) return false;
          const inputs = [...value.querySelectorAll('input')].filter(printed);
          const text = read(value).trim();
          if (inputs.length > 1 || inputs.length && (text || !inputs[0].matches(readonlyField))) return false;
          const selected = inputs.length ? inputValue(inputs[0]) : text;
          if (displayOption.test(name) && !/^(?:yes|no|true|false|on|off)$/i.test(selected)) return false;
          if (parameterField.test(name)) addSupplement(name + ': ' + selected);
          else if (dateLike.test(selected) || patient?.test(selected)) return false;
        }
        return true;
      };
      const columns = rows.length > 1 && cells(rows[0]).length > 0 && cells(rows[0]).every(isColumnLabel) &&
        (labelsOf(rows[0]).every(knownField) || fromTo(labelsOf(rows[0])));
      if (declaredColumns !== null && rows.some(row => cells(row).length !== Number(declaredColumns))) {
        unresolved(read(table));
        continue;
      }
      const complete = columns ? cells(rows[0]).every(wholeCell) &&
        rows.slice(1).every(row => cells(row).every(cell => cell.matches(valueCell)) &&
          bind(cells(rows[0]), align(cells(rows[0]), cells(row)))) : rows.length > 0 && rows.every(row => {
        const rowCells = cells(row), [label, value] = rowCells;
        if (rowCells.length === 2 && label.matches('td,th,[role=rowheader]') && wholeCell(label) && value.matches(valueCell) &&
            knownField(fieldLabel(read(label)))) return bind([label], [value]);
        return rowCells.length > 0 && rowCells.every(value => {
          const [label, ...extra] = associations(value);
          return value.matches(valueCell) && label && !extra.length &&
            (region.contains(label) || label.parentElement === table.parentElement) && bind([label], [value]);
        });
      });
      if (!complete) unresolved(read(table));
    }
  }
  // A spanning total labels the immediately preceding detail records only
  // after its identifier and count agree with the grid.
  const patientGroupTotal = (row, boundary) => {
    const total = /^patid\s*:?\s*(\d+)\s+(?:records|total)\s*:\s*(\d{1,7})$/i.exec(read(row).trim());
    if (reportId !== 'county-aid-code' || !total || Number(total[2]) === 0) return false;
    const [cell] = visibleCells(row), columns = visibleCells(boundary);
    const id = columns.findIndex(c => cellKey(c) === 'patid-ep');
    if (id < 0 || cell.colSpan !== columns.length) return false;
    let count = 0;
    for (let previous = row.previousElementSibling; previous && previous !== boundary; previous = previous.previousElementSibling) {
      if (remaining-- <= 0) return false;
      const cells = visibleCells(previous);
      const patientId = cells.length === columns.length && /^(\d+)-\d+$/.exec(cellKey(cells[id]))?.[1];
      if (patientId !== total[1]) break;
      count++;
    }
    return count === Number(total[2]);
  };
  const censusWeekTotal = (row, boundary) => {
    if (reportId !== 'census') return false;
    const [cell] = visibleCells(row), columns = visibleCells(boundary);
    if (cell?.colSpan !== columns.length || !columns.some(c => cellKey(c) === 'site admission date')) return false;
    const summary = /^week\s+(.+?)\s*:\s*(\d{1,7})$/i.exec(read(row).trim());
    if (!summary || !weekInterval.test(summary[1]) || Number(summary[2]) === 0) return false;
    let count = 0;
    for (let previous = row.previousElementSibling; previous && previous !== boundary; previous = previous.previousElementSibling) {
      if (remaining-- <= 0) return false;
      const cells = visibleCells(previous);
      if (cells.length !== columns.length || !isRecord(cells, read(previous), cellKey(cells[0]))) break;
      count++;
    }
    return count === Number(summary[2]);
  };
  const pairedRows = new WeakSet();
  // Independent fields can corroborate or contradict a verified header.
  // A detail cell, or a comment before more rows in its grid, supplies neither.
  for (const el of elements) {
    if (remaining-- <= 0) break;
    if (inParameters(el)) continue;
    let raw = read(el).trim();
    const row = el.closest(rowSelector);
    const semanticFooter = el.matches(footerSelector);
    const definition = el.matches('dt');
    const input = el.matches(readonlyField);
    const bare = dateTerm?.test(raw) || patientTerm?.test(raw);
    if (!row && (semanticFooter || el.querySelector(rowSelector))) {
      const boundary = firstDetail(el);
      if (boundary) raw = before(el, boundary).trim();
    }
    if (!(semanticFooter || definition || input || bare || field.test(raw) || patient?.test(raw) || extraInterval.test(raw) || completeInterval.test(raw)) ||
      el.closest('nav,[role=navigation]') || !row && inFlatRecord(el)) continue;
    const table = row?.closest(tableSelector);
    const footer = el.closest(footerSelector);
    const boundary = table && firstDetail(table);
    if (row && boundary && (boundary === row || precedes(boundary, row)) && !footer && !isPageBanner(row)) {
      if (visibleCells(row).length !== 1) continue;
      if (patientGroupTotal(row, boundary) || censusWeekTotal(row, boundary)) continue;
      let followedByDetail = false;
      for (let next = row.nextElementSibling; next; next = next.nextElementSibling) {
        if (remaining-- <= 0) break;
        if (isPageBanner(next)) break;
        if (isDetail(next)) { followedByDetail = true; break; }
      }
      if (followedByDetail) continue;
    }
    if (input) {
      const adjacent = el.previousElementSibling;
      const labels = [...el.labels, ...(printed(adjacent) ? [adjacent] : [])].filter(printed).map(label => read(label).trim());
      const names = new Set(labels.filter(label => dateTerm?.test(label) || patientTerm?.test(label)).map(label => fieldLabel(label).toLowerCase()));
      if (names.size > 1) unresolved(labels.join('\n'));
      else if (names.size) addSupplement([...names][0] + ': ' + inputValue(el));
      continue;
    }
    if (definition) {
      const value = el.nextElementSibling;
      if (!value?.matches('dd') || !printed(value) || value.querySelector(tableSelector) ||
          value.nextElementSibling?.matches('dd') && printed(value.nextElementSibling)) unresolved(raw);
      else addSupplement(fieldLabel(raw) + ': ' + read(value).trim());
      continue;
    }
    if (bare) {
      const cell = row && el.closest(cellSelector);
      const label = cell || el;
      const value = label.nextElementSibling;
      if (row && row.children.length > 2) {
        if (pairedRows.has(row)) continue;
        const cells = visibleCells(row);
        if (cells.length === row.children.length && cells.length % 2 === 0 &&
          cells.every((label, i) => i % 2 !== 0 || pairCells([label, cells[i + 1]]))) {
          pairedRows.add(row);
          for (let i = 0; i < cells.length; i += 2) addSupplement(fieldLabel(read(cells[i])) + ': ' + read(cells[i + 1]).trim());
          continue;
        }
      }
      if (printed(value) && !value.querySelector(rowSelector) && raw === read(label).trim() &&
          (row ? row.children.length === 2 && cell === row.firstElementChild && pairCells([cell, value]) :
            !value.matches(tableSelector + ',' + pageSelector + ',' + headerSelector + ',' + footerSelector) &&
            splitField(raw, read(value).trim()))) {
        addSupplement(fieldLabel(raw) + ': ' + read(value).trim());
        continue;
      }
      else if (!row && value?.matches('br') && label === label.parentElement.firstElementChild && !value.nextElementSibling) {
        const parentLines = read(label.parentElement).trim().split(/\r?\n/);
        if (parentLines.length === 2 && parentLines[0].trim() === raw && splitField(raw, parentLines[1].trim()))
          addSupplement(fieldLabel(raw) + ': ' + parentLines[1].trim());
      }
      if (!field.test(raw) && !patient?.test(raw)) continue;
    }
    const next = !row && !dateLike.test(raw) && el.nextElementSibling;
    const scope = limitScope(row ? headerText(row) : next && /^\s*\d/.test(read(next)) ? raw + ' ' + read(next) : raw);
    if (!row && !dateLike.test(scope) && !patient?.test(scope) && anchor.test(raw)) continue;
    addSupplement(raw, scope);
  }
  if (remaining < 0) return { count, examined, limited: true, ambiguous, matches: [...scopes.values()] };
  return { count, examined, limited: false, ambiguous, matches: [...scopes.values()], additions: [...additions.values()] };
}

async function viewerTextHeaders(all, useParent) {
  const count = await all.count(), scopes = new Map();
  if (count > MAX_VIEWER_HEADINGS) return { count, examined: 0, limited: true, matches: [] };
  for (let i = 0; i < count; i++) {
    const el = all.nth(i);
    const own = await el.innerText({ timeout: 5000 });
    const parent = useParent ? await el.locator('..').innerText({ timeout: 5000 }) : null;
    const scope = parent ?? own;
    if (!scopes.has(scope)) scopes.set(scope, { own, parent, scope });
  }
  return { count, examined: count, limited: false, matches: [...scopes.values()] };
}

// Read the opened report iframe. Return the verdict and masked diagnostic.
export async function readCatalogHeader(content, spec, v, { emptyText = 'No Data Found for Selected Parameters', timeout = 30000 } = {}) {
  const heading = viewerHeading(spec), useParent = viewerParent(spec);
  const found = content.getByText(new RegExp(heading, 'i'));
  const all = typeof found.filter === 'function' ? found.filter({ visible: true }) : found;
  const checkPatientScope = hasCatalogPatientScope(spec.id);
  const checkCatalogScope = checkPatientScope || hasCatalogPeriodScope(spec.id);
  const inspectParameters = checkCatalogScope || spec.id === 'census';
  const structural = typeof all.evaluateAll === 'function';
  const expandedScan = structural && typeof all.or === 'function';
  const alternate = checkPatientScope ? /\b(?:reporting\s+period|from)\s*:/i : /\breporting\s+period\s*:/i;
  const ready = expandedScan ?
    all.or(content.locator(viewerPageSelector + ',' + viewerBannerSelector + ',section,article,[role=region]')
      .getByText(alternate).filter({ visible: true })) : all;
  await ready.first().waitFor({ state: 'visible', timeout });
  const pairPattern = viewerPairLabel.source + (checkPatientScope ? '|^(?:' +
    [...catalogPatientLabels, ...supplementalPatientLabels(spec)].map(literal).join('|') +
    ')\\s*:?$|' + patientReportMetadataField.source : '');
  const patientLabels = checkPatientScope ? [...catalogPatientLabels, ...supplementalPatientLabels(spec)].map(literal).join('|') +
    '|' + unprovedPatientName : null;
  const patientField = patientLabels && new RegExp('^(?:' + patientLabels + ')(?:\\s*(?:#\\s*)?[:=]|\\s+(?=\\d))|' +
    [viewerSelectedValue, viewerPatientScope].map(pattern => pattern.source).join('|'), 'iu');
  const patientTerm = patientLabels && new RegExp('^(?:' + patientLabels + ')\\s*[:=]?$', 'i');
  const splitPatientTerm = checkPatientScope && new RegExp('^(?:' +
    [...catalogPatientLabels.map(literal), unprovedPatientName, viewerSelectedPatient.source].join('|') + ')\\s*[:=]?$', 'i');
  const dateField = inspectParameters ? new RegExp([viewerAuxDate, viewerPeriodAlias, viewerShortBound, viewerEndExtension, viewerBoundComparison,
    new RegExp('^\\s*' + viewerMonthLabel.source + '\\b', 'i')].map(pattern => pattern.source).join('|'), 'iu') : viewerAuxDate;
  const completeInterval = new RegExp(viewerCompleteInterval.source + '|' + viewerBetween.source, 'iu');
  const dom = { useParent, columns: [...columnLabels(spec)], titles: [spec.form, spec.title, ...(spec.csv_titles ?? [])].filter(Boolean).map(key),
    columnPattern: viewerColumn.source, flatColumnPattern: viewerFlatColumns.source, captionPattern: catalogColumnCaption.source, pairPattern,
    supplementalPairPattern: checkPatientScope ? supplementalPatientPair(spec).source : null, datePattern: viewerDates.source,
    fieldPattern: dateField.source, patientPattern: patientField?.source, recordPattern: viewerRecord.source, heading,
    dateTermPattern: inspectParameters ? viewerAuxDateLabel.source : null, patientTermPattern: splitPatientTerm?.source,
    extraIntervalPattern: viewerScopeTail.source, completeIntervalPattern: completeInterval.source,
    dateFragment: DATE_LIKE.source, intervalSeparator: viewerIntervalSeparator, printPattern: viewerPrint.source,
    numberedPageSelector: viewerPageSelector, headerSelector: viewerBannerSelector, footerSelector: viewerFooterSelector,
    parameterCaption: inspectParameters ? viewerParameterCaption.source : null,
    parameterHeading: viewerParameterHeading, parameterRegion: viewerParameterRegion, tableSelector: viewerTableSelector,
    parameterFields: '^(?:' + [...parameterLabels(spec).map(literal), dateLabel, viewerPeriodField.source, viewerPeriodWords.source, viewerBoundLabel.source, viewerMonthLabel.source,
      ...(patientLabels ? [unprovedPatientName, viewerSelectedPatient.source] : [])].join('|') + ')$',
    reportId: spec.id, maxText: MAX_TEXT, maxScope: VIEWER_DOM_TEXT,
    maxHeadings: MAX_VIEWER_HEADINGS, maxRows: MAX_VIEWER_ROWS };
  let scopeNodes = all;
  if (expandedScan) {
    for (const pattern of [viewerScopeTail, completeInterval, dateField, patientField, inspectParameters && viewerAuxDateLabel, splitPatientTerm].filter(Boolean))
      scopeNodes = scopeNodes.or(content.getByText(pattern).filter({ visible: true }));
    scopeNodes = scopeNodes.or(content.locator('dt:visible').filter({ hasText: viewerAuxDateLabel }));
    if (patientTerm) scopeNodes = scopeNodes.or(content.locator('dt:visible').filter({ hasText: patientTerm }));
    if (inspectParameters) {
      const tables = ':is(' + viewerTableSelector + ')', regions = ':is(' + viewerParameterRegion + ')';
      scopeNodes = scopeNodes.or(content.locator('caption:visible').filter({ hasText: viewerParameterCaption }).locator('..'));
      for (const role of ['table', 'grid']) scopeNodes = scopeNodes.or(
        content.getByRole(role, { name: viewerParameterCaption }).and(content.locator(tables + ':visible')));
      scopeNodes = scopeNodes.or(content.locator(tables + ':is([aria-labelledby],[aria-label],[title]):visible'));
      scopeNodes = scopeNodes.or(content.locator(regions + ':is([aria-labelledby],[aria-label],fieldset):visible'));
      scopeNodes = scopeNodes.or(content.locator(':is(' + viewerParameterHeading + '):visible').filter({ hasText: viewerParameterCaption }));
      scopeNodes = scopeNodes.or(content.locator(':is(tr,[role=row]):visible').filter({ hasText: viewerParameterCaption })
        .locator('xpath=ancestor::*[self::table or @role="table" or @role="grid"][1]'));
      scopeNodes = scopeNodes.or(content.locator('input[readonly]:visible:not([type=hidden])'));
      scopeNodes = scopeNodes.or(content.locator(viewerFooterSelector).locator(tables + ':visible'));
    }
    scopeNodes = scopeNodes.or(content.locator(viewerFooterSelector).filter({ visible: true }));
  }
  const scan = structural ? await scopeNodes.evaluateAll(viewerDomHeaders, dom) : await viewerTextHeaders(all, useParent);
  const { count, examined, limited, ambiguous, matches, additions = [] } = scan;
  const empty = await content.getByText(emptyText, { exact: true }).count() > 0;
  const checked = [...matches.map(m => headerChecks(m.scope, v, spec, structural)),
    ...additions.map(m => supplementalHeaderChecks(m.scope, v, spec, checkPatientScope))];
  const evidence = [...matches, ...additions];
  const selectorConflict = checkPatientScope ? checked.findIndex(c => c.patient_selector === 'conflict') : -1;
  const mismatch = selectorConflict >= 0 ? selectorConflict : checked.findIndex(c => !c.ok);
  const complete = !limited && !ambiguous && examined === count;
  const representative = mismatch < 0 ? 0 : mismatch;
  const { ok: verified, ...checks } = checked[representative] ?? headerChecks('', v, spec);
  const patient_selector = checkPatientScope ? (selectorConflict >= 0 ? 'conflict' :
    complete && matches.length > 0 && checked.slice(0, matches.length).every(c => c.patient_selector === 'all') ? 'all' : 'omitted') : undefined;
  if (checkPatientScope) checks.patient_selector = patient_selector;
  const ok = complete && verified && matches.length > 0;
  const samples = mismatch > 0 ? [evidence[mismatch], ...evidence.slice(0, mismatch), ...evidence.slice(mismatch + 1)] : evidence;
  const text = ambiguous?.scope ?? evidence[representative]?.scope ?? '';
  return { ok, empty, text, characters: text.length, ...(checkPatientScope && { patient_selector }),
    ...(ok && checkCatalogScope && expandedScan && { catalog_scope_regions_checked: true,
      catalog_scope_regions_revision: CATALOG_SCOPE_REGIONS_REVISION }), diagnostic: ok ? null :
    { ...headerDiagnostic({ spec, count, matches: (ambiguous ? [ambiguous, ...samples] : samples).slice(0, MAX_MATCHES), empty, checks, scan }),
      summary: { complete, verified: !!verified, matched: matches.length, additions: additions.length, mismatch, limited: !!limited, ambiguous: !!ambiguous,
        elements: checked.slice(0, 8).map(c => ({ ok: !!c.ok, ...(c.why ?? {}) })) } } };
}

// The value of a form control left at its PCNX default (spec.default_controls), as form vocabulary or withheld. Read before Process.
export const vocabularyLabel = s => typeof s === 'string' && (s === '' || /^[A-Za-z][A-Za-z &\/()'._–-]{0,59}$/.test(s)) ? s : null;
export async function readControlDefaults(p, spec) {
  const out = {};
  for (const [key, label] of Object.entries(spec.default_controls || {})) {
    const name = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
    try {
      const dd = p.locator('.p-dropdown').filter({ has: p.getByRole('combobox', { name, includeHidden: true }) });
      const n = await dd.count();
      if (n === 1) { const t = (await dd.locator('.p-dropdown-label').first().innerText({ timeout: 3000 })).replace(/\s+/g, ' ').trim(); const l = vocabularyLabel(t); out[key] = l === null ? { state: 'withheld', kind: 'dropdown' } : { state: 'read', kind: 'dropdown', label: l }; continue; }
      const sel = p.locator('select').filter({ has: p.locator('option') }).and(p.getByRole('combobox', { name, includeHidden: true }).or(p.getByRole('listbox', { name, includeHidden: true })));
      const m = await sel.count();
      if (n === 0 && m === 1) { const t = await sel.evaluate(e => Array.from(e.selectedOptions).map(o => o.textContent.replace(/\s+/g, ' ').trim())); const ls = t.slice(0, 8).map(vocabularyLabel); out[key] = ls.some(l => l === null) ? { state: 'withheld', kind: 'select' } : { state: 'read', kind: 'select', label: ls.join(' | ') || '' }; continue; }
      out[key] = { state: n + m ? 'ambiguous' : 'not_found', count: Math.min(8, n + m) };
    } catch { out[key] = { state: 'unreadable' }; }
  }
  return out;
}
