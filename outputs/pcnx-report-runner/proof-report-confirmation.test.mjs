// Invariants of the report date-confirmation gate (report-date-confirmation.mjs) and of typed/retained date verification
// (report-dates.mjs). Area: report. Ids INV-REPORT-40..50.
// What is real and what is faked: reportDateConfirmation, futureAuthorizationEnd, futureDateFields, enterReportDates,
// verifyReportDates, dateFields and checkRejectedReportDates run as shipped. The page is a fake (proof-report-support.mjs): the
// in-browser functions handed to evaluate/evaluateAll are not executed; the fake returns what the in-page recognizer and activation
// would return (env.dialog, env.browser). So these proofs cover the Node-side decisions (eligibility, allowance, ownership, retained
// fields, hold reasons). The in-page recognizers themselves are covered by the existing Chrome-fixture tests
// (report-date-confirmation.test.mjs), not here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { product, exploreReplay } from './prop.mjs';
import { reportDateConfirmation, futureAuthorizationEnd, futureDateFields } from './report-date-confirmation.mjs';
import { dateFields, enterReportDates, verifyReportDates, checkRejectedReportDates } from './report-dates.mjs';
import { ReportError, origin, dateText, provider } from './report.mjs';
import { reports, reportById } from './catalog.mjs';
import { fakeConfirmationPage, addDays, strings } from './proof-report-support.mjs';

const TODAY = '2026-12-03';
const REASONS = ['unknown_dialog', 'repeated_warning', 'ownership_changed', 'verification_failed', 'native_prompt', 'probe_timeout'];
const review = reason => Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'Known report date confirmation requires review.', 409), { reason });
const ids = reports.map(r => r.id);

// INV-REPORT-40. Domain: report in (12 ids + 'authorization-status ', 'Authorization-Status') x date_basis in (the 3 authorization
// bases, the other catalog bases, undefined, 'AUTHORIZATION-END', ['authorization-end']) x end_date in {today-1, today, today+1,
// today+400} = 14 x 9 x 4 = 504.
test('INV-REPORT-40 | PROVED-EXHAUSTIVE | the known future-authorization-end warning applies only to authorization-status, basis exactly authorization-end, end date after Pacific today', () => {
  const bases = [...Object.keys(reportById('authorization-status').date_bases), 'diagnosis-date', 'next-review', 'next-update', undefined, 'AUTHORIZATION-END', ['authorization-end']];
  let n = 0;
  for (const [report, date_basis, k] of product([...ids, 'authorization-status ', 'Authorization-Status'], bases, [-1, 0, 1, 400])) {
    const v = { report, date_basis, start_date: addDays(TODAY, -30), end_date: addDays(TODAY, k) };
    assert.equal(futureAuthorizationEnd(v, TODAY), report === 'authorization-status' && date_basis === 'authorization-end' && k > 0); n++;
  }
  assert.equal(n, 504);
});

// INV-REPORT-41. Domain: every catalog spec plus a copy of problem-list-reminder with end null, x v.report equal/unequal to spec.id x
// start, end each in {today-1, today, today+1} (9): 13 x 2 x 9 = 234.
test('INV-REPORT-41 | PROVED-EXHAUSTIVE | the per-field future-date allowance counts exactly the requested future dates of a future_dates report, and is 0 for every other report', () => {
  let n = 0;
  for (const spec of [...reports, { ...reportById('problem-list-reminder'), end: null }]) for (const same of [true, false]) for (const [a, b] of product([-1, 0, 1], [-1, 0, 1])) {
    const v = { report: same ? spec.id : 'census', start_date: addDays(TODAY, a), end_date: addDays(TODAY, b) };
    const want = spec.future_dates && same ? (a > 0 ? 1 : 0) + (spec.end && b > 0 ? 1 : 0) : 0;
    assert.equal(futureDateFields(spec, v, TODAY), want, `${spec.id} ${same} ${a} ${b}`); n++;
  }
  assert.equal(n, 13 * 2 * 9);
});

