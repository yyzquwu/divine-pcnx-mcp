// Auth bug properties, part 2: restarting the connector's own sign-in (restartOwnSignIn, closeStaleSignInPopups) and the
// opening-overlay settle (settleOpeningOverlay). The real functions run on synthetic pages (prop-auth-support.mjs) whose
// in-page classifiers are the REAL surfaceFence / signinErrorDialog. The single-call reload decision is proved
// exhaustively in proof-auth-surface.test.mjs (INV-AUTH-22..25); the properties here are about sequences, timelines,
// interleavings and prompt wording, which that proof does not cover.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, product } from './prop.mjs';
import { restartOwnSignIn, closeStaleSignInPopups, settleOpeningOverlay, SIGNIN_RESET_GAP_MS, LOGIN_TRANSITION_STUCK_MS } from './auth.mjs';
import { ReportError, DIALOG_SELECTOR } from './report.mjs';
import { ENTERPRISE } from './billing-auth.mjs';
import { fakePage } from './proof-auth-support.mjs';
import { h, FakeContext, FakePage, HOME, NETSMART_URL, MICROSOFT_URL, matOverlay, errorModal, loginButton, chooser, netsmartIdBody, inPageFunctions } from './prop-auth-support.mjs';
import { createHash } from 'node:crypto';

const MIN = 60000;
const expiredBody = () => [errorModal()];
const enterpriseWait = () => [matOverlay('Enterprise authentication in progress...')];
const loginWait = () => [matOverlay('Logging you in...')];

// ---- B-DOC-006: the reset is rate-limited on the monotonic clock -------------------------------------------------
// Calls at monotonic times t1 < t2 < ...; the modal comes back after every reload. Steps are biased to the gap +-1 ms.
const step = fc.oneof(fc.integer({ min: 1000, max: 10 * MIN }), fc.constantFrom(SIGNIN_RESET_GAP_MS - 1, SIGNIN_RESET_GAP_MS, SIGNIN_RESET_GAP_MS + 1, 1));
test('B-DOC-006 | over any sequence of restart calls on a page whose expiry modal keeps coming back, consecutive reloads are at least SIGNIN_RESET_GAP_MS apart on the monotonic clock, every call in between reports reset_wait and changes nothing, and the wall clock has no effect (the default clock is the guard\'s monotonic clock)', async () => {
  const realNow = Date.now;
  try {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), fc.array(fc.integer({ min: -3e9, max: 3e9 }), { minLength: 12, maxLength: 12 }), fc.boolean(), async (steps, wallJumps, viaGuard) => {
      const ctx = new FakeContext(), page = new FakePage(ctx, HOME, expiredBody());
      page.reloadBody = expiredBody;
      let mono = 5 * MIN;
      const runner = { page, ctx, isAuthenticated: async () => false, signInPopups: [], authStats: {}, autoReconnect: viaGuard ? { monotonic: () => mono } : undefined };
      let lastReload = null;
      for (const [i, s] of steps.entries()) {
        mono += s;
        Date.now = () => realNow() + wallJumps[i]; // wall-clock moves must not matter
        const out = await restartOwnSignIn(runner, viaGuard ? {} : { now: () => mono });
        const allowed = lastReload === null || mono - lastReload >= SIGNIN_RESET_GAP_MS;
        assert.equal(out.reloaded, allowed, JSON.stringify({ steps, i }));
        assert.equal(out.outcome, allowed ? 'reloaded' : 'reset_wait');
        if (out.reloaded) { if (lastReload !== null) assert.ok(mono - lastReload >= SIGNIN_RESET_GAP_MS); lastReload = mono; }
      }
      assert.equal(page.reloads, runner.authStats.signin_error_resets ?? 0);
    }), { examples: [[[1, SIGNIN_RESET_GAP_MS - 1, 1], Array(12).fill(0), false]] });
  } finally { Date.now = realNow; }
});

