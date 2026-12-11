import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';

const homeLabel = 'What can I help you find?';
const viewerPath = 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx';
const reports = [
  ['census', ['Patient ID', 'Patient Name', 'Program', 'Patient Status', 'Site Admission Date', 'Date of Discharge', 'Last Billed Date of Service']],
  ['authorization-status', ['Member ID', 'Client Name', 'Program', 'Authorization Level Of Care', 'Request Status', 'Begin Date', 'End Date', 'Auth No.', 'Data Entry Date']]
];
const readyBudgetMs = 15_000;
const runnerRequire = createRequire(new URL('../outputs/pcnx-report-runner/package.json', import.meta.url));

async function opensWithin(page, url, ready) {
  const start = performance.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: readyBudgetMs });
  const remaining = readyBudgetMs - (performance.now() - start);
  if (remaining < 1) return false;
  await ready.waitFor({ state: 'visible', timeout: remaining });
  return performance.now() - start <= readyBudgetMs;
}

async function visibleOnce(locator) {
  await locator.waitFor({ state: 'visible' });
  return await locator.count() === 1;
}
const textbox = (page, name) => page.getByRole('textbox', { name, exact: true });

export function visibleReportFrame(frame) {
  return visibleOnce(frame.locator('iframe[id$="_iframe"]:visible'));
}

export function selectCsvFormat(frame) {
  return frame.locator('#FormatOptions').selectOption({ label: 'Separated Values (CSV)' });
}

async function checkContract(context, homeURL, reportById, parseCsv) {
  let checked = 0;
  const mismatch_probes = [];
  async function probe(name, check) {
    checked++;
    if (!await Promise.resolve().then(check).catch(() => false)) mismatch_probes.push(name);
  }

  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const search = textbox(page, homeLabel);
  await probe('home.ready-range', () => opensWithin(page, homeURL, search));
  await probe('home.url', () => page.url() === homeURL);
  await probe('home.search-selector', () => visibleOnce(page.locator('#homeviewSearchText')));
  await probe('home.search-label', () => visibleOnce(search));

  for (const [id, columns] of reports) {
    const spec = reportById(id);
    await probe(id + '.home-link', async () => {
      if (page.url() !== homeURL) await page.goto(homeURL, { waitUntil: 'domcontentloaded', timeout: readyBudgetMs });
      await search.fill(spec.form);
      await page.getByRole('link', { name: spec.form, exact: true }).click();
      return true;
    });
    await probe(id + '.form-url', () => page.url() === new URL('#/form/' + id, homeURL).href);
    await probe(id + '.process-selector', async () => {
      const process = page.locator('button[id^="nxSubmitButton_"]:visible');
      return await visibleOnce(process) && await process.getAttribute('id') === 'nxSubmitButton_' + spec.form_id;
    });
    await probe(id + '.date-labels', async () => await visibleOnce(textbox(page, spec.start)) && await visibleOnce(textbox(page, spec.end)));

    const params = new URLSearchParams({
      report: id, start_date: '2026-10-01', end_date: '2026-10-31', programs: id === 'census' ? 'ALL' : 'BLANK'
    });
    if (id === 'authorization-status') params.set('date_basis', 'authorization-entry');
    const url = viewerPath + '?' + params;
    const frame = page.frameLocator('#Viewer');
    const exportButton = frame.getByRole('button', { name: 'Export', exact: true });
    await probe(id + '.viewer-ready-range', () => opensWithin(page, url, exportButton));
    await probe(id + '.viewer-url', () => page.url().split('?')[0] === viewerPath);
    await probe(id + '.viewer-frame', () => visibleReportFrame(frame));
    await probe(id + '.csv-columns', async () => {
      if (page.url() !== url || !await visibleOnce(exportButton)) return false;
      await exportButton.click();
      await selectCsvFormat(frame);
      const [download] = await Promise.all([
        page.waitForEvent('download'), frame.getByRole('button', { name: 'Ok', exact: true }).click()
      ]);
      const rows = parseCsv(await readFile(await download.path(), 'utf8'));
      return isDeepStrictEqual(rows[2], columns);
    });
  }
  return { checked, matched: checked - mismatch_probes.length, mismatched: mismatch_probes.length, mismatch_probes };
}

async function simulator(fixture) {
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  const { chromium } = runnerRequire('playwright');
  const [{ origin }, { reportById }, { parseCsv }, { createSimulatorSessions, installSignInRoutes, useSimulatorSession }, { installReportRoutes }] =
    await Promise.all([
      import('../outputs/pcnx-report-runner/report.mjs'),
      import('../outputs/pcnx-report-runner/catalog.mjs'),
      import('../outputs/pcnx-report-runner/csv.mjs'),
      import('../outputs/pcnx-report-runner/sim/sign-in.mjs'),
      import('../outputs/pcnx-report-runner/sim/report-viewer.mjs')
    ]);
  const browser = await chromium.launch({
    channel: 'chrome', headless: true, chromiumSandbox: true,
    proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
  });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: true });
    await context.route('**/*', route => route.abort('blockedbyclient'));
    await context.routeWebSocket('**/*', socket => socket.close());
    const sessions = createSimulatorSessions(60, true);
    const [name, value] = sessions.start().split(';', 1)[0].split('=');
    await context.addCookies([{ name, value, url: origin, httpOnly: true, secure: true }]);
    await installSignInRoutes(context, sessions);
    await installReportRoutes(context, () => useSimulatorSession(context, sessions));
    if (fixture === 'mismatch') {
      const { origin: viewerOrigin } = new URL(viewerPath);
      await context.route(url => url.origin === viewerOrigin && url.pathname === '/AvatarNX-ReportViewer/sim/export' &&
        url.searchParams.get('report') === 'census' && url.searchParams.get('format') === 'csv',
      route => route.fulfill({
        headers: { 'content-disposition': 'attachment; filename="mismatch.csv"' },
        contentType: 'text/csv',
        body: '"Synthetic title"\r\n"Synthetic metadata"\r\n"Changed fixture column"\r\n"synthetic-row-must-not-print"\r\n'
      }));
    }
    return await checkContract(context, origin + '/#/home', reportById, parseCsv);
  } finally {
    await browser.close();
  }
}

if (import.meta.main) {
  const [mode, variant, ...rest] = process.argv.slice(2);
  if (mode !== '--simulator' || (variant !== undefined && variant !== '--mismatch') || rest.length) {
    console.error('Usage: node .devin/sim-contract.mjs --simulator [--mismatch]');
    process.exitCode = 2;
  } else {
    try {
      const result = await simulator(variant === '--mismatch' ? 'mismatch' : 'match');
      console.log(JSON.stringify(result));
      if (result.mismatched) process.exitCode = 1;
    } catch {
      console.log(JSON.stringify({ checked: 1, matched: 0, mismatched: 1, mismatch_probes: ['simulator.setup'] }));
      process.exitCode = 2;
    }
  }
}
