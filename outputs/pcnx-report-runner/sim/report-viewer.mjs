import { dateText, programs, ReportError, validate } from '../report.mjs';
import { isBlankProgramRequest } from '../program-scope.mjs';
import { reportSpecs, viewerOrigin, viewerPath } from './report-forms.mjs';
import { crystalCsv, escapeMarkup, workbook } from './report-format.mjs';

const downloadPath = '/AvatarNX-ReportViewer/sim/export';
const emptyMessage = 'No Data Found for Selected Parameters';
const censusColumns = ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge', 'Last Billed Date of Service'];
const authorizationColumns = ['Member ID', 'Client Name', 'Program', 'Authorization Level Of Care', 'Request Status', 'Begin Date', 'End Date', 'Auth No.', 'Data Entry Date'];
const census = [
  { id: '000901', name: 'Synthetic, Alpha', site: programs[0], admission: '2026-09-15', discharge: '', billed: '2026-10-20' },
  { id: '000902', name: 'Synthetic, Beta', site: programs[8], admission: '2026-10-02', discharge: '2026-11-10', billed: '2026-11-09' }
];
const authorizations = [
  { client: census[0], site: census[0].site, loc: 'RBH', start: '2026-10-01', end: '2026-11-30', entry: '2026-10-03' },
  { client: census[1], site: census[1].site, loc: 'ASAM 1.0', start: '2026-10-15', end: '2026-12-31', entry: '2026-10-12' },
  { client: census[1], site: '', loc: 'RSS', start: '2026-11-01', end: '2026-12-31', entry: '2026-10-21' }
];
const date = iso => iso ? dateText(iso) : '';

function reportOutput(filters) {
  const { report, start_date: start, end_date: end, date_basis: basis, programs: sites } = filters;
  const range = `${date(start)} to ${date(end)}`;
  const spec = reportSpecs.get(report);
  const inRange = day => start <= day && day <= end;
  const blankScope = isBlankProgramRequest(report, sites);
  const included = site => blankScope || sites.includes(site);
  const isCensus = report === 'census';
  const header = isCensus ? `Provider Site Admission Dates: ${range}`
    : `Patient: All Patients; Date Selector: ${spec.date_bases[basis]}; Date Range: ${range}`;
  const basisField = { 'authorization-end': 'end', 'authorization-start': 'start', 'authorization-entry': 'entry' }[basis];
  const records = isCensus ? census.filter(row => included(row.site) && row.admission <= end && (!row.discharge || row.discharge >= start))
    .map(row => [row.id, row.name, row.site, row.discharge && row.discharge <= end ? 'Discharged' : 'Active', date(row.admission),
      row.discharge <= end ? date(row.discharge) : '', row.billed <= end ? date(row.billed) : ''])
    : authorizations.filter(row => included(row.site) && inRange(row[basisField]))
      .map(row => [row.client.id, row.client.name, row.site, row.loc, 'Approved', date(row.start), date(row.end), `SIM-${row.client.id}-${row.site ? 'SITE' : 'PROVIDER'}`, date(row.entry)]);
  const rows = [[isCensus ? 'Census Report' : spec.form], [header], isCensus ? censusColumns : authorizationColumns,
    ...(records.length ? records : [[emptyMessage]])];
  return { header, empty: !records.length, rows };
}

const html = body => '<!doctype html><html lang="en"><meta charset="utf-8"><body>' + body + '</body></html>';
const iframe = (id, contents) => `<iframe id="${id}" title="${id}" srcdoc="${escapeMarkup(html(contents))}"></iframe>`;

function viewerPage({ header, empty }, params) {
  const next = JSON.stringify(downloadPath + '?' + params);
  return html(iframe('Viewer', `
<button onclick="document.querySelector('#export-options').hidden=false">Export</button>
${iframe('report_iframe', `<p>${escapeMarkup(header)}</p>${empty ? `<p>${emptyMessage}</p>` : ''}`)}
<form id="export-options" hidden>
<label>Format <select id="FormatOptions">
  <option value="" selected disabled>Choose format</option>
  <option value="csv">Separated Values (CSV)</option><option value="xlsx">Microsoft Excel Record (XLSX)</option>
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
  const fields = ['report', 'start_date', 'end_date', 'date_basis', ...(download ? ['format'] : [])];
  if ([...params.keys()].some(key => key !== 'programs' && !fields.includes(key)) || fields.some(key => params.getAll(key).length > 1)) return null;
  const input = Object.fromEntries([...params].filter(([key]) => key !== 'programs'));
  if (!reportSpecs.has(input.report) || (download && !input.format)) return null;
  try { return validate({ ...input, programs: params.getAll('programs') }); }
  catch (error) { if (error instanceof ReportError) return null; throw error; }
}

export async function installReportRoutes(context, authenticated) {
  await context.route(url => url.origin === viewerOrigin && [viewerPath, downloadPath].includes(url.pathname), async route => {
    const request = route.request();
    if (request.method() !== 'GET' || !request.isNavigationRequest() || !await authenticated()) return route.fallback();
    const { pathname, searchParams } = new URL(request.url());
    const download = pathname === downloadPath;
    const filters = readFilters(searchParams, download);
    if (!filters) return route.fallback();
    const output = reportOutput(filters);
    const headers = { 'cache-control': 'no-store' };
    if (!download) return route.fulfill({ headers, contentType: 'text/html; charset=utf-8', body: viewerPage(output, searchParams) });
    headers['content-disposition'] = `attachment; filename="${filters.report}.${filters.format}"`;
    return route.fulfill({
      headers,
      contentType: filters.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      body: filters.format === 'csv' ? crystalCsv(output.rows) : workbook(output.rows)
    });
  });
}