// ---- B-DOC-007: "Logging you in..." is reloaded only when stuck on the same page ---------------------------------
// A timeline of calls; at each call the runner's page is A or B (a relaunch replaces the page), and that page shows one
// of: the Logging-you-in overlay, the same with the system chooser, the Enterprise overlay, nothing routable (blank). A
// model of the documented rule predicts every outcome.
test('B-DOC-007 | over any timeline, a "Logging you in..." page is reloaded only after the same page has shown it at every restart call since a sighting at least LOGIN_TRANSITION_STUCK_MS earlier; another page or any other state forgets the sighting; with the system chooser visible it is routable, never reloaded', async () => {
  const event = fc.record({ dt: fc.oneof(fc.integer({ min: 1, max: 3 * MIN }), fc.constantFrom(LOGIN_TRANSITION_STUCK_MS - 1, LOGIN_TRANSITION_STUCK_MS, 1)), page: fc.constantFrom('A', 'B'), state: fc.constantFrom('login', 'login', 'loginChooser', 'enterprise', 'blank') });
  await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 10 }), async events => {
    const ctx = new FakeContext();
    const body = s => s === 'login' ? loginWait() : s === 'loginChooser' ? [chooser(), ...loginWait()] : s === 'enterprise' ? enterpriseWait() : [];
    const pages = { A: new FakePage(ctx, HOME, []), B: new FakePage(ctx, HOME, []) };
    ctx.list = []; // each call shows only the runner's current page in the context
    const runner = { page: null, ctx: { pages: () => [runner.page] }, isAuthenticated: async () => false, signInPopups: [], authStats: {} };
    let now = 0, seen = null, lastReload = null;
    for (const e of events) {
      now += e.dt;
      const p = pages[e.page]; p.navigate(HOME, body(e.state)); runner.page = p;
      const out = await restartOwnSignIn(runner, { now: () => now });
      // Model.
      let want;
      const gapOk = lastReload === null || now - lastReload >= SIGNIN_RESET_GAP_MS;
      if (e.state === 'loginChooser') { want = 'routable'; seen = null; }
      else if (e.state === 'blank') { want = gapOk ? 'reloaded' : 'reset_wait'; seen = null; }
      else if (e.state === 'enterprise') { want = gapOk ? 'reloaded' : 'reset_wait'; seen = null; }
      else if (!seen || seen.page !== e.page) { want = 'login_transition'; seen = { page: e.page, at: now }; }
      else if (now - seen.at < LOGIN_TRANSITION_STUCK_MS) want = 'login_transition';
      else if (!gapOk) want = 'reset_wait';
      else { want = 'reloaded'; seen = null; }
      if (want === 'reloaded') lastReload = now;
      assert.equal(out.outcome, want, JSON.stringify({ events, at: now, e }));
    }
  }), { examples: [[[{ dt: 1, page: 'A', state: 'login' }, { dt: LOGIN_TRANSITION_STUCK_MS - 1, page: 'A', state: 'login' }, { dt: 1, page: 'A', state: 'login' }]], [[{ dt: 1, page: 'A', state: 'login' }, { dt: 3 * MIN, page: 'B', state: 'login' }]]] });
});

// ---- B-DOC-008: the last check before the reload --------------------------------------------------------------------
// One mutation lands at a chosen asynchronous read (page.evaluate, any locator read, or isAuthenticated) inside
// restartOwnSignIn. Domain: start state {expiry modal, Enterprise overlay} x 7 mutations x every read index of the
// unmutated run (exhaustive), plus random pairs of mutations. Oracle: a reload is allowed only if the page, as it is when the
// reload is issued, still satisfies the reload rule; there is no read between the final check and the reload, so a
// mutation at or before the last read must be seen.
const MUTATE = {
  authenticated: s => { s.auth = true; },
  form: s => { s.page.document.body.append(h('div', { id: 'nxSubmitButton_1' }, 'Save')); },
  discard: s => { s.page.document.body.append(h('button', {}, 'Discard')); },
  offHome: s => { s.page.currentUrl = 'https://lasapcpcnx.netsmartcloud.com/#/clients'; },
  extraPage: s => { s.extra = true; },
  replaceDialog: s => { s.page.navigate(HOME, [h('div', { role: 'dialog' }, 'Unsaved changes')]); },
  taskAuthInvalid: s => { s.runner.taskAuthInvalid = { context: s.ctx, anchor: s.page }; },
};
function restartScenario(start, mutations) {
  const ctx = new FakeContext(), page = new FakePage(ctx, HOME, start === 'expired' ? expiredBody() : enterpriseWait()), other = { isClosed: () => false };
  const s = { page, ctx: { pages: () => s.extra ? [page, other] : [page] }, auth: false, extra: false, reads: 0, atReload: null };
  s.runner = { page, ctx: s.ctx, signInPopups: [], authStats: {}, isAuthenticated: async () => { s.tick(); return s.auth; } };
  s.tick = () => { for (const [at, m] of mutations) if (at === s.reads) MUTATE[m](s); s.reads++; };
  page.onRead = s.tick;
  // The page as it is at the moment the reload is issued (the reload itself replaces the document).
  const reload = page.reload.bind(page);
  page.reload = async o => { s.atReload = reloadAllowedNow(s, start); return reload(o); };
  return s;
}
const reloadAllowedNow = (s, start) => !s.extra && s.page.currentUrl === HOME && !s.auth && !s.page.query('[id^="nxSubmitButton_"]:visible').length &&
  !s.page.query('button').some(b => b.innerText === 'Discard') && !s.page.document.body.innerText.includes('Unsaved') &&
  !(start === 'expired' && s.runner.taskAuthInvalid);
