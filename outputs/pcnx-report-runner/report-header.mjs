// Workstream J (Nov 12 2026): header verification and value-free header diagnostics for the catalog reports that opt in with
// spec.header_combine (problem-list-reminder, documents-in-draft). Every other report keeps report.mjs's single-element check.
//
// Why: the first live Problem List Reminder export (0.18.46) reached the viewer and failed REPORT_MISMATCH with a 100-character
// header and no M/D/YYYY date: .first() of the heading pattern (and its parent) was not the element holding the dates. Now:
//   - every element matching spec.heading (at most MAX_MATCHES) is read, with its parent when spec.header_parent, and the distinct
//     texts are combined before the check, so dates and basis may sit in different header lines;
//   - the check stays exact and only gets stricter: headerMatches (report.mjs) must pass on the combined text, dates are the same
//     M/D/YYYY form (the only form PCNX report headers are known to print in this codebase) but must also stand alone (no digit or
//     slash glued on either side), the start date (and the end date when the form has one) must be the requested ones, and a report
//     with spec.basis_header must show the basis as the labelled value (and must not also show the other basis that way);
//   - on failure the job's report_failure.header carries a structure-only description (headerDiagnostic / headerShape) so the
//     catalog entry can be fixed from one failed run without anyone looking at the PCNX window.
// Masking: letters become A, digits 9, other printable ASCII is kept, anything else is '?'. Only whole words from HEADER_WORDS (fixed
// report-parameter vocabulary, none of them a plausible personal name) survive, in our own spelling, and month names become
// {Month} (several are given names). A patient name, identifier or date of birth therefore cannot appear, whatever the layout.
import { headerMatches } from './report.mjs';
import { requiredColumns } from './catalog-plans-drafts.mjs';
import { catalogIdentifierColumn } from './csv.mjs';
import { isBlankProgramRequest } from './program-scope.mjs';

export const MAX_MATCHES = 8, MAX_TEXT = 4000, MAX_TEMPLATE = 120, MAX_LINES = 12, MAX_SHAPES = 8;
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
const dateParameter = /\b((?:(?:enter|data entry)\s+)?(?:start|begin|end)\s+date|date\s*range|provider\s+site\s+admission\s+dates)\s*:/gi;
const dateValue = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/;
const isRange = label => /range|admission/i.test(label);

// Only a date attached to a parameter label can contradict the requested window.
// The CSV's detail dates can legitimately extend beyond it (for example Census).
export function catalogDateParameters(text, spec, v) {
  const parameters = [...text.matchAll(dateParameter)];
  for (const [i, label] of parameters.entries()) {
    const value = text.slice(label.index + label[0].length, parameters[i + 1]?.index).trim().replace(/^from\s+/i, '');
    if(!value&&isRange(label[1])&&parameters[i+1])continue;
    const first = value.match(dateValue);
    if (!first) return false;
    const isEnd = /\bend\s+date$/i.test(label[1]);
    if (isoDate(first) !== (isEnd ? v.end_date : v.start_date) || isEnd && spec.end === null) return false;
    if (isRange(label[1]) && spec.end !== null) {
      const second = value.slice(first[0].length).replace(/^\s*(?:[-–—]|to\b|through\b|thru\b)?\s*/i, '').match(dateValue);
      if (!second || isoDate(second) !== v.end_date) return false;
    }
  }
  return !Object.entries(spec.basis_header ?? {}).some(([basis, rx]) => basis !== v.date_basis && new RegExp(rx, 'i').test(text));
}

export const catalogCsvParameters = csv => csv.rows.slice(0,csv.header<0?csv.rows.length:csv.header);

const normalize = s => s.replace(/\s+/g,' ').trim();
const columnLabels = spec => new Set([...(requiredColumns[spec.id] || []), ...(typeof spec.date_field === 'string' ?
  [spec.date_field] : Object.values(spec.date_field || {}))].map(s=>s.toLowerCase()));
