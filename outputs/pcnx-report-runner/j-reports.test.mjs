// Workstream J (Nov 12 2026): catalog header verification and diagnostics, Document Status default, title override, discovery
// vocabulary. All names, identifiers and dates below are invented.
import './test-routing-exemption.mjs';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { maskTemplate, validTemplate, dateShapes, headingAlternatives, headerChecks, headerDiagnostic, headerShape, readCatalogHeader, readControlDefaults, vocabularyLabel, HEADER_WORDS } from './report-header.mjs';
import { configureTitleOverrides, titleOverrides, withTitleOverride, validReportTitle as localTitleRule } from './report-title-overrides.mjs';
import { validReportTitle, titleForms, titleAliases, readVocabulary, readSelectVocabulary, vocabularyResult } from './discovery.mjs';
import { EXPECTED, expectedFor } from './discovery-expected.mjs';
import { reportFailure } from './report-diagnostics.mjs';
import { reportById, reports, publicReports } from './catalog.mjs';
import { validate, headerMatches, HOME_BLOCKERS } from './report.mjs';
import { dateFields } from './report-dates.mjs';
import { inspectCsv } from './csv.mjs';
import {catalogFormProof} from './catalog-form-proof.mjs';
import { todayPacific } from './catalog-plans-drafts.mjs';

const plan = reportById('problem-list-reminder'), drafts = reportById('documents-in-draft');
const pv = { report: 'problem-list-reminder', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'csv', date_basis: 'next-review' };
const dv = { report: 'documents-in-draft', start_date: '2026-01-01', end_date: '2026-11-10', programs: ['ALL'], format: 'csv' };
// Invented hostile strings: names, IDs, DOBs, names that are also month or vocabulary-looking words, non-ASCII, control characters.
const HOSTILE = ['Zyxwvut, Qorbal (0045127) DOB 03/14/1961', 'May Junebright 1/2/1950 PATID 99887766', 'Ñuñez-Ørsted, José 1961-03-14',
  'Aprilia Augustine (000123) Oct 3, 1958', 'Review Rangeworth\u0000‮ 12345', 'DATE of birth: 7/4/1976 Client: Pembrook, Ilsa'];
const SECRETS = ['Zyxwvut', 'Qorbal', '0045127', '1961', 'Junebright', '99887766', 'José', 'Ørsted', 'Aprilia', 'Augustine', '000123', '1958', 'Rangeworth', '12345', '1976', 'Pembrook', 'Ilsa', 'May', 'June', 'Oct'];

test('masking: hostile invented names, IDs and DOBs never survive; vocabulary words and shapes do', () => {
  for (const s of HOSTILE) {
    const m = maskTemplate(s);
    for (const x of SECRETS) assert.equal(m.includes(x), false, `${x} leaked from ${JSON.stringify(s)} -> ${m}`);
    assert.equal(validTemplate(m), true, m);
    assert.doesNotMatch(m, /[0-8]/);
    assert.ok(m.length <= 120);
  }
  assert.equal(maskTemplate('Report Type: Review  Begin Date: 10/01/2026 End Date: 10/31/2026'), 'Report Type: Review Begin Date: 99/99/9999 End Date: 99/99/9999');
  assert.equal(maskTemplate('Date Range: October 1, 2026 through Oct 31, 2026'), 'Date Range: {Month} 9, 9999 through {Month} 99, 9999');
  assert.equal(maskTemplate('Patient: Smith, John (12345)'), 'AAAAAAA: AAAAA, AAAA (99999)');
  assert.equal(maskTemplate('x'.repeat(500)).length, 0); // one token longer than the bound is dropped, never cut into a partial
  assert.ok(maskTemplate('Ab '.repeat(200)).length <= 120);
  // The sanitizer refuses anything that is not a masked template.
  for (const raw of [...HOSTILE, 'Report Type: Review Smith', 'Mon', 'AAAa', 'Date 1', '{Month}x']) assert.equal(validTemplate(raw), false, raw);
  // Every allowlisted word is fixed vocabulary; none is a month name.
  assert.equal(HEADER_WORDS.some(w => /^(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)$/i.test(w)), false);
});

test('date shapes and heading alternatives', () => {
  assert.deepEqual(dateShapes('Begin 10/01/2026, run 2026-11-12, Oct 1, 2026 and 1-Oct-2026'), ['99/99/9999', '9999-99-99', 'AAA 9, 9999', '9-AAA-9999']);
  assert.deepEqual(dateShapes(HOSTILE.join(' ')).every(s => /^[A9 ,.\/-]+$/.test(s)), true);
  assert.equal(dateShapes('1/1/2026 '.repeat(50)).length, 8);
  assert.deepEqual(headingAlternatives(plan.heading).length, 5);
  assert.deepEqual(headingAlternatives('a|(b|c)|[|]d|e\\|f'), ['a', '(b|c)', '[|]d', 'e\\|f']);
});

test('header checks: exact dates (standalone M/D/YYYY), labelled basis, both basis wordings refused; documents need start and end', () => {
  const ok = 'Problem List Reminder Report\nReport Type: Review\nBegin Date: 10/1/2026\nEnd Date: 10/31/2026';
  assert.deepEqual(headerChecks(ok, pv, plan), { ok: true, start_date: true, end_date: true, basis: true });
  assert.equal(headerChecks(ok.replace('Review', 'Update'), pv, plan).basis, false);
  assert.equal(headerChecks(ok.replace('Review', 'Update'), { ...pv, date_basis: 'next-update' }, plan).ok, true);
  // The unlabelled word is not enough (a column header such as "Next Review Date" must not confirm the basis).
  assert.equal(headerChecks('Begin Date: 10/1/2026 End Date: 10/31/2026 Next Review Date Next Update Date', pv, plan).basis, false);
  assert.equal(headerChecks(ok + '\nReport Type: Update', pv, plan).ok, false);
  assert.equal(headerChecks(ok.replace('10/1/2026', '110/1/2026'), pv, plan).start_date, false);
  assert.equal(headerChecks(ok.replace('10/31/2026', '10/31/20261'), pv, plan).end_date, false);
  assert.equal(headerChecks(ok.replace('10/1/2026', 'Oct 1, 2026'), pv, plan).ok, false); // other formats are not accepted
  assert.equal(headerChecks(ok.replace('10/1/2026', '2026-10-01'), pv, plan).ok, false);
  assert.equal(headerChecks('Start Date: 1/1/2026', dv, drafts).ok, false);
  assert.deepEqual(headerChecks('Enter Start Date: 01/01/2026 Enter End Date: 11/10/2026', dv, drafts), { ok: true, start_date: true, end_date: true, basis: null });
  const dates = 'Enter Start Date: 01/01/2026\nEnter End Date: 11/10/2026';
  for (const footer of [' Printed: 11/23/2026', '\nPrint Date: 11/23/2026', '\nGenerated: 11/23/2026 09:15',
    '\nRun Date/Time: 11/23/2026 9:15 AM', '\n11/23/2026 9:15 AM',
    '\nPrinted: 11/23/2026 9:15 AM\tPage 1 of 3', '\nPage 1 of 3 Printed: 11/23/2026 9:15 AM',
    '\nPrinted on 11/23/2026 at 9:15 AM by Synthetic User', '\nPrinted: 11/23/2026 9:15 AM (PST)',
    '\nRun Date: 11/23/2026 Run Time: 9:15 AM',
    '\nSynthetic row\t03/14/1961', '\nZyxwvut, Qorbal (0045127)\n03/14/1961']) {
    assert.equal(headerChecks(dates + footer, dv, drafts).ok, true, footer);
  }
  assert.equal(headerChecks(dates + '\nand 01/01/2025 - 11/10/2025', dv, drafts).ok, false);
  for(const extra of [' Printed: 11/23/2026 and 01/01/2025 - 11/10/2025',
    '\nPrinted: and 01/01/2025 - 11/10/2025', '\nReport Date: 02/31/2026', '\n11/23/2026', '\n12:00 PM',
    '\nPrinted: 11/23/2026 9:15 AM by Synthetic User to Dec 31 2026',
    '\nPrinted: 11/23/2026 9:15 AM (PST) and 12/31/2026',
    '\nRun Date: 11/23/2026 Run Time: 9:71 AM Page 1 of 3',
    '\nPrinted: 11/23/2026 9:15 AM Page 3 of 3 to 12/31/2026',
    '\nPrinted: 02/31/2026 9:15 AM Page 1 of 3', '\nPrinted: 11/23/2026 9:15 AM Page 3 of 2',
    '\nSynthetic row\t03/14/1961\nand 01/01/2025 - 11/10/2025', '\nSynthetic row\t03/14/1961\n, 12/31/2026',
    '\nClient Name\nUnknown caption\tthrough 12/31/2026', '\nPlus\t12/01/2026 - 12/31/2026']){
    assert.equal(headerChecks(dates + extra,dv,drafts).ok,false,extra);
  }
  assert.equal(headerChecks('Enter Start Date: 01/01/2026\nZyxwvut, Qorbal (0045127)\nEnd Date: 11/10/2026', dv, drafts).ok, false);
  assert.equal(headerChecks(dates.replace('11/10/2026', '11/10/2026 11:59:59 PM'), dv, drafts).ok, true);
  assert.equal(headerChecks(dates.replace('11/10/2026', '11/10/2026 12:00 PM'), dv, drafts).ok, false);
  // headerMatches for every other report is unchanged.
  assert.equal(headerMatches('Date Range: 1/1/2026 - 1/31/2026', { report: 'progress-note-status', start_date: '2026-01-01', end_date: '2026-01-31' }), true);
  assert.equal(headerMatches('Date Range: 1/1/2026', { report: 'progress-note-status', start_date: '2026-01-01', end_date: '2026-01-31' }), false);
});