const REFUSALS = ['changed', 'signed_in_or_unknown', 'form', 'not_home_route', 'other_page', 'dialog', 'signin_error_other', 'unavailable'];
// Exhaustive part: start x mutation x every read index of the unmutated run (13 reads for the modal, 15 for the overlay
// since the fix of DEFECT-AUTH-07; 10 and 12 before it). `skip` leaves out the cases the fix does not cover.
async function mutationCases(kinds, check, skip = () => false) {
  let cases = 0;
  for (const start of ['expired', 'enterprise']) {
    const base = restartScenario(start, []);
    const out0 = await restartOwnSignIn(base.runner, { now: () => 10 * MIN });
    assert.equal(out0.outcome, 'reloaded'); const R = base.reads;
    for (const [m, at] of product(kinds, [...Array(R).keys()])) {
      if (skip({ m, at, R })) continue;
      const s = restartScenario(start, [[at, m]]);
      const out = await restartOwnSignIn(s.runner, { now: () => 10 * MIN });
      check({ start, m, at, out, s }); cases++;
    }
  }
  return cases;
}
// Since DEFECT-AUTH-07 the last three reads before the reload are the repeated form check, the Discard check and
// isAuthenticated (sign-in last), after the re-classification. A change at one of them is seen only by that read or a
// later one, or by the synchronous ownership check that follows the last read (route, extra page, taskAuthInvalid mark).
// RESIDUAL: what nothing reads after it lands: a form at the Discard or sign-in read, a Discard at the sign-in read, and
// a dialog replacing the page at any of the three (the page is not re-classified after them). Each of these moments came
// after today's reload had already been issued, so they are not newly unseen; they stay under DEFECT-AUTH-07 below.
const residual = ({ m, at, R }) => (m === 'replaceDialog' && at >= R - 3) || (m === 'form' && at >= R - 2) || (m === 'discard' && at >= R - 1);
const SEEN_KINDS = ['offHome', 'extraPage', 'replaceDialog', 'taskAuthInvalid'];
test('B-DOC-008 | a change of ownership, route, extra page, dialog or taskAuthInvalid mark landing at any asynchronous step inside restartOwnSignIn is seen before the reload (a replaced dialog: at any step up to the re-classification): the page is reloaded only if it still qualifies when the reload is issued, otherwise the outcome is "changed" or the matching refusal', async () => {
  const cases = await mutationCases(SEEN_KINDS, ({ start, m, at, out, s }) => {
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, m, at, out }));
    else assert.ok(REFUSALS.includes(out.outcome), out.outcome);
  }, residual);
  // 13 reads on the modal path, 15 on the overlay path; a replaced dialog at the last three of each is the residual.
  assert.equal(cases, SEEN_KINDS.length * (13 + 15) - 2 * 3);
  await fc.assert(fc.asyncProperty(fc.constantFrom('expired', 'enterprise'), fc.array(fc.tuple(fc.nat(14), fc.constantFrom(...SEEN_KINDS)), { maxLength: 2 }), async (start, muts) => {
    const R = start === 'expired' ? 13 : 15;
    fc.pre(!muts.some(([at, m]) => residual({ m, at, R })));
    const s = restartScenario(start, muts);
    const out = await restartOwnSignIn(s.runner, { now: () => 10 * MIN });
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, muts }));
  }));
});
// DEFECT-AUTH-07, fixed Dec 3 2026. The final check used to re-read ownership and the dialog class only: (a) the form and
// Discard checks ran once, at the start, and (b) "not authenticated" was re-read BEFORE the three awaited reads of the
// re-classification. Now, after the re-classification, the form and Discard check and isAuthenticated are read again,
// sign-in last, then ownership is checked synchronously and the reload follows with no await in between.
test('B-DOC-008 DEFECT-AUTH-07 | TESTED, fixed Dec 3 2026 | a page that becomes signed in at any asynchronous step inside restartOwnSignIn, or acquires a form or Discard at any step up to the repeated form check (form) or Discard check (Discard), is never reloaded; it ends as "form" or "signed_in_or_unknown" (or another existing refusal), with nothing reloaded', async () => {
  const kinds = ['authenticated', 'form', 'discard'];
  const cases = await mutationCases(kinds, ({ start, m, at, out, s }) => {
    const facts = JSON.stringify({ start, m, at, out });
    assert.equal(out.reloaded, false, facts); assert.equal(s.page.reloads, 0, facts);
    assert.ok(REFUSALS.includes(out.outcome), facts);
  }, residual);
  assert.equal(cases, kinds.length * (13 + 15) - 2 * (2 + 1));
  await fc.assert(fc.asyncProperty(fc.constantFrom('expired', 'enterprise'), fc.array(fc.tuple(fc.nat(14), fc.constantFrom(...kinds, ...SEEN_KINDS)), { minLength: 1, maxLength: 3 }), async (start, muts) => {
    const R = start === 'expired' ? 13 : 15;
    fc.pre(!muts.some(([at, m]) => residual({ m, at, R })));
    const s = restartScenario(start, muts);
    const out = await restartOwnSignIn(s.runner, { now: () => 10 * MIN });
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, muts }));
  }), { numRuns: 400 });
});
test('B-DOC-008 | OPEN DEFECT (remaining part) | a form appearing during the last two reads before the reload (Discard, sign-in), a Discard appearing during the last one, or a dialog replacing the page during the last three, is never reloaded over', { todo: 'DEFECT-AUTH-07' }, async () => {
  await mutationCases(['form', 'discard', 'replaceDialog'], ({ start, m, at, out, s }) => {
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, m, at, out }));
  }, args => !residual(args));
});
test('DEFECT-AUTH-07 pin | fixed Dec 3 2026: on the expiry-modal page a form appearing after the first form check now ends as "form" with no reload; on the Enterprise overlay a sign-in completing during the final re-classification now ends as "signed_in_or_unknown" with no reload', async () => {
  const s1 = restartScenario('expired', [[2, 'form']]);
  const o1 = await restartOwnSignIn(s1.runner, { now: () => 10 * MIN });
  assert.deepEqual(o1, { closed: 0, left: 0, reloaded: false, outcome: 'form' }); assert.equal(s1.page.reloads, 0);
  assert.equal(s1.runner.lastSignInReloadAt, undefined, 'the reset gap is not started');
  const s2 = restartScenario('enterprise', [[8, 'authenticated']]);
  const o2 = await restartOwnSignIn(s2.runner, { now: () => 10 * MIN });
  assert.deepEqual(o2, { closed: 0, left: 0, reloaded: false, outcome: 'signed_in_or_unknown' }); assert.equal(s2.page.reloads, 0);
  assert.equal(s2.runner.lastSignInReloadAt, undefined);
});

