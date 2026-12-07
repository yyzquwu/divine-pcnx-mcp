// Invariants of report request canonicalisation (report.mjs validate), the catalog (catalog.mjs), program scope
// (program-scope.mjs), Pacific dates and title overrides (report-title-overrides.mjs). Area: report. Ids INV-REPORT-01..18.
// Every check runs the real exported functions. validate reads the clock only through todayPacific(); every validate call here
// runs under withFixedNow so the file does not depend on the clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, product } from './prop.mjs';
import { validate, ReportError, programs, dateText, headerMatches } from './report.mjs';
import { reports, reportById } from './catalog.mjs';
import { todayPacific, newReports, rowColumns } from './catalog-plans-drafts.mjs';
import { key } from './store.mjs';
import { isBlankProgramRequest, isBlankProgramBatch, blankProgramReports, BLANK_PROGRAMS } from './program-scope.mjs';
import { configureTitleOverrides, withTitleOverride, titleOverrides, PINNED_REPORT_FORM } from './report-title-overrides.mjs';
import { pacificDate, withFixedNow, daysInMonth, pad, addDays, quiet } from './proof-report-support.mjs';

const NOW = Date.UTC(2026, 11, 3, 20, 0, 0); // 2026-12-03 12:00 PST
const TODAY = '2026-12-03';
const V = x => withFixedNow(NOW, () => validate(x));
const outcome = x => { try { return { ok: V(x) }; } catch (e) { return { err: e }; } };
const ids = reports.map(r => r.id);
const KEYS = ['report', 'start_date', 'end_date', 'programs', 'format', 'date_basis'];

// A generator of requests validate accepts (at NOW). Programs: ALL, a shuffled subset of the packaged names, or BLANK where allowed.
const validRequest = fc.constantFrom(...reports).chain(spec => fc.record({
  start: fc.integer({ min: Date.UTC(2000, 0, 1) / 86400000, max: Date.UTC(2026, 10, 1) / 86400000 }),
  span: fc.integer({ min: 0, max: Math.min(spec.max_days - 1, 900) }),
  progs: spec.agency_wide ? fc.constant(['ALL']) : fc.oneof(fc.constant(['ALL']), fc.shuffledSubarray(programs, { minLength: 1 }), ...(blankProgramReports.includes(spec.id) ? [fc.constant([BLANK_PROGRAMS])] : [])),
  basis: spec.date_bases ? fc.constantFrom(...Object.keys(spec.date_bases)) : fc.constant(undefined),
  format: fc.constantFrom(undefined, null, 'csv', 'xlsx'),
  basisKey: fc.boolean(), formatKey: fc.boolean()
}).map(({ start, span, progs, basis, format, basisKey, formatKey }) => {
  const s = new Date(start * 86400000).toISOString().slice(0, 10);
  let e = addDays(s, span); if (e > TODAY) e = TODAY;
  return { report: spec.id, start_date: s, end_date: e, programs: progs, ...(basis !== undefined || basisKey && !spec.date_bases ? { date_basis: basis } : {}), ...(format !== undefined || formatKey ? { format } : {}) };
}));

// Arbitrary JSON-ish requests biased towards the real keys and nasty values.
const nasty = fc.oneof(fc.constantFrom(...ids, 'ALL', 'BLANK', 'csv', 'xlsx', 'CSV', '2026-02-29', '2024-02-29', '2026-12-31', '0000-01-01', ' census', 'Census', '__proto__', 'constructor', 'toString', '', ...Object.keys(reportById('authorization-status').date_bases), ...programs),
  fc.jsonValue({ maxDepth: 2 }), fc.string(), fc.array(fc.constantFrom('ALL', 'BLANK', ...programs, 1, null), { maxLength: 16 }));
const anyRequest = fc.oneof(
  fc.dictionary(fc.constantFrom(...KEYS, 'patient', 'patid', 'site', 'provider', '__proto__'), nasty, { maxKeys: 8 }),
  validRequest.chain(r => fc.record({ k: fc.constantFrom(...KEYS, 'patient', 'site'), v: nasty }).map(({ k, v }) => ({ ...r, [k]: v }))),
  fc.jsonValue({ maxDepth: 3 })
);

