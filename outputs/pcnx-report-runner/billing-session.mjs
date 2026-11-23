import {captureBootstrapNative} from './billing-bootstrap.mjs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ReportError, origin, DIALOG_SELECTOR } from './report.mjs';
import { autoSignIn } from './auth.mjs';
import { installSessionStorage, sessionState } from './session.mjs';
import { billingLifetime, bounded, installBillingToken, lifetimeError, BILLING_RECOVERY } from './billing-lifetime.mjs';
import {AUTH_MS, authTrace, authTelemetry, authSurface, stateCounts, authTimeout, authTimer} from './billing-auth.mjs';
import {installCredentialGuard, CREDENTIAL_NAMES} from './billing-credential-guard.mjs';
import {egressError,egressCounts,egressDetails,egressDetailKey,deniedNetsmartHost} from './billing-egress.mjs';

export const BILLING_HOME_HOLD = 'PCNX did not open a clean Home in a fresh isolated billing session. A server-side form, lock, or unsaved-form prompt may remain. Nothing was dismissed or submitted. ' + BILLING_RECOVERY;
const hold = () => Object.assign(new ReportError('BILLING_HOME_REVIEW_REQUIRED', BILLING_HOME_HOLD, 409), { review_required: true });

// Preserve a terminal routing refusal before evaluating Home. A successful route still
// requires a fresh clear surface before the underlying authenticated-Home predicate.
export async function verifyBillingRouting(auth,{clear,home}) {
  const failure=()=>{
    const reason = auth.authPending ? 'Microsoft verification is required' : /rejected/i.test(auth.authMessage || '') ? 'The saved login was rejected' : /limit/i.test(auth.authMessage || '') ? 'The sign-in limit was reached (3 per unresolved hold, 60 per hour)' : 'The saved session did not sign in within the bounded attempt';
    return Object.assign(new ReportError('SIGN_IN_REQUIRED', reason + '. No credentials or MFA input were entered; the visible window was untouched. Complete sign-in in the visible window, then use Connect PCNX to refresh its saved session. Billing will not replay. ' + BILLING_RECOVERY, 409),{authReason:auth.authReason||'stopped'});
  };
  if(!auth.authRoutingReady||auth.authPending||/rejected the saved login/i.test(auth.authMessage||''))throw failure();
  if(!await clear())throw Object.assign(hold(),{authReason:'home_review'});
  if(!await home())throw failure();
}

// Retry only a read invalidated by navigation, never an action or the whole sign-in attempt.
// One absolute step deadline covers every evaluation and yield; each successful result is fresh.
export async function readBillingSurface(page,{read,check,progress,deadline,until,diagnoseAuthSurface=false,now=Date.now,pause=ms=>new Promise(r=>setTimeout(r,ms))}) {
  const end=Math.min(deadline,until,now()+10000),kind=end===deadline?'job_timeout':end===until?'timeout':'step_timeout';
  const live=()=>{check();if(page.isClosed())throw Object.assign(hold(),{authReason:'task_closed'});if(now()>=end)throw authTimeout(kind);};
  for(;;){
    live();
    try {
      const surface=await read(Promise.resolve().then(()=>{live();return page.evaluate(authSurface,{names:CREDENTIAL_NAMES,ssoProgress:progress(),diagnoseAuthSurface});}),end-now());
      live();return surface;
    } catch(e) {
      if(!/Execution context was destroyed|Cannot find context|most likely because of a navigation/.test(e?.message||''))throw e;
      live();await read(pause(Math.min(50,end-now())),end-now());
    }
  }
}

