import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogBrowser, filters } from './catalog-browser.fixture.mjs';
import { reportById } from './catalog.mjs';
import { headerChecks, readCatalogHeader } from './report-header.mjs';

const grid = '<table><tr><th>Patient ID</th><th>Patient Name</th><th>Date of Service</th><th>Status</th></tr><tr><td>000123</td><td>Example</td><td>10/01/2026</td><td>Final</td></tr></table>';
const period = 'Date Range: 10/01/2026 - 10/02/2026';
const window = period.slice('Date Range: '.length), wrong = '01/01/2025 - 02/01/2025';
const cells = (...values) => '<tr>' + values.map(value => '<td>' + value + '</td>').join('') + '</tr>';
const table = html => '<table>' + html + '</table>';

test('named parameter regions bind every native table and keep ordinary grids independent', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const report = 'county-aid-code', request = { ...filters, report }, spec = reportById(report);
  const selected = patient => table('<tr><th>Patient ID</th><th>Start Date</th><th>End Date</th></tr>' +
    cells(patient, '10/01/2026', '10/02/2026'));
  const heading = '<p>Parameters Selected: PATID: All, From: ' + window + '</p>';
  const region = text => '<section aria-labelledby="settings"><h3 id="settings">Report Parameters</h3>' +
    '<div>' + text + '</div></section>';
  const detail = grid.replace('Example', 'Patient ID: 00123');
  for (const [markup, ok] of [
    [region(selected('All')) + detail, true],
    [region(selected('All') + selected('00123')) + detail, false],
    [detail + '<fieldset><legend>Report Parameters</legend>' + selected('All') + '</fieldset>', true],
    [detail + '<section aria-label="Report Parameters">' + selected('00123') + '</section>', false]
  ]) {
    await page.setContent(heading + markup);
    const h = await readCatalogHeader(page, spec, request, { timeout: 3000 });
    assert.deepEqual([h.ok, h.patient_selector, h.catalog_scope_regions_checked, h.catalog_scope_regions_revision],
      [ok, ok ? 'all' : 'conflict', ok ? true : undefined, ok ? 8 : undefined], markup);
  }
});

test('ARIA parameter grids bind each row by column and check readable label associations', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const row = html => '<div role="row">' + html + '</div>';
  const end = (day, label = 'end') => '<span role="gridcell" aria-colindex="2" aria-labelledby="' + label + '">' + day + '</span>';
  const start = '<span role="gridcell" aria-colindex="1" aria-labelledby="start">10/01/2026</span>';
  const headers = row('<span id="start" role="columnheader">Start Date</span><span id="end" role="columnheader">End Date</span>');
  const params = body => '<h3 id="grid-caption">Report Parameters</h3><div role="grid" aria-labelledby="grid-caption">' +
    '<div role="rowgroup">' + headers + body + '</div></div>';
  const detail = '<div role="grid" aria-label="Detail Rows">' +
    row('<span role="columnheader">Patient ID</span><span role="columnheader">Patient Name</span><span role="columnheader">Date of Service</span>') +
    row('<span role="gridcell">000123</span><span role="gridcell">Service Dates: ' + wrong + '</span><span role="gridcell">10/01/2026</span>') + '</div>';
  const matched = row(end('10/02/2026') + start);
  const local = (day, visible = true) => '<section aria-label="Report Parameters"><span id="begin-label"' +
    (visible ? '' : ' hidden') + '>Start Date</span><span id="end-label">End Date</span><div role="table">' +
    row('<span role="cell" aria-labelledby="begin-label">10/01/2026</span><span role="cell" aria-labelledby="end-label">' + day + '</span>') + '</div></section>';
  for (const [markup, ok] of [
    [params(matched) + detail, true],
    [params(matched + row(start + end('10/01/2026'))) + detail, false],
    [params(row(start + end('10/02/2026', 'start'))) + detail, false],
    [params(row(start + end('10/02/2026') + '<span role="gridcell">01/01/2025</span>')) + detail, false],
    [params(matched.replace('role="row"', 'role="row" aria-rowindex="4"')) + detail, false],
    [detail + local('10/02/2026'), true],
    [detail + local('10/01/2026'), false],
    [detail + local('10/02/2026', false), false]
  ]) {
    await page.setContent('<p>' + period + '</p>' + markup);
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    assert.deepEqual([h.ok, h.catalog_scope_regions_revision], [ok, ok ? 8 : undefined], markup);
  }
});

