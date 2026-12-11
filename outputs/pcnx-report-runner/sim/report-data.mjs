import { dxCols, medCols } from '../history.mjs';
import { HEADER_BASIS_NAMES } from '../report-header.mjs';
import { dateText, programs, provider } from '../report.mjs';

export const clients = [
  { id: '000901', name: 'Synthetic, Alpha', site: programs[0], day: '2026-10-20', alternate: '2026-10-22',
    admission: '2026-09-15', discharge: '', billed: '2026-10-20' },
  { id: '000902', name: 'Synthetic, Beta', site: programs[8], day: '2026-10-27', alternate: '2026-10-30',
    admission: '2026-10-02', discharge: '2026-11-10', billed: '2026-11-09' }
];
const named = ({ id, name }) => `${name} (${id})`;
const historyRow = (columns, values) => columns.map(column => values[column] ?? '');
const services = status => ({
  columns: ['Client ID', 'Client Name', 'Contracting Provider Program', 'Date of Service', 'Date Billed', 'CPT Code', 'Voided?', 'Status'],
  day: row => row.billedOn || status === 'Closed' ? row.day : row.alternate,
  row: (client, day) => [client.id, client.name, client.site, dateText(day), dateText(client.billedOn ?? day), 'H0004', 'No', status]
});

const fixtures = {
  'progress-note-status': {
    columns: ['Patient ID', 'Patient Name', 'Program', 'Date of Service', 'Form Status'],
    row: ({ id, name, site, status = 'Final' }, day) => [id, name, site, dateText(day), status]
  },
  'provider-services-closed': services('Closed'),
  'provider-services-submitted': services('Submitted'),
  'discharge-reason': {
    heading: 'Parameters Selected:',
    columns: ['PATID', 'Client Name', 'Program', 'Date of Discharge', 'Reason for Discharge', 'Form Status'],
    day: row => row.discharge ?? row.day,
    row: ({ id, name, site, reason = 'Synthetic Reason', status = 'Final' }, day) => [id, name, site, dateText(day), reason, status]
  },
  'county-aid-code': {
    heading: 'Parameters Selected:',
    columns: ['Patid-Ep', 'Name', 'Eligibility Period', '271 Posted Date', 'Eligibility Info'],
    row: ({ id, name, episode = '01', periodStart = '2026-10-01', periodEnd = '2026-10-31', status = 'Active Coverage' }, day) =>
      [`${id}-${episode}`, name, `${dateText(periodStart)} - ${dateText(periodEnd)}`, dateText(day), status]
  },
  'financial-eligibility-change': {
    heading: 'Changes for',
    columns: ['Client', 'Audit Value', 'Date of Change', 'Episode Number', 'Guarantor', 'Guarantor Plan',
      'Plan Level Start Date', 'Plan Level End Date', 'Coverage Effective Date', 'Coverage Expiration Date'],
    row: (client, day) => {
      const start = dateText(client.periodStart ?? '2026-10-01');
      const end = client.periodEnd === '' ? '' : dateText(client.periodEnd ?? '2026-10-31');
      return [named(client), client.action ?? 'Add', dateText(day), String(Number(client.episode ?? 1)),
        'Synthetic Guarantor', 'Synthetic Plan', start, '', start, end];
    }
  },
  'medication-history': {
    columns: medCols,
    row: ({ id, name, site, medication = 'Synthetic Medication' }, day) => historyRow(medCols, {
      Program: site, 'Patient Name': name, 'Patient ID': id, 'Medication Review Date': dateText(day),
      'Medication Name 1': medication, 'Medication 1 Start Date': dateText(day), 'Form Status': 'Final'
    })
  },
  'diagnosis-history': {
    heading: 'Parameters Selected:',
    columns: dxCols,
    day: (row, basis) => basis === 'diagnosis-entry' ? row.alternate : row.day,
    row: (client, _day, format) => {
      const row = historyRow(dxCols, {
        Provider: provider, 'Client Name (PATID)': named(client), 'Record ID': client.episode ? `${client.id}${client.episode}` : client.id,
        'Diagnosis Date': dateText(client.day),
        'Diagnosis Description': client.description ?? 'Synthetic Diagnosis', Status: 'Active', 'Dx Form Submission Date': dateText(client.alternate)
      });
      // Crystal CSV keeps the header but omits this cell from each diagnosis row.
      if (format === 'csv') row.splice(dxCols.indexOf('Diagnosing Practitioner'), 1);
      return row;
    }
  },
  'problem-list-reminder': {
    columns: ['PATID', 'Program', 'Date Created', 'Problem List Type', 'Next Review Date', 'Next Update Date'],
    day: (row, basis) => basis === 'next-update' ? row.alternate : row.day,
    row: ({ id, site, day, alternate, signed = '2026-10-01' }) =>
      [id, site, dateText(signed), 'Treatment Plan', dateText(day), dateText(alternate)]
  },
  'documents-in-draft': {
    columns: ['Patient Name (ID)', 'Form', 'Program', 'Form Status', 'Note Date'],
    row: (client, day) => [named(client), client.form ?? 'Progress Note', client.site, 'Draft', dateText(day)]
  }
};

const weekdaySource = {
  'progress-note-status': 'notes', 'provider-services-closed': 'services', 'provider-services-submitted': 'services',
  'discharge-reason': 'discharges', 'county-aid-code': 'eligibility', 'financial-eligibility-change': 'eligibilityChanges',
  'medication-history': 'medications', 'diagnosis-history': 'diagnoses', 'problem-list-reminder': 'plans', 'documents-in-draft': 'drafts'
};

export function catalogOutput(spec, { start_date: start, end_date: end, date_basis: basis, programs: sites, format }, emptyMessage, weekday) {
  const { heading, columns, day = row => row.day, row } = fixtures[spec.id];
  const range = `Date Range: ${dateText(start)} to ${dateText(end)}`;
  const basisLabel = basis && `${spec.basis_label ?? 'Date Selector'}: ${HEADER_BASIS_NAMES[basis] ?? spec.date_bases[basis]}`;
  const header = [heading, range, basisLabel].filter(Boolean).join(' ');
  const source = weekday ? weekday[weekdaySource[spec.id]] : clients;
  const records = source.filter(client => {
    if (weekday && spec.status && client.status !== spec.status) return false;
    const recorded = day(client, basis);
    return (sites.includes('ALL') || sites.includes(client.site)) && start <= recorded && recorded <= end;
  }).map(client => row(weekday ? { ...client, name: weekday.clients.get(client.id).name } : client, day(client, basis), format));
  const rows = [[spec.form], [header],
    ...(spec.status ? [[`Batch Status: ${spec.status}`]] : []), ...(!records.length ? [[emptyMessage]] : []), columns, ...records];
  return { header, empty: !records.length, rows };
}