export function catalogWorkbookParameters(sheets, spec){
  const marks=columnLabels(spec);
  return sheets.flatMap(rows=>{
    const cut=rows.findIndex(row=>row.some(cell=>catalogIdentifierColumn(cell,spec))||
      row.filter(cell=>marks.has(normalize(cell).toLowerCase())).length>=2);
    return cut<0?rows:rows.slice(0,cut);
  });
}

// A result may omit printed parameters only on paths that already allow it.
// An explicit contradiction fails regardless of how Process opened the viewer.
export function catalogParametersMatch(rows, spec, v, {provider, programs, defaults}, required=false) {
  const lines=rows.map(row=>row.flatMap(cell=>cell.split(/\r?\n/).map(normalize))),cells=lines.flat();
  const text=cells.join(' '), labels=[...text.matchAll(dateParameter)].map(m=>m[1]);
  if(!catalogDateParameters(text,spec,v)||required&&(!headerMatches(text,v)||
    !(labels.some(isRange)||labels.some(s=>/\b(?:start|begin) date$/i.test(s))&&(spec.end===null||labels.some(s=>/\bend date$/i.test(s))))))return false;
  const same=(a,b)=>a.localeCompare(b,'en',{sensitivity:'accent'})===0;
  const titles=spec.csv_titles??[spec.id==='census'?'Census Report':spec.form];
  if(required&&!cells.some(cell=>titles.some(title=>same(cell,title))))return false;
  const matches=(names,expected)=>{
    const found=lines.flatMap(line=>line.flatMap((cell,i)=>{
      const colon=cell.indexOf(':');
      if(colon>=0&&names.some(name=>same(cell.slice(0,colon).trim(),name)))return [cell.slice(colon+1).trim()||line[i+1]||''];
      return i+1<line.length&&names.some(name=>same(cell,name))?[line[i+1]]:[];
    }));
    return (!required||found.length>0)&&found.every(expected);
  };
  if(!matches(['Provider','Providers','Provider(s)'],value=>same(value,provider)))return false;
  const blankFilter=isBlankProgramRequest(v.report,v.programs)||spec.all_blank&&v.programs?.[0]==='ALL';
  if(spec.program&&!matches(['Program','Programs','Program(s)'],value=>{
    if(blankFilter)return !value||same(value,'Blank')||same(value,'All');
    if(v.programs?.[0]==='ALL'&&same(value,'All'))return true;
    const names=value.split(/[,;]/).map(s=>s.trim());
    return names.length===programs?.length&&programs.every(name=>names.some(s=>same(s,name)));
  }))return false;
  const choices=(spec.choices??[]).filter(([name])=>name!=='Submitted/Closed?');
  if(spec.reporting_criteria)choices.push(['Report Criteria',spec.reporting_criteria]);
  if(spec.status&&!matches(['Batch Status'],value=>same(value,spec.status)||spec.status==='Submitted'&&same(value,'Open')))return false;
  if(spec.date_bases&&!spec.basis_header&&!matches([spec.basis_label??'Date Selector'],value=>same(value,spec.date_bases[v.date_basis])))return false;
  for(const [key,label] of Object.entries(spec.default_controls??{})){
    if(defaults?.[key]?.state==='read')choices.push([label,defaults[key].label]);
    else if(required)return false;
  }
  return choices.every(([label,want])=>matches([label],value=>same(value,want)));
}
// The verdict on the combined header text and which part failed (booleans; null = not applicable to this report).
export function headerChecks(text, v, spec) {
  const t = String(text ?? '');
  const dates = [...t.matchAll(MDY)].map(isoDate);
  const start_date = dates.includes(v.start_date), end_date = spec.end === null ? null : dates.includes(v.end_date);
  let basis = null;
  if (spec.date_bases && v.date_basis) {
    const want = spec.basis_header?.[v.date_basis];
    if (want) basis = new RegExp(want, 'i').test(t) && !Object.entries(spec.basis_header).some(([k, rx]) => k !== v.date_basis && new RegExp(rx, 'i').test(t));
    else basis = t.replace(/\s+/g, ' ').includes(spec.date_bases[v.date_basis]);
  }
  const ok = start_date && end_date !== false && basis !== false && headerMatches(t, v) && catalogDateParameters(t, spec, v);
  return { ok, start_date, end_date, basis };
}
const block = (text, ownTemplate) => {
  const s = String(text ?? '').slice(0, MAX_TEXT);
  return { length: Math.min(1000000, String(text ?? '').length), ...(ownTemplate ? { template: maskTemplate(s) } : { lines: s.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, MAX_LINES).map(l => maskTemplate(l)) }), date_shapes: dateShapes(s) };
};
// Builds the raw (pre-sanitizer) diagnostic from texts this code already read.
export function headerDiagnostic({ spec, count, matches, empty, checks }) {
  const alts = headingAlternatives(spec.heading || '');
  return { matches: Math.min(1000, count), read: matches.length, no_data_marker: empty === true, parent_read: spec.header_parent === true, checks,
    elements: matches.slice(0, MAX_MATCHES).map(m => ({ alternatives: alts.map((a, i) => new RegExp(a, 'i').test(m.own) ? i : -1).filter(i => i >= 0), own: block(m.own, true), ...(m.parent !== null && m.parent !== undefined ? { parent: block(m.parent, false) } : {}) })) };
}
// Durable sanitizer (report-diagnostics.mjs reportFailure): fixed keys, bounded numbers, validated templates and shapes only.
export function headerShape(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return {};
  const n = (x, m) => Number.isSafeInteger(x) && x >= 0 ? Math.min(m, x) : 0, tri = x => x === true || x === false ? x : null;
  const tpl = x => validTemplate(x) ? x : '?', shapes = a => Array.isArray(a) ? a.slice(0, MAX_SHAPES).filter(validShape) : [];
  const blk = (b, own) => b && typeof b === 'object' ? { length: n(b.length, 1000000), ...(own ? { template: tpl(b.template) } : { lines: Array.isArray(b.lines) ? b.lines.slice(0, MAX_LINES).map(tpl) : [] }), date_shapes: shapes(b.date_shapes) } : null;
  const c = h.checks && typeof h.checks === 'object' ? h.checks : {};
  return { matches: n(h.matches, 1000), read: n(h.read, MAX_MATCHES), no_data_marker: h.no_data_marker === true, parent_read: h.parent_read === true,
    checks: { start_date: tri(c.start_date), end_date: tri(c.end_date), basis: tri(c.basis) },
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
// Reads the header region of the opened report viewer (content: the report iframe locator) and returns the verdict, the
// legacy log fields and the raw diagnostic. Throws only on a Playwright failure (the caller's existing timeout handling applies).
export async function readCatalogHeader(content, spec, v, { emptyText = 'No Data Found for Selected Parameters', timeout = 30000 } = {}) {
  const all = content.getByText(new RegExp(spec.heading, 'i'));
  await all.first().waitFor({ state: 'visible', timeout });
  const count = await all.count(), matches = [];
  for (let i = 0; i < Math.min(count, MAX_MATCHES); i++) {
    const el = all.nth(i);
    const own = await el.innerText({ timeout: 5000 });
    const parent = spec.header_parent ? await el.locator('..').innerText({ timeout: 5000 }) : null;
    matches.push({ own, parent });
  }
  const texts = [...new Set(matches.map(m => m.parent === null || m.parent === undefined ? String(m.own).slice(0, MAX_TEXT) : headerPart(m.parent, spec)))], text = texts.join('\n');
  const empty = await content.getByText(emptyText, { exact: true }).count() > 0;
  const checks = headerChecks(text, v, spec);
  return { ok: checks.ok, empty, text, characters: text.length, diagnostic: checks.ok ? null : headerDiagnostic({ spec, count, matches, empty, checks: { start_date: checks.start_date, end_date: checks.end_date, basis: checks.basis } }) };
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