// Gate configurations: allowed = how many acknowledgements the gate may make.
const CONFIGS = [
  { name: 'authorization future end', spec: reportById('authorization-status'), v: { report: 'authorization-status', date_basis: 'authorization-end', start_date: '2026-11-01', end_date: '2027-01-31', programs: ['ALL'] }, allowed: 1 },
  { name: 'plan reminder, both future', spec: reportById('problem-list-reminder'), v: { report: 'problem-list-reminder', date_basis: 'next-review', start_date: '2026-12-10', end_date: '2027-02-28', programs: ['ALL'] }, allowed: 2 },
  { name: 'plan reminder, end future', spec: reportById('problem-list-reminder'), v: { report: 'problem-list-reminder', date_basis: 'next-update', start_date: '2026-11-01', end_date: '2027-02-28', programs: ['ALL'] }, allowed: 1 },
  { name: 'authorization past end', spec: reportById('authorization-status'), v: { report: 'authorization-status', date_basis: 'authorization-end', start_date: '2026-10-01', end_date: '2026-12-03', programs: ['ALL'] }, allowed: 0 },
  { name: 'authorization future start basis', spec: reportById('authorization-status'), v: { report: 'authorization-status', date_basis: 'authorization-start', start_date: '2026-11-01', end_date: '2027-01-31', programs: ['ALL'] }, allowed: 0 }
];
function makeGate(cfg) {
  const page = fakeConfirmationPage(cfg.spec, cfg.v, dateText), ctx = { id: 'owned' }, runner = { ctx, page };
  const gate = reportDateConfirmation({ runner, page, spec: cfg.spec, request: cfg.v, origin, dateText, provider, review, today: TODAY });
  const run = async (env, submission) => {
    Object.assign(page.env, env); runner.page = env.owned === false ? { stolen: true } : page;
    try { return { value: await gate.check(() => true, submission) }; } catch (e) { return { error: e }; } finally { runner.page = page; }
  };
  return { page, runner, gate, run };
}

// INV-REPORT-42. Domain: the 5 configs above. eligible must be (authorization-end future) or (future fields > 0), the dialog listener
// is attached only when eligible, and a non-eligible gate holds on any dialog and never attempts an activation.
test('INV-REPORT-42 | PROVED-EXHAUSTIVE | the gate is eligible only for the known future-date cases; a non-eligible gate never acknowledges anything', async () => {
  for (const cfg of CONFIGS) {
    const g = makeGate(cfg), want = cfg.spec.id === cfg.v.report && futureAuthorizationEnd(cfg.v, TODAY) || futureDateFields(cfg.spec, cfg.v, TODAY) > 0;
    assert.equal(g.gate.eligible, want, cfg.name); assert.equal(want, cfg.allowed > 0);
    for (const dialog of ['warning', 'unknown', 'completion']) for (const submission of [false, true]) {
      const r = await g.run({ dialog }, submission);
      if (!want) { assert.equal(r.error?.reason, 'verification_failed'); assert.equal(g.page.calls.length, 0); }
    }
    assert.deepEqual(await g.run({ dialog: 'absent' }, false), { value: false });
    g.gate.dispose();
  }
});

