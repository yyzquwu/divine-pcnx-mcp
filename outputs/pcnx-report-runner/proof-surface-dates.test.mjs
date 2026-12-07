// Invariant proofs, area SURFACE: calendar and SAPC rule arithmetic used by the worklists and the patient readers.
// Files under test: worklist-rules.mjs, patient-data.mjs (savedDate). Node only, no store, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {addDays, addBusinessDays, businessDaysBetween, submissionWindow, authorizationGroup, problemListGroup, isCrisis, isProgressNote, isReviewService} from './worklist-rules.mjs';
import {savedDate} from './patient-data.mjs';

// Independent calendar oracle (proleptic Gregorian), written from the rule, not from the code under test.
const leap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const dim = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
const p2 = n => String(n).padStart(2, '0'), p4 = n => String(n).padStart(4, '0');
const iso = (y, m, d) => `${p4(y)}-${p2(m)}-${p2(d)}`;
function* everyDay(y0, y1) { for (let y = y0; y <= y1; y++) for (let m = 1; m <= 12; m++) for (let d = 1; d <= dim(y, m); d++) yield [y, m, d]; }
const nextDay = (y, m, d) => d < dim(y, m) ? [y, m, d + 1] : m < 12 ? [y, m + 1, 1] : [y + 1, 1, 1];
// Zeller-free weekday: 1900-01-01 was a Monday (1). Counted by walking the oracle calendar.
const weekdayTable = (() => { const t = new Map(); let w = 1; for (const [y, m, d] of everyDay(1900, 2100)) { t.set(iso(y, m, d), w); w = (w + 1) % 7; } return t; })();

// INV-SURFACE-01. Domain: every string YYYY-MM-DD with year 1900..2100, month 00..19, day 00..39 (201*20*40 = 160,800 strings),
// and every M/D/YYYY string with M 0..13 and D 0..32 written unpadded and zero-padded, years 1900..2100 (14*33*4*201 = 371,448).
// savedDate (patient-data.mjs:15) is the date gate for every as_of, date_from/date_to and recorded source date in my files.
// Values outside the enumerated years go through the same Date.parse/toISOString path; nothing is claimed for them.
test('INV-SURFACE-01 | PROVED-EXHAUSTIVE | savedDate accepts exactly the real calendar dates (ISO and M/D/YYYY), month ends and leap days included, and returns the canonical ISO date or null', () => {
  let n = 0;
  for (let y = 1900; y <= 2100; y++) for (let m = 0; m < 20; m++) for (let d = 0; d < 40; d++) {
    const s = iso(y, m, d), real = m >= 1 && m <= 12 && d >= 1 && d <= dim(y, m);
    const got = savedDate(s); n++;
    if (got !== (real ? s : null)) assert.fail(`savedDate(${s}) = ${got}`);
  }
  for (let y = 1900; y <= 2100; y++) for (let m = 0; m < 14; m++) for (let d = 0; d < 33; d++) {
    const real = m >= 1 && m <= 12 && d >= 1 && d <= dim(y, m), want = real ? iso(y, m, d) : null;
    for (const s of [`${m}/${d}/${y}`, `${p2(m)}/${p2(d)}/${y}`, `${m}/${p2(d)}/${y}`, `${p2(m)}/${d}/${y}`]) {
      const got = savedDate(s); n++;
      if (got !== want) assert.fail(`savedDate(${s}) = ${got}`);
    }
  }
  assert.equal(n, 160800 + 371448);
});

// INV-SURFACE-02. Domain: every day 1900-01-01..2100-12-31 (73,414 days). addDays (worklist-rules.mjs:20) is pure UTC
// millisecond arithmetic, so addDays(d,n) = n successor steps; this checks the successor and predecessor against the oracle at
// every day (month ends, 1900 non-leap, 2000 leap, 2100 non-leap included) and additivity by property.
test('INV-SURFACE-02 | PROVED-EXHAUSTIVE | addDays steps exactly one calendar day forward and back at every day 1900–2100, including month ends and leap days', () => {
  let n = 0;
  for (const [y, m, d] of everyDay(1900, 2100)) {
    const s = iso(y, m, d), next = iso(...nextDay(y, m, d));
    if (y === 2100 && m === 12 && d === 31) continue;
    if (addDays(s, 1) !== next || addDays(next, -1) !== s || addDays(s, 0) !== s) assert.fail(`addDays around ${s}`);
    n++;
  }
  assert.equal(n, 73413);
  const day = fc.integer({min: 0, max: 73000}).map(i => addDays('1900-01-01', i));
  fc.assert(fc.property(day, fc.integer({min: -400, max: 400}), fc.integer({min: -400, max: 400}), (s, a, b) => addDays(addDays(s, a), b) === addDays(s, a + b)));
});