test('operational dates and display choices cannot hide a selected report period', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const options = choice => table('<caption>Report Parameters</caption>' +
    cells('Include Drafts', choice) + cells('Start Date', '10/01/2026') + cells('End Date', '10/02/2026'));
  const footer = text => '<footer>' + text + '</footer>';
  const variants = [
    [footer('Fiscal Year: 07/01/2026 - 06/30/2027'), true],
    [footer('Report ran 11/23/2026 9:15 AM - 11/23/2026 9:16 AM'), true],
    [footer('Printed 11/23/2026 - Page 1 of 1'), true],
    [footer('Contract Period: 07/01/2026 - 06/30/2027<br>Since 01/01/2025'), false],
    [footer('Fiscal Year: 07/01/2026 - 06/30/2027, Reporting Period: ' + wrong), false],
    [footer('Reporting Month: January 2025'), false],
    [footer('Begin Date 10/01/2026 End Date 10/02/2026'), true],
    ['<div><b>Start Date</b><br>01/01/2025</div>', false],
    [table(cells('Start Date', '10/01/2026', 'End Date', '02/01/2025')), false],
    [options('No'), true],
    [options('Yes, for ' + wrong), false]
  ];
  for (const [tail, ok] of variants) {
    await page.setContent('<p>' + period + '</p>' + grid + tail);
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    assert.deepEqual([h.ok, h.catalog_scope_regions_revision], [ok, ok ? 8 : undefined], tail);
  }
});

test('patient selection language binds in prose and parameter cells while ordinary details stay intact', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const report of ['county-aid-code','discharge-reason']) {
    const spec = reportById(report), request = { ...filters, report };
    const heading = '<p>Parameters Selected: PATID: All, From: ' + window + '</p>';
    for (const [detail, tail, ok] of [
      [grid.replace('Example', 'Limited to patient 000123'), '', true],
      [grid, '<p>Run for client 000123</p>', false],
      [grid, '<p>Only chart 000123</p>', false],
      [grid, '<aside><div>Enter PATID:</div><div>000123</div></aside>', false],
      [grid, '<aside><div>Enter PATID:</div><div>All</div></aside>', true],
      [grid, table(cells('Patient Filter', '000123')), false],
      [grid, table('<caption>Selection Criteria</caption>' + cells('Selected PATID', 'All')), true],
      [grid, table('<caption>Selection Criteria</caption>' + cells('Selected PATID', '000123')), false],
      [grid, table('<caption>Other Settings</caption>' + cells('Start Date', '10/01/2026', 'Chart #', '000123')), false]
    ]) {
      await page.setContent(heading + detail + tail);
      const h = await readCatalogHeader(page, spec, request, { timeout: 3000 });
      assert.deepEqual([h.ok, h.patient_selector, h.catalog_scope_regions_revision],
        [ok, ok ? 'all' : 'conflict', ok ? 8 : undefined], tail);
    }
  }
});

test('footers outside a detail table must agree with the report header', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  for (const [footer, expected] of [[period, true], ['Date Range: 10/01/2026 - 10/09/2026', false]]) {
    await page.setContent('<section><p>' + period + '</p>' + grid + '<footer>' + footer + '</footer></section>');
    assert.equal((await readCatalogHeader(page, spec, filters)).ok, expected);
  }
  const tail = 'also includes 01/01/2025 - 02/01/2025';
  for (const [layout, expected] of [
    [grid + '<p>and 01/01/2025 - 02/01/2025</p>', false],
    [grid.replace('</table>', '<tr><td colspan="4">' + tail + '</td></tr></table>'), false],
    [grid.replace('Example', tail), true]
  ]) {
    await page.setContent('<p>' + period + '</p>' + layout);
    assert.equal((await readCatalogHeader(page, spec, filters)).ok, expected);
  }
});

test('a print timezone qualifies the timestamp only', () => {
  const spec = reportById(filters.report);
  for (const [zone, ok] of [['PST',true], ['UTC',true], ['(UTC-08:00)',true], ['(UTC+24:60)',false], ['PST through 11/30/2026',false]]) {
    assert.equal(headerChecks(period + '\nPrinted: 11/23/2026 9:15 AM ' + zone, filters, spec, true).ok, ok, zone);
  }
});

