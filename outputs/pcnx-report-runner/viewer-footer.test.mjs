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
  assert.deepEqual([result.ok, result.patient_selector, result.patient_scope_regions_checked], [true, 'all', undefined]);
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
      assert.equal(h.patient_scope_regions_checked, expectedSelector === 'all' ? true : undefined);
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