// INV-REPORT-43. Domain: 5 configs x dialog in {absent, warning, unknown, completion} x owned, form, dates, patient, basis, browser in
// {true,false} (64) x submission in {false,true} = 2,560 single checks on a fresh gate. Expected (report-date-confirmation.mjs:14-109):
// ownership first; no dialog -> no action; any dialog on a non-eligible gate, an unrecognised one, a wrong form, a changed date, a
// filled patient field or a changed basis -> hold before any activation; the activation is attempted only when all of those hold,
// and reports success only if the in-page check also passes.
test('INV-REPORT-43 | PROVED-EXHAUSTIVE | an acknowledgement is attempted only on the owned exact form with the retained requested dates, empty patient field and requested basis; anything else is held', async () => {
  let n = 0;
  for (const cfg of CONFIGS) for (const [dialog, owned, form, dates, patient, basis, browser, submission] of product(['absent', 'warning', 'unknown', 'completion'], [true, false], [true, false], [true, false], [true, false], [true, false], [true, false], [false, true])) {
    const g = makeGate(cfg), r = await g.run({ dialog, owned, form, dates, patient, basis, browser }, submission), eligible = cfg.allowed > 0;
    const known = dialog === 'warning' || (dialog === 'completion' && submission);
    const fieldsOk = form && dates && patient && basis;
    const attempted = owned && dialog !== 'absent' && eligible && known && fieldsOk;
    const acknowledged = attempted && dialog === 'warning' && browser;
    const held = !owned || (dialog !== 'absent' && !(attempted && browser));
    assert.equal(g.page.calls.length, attempted ? 1 : 0, JSON.stringify({ cfg: cfg.name, dialog, owned, form, dates, patient, basis, browser, submission }));
    for (const c of g.page.calls) assert.ok(c.env.form && c.env.dates && c.env.patient && c.env.basis && c.known === (dialog === 'warning' ? 'warning' : 'completion'));
    if (held) { assert.ok(r.error instanceof ReportError && r.error.code === 'REPORT_DATE_REVIEW_REQUIRED'); assert.ok(REASONS.includes(r.error.reason)); }
    else assert.equal(r.value, acknowledged);
    if (!owned) assert.equal(r.error.reason, 'ownership_changed');
    g.gate.dispose(); n++;
  }
  assert.equal(n, 5 * 4 * 64 * 2);
});

// INV-REPORT-44. exploreReplay over the real gate: every sequence of up to 6 checks, each check choosing one of 10 environments
// (no dialog; the warning with everything verified; the warning with a changed date; the warning with a failed in-page check; an
// unknown dialog; the completion dialog; each as a blur check or a Process (submission) check, where meaningful). Observed state:
// acknowledgements made, activation attempts, whether a hold happened, the last outcome. Invariant: acknowledgements and warning
// activation attempts never exceed the allowance (1 for authorization-end, the number of future fields for the plan reminder, 0
// otherwise), every activation happened with all Node-side conditions verified, and every hold carries a fixed reason.
const ENVS = {
  none: [{ dialog: 'absent' }, false], warn: [{ dialog: 'warning' }, false], warnProcess: [{ dialog: 'warning' }, true], warnDate: [{ dialog: 'warning', dates: false }, false],
  warnBrowserNo: [{ dialog: 'warning', browser: false }, false], unknown: [{ dialog: 'unknown' }, false], unknownProcess: [{ dialog: 'unknown' }, true],
  completion: [{ dialog: 'completion' }, false], completionProcess: [{ dialog: 'completion' }, true], stolen: [{ dialog: 'warning', owned: false }, false]
};
const RESET = { dialog: 'absent', owned: true, form: true, dates: true, patient: true, basis: true, browser: true };
test('INV-REPORT-44 | PROVED-BOUNDED | across any sequence of blur and Process checks the known warning is acknowledged at most the allowed number of times (once for authorization-end)', async () => {
  for (const cfg of CONFIGS) {
    const r = await exploreReplay({
      make: () => ({ g: makeGate(cfg), outcomes: [] }),
      dispose: ({ g }) => g.gate.dispose(),
      perform: async (s, a) => { const [env, submission] = ENVS[a]; const out = await s.g.run({ ...RESET, ...env }, submission); s.outcomes.push(out.error ? `hold:${out.error.reason}` : `ok:${out.value}`); },
      observe: ({ g, outcomes }) => ({
        acks: g.page.calls.filter(c => c.known === 'warning' && c.env.browser).length,
        warnAttempts: g.page.calls.filter(c => c.known === 'warning').length,
        badAttempt: g.page.calls.some(c => !(c.env.form && c.env.dates && c.env.patient && c.env.basis)),
        held: outcomes.some(o => o.startsWith('hold')), last: outcomes.at(-1) ?? null,
        badReason: outcomes.some(o => o.startsWith('hold:') && !REASONS.includes(o.slice(5))),
        pending: g.gate.pending()
      }),
      actions: () => Object.keys(ENVS),
      invariant: o => o.acks <= cfg.allowed && o.warnAttempts <= cfg.allowed && !o.badAttempt && !o.badReason && !o.pending,
      maxDepth: 6
    });
    assert.equal(r.counterexample, null, cfg.name + ' ' + JSON.stringify(r.counterexample?.path));
    assert.equal(r.complete, true);
    console.log(`[INV-REPORT-44] ${cfg.name}: states ${r.states}, transitions ${r.transitions}, closed ${r.closed}`);
  }
});