test('diagnostic: built from hostile header texts it carries only templates, shapes, counts and flags, and survives reportFailure twice', () => {
  const matches = HOSTILE.map((s, i) => ({ own: `Report Type: ${s}`, parent: `Report Type: ${s}\nBegin Date: 10/01/2026\n${HOSTILE[(i + 1) % HOSTILE.length]}` }));
  const raw = headerDiagnostic({ spec: plan, count: 9, matches: [...matches, ...matches], empty: true, checks: { start_date: true, end_date: false, basis: null } });
  const once = reportFailure({ primary_stage: 'verify_report_header', primary_code: 'REPORT_MISMATCH', header: raw });
  const twice = reportFailure({ ...once, attempt: 1 });
  assert.deepEqual(twice.header, once.header);
  const h = once.header, json = JSON.stringify(once);
  for (const x of SECRETS) assert.equal(json.includes(x), false, `${x} leaked`);
  assert.deepEqual([h.matches, h.read, h.no_data_marker, h.parent_read, h.elements.length], [9, 8, true, true, 8]);
  assert.deepEqual(h.checks, { start_date: true, end_date: false, basis: null });
  assert.deepEqual(h.elements[0].alternatives, [2]);
  assert.ok(h.elements[0].own.template.startsWith('Report Type: '));
  assert.ok(h.elements[0].parent.lines.includes('Begin Date: 99/99/9999'));
  assert.ok(h.elements.every(e => e.parent.lines.length <= 12 && e.parent.lines.every(l => validTemplate(l))));
  // A forged raw diagnostic cannot smuggle text through the sanitizer.
  const forged = reportFailure({ header: { matches: 1e9, elements: [{ alternatives: [0, 'x', 99], own: { template: 'Zyxwvut Qorbal', length: -1, date_shapes: ['03/14/1961', '99/99/9999'] }, parent: { lines: ['Smith', 'AAAA'], date_shapes: [] } }], checks: { start_date: 'yes' }, extra: 'Zyxwvut' } }).header;
  assert.deepEqual(forged, { matches: 1000, read: 0, no_data_marker: false, parent_read: false, checks: { start_date: null, end_date: null, basis: null }, elements: [{ alternatives: [0], own: { length: 0, template: '?', date_shapes: ['99/99/9999'] }, parent: { length: 0, lines: ['?', 'AAAA'], date_shapes: [] } }] });
});

async function browserPage(t, html) {
  const ctx = await (await fixtureBrowser()).newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.setContent(html);
  return page;
}
// Invented report viewer layouts: the basis and the dates in different header lines, then a body with invented rows.
const body = '<table><tr><td>PATID</td><td>Last Name</td><td>Next Review Date</td></tr><tr><td>0045127</td><td>Zyxwvut</td><td>10/15/2026</td></tr></table>';
const split = '<div id="h"><div><span>Report Type:</span> <span>Review</span> <span>Program(s):</span></div></div><div id="d"><div><span>Begin Date:</span> <span>10/01/2026</span> <span>End Date:</span> <span>10/31/2026</span></div></div>' + body;
const draftDateRows = '<tr><td>Enter Start Date:</td><td>01/01/2026</td></tr><tr><td>Enter End Date:</td><td>11/10/2026</td></tr>';
const draftTitleRow = '<tr><th colspan="2">Documents in Draft</th></tr>';
const draftProviderRow = '<tr><th scope="row">Provider</th><td>Fictional Organization</td></tr>';

test('browser: split header lines pass only when combined; .first()-only text would not; failure diagnostic is masked', async t => {
  const page = await browserPage(t, split);
  const first = await page.getByText(new RegExp(plan.heading, 'i')).first().locator('..').innerText();
  assert.equal(headerMatches(first, pv), false); // what 0.18.46 read
  const h = await readCatalogHeader(page, plan, pv, { timeout: 2000 });
  assert.equal(h.ok, true, h.text); assert.equal(h.diagnostic, null); assert.equal(h.empty, false);
  const bad = await readCatalogHeader(page, plan, { ...pv, end_date: '2026-11-30' }, { timeout: 2000 });
  assert.equal(bad.ok, false);
  const d = reportFailure({ header: bad.diagnostic }).header, json = JSON.stringify(d);
  assert.deepEqual(d.checks, { start_date: true, end_date: false, basis: true });
  assert.ok(d.matches >= 3 && d.elements.length === d.read);
  for (const x of ['Zyxwvut', '0045127', 'Review Date']) assert.equal(json.includes(x), false);
  assert.ok(d.elements.some(e => e.parent.lines.some(l => l.includes('Begin Date: 99/99/9999'))), json);
  const empty = await browserPage(t, '<div><span>Report Type:</span> Update</div><p>No Data Found for Selected Parameters</p>');
  const e = await readCatalogHeader(empty, plan, pv, { timeout: 2000 });
  assert.equal(e.ok, false); assert.equal(reportFailure({ header: e.diagnostic }).header.no_data_marker, true);
  // Documents in Draft: start and end dates under the live form's labels.
  const doc = await browserPage(t, '<div><div>Enter Start Date: 01/01/2026</div><div>Enter End Date: 11/10/2026</div></div>' + body);
  assert.equal((await readCatalogHeader(doc, drafts, dv, { timeout: 2000 })).ok, true);
  assert.equal((await readCatalogHeader(doc, drafts, { ...dv, start_date: '2026-01-02' }, { timeout: 2000 })).ok, false);

  // Both label/value rows and the column/detail rows can share one table.
  const detailRows = '<tr><th>Unknown heading A</th><th>Unknown heading B</th></tr>' +
    '<tr><td>Fictional detail</td><td>End Date: 11/09/2026</td></tr>';
  const draftTable = async (rows, detail = detailRows) => {
    await doc.setContent('<table>' + rows + detail + '</table>');
    return (await readCatalogHeader(doc, drafts, dv, { timeout: 2000 })).ok;
  };
  for (const banner of ['', draftTitleRow.replaceAll('th', 'td'), draftTitleRow, draftProviderRow,
    draftProviderRow.replace('<th scope="row">', '<td>').replace('</th>', '</td>'),
    draftProviderRow.replace('<tr>', '<tr><td></td>'),
    '<tr><th>' + drafts.form + '</th></tr>' + draftProviderRow]) {
    assert.equal(await draftTable(banner + draftDateRows), true, banner);
  }
  assert.equal(await draftTable(draftTitleRow + draftProviderRow + draftDateRows.replace('11/10/2026', '')), false);
  assert.equal(await draftTable(draftTitleRow + draftDateRows + draftProviderRow +
    '<tr><th scope="row">Additional</th><td>01/01/2025 – 02/01/2025</td></tr>'), false);
  const reordered = '<tr><td>Provider</td><td>Patient ID</td></tr><tr><td>Fictional</td><td>End Date: 11/10/2026</td></tr>';
  const spanningColumn = '<tr><th scope="col" colspan="2">Unknown heading</th></tr>' +
    '<tr><td>Fictional</td><td>End Date: 11/10/2026</td></tr>';
  const providerColumn = reordered.replace('<td>Provider</td><td>Patient ID</td>', '<th>Provider</th><th>Unknown heading</th>');
  assert.equal(await draftTable(draftTitleRow + draftDateRows.replace('11/10/2026', ''), reordered), false);
  assert.equal(await draftTable(draftTitleRow + draftDateRows.replace('11/10/2026', ''), spanningColumn), false);
  assert.equal(await draftTable(draftTitleRow + draftDateRows.replace('11/10/2026', ''), providerColumn), false);
  assert.equal(await draftTable(draftTitleRow + draftDateRows, reordered.replace('11/10/2026', '11/09/2026')), true);
  assert.equal(headerChecks('Parameters Selected:\nProvider\t01/01/2026 - 11/10/2026', dv, drafts).ok, false);
  assert.equal(headerChecks('Date Range: 01/01/2026 - 11/10/2026\nProvider\tFictional Organization\n12:00 PM', dv, drafts).ok, false);

  // The same viewer entry point handles the complete catalog, including the
  // legacy parameter lines and every selectable date basis.
  const us = '10/01/2026 - 10/02/2026';
  const titles = {
    'census': 'Provider Site Admission Dates: ',
    'county-aid-code': 'Parameters Selected: PATID: N/A, Provider: Fictional, From: ',
    'discharge-reason': 'Parameters Selected: PATID, ',
    'financial-eligibility-change': 'Changes for ',
  };
  const diagnosticBasis = { 'diagnosis-date': 'Diagnosis Date', 'diagnosis-entry': 'Submission Date' };
  for (const spec of reports) {
    for (const basis of Object.keys(spec.date_bases ?? { '': '' })) {
      const filters = validate({ ...pv, report: spec.id, end_date: '2026-10-02', date_basis: basis || undefined, format: spec.history ? 'xlsx' : 'csv' });
      const choice = diagnosticBasis[basis] ?? spec.date_bases?.[basis];
      const label = spec.id === 'diagnosis-history' ? 'Parameters Selected: ' + choice + ', ' :
        spec.id === 'authorization-status' ? 'Date Selector: ' + choice + ', Date Range: ' :
        spec.id === 'problem-list-reminder' ? 'Report Type: ' + choice + '<br>Date Range: ' : (titles[spec.id] ?? 'Date Range: ');
      for (const [suffix, ok] of [
        [' Print Date: 11/23/2026', true],
        ['<br>Printed: and 01/01/2025 - 02/01/2025', false],
        ['<br>Printed: 11/23/2026<br>and 01/01/2025 - 02/01/2025', false]
      ]) {
        await doc.setContent('<header><div>' + label + us + suffix + '</div></header>' + body);
        assert.equal((await readCatalogHeader(doc, spec, filters, { timeout: 2000 })).ok, ok, spec.id + ' ' + basis + ' ' + suffix);
      }
    }
  }
  const notes = reportById('progress-note-status'), nv = { ...dv, report: notes.id, start_date: '2026-10-01', end_date: '2026-10-02' };
  await doc.setContent('<div><span>Date Range: ' + us + '</span> <span>through 12/31/2026</span></div>' + body);
  assert.equal((await readCatalogHeader(doc, notes, nv, { timeout: 2000 })).ok, false);
  const range = 'Report Date Range: ' + us;
  const inspect = async (html, ok) => {
    await doc.setContent(html);
    assert.equal((await readCatalogHeader(doc, notes, nv, { timeout: 2000 })).ok, ok);
  };
  const furniture = '<p>123 Example Ave, Fictional City, CA 90220</p><p>Printed by SYNTHETIC USER on 11/23/26</p>';
  await inspect('<table><tr><td>' + furniture + '<p>' + range + '</p>' + body + '</td></tr></table>', true);
  await inspect('<table><tr><td>' + furniture + '<p>' + range + '</p><p>through 12/31/2026</p>' + body + '</td></tr></table>', false);
  await inspect('<p>' + range + '</p><p>Printed by SYNTHETIC USER on 11/23/2026 on 12/31/2026</p>' + body, false);
  await inspect('<p>' + range + '</p><p>Printed by SYNTHETIC USER on November 23, 2026</p>' + body, true);
  await inspect('<header><p>Prior period:</p><p>01/01/2025 - 02/01/2025</p><p>' + range + '</p></header>' + body, false);
  const lines = count => Array.from({ length: count }, (_, i) => '<p>Filter ' + i + ': All</p>').join('');
  await inspect('<header><p>' + range + '</p>' + lines(26) + '</header>' + body, true);
  await inspect('<header><p>' + range + '</p>' + lines(26) + '<p>Prior period: 11/01/2026 - 11/30/2026</p></header>' + body, false);
  await inspect('<header><p>' + range + '</p>' + lines(100) + '<p>through 12/31/2026</p></header>' + body, false);
  const flat = range + '\nPatient Name Date of Service Signed Date\nFictional, Person (000123) 10/01/2026 10/02/2026';
  assert.equal(headerChecks(flat, nv, notes).ok, true);
  assert.equal(headerChecks(flat + '\nPrior Period\t12/31/2026', nv, notes).ok, false);
});