// INV-REPORT-01. Argument (report.mjs:42-68): every step is total on JSON values. Line 43 rejects non-objects; 45 Object.keys of a
// plain object; 46 reportById is Array.find with ===; the basis check tests typeof string before Object.hasOwn (DEFECT-REPORT-01, Dec 3
// 2026), so ToPropertyKey only ever sees a string; 50-54 check typeof string before
// any string method; 55-59 compare validated strings and numbers; 60-64 check Array.isArray before length/includes/Set; 65-67 copy.
// Every failure goes through fail() = ReportError. Before Dec 3 2026 a null-prototype object as date_basis (outside JSON) made
// ToPropertyKey throw a TypeError; the string check now refuses it first with INVALID_DATE_BASIS: pinned below.
test('INV-REPORT-01 | PROVED-BY-ARGUMENT | validate is total on JSON values: it returns a request or throws a ReportError, never another error', () => {
  fc.assert(fc.property(anyRequest, x => { const o = outcome(JSON.parse(JSON.stringify(x ?? null))); return o.ok !== undefined || o.err instanceof ReportError; }));
});
test('INV-REPORT-01 note | a non-JSON null-prototype date_basis is refused with INVALID_DATE_BASIS (before DEFECT-REPORT-01 was fixed it threw a TypeError; unreachable from JSON callers)', () => {
  assert.throws(() => V({ report: 'authorization-status', start_date: '2026-01-01', end_date: '2026-01-02', programs: ['ALL'], date_basis: Object.create(null) }), e => e instanceof ReportError && e.code === 'INVALID_DATE_BASIS');
});

// INV-REPORT-02. Argument: reportById (catalog.mjs:14) is find(r => r.id === id); nothing normalises v.report, so only the exact
// catalog ids pass line 46-47, and the returned report is v.report itself (line 67).
test('INV-REPORT-02 | PROVED-BY-ARGUMENT | validate rejects every report id that is not exactly a catalog id (case, whitespace, unicode and lookalike variants included)', () => {
  const variant = fc.constantFrom(...ids).chain(id => fc.constantFrom(id.toUpperCase(), ` ${id}`, `${id} `, id.replace('-', '‑'), id.replace('-', '_'), id + '​', id.normalize('NFKD') + '́', [id], { id }));
  fc.assert(fc.property(validRequest, variant, (r, bad) => {
    if (ids.includes(bad)) return true;
    const o = outcome({ ...r, report: bad });
    return o.err?.code === 'UNSUPPORTED_REPORT' || o.err?.code === 'INVALID_DATE_BASIS';
  }));
  for (const id of ids) assert.equal(reportById(id).id, id);
  assert.equal(reportById('Census'), undefined);
});

// INV-REPORT-03. Argument: on success validate returns {report, start_date, end_date, programs copy, format (?? 'csv'), date_basis
// when the report has bases} (line 67). Feeding that back: same report and dates pass the same checks, format is now explicit and
// equal, programs equal, date_basis the same value, so the second call returns a deep-equal object.
test('INV-REPORT-03 | PROVED-BY-ARGUMENT | validate is idempotent: validate(validate(x)) deep-equals validate(x) for every accepted x', () => {
  fc.assert(fc.property(fc.oneof(validRequest, anyRequest), x => { const o = outcome(x); if (!o.ok) return true; assert.deepEqual(V(o.ok), o.ok); return true; }));
});

// INV-REPORT-04. Argument: line 67 copies report, both dates and programs unchanged (a new array with the same elements in the
// same order); nothing adds a program, replaces a list by ALL, or moves a date. Line 64 forces ALL only for agency-wide reports,
// which have no program control (INV-REPORT-13).
test('INV-REPORT-04 | PROVED-BY-ARGUMENT | validate never changes or widens the scope: same report, same dates, the same program list, and a single site never becomes ALL', () => {
  fc.assert(fc.property(fc.oneof(validRequest, anyRequest), x => {
    const o = outcome(x); if (!o.ok) return true;
    assert.equal(o.ok.report, x.report); assert.equal(o.ok.start_date, x.start_date); assert.equal(o.ok.end_date, x.end_date);
    assert.deepEqual(o.ok.programs, x.programs); assert.notEqual(o.ok.programs, x.programs);
    if (!x.programs.includes('ALL')) assert.equal(o.ok.programs.includes('ALL'), false);
    if (reportById(x.report).agency_wide) assert.deepEqual(o.ok.programs, ['ALL']);
    return true;
  }));
});

// INV-REPORT-05. Argument: line 44-45 reject any own key outside the six filter keys, and line 67 builds the output from those keys
// only; a patient, site or provider key can therefore never reach a job, and run() always clears the patient field (report.mjs:785).
test('INV-REPORT-05 | PROVED-BY-ARGUMENT | validate never yields a patient-, site- or provider-scoped request: any other key is rejected and the output has only the six filter keys', () => {
  fc.assert(fc.property(validRequest, fc.constantFrom('patient', 'patid', 'PATID', 'site', 'provider', 'client', 'Patient', 'report ', '__proto__'), nasty, (r, k, v) => {
    const o = outcome(JSON.parse(JSON.stringify({ ...r, [k]: v }))); return o.err?.code === 'INVALID_REQUEST';
  }));
  fc.assert(fc.property(validRequest, r => Object.keys(V(r)).every(k => KEYS.includes(k))));
});