test('PATID followed by a hash and colon uses the entire patient selector label', () => {
  for (const report of ['county-aid-code','discharge-reason']) {
    const spec = reportById(report), request = { ...filters, report };
    for (const [value, expected] of [['N/A','all'],['000123','conflict']]) {
      const range = (report === 'county-aid-code' ? 'From: ' : '') + '10/01/2026 to 10/02/2026';
      const result = headerChecks('Parameters Selected: PATID #: ' + value + ', ' + range, request, spec, true);
      assert.equal(result.patient_selector, expected);
      assert.equal(result.ok, expected === 'all');
    }
  }
});

test('a text-only all-patient header cannot certify the structural region scan', async () => {
  const report = 'county-aid-code';
  const text = 'Parameters Selected: PATID: All, From: ' + window;
  const locator = { innerText: async () => text, locator: () => locator };
  const page = { getByText: matcher => typeof matcher === 'string' ? { count: async () => 0 } :
    { first: () => ({ waitFor: async () => {} }), count: async () => 1, nth: () => locator } };
  const result = await readCatalogHeader(page, reportById(report), { ...filters, report });
  assert.deepEqual([result.ok, result.patient_selector, result.catalog_scope_regions_checked], [true, 'all', undefined]);
});

test('later semantic footers check period and patient fields without treating detail as evidence', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const numbered = (n, header, footer, detail = grid) => '<section data-page-number="' + n + '">' +
    '<header><p>' + header + '</p><p>Page ' + n + ' of 2</p></header>' + detail + '<footer>' + footer + '</footer></section>';
  const read = async (html, report = filters.report) => {
    await page.setContent(html);
    return readCatalogHeader(page, reportById(report), { ...filters, report }, { timeout: 3000 });
  };
  for (const [value, expected] of [[window, true], [wrong, false]]) {
    const h = await read(numbered(1, period, '') + numbered(2, period, table(cells('Reporting Period:', value))));
    assert.equal(h.ok, expected);
  }
  for (const report of ['county-aid-code', 'discharge-reason']) {
    const header = 'Parameters Selected: PATID: N/A, From: ' + window;
    const base = numbered(1, header, '');
    const asDetail = grid.replace('Example', 'PATID: 000123');
    for (const [footer, expectedSelector] of [['PATID: All', 'all'], [table(cells('PATID:', '000123')), 'conflict']]) {
      const h = await read(base + numbered(2, header, footer, asDetail), report);
      assert.deepEqual([h.ok, h.patient_selector], [expectedSelector === 'all', expectedSelector]);
      assert.equal(h.catalog_scope_regions_checked, expectedSelector === 'all' ? true : undefined);
    }
    const otherBlock = '<hr><section>' + table(cells('Client ID:', '000123')) + grid + '</section>';
    assert.equal((await read(base + otherBlock, report)).patient_selector, 'conflict');
  }
});

test('numbered continuations without parameters can follow a verified first page', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const numbered = (n, html) => '<section class="page">' + html + '<p>Page ' + n + ' of 3</p></section>';
  const first = numbered(1, '<p>' + period + '</p>' + grid);
  const title = '<div>Progress Note Status Report Page 2 of 3</div>';
  const read = async html => {
    await page.setContent(html);
    return readCatalogHeader(page, spec, filters, { timeout: 3000 });
  };
  assert.equal((await read(first + numbered(2, title + grid) + numbered(3, '<p>Total Records: 2</p>'))).ok, true);
  assert.equal((await read(first + numbered(2, '<p>Reporting Period: ' + wrong + '</p>' + grid))).ok, false);
  assert.equal((await read('<header>Page 1 of 3</header><p>' + period + '</p>' + grid)).ok, true);
});

test('a report banner can put the period beside a title, page number, or print stamp', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const caption = cells('Patient Name', 'PATID', 'Date of Service');
  const record = cells('Example', '000123', '10/01/2026');
  const first = cells(period, '1 of 2', 'Printed: 11/23/2026 9:15 AM') + caption + record;
  const last = value => cells('Progress Note Status Report', 'Reporting Period: ' + value, 'Page 2 of 2', '') +
    caption + '<tr><td colspan="2">Record Count:</td><td>1</td></tr>';
  for (const [value, expected] of [[window, true], [wrong, false]]) {
    await page.setContent(table(first + last(value)));
    assert.equal((await readCatalogHeader(page, spec, filters)).ok, expected);
  }
});

