import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogBrowser, filters } from './catalog-browser.fixture.mjs';
import { reportById } from './catalog.mjs';
import { headerChecks, readCatalogHeader } from './report-header.mjs';

const grid = '<table><tr><th>Patient ID</th><th>Patient Name</th><th>Date of Service</th><th>Status</th></tr><tr><td>000123</td><td>Example</td><td>10/01/2026</td><td>Final</td></tr></table>';
const period = 'Date Range: 10/01/2026 - 10/02/2026';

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