test('browser: repeated page headings confirm the request only when every scope agrees', async t => {
  const notes = reportById('progress-note-status'), census = reportById('census');
  const nv = { ...dv, report: notes.id, start_date: '2026-10-01', end_date: '2026-10-02' };
  const cv = { ...nv, report: census.id, end_date: '2026-10-31' };
  const nHead = 'Date Range: 10/01/2026 - 10/02/2026';
  const cHead = 'Provider Site Admission Dates: 10/01/2026 - 10/31/2026';
  const page = await browserPage(t, '');
  const copies = (count, html) => Array.from({ length: count }, (_, i) => html(i)).join('');
  const read = async (html, spec = notes, v = nv) => {
    await page.setContent(html);
    return readCatalogHeader(page, spec, v, { timeout: 3000 });
  };
  for (const count of [9, 30]) {
    assert.equal((await read(copies(count, () => '<section><div>' + nHead + '</div>' + body + '</section>'))).ok, true);
    assert.equal((await read(copies(count, i => '<header>' + cHead + '<br>Page ' + (i + 1) + ' of ' + count + '</header>' + body), census, cv)).ok, true);
  }

  // A late scope shares the same apparent heading but has a contradictory
  // adjacent date. Batching still evaluates the enclosing DOM.
  const extra = copies(30, i => '<section><span>' + nHead + '</span>' +
    (i === 29 ? ' <span>through 12/31/2026</span>' : '') + '</section>' + body);
  const last = await read(extra);
  assert.equal(last.ok, false);
  const diagnostic = reportFailure({ header: last.diagnostic }).header;
  assert.deepEqual([diagnostic.matches, diagnostic.examined, diagnostic.scan_limited], [30, 30, false]);
  assert.equal(diagnostic.elements[0].own.template, 'Date Range: 99/99/9999 - 99/99/9999');
  assert.doesNotMatch(JSON.stringify(diagnostic), /12\/31\/2026/);

  const plans = copies(30, i => '<header><p>Report Type: ' + (i === 29 ? 'Update' : 'Review') +
    '</p><p>Begin Date: 10/01/2026</p><p>End Date: 10/31/2026</p></header>' + body);
  const wrongBasis = await read(plans, plan, pv);
  assert.equal(wrongBasis.ok, false);
  assert.equal(wrongBasis.diagnostic.examined, 90);
  assert.equal(wrongBasis.diagnostic.checks.basis, false);

  const tablePage = heading => '<tr><th colspan="2">Progress Note Status Report</th></tr><tr><td colspan="2">' + heading +
    '</td></tr><tr><th>Patient ID</th><th>Last Name</th></tr><tr><td>0045127</td><td>Fictional</td></tr>';
  const partitioned = changed => '<table>' + copies(30, i => '<tbody>' +
    tablePage(changed && i === 29 ? nHead.replace('10/02/2026', '10/09/2026') : nHead) + '</tbody>') + '</table>';
  assert.equal((await read(partitioned(false))).ok, true);
  const lateTable = await read(partitioned(true));
  assert.equal(lateTable.ok, false);
  assert.deepEqual([lateTable.diagnostic.examined, lateTable.diagnostic.checks.end_date], [30, false]);
  assert.equal((await read('<table><tbody>' + tablePage(nHead) +
    '<tr><td>Date Range: 10/01/2026 - 10/09/2026</td></tr></tbody></table>')).ok, false);
  assert.equal((await read('<table><tbody>' + tablePage(nHead).repeat(9) + '</tbody></table>')).ok, true);

  const banner = text => '<tr><td colspan="2">Progress Note Status Report<br>' + text + '</td></tr>';
  const caption = '<tr><th>Patient ID</th><th>Last Name</th></tr>';
  const record = '<tr><td>0045127</td><td>Fictional</td></tr>';
  const repeated = (...headings) => '<table>' + headings.map(h => banner(h) + caption + record).join('') + '</table>';
  const wrongEnd = nHead.replace('10/02/2026', '10/09/2026');
  assert.equal((await read(repeated(nHead, nHead, nHead))).ok, true);
  const lateBanner = await read(repeated(...Array(29).fill(nHead), wrongEnd));
  assert.equal(lateBanner.ok, false);
  assert.deepEqual([lateBanner.diagnostic.examined, lateBanner.diagnostic.checks.end_date], [30, false]);
  assert.equal(lateBanner.diagnostic.scan_ambiguous, undefined);
  assert.doesNotMatch(JSON.stringify(reportFailure({ header: lateBanner.diagnostic })), /10\/09\/2026|0045127|Fictional/);
  const mixed = (head, columns) => '<table><thead>' + banner(nHead) + caption + '</thead><tbody>' + record +
    '</tbody><tbody>' + banner(head) + columns + record + '</tbody></table>';
  assert.equal((await read(mixed(nHead, caption))).ok, true);
  const ambiguous = await read(mixed(wrongEnd, ''));
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.diagnostic.scan_ambiguous, true);
  const foot = h => '<table><thead>' + banner(nHead) + caption + '</thead><tbody>' + record + '</tbody><tfoot>' + banner(h) + '</tfoot></table>';
  assert.equal((await read(foot(nHead))).ok, true);
  const lateFooter = await read(foot(wrongEnd));
  assert.equal(lateFooter.ok, false);
  assert.equal(lateFooter.diagnostic.checks.end_date, false);
  const split = h => '<tr><th scope="row">Date Range:</th><td>' + h.slice('Date Range: '.length) + '</td></tr>';
  const paired = h => '<table>' + split(nHead) + caption + record + split(h) + caption + record + '</table>';
  assert.equal((await read(paired(nHead))).ok, true);
  assert.equal((await read(paired(wrongEnd))).ok, false);
  assert.equal((await read('<table>' + banner(nHead) + caption + record +
    '<tr><td colspan="2">and 01/01/2025 - 02/01/2025</td></tr></table>')).ok, false);
  const stamp = i => '<p>Printed: 11/23/2026 9:15 AM Page ' + (i + 1) + ' of 3</p>';
  const stamped = extra => copies(3, i => '<p>' + nHead + '</p>' +
    (i === 2 ? extra : '') + body + stamp(i));
  assert.equal((await read(stamped(''))).ok, true);
  assert.equal((await read(stamped('<p>through 12/31/2026</p>'))).ok, false);
  const twoNumbers = await read(repeated(nHead, nHead + '<br>Page 2 of 3<br>Page 3 of 3'));
  assert.equal(twoNumbers.ok, false);
  assert.equal(twoNumbers.diagnostic.scan_ambiguous, true);
  assert.equal((await read(repeated(nHead, ''))).ok, false);
  const shadowed = await read('<section><table>' + caption + record + '</table><table>' + banner('') +
    '<tr><td>Printed By: Synthetic Reviewer</td></tr><tr><th scope="row">Date Range:</th><td>10/01/2026 - 10/09/2026</td></tr>' +
    caption + record + banner(nHead) + caption + record + '</table></section>');
  assert.equal(shadowed.ok, false);
  assert.equal(shadowed.diagnostic.scan_ambiguous, true);
  const siblingTable = '<table><tr><th scope="row">Prior Period:</th><td>01/01/2025 - 02/01/2025</td></tr></table>';
  assert.equal((await read('<header>' + siblingTable + repeated(nHead, nHead) + '</header>')).ok, false);

  const capped = await read(copies(513, () => '<p>' + nHead + '</p>'));
  assert.equal(capped.ok, false);
  assert.deepEqual([capped.diagnostic.matches, capped.diagnostic.examined, capped.diagnostic.scan_limited], [513, 0, true]);
});

test('browser: printed table pages reuse captions without borrowing parameters', async t => {
  const spec = reportById('progress-note-status');
  const v = { ...dv, report: spec.id, start_date: '2026-10-01', end_date: '2026-10-02' };
  const range = 'Date Range: 10/01/2026 - 10/02/2026', other = range.replace('10/02/2026', '10/09/2026');
  const page = await browserPage(t, '');
  const read = async html => {
    await page.setContent(html);
    return readCatalogHeader(page, spec, v, { timeout: 3000 });
  };
  const row = (...cells) => '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>';
  const spanning = text => '<tr><td colspan="3">' + text + '</td></tr>';
  const caption = row('Patient Name', 'PATID', 'Date of Service');
  const detail = row('Example Person', '000123', '10/01/2026');
  const first = spanning(range) + caption + detail;
  const table = html => '<table>' + html + '</table>';
  for (const later of [detail, spanning('Total Records: 1'), caption + spanning('No records for this program')]) {
    assert.equal((await read(table(first + spanning(range) + later))).ok, true);
    assert.equal((await read(table(first + spanning(other) + later))).ok, false);
  }
  assert.equal((await read(table(first + spanning(range)))).ok, false);
  assert.equal((await read('<header><div>' + range + '</div></header>' + table(caption + detail + first))).ok, true);
  assert.equal((await read(table(caption + detail + first))).ok, false);
  const stamped = (i, date) => row(date, 'Printed: 11/23/2026 9:15 AM', 'Page ' + i + ' of 2') + caption + detail;
  assert.equal((await read(table(stamped(1, range) + stamped(2, range)))).ok, true);
  const late = await read(table(stamped(1, range) + stamped(2, other)));
  assert.equal(late.ok, false);
  assert.equal(late.diagnostic.checks.end_date, false);
  assert.doesNotMatch(JSON.stringify(reportFailure({ header: late.diagnostic })), /10\/09\/2026|000123/);
  assert.equal((await read(table(first + row(other, 'Unexplained text', 'Page 2 of 2') + detail))).ok, false);
  assert.equal((await read(table(first + row(other, '000123', '10/01/2026')))).ok, true);
  const flat = '<div>Patient Name Date of Service Note Type Status Signed Date</div>' +
    '<div>EXAMPLE, ALPHA (000123) 10/01/2026 Individual Final 10/02/2026 ' + other + '</div>';
  assert.equal((await read('<div><div>' + range + '</div>' + flat + '</div>')).ok, true);
});