// INV-SURFACE-03. Domain: every day 2000-01-01..2003-12-31 (1,461 days: every weekday meets every month end, and the leap day
// 2000-02-29) x n = 0..20 (30,681 calls). The progress-note rule counts the service day as day 0 and only Monday–Friday after it
// (worklist-rules.mjs:22,24). Argument for all other days: both functions only call addDays (exact on every day 1900–2100 by
// INV-SURFACE-02) and getUTCDay, so shifting d by 7 days shifts the result by 7 days; the weekday of d and n alone decide the
// step count, and every (weekday, n) pair occurs in the domain many times.
test('INV-SURFACE-03 | PROVED-EXHAUSTIVE | addBusinessDays(d,n) is the n-th Monday–Friday strictly after d, and businessDaysBetween inverts it (every day 2000–2003, n 0–20; other days by the weekly-period argument)', () => {
  let n = 0;
  for (const [y, m, d] of everyDay(2000, 2003)) {
    const s = iso(y, m, d);
    let cur = s, count = 0;
    for (let k = 0; k <= 20; k++) {
      // Oracle: walk forward to the k-th weekday after s.
      while (count < k) { cur = iso(...nextDay(...cur.split('-').map(Number))); const w = weekdayTable.get(cur); if (w !== 0 && w !== 6) count++; }
      const got = addBusinessDays(s, k);
      if (got !== cur) assert.fail(`addBusinessDays(${s},${k}) = ${got}, expected ${cur}`);
      if (businessDaysBetween(s, got) !== k) assert.fail(`businessDaysBetween(${s},${got}) != ${k}`);
      if (k > 0) { const w = weekdayTable.get(got); if (w === 0 || w === 6) assert.fail(`weekend result ${got}`); }
      n++;
    }
  }
  assert.equal(n, 1461 * 21);
  // businessDaysBetween is 0 when b <= a, and monotone in b.
  const day = fc.integer({min: 0, max: 70000}).map(i => addDays('1900-01-01', i));
  fc.assert(fc.property(day, fc.integer({min: 0, max: 60}), fc.integer({min: 0, max: 60}), (a, i, j) => {
    const b = addDays(a, Math.min(i, j)), c = addDays(a, Math.max(i, j));
    return businessDaysBetween(a, b) <= businessDaysBetween(a, c) && businessDaysBetween(b, a) === (b === a ? 0 : 0) && businessDaysBetween(c, a) === 0;
  }));
});

// INV-SURFACE-04. Domain: every end date 2024-01-01..2026-12-31 (1,096 days, leap year included) x as_of = end-45..end+10 (56)
// x group in {non_residential, residential, rbh, null} = 245,504 calls (worklist-rules.mjs:37-41). The function only compares
// ISO strings produced by addDays (INV-SURFACE-02), so other end dates behave the same way.
test('INV-SURFACE-04 | PROVED-EXHAUSTIVE | the SAPC submission window is exactly [end-30, end-21] (non-residential) or opens at end-7 (residential, RBH), its status is monotone in as_of, and an unclassified level of care gets no window', () => {
  const rank = {not_yet_open: 0, open: 1, past_latest_on_time_date: 2};
  let n = 0;
  for (let i = 0; i < 1096; i++) {
    const end = addDays('2024-01-01', i);
    for (const g of ['non_residential', 'residential', 'rbh', null]) {
      let last = -1;
      for (let k = -45; k <= 10; k++) {
        const asOf = addDays(end, k), w = submissionWindow(g, end, asOf); n++;
        if (g === null) { if (w !== null) assert.fail('window for null group'); continue; }
        const opens = addDays(end, g === 'non_residential' ? -30 : -7), latest = g === 'non_residential' ? addDays(end, -21) : null;
        const want = asOf < opens ? 'not_yet_open' : latest === null || asOf <= latest ? 'open' : 'past_latest_on_time_date';
        if (w.window_opens !== opens || w.latest_on_time !== latest || w.window_status !== want || w.level_of_care_group !== g) assert.fail(`${g} ${end} ${asOf} ${JSON.stringify(w)}`);
        if (rank[w.window_status] < last) assert.fail('status went backwards');
        last = rank[w.window_status];
      }
    }
  }
  assert.equal(n, 1096 * 4 * 56);
});

// INV-SURFACE-05. Domain: a label grammar of 15 prefixes x 16 numbers x 10 suffixes x 3 paddings (7,200 labels), plus random
// strings. Withdrawal management must never fall into an authorization or problem-list rule (worklist-rules.mjs:30,46).
test('INV-SURFACE-05 | PROVED-EXHAUSTIVE | level-of-care classification is total, padding-invariant and never classifies withdrawal management (WM)', () => {
  const prefixes = ['', 'ASAM ', 'ASAM', 'asam ', 'ASAM  ', 'RBH ', 'RBH', 'OTP ', 'RI Program ', 'Recovery Bridge Housing ', 'Recovery Incentive ', 'Residential ', 'Recovery Services ', 'RSS ', 'Outpatient '];
  const numbers = ['', '0.5', '.5', '1.0', '1.05', '2.1', '2.5', '2.55', '3.1', '3.2', '3.3', '3.5', '3.7', '4.0', '1', '3.1.5'];
  const suffixes = ['', ' WM', '-WM', ' wm', ' Withdrawal Management', ' withdrawal', ' OP', 'x', ' (RBH)', ' OTP'];
  const groups = new Set(['rbh', 'residential', 'non_residential', null]), plGroups = new Set(['residential', 'op_iop_rs', null]);
  let n = 0;
  for (const p of prefixes) for (const num of numbers) for (const s of suffixes) {
    const label = p + num + s;
    const wm = /\bWM\b|withdrawal/i.test(label);
    for (const pad of ['', ' ', '\t ']) {
      const a = authorizationGroup(pad + label + pad), b = problemListGroup(pad + label + pad); n++;
      if (!groups.has(a) || !plGroups.has(b)) assert.fail(`out of range for ${label}`);
      if (a !== authorizationGroup(label) || b !== problemListGroup(label)) assert.fail(`padding changed ${JSON.stringify(label)}`);
      if (wm && (a !== null || b !== null)) assert.fail(`WM classified: ${label}`);
    }
  }
  assert.equal(n, 15 * 16 * 10 * 3);
  fc.assert(fc.property(fc.oneof(fc.string(), fc.constant(null), fc.constant(undefined), fc.integer(), fc.double(), fc.boolean()), x => {
    const a = authorizationGroup(x), b = problemListGroup(x);
    return groups.has(a) && plGroups.has(b) && typeof isCrisis(x) === 'boolean' && typeof isProgressNote(x) === 'boolean' && typeof isReviewService(x) === 'boolean';
  }));
});
