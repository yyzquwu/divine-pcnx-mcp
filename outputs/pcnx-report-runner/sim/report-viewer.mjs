import { dateText, ReportError, validate } from '../report.mjs';
import { isBlankProgramRequest } from '../program-scope.mjs';
import { catalogOutput, clients } from './report-data.mjs';
import { billingOutput, billingSpecs, readBillingFilters } from './report-billing.mjs';
import { FORMAT_LABELS } from '../billing-expected.mjs';
import { reportSpecs, viewerOrigin, viewerPath } from './report-forms.mjs';
import { crystalCsv, escapeMarkup, workbook } from './report-format.mjs';
import { printoutOutput, printoutPdf, readPrintoutFilters } from './printouts.mjs';
import { weekdayCensus } from './weekday-data.mjs';

const downloadPath = '/AvatarNX-ReportViewer/sim/export';
const emptyMessage = 'No Data Found for Selected Parameters';
const censusColumns = ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge', 'Last Billed Date of Service'];
const authorizationColumns = ['Member ID', 'Client Name', 'Program', 'Authorization Level Of Care', 'Request Status', 'Begin Date', 'End Date', 'Auth No.', 'Data Entry Date'];
const authorizations = [
  { client: clients[0], site: clients[0].site, loc: 'RBH', start: '2026-10-01', end: '2026-11-30', entry: '2026-10-03' },
  { client: clients[1], site: clients[1].site, loc: 'ASAM 1.0', start: '2026-10-15', end: '2026-12-31', entry: '2026-10-12' },
  { client: clients[1], site: '', loc: 'RSS', start: '2026-11-01', end: '2026-12-31', entry: '2026-10-21' }
];
const date = iso => iso ? dateText(iso) : '';

function reportOutput(filters, weekday) {
  const { report, start_date: start, end_date: end, date_basis: basis, programs: sites } = filters;
  if (billingSpecs.has(report)) return billingOutput(billingSpecs.get(report), filters, emptyMessage);
  const range = `${date(start)} to ${date(end)}`;
  const spec = reportSpecs.get(report);
  if (report !== 'census' && report !== 'authorization-status') return catalogOutput(spec, filters, emptyMessage, weekday);
  const inRange = day => start <= day && day <= end;
  const blankScope = isBlankProgramRequest(report, sites);
  const included = site => blankScope || sites.includes(site);
  const isCensus = report === 'census';
  const header = isCensus ? `Provider Site Admission Dates: ${range}`
    : `Patient: All Patients; Date Selector: ${spec.date_bases[basis]}; Date Range: ${range}`;
  const basisField = { 'authorization-end': 'end', 'authorization-start': 'start', 'authorization-entry': 'entry' }[basis];
  const census = () => weekday ? weekdayCensus(weekday.admissions, start, end)
    : clients.filter(row => row.admission <= end && (!row.discharge || row.discharge >= start));
  const records = isCensus ? census().filter(row => included(row.site))
    .map(row => [row.id, row.name ?? weekday.clients.get(row.id).name, row.site, row.discharge && row.discharge <= end ? 'Discharged' : 'Active', date(row.admission),
      row.discharge <= end ? date(row.discharge) : '', row.billed <= end ? date(row.billed) : ''])
    : (weekday?.authorizations ?? authorizations).filter(row => included(row.site) && inRange(row[basisField]))
      .map(row => {
        const { id, name } = row.client ?? weekday.clients.get(row.id);
        return [id, name, row.site, row.loc, row.status ?? 'Approved', date(row.start), date(row.end),
          row.number ?? `SIM-${id}-${row.site ? 'SITE' : 'PROVIDER'}`, date(row.entry)];
      });
  const rows = [[isCensus ? 'Census Report' : spec.form], [header], isCensus ? censusColumns : authorizationColumns,
    ...(records.length ? records : [[emptyMessage]])];
  return { header, empty: !records.length, rows };
}

const html = body => '<!doctype html><html lang="en"><meta charset="utf-8"><body>' + body + '</body></html>';
const iframe = (id, contents) => `<iframe id="${id}" title="${id}" srcdoc="${escapeMarkup(html(contents))}"></iframe>`;