test('standalone extensions must agree with the request and never borrow dates from a grid', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const read = async html => {
    await page.setContent('<section><p>' + period + '</p>' + html + '</section>');
    return readCatalogHeader(page, spec, filters, { timeout: 3000 });
  };
  for (const [suffix, expected] of [
    ['And the period ' + window, true], ['as well as ' + wrong, false],
    ['(and from 01/01/2025 to 02/01/2025)', false], ['Extended through 12/31/2026', false],
    ['Period ' + wrong, false], ['Start Date: 01/01/2025', false]
  ]) assert.equal((await read(grid + '<p>' + suffix + '</p>')).ok, expected, suffix);
  const comment = '<tr><td colspan="4">and ' + window + ' no-show</td></tr>';
  assert.equal((await read(grid.replace('</table>', comment + cells('000124', 'Example', '10/02/2026', 'Final') + '</table>'))).ok, true);
  assert.equal((await read(grid.replace('Example', 'Reporting Period: ' + wrong))).ok, true);
  for (const value of [window, wrong]) {
    assert.equal((await read(grid + '<dl><dt>Date Range</dt><dd>' + value + '</dd></dl>')).ok, value === window);
  }
  const stampedExtension = 'Printed: 11/23/2026 9:15 AM by Synthetic User through 12/31/2026';
  for (const line of [stampedExtension, stampedExtension + ' Page 3 of 3'])
    assert.equal((await read(grid + '<p>' + line + '</p>')).ok, false);
});

test('captioned parameter tables bind visible headings to every value row', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const dateColumns = '<thead><tr><th>Start Date</th><th>End Date</th></tr></thead>';
  const first = '<article><header><p>' + period + '</p></header>' + grid + '</article>';
  const layout = (rows, caption = 'Report Parameters') => first + '<article>' +
    table('<caption>' + caption + '</caption>' + dateColumns + '<tbody>' + rows + '</tbody>') + grid + '</article>';
  const correct = cells('10/01/2026', '10/02/2026'), different = cells('09/01/2026', '09/02/2026');
  for (const [html, ok] of [
    [layout(correct), true], [layout(different, 'Service Detail'), true], [layout(different), false],
    [layout(correct + different), false], [layout(cells('10/01/2026')), false],
    [layout('<tr><td>10/01/2026</td><td style="visibility:hidden">10/02/2026</td></tr>'), false]
  ]) {
    await page.setContent(html);
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    assert.deepEqual([h.ok, h.catalog_scope_regions_checked], [ok, ok ? true : undefined], html);
  }
});

test('independent patient parameters must bind all selector fields before scope is certified', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const parameters = (label, value) => '<footer>' + table('<caption>Report Parameters</caption>' +
    '<thead><tr><th>' + label + '</th><th>Start Date</th><th>End Date</th></tr></thead>' +
    '<tbody>' + cells(value, '10/01/2026', '10/02/2026') + '</tbody>') + '</footer>';
  const definition = (label, value) => '<article><header><dl><dt>' + label + '</dt>' +
    value + '</dl></header>' + grid + '</article>';
  for (const report of ['county-aid-code', 'discharge-reason']) {
    const spec = reportById(report), request = { ...filters, report };
    const first = '<article><header>Parameters Selected: PATID: N/A, From: ' + window + '</header>' + grid + '</article>';
    for (const [html, ok, selector] of [
      [definition('Client ID', '<dd>All</dd>'), true, 'all'],
      [definition('Client ID', '<dd>000123</dd>'), false, 'conflict'],
      [definition('PATID', '<dd hidden>000123</dd>'), false, 'omitted'],
      [definition('PATID', '<dd>All</dd><dd>000123</dd>'), false, 'omitted'],
      [definition('Member ID', '<dd>000123</dd>'), false, 'conflict'],
      [parameters('Patient ID', 'All'), true, 'all'],
      [parameters('Patient ID', ''), true, 'all'],
      [parameters('Patient ID', '000123'), false, 'conflict'],
      [parameters('Unknown Selector', '000123'), false, 'omitted'],
      [grid.replace('Example', '<dl><dt>Client ID</dt><dd>000123</dd></dl>'), true, 'all']
    ]) {
      await page.setContent(first + html);
      const h = await readCatalogHeader(page, spec, request, { timeout: 3000 });
      assert.deepEqual([h.ok, h.patient_selector, h.catalog_scope_regions_checked],
        [ok, selector, ok ? true : undefined], report + ' ' + html);
    }
  }
});

