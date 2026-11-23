// Exact-phrase allowlists for read-only report discovery. Everything discovery returns from page text is one of the constants in
// this file: the page is only asked "which of these phrases do you contain" and answers with an index. A person's name, a selected
// value or any unexpected text therefore cannot appear in a result, whatever words it is made of.
//
// Labels come from the Sage-PCNX Guide to Reports parameter tables (and, for the two history reports, the connector catalog).
// Only case, a trailing ":", a trailing "*", a trailing "(Required)" / "(Optional)" / "(Conditionally Required)" and whitespace are
// tolerated.
// A group is one parameter: a display name, the label variants that mean it, and what discovery may do with a dropdown of that name:
//   'field'    a date or text control, not a list (never opened)
//   'never'    a list that can be huge or person-valued (check/EOB numbers, procedure codes, clients): never opened
//   'count'    a list that is opened only to count its options; no option text is returned
//   'provider' options may only be the agency name
//   'program'  options may only be the agency name or a site name from the connector's own program list
//   [..]       options may only be exactly these fixed choices
//   'vocabulary' (workstream J) a status-type list whose option labels are returned when they pass discovery.mjs VOCAB_LABEL
//              (a letter, then letters, spaces and & / ( ) ' . _ - only; no digits or commas; <= 60 chars; <= 20 labels)
import { provider, programs } from './report.mjs';

export const BUTTONS = ['Process', 'Submit', 'Export', 'Run', 'Search', 'Generate'];

const g = (name, policy, ...variants) => ({ name, policy, variants: [name, ...variants] });
// 0.18.1: the three agency groups share one union of label variants (the live CPR form's provider label matched none of the
// earlier ones). The 'provider' policy still allows only the agency name as an option, so a wider label set selects nothing new.
export const PROVIDER_LABELS = ['Provider', 'Provider(s)', 'Providers', 'Select Provider', 'Select Provider(s)', 'Select Providers', 'Select Providers(s)',
  'Service Provider', 'Service Provider(s)', 'Service Providers', 'Select Service Provider(s)', 'Agency', 'Select Agency']
  .flatMap(v => [v, `${v} [Leave Blank to Select All]`, `${v} [Leave blank for all]`]);
const agency = name => g(name, 'provider', ...PROVIDER_LABELS.filter(v => v !== name));
const PROVIDER = agency('Provider(s)'), SELECT_PROVIDER = agency('Select Provider(s)'), SERVICE_PROVIDER = agency('Service Provider(s)');
const SELECT_PROGRAM = g('Select Program(s)', 'program', 'Select Program(s) [Leave Blank to Select All]', 'Select Program', 'Select Programs');
const START = g('Start Date', 'field'), END = g('End Date', 'field'), BEGIN = g('Begin Date', 'field');

