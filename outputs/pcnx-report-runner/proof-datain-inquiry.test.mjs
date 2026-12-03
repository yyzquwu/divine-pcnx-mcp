// Datain invariants for inquiry.mjs (Real Time 270/271 eligibility inquiry): month arithmetic, the supported window, agency
// episode selection, response classification and transport scope. Pure parts only. Invented data only.
// The connector runs on a Pacific-time laptop; pin the zone so local-date arithmetic is reproducible on any machine.
process.env.TZ = 'America/Los_Angeles';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc, product, RUNS} from './prop.mjs';
import {dates, episode, response, scope} from './inquiry.mjs';
import {daysIn, ymd} from './proof-datain-support.mjs';

const at = (t, ms) => t.mock.timers.enable({apis: ['Date'], now: ms});

// Domain: every month of 1971-2099 (1,548 months; the mock clock cannot go before 1970), each evaluated with the clock on the 15th of that month at noon UTC, so it
// is inside the supported window. The returned range is the first to the last day of that month by an independent Gregorian
// table (leap years 1972..2096 incl. 2000; see INV-DATAIN-41 for the 2100 and 2400 century rules).
test('INV-DATAIN-40 | PROVED-EXHAUSTIVE | an inquiry month covers exactly its first through its last calendar day (month ends, leap years, December rollover)', t => {
  let n = 0;
  for (let y = 1971; y <= 2099; y++) for (let m = 1; m <= 12; m++) {
    t.mock.timers.reset(); at(t, Date.UTC(y, m - 1, 15, 12));
    const month = `${y}-${String(m).padStart(2, '0')}`;
    assert.deepEqual(dates(month), {a: ymd(y, m, 1), z: ymd(y, m, daysIn(y, m))}, month);
    n++;
  }
  assert.equal(n, 1548);
});

// Domain: February of the century years {2000, 2100, 2400} (clock on Feb 15 of that year; years before 1970 cannot be clocked
// and are outside any supported window).
test('INV-DATAIN-41 | PROVED-EXHAUSTIVE | February month end follows the Gregorian century rule (2000 and 2400 leap; 2100 not)', t => {
  for (const [y, end] of [[2000, 29], [2100, 28], [2400, 29]]) {
    t.mock.timers.reset(); at(t, Date.UTC(y, 1, 15, 12));
    assert.equal(dates(`${y}-02`).z, `${y}-02-${end}`);
  }
});

// Domain: the month strings of a 6-character grid {YYYY-MM with MM in 00..13} plus malformed shapes: every non-matching string
// is refused before any date arithmetic (inquiry.mjs:8).
test('INV-DATAIN-42 | PROVED-EXHAUSTIVE | only YYYY-MM with a month 01-12 is accepted as an inquiry month', t => {
  at(t, Date.UTC(2026, 11, 3, 20));
  for (let mm = 0; mm <= 13; mm++) {
    const month = `2026-${String(mm).padStart(2, '0')}`;
    if (mm >= 1 && mm <= 12) dates(month); else assert.throws(() => dates(month), /Invalid month/);
  }
  for (const bad of ['2026-1', '26-01', '2026/01', '2026-01-01', ' 2026-01', '2026-01 ', '', '202601', '2026-001']) assert.throws(() => dates(bad), /Invalid month/);
});

// The supported window, at a fixed instant inside a day: accepted months are a contiguous run ending at the current month.
// Random clock instants 2020-2030, every month of the surrounding 3 years. Daytime clock (12:00-15:59 Pacific) so the UTC and
// local dates agree; the evening case is DEFECT-DATAIN-07.
test('INV-DATAIN-43 | TESTED | during the day, the accepted months are exactly the current month and the earlier months whose first day is after the same date last year', t => {
  fc.assert(fc.property(fc.integer({min: Date.UTC(2020, 0, 1) / 864e5, max: Date.UTC(2030, 0, 1) / 864e5}), fc.integer({min: 20, max: 23}), (day, hourUtc) => {
    t.mock.timers.reset(); at(t, day * 864e5 + hourUtc * 36e5);
    const now = new Date(day * 864e5 + hourUtc * 36e5), y = now.getFullYear(), m = now.getMonth() + 1, d = now.getDate();
    for (let k = -18; k <= 3; k++) {
      const mi = y * 12 + (m - 1) + k, yy = Math.floor(mi / 12), mm = mi % 12 + 1, month = `${yy}-${String(mm).padStart(2, '0')}`;
      // Lower bound: the same calendar date last year (Feb 29 rolls to Mar 1, as Date does); a month whose first day is that
      // date or earlier is refused.
      const lo = new Date(y - 1, m - 1, d), lower = ymd(lo.getFullYear(), lo.getMonth() + 1, lo.getDate());
      const first = ymd(yy, mm, 1), today = ymd(y, m, d);
      const expect = first <= today && first > lower;
      let ok = true; try { dates(month); } catch { ok = false; }
      assert.equal(ok, expect, `${month} at ${now.toISOString()}`);
    }
  }), {numRuns: RUNS > 200 ? RUNS : 300});
});