const draftStart = 'Enter Start Date: 01/01/2026', draftEnd = 'Enter End Date: 11/10/2026';
const draftPage = (i, ...fields) => '<section><header>' + fields.map(f => '<p>' + f + '</p>').join('') +
  '<p>Page ' + i + ' of 2</p></header>' + body + '</section>';

test('browser: Discharge Reason parameters preserve the patient selector and reject a narrowed reason', async t => {
  const report = 'discharge-reason', spec = reportById(report);
  const v = { report, start_date:'2026-09-01', end_date:'2026-09-21', programs:['ALL'], format:'csv' };
  const date = '9/1/2026 to 9/21/2026', page = await browserPage(t,'');
  const parameters = (...fields) => '<p>Parameters Selected: '+[...fields,date].join(', ')+'</p>';
  const field = (label, value) => `<tr><th scope="row">${label}</th><td>${value}</td></tr>`;
  const details = '<table><tr><th>PATID</th><th>Patient Name</th><th>Date of Discharge</th><th>Discharge Reason</th></tr>'+
    '<tr><td>00123</td><td>Synthetic Person</td><td>9/3/2026</td><td>Voluntary</td></tr></table>';
  const read = async fields => {
    await page.setContent('<section><header><p>Discharge Reason Report</p>'+fields+'</header>'+details+'</section>');
    return readCatalogHeader(page,spec,v,{timeout:3000});
  };
  const sorting = '<table>'+field('Sort By','Patient Name')+field('User:','Synthetic Operator')+'</table>';
  for (const fields of [
    parameters('PATID ','Discharge Reason: All')+sorting,
    parameters('PATID: All','Select Discharge Reason=')+sorting,
    parameters('PATID: All')+sorting+'<table>'+field('Discharge Reason','All')+'</table>',
    parameters()+'<table>'+field('Select Discharge Reason:','')+field('PATID','All')+'</table>'
  ]) {
    const h = await read(fields);
    assert.deepEqual([h.ok,h.patient_selector],[true,'all'],h.text);
  }
  const omitted = await read(parameters('Discharge Reason: All')+sorting);
  assert.deepEqual([omitted.ok,omitted.patient_selector],[true,'omitted']);
  assert.equal((await read(parameters('Sort By: PATID'))).patient_selector,'omitted');
  for (const fields of [
    parameters('PATID ','Discharge Reason: Voluntary')+sorting,
    parameters('PATID: All','Discharge Reason=Voluntary')+sorting,
    parameters('PATID: All')+sorting+'<table>'+field('Discharge Reason','Voluntary')+'</table>',
    parameters('PATID: 00123','Discharge Reason: All')+sorting,
    parameters('PATID: All','Discharge Reason: All','Lookup Token: 00123')+sorting,
    parameters('Sort By: Name, PATID'),
    parameters('Discharge Reason: All')+'<table>'+field('Sort By:','PATID')+'</table>'
  ]) assert.equal((await read(fields)).ok,false,fields);
});

test('browser: a logical page reads parameter siblings and verifies its own complete window', async t => {
  const notes = reportById('progress-note-status');
  const nv = { ...dv, report: notes.id, start_date: '2026-10-01', end_date: '2026-10-02' };
  const table = field => '<table><tr><td>' + field + '</td></tr></table>';
  const range = table('Date Range: 10/01/2026 - 10/02/2026');
  const prior = '<table><tr><th scope="row">Prior Period:</th><td>01/01/2025 - 02/01/2025</td></tr></table>';
  const notePage = (...tables) => '<section><header>' + tables.join('') + '</header>' + body + '</section>';
  const page = await browserPage(t, '');
  const read = async (html, spec, v) => {
    await page.setContent(html);
    return readCatalogHeader(page, spec, v, { timeout: 3000 });
  };
  assert.equal((await read(notePage(range, table('Printed by Synthetic User')), notes, nv)).ok, true);
  for (const html of [notePage(range, prior), notePage(prior, range), notePage(range).repeat(8) + notePage(range, prior),
    notePage('<div role="region">' + range + '</div>', prior),
    '<section><div><header>' + range + '</header></div>' + prior + body + '</section>']) {
    const h = await read(html, notes, nv);
    assert.equal(h.ok, false);
    assert.match(h.text, /Prior Period:/);
  }
  assert.equal((await read(notePage(range).repeat(9), notes, nv)).ok, true);
  assert.equal((await read('<header>' + table(draftStart) + table(draftEnd) + '</header>' + body, drafts, dv)).ok, true);
  assert.equal((await read(draftPage(1, draftStart, draftEnd) + draftPage(2, draftStart, draftEnd), drafts, dv)).ok, true);
  assert.equal((await read(draftPage(1, draftStart) + draftPage(2, draftEnd), drafts, dv)).ok, false);
  assert.equal((await read('<p>' + draftStart + '</p><p>Page 1 of 2</p><p>' + draftEnd +
    '</p><p>Page 2 of 2</p>', drafts, dv)).ok, false);
  assert.equal((await read('<main><p>' + draftStart + '</p><p>Page 1</p><p>' + draftEnd +
    '</p><p>Page 2</p></main>', drafts, dv)).ok, false);
  const flatPages = await read('<p>' + draftStart + '<br>Page 1 of 2<br>' + draftEnd + '<br>Page 2 of 2</p>', drafts, dv);
  assert.equal(flatPages.ok, false);
  assert.equal(flatPages.diagnostic.scan_ambiguous, true);
  const grid = '<table><tr><th>Patient ID</th><th>Form</th></tr><tr><td>0045127</td><td>' + draftEnd + '</td></tr></table>';
  assert.equal((await read('<section><header>' + table(draftStart) + '</header>' + grid + '</section>', drafts, dv)).ok, false);
  const tableRows = (fields, data) => draftTitleRow + fields.map(f => '<tr><td colspan="2">' + f + '</td></tr>').join('') +
    '<tr><th>Patient ID</th><th>Form</th></tr><tr><td>0045127</td><td>' + data + '</td></tr>';
  const oneTable = (...pages) => '<table>' + pages.map(f => tableRows(f, draftEnd)).join('') + '</table>';
  assert.equal((await read(oneTable([draftStart, draftEnd], [draftStart, draftEnd]), drafts, dv)).ok, true);
  assert.equal((await read(oneTable([draftStart, draftEnd], [draftStart]), drafts, dv)).ok, false);
  assert.equal((await read(oneTable([draftStart], [draftEnd]), drafts, dv)).ok, false);

  const county = reportById('county-aid-code'), cv = { ...nv, report: county.id };
  const countyPage = patid => '<tr><td colspan="2">County and Aid Code Report<br>Parameters Selected: PATID: ' + patid +
    ', From: 10/01/2026 - 10/02/2026</td></tr><tr><th>Patid-Ep</th><th>271 Posted Date</th></tr>' +
    '<tr><td>00123-1</td><td>10/01/2026</td></tr>';
  const all = await read('<table>' + countyPage('N/A').repeat(2) + '</table>', county, cv);
  assert.deepEqual([all.ok, all.patient_selector], [true, 'all']);
  const scoped = await read('<table>' + countyPage('N/A') + countyPage('00123') + '</table>', county, cv);
  assert.deepEqual([scoped.ok, scoped.patient_selector], [false, 'conflict']);
});

test('browser: declared pages prove dates and selectors independently of the primary heading', async t => {
  const notes = reportById('progress-note-status');
  const nv = { ...dv, report: notes.id, start_date: '2026-10-01', end_date: '2026-10-02' };
  const range = '10/01/2026 - 10/02/2026', other = '01/01/2025 - 02/01/2025';
  const field = (label, value) => '<table><tr><th scope="row">' + label + '</th><td>' + value + '</td></tr></table>';
  const pageMarkup = (i, spec, fields, grid = body) => '<section class="page" data-page-number="' + i + '">' +
    '<header><h2>' + spec.form + '</h2>' + fields + '<div>Page ' + i + ' of 2</div></header>' + grid + '</section>';
  const page = await browserPage(t, '');
  const read = async (html, spec = notes) => {
    await page.setContent(html);
    return readCatalogHeader(page, spec, { ...nv, report: spec.id }, { timeout: 3000 });
  };
  const note = (i, fields, grid) => pageMarkup(i, notes, fields, grid);
  const first = note(1, field('Date Range:', range));
  const alternate = field('Reporting Period:', range), conflict = field('Reporting Period:', other);
  assert.equal((await read(first + note(2, alternate))).ok, true);
  assert.equal((await read(note(1, alternate) + note(2, alternate))).ok, true);
  const mismatch = await read(first + note(2, conflict));
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.text, /Reporting Period/);
  assert.deepEqual([mismatch.diagnostic.matches, mismatch.diagnostic.examined, mismatch.diagnostic.checks.end_date], [1, 1, false]);
  assert.doesNotMatch(JSON.stringify(reportFailure({ header: mismatch.diagnostic })), /01\/01\/2025/);
  assert.equal((await read(first + note(2, alternate + field('Date Range:', other)))).ok, false);
  assert.equal((await read(first + note(2, '<p>Printed: 11/23/2026 9:15 AM (PST)</p>'))).ok, false);
  const grid = '<table><tr><th>Patient ID</th><th>Patient Name</th></tr>' +
    '<tr><td>0045127</td><td>Reporting Period: ' + range + '</td></tr></table>';
  assert.equal((await read(first + note(2, '', grid))).ok, false);
  assert.equal((await read(first + note(2, alternate, grid.replace(range, other)))).ok, true);
  const unwrapped = html => html.replace(/<section[^>]*>|<\/section>/g, '');
  assert.equal((await read(unwrapped(first + note(2, alternate)))).ok, true);
  assert.equal((await read(unwrapped(first + note(2, conflict)))).ok, false);
  const numberedRegion = (i, fields) => '<article><h2>Progress Note Status Report</h2>' +
    fields + '<p>Page ' + i + ' of 2</p>' + body + '</article>';
  assert.equal((await read(first + numberedRegion(2, conflict))).ok, false);
  const footerNumbered = '<article><header>' + conflict + '</header>' + body + '<footer>Page 2 of 2</footer></article>';
  assert.equal((await read(first + footerNumbered)).ok, false);
  assert.equal((await read(first + footerNumbered.replace(other, range))).ok, true);
  assert.equal((await read(first + '<section data-page-number="2" hidden>' + conflict + '</section>')).ok, true);
  assert.equal((await read(first + '<nav><span data-page-number="2">Page 2</span></nav>')).ok, true);
  const capped = await read(first + '<section data-page-number="2">Page 2</section>'.repeat(512));
  assert.equal(capped.ok, false);
  assert.equal(capped.diagnostic.scan_limited, true);

  for (const [id, dateLabel] of [['county-aid-code', 'From:'], ['discharge-reason', 'Reporting Period:']]) {
    const spec = reportById(id);
    const heading = '<p>Parameters Selected: PATID: N/A, From: ' + range + '</p>';
    const one = pageMarkup(1, spec, heading);
    const two = (selector, dates = field(dateLabel, range)) =>
      pageMarkup(2, spec, (selector === undefined ? '' : field('PATID:', selector)) + dates);
    for (const [html, expected] of [[two('All'), [true, 'all']], [two(undefined), [true, 'omitted']],
      [two('00123'), [false, 'conflict']], [two('All', ''), [false, 'all']]]) {
      const h = await read(one + html, spec);
      assert.deepEqual([h.ok, h.patient_selector], expected);
      if (h.diagnostic) assert.doesNotMatch(JSON.stringify(reportFailure({ header: h.diagnostic })), /00123/);
    }
  }
});

