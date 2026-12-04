// Invariants of viewer-header verification (report.mjs headerMatches, report-header.mjs), value-free diagnostics
// (report-diagnostics.mjs, report-header.mjs shapes, report-viewer-wait.mjs) and the "complete only after both validations" rule.
// Area: report. Ids INV-REPORT-20..37. Real exported functions only; no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fc, product, subsets, explore } from './prop.mjs';
import { headerMatches, dateText, programs, provider } from './report.mjs';
import { reports, reportById } from './catalog.mjs';
import { requiredColumns } from './catalog-plans-drafts.mjs';
import { headerChecks, headerPart, maskTemplate, validTemplate, dateShapes, headerShape, headerDiagnostic, MAX_PARENT_LINES, HEADER_WORDS } from './report-header.mjs';
import { reportFailure, reportCode } from './report-diagnostics.mjs';
import { viewerWaitState, viewerShape, runStarted, reportRunsActive } from './report-viewer-wait.mjs';
import { strings, numbers, addDays } from './proof-report-support.mjs';

const basesOf = spec => spec.date_bases ? Object.keys(spec.date_bases) : [undefined];
const req = (spec, start, end, basis) => ({ report: spec.id, start_date: start, end_date: end, programs: ['ALL'], format: 'csv', ...(basis ? { date_basis: basis } : {}) });
// The basis text headerMatches (report.mjs:72) requires; the combined path uses basis_header instead.
const basisText = (spec, b) => b ? ({ 'diagnosis-date': 'Diagnosis Date', 'diagnosis-entry': 'Submission Date' })[b] || spec.date_bases[b] : '';
const goodHeader = (spec, v) => `Date Range: ${dateText(v.start_date)} to ${dateText(v.end_date)} ${spec.basis_header ? `Report Type: ${spec.date_bases[v.date_basis]}` : basisText(spec, v.date_basis)}`;
const verifies = (spec, text, v) => spec.header_combine ? headerChecks(text, v, spec).ok : headerMatches(text, v);
const SAMPLE_RANGES = [['2026-11-01', '2026-11-30'], ['2024-02-29', '2024-03-31'], ['2025-12-31', '2026-01-01'], ['2026-03-08', '2026-03-08'], ['1999-12-31', '2000-02-29']];

// INV-REPORT-20. Domain: every catalog report x every basis x 5 sample ranges (month ends, leap days, year end, DST day) x headers
// {'', whitespace, the basis alone, the title alone, the good header with the start date removed, with the end date removed}.
test('INV-REPORT-20 | PROVED-EXHAUSTIVE | a missing header, or one without the requested start date (or end date, the form having one), never verifies; the full header does', () => {
  let n = 0;
  for (const spec of reports) for (const b of basesOf(spec)) for (const [s, e] of SAMPLE_RANGES) {
    const v = req(spec, s, e, b), good = goodHeader(spec, v);
    assert.equal(verifies(spec, good, v), true, `${spec.id} ${b} ${s}`);
    assert.equal(headerMatches(good, v), true);
    const bad = ['', '   \n ', basisText(spec, b), spec.title, good.replaceAll(dateText(s), ''), good.replaceAll(dateText(e), '')];
    for (const h of bad) { assert.equal(verifies(spec, h, v), false, `${spec.id} ${JSON.stringify(h)}`); assert.equal(headerMatches(h, v), false); n++; }
  }
  assert.ok(n > 300);
});

// INV-REPORT-21 (DEFECT-REPORT-02, fixed Dec 3 2026). Before the fix the date check was set membership: every M/D/YYYY in the text,
// and only that the requested start and end were among them, so a header stating another range verified when the requested end
// appeared anywhere else (a Printed/Run date), and the order was not checked. Now (report-header.mjs headerVerdict) a range under a
// recognised label (Date Range:, Provider Site Admission Dates:, From:, Begin/Start Date: .. End Date:) is an ordered pair that must
// equal the request; a Print/Run/Printed date can no longer stand in for it. Random over every report, basis and sample range.
const extraDate = { spec: reportById('census'), v: req(reportById('census'), '2026-11-01', '2026-12-03'), header: 'Provider Site Admission Dates: 11/01/2026 - 11/30/2026 Run Date: 12/03/2026' };
test('INV-REPORT-21 | TESTED, fixed Dec 3 2026 | a header whose stated range differs from the request never verifies', () => {
  fc.assert(fc.property(fc.constantFrom(...reports), fc.constantFrom(...SAMPLE_RANGES), fc.integer({ min: 1, max: 40 }), (spec, [s, e], k) => {
    const b = basesOf(spec)[0], v = req(spec, s, e, b), wrongEnd = addDays(e, -k) < s ? addDays(e, k) : addDays(e, -k);
    const h = goodHeader(spec, v).replace(`to ${dateText(e)}`, `to ${dateText(wrongEnd)}`) + ` Printed ${dateText(e)}`;
    return !verifies(spec, h, v);
  }));
});
test('DEFECT-REPORT-02 pin (fixed Dec 3 2026) | an extra date elsewhere in the header, or a reversed range, no longer confirms the request (single-element and combined paths)', () => {
  assert.equal(headerMatches(extraDate.header, extraDate.v), false);
  assert.equal(headerMatches('Date Range: 12/03/2026 - 11/01/2026', req(reportById('census'), '2026-11-01', '2026-12-03')), false);
  const plr = reportById('problem-list-reminder'), v = req(plr, '2026-12-01', '2027-02-28', 'next-review');
  assert.equal(headerChecks('Begin Date: 12/01/2026\nEnd Date: 01/31/2027\nReport Type: Review\nPrinted 02/28/2027', v, plr).ok, false);
  // The same headers stating the requested range still verify, with the extra date before or after it.
  assert.equal(headerMatches('Provider Site Admission Dates: 11/01/2026 - 12/03/2026 Run Date: 12/03/2026', extraDate.v), true);
  assert.equal(headerMatches('Run Date: 11/30/2026 Provider Site Admission Dates: 11/01/2026 to 12/03/2026', extraDate.v), true);
  assert.equal(headerChecks('Begin Date: 12/01/2026\nEnd Date: 02/28/2027\nReport Type: Review\nPrinted 01/31/2027', v, plr).ok, true);
  // Unlabelled or unrecognised layouts keep today's rule (dates present), e.g. "Changes for .. through ..".
  assert.equal(headerMatches('Changes for 11/01/2026 through 11/30/2026 Run Date: 12/03/2026 10:42:00 AM', req(reportById('financial-eligibility-change'), '2026-11-01', '2026-11-30')), true);
});