// DEFECT-DATAIN-07: inquiry.mjs:10 compares new Date('YYYY-MM-01') (UTC midnight) with the local clock. Between 4 PM (PDT 5 PM)
// and midnight Pacific on the last day of a month, UTC is already in the next month, so the NEXT month is accepted although it
// has not started locally. The inquiry is then sent for a future month (From = the 1st, which is tomorrow).
test('INV-DATAIN-44 | COUNTEREXAMPLE | an inquiry month whose first day is after today (Pacific) is refused', {todo: 'DEFECT-DATAIN-07'}, t => {
  at(t, Date.UTC(2026, 11, 1, 6)); // Nov 30 2026, 10:00 PM Pacific
  assert.equal(new Date().getDate(), 30);
  assert.throws(() => dates('2026-12'));
});
test('DEFECT-DATAIN-07 pin | on Nov 30 at 10 PM Pacific the month 2026-12 is accepted', t => {
  at(t, Date.UTC(2026, 11, 1, 6));
  assert.deepEqual(dates('2026-12'), {a: '2026-12-01', z: '2026-12-31'});
});

// ---- episode -----------------------------------------------------------------------------------------------------------
const AGENCY = 'Program: DIVINE HEALTHCARE SERVICES, INC.';
const label = (n, s, e, prog = AGENCY) => `Episode # ${n} Admit: ${s} Discharge: ${e ?? 'None'} ${prog}`;
const us = iso => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
// Month 2026-02 (a = 02-01, z = 02-28). Boundary dates around it.
const A = '2026-02-01', Z = '2026-02-28', POINTS = ['2026-01-15', '2026-01-31', A, '2026-02-14', '2026-02-27', Z, '2026-03-01', '2026-03-15'];
const EPS = [...product(POINTS, [...POINTS, null])].filter(([s, e]) => e === null || e >= s).map(([s, e], i) => ({s, e, i}));

// Domain: every list of 0-2 agency episodes with admit/discharge drawn from 8 boundary dates (or open), 44 episode shapes:
// 1 + 44 + 44^2 = 1,981 lists, each also with a foreign-program episode appended (3,962 cases).
// Returned episode: overlaps the month; if any episode covers the month end it is the only one that does; otherwise it is the
// only one overlapping the month. Anything else throws. Foreign-program episodes are never considered.
test('INV-DATAIN-45 | PROVED-EXHAUSTIVE | agency episode selection returns the single episode that covers the month end (else the single one overlapping the month), refuses every other case, and ignores other programs', () => {
  const lists = [[], ...EPS.map(e => [e]), ...[...product(EPS, EPS)]];
  let n = 0;
  for (const l of lists) for (const foreign of [false, true]) {
    const labels = l.map((e, k) => label(100 + k, us(e.s), e.e && us(e.e)));
    if (foreign) labels.push(label(900, us(A), null, 'Program: SOME OTHER PLACE'));
    const covers = l.filter(e => e.s <= Z && (!e.e || e.e >= Z)), overlaps = l.filter(e => e.s <= Z && e.e && e.e >= A);
    const want = covers.length ? (covers.length === 1 ? covers[0] : null) : overlaps.length === 1 ? overlaps[0] : null;
    let got = null; try { got = episode(labels, A, Z); } catch (e) { assert.match(e.message, /needs review/); }
    if (want) { assert.ok(got); assert.equal(got.start, want.s); assert.equal(got.end, want.e); assert.equal(got.number, String(100 + l.indexOf(want))); }
    else assert.equal(got, null, JSON.stringify(l));
    if (got) { assert.ok(got.start <= Z && (!got.end || got.end >= A)); assert.notEqual(got.number, '900'); }
    n++;
  }
  assert.equal(EPS.length, 44); assert.equal(n, 1981 * 2);
});

test('INV-DATAIN-46 | TESTED | agency episode selection does not depend on the order of the episode options', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(...EPS), {maxLength: 4}), fc.nat(), (l, k) => {
    const labels = l.map((e, i) => label(100 + i, us(e.s), e.e && us(e.e))), rot = [...labels.slice(k % (labels.length || 1)), ...labels.slice(0, k % (labels.length || 1))].reverse();
    const run = ls => { try { return episode(ls, A, Z).number; } catch { return 'refused'; } };
    assert.equal(run(rot), run(labels));
  }));
});