test('browser: Document Status left at its default is recorded as form vocabulary, or withheld / not found', async t => {
  const dd = label => `<label id="ds">Document Status</label><div class="p-dropdown"><input role="combobox" aria-labelledby="ds"><span class="p-dropdown-label">${label}</span></div>`;
  assert.deepEqual(await readControlDefaults(await browserPage(t, dd('All')), drafts), { document_status: { state: 'read', kind: 'dropdown', label: 'All' } });
  assert.deepEqual(await readControlDefaults(await browserPage(t, dd('')), drafts), { document_status: { state: 'read', kind: 'dropdown', label: '' } });
  assert.deepEqual(await readControlDefaults(await browserPage(t, dd('Zyxwvut, Qorbal (0045127)')), drafts), { document_status: { state: 'withheld', kind: 'dropdown' } });
  assert.deepEqual(await readControlDefaults(await browserPage(t, '<p>nothing</p>'), drafts), { document_status: { state: 'not_found', count: 0 } });
  const native = '<label for="s">Document Status</label><select id="s"><option>All</option><option selected>Draft</option></select>';
  assert.deepEqual(await readControlDefaults(await browserPage(t, native), drafts), { document_status: { state: 'read', kind: 'select', label: 'Draft' } });
  assert.equal(vocabularyLabel('Routed for Approval'), 'Routed for Approval'); assert.equal(vocabularyLabel('Draft 2'), null);
});

test('discovery vocabulary: Document Status option labels, bounded and filtered; native select variant', async t => {
  assert.equal(EXPECTED['documents-in-draft'].find(g => g.name === 'Document Status').policy, 'vocabulary');
  for (const p of ['document status', 'enter start date', 'enter end date', 'select provider(s)', 'select program(s)']) assert.ok(expectedFor('documents-in-draft').phrases.includes(p), p);
  const opts = ['All', 'Draft', 'Draft Ready to Submit', 'Routed for Approval', 'Routed and Rejected', 'Zyxwvut, Qorbal', 'Item 0045127', ...Array.from({ length: 30 }, (_, i) => 'Extra ' + 'x'.repeat(i + 1))];
  const page = await browserPage(t, `<div class="p-dropdown-panel"><ul>${opts.map(o => `<li role="option" class="p-dropdown-item">${o}</li>`).join('')}</ul></div>`);
  const got = vocabularyResult(await page.locator('.p-dropdown-panel:visible').locator('[role="option"],.p-dropdown-item').evaluateAll(readVocabulary, { scan: 200 }));
  assert.deepEqual(got.labels.slice(0, 5), ['All', 'Draft', 'Draft Ready to Submit', 'Routed for Approval', 'Routed and Rejected']);
  assert.equal(got.labels.length, 20); assert.equal(got.redacted, 2); assert.equal(got.total, opts.length);
  assert.equal(JSON.stringify(got).includes('Zyxwvut'), false); assert.equal(JSON.stringify(got).includes('0045127'), false);
  assert.deepEqual(vocabularyResult({ labels: ['Draft', 'Smith, Ann', '12/1/2026', 'x'.repeat(70)], redacted: -5, total: 'x' }), { labels: ['Draft'], redacted: 0, total: 0 });
  const sel = await browserPage(t, '<main><label for="a">Document Status</label><select id="a"><option>All</option><option>Draft</option><option>Pat 0045127</option></select><select aria-label="Other"><option>Zyxwvut</option></select></main>');
  assert.deepEqual(vocabularyResult(await sel.locator('main select').evaluateAll(readSelectVocabulary, { names: ['document status'], scan: 200 })), { labels: ['All', 'Draft'], redacted: 1, total: 3 });
});

test('catalog: documents-in-draft follows the live form; problem-list-reminder keeps its form; other reports unchanged', () => {
  assert.deepEqual([drafts.form, drafts.form_id, drafts.start, drafts.end, drafts.provider, drafts.program], ['Documents in Draft and for Co Signature', 'USER_Report114', 'Enter Start Date date', 'Enter End Date date', 'Select Provider(s)', 'Select Program(s)']);
  assert.ok(drafts.csv_titles.includes('Documents in Draft and for Co Signature'));
  assert.equal(titleForms['documents-in-draft'], drafts.form); assert.equal(titleAliases['Documents Requiring Co_Signature'], 'documents-in-draft');
  assert.deepEqual(dateFields(drafts, dv).map(f => f[1]), ['Enter Start Date date', 'Enter End Date date']);
  assert.equal(validate(dv).end_date, '2026-11-10');
  assert.throws(() => validate({ ...dv, end_date: new Date(Date.parse(todayPacific()) + 2 * 86400000).toISOString().slice(0, 10) }), e => e.code === 'INVALID_DATE');
  assert.equal('end_date_meaning' in publicReports().find(r => r.id === 'documents-in-draft'), false);
  assert.deepEqual(plan.csv_titles, [plan.form]);
  for (const r of reports.filter(r => !['problem-list-reminder', 'documents-in-draft'].includes(r.id))) for (const k of ['header_combine', 'basis_header', 'end_max_today', 'default_controls', 'csv_titles']) assert.equal(r[k], undefined, `${r.id}.${k}`);
});

test('title override: strict validation, default unchanged, search title only; the CSV title proof is independent of it', () => {
  try {
    assert.equal(withTitleOverride(drafts), drafts);
    const ok = configureTitleOverrides({ report_title_overrides: { 'documents-in-draft': 'Documents in Draft and for Co Signature Report' } });
    assert.deepEqual(ok, { titles: { 'documents-in-draft': 'Documents in Draft and for Co Signature Report' }, errors: [], source: 'config' });
    const s = withTitleOverride(reportById('documents-in-draft'));
    assert.equal(s.form, 'Documents in Draft and for Co Signature Report'); assert.equal(s.form_override, true); assert.equal(s.form_id, 'USER_Report114');
    assert.equal(withTitleOverride(reportById('census')).form, reportById('census').form);
    const csv = t => Buffer.from(`"${t}"\r\n"Enter Start Date: 1/1/2026"\r\n"Patient Name (ID)","Form","Program","Form Status"\r\n"Fictional,Ana (00123)","Progress Note","DIVI 1200 Walnut Ave","Draft"\r\n`);
    assert.equal(inspectCsv(csv('Documents in Draft and for Co Signature'), s).records, 1);
    // A wrong report opened through a wrong override is still refused by its own CSV title.
    configureTitleOverrides({ report_title_overrides: { 'documents-in-draft': 'Progress Note Status Report' } });
    assert.throws(() => inspectCsv(csv('Progress Note Status Report'), withTitleOverride(reportById('documents-in-draft'))), /Wrong report/);
    // Problem List keeps its catalog CSV title under an override too.
    configureTitleOverrides({ report_title_overrides: { 'problem-list-reminder': 'Census Report' } });
    assert.throws(() => inspectCsv(Buffer.from('"Census Report"\r\n"PATID"\r\n"1"\r\n'), withTitleOverride(reportById('problem-list-reminder'))), /Wrong report/);
    for (const bad of [{ report_title_overrides: 'x' }, { report_title_overrides: [] }, { report_title_overrides: { census: 'Census Report' } }, { report_title_overrides: { 'documents-in-draft': 'Bad;Title' } }, { report_title_overrides: { 'documents-in-draft': ' Lead' } }, { report_title_overrides: { 'documents-in-draft': 'x'.repeat(81) } }, { report_title_overrides: { 'documents-in-draft': 5 } }]) {
      const r = configureTitleOverrides(bad);
      assert.deepEqual(r.titles, {}); assert.equal(r.errors.length, 1, JSON.stringify(bad)); assert.equal(withTitleOverride(drafts), drafts);
    }
    for (const t of ['Documents in Draft and for Co Signature', 'Documents Requiring Co_Signature', 'Bad;Title', 'ab', ' x y', 'A  B', '12345', 'Check/EFT Number Report', 'x'.repeat(81)]) assert.equal(localTitleRule(t), validReportTitle(t), t);
  } finally { configureTitleOverrides({}); }
  assert.deepEqual(titleOverrides(), { titles: {}, errors: [], source: 'default' });
});

