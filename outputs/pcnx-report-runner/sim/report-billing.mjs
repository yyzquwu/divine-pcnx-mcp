import { BILLING_EXPORTS } from '../billing-expected.mjs';
import { billingFilters } from '../billing-export.mjs';
import { dateText, provider } from '../report.mjs';
import { clients } from './report-data.mjs';

export const billingSpecs = new Map(Object.values(BILLING_EXPORTS).map((def, i) => [def.id, {
  ...def, form: def.label, form_id: `SIM_Report${i + 1}`, formats: def.preferred,
  start: def.dates[0], end: def.dates[1]
}]));
export const checks = [
  { number: 'SIM9001', date: '2026-10-20', amount: '125.00', client: clients[0] },
  { number: 'SIM9002', date: '2026-10-27', amount: '75.00', client: clients[1] }
];

export function readBillingFilters(spec, { report, start_date, end_date, check, format }, download) {
  const input = billingFilters({ report, start_date, end_date });
  if (download && !spec.formats.includes(format)) return null;
  const selected = checks.find(row => row.number === check && row.date >= start_date && row.date <= end_date);
  if (spec.per_check ? !selected : check !== undefined) return null;
  return { ...input, format, selected };
}

export function billingOutput(spec, { start_date: start, end_date: end, selected }, emptyMessage) {
  const header = `${spec.per_check ? 'Check/EFT ' : ''}Date Range: ${dateText(start)} to ${dateText(end)}`;
  const base = [[spec.label], [header]];
  if (selected) {
    const { number, amount, date, client } = selected;
    return { header, empty: false, formats: spec.formats, rows: [
      ...base, [`Check/EFT Number: ${number}`], [`Check/EFT Amount: ${amount}`], [`Provider(s): ${provider}`],
      ['Batch #', 'EOB Number', 'Total Billed', 'Total Approved', 'Total Denied'],
      ['SIM-BATCH', number, amount, amount, '0.00'],
      ['Grand Total:', '', amount, amount, '0.00'],
      ['Batch #', 'EOB Number', 'Program', 'Client ID', 'Date of Service', 'CPT Code', 'Claim Status', 'Explanation of Coverage',
        'Billed Amount', 'Approved Amount', 'Denied \nAmount'],
      ['SIM-BATCH', number, client.site, client.id, dateText(date), 'H0004', 'Approved', '', amount, amount, '0.00']
    ] };
  }
  const records = checks.filter(row => row.date >= start && row.date <= end)
    .map(row => [dateText(row.date), row.number, row.amount, row.amount, '0.00']);
  const columns = spec.id === 'eob-summary'
    ? ['EOB Date', 'EOB Number', 'Total Billed', 'Total Approved', 'Total Denied']
    : ['Date of Service', 'Batch #', 'Total Billed', 'Total Approved', 'Total Denied'];
  return { header, empty: !records.length, formats: spec.formats, rows: [
    ...base, columns, ...(records.length ? records : [[emptyMessage]])
  ] };
}
