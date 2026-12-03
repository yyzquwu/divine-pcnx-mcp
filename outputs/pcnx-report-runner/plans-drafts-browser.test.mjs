// 0.18.45 workstream B: the Problem List Reminder future-date prompt in a local headless page (no network; invented values only).
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { browserLease } from './browser-fixture.mjs';
import { reportDateConfirmation } from './report-date-confirmation.mjs';
import { verifyReportDates } from './report-dates.mjs';
import { ReportError, origin, dateText, provider } from './report.mjs';
import { reportById } from './catalog.mjs';

const spec = reportById('problem-list-reminder');
const request = { report: 'problem-list-reminder', date_basis: 'next-review', start_date: '2026-11-12', end_date: '2026-12-31', programs: ['ALL'], format: 'csv' };
const warning = () => '<div role="alertdialog"><p>Future date entered.</p><button onclick="window.ack=(window.ack||0)+1;this.parentNode.remove()">OK</button><button onclick="window.cancelled=true">Cancel</button></div>';
const form = (basis = 'Review') => `<input aria-label="${spec.start}" value="11/12/2026"><input aria-label="${spec.end}" value="12/31/2026"><input aria-label="${spec.patient}" value=""><div class="p-dropdown"><input role="combobox" aria-label="${spec.basis_label}"><span class="p-dropdown-label">${basis}</span></div><div role="option" class="ui-state-highlight">${provider}</div><button id="nxSubmitButton_${spec.form_id}">Process</button>`;
async function fixture(t, html) {
  const browser = await browserLease({ channel: 'chrome', headless: true }); t.after(() => browser.close());
  const ctx = await browser.newContext(), page = await ctx.newPage();
  await ctx.route('**/*', r => r.fulfill({ contentType: 'text/html', body: html })); await page.goto(origin + '/#/form/report');
  const review = () => new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'review', 409);
  return { page, make: (v = request) => reportDateConfirmation({ runner: { ctx, page }, page, spec, request: v, origin, dateText, provider, review, today: '2026-11-11' }) };
}
const add = (page, html) => page.locator('body').evaluate((b, h) => b.insertAdjacentHTML('beforeend', h), html);

test('Problem List: the exact future-date prompt is acknowledged once per future field, a third prompt holds for review', async t => {
  const f = await fixture(t, form() + warning()), gate = f.make();
  assert.equal(gate.eligible, true);
  assert.equal(await gate.check(), true);
  await add(f.page, warning()); assert.equal(await gate.check(), true);
  assert.equal(await f.page.evaluate(() => window.ack), 2);
  await add(f.page, warning()); await assert.rejects(gate.check(), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED');
  assert.equal(await f.page.evaluate(() => window.ack), 2); assert.equal(await f.page.evaluate(() => window.cancelled), undefined);
});

test('Problem List: only one future field allows one acknowledgement; a different Report Type value is never acknowledged', async t => {
  const f = await fixture(t, form().replace('value="11/12/2026"', 'value="11/01/2026"') + warning()), gate = f.make({ ...request, start_date: '2026-11-01' });
  assert.equal(await gate.check(), true);
  await add(f.page, warning()); await assert.rejects(gate.check(), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED');
  assert.equal(await f.page.evaluate(() => window.ack), 1);
  const g = await fixture(t, form('Update') + warning());
  await assert.rejects(g.make().check(), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED');
  assert.equal(await g.page.evaluate(() => window.ack), undefined);
});

test('Problem List: retained dates, blank counselor and Report Type are verified before Process', async t => {
  const f = await fixture(t, form()), mismatch = () => { throw new ReportError('FILTER_MISMATCH', 'x', 502); };
  await verifyReportDates(f.page, spec, request, { dateText, mismatch });
  await assert.rejects(verifyReportDates(f.page, spec, { ...request, date_basis: 'next-update' }, { dateText, mismatch }), e => e.code === 'FILTER_MISMATCH');
  const g = await fixture(t, form().replace(`aria-label="${spec.patient}" value=""`, `aria-label="${spec.patient}" value="Someone"`));
  await assert.rejects(verifyReportDates(g.page, spec, request, { dateText, mismatch }), e => e.code === 'FILTER_MISMATCH');
});