// End to end through Runner.run with an invented PCNX surface (no network): Documents in Draft on its live form shape.
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runner, origin, provider, programs } from './report.mjs';
import {brokenStylesParts, catalogFormulaWorkbook, missingCellStyleParts, referencedStyleParts, zipWorkbook} from './workbook-fixture.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {originalViewerPages} from './report-viewer-proof.mjs';
import {pageKind} from './harmless-close.mjs';
const vo = 'https://lasapcnx.netsmartcloud.com';
const draftWorkbook = zipWorkbook(referencedStyleParts, {compressed:true});
const missingCellStyleWorkbook = zipWorkbook(missingCellStyleParts, {compressed:true});
const damagedStylesWorkbook = zipWorkbook(brokenStylesParts, {compressed:true});
let syntheticBrowser;
const fixtureBrowser = () => syntheticBrowser ??= chromium.launch({
  channel: 'chrome', headless: true, args: ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND']
});
after(async()=>{if(syntheticBrowser)await (await syntheticBrowser).close();});
async function runFixture(t, heading, {popupUrl=`${vo}/AvatarNX-ReportViewer/View.aspx?synthetic`, onPage, xlsx=false,
  extraSelector='', onDownload, okScript, replaceWidth=false, guide=false, issuing='', returnExtra='', disabledOk=false, configure='', groupReset=false, bookBytes}={}) {
  const s = drafts, auth = '<div>AVPM | DIVI | Fictional provider</div><button>Logout</button>';
  const home = auth + `<input aria-label="What can I help you find?"><div role="row"><button>Undock ${s.form}</button><span onclick="window.form()">${s.form}</span></div>`;
  const form = auth + `<button onclick="window.discards=(window.discards||0)+1;window.home()">Discard</button><button id="nxSubmitButton_${s.form_id}" onclick="window.run()">Process</button><button onclick="window.configure()">${s.provider} Clear</button><div role="option" class="ui-state-highlight">${provider}</div><div role="option" class="ui-state-highlight">${programs[0]}</div><input aria-label="${s.start}"><input aria-label="${s.end}"><button>${s.program} Clear</button><button>${s.program} All</button><label id="ds">Document Status</label><div class="p-dropdown"><input role="combobox" aria-labelledby="ds"><span class="p-dropdown-label">All</span></div><input id="unowned" aria-label="Optional report field">`;
  const dialog = `<div role="alertdialog" aria-label="Form Return"><p>${s.form} has completed. Do you wish to return to form?</p><button onclick="window.returns=(window.returns||0)+1;window.form()">Yes</button></div>`;
  const main = `<script>window.configure=()=>{${configure}};window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};window.form=()=>{location.hash='/form/report';document.body.innerHTML=${JSON.stringify(form)}+(window.returns?${JSON.stringify(returnExtra)}:'')};window.run=()=>{window.processes=(window.processes||0)+1;${issuing||`document.body.innerHTML=${JSON.stringify(dialog)};`}window.open('${popupUrl}')};onload=home;</script>`;
  const section=(name,isolate)=>`<label><input type="radio" name="${name}" value="yes">Export</label><label><input type="radio" name="${name}" value="no" checked>Do Not Export</label>`+
    (isolate?`<label><input type="radio" name="${name}" value="isolate" ${groupReset&&name==='groups'?'onchange="document.querySelector(&quot;[name=pages][value=no]&quot;).checked=true"':''}>${isolate}</label>`:'');
  const reportSection=section('pages','Isolate Page/Report Sections');
  const groupSection=section('groups',guide===true?null:'Isolate Group Sections');
  const radios=guide==='table'
    ? `<table><tr><td>Report and Page Sections</td><td>${reportSection}</td></tr><tr><td>Group Sections</td><td>${groupSection}</td></tr></table>`
    : guide?`<fieldset><legend>Report and Page Sections</legend>${reportSection}</fieldset><fieldset aria-label="Group Sections">${groupSection}</fieldset>`:
      '<label><input type="radio">Isolate Page/Report Sections</label><label><input type="radio">Isolate Group Sections</label>';
  const settings=xlsx
    ? `<select id="Widths" ${replaceWidth?'onchange="this.replaceWith(this.cloneNode(true))"':''}><option>Details</option><option>Page Header</option></select><label><input type="checkbox">Export object formatting</label>${guide?'<label><input type="checkbox" id="images">Export images</label>':''}<label><input type="checkbox">Maintain relative object position</label><label><input type="checkbox">Maintain column alignment</label>`
    : `<input id="Delimiter"><input id="Separator">${radios}<label><input type="checkbox">Preserve Date Formatting</label><label><input type="checkbox">Preserve Number Formatting</label>`;
  const action=okScript??(xlsx?"location.href='/download?width='+encodeURIComponent(Widths.value)":"location.href='/download'");
  const controls = `<button onclick="document.querySelector('#options').hidden=false">Export</button><iframe id="report_iframe" src="/heading"></iframe><div id="options" hidden><select id="FormatOptions"><option>${xlsx?'Microsoft Excel Record (XLSX)':'Separated Values (CSV)'}</option></select>${settings}${extraSelector}<button id="ok" ${disabledOk?'disabled':''} onclick="window.okClicks=(window.okClicks||0)+1;${action}">Ok</button></div><div id="warning" role="alertdialog" hidden>Verification required</div>`;
  const csv = `"${s.form}"\r\n"Enter Start Date: 1/1/2026","Enter End Date: 11/10/2026"\r\n"Patient Name (ID)","Episode","Form","Program","Form Status","Note Date"\r\n"Fictional,Ana (00123)","1","Progress Note","DIVI 1200 Walnut Ave","Draft","10/2/2026"\r\n`;
  const browser=await fixtureBrowser();
  const ctx=await browser.newContext({acceptDownloads:true}),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-j-'));
  t.after(async()=>{await ctx.close();await rm(dir,{recursive:true,force:true});});
  await ctx.route('**/*', async route => { const u = new URL(route.request().url());
    if(u.pathname==='/download'){
      const body=xlsx==='truncated'?draftWorkbook.subarray(0,-22):xlsx==='truncated styles'?damagedStylesWorkbook:
        xlsx==='missing cell style'?missingCellStyleWorkbook:xlsx?(bookBytes??draftWorkbook):csv;
      const send=()=>route.fulfill({contentType:xlsx?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'text/csv',headers:{'Content-Disposition':`attachment; filename="synthetic.${xlsx?'xlsx':'csv'}"`},body});
      if(onDownload)return onDownload(u,send);
      return send();
    }
    return route.fulfill({ contentType: 'text/html', body: u.origin === origin ? main : u.pathname === '/controls' ? controls : u.pathname === '/heading' ? heading : '<iframe id="Viewer" src="/controls"></iframe>' }); });
  const p = await ctx.newPage(); if (onPage) ctx.on('page', onPage); await p.goto(origin + '/#/home'); await p.getByRole('button', { name: 'Logout', exact: true }).waitFor();
  const r = new Runner(dir); Object.assign(r, { ctx, page: p, browser, headless: true, auth: { saved: false, cfg: { reuse_session: false } } });
  return r;
}
const bodyRows = '<table><tr><td>Zyxwvut, Qorbal (0045127)</td><td>03/14/1961</td></tr></table>';
test('run: Documents in Draft exports on the live form shape, records the Document Status default, and a header mismatch carries the masked diagnostic', async t => {
  const tablePage = '<table>' + draftTitleRow + draftProviderRow + draftDateRows +
    '<tr><td colspan="2">Print Date: 11/23/2026</td></tr><tr><th scope="col">Patient ID</th><th scope="col">Form</th></tr>' +
    '<tr><th scope="row">0045127</th><td>End Date: 11/09/2026</td></tr></table>';
  const r = await runFixture(t, tablePage.repeat(12));
  const result = await r.run(dv, 'j-ok', () => {});
  assert.equal(result.records, 1);
  assert.deepEqual(result.form_defaults, { document_status: { state: 'read', kind: 'dropdown', label: 'All' } });
  assert.ok(result.warnings.some(w => /form defaults/.test(w)));
  assert.equal('observed_form_id' in result, false);
  const bad = await runFixture(t, '<div><div>Enter Start Date: 01/01/2026</div><div>As of 11/12/2026</div></div>' + bodyRows);
  const e = await bad.run(dv, 'j-bad', () => {}).catch(x => x);
  assert.equal(e.code, 'REPORT_MISMATCH');
  assert.equal(e.report_failure.primary_stage, 'verify_report_header');
  const h = reportFailure({ ...e.report_failure, attempt: 1 }).header, json = JSON.stringify(h);
  assert.deepEqual(h.checks, { start_date: true, end_date: false, basis: null });
  for (const x of ['Zyxwvut', '0045127', '1961']) assert.equal(json.includes(x), false);
  assert.ok(h.elements.some(e => e.parent?.lines.includes('Enter Start Date: 99/99/9999')), json);
  assert.ok(h.elements.some(e => e.parent?.lines.includes('AA of 99/99/9999')), json);

  const malformed = await runFixture(t, tablePage.repeat(11) +
    tablePage.replace('Print Date: 11/23/2026', 'Printed: and 01/01/2025 - 02/01/2025'),
    { onDownload: () => assert.fail('a contradictory viewer heading reached download') });
  await assert.rejects(malformed.run(dv, 'j-extra-interval', () => {}), { code: 'REPORT_MISMATCH' });
  assert.deepEqual(await readdir(malformed.dir), []);
});

test('run: Drafts export requires complete dates on each printed page', async t => {
  const both = draftPage(1, draftStart, draftEnd) + draftPage(2, draftStart, draftEnd);
  const r = await runFixture(t, both);
  assert.equal((await r.run(dv, 'j-page-match', () => {})).records, 1);
  for (const html of [
    draftPage(1, draftStart) + draftPage(2, draftEnd),
    draftPage(1, draftStart, draftEnd) + draftPage(2, draftStart, 'Enter End Date: 11/30/2026')
  ]) {
    const bad = await runFixture(t, html, { onDownload: () => assert.fail('an incomplete page reached download') });
    await assert.rejects(bad.run(dv, 'j-page-mismatch', () => {}), err => err.code === 'REPORT_MISMATCH' &&
      err.report_failure?.primary_stage === 'verify_report_header');
    assert.deepEqual(await readdir(bad.dir), []);
  }
});
// F: "+" is allowed in titles (typed with fill() and matched as exact text only, never in a selector or regex); brackets are not.
test('title rule: + accepted for discovery and the override, brackets and other punctuation still refused', () => {
  for (const t of ['MSO Provider Config Report 2023+', 'FY2023+ Contract Performance Report']) { assert.equal(validReportTitle(t), true, t); assert.equal(localTitleRule(t), true, t); }
  for (const t of ['[MSO] Report', 'Report {x}', 'A+B;C', 'Report *', 'Report#1']) { assert.equal(validReportTitle(t), false, t); assert.equal(localTitleRule(t), false, t); }
  try { assert.deepEqual(configureTitleOverrides({ report_title_overrides: { 'documents-in-draft': 'Documents 2023+' } }).titles, { 'documents-in-draft': 'Documents 2023+' }); } finally { configureTitleOverrides({}); }
});