export const EXPECTED = {
  'batch-status': [PROVIDER, g('Batch Number', 'count', 'Batch')],
  // 0.18.2: the live form says "All or Date Range?" (the guide's "All of" is a typo); the group keeps the guide's name.
  'check-eft': [g('All of Date Range?', ['All', 'Date Range'], 'All or Date Range?', 'All or Date Range', 'All of Date Range'), BEGIN, END, PROVIDER, g('Check/EFT Number', 'never', 'Check Number', 'EFT Number')],
  'eob-summary': [BEGIN, END, SELECT_PROVIDER],
  'eob-remittance': [START, END, g('Program', 'program'), g('Please Select an EOB', 'never', 'EOB', 'Select an EOB')],
  'provider-services-summary': [g('Submitted/Closed?', ['Submitted', 'Closed']), g('Filter By', ['Bill Submission Date', 'Date of Service']), START, END, SELECT_PROVIDER, SELECT_PROGRAM],
  'billing-by-procedure': [SELECT_PROVIDER, START, END, SELECT_PROGRAM, g('Procedure Code(s)', 'never', 'Procedure Code(s) [Leave Blank to Select All]', 'Procedure Code'),
    g('Benefit Plan(s)', 'count', 'Benefit Plan(s) [Leave Blank to Select All]', 'Benefit Plan'), g('Primary License', 'count')],
  'billing-by-license-loc': [SELECT_PROVIDER, START, END, SELECT_PROGRAM, g('Primary License', 'count'), g('Auth LOC', 'count')],
  'contract-performance-2023': [SERVICE_PROVIDER, g('Detail or Summary?', ['Detail', 'Summary']), g('Service Begin Date', 'field'), g('Service End Date', 'field')],
  'contract-performance-2020': [SERVICE_PROVIDER, g('Detail or Summary?', ['Detail', 'Summary']), g('Service Begin Date', 'field'), g('Service End Date', 'field')],
  'cost-of-service-by-client': [SELECT_PROVIDER, SELECT_PROGRAM, g('Service From Date', 'field'), g('Service Through Date', 'field'), g('Select Client', 'never', 'Select Client [Leave blank for all]', 'Client')],
  'services-denied': [g('Service Start Date', 'field'), g('Service End Date', 'field'), g('Provider', 'provider'), SELECT_PROGRAM],
  'medication-history': [g('Provider', 'provider'), g('Program', 'program'), g('Patient Name', 'never', 'Patient Name search'), BEGIN, END],
  'diagnosis-history': [g('Provider', 'provider'), g('Client Name (PATID)', 'never', 'Client Name (PATID) search'), g('Diagnosing Practitioner', 'never'), BEGIN, END, g('Choose diagnosis date basis', ['Data Entry Date', 'Date of Diagnosis'])],
  // 0.18.45 (title mode only): label text observed by the Nov 11 diagnose_labels discovery, plus the guide's parameter names.
  'problem-list-reminder': [g('Report Type', ['Review', 'Update']), BEGIN, END, g('Counselor', 'never', 'Counselor search', 'Primary Counselor'), PROVIDER, g('Program(s)', 'program', 'Program', 'Programs', 'Select Program(s)')],
  // Workstream J: live labels Nov 12 (job 55372d5c): enter start date, enter end date, document status. 'vocabulary' (Document Status
  // only): the opened list's option labels are returned through discovery.mjs readVocabulary (letters and & / ( ) ' . _ - only).
  'documents-in-draft': [SELECT_PROVIDER, SELECT_PROGRAM, g('Start Date', 'field', 'Enter Start Date'), g('End Date', 'field', 'Enter End Date'), g('Document Status', 'vocabulary', 'Select Document Status'), g('Document Routing Status', ['Co-Signature – Draft Ready to Submit', 'Co-Signature - Draft Ready to Submit', 'Draft', 'Routed and Rejected', 'Routed for Approval'], 'Document Routing Status [Leave Blank to Select All]')]
};

// The same normalization runs inside the page (discovery.mjs); the tests keep the two identical. 0.18.1: a trailing colon is
// also tolerated (stripped before and after the asterisk / required-marker stripping).
export const normalize = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/\s*:$/, '')
  .replace(/\s*\*+$/, '').replace(/\s*\((?:conditionally required|required|optional)\)$/, '').replace(/\s*\*+$/, '').replace(/\s*:$/, '').trim();

// Flattened view of one target's expectations: the normalized phrases sent to the page and the group each one belongs to.
export function expectedFor(key) {
  const groups = key && EXPECTED[key] ? EXPECTED[key] : [];
  const phrases = [], groupOf = [];
  groups.forEach((grp, i) => { for (const v of grp.variants) { const n = normalize(v); if (n && !phrases.includes(n)) { phrases.push(n); groupOf.push(i); } } });
  return { groups, phrases, groupOf };
}

// The only strings an option list may return, as parallel normalized and canonical arrays.
export function allowedOptions(policy) {
  const canon = Array.isArray(policy) ? [...policy] : policy === 'provider' ? [provider] : policy === 'program' ? [provider, ...programs] : [];
  return { canon, norm: canon.map(normalize) };
}
