import { dateText, provider } from '../report.mjs';
import { homeClients } from './client-search.mjs';
import { escapeMarkup } from './report-format.mjs';

export const printoutSpecs = [
  { id: 'progress-note-printout', form: 'Progress Note Printout', patientLabel: 'PATID search',
    providerLabel: 'Select Provider(s)', dateLabel: 'Date of Service' },
  { id: 'medications-printout', form: 'Patient Medications Printout', patientLabel: 'Patient Name (PATID) search',
    providerLabel: 'Provider', dateLabel: 'Medication Review Date' }
];
const specs = new Map(printoutSpecs.map(spec => [spec.id, spec]));

export function printoutTemplate({ id, form, patientLabel, providerLabel }) {
  return `<template id="form-${id}"><form data-printout>
<h1>${form}</h1>
<input aria-label="${patientLabel}" name="patient" readonly>
<button type="button" aria-label="${providerLabel} Clear" data-clear-provider>Clear</button>
<div role="listbox"><button type="button" role="option" aria-selected="false">${escapeMarkup(provider)}</button></div>
<input aria-label="Start Date date" name="start">
<input aria-label="End Date date" name="end">
<button type="button" data-discard>Discard</button>
<button type="submit" id="nxSubmitButton_${id}">Process</button>
<div role="alertdialog" aria-label="Form Return" data-return hidden>
  <p>${form} has completed. Do you wish to return to form?</p>
  <button type="button" data-return-yes>Yes</button><button type="button" data-return-no>No</button>
</div>
</form></template>`;
}

export function bindPrintout(form, id, viewer, patient) {
  const option = form.querySelector('[role="option"]');
  const returned = form.querySelector('[data-return]');
  const select = yes => {
    option.classList.toggle('ui-state-highlight', yes);
    option.setAttribute('aria-selected', String(yes));
  };
  option.onclick = () => select(true);
  form.querySelector('[data-clear-provider]').onclick = () => select(false);
  form.querySelector('[name="patient"]').value = patient?.label ?? '';
  form.querySelector('[data-discard]').onclick = () => { location.hash = '/home'; };
  form.querySelector('[data-return-yes]').onclick = () => { returned.hidden = true; };
  form.querySelector('[data-return-no]').onclick = () => { location.hash = '/home'; };
  const iso = value => value.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$1-$2');
  form.onsubmit = event => {
    event.preventDefault();
    const start = iso(form.elements.start.value), end = iso(form.elements.end.value);
    const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (!patient || !option.classList.contains('ui-state-highlight') || !isDate(start) || !isDate(end)) return;
    const params = new URLSearchParams({ printout: id, patid: patient.id, start_date: start, end_date: end });
    window.open(viewer + '?' + params, '_blank');
    returned.hidden = false;
  };
}

export function readPrintoutFilters(params, download, clients = homeClients) {
  const keys = ['printout', 'patid', 'start_date', 'end_date', ...(download ? ['format'] : [])];
  if ([...params].length !== keys.length || keys.some(key => params.getAll(key).length !== 1)
    || (download && params.get('format') !== 'pdf')) return null;
  const spec = specs.get(params.get('printout'));
  const client = clients.find(({ id }) => id === params.get('patid'));
  const start = params.get('start_date'), end = params.get('end_date');
  const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
  if (!spec || !client || !valid(start) || !valid(end) || start > end || Date.parse(end) - Date.parse(start) > 365 * 86400000) return null;
  return { spec, client, start, end };
}

export function printoutOutput({ spec, client, start, end }, weekday) {
  const patient = `${client.name} (${client.id})`;
  const header = `Parameters Selected: Patient: ${patient}, Date Range: ${dateText(start)} - ${dateText(end)}`;
  const dates = weekday
    ? (spec.id === 'progress-note-printout' ? weekday.notes : weekday.medications)
      .filter(row => row.id === client.id).map(row => row.day)
    : [client.day];
  const fields = dates.filter(day => start <= day && day <= end).sort().map(day => `${spec.dateLabel}: ${dateText(day)}`);
  const empty = fields.length === 0;
  const lines = [
    spec.form.toUpperCase(), header, `Patient Name (PATID): ${patient}`, `Provider: ${provider}`,
    ...(empty ? ['No Data Found for Selected Parameters'] :
      [...fields, 'Synthetic simulator printout, not a clinical record.'])
  ];
  return { header, empty, formats: ['pdf'], lines };
}

export function printoutPdf(lines) {
  const escape = text => text.replace(/[\\()]/g, '\\$&');
  const stream = `BT /F1 10 Tf 16 TL 40 740 Td\n${lines.map(line => `(${escape(line)}) Tj T*`).join('\n')}\nET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((obj, i) => {
    const offset = Buffer.byteLength(body);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(body);
  return Buffer.from(body + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