// G: the blank report window (guide p.4). A Process popup without viewer proof stays open for review.
import { errors } from 'playwright';
import { viewerWaitState, viewerShape, runStarted, reportRunsActive } from './report-viewer-wait.mjs';
test('viewer wait: url classes, bounded numbers, other running catalog exports', () => {
  const end = runStarted(), other = runStarted();
  const fake = url => ({ isClosed: () => false, url: () => url });
  assert.deepEqual(viewerWaitState(fake('about:blank'), 1000, 181000), { url_class: 'blank', blank: true, wait_ms: 180000, other_report_runs: 1 });
  assert.equal(viewerWaitState(fake(`${vo}/AvatarNX-ReportViewer/View.aspx?x=1`), 0).url_class, 'report_viewer');
  assert.equal(viewerWaitState(fake('https://elsewhere.example/?patient=Zyxwvut'), 0).url_class, 'other');
  assert.equal(viewerWaitState({ isClosed: () => true, url: () => 'about:blank' }, 0).url_class, 'closed');
  assert.equal(viewerWaitState({ isClosed: () => { throw new Error('x'); } }, 0).url_class, 'unknown');
  assert.equal(viewerWaitState(undefined, null).url_class, 'none');
  end(); end(); other(); assert.equal(reportRunsActive(), 0);
  assert.deepEqual(reportFailure({ viewer: { url_class: 'https://x/?Zyxwvut', wait_ms: 1e12, other_report_runs: 99, extra: 'Zyxwvut' } }).viewer, { url_class: 'unknown', blank: false, wait_ms: 3600000, other_report_runs: 64 });
  assert.deepEqual(viewerShape(reportFailure({ viewer: viewerWaitState(fake('about:blank'), 0, 5) }).viewer), { url_class: 'blank', blank: true, wait_ms: 5, other_report_runs: 0 });
});
test('run: a Process popup that stays on about:blank keeps its timeout diagnostic and is preserved for review', async t => {
  let popup;
  const r = await runFixture(t, '<p>unused</p>', { popupUrl: 'about:blank', onPage: pg => { popup = pg; pg.waitForURL = async () => { await new Promise(res => setTimeout(res, 50)); throw new errors.TimeoutError('synthetic viewer timeout'); }; } });
  const e = await r.run(dv, 'j-blank', () => {}).catch(x => x);
  assert.equal(e.code, 'WORKER_REVIEW_REQUIRED');
  const f = reportFailure({ ...e.report_failure, attempt: 1 });
  assert.equal(f.primary_stage, 'wait_report_viewer');
  assert.equal(f.viewer.url_class, 'blank'); assert.equal(f.viewer.blank, true); assert.ok(f.viewer.wait_ms >= 40, String(f.viewer.wait_ms)); assert.equal(f.viewer.other_report_runs, 0);
  assert.equal(popup.isClosed(), false);
  assert.equal(f.primary_code, 'PCNX_TIMEOUT');
  assert.equal(f.cleanup_code, 'OTHER_REPORT_ERROR');
  assert.equal(r.page.url(), `${origin}/#/form/report`);
  assert.equal(reportRunsActive(), 0);
});
test('run: a warning after verified receipt retains the catalog file and original viewer',async t=>{
  let viewer;
  const r=await runFixture(t,'<div>Enter Start Date: 01/01/2026</div><div>Enter End Date: 11/10/2026</div>'+bodyRows,{onPage:p=>{
    viewer=p;
    p.on('download',dl=>{
      const localPath=dl.path.bind(dl);
      dl.path=async()=>{await p.frameLocator('#Viewer').locator('#warning').evaluate(e=>{e.hidden=false;});return localPath();};
    });
  }});
  const result=await r.run(dv,'j-late-warning',()=>{});
  assert.equal(result.records,1);assert.equal(result.review_required,true);assert.match(result.cleanup_warning,/verified report was saved/);
  assert.equal(viewer.isClosed(),false);assert.equal(await viewer.frameLocator('#Viewer').getByRole('alertdialog').isVisible(),true);
  assert.equal(r.page.url(),`${origin}/#/form/report`);
  assert.match(await readFile(path.join(r.dir,result.name),'utf8'),/Fictional,Ana/);
});

const exportedHeading='<div>Enter Start Date: 01/01/2026</div><div>Enter End Date: 11/10/2026</div>'+bodyRows;

test('a date picker may mirror only its own verified date into its hidden calendar field',async t=>{
  const page=await (await fixtureBrowser()).newPage();t.after(()=>page.close());
  const expected='11/20/2026';
  for(const variant of ['matching','wrong value','unrelated date','visible']){
    await page.setContent(`<button id="nxSubmitButton_${drafts.form_id}">Process</button><button>Discard</button>
      <app-date><input class="nx-form-date-input" aria-label="Start Date date">
      ${variant==='unrelated date'?'</app-date><app-date>':''}<input ngbdatepicker aria-label="Date Input" ${variant==='visible'?'':'hidden'}></app-date>`);
    const field=page.getByRole('textbox',{name:'Start Date date'}),proof=await catalogFormProof(page,drafts,HOME_BLOCKERS,provider);
    try{
      const ok=await proof.edit(field,{kind:'text',label:'Start Date date',expected},async e=>{
        await e.fill(expected);await page.locator('[ngbdatepicker]').evaluate((n,v)=>n.value=v,variant==='wrong value'?'11/19/2026':expected);
      });
      assert.equal(ok,variant==='matching',variant);
    }finally{await proof.dispose();}
  }
});

test('provider selection admits only the empty program checklist accessibility control',async t=>{
  const page=await (await fixtureBrowser()).newPage();t.after(()=>page.close());
  for(const variant of ['normal','editable','prefilled','visible','foreign']){
    await page.setContent(`<button id="nxSubmitButton_${drafts.form_id}">Process</button><button>Discard</button>
      <div role="option">${provider}</div><div class="nx-checklist-container"><button>${drafts.program} Clear</button></div>`);
    const choice=page.getByRole('option',{name:provider});
    const proof=await catalogFormProof(page,drafts,HOME_BLOCKERS,provider);
    try{
      const ok=await proof.edit(choice,{kind:'provider',label:provider},async element=>{
        await element.click();
        await page.evaluate(({variant,site})=>{
          const widget=document.querySelector('.nx-checklist-container');
          const mount=variant==='foreign'?document.body:widget;
          mount.insertAdjacentHTML('beforeend','<app-checklist-virtualscroll><div class="ui-listbox"><div class="ui-listbox-list-wrapper"><div class="ui-helper-hidden-accessible"><input type="text" readonly aria-label="Checklist Virtual Scroll"></div></div></div></app-checklist-virtualscroll>');
          const helper=mount.querySelector('input');helper.hidden=variant!=='visible';
          helper.readOnly=variant!=='editable';if(variant==='prefilled')helper.value='unrelated';
          const option=document.createElement('div');option.setAttribute('role','option');option.textContent=site;widget.append(option);
        },{variant,site:programs[0]});
      });
      assert.equal(ok,variant==='normal',variant);
    }finally{await proof.dispose();}
  }
});
test('run: guide option controls are used only in their export section',async t=>{
  for(const mode of ['csv','double isolate','table','xlsx','unbound export radio','unknown editor','group resets page isolate'])await t.test(mode,async t=>{
    const xlsx=mode==='xlsx',both=['double isolate','table'].includes(mode),supported=both||['csv','xlsx'].includes(mode);
    const groupReset=mode==='group resets page isolate';
    let viewer,requests=0,params;
    const r=await runFixture(t,exportedHeading,{guide:mode==='table'?'table':both||groupReset?'dual':true,groupReset,xlsx,onPage:p=>{viewer=p;},
      extraSelector:mode==='unbound export radio'?'<label><input name="foreign" type="radio">Export</label>':mode==='unknown editor'?'<input type="text" aria-label="Foreign editor">':'',
      okScript:xlsx?"location.href='/download?images='+document.querySelector('#images').checked":
        "location.href='/download?pages='+document.querySelector('[name=pages]:checked').value+'&groups='+document.querySelector('[name=groups]:checked').value",
      onDownload:async (url,send)=>{
        requests++;params=[...url.searchParams];
        await send();
      }
    });
    const run=r.run({...dv,format:xlsx?'xlsx':'csv'},'guide',()=>{});
    if(supported){
      const saved=await run;
      assert.equal(saved.cleanup_warning,undefined);assert.equal(requests,1);
      assert.deepEqual(params,xlsx?[['images','true']]:[['pages','isolate'],['groups',both?'isolate':'yes']]);
      assert.ok((await readFile(path.join(r.dir,saved.name))).length>100);
      assert.equal(viewer.isClosed(),true);assert.equal(r.page.url(),origin+'/#/home');
    }else{
      await assert.rejects(run,{code:'WORKER_REVIEW_REQUIRED',review_reason:'viewer_surface_unverified'});
      assert.equal(requests,0);assert.deepEqual(await readdir(r.dir),[]);assert.equal(viewer.isClosed(),false);
    }
  });
});

test('run: unrelated changes during filter setup retain the original and block Process and Discard',async t=>{
  for(const [mode,configure] of Object.entries({
    'silent edit':"document.querySelector('#unowned').value='SYNTHETIC_DRAFT'",
    'transient input event':"const e=document.querySelector('#unowned');e.value='SYNTHETIC_DRAFT';e.dispatchEvent(new Event('input',{bubbles:true}));e.value=''",
    'form redraw':"const e=document.querySelector('[id^=nxSubmitButton_]');window.originalProcess=e;e.replaceWith(e.cloneNode(true))"
  }))await t.test(mode,async t=>{
    const r=await runFixture(t,exportedHeading,{configure,onPage:()=>assert.fail('Process opened an unexpected popup')});
    await assert.rejects(r.run(dv,'filter-edit',()=>{}),{code:'WORKER_REVIEW_REQUIRED',review_reason:'catalog_form_changed'});
    assert.deepEqual(await readdir(r.dir),[]);
    assert.equal(await r.page.evaluate(()=>window.processes??0),0);
    assert.equal(await r.page.evaluate(()=>window.discards??0),0);
    assert.equal(r.page.url(),origin+'/#/form/report');
    assert.equal(await pageKind(r.page,{anchor:true,job:{filters:dv}}),'unknown');
    if(mode!=='form redraw')assert.equal(await r.page.locator('#unowned').inputValue(),mode==='silent edit'?'SYNTHETIC_DRAFT':'');
  });
});