// INV-REPORT-06. Argument: store.key (store.mjs:14) sorts the keys and the programs; validate turns a missing or null format into
// 'csv' and drops date_basis for reports without bases. So reordered keys, reordered programs, format omitted/null/'csv' and an
// explicit undefined date_basis give the same key. (validate's own output keeps the caller's program order: pinned below.)
test('INV-REPORT-06 | PROVED-BY-ARGUMENT | equivalent spellings (key order, program order, format omitted/null/csv, undefined date_basis) get the same store key', () => {
  fc.assert(fc.property(validRequest, fc.integer(), (r, seed) => {
    const shuffled = [...r.programs].sort(() => 0).reverse(), entries = Object.entries(r);
    const rot = entries.slice(Math.abs(seed) % entries.length).concat(entries.slice(0, Math.abs(seed) % entries.length));
    const a = V(r), b = V({ ...Object.fromEntries(rot), programs: shuffled, ...(r.format === undefined || r.format === null || r.format === 'csv' ? { format: [undefined, null, 'csv'][Math.abs(seed) % 3] } : {}) });
    return key(a) === key(b);
  }));
});
test('INV-REPORT-06 note | validate output keeps the caller\'s program order; only the store key is order-free', () => {
  const r = { report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: [programs[1], programs[0]] };
  assert.deepEqual(V(r).programs, [programs[1], programs[0]]);
  assert.equal(key(V(r)), key(V({ ...r, programs: [programs[0], programs[1]] })));
});

// INV-REPORT-07 (DEFECT-REPORT-01, fixed Dec 3 2026). report.mjs validate tested Object.hasOwn(spec.date_bases, v.date_basis);
// hasOwn converts the key with ToPropertyKey, so ['authorization-end'] (or [['next-update']]) passed and was returned unchanged.
// Now date_basis must be a string that is an own basis id; anything else is INVALID_DATE_BASIS with the same message as an
// unknown basis string ("Choose <ids>.").
const arrayBasis = { report: 'problem-list-reminder', start_date: '2026-11-01', end_date: '2026-11-30', programs: ['ALL'], date_basis: ['next-update'] };
test('INV-REPORT-07 | PROVED-BY-ARGUMENT | date_basis is canonical: only an exact basis id string is accepted, and equivalent requests get one store key | DEFECT-REPORT-01 fixed Dec 3 2026', () => {
  fc.assert(fc.property(fc.constantFrom(...reports.filter(r => r.date_bases)), fc.integer({ min: 0, max: 2 }), (spec, depth) => {
    const basis = Object.keys(spec.date_bases)[0]; let wrapped = basis; for (let i = 0; i <= depth; i++) wrapped = [wrapped];
    const o = outcome({ report: spec.id, start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], date_basis: wrapped });
    return o.err?.code === 'INVALID_DATE_BASIS';
  }));
});
test('DEFECT-REPORT-01 pin | an array date_basis is refused with INVALID_DATE_BASIS and the unknown-basis message; the string request is unchanged', () => {
  const a = outcome(arrayBasis), u = outcome({ ...arrayBasis, date_basis: 'next-whatever' }), s = V({ ...arrayBasis, date_basis: 'next-update' });
  assert.equal(a.err?.code, 'INVALID_DATE_BASIS');
  assert.equal(a.err.status, 400);
  assert.equal(a.err.message, u.err.message);
  assert.equal(a.err.message, 'Choose next-review, next-update.');
  assert.equal(s.date_basis, 'next-update');
  assert.deepEqual(rowColumns['problem-list-reminder'].end_date(s), ['Next Update Date']);
  for (const b of [[['diagnosis-date']], ['diagnosis-date', 'x'], {}, 1, true, null]) assert.equal(outcome({ report: 'diagnosis-history', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], date_basis: b }).err?.code, 'INVALID_DATE_BASIS', JSON.stringify(b));
  assert.equal(V({ report: 'diagnosis-history', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], date_basis: 'diagnosis-date' }).date_basis, 'diagnosis-date');
});