test('standalone split fields and explicit period prose are checked without reading detail dates', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const layouts = [
    dates => table(cells('Reporting Period', dates)),
    dates => table('<tr><th scope="row">Reporting Period</th><td>' + dates + '</td></tr>'),
    dates => '<div><div>Reporting Period</div><div>' + dates + '</div></div>',
    ...['For the period ', 'Reporting period from ', 'Period Covered: ', 'Covering ', 'Dates: '].map(prefix =>
      dates => '<footer>' + prefix + dates.replace(' - ', ' through ') + '</footer>')
  ];
  for (const layout of layouts) for (const dates of [window, wrong]) {
    await page.setContent('<p>' + period + '</p>' + grid + layout(dates));
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    assert.deepEqual([h.ok, h.catalog_scope_regions_checked], [dates === window, dates === window || undefined], layout(dates));
  }
  const detail = grid.replace('Example', '<span>Reporting Period</span><span>' + wrong + '</span>')
    .replace('Final', 'For the period ' + wrong);
  await page.setContent('<p>' + period + '</p>' + detail);
  assert.equal((await readCatalogHeader(page, spec, filters)).catalog_scope_regions_checked, true);
});

test('separated patient selectors and selected-subject prose cannot certify all patients', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const subject = 'FICTIONAL, PERSON (00123)';
  const detail = grid.replace('Example', '<span>Client ID</span><span>00123</span>')
    .replace('Final', 'Report run for client ' + subject);
  for (const report of ['county-aid-code', 'discharge-reason']) {
    const spec = reportById(report), request = { ...filters, report };
    const first = '<header>Parameters Selected: PATID: All, From: ' + window + '</header>';
    for (const [html, ok] of [
      [grid + '<div><div>Client ID</div><div>All</div></div>', true],
      [grid + table(cells('PATID', 'N/A')), true],
      [grid + '<footer>Selected Patient: All</footer>', true],
      [grid + '<div><div>Client ID</div><div>00123</div></div>', false],
      [grid + table(cells('PATID', '00123')), false],
      [grid + table(cells('Selected Patient', subject)), false],
      [grid + '<div>Selected Patient: ' + subject + '</div>', false],
      [grid + '<div>Report run for client ' + subject + '</div>', false],
      [detail, true]
    ]) {
      await page.setContent(first + html);
      const h = await readCatalogHeader(page, spec, request, { timeout: 3000 });
      assert.deepEqual([h.ok, h.patient_selector, h.catalog_scope_regions_checked],
        [ok, ok ? 'all' : 'conflict', ok || undefined], report + ' ' + html);
    }
  }
});

test('scope verification checks complete intervals and paired endpoints outside the grid', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const layouts = [
    (a, b) => '<p>The batch covers ' + a + ' through ' + b + '</p>',
    (a, b) => '<p>The printed batch encompasses ' + a + ' through ' + b + '</p>',
    (a, b) => '<footer>' + a + ' - ' + b + '</footer>',
    (a, b) => '<footer>Begin: ' + a + ' End: ' + b + '</footer>',
    (a, b) => '<dl><dt>Start</dt><dd>' + a + '</dd><dt>End</dt><dd>' + b + '</dd></dl>',
    (a, b) => '<footer>' + table('<tr><th>From</th><th>To</th></tr>' + cells(a, b)) + '</footer>'
  ];
  const read = async html => {
    await page.setContent('<p>' + period + '</p>' + html);
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    return [h.ok, h.catalog_scope_regions_checked, h.catalog_scope_regions_revision];
  };
  for (const layout of layouts) {
    assert.deepEqual(await read(grid + layout('10/01/2026', '10/02/2026')), [true, true, 8]);
    assert.deepEqual(await read(grid + layout('09/01/2026', '09/02/2026')), [false, undefined, undefined]);
  }
  assert.deepEqual(await read(grid + '<footer>Through 10/02/2026</footer>'), [true, true, 8]);
  assert.deepEqual(await read(grid + '<footer>Thru: 10/31/2026</footer>'), [false, undefined, undefined]);
  assert.deepEqual(await read(grid.replace('Example', 'Service Dates ' + wrong)), [true, true, 8]);
  assert.deepEqual(await read(grid.replace('Example', '<span>' + wrong + '</span>')), [true, true, 8]);
  assert.deepEqual(await read(grid + '<footer>' + table('<tr><th>From</th><th>To</th></tr>' +
    cells('10/01/2026')) + '</footer>'), [false, undefined, undefined]);
});