// ---- DEFECT-AUTH-07 guard: today's restartOwnSignIn as the oracle ------------------------------------------------
// restartOwnSignInToday is restartOwnSignIn at 92c33ea, verbatim, with three changes that cannot move a decision: the
// in-page classifiers are the real ones captured from auth.mjs (inPageFunctions), `now` must be passed (every call here
// passes it), and readDialogShape is not copied (it only adds out.dialog on the 'dialog' and 'signin_error_other'
// returns, after the decision; that field is left out of the comparison).
let IN_PAGE = null;
const visibleToday = loc => loc.isVisible().catch(() => false);
async function enterpriseButtonToday(page) {
  const named=page.getByRole('button',{name:ENTERPRISE,exact:true});
  if(await visibleToday(named))return named;
  const unlock=page.locator('#app-login-niam-unlock-button').filter({hasText:/^Login with Enterprise Credentials$/});
  return await visibleToday(unlock)?unlock:named;
}
async function restartOwnSignInToday(runner,{now}){
  const {surfaceFence,signinErrorDialog}=IN_PAGE,visible=visibleToday,enterpriseButton=enterpriseButtonToday,PCNX_HOME=HOME,readDialogShape=async()=>null;
  const out={closed:0,left:0,reloaded:false,outcome:null};
  let keepTransition=false;
  try{
    if(!runner?.page||runner.page.isClosed?.()||!runner.ctx){out.outcome='no_page';return out;}
    if(runner.busy||runner.authPending||runner.passwordSubmission){out.outcome='auth_in_progress';return out;}
    Object.assign(out,await closeStaleSignInPopups(runner,{detail:true}));
    const p=runner.page,ctx=runner.ctx;
    const owned=()=>!ctx.pages().some(q=>q!==p&&!q.isClosed())&&runner.page===p&&runner.ctx===ctx&&!runner.busy&&!runner.authPending&&!runner.passwordSubmission&&!p.isClosed()&&p.url()===PCNX_HOME;
    const invalid=()=>runner.taskAuthInvalid?.context===runner.ctx&&runner.taskAuthInvalid?.anchor===p;
    const classify=async()=>{
      if(await p.locator(DIALOG_SELECTOR).count()){
        if(await p.evaluate(surfaceFence)===true){
          if(await visible(p.locator('#niam-system-code-header')))return 'routable';
          const phrase=await p.evaluate(surfaceFence,'waiting_phrase');
          if(phrase==='enterprise')return 'enterprise_wait';
          if(phrase==='login')return 'login_wait';
          if(phrase!=='none')return 'benign_other';
        }else{
          const kind=await p.evaluate(signinErrorDialog).catch(()=>null);
          return kind==='expired'?'error_expired':kind==='other'?'error_other':'dialog';
        }
      }
      if(await visible(await enterpriseButton(p))||await visible(p.locator('#niam-system-code-header')))return 'routable';
      return 'blank';
    };
    try{
      if(ctx.pages().some(q=>q!==p&&!q.isClosed())){out.outcome='other_page';return out;}
      if(p.url()!==PCNX_HOME){out.outcome='not_home_route';return out;}
      if(await runner.isAuthenticated?.().catch(()=>true)!==false){out.outcome='signed_in_or_unknown';return out;}
      if(await p.locator('[id^="nxSubmitButton_"]:visible').count()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible()){out.outcome='form';return out;}
      const kind=await classify();
      if(kind==='routable'){out.outcome='routable';return out;}
      if(['dialog','error_other','benign_other'].includes(kind)||(kind==='error_expired'&&invalid())){
        const held=kind==='error_other'&&!invalid();
        out.outcome=held?'signin_error_other':'dialog';
        if(held&&runner.authStats)runner.authStats.signin_error_held=(runner.authStats.signin_error_held||0)+1;
        const shape=await readDialogShape(p);if(shape)out.dialog=shape;
        return out;
      }
      if(kind==='login_wait'){
        const seen=runner.loginTransitionSeen;
        keepTransition=true;
        if(!seen||seen.page!==p||!Number.isFinite(seen.at)){runner.loginTransitionSeen={page:p,at:now()};out.outcome='login_transition';return out;}
        if(now()-seen.at<LOGIN_TRANSITION_STUCK_MS){out.outcome='login_transition';return out;}
      }
      const last=runner.lastSignInReloadAt;
      if(Number.isFinite(last)&&now()-last<SIGNIN_RESET_GAP_MS){out.outcome='reset_wait';return out;}
      if(!owned()){out.outcome='changed';return out;}
      if(await runner.isAuthenticated?.().catch(()=>true)!==false){out.outcome='signed_in_or_unknown';return out;}
      if(!owned()){out.outcome='changed';return out;}
      const again=await classify().catch(()=>null);
      if(again!==kind||!owned()||(kind==='error_expired'&&invalid())){out.outcome='changed';return out;}
      runner.lastSignInReloadAt=now();keepTransition=false;
      await p.reload({waitUntil:'domcontentloaded',timeout:15000});
      out.reloaded=true;out.outcome='reloaded';
      if(runner.authStats){
        runner.authStats.signin_page_resets=(runner.authStats.signin_page_resets||0)+1;
        if(kind==='error_expired')runner.authStats.signin_error_resets=(runner.authStats.signin_error_resets||0)+1;
      }
    }catch{out.outcome=out.reloaded?'reloaded':'unavailable';}
  }finally{
    if(runner){
      out.outcome??='unavailable';
      if(!keepTransition)runner.loginTransitionSeen=null;
      runner.lastSignInRestart={outcome:out.outcome,reloaded:out.reloaded,closed:out.closed,left:out.left,...(out.dialog?{dialog:out.dialog}:{})};
    }
  }
  return out;
}
// Start pages: every class the restart decides on. The waiting overlays reach the reload; the others stop earlier.
const GUARD_STARTS = {
  expired: () => expiredBody(), enterprise: () => enterpriseWait(), login: () => loginWait(), blank: () => [h('div', {}, 'PCNX')],
  errorOther: () => [errorModal({ message: 'Your licence is not valid.' })], chooser: () => [chooser()],
  enterpriseButton: () => [loginButton()], dialog: () => [h('div', { role: 'dialog' }, 'Unsaved changes')],
};
const MUTATION_KINDS = Object.keys(MUTATE);
function guardScenario(g, mutations) {
  const ctx = new FakeContext(), page = new FakePage(ctx, HOME, GUARD_STARTS[g.start]()), other = { isClosed: () => false };
  const s = { page, ctx: { pages: () => s.extra ? [page, other] : [page] }, auth: false, extra: false, reads: 0, atReload: null };
  s.runner = { page, ctx: s.ctx, signInPopups: [], authStats: {}, isAuthenticated: async () => { s.tick(); return s.auth; } };
  if (g.last !== null) s.runner.lastSignInReloadAt = 10 * MIN - g.last;
  if (g.sighted) s.runner.loginTransitionSeen = { page, at: 10 * MIN - 3 * MIN };
  if (g.invalid) s.runner.taskAuthInvalid = { context: s.ctx, anchor: page };
  s.tick = () => { for (const [at, m] of mutations) if (at === s.reads) MUTATE[m](s); s.reads++; };
  page.onRead = s.tick;
  const reload = page.reload.bind(page);
  page.reload = async o => { s.atReload = reloadAllowedNow(s, g.start === 'expired' ? 'expired' : 'other'); return reload(o); };
  return s;
}
const visibleForm = s => s.page.query('[id^="nxSubmitButton_"]:visible').length > 0 || s.page.query('button').some(b => b.innerText === 'Discard');
const guardView = (s, out) => {
  const { dialog, ...o } = out, r = s.runner, seen = r.loginTransitionSeen;
  const { dialog: d2, ...last } = r.lastSignInRestart || {};
  return { out: o, last, reloadAt: r.lastSignInReloadAt ?? null, seen: seen ? { same: seen.page === s.page, at: seen.at } : null, stats: { ...r.authStats }, reloads: s.page.reloads };
};
// Compares one start and one mutation schedule. Returns 'same', or 'skipped' when only today's function reloads.
async function compareRestart(g, muts) {
  const a = guardScenario(g, muts), outA = await restartOwnSignInToday(a.runner, { now: () => 10 * MIN });
  const b = guardScenario(g, muts), outB = await restartOwnSignIn(b.runner, { now: () => 10 * MIN });
  const facts = JSON.stringify({ g, muts, today: outA.outcome, now: outB.outcome });
  if (outB.reloaded) assert.equal(outA.reloaded, true, 'reloads only where today reloads: ' + facts);
  if (!outA.reloaded || outB.reloaded) { assert.deepEqual(guardView(b, outB), guardView(a, outA), facts); return { kind: outA.reloaded ? 'reloaded' : 'same', reads: a.reads }; }
  // Today reloads, the new function does not. Its outcome is one today already returns from the same place, and at its
  // decision the page no longer met today's own reload rule; when every change landed at a read today's function also
  // made, what it saw was a form, a Discard control or a signed-in page.
  assert.ok(['form', 'signed_in_or_unknown', 'changed'].includes(outB.outcome), facts);
  assert.equal(reloadAllowedNow(b, g.start === 'expired' ? 'expired' : 'other'), false, facts);
  if (muts.every(([at]) => at < a.reads)) assert.ok(b.auth || visibleForm(b), facts);
  assert.equal(b.page.reloads, 0, facts); assert.equal(b.runner.lastSignInReloadAt ?? null, g.last === null ? null : 10 * MIN - g.last, facts);
  return { kind: 'skipped', reads: a.reads };
}
const guardStarts = () => product(Object.keys(GUARD_STARTS), [null, 1 * MIN, 6 * MIN], [false, true], [false, true]).map(([start, last, sighted, invalid]) => ({ start, last, sighted, invalid }));
test('DEFECT-AUTH-07 guard | against today\'s restartOwnSignIn (frozen copy) over every start page, reset gap, login sighting and taskAuthInvalid mark, with no change and with any one change at any read: the new function reloads only where today\'s does, decides identically wherever today\'s does not reload, and skips a reload only when the page then showed a form, Discard or a signed-in state (or, for a change after today\'s last read, failed today\'s own reload rule)', async () => {
  IN_PAGE ??= await inPageFunctions(restartOwnSignIn);
  const counts = { same: 0, reloaded: 0, skipped: 0 };
  for (const g of guardStarts()) {
    const base = await compareRestart(g, []); counts[base.kind]++;
    for (const [m, at] of product(MUTATION_KINDS, [...Array(base.reads + 4).keys()])) counts[(await compareRestart(g, [[at, m]])).kind]++;
  }
  assert.ok(counts.same > 1000 && counts.reloaded > 100, JSON.stringify(counts));
  console.log('[DEFECT-AUTH-07 guard] exhaustive single changes:', JSON.stringify(counts));
  await fc.assert(fc.asyncProperty(fc.constantFrom(...guardStarts()), fc.array(fc.tuple(fc.nat(18), fc.constantFrom(...MUTATION_KINDS)), { maxLength: 3 }), async (g, muts) => { await compareRestart(g, muts); }), { numRuns: 2000 });
});