// Guard for DEFECT-REPORT-01. Oracle: validate exactly as at commit 9ec381a, frozen below. For every request (valid ones from
// validRequest and arbitrary JSON from anyRequest, each also with date_basis replaced by a string, a nested array of a real
// basis id, or removed) the new validate gives the oracle's outcome (same value, or same error code, message and status),
// except where the oracle let a non-string date_basis through its basis check: there the new outcome is INVALID_DATE_BASIS.
const oldFail = (code, message, status) => { throw new ReportError(code, message, status); };
const oldValidate = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) oldFail('INVALID_REQUEST', 'Send a JSON object.');
  const keys = ['report', 'start_date', 'end_date', 'programs', 'format', 'date_basis'];
  if (Object.keys(v).some(k => !keys.includes(k))) oldFail('INVALID_REQUEST', 'An unsupported filter was supplied.');
  const spec = reportById(v.report);
  if (!spec) oldFail('UNSUPPORTED_REPORT', 'Choose a report returned by /api/reports.');
  if (spec.date_bases ? !Object.hasOwn(spec.date_bases, v.date_basis) : v.date_basis !== undefined)
    oldFail('INVALID_DATE_BASIS', spec.date_bases ? `Choose ${Object.keys(spec.date_bases).join(', ')}.` : 'This report has a fixed date basis; omit date_basis.');
  for (const k of ['start_date', 'end_date']) {
    const d = v[k];
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d)
      oldFail('INVALID_DATE', 'Use valid dates in YYYY-MM-DD format.');
  }
  if (v.start_date > v.end_date) oldFail('INVALID_RANGE', 'Start date must be on or before end date.');
  if (spec.end === null && v.end_date > todayPacific()) oldFail('INVALID_DATE', 'This report has no end-date parameter; end_date is the as-of export date and cannot be in the future.');
  if (spec.end_max_today && v.end_date > todayPacific()) oldFail('INVALID_DATE', 'This report shows current document state; end_date cannot be in the future.');
  if ((Date.parse(v.end_date) - Date.parse(v.start_date)) / 86400000 >= spec.max_days)
    oldFail('RANGE_TOO_LARGE', `This report supports at most ${spec.max_days} inclusive days per request.`);
  if (!Array.isArray(v.programs) || !v.programs.length || v.programs.length > programs.length || new Set(v.programs).size !== v.programs.length)
    oldFail('INVALID_PROGRAMS', 'Select ALL or one or more distinct program names.');
  if (!isBlankProgramRequest(v.report, v.programs) && (v.programs.includes('ALL') ? v.programs.length !== 1 : v.programs.some(p => !programs.includes(p)))) // L: ['BLANK'] (program-scope.mjs)
    oldFail('INVALID_PROGRAMS', 'Use ALL by itself, or exact program names returned by /api/reports.');
  if (spec.agency_wide && (v.programs.length !== 1 || v.programs[0] !== 'ALL')) oldFail('INVALID_PROGRAMS', 'This report is agency-wide; use ALL.');
  const format = v.format ?? 'csv';
  if (!spec.formats.includes(format)) oldFail('UNSUPPORTED_FORMAT', 'Choose CSV or XLSX.');
  return { report: v.report, start_date: v.start_date, end_date: v.end_date, programs: [...v.programs], format, ...(spec.date_bases ? { date_basis: v.date_basis } : {}) };
};
const OV = x => withFixedNow(NOW, () => oldValidate(x));
const oldOutcome = x => { try { return { ok: OV(x) }; } catch (e) { return { err: e }; } };
const coercedBasis = x => { // the old basis check passed a value that is not a string
  if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some(k => !KEYS.includes(k))) return false;
  const spec = reportById(x.report);
  return !!spec?.date_bases && typeof x.date_basis !== 'string' && Object.hasOwn(spec.date_bases, x.date_basis);
};
const sameOutcome = (a, b, what) => {
  if (a.ok !== undefined || b.ok !== undefined) { assert.deepStrictEqual(a.ok, b.ok, what); return; }
  assert.equal(a.err?.code, b.err?.code, what); assert.equal(a.err?.message, b.err?.message, what); assert.equal(a.err?.status, b.err?.status, what);
};
test('DEFECT-REPORT-01 guard | TESTED | validate equals the frozen 9ec381a validate on every request except a non-string date_basis the old check coerced, which is now INVALID_DATE_BASIS', () => {
  const basisVariant = fc.oneof(fc.constant('keep'), fc.constant('remove'), fc.constantFrom('authorization-end', 'next-update', 'diagnosis-date', 'next-review', 'x'), fc.constantFrom([['next-update']], ['authorization-start'], ['diagnosis-entry']));
  let same = 0, refused = 0, validSame = 0;
  fc.assert(fc.property(fc.oneof(validRequest, validRequest, anyRequest), basisVariant, (x, b) => {
    let r = x;
    if (b !== 'keep' && x && typeof x === 'object' && !Array.isArray(x)) { r = { ...x }; if (b === 'remove') delete r.date_basis; else r.date_basis = b; }
    const o = oldOutcome(r), n = outcome(r);
    if (coercedBasis(r)) { assert.equal(n.err?.code, 'INVALID_DATE_BASIS', JSON.stringify(r)); refused++; return; }
    sameOutcome(n, o, JSON.stringify(r)); same++; if (o.ok) validSame++;
  }), { numRuns: 6000 });
  assert.ok(validSame > 1000 && refused > 50, JSON.stringify({ same, validSame, refused }));
  // Every report, every basis id (or none), every format, ALL: exhaustive over the catalog.
  let n = 0;
  for (const spec of reports) for (const basis of spec.date_bases ? Object.keys(spec.date_bases) : [undefined]) for (const format of [undefined, null, 'csv', 'xlsx']) {
    const r = { report: spec.id, start_date: '2026-11-01', end_date: '2026-11-30', programs: ['ALL'], ...(basis ? { date_basis: basis } : {}), ...(format !== undefined ? { format } : {}) };
    sameOutcome(outcome(r), oldOutcome(r), JSON.stringify(r)); n++;
  }
  assert.ok(n >= reports.length * 4);
});