test('run: an earlier pending Process popup is preserved without accepting a download',async t=>{
  let viewer,requests=0,earlier;
  const r=await runFixture(t,exportedHeading,{onPage:p=>{viewer=p;},onDownload:()=>{requests++;}});
  const p=r.page,wait=p.waitForEvent.bind(p);
  p.waitForEvent=(event,...args)=>{
    const pending=wait(event,...args);
    if(event==='popup')earlier=p.evaluate(url=>{
      const process=document.querySelector('[id^=nxSubmitButton_]');
      process.disabled=true;
      window.run=()=>{window.processes=(window.processes||0)+1;};
      window.open(url);
      setTimeout(()=>{process.disabled=false;},400);
    },vo+'/AvatarNX-ReportViewer/View.aspx?earlier');
    return pending;
  };
  await assert.rejects(r.run(dv,'earlier-popup',()=>{}),{code:'WORKER_REVIEW_REQUIRED',review_reason:'viewer_before_process'});
  await earlier;
  assert.equal(requests,0);assert.deepEqual(await readdir(r.dir),[]);
  assert.equal(viewer.isClosed(),false);
  assert.deepEqual([...originalViewerPages(r,r.ctx)],[viewer]);
  assert.deepEqual(await p.evaluate(()=>[window.processes??0,window.discards??0]),[0,0]);
});

test('run: a valid same-frame attachment before trusted OK dispatch is refused even when OK becomes enabled',async t=>{
  let viewer,requests=0,trigger;
  const r=await runFixture(t,exportedHeading,{disabledOk:true,onPage:p=>{viewer=p;},onDownload:async (_,send)=>{requests++;await send();}});
  const run=r.run(dv,'early',message=>{
    if(message!=='Waiting for the report download')return;
    trigger=viewer.frameLocator('#Viewer').locator('#ok').evaluate(e=>{
      setTimeout(()=>{location.href='/download';},300);
      setTimeout(()=>{e.disabled=false;},900);
    });
  });
  await assert.rejects(run,{code:'WORKER_REVIEW_REQUIRED',review_reason:'download_before_ok'});
  await trigger;
  assert.equal(requests,1);assert.deepEqual(await readdir(r.dir),[]);
  assert.equal(viewer.isClosed(),false);
  const control=viewer.frameLocator('#Viewer');
  await control.locator('#ok:enabled').waitFor();
  assert.equal(await control.locator('#ok').evaluate(()=>window.okClicks||0),0);
  assert.equal(await r.page.evaluate(()=>window.discards||0),0);
});

test('run: edits on the issuing form or its authorized return preserve both the form and validated file',async t=>{
  const draft='<input aria-label="Other work" value="SYNTHETIC_DRAFT">';
  for(const mode of ['additional','edited','redraw'])await t.test(mode,async t=>{
    let viewer;
    const r=await runFixture(t,exportedHeading,{onPage:p=>{viewer=p;},
      issuing:mode==='additional'?`document.body.insertAdjacentHTML('beforeend',${JSON.stringify(draft)});`:
        mode==='edited'?`document.querySelector('input[aria-label="${drafts.start}"]').value='EDITED_DATE';`:'',
      returnExtra:mode==='redraw'?draft:''
    });
    const result=await r.run(dv,'late-edit',()=>{});
    assert.equal(result.records,1);assert.equal(result.review_required,true);assert.equal(result.review_reason,'catalog_form_changed');
    assert.match(await readFile(path.join(r.dir,result.name),'utf8'),/Fictional,Ana/);
    assert.equal(r.page.url(),origin+'/#/form/report');assert.equal(r.page.isClosed(),false);
    assert.equal(await r.page.evaluate(()=>window.discards||0),0);
    assert.equal(await pageKind(r.page,{anchor:true,job:{filters:dv}}),'unknown');
    if(mode!=='redraw')assert.equal(viewer.isClosed(),false);
    assert.equal(await r.page.getByRole('textbox',{name:mode==='edited'?drafts.start:'Other work',exact:true}).inputValue(),
      mode==='edited'?'EDITED_DATE':'SYNTHETIC_DRAFT');
  });
});

test('run: isolated XLSX publishes a complete workbook and rejects damaged downloads or unexpected controls',async t=>{
  for(const mode of ['supported','truncated','truncated styles','missing cell style','extra selector','replaced width']){
    await t.test(mode,async t=>{
      let requests=0,viewer;
      const malformed=mode.startsWith('truncated')||mode==='missing cell style';
      const r=await runFixture(t,exportedHeading,{xlsx:malformed?mode:true,replaceWidth:mode==='replaced width',
        extraSelector:mode==='extra selector'?'<select id="Foreign"><option>Page Header</option></select>':'',
        onPage:p=>{viewer=p;},
        onDownload:async (url,send)=>{requests++;assert.equal(url.searchParams.get('width'),'Page Header');await send();}
      });
      r.preserveTaskReview=true;
      const run=r.run({...dv,format:'xlsx'},'xlsx-fixture',()=>{});
      if(mode==='supported'){
        const result=await run;
        assert.equal(result.format,'xlsx');
        assert.deepEqual(await readFile(path.join(r.dir,result.name)),draftWorkbook);
        assert.equal(requests,1);assert.equal(viewer.isClosed(),true);
        assert.equal(originalViewerPages(r,r.ctx).size,0);
      }else if(malformed){
        await assert.rejects(run,error=>{
          assert.equal(error.code,'INVALID_DOWNLOAD');
          assert.equal(error.report_failure.primary_stage,'validate_report');
          assert.equal(error.report_failure.primary_code,'INVALID_DOWNLOAD');
          return true;
        });
        assert.deepEqual(await readdir(r.dir),[]);
        assert.equal(requests,1);
      }else{
        await assert.rejects(run,{code:'WORKER_REVIEW_REQUIRED'});
        assert.deepEqual(await readdir(r.dir),[]);assert.equal(requests,0);assert.equal(viewer.isClosed(),false);
      }
      assert.equal(await r.page.evaluate(()=>window.processes),1);
    });
  }
});

test('run: catalog accepts detail formulas and holds formula-derived scope at capture', {timeout:90000}, async t=>{
  for(const mode of ['detail','cached'])await t.test(mode,async t=>{
    const bytes=catalogFormulaWorkbook(mode);
    const r=await runFixture(t,exportedHeading,{xlsx:true,bookBytes:bytes});
    const store=new Store(':memory:'),q=new Queue(store,r,r.dir);
    t.after(()=>store.close());
    const job=await q.wait(q.submit({...dv,format:'xlsx'}).id,{timeoutMs:30000});
    if(mode==='detail'){
      assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
      assert.deepEqual(await readFile(path.join(r.dir,job.result.name)),bytes);
    }else{
      assert.deepEqual([job.state,job.code,job.result,q.paused],['failed','REPORT_MISMATCH',undefined,true]);
      assert.deepEqual(await readdir(r.dir),[]);
    }
  });
});

test('run: attachment arrival requires the unchanged original viewer and its issuing frame',async t=>{
  for(const [mode,okScript] of [
    ['pre-receipt warning',"location.href='/download';warning.hidden=false"],
    ['other viewer frame',"frames[0].location.href='/download'"],
    ['transient export popup',"window.open('/download')"]
  ])await t.test(mode,async t=>{
    let requests=0;
    const r=await runFixture(t,exportedHeading,{okScript,onDownload:async (_,send)=>{requests++;await send();}});
    await assert.rejects(r.run(dv,'unproved',()=>{}),{code:'WORKER_REVIEW_REQUIRED'});
    assert.deepEqual(await readdir(r.dir),[]);assert.equal(requests,1);
    assert.equal(await r.page.evaluate(()=>window.processes),1);
  });
});

test('queue: loss before catalog receipt publishes no bytes and requires lost-worker acknowledgment',async t=>{
  for(const [isolate,late] of [[true,false],[false,false],[true,true]])await t.test(`isolation ${isolate}, late page ${late}`,async t=>{
    let viewer,latePage,requests=0,checkpoint;
    let openCancellation;
    const cancelled=new Promise(resolve=>{openCancellation=resolve;});
    const r=await runFixture(t,exportedHeading,{onPage:p=>{viewer??=p;},
      onDownload:async ()=>{
        requests++;
        try{
          await viewer.close();
          if(late){
            const popup=r.ctx.waitForEvent('page');
            await r.page.evaluate(()=>window.open('about:blank'));
            latePage=await popup;await latePage.close();
          }
          await r.page.evaluate(()=>window.home());
          await assert.rejects(workers.cancel(()=>assert.fail('unsafe cancel')), {code:'WORKER_REVIEW_REQUIRED'});
        }finally{openCancellation();}
      }
    });
    const {ctx,page}=r,store=new Store(':memory:'),workers=new BrowserWorkers(r,2);
    t.after(()=>store.close());
    Object.assign(r,{preserveTaskReview:true,close:async()=>{await ctx.close();r.ctx=null;r.page=null;}});
    const run=r.run.bind(r);
    r.run=async (...args)=>{try{return await run(...args);}finally{if(requests)await cancelled;}};
    workers.acquire=async id=>{
      workers.workerReviewBegin(id);
      checkpoint=store.workerHolds()[0];
      workers.active.set(id,{runner:r,original:{ctx,page}});
      return r;
    };
    const q=new Queue(store,r,r.dir,undefined,{workers});
    q.policy.isolate_worker_holds=isolate;
    const j=await q.wait(q.submit(dv).id,{timeoutMs:15000});
    assert.equal(j.state,'failed');assert.equal(j.code,'WORKER_REVIEW_REQUIRED');assert.equal(j.attempts,1);assert.equal(requests,1);
    assert.equal(j.result,undefined);assert.deepEqual(store.snapshots(),[]);assert.deepEqual(await readdir(r.dir),[]);
    assert.deepEqual(store.workerHolds().map(x=>[x.id,x.phase]),[[checkpoint.id,'held']]);
    assert.equal(workers.retained.get(j.id).pages.includes(viewer),true);
    if(late)assert.equal(workers.retained.get(j.id).pages.includes(latePage),true);
    const loss=late?2:1;
    assert.deepEqual(workers.heldSurface(j.id),{loss,gone:false,reviewable:true,pages:[page]});
    assert.equal(await workers.reviewResolved(),false);assert.equal(workers.outs.size,0);
    const {lost}=q.workerReview.inspect();assert.equal(lost[0].loss,loss);
    assert.throws(()=>q.workerReview.requireAvailable(),{code:'WORKER_REVIEW_ACK_REQUIRED'});
    assert.equal(await workers.resolveLost(q.workerReview.liveLost(lost),()=>true),true);
    q.workerReview.acknowledge(lost);assert.deepEqual(store.workerHolds(),[]);
  });
});