test('a County detail group count must agree with the adjacent displayed records', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const report = 'county-aid-code', spec = reportById(report), request = { ...filters, report };
  const caption = cells('Patid-Ep', 'Eligibility Period', '271 Posted Date', 'Eligibility Info');
  const entry = id => cells(id + '-1', '10/2026', '10/01/2026', 'Active Coverage');
  const total = (id, count) => '<tr><td colspan="4">PATID: ' + id + ' Records: ' + count + '</td></tr>';
  const first = entry('000123') + total('000123', 1);
  const last = entry('000124') + total('000124', 1);
  const header = '<p>Parameters Selected: PATID: All, From: ' + window + '</p>';
  for (const [html, ok] of [
    [table(caption + first + last), true],
    [table(caption + first + entry('000124') + total('000124', 2)), false],
    [table(caption + first + entry('000124') + total('000123', 1)), false],
    [table(caption + last), true],
    [table(caption + entry('000124') + total('000125', 1)), false],
    [table(caption + entry('000124') + total('000124', 2)), false],
    [table(caption + first + last) + '<p>Filtered to PATID 000124</p>', false],
    [table(caption + first + last) + '<footer>Chart 000124 only</footer>', false]
  ]) {
    await page.setContent(header + html);
    const h = await readCatalogHeader(page, spec, request, { timeout: 3000 });
    assert.deepEqual([h.ok, h.catalog_scope_regions_revision], [ok, ok ? 8 : undefined], html);
  }
});

test('complete checks bind parameter fields equally for visible table naming mechanisms', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const heading = '<h3 id="scope-name">Report Parameters</h3>';
  const dateColumns = '<thead><tr><th>Start Date</th><th>End Date</th></tr></thead>';
  const rows = end => dateColumns + '<tbody>' + cells('10/01/2026', end) + '</tbody></table>';
  const tables = [
    '<table><caption>Report Parameters</caption>',
    '<table aria-label="Report Parameters">',
    heading + '<table aria-labelledby="scope-name">',
    '<h3 id="scope-name">Report</h3><span id="scope-kind">Parameters</span><table aria-labelledby="scope-name scope-kind">',
    '<h3>Report Parameters</h3><table>'
  ];
  const read = async tail => {
    await page.setContent('<article><header><p>' + period + '</p></header>' + grid + '</article><article>' + tail + '</article>');
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    return [h.ok, h.catalog_scope_regions_checked, h.catalog_scope_regions_revision];
  };
  for (const table of tables) {
    assert.deepEqual(await read(table + rows('10/02/2026') + grid), [true, true, 8], table);
    assert.deepEqual(await read(table + rows('10/01/2026') + grid), [false, undefined, undefined], table);
  }
  const named = heading + '<table aria-labelledby="scope-name">' + dateColumns + '<tbody>';
  assert.deepEqual(await read(named + cells('10/01/2026', '10/02/2026') + cells('10/01/2026', '10/01/2026') +
    '</tbody></table>' + grid), [false, undefined, undefined]);
  assert.deepEqual(await read(named + '<tr style="visibility:hidden"><td style="visibility:visible">10/01/2026</td><td>10/02/2026</td></tr>' +
    cells('10/01/2026', '10/02/2026') + '</tbody></table>' + grid), [false, undefined, undefined]);
  const detail = grid.replace('<table>', '<table aria-labelledby="detail-name">').replace('Example', 'Reporting Period: ' + wrong);
  assert.deepEqual(await read('<h4 id="detail-name">Detail Rows</h4><h3>Report Parameters</h3>' + detail), [true, true, 8]);
});