// INV-REPORT-08. Domain: start_date = end_date = 'YYYY-MM-DD' for YYYY in {0000, 1900, 2000, 2023, 2024, 2025, 2100, 9999} and every
// MM, DD in 00..99 (80,000 strings). The years cover every Gregorian leap class (divisible by 400; by 100 not 400; by 4 not 100;
// not by 4) and both ends of the 4-digit range; validate's date check (line 52) depends on the year only through that class.
// Non-digit or wrongly sized strings fail the anchored ASCII regex. Expected = an independent calendar (proof-report-support.mjs).
test('INV-REPORT-08 | PROVED-EXHAUSTIVE | validate accepts a date string exactly when it is a real calendar date (month ends, leap days, centuries)', () => {
  let n = 0;
  for (const [y, m, d] of product([0, 1900, 2000, 2023, 2024, 2025, 2100, 9999], [...Array(100).keys()], [...Array(100).keys()])) {
    const s = `${pad(y, 4)}-${pad(m)}-${pad(d)}`, real = m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
    const o = outcome({ report: 'census', start_date: s, end_date: s, programs: ['ALL'] });
    assert.equal(!!o.ok, real, s); if (!real) assert.equal(o.err.code, 'INVALID_DATE', s); n++;
  }
  assert.equal(n, 80000);
  for (const s of ['2026-1-01', '26-01-01', '2026-01-01 ', '2026-01-01T00:00', '２０２６-01-01', '+02026-01-01', '2026/01/01']) assert.equal(outcome({ report: 'census', start_date: s, end_date: '2026-12-01', programs: ['ALL'] }).err.code, 'INVALID_DATE', s);
});

// INV-REPORT-09. Domain: every catalog report x start in {month ends, leap days, US DST change days, year ends of 2023-2025} (14) x
// end = start + k for k in {-1, 0, 1, max_days-2, max_days-1, max_days} (6), minus ends after TODAY for end_max_today reports.
// Date.parse of a date-only ISO string is UTC midnight, so the day difference is an exact integer: no DST or time zone effect.
test('INV-REPORT-09 | PROVED-EXHAUSTIVE | start after end is rejected; a range of exactly max_days inclusive days is accepted and one more day is rejected', () => {
  const starts = ['2023-01-31', '2023-02-28', '2024-02-29', '2024-03-10', '2024-11-03', '2024-12-31', '2025-02-28', '2025-03-09', '2025-04-30', '2025-11-02', '2025-12-31', '2000-02-29', '1999-12-31', '2026-03-08'];
  let n = 0;
  for (const [spec, s] of product(reports, starts)) for (const k of [-1, 0, 1, spec.max_days - 2, spec.max_days - 1, spec.max_days]) {
    const e = addDays(s, k), r = { report: spec.id, start_date: s, end_date: e, programs: ['ALL'], ...(spec.date_bases ? { date_basis: Object.keys(spec.date_bases)[0] } : {}) };
    const o = outcome(r);
    const want = k < 0 ? 'INVALID_RANGE' : spec.end_max_today && e > TODAY ? 'INVALID_DATE' : k + 1 > spec.max_days ? 'RANGE_TOO_LARGE' : null;
    assert.equal(o.err?.code ?? null, want, JSON.stringify(r)); n++;
  }
  assert.equal(n, reports.length * starts.length * 6);
});