// All ownership remains reachable after the job ends. The visible runner page/context/browser is never used.
export async function acquireBillingPage(r, { bootstrapMs = AUTH_MS, job = null, deadline = Date.now() + 1200000, update = () => {}, probe = false, diagnoseNetsmartHost = false, diagnoseAuthSurface = false } = {}) {
  const trace=authTrace(v=>{r.billingAuthTelemetry=v;update(v);},bootstrapMs,{diagnoseAuthSurface:probe===true&&diagnoseAuthSurface===true}), until=Math.min(deadline,Date.now()+bootstrapMs);
  trace.emit('started');
  let phase='state_load_failed';
  const life = billingLifetime(r);
  const scoped = job !== null; job ??= randomUUID();
  let browser, context, page, row, guard, launch, launchSettled = false, released = false, releasing, aborted = false, nativePrompt = false, interrupt, credentialFailure;
  const token = randomUUID(), interrupted = new Promise((_, reject) => { interrupt = reject; });
  interrupted.catch(() => {});
  const read = (p, ms=10000) => {let timer;return Promise.race([p,interrupted,new Promise((_,reject)=>{const bound=authTimer(deadline,until,ms);timer=setTimeout(()=>reject(authTimeout(bound.kind)),bound.ms);})]).finally(()=>clearTimeout(timer));};
  const abort = async () => {
    aborted=true;
    if (!context) return;
    // New documents/popups after revocation must not reset the token to live. Both init scripts run
    // before application code; the separate permanent flag makes their installation order irrelevant.
    await bounded(context.addInitScript(() => { if (!globalThis.__pcnxBillingRevoked) Object.defineProperty(globalThis, '__pcnxBillingRevoked', { value: true }); }), 1000).catch(() => {});
    await bounded(Promise.all(context.pages().flatMap(p => p.frames().map(f => f.evaluate(() => globalThis.__pcnxBilling?.abort()).catch(() => {})))), 1000).catch(() => {});
  };
  const release = async () => {
    if (released) return;
    if (releasing) return releasing;
    releasing = (async () => {
      await abort();
      if (!row) { released = true; return; }
      row.phase = 'teardown'; life.save();
      try {
        if(guard)await bounded(guard.close(),1000);
        if (browser) await bounded(browser.close(), 3000);
        if (!launchSettled || !await life.dead(row)) throw lifetimeError();
      } catch {
        // Never clear a marker while a live JS continuation can create a new browser under it.
        if (!launchSettled) await bounded(launch.catch(() => {}), 45000).catch(() => {});
        await life.terminate(row);
        if (!launchSettled) throw lifetimeError();
      }
      if (browser?.isConnected()) await bounded(browser.close(), 1000).catch(() => {});
      const until = Date.now() + 3000;
      while (browser?.isConnected() && Date.now() < until) await new Promise(r => setTimeout(r, 50));
      if (browser?.isConnected()) throw lifetimeError();
      await life.finish(row); if (!scoped) life.jobs.delete(job); released = true;
      trace.emit('teardown_verified');
    })().catch(() => {
      try { trace.emit('failed',{reason:'teardown_failed'}); }
      finally { throw Object.assign(lifetimeError(),{auth_telemetry:authTelemetry(trace.data)}); }
    });
    try { await releasing; } finally { releasing = null; }
  };
  try {
    if(Date.now()>=deadline)throw authTimeout('job_timeout');
    const { cfg, vault } = await read(r.localVault());
    const raw=cfg.reuse_session&&await read(vault.load('session'));
    const seed = raw&&sessionState(raw);
    phase='missing_state';
    if (!seed) throw new ReportError('SIGN_IN_REQUIRED', 'An authenticated saved PCNX session is required for isolated billing. Use Connect PCNX to refresh the saved session; the visible window was not accessed.', 409);
    const req = createRequire(import.meta.url);
    let pw = r.pw;
    if (!pw) { try { pw = req('playwright'); } catch { pw = req(path.join(process.env.PCNX_NODE_MODULES || '', 'playwright')); } }
    trace.emit('state_loaded',{...stateCounts(seed),legacy_state:raw.version!==2});
    phase='context_failed';
    row = life.begin(job,{probe}); released=false;launchSettled=false;life.active.set(row.marker, { release });
    launch = Promise.resolve().then(() => life.launch(row, pw, r.billingStateDir, (category,detail) => {
      const host=probe===true&&diagnoseNetsmartHost===true&&!credentialFailure?deniedNetsmartHost(detail?.denied_netsmart_host):undefined;
      if(host)trace.data.denied_netsmart_host=host;
      credentialFailure = egressError(category==='proxy_error'?'proxy_error':'destination_refused');
      const key=egressDetailKey(detail);
      trace.emit('failed',{reason:'egress_denied',egress_failure:credentialFailure.egressFailure,egress_denials:egressCounts({...trace.data.egress_denials,[category]:Math.min(255,(trace.data.egress_denials?.[category]||0)+1)}),egress_denial_details:egressDetails({...trace.data.egress_denial_details,...(key?{[key]:Math.min(255,(trace.data.egress_denial_details?.[key]||0)+1)}:{})})});
      interrupt(credentialFailure);
    },{diagnoseNetsmartHost:probe===true&&diagnoseNetsmartHost===true})).then(async b => { browser = b; await life.register(row, b); return b; }).finally(() => { launchSettled = true; });
    browser = await read(launch,45000);
    trace.emit('startup_verified');
    life.kernel.sessionPhase?.(row);
    context = await read(browser.newContext({ acceptDownloads: true, storageState: seed.storage_state, serviceWorkers: 'block' }),30000);
    context.on('request',req=>life.kernel.notePageRequest?.(row,req.url()));
    trace.emit('context_created');
    context.setDefaultTimeout(20000); context.setDefaultNavigationTimeout(45000);
    context.on('dialog', () => { nativePrompt = true; interrupt(Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'A native prompt interrupted billing startup or processing. No prompt was answered. ' + BILLING_RECOVERY, 409), { review_required: true,authReason:'native_prompt' })); });
    guard = await read(installCredentialGuard(context, reason => {
      credentialFailure ||= Object.assign(new ReportError('SIGN_IN_REQUIRED','Credential submission was blocked. '+BILLING_RECOVERY,409),{review_required:true,authReason:reason});
      interrupt(credentialFailure);
    }, { jar: seed.storage_state.cookies,diagnoseAuthSurface:probe===true&&diagnoseAuthSurface===true,protocolDiagnostic:value=>trace.protocol(value) }));
    await read(context.addInitScript(installBillingToken, { token, deadline }));
    await read(installSessionStorage(context, seed.session_storage));
    trace.emit('state_restored');
    page = await read(context.newPage());
    guard.bindBootstrap(page,await captureBootstrapNative(browser,page,read));
    await read(guard.bindSSO(page,read));
    phase='navigation_failed';
    await read(page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded',timeout:45000 }),45000);
    const first=await read(page.evaluate(authSurface,{names:CREDENTIAL_NAMES}));
    trace.emit('first_route',{first_route:first.route});
    if(first.locked)trace.emit('locked_seen',{locked_seen:true});
    if(first.chooser)trace.emit('chooser_seen',{chooser_seen:true});
    if(['netsmart','microsoft'].includes(first.route))trace.emit('idp_redirect_seen',{idp_redirect_seen:true});
    let waiting=false,localLogin=false;
    const surfaceCheck=()=>{if(credentialFailure)throw credentialFailure;if(aborted||released||releasing||!life.valid()||!life.active.has(row.marker)||page.context()!==context)throw lifetimeError();};
    const clear = async (final=false) => {const surface=await readBillingSurface(page,{read,check:surfaceCheck,progress:()=>guard.progress(),deadline,until,diagnoseAuthSurface:probe===true&&diagnoseAuthSurface===true});waiting=surface.waiting===true;localLogin=surface.local_login===true;const clear=!nativePrompt&&!surface.review&&(!final||(!waiting&&!localLogin));if(!clear)trace.surface(surface,'session_clear');return clear;};
    if (!await clear()) throw Object.assign(hold(),{authReason:'home_review'});
    let attempts = 0;
    const auth = { page, ctx: context, auth: { saved: false }, authPending: !!r.authPending,
      authMessage: /rejected the saved login/i.test(r.authMessage || '') ? 'Microsoft rejected the saved login.' : '',
      passwordSubmission: r.passwordSubmission, noteAuth: (...a) => r.noteAuth?.(...a),
      isAuthenticated: async () => { if (!await clear()) throw Object.assign(hold(),{authReason:'home_review'}); return !waiting&&!localLogin&&read(r.isAuthenticated(page)); } };
    phase='stopped';
    await read(autoSignIn(auth, { timeout: Math.max(1,until-Date.now()), deadline, routingOnly: true, trace, diagnoseAuthSurface:probe===true&&diagnoseAuthSurface===true, check:async()=>{if(!await clear())throw Object.assign(hold(),{authReason:'home_review'});}, ssoProgress:()=>guard.progress(), beforeEnterprise: () => {const ok=++attempts <= 3 && life.signin();if(ok)guard.beginEnterprise();return ok;}, onRoutingStop: reason => { if(reason==='rejected'){life.state.signinRejected=true;life.save();} } }),Math.max(1,until-Date.now()));
    await verifyBillingRouting(auth,{clear:()=>clear(true),home:async()=>!context.pages().some(p=>p!==page&&!p.isClosed())&&await read(r.isAuthenticated(page))});
    await read(page.getByRole('textbox', { name: 'What can I help you find?', exact: true }).waitFor({ state: 'visible', timeout: 15000 }));
    if (page.url() !== origin + '/#/home' || !await clear(true)) throw Object.assign(hold(),{authReason:'home_review'});
    trace.emit('home_verified',{home_verified:true,reason:'authenticated'});
    // The auth-only probe stays inside the authentication allowlist until teardown. A report pass
    // switches to the export screens only after this verified private Home.
    if (!probe && !await read(guard?.endAuth?.() ?? Promise.resolve(true))) throw credentialFailure;
    if (!probe) life.kernel.exportPhase?.(row);
    if (credentialFailure) throw credentialFailure;
    life.state.signinHold = 0; life.save();
    r.noteAuth?.('task_session_restored');
    return { page, context, release:async()=>{
      await release();
      if(credentialFailure){trace.emit('failed',{reason:credentialFailure.authReason});throw Object.assign(credentialFailure,{auth_telemetry:authTelemetry(trace.data)});}
    }, abort, token, interrupted, telemetry:()=>authTelemetry(trace.data), nativePrompt: () => nativePrompt };
  } catch (e) {
    e=credentialFailure||e;
    // Fixed diagnostics only; these fields never decide retry eligibility.
    if(!(e instanceof ReportError)&&e.authReason!=='egress_denied')trace.emit('failed',{
      session_failure:e.code==='EPERM'||e.code==='EACCES'?'permission_denied':e.name==='TimeoutError'?'operation_timeout':'unexpected_error',
      failure_stage:phase==='stopped'?'routing':phase==='navigation_failed'?'navigation':phase==='context_failed'?'context':'state_load'
    });
    trace.emit('failed',{reason:e.authReason||trace.data.reason||phase,...(e.egressFailure?{egress_failure:e.egressFailure}:{})});
    try { await release(); } catch { trace.emit('failed',{reason:'teardown_failed'});throw Object.assign(lifetimeError(),{auth_telemetry:authTelemetry(trace.data)}); }
    e.auth_telemetry=authTelemetry(trace.data);
    if (e instanceof ReportError || e.authReason==='egress_denied') { e.review_required = true; throw e; }
    throw Object.assign(new ReportError('BILLING_SESSION_FAILED', 'An isolated authenticated billing session could not be established. Its browser was terminated; the visible window was untouched. ' + BILLING_RECOVERY, 502), { review_required: true,auth_telemetry:authTelemetry(trace.data) });
  }
}

export async function probeBillingAuth(r, filters, id, update=()=>{}) {
  if(filters?.report!=='billing-auth-probe')throw new ReportError('INVALID_REQUEST','Expected billing-auth-probe.');
  if(r.busy)throw new ReportError('BUSY','Wait for the current operation.',409);
  r.busy=true;
  try {
    const task=await acquireBillingPage(r,{job:id,probe:true,diagnoseNetsmartHost:filters.diagnose_netsmart_host===true,diagnoseAuthSurface:filters.diagnose_auth_surface===true,update:auth=>update('Verifying isolated billing sign-in',{auth})});
    await task.release();
    return {auth_probe:true,home_verified:true,teardown_verified:true,exported:false,auth:task.telemetry()};
  }finally{r.busy=false;r.billingLifetime?.jobs.delete(id);}
}