// INV-REPORT-22 (DEFECT-REPORT-03, fixed Dec 3 2026). report.mjs's pattern \d{1,2}\/\d{1,2}\/\d{4} had no boundaries, so a date glued to
// other digits was read as a requested date in the single-element path. Now every date is read with the combined path's look-arounds
// (no digit or slash on either side). Domain: 5 sample ranges x 4 glue characters x before/after = 40 cases, all checked.
test('INV-REPORT-22 | PROVED-EXHAUSTIVE, fixed Dec 3 2026 | a date glued to other digits or slashes never confirms a requested date', () => {
  let n = 0;
  for (const [[s, e], g, before] of product(SAMPLE_RANGES, ['1', '9', '0', '/'], [true, false])) {
    const v = req(reportById('census'), s, e), glue = d => before ? g + dateText(d) : dateText(d) + g;
    assert.equal(headerMatches(`Date Range: ${glue(s)} - ${glue(e)}`, v), false, `${g} ${before} ${s}`); n++;
  }
  assert.equal(n, 40);
});
test('DEFECT-REPORT-03 pin (fixed Dec 3 2026) | neither path reads 111/01/2026 or 11/30/20261 as the requested dates', () => {
  const v = req(reportById('census'), '2026-11-01', '2026-11-30');
  assert.equal(headerMatches('Date Range: 111/01/2026 - 11/30/20261', v), false);
  assert.equal(headerMatches('Date Range: 11/01/2026 - 11/30/2026', v), true);
  const d = reportById('documents-in-draft'), w = req(d, '2026-11-01', '2026-11-30');
  assert.equal(headerChecks('Start Date: 111/01/2026 End Date: 11/30/20261', w, d).ok, false);
  assert.equal(headerChecks('Start Date: 11/01/2026 End Date: 11/30/2026', w, d).ok, true);
});

// INV-REPORT-23 (DEFECT-REPORT-04, fixed Dec 3 2026). The single-element basis check is substring presence, so a header that names the
// other basis as well verified. Now a recognised selector label ("Date Selector:", the label authorization-status prints) is read:
// a value that starts with another basis name and not with the requested one is refused. Without a selector label the old rule
// stays (a header that only lists names verifies as before). Domain: both two-basis single-element reports x every ordered pair of
// distinct bases (3x2 + 2x1 = 8), all checked.
const twoBases = [reportById('authorization-status'), reportById('diagnosis-history')];
test('INV-REPORT-23 | PROVED-EXHAUSTIVE, fixed Dec 3 2026 | a header naming a different date basis as the selected one never verifies the requested basis', () => {
  let n = 0;
  for (const spec of twoBases) for (const [b, other] of product(Object.keys(spec.date_bases), Object.keys(spec.date_bases))) {
    if (b === other) continue;
    const v = req(spec, '2026-11-01', '2026-11-30', b);
    assert.equal(headerMatches(`Date Range: 11/01/2026 to 11/30/2026 Date Selector: ${basisText(spec, other)} ${basisText(spec, b)}`, v), false, `${spec.id} ${b}/${other}`);
    assert.equal(headerMatches(`Date Range: 11/01/2026 to 11/30/2026 Date Selector: ${basisText(spec, b)} ${basisText(spec, other)}`, v), true, `${spec.id} ${b}/${other}`);
    n++;
  }
  assert.equal(n, 8);
});
test('DEFECT-REPORT-04 pin (fixed Dec 3 2026) | without a selector label a header showing several bases still verifies for any it shows; with "Date Selector:" only the selected basis verifies', () => {
  const spec = reportById('authorization-status');
  for (const b of Object.keys(spec.date_bases)) {
    const v = req(spec, '2026-11-01', '2026-11-30', b);
    assert.equal(headerMatches('Date Range: 11/01/2026 to 11/30/2026 Begin Date of Auth End Date of Auth Data Entry Date', v), true);
    for (const o of Object.keys(spec.date_bases)) if (o !== b) assert.equal(headerMatches(`Date Range: 11/01/2026 to 11/30/2026 ${spec.date_bases[o]}`, v), false);
    for (const o of Object.keys(spec.date_bases)) {
      const h = `Parameters Selected: Patient: All Patients Date Selector: ${spec.date_bases[o]} Date Range: 11/01/2026 to 11/30/2026 Begin Date of Auth End Date of Auth Data Entry Date`;
      assert.equal(headerMatches(h, v), o === b, `${b} selected ${o}`);
    }
  }
});

// INV-REPORT-24 (DEFECT-REPORT-05, fixed in part Dec 3 2026). headerMatches and headerChecks took only the text and the request's
// dates/basis. Now a header line that is exactly another catalog report's PCNX title (form or CSV title), or a "Patient:"/"PATID:"
// parameter naming one patient (a number, or NAME (number)), is refused for every request (all requests are all-patients; "All
// Patients", "N/A" and blank are the real all-patients forms). Domain: every report x 3 forms of each, all checked.
// Still pending under the same id: site ("Program: ..."), provider ("Provider: ..."), a "Client:" label and a title after a "Report:"
// label: none of those labels has been observed in a real header, so nothing is recognised for them; XLSX downloads still get no
// title check (readExport is outside this change and the workbook's real layout is unobserved).
const foreign = ['Report: Progress Note Status Report', `Program: ${programs[3]}`, 'Provider: OTHER AGENCY INC', 'Client: TESTPATIENT, SYNTHETIC (000999)'];
const otherTitle = spec => reports.find(r => r.form !== spec.form && !(spec.csv_titles || []).includes(r.form)).form;
const named = ['Patient: TESTPATIENT, SYNTHETIC (000999)', 'Patient: 000999', 'PATID: 000999'];
test('INV-REPORT-24 | PROVED-EXHAUSTIVE, fixed Dec 3 2026 | a header whose title is another report\'s, or whose Patient:/PATID: names one patient, never verifies', () => {
  let n = 0;
  for (const spec of reports) for (const extra of [otherTitle(spec), ...named]) {
    const v = { ...req(spec, '2026-11-01', '2026-11-30', basesOf(spec)[0]), programs: spec.agency_wide ? ['ALL'] : [programs[0]] };
    assert.equal(verifies(spec, `${goodHeader(spec, v)}`, v), true, spec.id);
    assert.equal(verifies(spec, `${extra}\n${goodHeader(spec, v)}`, v), false, `${spec.id} ${extra}`); n++;
  }
  assert.equal(n, reports.length * 4);
});
test('INV-REPORT-24 | OPEN DEFECT (rest) | a header whose site, provider, Client: or Report:-labelled title differs from the request never verifies', { todo: 'DEFECT-REPORT-05' }, () => {
  for (const spec of reports) for (const extra of foreign) {
    const v = { ...req(spec, '2026-11-01', '2026-11-30', basesOf(spec)[0]), programs: spec.agency_wide ? ['ALL'] : [programs[0]] };
    assert.equal(verifies(spec, `${extra}\n${goodHeader(spec, v)}`, v), false, `${spec.id} ${extra}`);
  }
});
test('DEFECT-REPORT-05 pin (fixed in part Dec 3 2026) | site, provider, Client: and Report:-labelled text are still ignored; another report\'s title line and a named patient are refused', () => {
  const spec = reportById('discharge-reason'), v = { ...req(spec, '2026-11-01', '2026-11-30'), programs: [programs[0]] };
  for (const extra of foreign) assert.equal(headerMatches(`${extra} Parameters Selected: 11/01/2026 - 11/30/2026`, v), true);
  assert.equal(headerMatches('Progress Note Status Report\nParameters Selected: 11/01/2026 - 11/30/2026', v), false);
  assert.equal(headerMatches('Discharge Reason Report\nParameters Selected: 11/01/2026 - 11/30/2026', v), true);
  for (const p of named) assert.equal(headerMatches(`${p} Parameters Selected: 11/01/2026 - 11/30/2026`, v), false, p);
  for (const p of ['Patient: All Patients', 'Patient:', 'PATID: N/A,', 'Patient: N/A']) assert.equal(headerMatches(`Parameters Selected: ${p} Date Range: 11/01/2026 - 11/30/2026`, v), true, p);
});