// INV-REPORT-10. Domain: for every UTC day of 2024-01-01 .. 2028-12-31 (1,827 days) the instants 07:00 - 1 ms, 07:00, 08:00 - 1 ms,
// 08:00 and 20:00 UTC (9,135 instants). Both the Intl result and the rule model are step functions of the instant that can change
// only at a Los Angeles midnight, which is always 07:00 UTC (PDT) or 08:00 UTC (PST); between those points both are constant. So
// agreement on both sides of every candidate step and at one interior point of each day is agreement at every instant of the period
// (given that Intl's result is a civil date, which the asserted format and the agreement itself confirm). The DST change instants
// (10:00 and 09:00 UTC) do not move the date. Expected comes from the written US DST rule, not from Intl.
test('INV-REPORT-10 | PROVED-EXHAUSTIVE | todayPacific is the Los Angeles civil date at every instant, including both sides of every Pacific midnight and DST change 2024-2028', () => {
  let n = 0;
  for (let t = Date.UTC(2024, 0, 1); t < Date.UTC(2029, 0, 1); t += 86400000) for (const h of [7 * 3600000 - 1, 7 * 3600000, 8 * 3600000 - 1, 8 * 3600000, 20 * 3600000]) {
    const ms = t + h, got = todayPacific(new Date(ms));
    if (got !== pacificDate(ms) || !/^\d{4}-\d{2}-\d{2}$/.test(got)) assert.fail(`${new Date(ms).toISOString()}: ${got} != ${pacificDate(ms)}`); n++;
  }
  assert.equal(n, 1827 * 5);
});

// INV-REPORT-11. Domain: for each day of 2024-2026 that is a DST change day, a month end, Feb 28/29 or Dec 31, the instants
// UTC 06:59:59.999, 07:00, 07:59:59.999, 08:00 and 08:00 + 1 ms (both possible Pacific midnights); for each, end_date in
// {Pacific today - 1, today, today + 1, UTC date + 1}. documents-in-draft (end_max_today) must accept exactly end <= Pacific today;
// census (no future rule) must accept all; authorization-status (future end dates are its purpose) must accept all.
test('INV-REPORT-11 | PROVED-EXHAUSTIVE | the future end-date rule uses the Pacific date, not the UTC date, on both sides of midnight', () => {
  const days = [];
  for (let t = Date.UTC(2024, 0, 1); t < Date.UTC(2027, 0, 1); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10), [y, m, dd] = d.split('-').map(Number);
    if (dd === daysInMonth(y, m) || (m === 2 && dd >= 28)) days.push(t);
  }
  for (const y of [2024, 2025, 2026]) for (const [mm, n] of [[2, 2], [10, 1]]) { const first = new Date(Date.UTC(y, mm, 1)).getUTCDay(); days.push(Date.UTC(y, mm, 1 + ((7 - first) % 7) + 7 * (n - 1))); }
  let count = 0;
  for (const day of days) for (const ms of [day + 7 * 3600000 - 1, day + 7 * 3600000, day + 8 * 3600000 - 1, day + 8 * 3600000, day + 8 * 3600000 + 1]) {
    const today = pacificDate(ms);
    for (const end of [addDays(today, -1), today, addDays(today, 1), addDays(new Date(ms).toISOString().slice(0, 10), 1)]) {
      const start = addDays(today, -10), run = report => withFixedNow(ms, () => { try { validate({ report, start_date: start, end_date: end, programs: ['ALL'], ...(report === 'authorization-status' ? { date_basis: 'authorization-end' } : {}) }); return null; } catch (e) { return e.code; } });
      assert.equal(run('documents-in-draft'), end > today ? 'INVALID_DATE' : null, `${new Date(ms).toISOString()} end ${end}`);
      assert.equal(run('census'), null); assert.equal(run('authorization-status'), null); count++;
    }
  }
  assert.equal(count, days.length * 5 * 4);
});

// INV-REPORT-12. Domain: every calendar date 1900-01-01 .. 2100-12-31 (73,414 dates). dateText must give MM/DD/YYYY, and the header
// parser (headerMatches, report.mjs:71) must read back exactly that date from the padded form and the unpadded M/D/YYYY form; a
// two-digit-year rendering must never verify.
test('INV-REPORT-12 | PROVED-EXHAUSTIVE | the typed date (dateText) and the header date parser agree for every date 1900-2100; two-digit years never verify', () => {
  let n = 0;
  for (let t = Date.UTC(1900, 0, 1); t <= Date.UTC(2100, 11, 31); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10), [y, m, dd] = d.split('-'), v = { report: 'census', start_date: d, end_date: d, programs: ['ALL'] };
    const typed = dateText(d);
    if (typed !== `${m}/${dd}/${y}`) assert.fail(d);
    if (!headerMatches(`Date Range: ${typed} to ${typed}`, v) || !headerMatches(`Date Range: ${+m}/${+dd}/${y} - ${+m}/${+dd}/${y}`, v)) assert.fail(d);
    if (headerMatches(`Date Range: ${m}/${dd}/${y.slice(2)} - ${m}/${dd}/${y.slice(2)}`, v)) assert.fail(d);
    n++;
  }
  assert.equal(n, 73414);
});