// ---- B-DOC-012: person prompts are never touched -----------------------------------------------------------------
// Verification wording written independently of MFA_TEXT (Microsoft and Okta / Netsmart wording, 0.18.45 h2), embedded
// in filler text, any letter case; plus the field and picker prompts. Each sits on an own popup that shows no control,
// so only the wording can protect it.
const WORDING = ['Approve sign in request', 'Approve sign-in request', 'Verify your identity', 'Enter code', 'Enter the code', 'Check your Authenticator app', 'Open your Authenticator app',
  'Okta Verify', 'Send push', 'Push sent!', 'We sent a push notification', "Verify it's you", 'Verify it’s you', 'Verify with Okta FastPass', 'Answer your security question', 'Enter a one-time passcode', 'Enter your one-time code'];
const OTHER_PROMPTS = ['Pick an account', 'Choose an account', 'Stay signed in?', 'Your password is incorrect', 'Your account is locked', 'Too many failed attempts'];
const FIELD_PROMPTS = { password: () => h('input', { type: 'password' }), email: () => h('input', { type: 'email' }), otp: () => h('input', { autocomplete: 'one-time-code' }), emptyId: () => netsmartIdBody('', null), otherId: () => netsmartIdBody('someone000998@example.test', null), unknownField: () => h('input', { type: 'text', 'aria-label': 'More information required' }), button: () => h('button', {}, 'Continue') };
const PINNED = 'user000999@example.test', HASH = createHash('sha256').update(PINNED).digest('hex');
test('B-DOC-012 | an own sign-in popup showing anything a person may need (verification wording in any phrasing or case, an account picker, a rejection, a password, email, code, empty or other-ID box, or any unrecognised control) is never closed, and while it is open the main page is not reloaded; nothing is clicked, filled, typed or pressed anywhere', async () => {
  const prompt = fc.oneof(
    fc.tuple(fc.constantFrom(...WORDING, ...OTHER_PROMPTS), fc.constantFrom('same', 'upper', 'lower'), fc.string({ maxLength: 12 })).map(([w, c, filler]) => ({ kind: 'text', text: `${filler.replace(/[^a-z ]/gi, '')} ${c === 'upper' ? w.toUpperCase() : c === 'lower' ? w.toLowerCase() : w}` })),
    fc.constantFrom(...Object.keys(FIELD_PROMPTS)).map(k => ({ kind: 'field', k })));
  await fc.assert(fc.asyncProperty(prompt, fc.constantFrom(NETSMART_URL, MICROSOFT_URL), fc.constantFrom('blank', 'enterprise', 'expired'), async (pr, url, mainState) => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, HOME, mainState === 'blank' ? [loginButton()] : mainState === 'enterprise' ? enterpriseWait() : expiredBody());
    const body = pr.kind === 'text' ? [h('div', {}, pr.text)] : [].concat(FIELD_PROMPTS[pr.k]());
    const popup = main.openPopup(url, body);
    const runner = { page: main, ctx, signInPopups: [popup], authStats: {}, auth: { cfg: { session_identifier_sha256: HASH } }, isAuthenticated: async () => false };
    const out = await restartOwnSignIn(runner, { now: () => 10 * MIN });
    assert.equal(popup.isClosed(), false, JSON.stringify(pr));
    assert.equal(out.reloaded, false); assert.equal(out.outcome, 'other_page');
    assert.ok(!main.log.some(([k]) => ['click', 'fill', 'type', 'press', 'reload', 'close'].includes(k)), JSON.stringify(main.log));
  }), { examples: [[{ kind: 'text', text: ' Okta Verify' }, NETSMART_URL, 'blank']] });
});

