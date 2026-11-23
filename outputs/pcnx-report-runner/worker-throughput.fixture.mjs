import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';

export const marker = ['throughput_fixture', 'synthetic-authenticated-session'];
export const viewerOrigin = 'https://lasapcnx.netsmartcloud.com';
export const fixtureDelayMs = {lookup: 650, reportViewer: 3200};
export const dateText = iso => iso.slice(5, 7) + '/' + iso.slice(8) + '/' + iso.slice(0, 4);
export const workload = Array.from({length: 8}, (_, i) => {
  const key = i + 1, query = String(910000 + key), name = `SYNTHETIC RECORD ${key}`;
  if (i !== 0 && i !== 4) return {key, query, name, kind: 'lookup', body: {action: 'lookup', query}};
  const month = i === 0 ? '01' : '02';
  return {key, query, name, kind: 'report', body: {
    report: 'progress-note-status', start_date: `2020-${month}-01`, end_date: `2020-${month}-02`, programs: ['ALL'], format: 'csv',
  }};
});
export const csvFor = job => '"Progress Note Status Report"\r\n"Patient ID","Patient Name","Date of Service","Status"\r\n' +
  `"${job.query}","${job.name}","${dateText(job.body.start_date)}","Final"\r\n`;

function appPage({auth, home, form, dialog, viewerOrigin, marker: [markerKey, markerValue]}) {
  if (sessionStorage.getItem(markerKey) !== markerValue) return;
  let tag, search;
  const focus = () => ({focused: document.hasFocus(), visibility: document.visibilityState});
  const call = (route, params) => fetch('/_synthetic/' + route + '?' + new URLSearchParams({...params, ...focus()}));
  const mark = stage => {
    if (tag) void call('mark', {tag, stage}).catch(() => {});
  };
  for (const event of ['focus', 'blur', 'visibilitychange']) window.addEventListener(event, () => mark(event));
  window.home = () => {
    tag = null;
    location.hash = '/home';
    document.body.innerHTML = auth + home;
    const mounted = document.querySelector('input'), hit = document.querySelector('tr');
    if (search) mounted.replaceWith(search);
    else search = mounted;
    search.oninput = async () => {
      const query = search.value;
      hit.hidden = true;
      if (!/^91000[1-8]$/.test(query)) return;
      tag = query;
      const response = await call('search', {tag: query});
      if (!response.ok) return;
      const result = await response.json();
      if (search.value !== query) return;
      hit.firstChild.textContent = `${result.name} (${result.query})`;
      hit.hidden = false;
      mark('search-rendered');
    };
  };
  window.form = () => {
    location.hash = '/form/report';
    document.body.innerHTML = auth + form;
    const start = document.querySelector('[aria-label="Start Date date"]');
    start.addEventListener('input', () => {
      if (/^\d\d\/\d\d\/\d{4}$/.test(start.value)) {
        tag = start.value;
        mark('report-date-entered');
      }
    });
  };
  window.run = () => {
    const start = document.querySelector('[aria-label="Start Date date"]').value;
    const end = document.querySelector('[aria-label="End Date date"]').value;
    tag = start;
    mark('report-process');
    document.body.innerHTML = auth + dialog;
    window.open(viewerOrigin + '/AvatarNX-ReportViewer/View.aspx?' + new URLSearchParams({start, end, ...focus()}));
  };
  window.home();
}

function browserPage({form, form_id: id}, provider, program) {
  const auth = '<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button>';
  const home = '<input aria-label="What can I help you find?"><table><tr hidden><td></td></tr></table>' +
    `<div role="row"><button>Undock ${form}</button><span onclick="window.form()">${form}</span></div>`;
  const controls = `<button onclick="window.home()">Discard</button>
    <button id="nxSubmitButton_${id}" onclick="window.run()">Process</button>
    <button>Select Provider(s) Clear</button><div role="option" class="ui-state-highlight">${provider}</div>
    <div role="option" class="ui-state-highlight">${program}</div>
    <input aria-label="PATID [Leave Blank to Select All] search"><input aria-label="Start Date date"><input aria-label="End Date date">
    <button>Select Program(s) [Leave Blank to Select All] Clear</button><button>Select Program(s) [Leave Blank to Select All] All</button>`;
  const dialog = `<div role="alertdialog" aria-label="Form Return"><p>${form} has completed. Do you wish to return to form?</p>
    <button onclick="window.form()">Yes</button></div>`;
  return '<!doctype html><meta charset="utf-8"><title>Synthetic benchmark</title><body><script>' +
    `(${appPage})(${JSON.stringify({auth, home, form: controls, dialog, viewerOrigin, marker})})</script>`;
}