function viewerPage({ header, empty, formats = ['csv', 'xlsx'] }, params) {
  const next = JSON.stringify(downloadPath + '?' + params);
  return html(iframe('Viewer', `
<button onclick="document.querySelector('#export-options').hidden=false">Export</button>
${iframe('report_iframe', `<p>${escapeMarkup(header)}</p>${empty ? `<p>${emptyMessage}</p>` : ''}`)}
<form id="export-options" hidden>
<label>Format <select id="FormatOptions">
  <option value="" selected disabled>Choose format</option>
  ${formats.map(format => `<option value="${format}">${FORMAT_LABELS[format]}</option>`).join('')}
</select></label>
<fieldset id="csv-options" hidden>
  <label>Delimiter <input id="Delimiter"></label><label>Separator <input id="Separator"></label>
  <label><input type="radio" name="page-sections"> Isolate Page/Report Sections</label>
  <label><input type="radio" name="group-sections"> Isolate Group Sections</label>
  <label><input type="checkbox"> Preserve Date Formatting</label>
  <label><input type="checkbox" checked> Preserve Number Formatting</label>
</fieldset>
<fieldset id="xlsx-options" hidden>
  <label>Headers <select><option>None</option><option>Page Header</option></select></label>
  <label><input type="checkbox"> Export object formatting</label>
  <label><input type="checkbox"> Maintain relative object position</label>
  <label><input type="checkbox"> Maintain column alignment</label>
</fieldset>
<button type="submit">Ok</button>
</form>
<script>
  const format = document.querySelector('#FormatOptions');
  format.onchange = () => {
    document.querySelector('#csv-options').hidden = format.value !== 'csv';
    document.querySelector('#xlsx-options').hidden = format.value !== 'xlsx';
  };
  document.querySelector('form').onsubmit = event => {
    event.preventDefault();
    if (format.value) location.assign(${next} + '&format=' + format.value);
  };
</script>`));
}

function readFilters(params, download) {
  const billing = billingSpecs.get(params.get('report'));
  const fields = ['report', 'start_date', 'end_date', billing ? 'check' : 'date_basis', ...(download ? ['format'] : [])];
  if ([...params.keys()].some(key => !fields.includes(key) && (billing || key !== 'programs')) || fields.some(key => params.getAll(key).length > 1)) return null;
  const input = Object.fromEntries([...params].filter(([key]) => key !== 'programs'));
  if ((!billing && !reportSpecs.has(input.report)) || (download && !input.format)) return null;
  try { return billing ? readBillingFilters(billing, input, download) : validate({ ...input, programs: params.getAll('programs') }); }
  catch (error) { if (error instanceof ReportError) return null; throw error; }
}

export async function installReportRoutes(context, authenticated, weekday, searchClients, fault) {
  await context.route(url => url.origin === viewerOrigin && [viewerPath, downloadPath].includes(url.pathname), async route => {
    const request = route.request();
    if (request.method() !== 'GET' || !request.isNavigationRequest()) return route.fallback();
    const { pathname, searchParams } = new URL(request.url());
    const download = pathname === downloadPath;
    if (searchParams.has('printout')) {
      const filters = readPrintoutFilters(searchParams, download, searchClients);
      if (!filters || !await authenticated()) return route.fallback();
      const output = printoutOutput(filters, weekday);
      const headers = { 'cache-control': 'no-store' };
      if (!download) return route.fulfill({ headers, contentType: 'text/html; charset=utf-8', body: viewerPage(output, searchParams) });
      headers['content-disposition'] = `attachment; filename="${filters.spec.id}.pdf"`;
      return route.fulfill({ headers, contentType: 'application/pdf', body: printoutPdf(output.lines) });
    }
    const filters = readFilters(searchParams, download);
    if (!filters || !await authenticated()) return route.fallback();
    const catalogFault = reportSpecs.has(filters.report) ? fault?.name : undefined;
    const headers = { 'cache-control': 'no-store' };
    if (!download) {
      if (catalogFault === 'browser-disconnect') return route.abort('connectionaborted');
      if (catalogFault === 'stuck-processing') {
        return route.fulfill({ headers, contentType: 'text/html; charset=utf-8', body: html('<p role="status">Processing Report</p>') });
      }
      if (catalogFault === 'slow-report') await fault.wait();
      return route.fulfill({ headers, contentType: 'text/html; charset=utf-8', body: viewerPage(reportOutput(filters, weekday), searchParams) });
    }
    if (catalogFault === 'interrupted-download') return route.abort('connectionreset');
    headers['content-disposition'] = `attachment; filename="${filters.report}.${filters.format}"`;
    const corrupt = catalogFault === 'corrupt-download';
    const output = corrupt ? undefined : reportOutput(filters, weekday);
    return route.fulfill({
      headers,
      contentType: filters.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      body: corrupt ? 'Synthetic incomplete export\r\n' : filters.format === 'csv' ? crystalCsv(output.rows) : workbook(output.rows)
    });
  });
}