// INV-REPORT-13. Domain: the whole catalog (12 entries).
test('INV-REPORT-13 | PROVED-EXHAUSTIVE | catalog: unique ids, exact lookup, every report without a program control is agency-wide (ALL only), both formats, positive max_days, non-empty bases', () => {
  assert.equal(new Set(ids).size, ids.length);
  for (const spec of reports) {
    assert.equal(reportById(spec.id), spec);
    if (!spec.program) assert.equal(spec.agency_wide, true, spec.id); // otherwise a site request would run unfiltered and be labelled with the site
    assert.deepEqual(spec.formats, ['csv', 'xlsx']);
    assert.ok(Number.isSafeInteger(spec.max_days) && spec.max_days > 0);
    assert.ok(spec.start && (spec.end || spec.end === null));
    if (spec.date_bases) assert.ok(Object.keys(spec.date_bases).length > 0 && Object.values(spec.date_bases).every(x => typeof x === 'string' && x));
    if (spec.agency_wide) for (const p of programs) assert.equal(outcome({ report: spec.id, start_date: '2026-01-01', end_date: '2026-01-02', programs: [p], ...(spec.date_bases ? { date_basis: Object.keys(spec.date_bases)[0] } : {}) }).err.code, 'INVALID_PROGRAMS');
  }
});

// INV-REPORT-14. Domain: report in (12 catalog ids + 'authorization-status ', 'Authorization-Status', '', null) x programs in (every
// list of length 0..2 over ['BLANK','ALL','blank','BLANK ', programs[0]] = 31 lists, plus 'BLANK', null, {}, ['BLANK','BLANK'],
// [['BLANK']]): 16 x 36 = 576 cases. isBlankProgramRequest compares with === and length, so no value outside behaves differently.
test('INV-REPORT-14 | PROVED-EXHAUSTIVE | BLANK is a scope only for authorization-status and only as exactly [\'BLANK\']; it is never ALL and never a site', () => {
  const alpha = ['BLANK', 'ALL', 'blank', 'BLANK ', programs[0]], lists = [[], ...alpha.map(a => [a]), ...[...product(alpha, alpha)]];
  const progs = [...lists, 'BLANK', null, {}, [['BLANK']]], reps = [...ids, 'authorization-status ', 'Authorization-Status', '', null];
  let n = 0;
  for (const [r, p] of product(reps, progs)) {
    const want = r === 'authorization-status' && Array.isArray(p) && p.length === 1 && p[0] === 'BLANK';
    assert.equal(isBlankProgramRequest(r, p), want); assert.equal(isBlankProgramBatch({ report: r, filters: { programs: p } }), want);
    const o = outcome({ report: r, start_date: '2026-01-01', end_date: '2026-01-02', programs: p, ...(r && reportById(r)?.date_bases ? { date_basis: Object.keys(reportById(r).date_bases)[0] } : {}) });
    if (Array.isArray(p) && p.includes('BLANK')) assert.equal(!!o.ok, want, `${r} ${JSON.stringify(p)}`);
    if (o.ok && want) assert.deepEqual(o.ok.programs, ['BLANK']);
    n++;
  }
  assert.equal(n, reps.length * progs.length);
  assert.equal(isBlankProgramBatch(null), false); assert.equal(isBlankProgramBatch(undefined), false);
  const base = { report: 'authorization-status', start_date: '2026-01-01', end_date: '2026-01-02', date_basis: 'authorization-end', format: 'csv' };
  assert.notEqual(key({ ...base, programs: ['BLANK'] }), key({ ...base, programs: ['ALL'] }));
});