// GUARD for DEFECT-REPORT-02..05 (Dec 3 2026): the fix must not refuse any ordinary header that verified before it. The oracle is a
// frozen copy of headerMatches (report.mjs) and headerChecks (report-header.mjs) as they were at a114eba. Generated: every catalog
// report and basis; every header shape measured in the 995 saved exports' parameter text (census "Provider Site Admission Dates:",
// authorization-status "Parameters Selected: Patient: All Patients Date Selector: .. Date Range:", county-aid-code "PATID: N/A,
// Provider: .. From:", medication-history "Date Range:", progress-note-status "Parameters Selected: / Patient:" with no value, the
// unlabelled shapes of the rest) plus the viewer shapes the existing tests use; the requested dates padded or not, "to" or a dash
// with any spacing or line breaks, single-day ranges, month and year ends, leap days; a Print/Run/Printed date (any date) before or
// after; ordinary clinical free text as extra lines; doubled spaces; and for the combined reports the header split over 1..MAX_MATCHES
// heading elements read by readCatalogHeader. Asserted: the new verdict equals the old one on every case.
import { headerVerdict, HEADER_RULES, HEADER_RULES_ALL, readCatalogHeader, MAX_MATCHES } from './report-header.mjs';
import { RUNS } from './prop.mjs';
function oldHeaderMatches(header, v) {
  const dates = (header.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).map(d => { const [m, day, y] = d.split('/'); return `${y}-${m.padStart(2, '0')}-${day.padStart(2, '0')}`; });
  const basis = ({'diagnosis-date':'Diagnosis Date','diagnosis-entry':'Submission Date'})[v.date_basis] || reportById(v.report)?.date_bases?.[v.date_basis];
  return dates.includes(v.start_date) && (dates.includes(v.end_date) || reportById(v.report)?.end === null) && (!basis || header.replace(/\s+/g, ' ').includes(basis));
}
const OLD_MDY = /(?<![\d/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/g;
function oldHeaderChecks(text, v, spec) {
  const t = String(text ?? '');
  const dates = [...t.matchAll(OLD_MDY)].map(m => `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`);
  const start_date = dates.includes(v.start_date), end_date = spec.end === null ? null : dates.includes(v.end_date);
  let basis = null;
  if (spec.date_bases && v.date_basis) {
    const want = spec.basis_header?.[v.date_basis];
    if (want) basis = new RegExp(want, 'i').test(t) && !Object.entries(spec.basis_header).some(([k, rx]) => k !== v.date_basis && new RegExp(rx, 'i').test(t));
    else basis = t.replace(/\s+/g, ' ').includes(spec.date_bases[v.date_basis]);
  }
  const ok = start_date && end_date !== false && basis !== false && oldHeaderMatches(t, v);
  return { ok, start_date, end_date, basis };
}
const fakeViewer = headings => {
  const el = t => ({ innerText: async () => t, locator: () => ({ innerText: async () => t }) });
  return { getByText: q => typeof q === 'string' ? { count: async () => 0 } : { first: () => ({ waitFor: async () => {} }), count: async () => headings.length, nth: i => el(headings[i]) } };
};
const loose = d => `${+d.slice(5, 7)}/${+d.slice(8, 10)}/${d.slice(0, 4)}`;
const SEPS = [' to ', ' - ', '-', ' – ', ' — ', '  to  ', '\nto\n', ' to\n', '\t-\t', ' -\n'];
const CLINICAL = ['SMITH, JOHN LCSW (12345)', 'DOE, JANE, AMFT #0042', 'Counselor: SMITH, JOHN (12345)', '(310) 555-0199', '405 West Manchester Blvd, Ste A+4, Los Angeles, CA 90044',
  'Group: Relapse Prevention (Room 2)', 'Sertraline 50 mg 1 tab PO daily x 30 days', 'Note: seen 3x/week (M/W/F)', 'ASAM 2.1 - IOP', 'Episode 2', 'Diagnosis: F10.20 Alcohol use disorder, moderate',
  'Page 1 of 3', 'Total Records 12', 'Run Time 10:42 AM', provider, 'Divine Healthcare Services, Inc.', 'Select Program(s) All', ...programs, 'Patient: All Patients', 'PATID: N/A', 'Patient:', 'Patient: N/A', 'Parameters Selected:'];
const printed = (form, d) => [`Print Date: ${d}`, `Print Date:${d}`, `Run Date: ${d} 10:42:00 AM`, `Printed ${d}`][form];
// The header shapes for one report: [text lines] given formatted dates a, b, the separator and the request's basis.
function shapes(spec, b, a, z, sep) {
  const N = basisText(spec, b), sel = b ? `Date Selector: ${N} ` : '';
  const out = [[`Date Range: ${a}${sep}${z} ${N}`], [`Date Range:\n${a}\nto\n${z} ${N}`], [`Parameters Selected: ${a}${sep}${z} ${N}`], [`Parameters Selected: Begin Date: ${a} End Date: ${z} ${N}`],
    [`Start Date: ${a} End Date: ${z} ${N}`], [`Enter Start Date: ${a} Enter End Date: ${z} ${N}`], [`${N ? N + ', ' : ''}${a} to ${z}`], [`Changes for ${a} through ${z} ${N}`],
    [`Provider Site Admission Dates: ${a}${sep}${z} ${N}`], ['Parameters Selected:', `Patient: All Patients ${sel}Date Range: ${a}${sep}${z} ${N}`],
    [`Parameters Selected: PATID: N/A, Provider: ${provider} From: ${a}${sep}${z} ${N}`], [`Date Range: ${a}${sep}${z} ${N}`, 'Parameters Selected:', 'Patient:'], [spec.form, `Date Range: ${a}${sep}${z} ${N}`]];
  if (spec.basis_header) out.push([`Begin Date: ${a}`, `End Date: ${z}`, `Report Type: ${spec.date_bases[b]}`], [`Report Type: ${spec.date_bases[b]}`, `Date Range: ${a}${sep}${z}`], [`Begin Date: ${a} End Date: ${z} Report Type: ${spec.date_bases[b]}`]);
  if (spec.id === 'documents-in-draft') out.push([`Start Date: ${a}`, `End Date: ${z}`], [`Enter Start Date: ${a}`, `Enter End Date: ${z}`, 'Document Status: Draft']);
  return out;
}
const dayArb = fc.oneof(fc.date({ min: new Date(Date.UTC(1999, 0, 1)), max: new Date(Date.UTC(2030, 11, 31)), noInvalidDate: true }).map(d => d.toISOString().slice(0, 10)),
  fc.tuple(fc.integer({ min: 1999, max: 2030 }), fc.integer({ min: 1, max: 12 }), fc.boolean()).map(([y, m, first]) => first ? `${y}-${String(m).padStart(2, '0')}-01` : addDays(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`, -1)));
const caseArb = fc.record({ spec: fc.constantFrom(...reports), bi: fc.nat(5), s: dayArb, len: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 40 }), fc.integer({ min: 28, max: 400 })),
  pa: fc.boolean(), pz: fc.boolean(), sep: fc.constantFrom(...SEPS), shape: fc.nat(20), print: fc.option(fc.record({ form: fc.nat(3), d: dayArb, after: fc.boolean() })),
  noise: fc.array(fc.record({ line: fc.constantFrom(...CLINICAL), after: fc.boolean() }), { maxLength: 4 }), wide: fc.boolean(), headings: fc.integer({ min: 1, max: MAX_MATCHES }) });
function build(c) {
  const bases = basesOf(c.spec), b = bases[c.bi % bases.length], e = addDays(c.s, c.len), v = req(c.spec, c.s, e, b);
  const a = (c.pa ? dateText : loose)(c.s), z = (c.pz ? dateText : loose)(e), all = shapes(c.spec, b, a, z, c.sep), lines = [...all[c.shape % all.length]];
  if (c.print) { const p = printed(c.print.form, (c.pa ? dateText : loose)(c.print.d)); c.print.after ? lines.push(p) : lines.unshift(p); }
  for (const n of c.noise) n.after ? lines.push(n.line) : lines.unshift(n.line);
  const out = c.wide ? lines.map(l => l.replace(/ /g, '  ')) : lines;
  return { v, lines: out, text: out.join('\n') };
}
test('DEFECT-REPORT-02..05 GUARD | every real and viewer header shape, generated widely, verifies exactly as before the fix (frozen oracle; single-element, combined and multi-heading paths)', async () => {
  let n = 0, verified = 0;
  await fc.assert(fc.asyncProperty(caseArb, async c => {
    const { v, lines, text } = build(c), spec = c.spec;
    const before = spec.header_combine ? oldHeaderChecks(text, v, spec).ok : oldHeaderMatches(text, v);
    const now = spec.header_combine ? headerChecks(text, v, spec).ok : headerMatches(text, v);
    assert.equal(now, before, JSON.stringify({ text, v }));
    assert.equal(headerMatches(text, v), oldHeaderMatches(text, v), JSON.stringify({ text, v }));
    if (spec.header_combine) {
      const k = Math.min(c.headings, lines.length), per = Math.ceil(lines.length / k), heads = Array.from({ length: k }, (_, i) => lines.slice(i * per, (i + 1) * per).join('\n')).filter(Boolean);
      const h = await readCatalogHeader(fakeViewer(heads), spec, v);
      assert.equal(h.ok, oldHeaderChecks(h.text, v, spec).ok, JSON.stringify({ heads, v }));
    }
    n++; if (before) verified++;
  }), { numRuns: RUNS * 25 });
  assert.ok(verified > n / 2, `only ${verified} of ${n} generated headers verify; the guard domain is not ordinary headers`);
});
// The exact masked shapes measured over the saved exports, with the requested dates put back, for every report they were seen on.
test('DEFECT-REPORT-02..05 GUARD | the real parameter shapes verify as before (fixed list)', () => {
  const real = {
    census: ['Provider Site Admission Dates: 11/01/2026 to 11/30/2026'],
    'authorization-status': ['Print Date: 12/03/2026', 'Parameters Selected: Patient: All Patients Date Selector: End Date of Auth Date Range: 11/01/2026 to 11/30/2026'],
    'county-aid-code': ['Print Date: 12/03/2026', `Parameters Selected: PATID: N/A, Provider: ${provider} From: 11/01/2026 to 11/30/2026`],
    'medication-history': ['Print Date: 12/03/2026', 'Date Range: 11/01/2026 to 11/30/2026'],
    'progress-note-status': ['Print Date:12/03/2026', 'Parameters Selected:', 'Patient:', 'Date Range: 11/01/2026 - 11/30/2026'],
    'financial-eligibility-change': ['Run Date: 12/03/2026 10:42:00 AM', 'Changes for 11/01/2026 through 11/30/2026']
  };
  for (const [id, lines] of Object.entries(real)) for (const order of [lines, [...lines].reverse()]) {
    const spec = reportById(id), v = req(spec, '2026-11-01', '2026-11-30', id === 'authorization-status' ? 'authorization-end' : undefined), text = order.join('\n');
    assert.equal(oldHeaderMatches(text, v), true, id); assert.equal(headerMatches(text, v), true, id);
    assert.deepEqual(headerVerdict(text, v).contradictions, [], id);
  }
});
// The replay contract: with no rules, headerVerdict is the old check exactly (any text); HEADER_RULES lists only known rule names.
test('DEFECT-REPORT-02..05 | headerVerdict with rules [] equals the old headerMatches on any text; every listed rule is a known one', () => {
  const tok = fc.oneof(fc.constantFrom('Date Range:', 'From:', 'Begin Date:', 'End Date:', 'Date Selector:', 'Patient:', 'PATID:', 'to', '-', '\n', '(000999)', 'Printed', 'End Date of Auth', 'Diagnosis Date', ...SAMPLE_RANGES.flat().map(dateText), ...reports.map(r => r.form)), fc.string({ maxLength: 6 }));
  fc.assert(fc.property(fc.constantFrom(...reports), fc.constantFrom(...SAMPLE_RANGES), fc.nat(), fc.array(tok, { maxLength: 16 }), (spec, [s, e], i, toks) => {
    const v = req(spec, s, e, basesOf(spec)[i % basesOf(spec).length]), t = toks.join(' ');
    assert.equal(headerVerdict(t, v, spec, { rules: [] }).ok, oldHeaderMatches(t, v));
    const now = headerVerdict(t, v, spec);
    assert.equal(now.ok, headerMatches(t, v)); assert.ok(!now.ok || now.legacy);
  }), { numRuns: RUNS * 10 });
  assert.deepEqual([...HEADER_RULES], [...HEADER_RULES_ALL]);
  for (const r of HEADER_RULES) assert.match(r, /^(date_boundaries|range_[a-z_]+|selector_[a-z_]+|title_other_report|patient_label|patid_label)$/);
});

// INV-REPORT-25. Domain (problem-list-reminder, the only report with basis_header): request basis in {next-review, next-update} x
// header = good dates + every subset of {'Report Type: Review', 'Report Type: Update', 'REPORT TYPE:review', 'Report Type Update',
// 'Review', 'Update'} in that order (64) = 128 cases. Expected: verifies iff some included line labels the requested basis and none
// labels the other (case-insensitive, colon optional, word boundary), exactly basis_header's rule.
test('INV-REPORT-25 | PROVED-EXHAUSTIVE | combined path: the labelled basis must be the requested one and the other basis must not be labelled', () => {
  const spec = reportById('problem-list-reminder'), lines = ['Report Type: Review', 'Report Type: Update', 'REPORT TYPE:review', 'Report Type Update', 'Review', 'Update'];
  const labels = { 'Report Type: Review': 'next-review', 'Report Type: Update': 'next-update', 'REPORT TYPE:review': 'next-review', 'Report Type Update': 'next-update' };
  let n = 0;
  for (const b of ['next-review', 'next-update']) for (const set of subsets(lines)) {
    const v = req(spec, '2026-12-01', '2027-02-28', b), text = ['Begin Date: 12/01/2026', 'End Date: 02/28/2027', ...set].join('\n');
    const shown = new Set(set.map(l => labels[l]).filter(Boolean));
    const want = shown.has(b) && shown.size === 1 && text.includes(spec.date_bases[b]);
    assert.equal(headerChecks(text, v, spec).ok, want, `${b} ${JSON.stringify(set)}`); n++;
  }
  assert.equal(n, 128);
});

// INV-REPORT-26. Argument: headerChecks (report-header.mjs:88) is ok only if headerMatches(t, v) is also true, so the combined path can
// only be stricter than the single-element rule. Cross-check over random headers built from relevant tokens.
const token = fc.oneof(fc.constantFrom('Date Range:', 'Start Date:', 'End Date:', 'Report Type:', 'Review', 'Update', 'to', '-', '\n', 'Printed', ...SAMPLE_RANGES.flat().map(dateText)), fc.date({ min: new Date(Date.UTC(1999, 0, 1)), max: new Date(Date.UTC(2027, 11, 31)), noInvalidDate: true }).map(d => dateText(d.toISOString().slice(0, 10))), fc.string({ maxLength: 6 }));
test('INV-REPORT-26 | PROVED-BY-ARGUMENT | the combined header check is never weaker than the single-element check', () => {
  fc.assert(fc.property(fc.constantFrom(...reports.filter(r => r.header_combine)), fc.constantFrom(...SAMPLE_RANGES), fc.array(token, { maxLength: 14 }), fc.nat(), (spec, [s, e], toks, i) => {
    const v = req(spec, s, e, basesOf(spec)[i % basesOf(spec).length]), t = toks.join(' ');
    return !headerChecks(t, v, spec).ok || headerMatches(t, v);
  }));
});

// INV-REPORT-27. Argument: headerPart (report-header.mjs:118-122) splits on newlines, finds the first line equal (after whitespace
// collapse, case-insensitive) to a column label of the report, and keeps only lines before it, at most MAX_PARENT_LINES. So anything
// after a column-label line, including every data row, is removed whatever it contains. Cross-check: params P (no label line), a label
// line C, arbitrary rows R: headerPart(P C R) = headerPart(P), and rows full of the requested dates do not change the verdict.
// Assumption noted in the report: the viewer renders a column label on a line of its own; a row-wise tab-joined header is not cut.
test('INV-REPORT-27 | PROVED-BY-ARGUMENT | in the combined path, text after the report\'s column-header line (the data rows) can never confirm a header', () => {
  for (const spec of reports.filter(r => r.header_combine)) {
    const labels = [...requiredColumns[spec.id], ...(typeof spec.date_field === 'string' ? [spec.date_field] : Object.values(spec.date_field))];
    fc.assert(fc.property(fc.array(fc.oneof(token, fc.constant('Report Type: Review')), { maxLength: 30 }), fc.constantFrom(...labels), fc.constantFrom('', ' ', '  ', 'UPPER'), fc.array(fc.string(), { maxLength: 5 }), (ptoks, label, deco, rows) => {
      const P = ptoks.join(' ').split('\n').filter(l => !labels.some(c => l.replace(/\s+/g, ' ').trim().toLowerCase() === c.toLowerCase())).join('\n');
      const C = deco === 'UPPER' ? label.toUpperCase() : deco + label + deco;
      const v = req(spec, '2026-11-01', '2026-11-30', basesOf(spec)[0]);
      const R = [...rows, dateText(v.start_date), dateText(v.end_date), 'Report Type: Review'].join('\n');
      const full = headerPart(`${P}\n${C}\n${R}`, spec);
      assert.equal(full, headerPart(P, spec));
      assert.ok(full.split('\n').length <= MAX_PARENT_LINES);
      if (!headerChecks(P, v, spec).ok) assert.equal(headerChecks(full, v, spec).ok, false);
      return true;
    }));
  }
});

// INV-REPORT-28. Argument (report-header.mjs:34-44): every token of the cut text becomes '{Month}', a HEADER_WORDS canonical word,
// 'A' x length, '9' x length, one printable ASCII non-alphanumeric character, or '?'; output stops before exceeding max. validTemplate
// (46-51) accepts exactly printable ASCII strings whose letter runs are A-runs or canonical words and with no digit 0-8 outside
// {Month}. Concatenation can join a canonical word with an adjacent A-run only if two letter tokens are adjacent, which the
// tokenizer (\p{L}+ is maximal) never produces; '{Month}' contains 'Month', removed before the letter check. Cross-check below.
const nastyText = fc.oneof(fc.string({ unit: 'binary', maxLength: 300 }), fc.string({ unit: 'grapheme', maxLength: 200 }), fc.array(fc.constantFrom(...HEADER_WORDS, 'May', 'june', 'SEPT', '{Month}', 'Ž', 'ǅ', '٣', '²', '𝐀', '́', 'Maya', 'Toby', '000999', 'Smith, Jane', '\t', ' ', '\n'), { maxLength: 60 }).map(a => a.join('')));
test('INV-REPORT-28 | PROVED-BY-ARGUMENT | a masked header template is always valid: at most 120 printable ASCII characters, only A-runs, allowlisted words, 9s and punctuation', () => {
  fc.assert(fc.property(nastyText, s => { const t = maskTemplate(s); return validTemplate(t) && t.length <= 120 && !/[0-8]/.test(t.replace(/\{Month\}/g, '')); }));
  assert.equal(maskTemplate('Client: Smith, Jane (000999) DOB 4/5/1980'), 'AAAAAA: AAAAA, AAAA (999999) AAA 9/9/9999');
  assert.equal(maskTemplate('Date Range: May 1 to June 30'), 'Date Range: {Month} 9 to {Month} 99');
});

// INV-REPORT-29. Argument (report-header.mjs:53-61): a DATE_LIKE match consists of \p{N}, \p{L} (month names), separators / . - , and
// \s; the output replaces \s+ by ' ', letters by A, digits by 9, cuts to 24 and keeps at most 8. Hence every shape matches
// validShape ^[A9 ,./-]{1,24}$. Cross-check below.
test('INV-REPORT-29 | PROVED-BY-ARGUMENT | date shapes contain only A, 9, space and , . / - (at most 8 of at most 24 characters)', () => {
  fc.assert(fc.property(nastyText, fc.array(fc.constantFrom('11/30/2026', '2026-11-30', 'Nov 30, 2026', '30-Nov-26', '١١/٣٠/٢٠٢٦', 'Sept. 1, 2026', '1.2.3'), { maxLength: 12 }), (s, ds) => {
    const out = dateShapes(s + ' ' + ds.join(' '));
    return out.length <= 8 && out.every(x => /^[A9 ,.\/-]{1,24}$/.test(x));
  }));
});

// A pool of every quoted string and property name in the diagnostic sources, so generated inputs reach every branch.
const src = ['report-diagnostics.mjs', 'report-header.mjs', 'report-viewer-wait.mjs'].map(f => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
const POOL = [...new Set([...src.matchAll(/'([^'\\\n]{1,60})'/g)].map(m => m[1]).concat([...src.matchAll(/\.([a-z_][a-z0-9_]{1,40})\b/g)].map(m => m[1])))];
const SECRET = 'Zq7Secret';
const leaf = fc.oneof(fc.constantFrom(...POOL), fc.constantFrom(SECRET, `${SECRET} 11/30/2026`, `11/30/2026${SECRET}`, 'A'.repeat(5) + SECRET), fc.integer({ min: -5, max: 5 }), fc.constantFrom(0, 63, 64, 65, 999, 1000, 100000, 2000001, 1e9, 2 ** 53, -1, 1.5, -0), fc.boolean(), fc.constant(null),
  fc.constantFrom('99/99/9999', '11/30/2026', 'AAA 99', 'Date Range: 99/99/9999', '?'));
const diagValue = fc.letrec(tie => ({
  v: fc.oneof({ depthSize: 'small', withCrossShrink: true }, leaf, fc.array(tie('v'), { maxLength: 6 }), tie('o')),
  o: fc.dictionary(fc.oneof(fc.constantFrom(...POOL), fc.constant(SECRET)), tie('v'), { maxKeys: 8 })
})).v;
const TOP = ['primary_stage', 'interrupted_stage', 'confirmation_reason', 'primary_code', 'cleanup_code', 'attempt', 'mismatch', 'surface', 'header', 'viewer', 'after_mode_wait_ms', 'picker', 'provider', 'discard_surface', 'export_options', 'check_list'];
const failureInput = fc.dictionary(fc.constantFrom(...TOP), diagValue, { maxKeys: TOP.length });
// `attempt` (the job's own attempt counter, report-diagnostics.mjs:38) is kept as any positive safe integer, uncapped; every other
// number is capped at or below 1e8. Found by a deep run (seed 998572819: {attempt: 1e9}); a code value, not page data.
const clean = out => { const j = JSON.stringify(out), { attempt, ...rest } = out ?? {}; return !j.includes(SECRET) && !j.includes('Zq') && [...numbers(rest)].every(x => Number.isSafeInteger(x) && x >= 0 && x <= 1e8) && (attempt === undefined || Number.isSafeInteger(attempt) && attempt > 0); };

// INV-REPORT-30. reportFailure is the durable sanitizer (queue.mjs:220 applies it again before a job is stored). Over every input key
// except `dialog`, no input string can reach the output unless it is a fixed vocabulary value, an MM/DD/YYYY date (mismatch) or a
// validated mask (header, check_list); numbers are non-negative safe integers, capped. Random testing over a generator built from
// every literal of the sources; the input space is unbounded, so this is not a proof.
test('INV-REPORT-30 | TESTED | report failure diagnostics never carry page text: only fixed vocabulary, booleans, capped counts, masked templates and MM/DD/YYYY dates', () => {
  fc.assert(fc.property(failureInput, x => clean(reportFailure(x))));
  for (const code of [SECRET, 'pcnx_timeout', '', null, 'TIMEOUT']) assert.equal(reportCode(code), 'OTHER_REPORT_ERROR');
  assert.equal(reportFailure({ mismatch: { field: 'start_date', expected: '11/30/2026', observed: 'SMITH, JANE' } }).mismatch.observed, null);
});
// INV-REPORT-31. reportFailure must be idempotent, because the job queue re-applies it (queue.mjs:220) to an already sanitized value.
test('INV-REPORT-31 | TESTED | re-sanitizing a sanitized failure changes nothing (reportFailure is idempotent), including with an attempt number added', () => {
  fc.assert(fc.property(failureInput, fc.integer({ min: 1, max: 9 }), (x, attempt) => {
    const once = reportFailure(x); assert.deepEqual(reportFailure(once), once);
    assert.deepEqual(reportFailure({ ...once, attempt }), { ...once, attempt }); return true;
  }));
});
// INV-REPORT-32. dialog.text / dialog.heading are copied (240/80 characters) by design for the billing opt-in diagnose_dialogs
// (report-diagnostics.mjs:9-11 comment). Argument that the report path never sets it: report.mjs builds every failure object it
// sanitizes at lines 908-909 (primary_stage, interrupted_stage, confirmation_reason, primary_code, mismatch, header, viewer), 913
// (surface) and 937 (cleanup_code); none has a `dialog` key. Cross-check: the source of Runner.run has no `dialog:` key.
test('INV-REPORT-32 | PROVED-BY-ARGUMENT | the catalog report path never hands dialog text to the sanitizer (the only free-text field, reserved for billing\'s opt-in)', () => {
  const report = readFileSync(new URL('report.mjs', import.meta.url), 'utf8'), run = report.slice(report.indexOf('  async run(input, id, update)'), report.indexOf('  async shutdownSurface()'));
  assert.ok(run.length > 1000); assert.equal(/\bdialog\s*:/.test(run), false);
  assert.equal(reportFailure({ dialog: { text: SECRET } }).dialog.text, SECRET); // the documented exception, pinned
});

// INV-REPORT-33. Argument (report-header.mjs:102-111): every output field goes through n() (safe int, capped), tri() (boolean/null),
// a strict boolean test, tpl() (validTemplate or '?') or shapes() (validShape filter), and only fixed keys are written.
test('INV-REPORT-33 | PROVED-BY-ARGUMENT | header diagnostics keep only fixed keys, capped counts, valid templates and date shapes, whatever they are given', () => {
  fc.assert(fc.property(diagValue, h => {
    const out = headerShape(h);
    if (!clean(out)) return false;
    for (const s of strings(out)) if (!(validTemplate(s) || /^[A9 ,.\/-]{1,24}$/.test(s) || s === '?')) return false;
    return true;
  }));
  // End to end from raw header text: diagnostic -> sanitizer keeps the structure, drops the values.
  const spec = reportById('problem-list-reminder'), raw = `Client: Smith, Jane (000999)\nBegin Date: 11/30/2026 Report Type: Review ${SECRET}`;
  const d = headerDiagnostic({ spec, count: 1, matches: [{ own: raw, parent: raw }], empty: false, checks: { start_date: true, end_date: false, basis: true } });
  const out = headerShape(d); assert.ok(clean(out)); assert.equal(JSON.stringify(out).includes('Smith'), false); assert.equal(JSON.stringify(out).includes('000999'), false);
});

// INV-REPORT-34. Domain: viewer in {none, closed, isClosed throws, url throws, url '', 'about:blank', the viewer URL, the viewer origin
// with another path, a lookalike host, http, a PCNX URL, a data: URL} (12) x startedAt in {undefined, NaN, now-5, now, now+5}. The
// output never contains the URL, blank <=> url_class blank, and the sanitizer keeps it unchanged.
test('INV-REPORT-34 | PROVED-EXHAUSTIVE | the blank-viewer diagnosis is a fixed class, never the URL, and survives sanitizing unchanged', () => {
  const V = 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?id=000999';
  const page = (url, closed = false) => ({ isClosed: () => { if (closed === 'throw') throw new Error(SECRET); return closed; }, url: () => { if (url === 'throw') throw new Error(SECRET); return url; } });
  const viewers = [[null, 'none'], [page(V, true), 'closed'], [page(V, 'throw'), 'unknown'], [page('throw'), 'unknown'], [page(''), 'blank'], [page('about:blank'), 'blank'], [page(V), 'report_viewer'],
    [page('https://lasapcnx.netsmartcloud.com/Other.aspx?x=000999'), 'other'], [page('https://lasapcnx.netsmartcloud.com.example/AvatarNX-ReportViewer/View.aspx?'), 'other'], [page('http://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?'), 'other'], [page('https://lasapcpcnx.netsmartcloud.com/#/home'), 'other'], [page('data:text/html,' + SECRET), 'other']];
  let n = 0;
  for (const [[viewer, cls], start] of product(viewers, [undefined, NaN, 995, 1000, 1005])) {
    const s = viewerWaitState(viewer, start, 1000);
    assert.equal(s.url_class, cls); assert.equal(s.blank, cls === 'blank');
    assert.equal(s.wait_ms, Number.isFinite(start) ? Math.max(0, 1000 - start) : null);
    assert.ok(!JSON.stringify(s).includes('netsmart') && !JSON.stringify(s).includes(SECRET));
    assert.deepEqual(viewerShape(s), s); n++;
  }
  assert.equal(n, 60);
  fc.assert(fc.property(diagValue, x => { const o = viewerShape(x); return clean(o) && ['none', 'blank', 'report_viewer', 'other', 'closed', 'unknown', undefined].includes(o.url_class); }));
});

// INV-REPORT-35. explore over the real runStarted / reportRunsActive: state = list of handles (open or ended), actions = start a run
// (at most 3) or call the end function of handle i (repeatedly allowed). Bound: action paths up to depth 7; the state space is closed
// (all 3-handle open/ended combinations) so the result holds for every sequence length.
test('INV-REPORT-35 | PROVED-BOUNDED | the running-report counter equals the number of unfinished runs; ending a run twice has no effect; it is never negative', async () => {
  const base = reportRunsActive();
  const replay = path => { const ends = [], open = []; try { for (const a of path) { if (a === 'start') { ends.push(runStarted()); open.push(true); } else { ends[a](); open[a] = false; } } return { active: reportRunsActive() - base, open: open.filter(Boolean).length, others: viewerWaitState(null, 0, 0).other_report_runs }; } finally { for (const e of ends) e(); } };
  const r = await explore({
    initial: [{ path: [] }],
    actions: ({ path }) => { const n = path.filter(a => a === 'start').length; return [...(n < 3 ? ['start'] : []), ...Array.from({ length: n }, (_, i) => i)]; },
    apply: ({ path }, a) => ({ path: [...path, a] }),
    key: ({ path }) => JSON.stringify([path.filter(a => a === 'start').length, ...[0, 1, 2].map(i => path.includes(i))]),
    invariant: ({ path }) => { const { active, open, others } = replay(path); return active === open && active >= 0 && others === Math.max(0, base + open - 1); },
    maxDepth: 7
  });
  assert.equal(r.counterexample, null); assert.equal(r.closed, true); assert.equal(reportRunsActive(), base);
  console.log(`[INV-REPORT-35] states ${r.states}, transitions ${r.transitions}`);
});

// INV-REPORT-36. Argument (report.mjs:741-940): Runner.run has exactly one `return result` (906). It is reached only after (a) the
// viewer header check passed: for header_combine reports h.ok (835-841), otherwise for non-history or XLSX reports headerMatches
// (843-850); for history CSV reports the CSV parameter rows are checked with headerMatches at 885; and (b) readExport accepted the
// file (883) and the .partial file was renamed (884). Every check that fails throws before 906. The finally block (925-940) may only
// add cleanup_warning to an existing result; it never creates one. queue.mjs:197-204 marks a catalog job complete only after run()
// resolves, and for CSV only through store.ingest (store.mjs:139-176), which re-reads the file and re-checks metadata (146) and, for
// history reports, the header (149). Cross-check: the structure of the source.
test('INV-REPORT-36 | PROVED-BY-ARGUMENT | a catalog capture is complete only after header validation and export validation both passed', () => {
  const report = readFileSync(new URL('report.mjs', import.meta.url), 'utf8'), run = report.slice(report.indexOf('  async run(input, id, update)'), report.indexOf('  async shutdownSurface()'));
  const returns = [...run.matchAll(/\breturn\b[^;]*;/g)].map(m => m[0]);
  assert.deepEqual(returns.filter(r => /result/.test(r)), ['return result;']);
  const at = s => { const i = run.indexOf(s); assert.ok(i > 0, s); return i; }, ret = at('return result;');
  for (const s of ['readCatalogHeader(content, spec, v)', 'if (!h.ok)', 'if (!headerMatches(header, v))', 'await readExport(`${file}.partial`', 'await rename(`${file}.partial`, file)', "if (spec.history && csv && !headerMatches("]) assert.ok(at(s) < ret, s);
  assert.equal((run.match(/result\s*=\s*\{/g) || []).length, 1); assert.ok(at('result = { name, bytes') > at('await readExport(`${file}.partial`'));
  // Every branch of the header check: combined, single-element (non-history or XLSX), and history CSV (checked after the download).
  assert.match(run, /if \(spec\.header_combine\) \{[\s\S]*?\} else if \(!spec\.history \|\| v\.format === 'xlsx'\) \{/);
  const queue = readFileSync(new URL('queue.mjs', import.meta.url), 'utf8'), i = queue.indexOf('j.result = await runner.run(');
  const after = queue.slice(i, queue.indexOf('break;', i));
  assert.ok(after.indexOf('await this.store.ingest(j,this.dir)') > 0 && /else \{ Object\.assign\(j,\{ state: 'complete'/.test(after));
  assert.ok(after.indexOf("j.filters.format === 'csv'") < after.indexOf("state: 'complete'"));
});

// INV-REPORT-37. Domain: url in {PCNX home, PCNX form, PCNX login, report viewer, Microsoft, foreign with a secret in path and hash,
// 'about:blank', url throws} (8) x every read resolving {true / 3, false / 0, throwing, never settling} (4) x isClosed in {false,
// true, throws} (3) x ownedPopupCount in {undefined, 2, 99} (3) = 288. The surface is fixed enums, booleans and capped counts, never
// the URL, and it is returned within its 500 ms bound (20 ms here) even when every read hangs.
import { reportSurface } from './report-diagnostics.mjs';
test('INV-REPORT-37 | PROVED-EXHAUSTIVE | the failure surface probe returns only fixed classes and capped counts, never a URL or page text, within its time bound', async () => {
  const urls = ['https://lasapcpcnx.netsmartcloud.com/#/home', 'https://lasapcpcnx.netsmartcloud.com/#/form/x', 'https://lasapcpcnx.netsmartcloud.com/#/login', 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?q=1', 'https://login.microsoftonline.com/x', `https://example.org/${SECRET}#/home/${SECRET}`, 'about:blank', 'throw'];
  const KEYS = new Set(['origin_class', 'route_class', 'read_state', 'page_closed', 'owned_popup_count', 'owned_popup_count_capped', 'logout_visible', 'enterprise_login_visible', 'system_chooser_visible', 'discard_visible', 'form_return_visible', 'modal_count', 'report_control_count', 'read_failures']);
  let n = 0;
  for (const [url, mode, closed, pops] of product(urls, ['yes', 'no', 'throw', 'hang'], [false, true, 'throw'], [undefined, 2, 99])) {
    const read = v => mode === 'throw' ? Promise.reject(new Error(SECRET)) : mode === 'hang' ? new Promise(() => {}) : Promise.resolve(v);
    const loc = { isVisible: () => read(mode === 'yes'), count: () => read(mode === 'yes' ? 3 : 0) };
    const page = { url: () => { if (url === 'throw') throw new Error(SECRET); return url; }, isClosed: () => { if (closed === 'throw') throw new Error(SECRET); return closed; }, getByRole: () => loc, locator: () => loc };
    const t0 = performance.now(), s = await reportSurface(page, { ownedPopupCount: pops, timeoutMs: 20 }), ms = performance.now() - t0;
    assert.ok(ms < 400, `took ${ms}`);
    assert.ok(Object.keys(s).every(k => KEYS.has(k)), JSON.stringify(s));
    assert.ok(!JSON.stringify(s).includes(SECRET) && !JSON.stringify(s).includes('example') && !JSON.stringify(s).includes('netsmart'));
    assert.ok(['pcnx', 'report_viewer', 'microsoft', 'netsmart_auth', 'other', 'unknown'].includes(s.origin_class));
    assert.ok(['complete', 'partial', 'unavailable', 'timed_out', 'page_closed'].includes(s.read_state));
    for (const x of numbers(s)) assert.ok(Number.isSafeInteger(x) && x >= 0 && x <= 64);
    if (closed === true) assert.equal(s.read_state, 'page_closed');
    else if (mode === 'hang') assert.equal(s.read_state, 'timed_out');
    n++;
  }
  assert.equal(n, 288);
});

// INV-REPORT-38. Domain: every pair (actual, expected) of lists of length 0..4 over {P, A, B, C} with expected duplicate-free
// (1+4+12+24+24 = 65 expected lists x 341 actual lists = 22,165 pairs). selectedMatches (report.mjs:75) must be exactly "same set, no
// extra, no missing" whenever the expected list has no duplicates. In run() the expected list is [provider, ...requested programs]
// (validate makes them distinct) or [provider, ...live options] for ALL; live options are not de-duplicated there (report.mjs:808),
// unlike the confirmation gate's own check (report-date-confirmation.mjs:79). Pinned below: with a duplicated expected entry the
// match can accept a missing program; reaching it needs PCNX to render the same program option twice (not observed).
import { selectedMatches } from './report.mjs';
test('INV-REPORT-38 | PROVED-EXHAUSTIVE | with a duplicate-free expected list, the provider/program selection check accepts exactly the expected set: a site request never passes with an extra or missing site', () => {
  const alpha = ['P', 'A', 'B', 'C'], lists = n => n === 0 ? [[]] : lists(n - 1).flatMap(l => alpha.map(a => [...l, a]));
  const all = [0, 1, 2, 3, 4].flatMap(lists), distinct = all.filter(l => new Set(l).size === l.length);
  let n = 0;
  for (const exp of distinct) for (const act of all) {
    const want = act.length === exp.length && new Set(act).size === act.length && exp.every(x => act.includes(x));
    if (selectedMatches(act, exp) !== want) assert.fail(`${act} vs ${exp}`); n++;
  }
  assert.equal(n, 65 * 341);
  assert.equal(selectedMatches(['P', 'A', 'B', 'X'], ['P', 'A', 'A', 'B']), true); // the duplicated-live-option case, pinned
});