test('referenced and adjacent parameter tables check patient selectors independently from detail rows', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const report of ['county-aid-code', 'discharge-reason']) {
    const spec = reportById(report), request = { ...filters, report };
    const header = '<header>Parameters Selected: PATID: All, From: ' + window + '</header>';
    const read = async tail => {
      await page.setContent('<article>' + header + grid + '</article><article>' + tail + grid + '</article>');
      const h = await readCatalogHeader(page, spec, request, { timeout: 3000 });
      return [h.ok, h.patient_selector, h.catalog_scope_regions_revision];
    };
    const columns = '<thead><tr><th>Patient ID</th><th>Start Date</th><th>End Date</th></tr></thead>';
    for (const label of ['<h3 id="patient-scope">Report Parameters</h3><table aria-labelledby="patient-scope">',
      '<h3>Report Parameters</h3><table>']) {
      const fields = value => label + columns + '<tbody>' + cells(value, '10/01/2026', '10/02/2026') + '</tbody></table>';
      assert.deepEqual(await read(fields('All')), [true, 'all', 8]);
      assert.deepEqual(await read(fields('00123')), [false, 'conflict', undefined]);
    }
  }
});

test('plain cells and optional report metadata still bind every declared date', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  const layouts = [
    end => '<table><caption>Report Parameters</caption>' + cells('<b>Start Date:</b>', '10/01/2026') + cells('End Date', end) + '</table>',
    end => '<table><caption>Parameters</caption><tr><th colspan="4">Dates</th></tr>' +
      cells('Start Date', 'End Date', 'Note Status', 'Sort By') + cells('10/01/2026', end, 'All', 'Patient Name') + '</table>',
    end => table('<tr><td colspan="2">Report Parameters</td></tr>' + cells('From', 'To') + cells('10/01/2026', end)),
    end => '<aside><label>Start Date</label><input readonly value="10/01/2026">' +
      '<label for="end-value">End Date</label><input id="end-value" type="date" readonly value="2026-10-' + end.slice(3,5) + '"></aside>'
  ];
  for (const layout of layouts) for (const end of ['10/02/2026','10/01/2026']) {
    await page.setContent('<p>'+period+'</p>'+grid+layout(end));
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    assert.deepEqual([h.ok,h.catalog_scope_regions_revision], [end === '10/02/2026',end === '10/02/2026' ? 8 : undefined], layout(end));
  }
});

test('viewer date precision and explicit bounds still reject contradictory filters', async t => {
  const browser = await catalogBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), spec = reportById(filters.report);
  for (const [text, ok] of [
    ['10/01/26 12:00 AM - 10/02/26 11:59 PM',true],
    ['10/01/2026 00:00 - 10/02/2026 23:59',true],
    ['10/01/2026 00:00 - 10/02/2026 23:59:00',false],
    ['10/01/26 12:00 AM - 10/01/26 11:59 PM',false],
    ['Between 10/01/26 and 10/02/26',true],
    ['Between 10/01/26 and 10/01/26',false],
    ['Start Date &gt;= 10/01/26',true],
    ['Start Date &gt; 10/01/26',false],
    ['Start Date &gt;= 10/02/26',false]
  ]) {
    await page.setContent('<p>'+period+'</p>'+grid+'<footer>'+text+'</footer>');
    const h = await readCatalogHeader(page, spec, filters, { timeout: 3000 });
    assert.deepEqual([h.ok,h.catalog_scope_regions_revision],[ok,ok ? 8 : undefined],text);
  }
});

test('a structural header scope carrying many detail rows is examined to its end', () => {
  const spec = reportById('progress-note-status');
  const v = { report: spec.id, start_date: '2026-11-10', end_date: '2026-11-23', programs: ['Synthetic Site'], format: 'csv' };
  const head = 'Program: (), Date Range: 11/10/2026 - 11/23/2026\nPatient ID\tPatient Name\tDate of Service\tStatus\n';
  const rows = Array.from({ length: 120 }, (_, i) => `00${100 + i}\tFictional Person\t11/12/2026\tFinal`).join('\n');
  assert.equal(headerChecks(head + rows, v, spec, true).ok, true);
  assert.equal(headerChecks(head + rows + '\nDate Range: 10/01/2025 - 10/02/2025', v, spec, true).ok, false);
  assert.equal(headerChecks(head.replace('11/10/2026', '11/01/2026') + rows, v, spec, true).ok, false);
  // Cell-per-line rows with a time-of-service cell.
  const cells = Array.from({ length: 40 }, (_, i) => ['00' + (100 + i), 'Fictional Person', '11/12/2026', '10:30 AM', 'Final'].join('\n')).join('\n');
  assert.equal(headerChecks(head + cells, v, spec, true).ok, true);
  assert.equal(headerChecks(head + cells + '\n12:00 AM 10/01/2025', v, spec, true).ok, false);
});