// INV-REPORT-15..18: title overrides. Domain: configs = {absent, null, [], 'x', {}} plus every single-entry object over ids
// (12 catalog ids + '__proto__' (own JSON key), 'constructor', 'toString', 'hasOwnProperty', '') x titles ('Valid Title (A)',
// 'ab', ' padded', 'two  spaces', 'Bad;char', 42, null, 'x'.repeat(81)) = 17 x 8 = 136, plus the two-entry object of both
// overridable ids; 142 configs. withTitleOverride is checked on every catalog spec and on spec copies with an unpinned form_id.
const tIds = [...ids, '__proto__', 'constructor', 'toString', 'hasOwnProperty', ''];
const tTitles = ['Valid Title (A)', 'ab', ' padded', 'two  spaces', 'Bad;char', 42, null, 'x'.repeat(81)];
const overridable = newReports.map(r => r.id);
const configs = () => [undefined, null, [], 'x', {}, ...[...product(tIds, tTitles)].map(([id, t]) => JSON.parse(`{${JSON.stringify(id)}:${JSON.stringify(t)}}`)), { [overridable[0]]: 'Valid Title (A)', [overridable[1]]: 'Other Valid / Title' }];
const validT = t => typeof t === 'string' && /^[A-Za-z0-9 _\/&().+-]{3,80}$/.test(t) && t === t.trim() && !/ {2,}/.test(t) && /[A-Za-z]/.test(t);
test('INV-REPORT-15 | PROVED-EXHAUSTIVE | a title override applies only to an overridable id with a valid title and a pinned report form id; every other spec is returned unchanged (same object)', () => {
  let n = 0;
  try {
    for (const c of configs()) {
      const cfg = c === undefined ? {} : { report_title_overrides: c }, got = quiet(() => configureTitleOverrides(cfg));
      const want = c && typeof c === 'object' && !Array.isArray(c) ? Object.fromEntries(Object.entries(c).filter(([id, t]) => overridable.includes(id) && validT(t))) : {};
      assert.deepEqual(got.titles, want, JSON.stringify(c)); assert.equal(Object.getPrototypeOf(got.titles), Object.prototype);
      for (const spec of [...reports, ...reports.map(s => ({ ...s, form_id: null })), ...reports.map(s => ({ ...s, form_id: 'clinical_form' }))]) {
        const out = withTitleOverride(spec), applies = Object.hasOwn(want, spec.id) && PINNED_REPORT_FORM.test(spec.form_id ?? '');
        if (!applies) assert.equal(out, spec);
        else { const { form, form_override, ...rest } = out, { form: f0, ...rest0 } = spec; assert.equal(form, want[spec.id]); assert.equal(form_override, true); assert.deepEqual(rest, rest0); }
        n++;
      }
    }
  } finally { quiet(() => configureTitleOverrides({})); }
  assert.equal(n, configs().length * reports.length * 3);
  assert.equal(withTitleOverride(undefined), undefined); assert.equal(withTitleOverride(null), null);
});
test('INV-REPORT-16 | PROVED-EXHAUSTIVE | an override never changes how the download is recognised: every overridable report declares its own csv_titles, and the override leaves csv_titles, form_id, labels and columns alone', () => {
  try {
    quiet(() => configureTitleOverrides({ report_title_overrides: Object.fromEntries(overridable.map(id => [id, 'Some Other Report'])) }));
    for (const id of overridable) {
      const spec = reportById(id), out = withTitleOverride(spec);
      assert.ok(Array.isArray(spec.csv_titles) && spec.csv_titles.length > 0, id); // without it inspectCsv would fall back to spec.form = the override
      assert.equal(out.csv_titles, spec.csv_titles); assert.equal(out.form_id, spec.form_id); assert.equal(out.start, spec.start); assert.equal(out.heading, spec.heading);
      assert.ok(!out.csv_titles.includes('Some Other Report'));
    }
  } finally { quiet(() => configureTitleOverrides({})); }
});
test('INV-REPORT-17 | PROVED-EXHAUSTIVE | configuring overrides replaces the previous configuration completely (no entry survives a later config), for every ordered pair of configs', () => {
  const cs = configs().filter((_, i) => i % 3 === 0 || i < 6); let n = 0;
  try {
    for (const [a, b] of product(cs, cs)) {
      quiet(() => configureTitleOverrides({ report_title_overrides: a })); const fresh = quiet(() => { configureTitleOverrides({}); return configureTitleOverrides({ report_title_overrides: b }); });
      quiet(() => configureTitleOverrides({ report_title_overrides: a })); const after = quiet(() => configureTitleOverrides({ report_title_overrides: b }));
      assert.deepEqual(after, fresh); assert.deepEqual(titleOverrides(), fresh); n++;
    }
  } finally { quiet(() => configureTitleOverrides({})); }
  assert.equal(n, cs.length ** 2);
});
// INV-REPORT-18. Argument: titleOverrides() returns copies ({...titles}, [...errors]); a caller mutating them cannot change
// active (report-title-overrides.mjs:31). Cross-checked below.
test('INV-REPORT-18 | PROVED-BY-ARGUMENT | the override state cannot be changed through the objects it returns', () => {
  try {
    const got = quiet(() => configureTitleOverrides({ report_title_overrides: { [overridable[0]]: 'Valid Title (A)' } }));
    got.titles[overridable[1]] = 'Injected Title'; got.errors.push('x'); titleOverrides().titles[overridable[1]] = 'Injected Title';
    assert.equal(withTitleOverride(reportById(overridable[1])), reportById(overridable[1]));
    assert.deepEqual(titleOverrides().errors, []);
  } finally { quiet(() => configureTitleOverrides({})); }
});