// INV-REPORT-45. A native browser prompt during an eligible gate's actions is never read or answered: perform() refuses every later
// action without running it, with the native_prompt reason. Bounded: up to 3 performs before and after the prompt, every config.
test('INV-REPORT-45 | PROVED-BOUNDED | after a native browser prompt no further guarded action runs', async () => {
  for (const cfg of CONFIGS.filter(c => c.allowed > 0)) for (const before of [0, 1, 2, 3]) for (const after of [1, 2, 3]) {
    const g = makeGate(cfg); let ran = 0;
    for (let i = 0; i < before; i++) await g.gate.perform(async () => { ran++; });
    g.page.fireNative();
    for (let i = 0; i < after; i++) await assert.rejects(g.gate.perform(async () => { ran++; }), e => e.reason === 'native_prompt');
    await assert.rejects(g.gate.interrupted, e => e.reason === 'native_prompt');
    assert.equal(ran, before); g.gate.dispose();
  }
});

// Fake page for report-dates.mjs: date textboxes, patient textbox and the basis dropdown, with what each returns set by env.
function datesPage(spec, v, env) {
  const value = name => name === spec.start ? env.start : name === spec.end ? env.end : name === spec.patient ? env.patient : '';
  const typed = [];
  return { typed, waitForTimeout: async () => {},
    getByRole: (role, { name }) => ({ count: async () => env.count, isVisible: async () => env.visible, click: async () => {}, press: async () => {}, pressSequentially: async t => { typed.push([name, t]); }, inputValue: async () => value(name) }),
    locator: () => ({ filter: () => ({ locator: () => ({ innerText: async () => env.basis }) }) }) };
}
const OBSERVED = d => [dateText(d), dateText(addDays(d, 1)), '', 'SMITH, JANE (000999)', `${+d.slice(5, 7)}/${+d.slice(8, 10)}/${d.slice(0, 4)}`, dateText(d) + ' ', dateText(d) + '1', '13/45/2026'];

// INV-REPORT-46. Domain: every catalog spec (plus problem-list-reminder with end null) x observed start value (8 variants) x observed
// end value (8) = 13 x 64 = 832 runs of enterReportDates. Expected: the dates typed are exactly dateText of the requested dates, in
// field order; it passes iff each retained value equals the typed text exactly; a mismatch reports only the field name and the two
// values when they are MM/DD/YYYY, otherwise null (no page text).
test('INV-REPORT-46 | PROVED-EXHAUSTIVE | the typed dates are the requested dates, a retained value that differs in any way stops the run, and the mismatch report never carries page text', async () => {
  let n = 0;
  for (const spec of [...reports, { ...reportById('problem-list-reminder'), end: null }]) {
    const v = { report: spec.id, start_date: '2024-02-29', end_date: '2026-11-30', date_basis: spec.date_bases ? Object.keys(spec.date_bases)[0] : undefined };
    for (const [start, end] of product(OBSERVED(v.start_date), OBSERVED(v.end_date))) {
      const page = datesPage(spec, v, { count: 1, visible: true, start, end }), reported = [];
      const mismatch = d => { reported.push(d); throw new Error('mismatch'); };
      const ok = await enterReportDates(page, spec, v, { confirmation: { perform: f => f(), eligible: false }, dateText, mismatch }).then(() => true, () => false);
      const want = start === dateText(v.start_date) && (!spec.end || end === dateText(v.end_date));
      assert.equal(ok, want);
      assert.deepEqual(page.typed.map(t => t[1]), want || start === dateText(v.start_date) ? [dateText(v.start_date), ...(spec.end ? [dateText(v.end_date)] : [])] : [dateText(v.start_date)]);
      for (const d of reported) { assert.ok(['start_date', 'end_date'].includes(d.field)); for (const s of [d.expected, d.observed]) assert.ok(s === null || /^\d{2}\/\d{2}\/\d{4}$/.test(s)); assert.ok(![...strings(d)].some(s => /SMITH|000999/.test(s))); }
      n++;
    }
  }
  assert.equal(n, 13 * 64);
});