// ---- B-HIST-007: settleOpeningOverlay with an allowed anchor ---------------------------------------------------------
// A task page settles beside its anchor (allowedPages). Page sets: the task page, 0-2 allowed pages (each open, closed but
// still listed, or missing from the context), 0-2 foreign pages, and optionally an allowed page closing at poll j. The
// overlay is seen once, then clean reads with the review resolved; the hold may be lifted (null) only when every page in
// the context is the page or an allowed page and every allowed page is listed and open, throughout.
test('B-HIST-007 | settleOpeningOverlay lifts a held sign-in error only when the context holds nothing but the page and its allowed pages, every allowed page is open and listed for the whole observation, and the review resolves; a foreign page or a missing or closed allowed page keeps the hold', async () => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 0 ? (setImmediate(fn, ...a), { fake: true }) : realSet(fn, ms, ...a);
  globalThis.clearTimeout = t => { if (!t?.fake) realClear(t); };
  try {
    const allowedSpec = fc.array(fc.constantFrom('open', 'open', 'closed', 'missing'), { maxLength: 2 });
    await fc.assert(fc.asyncProperty(allowedSpec, fc.nat(2), fc.option(fc.nat(6)), async (allowed, foreign, closeAt) => {
      let reads = 0;
      const page = fakePage({ url: () => HOME, context: () => ctx, loc: () => ({}), role: () => ({}), evaluate: () => (reads++ === 0 ? 'enterprise' : 'none') });
      const mk = state => { let closed = state === 'closed'; return { state, isClosed: () => closed, close() { closed = true; } }; };
      const allowedPages = allowed.map(mk), foreignPages = Array.from({ length: foreign }, () => mk('open'));
      const ctx = { pages: () => [page, ...allowedPages.filter(p => p.state !== 'missing'), ...foreignPages] };
      let polls = 0;
      const r = { page, ctx, openingOverlayPollMs: 0, openingOverlayWaitMs: 60000,
        modalError: async () => { if (closeAt !== null && polls++ === closeAt && allowedPages.length) allowedPages[0].close(); return null; },
        reportReviewResolved: async () => true };
      const held = new ReportError('UNEXPECTED_OPEN_FORM', 'held', 409);
      const out = await settleOpeningOverlay(r, held, { allowedPages });
      const closesMid = closeAt !== null && allowedPages.length > 0 && closeAt <= 1; // two clean polls (0 and 1) then the final read
      const ok = foreign === 0 && allowed.every(s => s === 'open') && !closesMid;
      if (ok) assert.equal(out, null, JSON.stringify({ allowed, foreign, closeAt }));
      else assert.notEqual(out, null, JSON.stringify({ allowed, foreign, closeAt }));
    }), { examples: [[['open'], 0, null]] });
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
});