const viewerControls = key => `<button onclick="document.querySelector('#options').hidden=false">Export</button>
  <iframe id="report_iframe" src="/_synthetic/heading?key=${key}"></iframe>
  <div id="options" hidden><select id="FormatOptions"><option>Separated Values (CSV)</option></select>
  <input id="Delimiter"><input id="Separator"><label><input type="radio">Isolate Page/Report Sections</label>
  <label><input type="radio">Isolate Group Sections</label><label><input type="checkbox">Preserve Date Formatting</label>
  <label><input type="checkbox">Preserve Number Formatting</label>
  <button onclick="location.href='/_synthetic/download?key=${key}'">Ok</button></div>`;

export async function startFixture(event, spec, provider, program) {
  const html = browserPage(spec, provider, program);
  const reports = workload.filter(job => job.kind === 'report');
  const tagMap = new Map(workload.map(job => [job.kind === 'lookup' ? job.query : dateText(job.body.start_date), job]));
  const server = createServer(async (req, res) => {
    // Node requests this exact loopback Host. Reject browser proxy traffic.
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${server.address().port}` || !req.url.startsWith('/')) {
      res.writeHead(403).end();
      return;
    }
    const {pathname, searchParams: args} = new URL(req.url, 'http://localhost');
    const send = (body, type = 'text/html; charset=utf-8', headers = {}) =>
      res.writeHead(200, {'content-type': type, 'cache-control': 'no-store', ...headers}).end(body);
    const json = body => send(JSON.stringify(body), 'application/json');
    const view = {focused: args.get('focused') === 'true', visibility: args.get('visibility')};
    const tag = tagMap.get(args.get('tag'));
    if (pathname === '/') return send(html);
    if (pathname === '/_synthetic/search' && tag?.kind === 'lookup') {
      event('search-request', {key: tag.key, ...view});
      await delay(fixtureDelayMs.lookup);
      return json({query: tag.query, name: tag.name});
    }
    if (pathname === '/_synthetic/mark' && tag) {
      const stage = args.get('stage');
      if (['search-rendered', 'report-date-entered', 'report-process', 'focus', 'blur', 'visibilitychange'].includes(stage)) {
        event(stage, {key: tag.key, ...view});
        return json({});
      }
    }
    if (pathname === '/AvatarNX-ReportViewer/View.aspx') {
      const job = tagMap.get(args.get('start'));
      if (job?.kind === 'report' && args.get('end') === dateText(job.body.end_date)) {
        event('viewer-request', {key: job.key, ...view});
        return send(`<iframe id="Viewer" src="/_synthetic/controls?key=${job.key}"></iframe>`);
      }
    }
    const job = reports.find(j => String(j.key) === args.get('key'));
    if (job && pathname === '/_synthetic/controls') {
      event('report-render-start', {key: job.key});
      await delay(fixtureDelayMs.reportViewer);
      event('report-render-ready', {key: job.key});
      return send(viewerControls(job.key));
    }
    if (job && pathname === '/_synthetic/heading') {
      return send(`<p>Date Range: ${dateText(job.body.start_date)} - ${dateText(job.body.end_date)}</p>`);
    }
    if (job && pathname === '/_synthetic/download') {
      event('download-request', {key: job.key});
      return send(csvFor(job), 'text/csv', {'content-disposition': 'attachment; filename="synthetic.csv"'});
    }
    event('unexpected-fixture-request', {pathname});
    res.writeHead(404).end();
  });
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