// INV-REPORT-47. Domain: every catalog spec x count in {0,1,2} x visible x start ok/wrong x end ok/wrong x patient '' / 'X' x basis
// label right/wrong = 12 x 3 x 2 x 2 x 2 x 2 x 2 = 1,152 runs of verifyReportDates (the check made after programs are selected and
// before Process). It passes iff every date control is unique and visible with the requested text, the patient control (when the
// report has one) is empty, and the basis label (when the report has bases) is the requested basis.
test('INV-REPORT-47 | PROVED-EXHAUSTIVE | the pre-Process verification passes only with the requested dates, an empty patient field and the requested basis', async () => {
  let n = 0;
  for (const spec of reports) for (const [count, visible, sOk, eOk, pOk, bOk] of product([0, 1, 2], [true, false], [true, false], [true, false], [true, false], [true, false])) {
    const v = { report: spec.id, start_date: '2025-12-31', end_date: '2026-02-28', date_basis: spec.date_bases ? Object.keys(spec.date_bases).at(-1) : undefined };
    const env = { count, visible, start: sOk ? dateText(v.start_date) : '12/31/2026', end: eOk ? dateText(v.end_date) : '02/28/2025', patient: pOk ? '' : 'X', basis: bOk ? spec.date_bases?.[v.date_basis] ?? '' : 'Other' };
    const ok = await verifyReportDates(datesPage(spec, v, env), spec, v, { dateText, mismatch: () => { throw new Error('mismatch'); } }).then(() => true, () => false);
    const want = count === 1 && visible && sOk && (!spec.end || eOk) && (!spec.patient || pOk) && (!spec.date_bases || bOk);
    assert.equal(ok, want, `${spec.id} ${JSON.stringify(env)}`); n++;
  }
  assert.equal(n, reports.length * 96);
  for (const spec of reports) assert.deepEqual(dateFields(spec, { start_date: 'a', end_date: 'b' }).map(f => f[0]), ['start_date', ...(spec.end ? ['end_date'] : [])]);
});

// INV-REPORT-48. Domain: probe result in {rejected, not rejected, probe throws, probe never settles, wrong form count} x active in
// {true,false} = 10. Expected: an active run is held as date_entry_rejected, probe_timeout or verification_failed; an inactive run
// is never held; nothing else is thrown. The missing-date names are the catalog labels without the trailing ' date'.
test('INV-REPORT-48 | PROVED-EXHAUSTIVE | the post-Process missing-date probe holds an active run on rejection, timeout or failure and never disturbs an inactive one', async () => {
  const spec = reportById('authorization-status'), err = r => Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'x', 409), { reason: r });
  for (const [mode, active] of product(['rejected', 'clear', 'throws', 'hangs', 'twoForms'], [true, false])) {
    let names;
    const page = { locator: sel => ({ count: async () => sel === '[id^="nxSubmitButton_"]:visible' ? (mode === 'twoForms' ? 2 : 1) : 1,
      evaluateAll: (fn, n) => { names = n; return mode === 'rejected' ? Promise.resolve(true) : mode === 'clear' ? Promise.resolve(false) : mode === 'throws' ? Promise.reject(new Error('detached SMITH')) : new Promise(() => {}); } }) };
    const out = await checkRejectedReportDates(page, spec, () => active, err, 30).then(() => null, e => e);
    const want = !active ? null : { rejected: 'date_entry_rejected', clear: null, throws: 'verification_failed', hangs: 'probe_timeout', twoForms: null }[mode];
    assert.equal(out?.reason ?? null, want, `${mode} ${active}`);
    if (out) assert.ok(out instanceof ReportError && !out.message.includes('SMITH'));
    if (['rejected', 'clear', 'throws', 'hangs'].includes(mode)) assert.deepEqual(names, ['Begin Date', 'End Date']);
  }
});