// ---- response ----------------------------------------------------------------------------------------------------------
// Domain: responses of 0-3 benefit blocks, each block one of insurance {Medicaid, Medicare} x service {Health Benefit Plan
// Coverage, Pharmacy} x status {Active Coverage (1), Inactive (6), Inactive Coverage (6), Other or Additional Payor (R)}: 16
// shapes, 1 + 16 + 256 + 4,096 = 4,369 responses. Coverage is 'Active Medicaid' exactly when some Medicaid health-plan block is
// active and none is inactive; 'Inactive Medicaid' exactly in the mirror case; otherwise 'Review response'.
test('INV-DATAIN-47 | PROVED-EXHAUSTIVE | the 271 response is classified Active or Inactive Medicaid only when the Medicaid health-plan blocks agree; mixed or missing evidence is Review response', () => {
  const blocks = [...product(['Medicaid', 'Medicare'], ['Health Benefit Plan Coverage', 'Pharmacy'], ['Active Coverage (1)', 'Inactive (6)', 'Inactive Coverage (6)', 'Other or Additional Payor (R)'])];
  const lists = [[], ...blocks.map(b => [b]), ...product(blocks, blocks), ...product(blocks, blocks, blocks)];
  let n = 0;
  for (const l of lists) {
    const raw = `Subscriber\r\nDate Of Birth: 01/02/1990\r\nCounty Code: 19\r\nPrimary Aid Code: 1H\r\n` + l.map(([ins, svc, st], i) => `Eligibility or Benefit Information ${i + 1}: ${st}\r\nInsurance Type: ${ins}\r\nService Type: ${svc}\r\n`).join('');
    const mc = l.filter(([ins, svc]) => ins === 'Medicaid' && svc === 'Health Benefit Plan Coverage'), act = mc.some(b => b[2].startsWith('Active')), ina = mc.some(b => b[2].startsWith('Inactive'));
    const r = response(raw, '01/02/1990');
    assert.equal(r.coverage, act && !ina ? 'Active Medicaid' : ina && !act ? 'Inactive Medicaid' : 'Review response');
    assert.equal(r.other_payer, l.some(b => b[2].startsWith('Other')));
    assert.equal(r.identity_verified, true);
    n++;
  }
  assert.equal(n, 4369);
});

// Argument (inquiry.mjs:6, 19): iso() maps only MM/DD/YYYY (two-digit fields) to YYYY-MM-DD and leaves every other string as it
// is; the response is refused unless iso(printed DOB) === iso(selected DOB). iso is injective on its domain, so two different
// dates never compare equal, and an unpadded or differently written date is refused rather than guessed.
test('INV-DATAIN-48 | PROVED-BY-ARGUMENT | a 271 response is accepted only when its printed date of birth is the selected patient\'s date of birth', () => {
  const day = fc.integer({min: Date.UTC(1930, 0, 1) / 864e5, max: Date.UTC(2020, 0, 1) / 864e5}).map(n => new Date(n * 864e5).toISOString().slice(0, 10));
  fc.assert(fc.property(day, day, fc.constantFrom('us', 'iso', 'unpadded'), (selected, printed, form) => {
    const text = form === 'iso' ? printed : form === 'us' ? us(printed) : `${+printed.slice(5, 7)}/${+printed.slice(8, 10)}/${printed.slice(0, 4)}`;
    const raw = `Date Of Birth: ${text}\r\nEligibility or Benefit Information 1: Active Coverage (1)\r\nInsurance Type: Medicaid\r\nService Type: Health Benefit Plan Coverage\r\n`;
    let ok = true; try { response(raw, us(selected)); } catch (e) { ok = false; assert.match(e.message, /DOB does not match/); }
    if (ok) assert.equal(printed, selected);
    if (printed === selected && form !== 'unpadded') assert.ok(ok);
  }));
  assert.throws(() => response('No date here', '01/02/1990'), /DOB does not match/);
});

// Domain: every subset of {from-date event, through-date event, an unrelated-endpoint event carrying both} x pre-submission
// verification {true,false}: 16 cases. Scope is confirmed only when fields were verified before submission AND a
// handleComponentEvent request carried the from date AND one carried the through date.
test('INV-DATAIN-49 | PROVED-EXHAUSTIVE | the request date scope is confirmed only with verified fields and both dates sent to the date-change endpoint', () => {
  const evs = [{endpoint: '/x/handleComponentEvent', from_date_sent: true, through_date_sent: false}, {endpoint: '/x/handleComponentEvent', from_date_sent: false, through_date_sent: true}, {endpoint: '/x/other', from_date_sent: true, through_date_sent: true}];
  let n = 0;
  for (let mask = 0; mask < 8; mask++) for (const pre of [true, false]) {
    const l = evs.filter((_, i) => mask & (1 << i));
    assert.equal(!!scope(l, pre), pre && (mask & 1) === 1 && (mask & 2) === 2);
    n++;
  }
  assert.equal(n, 16);
});
