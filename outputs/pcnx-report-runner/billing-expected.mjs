// Read-only billing report exports: what each job may touch, as exact constants.
//
// Nothing the page says is copied into a request, a result or a log. Before any control is filled, the live form is read through
// the same exact-phrase machinery as report discovery (discovery-expected.mjs): the page is asked which of these phrases it
// contains and answers with indexes. The viewer's Format list is matched the same way against FORMAT_LABELS. A form or list that
// does not match is a mismatch and the job stops before anything is submitted.
//
// Parameters come from the Sage-PCNX Guide to Reports (August 2026): Contract Performance Reports pp. 71-74, Check/EFT Number
// Report pp. 68-70, EOB Summary by Date Export pp. 84-86.
import { EXPECTED, normalize } from './discovery-expected.mjs';

// The viewer's Export > Format choices this connector may select. Anything else the viewer offers is counted and ignored.
export const FORMAT_LABELS = {
  xls: 'Microsoft Excel Record (XLS)',
  xlsx: 'Microsoft Excel Record (XLSX)',
  csv: 'Separated Values (CSV)',
  pdf: 'Adobe Acrobat (PDF)'
};
// Guide: Excel Record exports use the Page Header column widths and three object options (CPR is recommended as PDF; the Excel
// settings below are the same ones the guide gives for Check/EFT and EOB Summary).
export const EXCEL_SETTINGS = { widths: 'Page Header', checkboxes: ['Export object formatting', 'Maintain relative object position', 'Maintain column alignment'] };
// One job may export at most this many checks: the queue is shared, so a long list is split into narrower date ranges.
export const MAX_CHECKS = 25;

// preferred: format keys, best first. Only a format the viewer actually lists is selected; none listed means no export (0.18.0:
// UNSUPPORTED_FORMAT). Legacy XLS and PDF are never selected: every billing file is CSV or XLSX, the formats the archive imports.
// file_titles (0.18.8): the title variants the downloaded file may print (the real CPR file prints "FY19/20+ CONTRACT PERFORMANCE
// REPORT (CPR)"); any one, case-insensitive and whitespace-collapsed, in the file's header region verifies the title.
export const BILLING_EXPORTS = {
  'contract-performance-2023': {
    id: 'contract-performance-2023', label: 'FY2023+ Contract Performance Report', expectKey: 'contract-performance-2023',
    file_titles: ['FY2023+ Contract Performance Report', 'Contract Performance Report (CPR)', 'CONTRACT PERFORMANCE REPORT'],
    provider: 'Service Provider(s)', choice: { group: 'Detail or Summary?', value: 'Detail' }, dates: ['Service Begin Date', 'Service End Date'],
    preferred: ['csv', 'xlsx'], date_basis: 'service dates', view: 'detail', max_days: 3660, per_check: false
  },
  'check-eft': {
    id: 'check-eft', label: 'Check/EFT Number Report', expectKey: 'check-eft', file_titles: ['Check/EFT Number Report', 'Check/EFT Number', 'Check/EFT Date Range'],
    provider: 'Provider(s)', mode: { group: 'All of Date Range?', value: 'Date Range' }, dates: ['Begin Date', 'End Date'], checks: 'Check/EFT Number',
    preferred: ['xlsx'], date_basis: 'check dates', max_days: 3660, per_check: true
  },
  'eob-summary': {
    id: 'eob-summary', label: 'EOB Summary by Date Export', expectKey: 'eob-summary', file_titles: ['EOB Summary by Date Export'],
    provider: 'Select Provider(s)', dates: ['Begin Date', 'End Date'],
    preferred: ['xlsx'], date_basis: 'EOB dates', max_days: 3660, per_check: false
  }
};
export const billingReportIds = Object.keys(BILLING_EXPORTS);
export const publicBillingExports = () => billingReportIds.map(id => {
  const d = BILLING_EXPORTS[id];
  return { id, title: d.label, date_basis: d.date_basis, agency_wide: true, ...(d.view ? { view: d.view } : {}), formats: d.preferred.map(k => FORMAT_LABELS[k]), max_days: d.max_days, read_only: true, one_file_per_check: d.per_check };
});

// The accessible name of a date textbox is the label plus " date" in the PCNX report forms already automated (catalog.mjs), so
// both spellings are accepted for date parameters, and nothing else.
export function exportExpectation(key) {
  const groups = (EXPECTED[key] ?? []).map(g => ({ ...g, variants: g.policy === 'field' ? [...g.variants, ...g.variants.map(v => `${v} date`)] : g.variants }));
  const phrases = [], groupOf = [];
  groups.forEach((grp, i) => { for (const v of grp.variants) { const n = normalize(v); if (n && !phrases.includes(n)) { phrases.push(n); groupOf.push(i); } } });
  return { groups, phrases, groupOf, index: name => groups.findIndex(g => g.name === name) };
}

// Format keys the viewer offers, in the allowlist's order, from the option texts it returned. Unknown texts are only counted.
export function offeredFormats(texts) {
  const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const byLabel = new Map(Object.entries(FORMAT_LABELS).map(([k, v]) => [norm(v), k]));
  const offered = new Set(); let other = 0;
  for (const t of Array.isArray(texts) ? texts.slice(0, 100) : []) { const k = byLabel.get(norm(t)); if (k) offered.add(k); else other++; }
  return { offered: Object.keys(FORMAT_LABELS).filter(k => offered.has(k)), other };
}
export const chooseFormat = (def, offered) => def.preferred.find(k => offered.includes(k)) ?? null;
