import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { prepareAuth, autoSignIn, bootstrapTaskSession } from './auth.mjs';
import { localVault } from './vault.mjs';
import { reportById, reports } from './catalog.mjs';
import { inspectCsv, dateScope } from './csv.mjs';
import { watchDownload } from './download.mjs';
import {captureSession,installSessionStorage,sessionState,sessionStorage} from './session.mjs';
import {reportCode,reportFailure,reportSurface} from './report-diagnostics.mjs';
import {reportDateConfirmation,waitReportPopup} from './report-date-confirmation.mjs';
import {enterReportDates,verifyReportDates} from './report-dates.mjs';

export const origin = 'https://lasapcpcnx.netsmartcloud.com';
export const provider = 'DIVINE HEALTHCARE SERVICES, INC.';
export const programs = [
  'DIVI 1200 Walnut Ave', 'DIVI 17303 Bixby Ave', 'DIVI 2211 Cherry Ave',
  'DIVI 2225 Cherry Ave', 'DIVI 2824 W. 108th St', 'DIVI 315 E. 109th St',
  'DIVI 317 E. 109th St', 'DIVI 3940 W. 60th St', 'DIVI 405 West Manchester Blvd, Ste A+4',
  'DIVI 4459 Pepperwood Ave', 'DIVI 4793 E. Pacific Coast Highway',
  'DIVI 645 Sunrise Blvd', 'DIVI 647 Sunrise Blvd', 'DIVI 842 E. Silva St'
];
export class ReportError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new ReportError(code, message, status); };
export function validate(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('INVALID_REQUEST', 'Send a JSON object.');
  const keys = ['report', 'start_date', 'end_date', 'programs', 'format', 'date_basis'];
  if (Object.keys(v).some(k => !keys.includes(k))) fail('INVALID_REQUEST', 'An unsupported filter was supplied.');
  const spec = reportById(v.report);
  if (!spec) fail('UNSUPPORTED_REPORT', 'Choose a report returned by /api/reports.');
  if (spec.date_bases ? !Object.hasOwn(spec.date_bases, v.date_basis) : v.date_basis !== undefined)
    fail('INVALID_DATE_BASIS', spec.date_bases ? `Choose ${Object.keys(spec.date_bases).join(', ')}.` : 'This report has a fixed date basis; omit date_basis.');
  for (const k of ['start_date', 'end_date']) {
    const d = v[k];
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d)
      fail('INVALID_DATE', 'Use valid dates in YYYY-MM-DD format.');
  }
  if (v.start_date > v.end_date) fail('INVALID_RANGE', 'Start date must be on or before end date.');
  if ((Date.parse(v.end_date) - Date.parse(v.start_date)) / 86400000 >= spec.max_days)
    fail('RANGE_TOO_LARGE', `This report supports at most ${spec.max_days} inclusive days per request.`);
  if (!Array.isArray(v.programs) || !v.programs.length || v.programs.length > programs.length || new Set(v.programs).size !== v.programs.length)
    fail('INVALID_PROGRAMS', 'Select ALL or one or more distinct program names.');
  if (v.programs.includes('ALL') ? v.programs.length !== 1 : v.programs.some(p => !programs.includes(p)))
    fail('INVALID_PROGRAMS', 'Use ALL by itself, or exact program names returned by /api/reports.');
  if (spec.agency_wide && (v.programs.length !== 1 || v.programs[0] !== 'ALL')) fail('INVALID_PROGRAMS', 'This report is agency-wide; use ALL.');
  const format = v.format ?? 'csv';
  if (!spec.formats.includes(format)) fail('UNSUPPORTED_FORMAT', 'Choose CSV or XLSX.');
  return { report: v.report, start_date: v.start_date, end_date: v.end_date, programs: [...v.programs], format, ...(spec.date_bases ? { date_basis: v.date_basis } : {}) };
}
export const dateText = d => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
export function headerMatches(header, v) {
  const dates = (header.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).map(d => { const [m, day, y] = d.split('/'); return `${y}-${m.padStart(2, '0')}-${day.padStart(2, '0')}`; });
  const basis = ({'diagnosis-date':'Diagnosis Date','diagnosis-entry':'Submission Date'})[v.date_basis] || reportById(v.report)?.date_bases?.[v.date_basis];
  return dates.includes(v.start_date) && dates.includes(v.end_date) && (!basis || header.replace(/\s+/g, ' ').includes(basis));
}
export function selectedMatches(actual, expected) {
  return actual.length === expected.length && expected.every(p => actual.includes(p));
}
export async function readExport(file, format = 'xlsx', spec) {
  const size = (await stat(file)).size;
  if (size < 100) fail('INVALID_DOWNLOAD', 'PCNX returned an empty or incomplete file.', 502);
  const data = await readFile(file);
  if (format === 'csv') {
    try { return {bytes:size,csv:inspectCsv(data,spec)}; } catch (e) { fail('INVALID_DOWNLOAD', spec?.history ? e.message : 'PCNX did not return a recognizable CSV report.', 502); }
  }
  if (data[0] !== 0x50 || data[1] !== 0x4b || !data.includes(Buffer.from('[Content_Types].xml')) || !data.includes(Buffer.from('xl/workbook.xml')))
    fail('INVALID_DOWNLOAD', 'The download is not an Excel workbook. It may be an error or login page.', 502);
  return {bytes:size,csv:null};
}
export async function verifyFile(file,format='xlsx',spec){return (await readExport(file,format,spec)).bytes;}
// Called only after the verified file and its source metadata have been saved.
export async function finishExport(r,viewer,result){
  try {
    await viewer.close();
    const yes=r.page.getByRole('button',{name:'Yes',exact:true});
    if(await yes.isVisible())await yes.click();
  } catch { result.cleanup_warning='The verified report was saved, but its browser window did not close cleanly. Return PCNX to Home before another export.'; }
  try { await r.saveSession(); } catch { /* Session caching cannot invalidate saved source evidence. */ }
  return result;
}
export async function returnReportPage(r,p,spec){
  const dialog=p.getByRole('alertdialog',{name:'Form Return',exact:true});
  if(await dialog.count()===0)return;
  if(await dialog.count()!==1||await dialog.getByText(`${spec.form} has completed. Do you wish to return to form?`,{exact:true}).count()!==1)
    fail('REPORT_RETURN_MISMATCH','The owned report return dialog could not be verified.',502);
  await dialog.getByRole('button',{name:'Yes',exact:true}).click();
  if(!await r.waitAuthenticated(p))fail('SIGN_IN_REQUIRED','The owned report page did not return to its authenticated state.',409);
}
export async function openExportDialog(frame){
  for(let n=0;n<2;n++){
    await frame.getByRole('button',{name:'Export',exact:true}).click();
    if(await frame.locator('#FormatOptions').waitFor({state:'visible',timeout:15000}).then(()=>true,()=>false))return;
  }
  fail('EXPORT_DIALOG_UNAVAILABLE','Report export options did not open after two attempts. The browser session was retained.',502);
}

export async function findReport(r,p,spec,{timeout=8000}={}){
  const context=r.ctx,search=p.getByRole('textbox',{name:'What can I help you find?',exact:true}),process=p.locator(`[id="nxSubmitButton_${spec.form_id}"]:visible`);
  const safe=async()=>r.page===p&&r.ctx===context&&!p.isClosed()&&p.url()===`${origin}/#/home`&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await p.locator('[id^="nxSubmitButton_"]:visible').count()===0&&await r.isAuthenticated(p);
  for(let attempt=0;attempt<2;attempt++){
    if(!await safe())fail('UNEXPECTED_OPEN_FORM','Report search requires authenticated Home. The current page was preserved.',409);
    // A repeated query can leave PCNX's autocomplete closed; reset its value first.
    await search.fill('');await search.fill(spec.form);
    const row=p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${spec.form}`,exact:true})});
    try{await row.getByText(spec.form,{exact:true}).click({timeout});return;}
    catch(e){
      if(e.name!=='TimeoutError'||attempt)throw e;
      if(await process.isVisible())return;
      if(!await safe()||await search.inputValue()!==spec.form)fail('UNEXPECTED_OPEN_FORM','Report search changed before recovery. The current page was preserved.',409);
      await p.reload({waitUntil:'domcontentloaded'});
      const restored=await r.bootstrapTaskSession(p,()=>r.isAuthenticated(p));
      if(!restored.ready)fail('SIGN_IN_REQUIRED','PCNX requires verification after refreshing its Home search.',409);
      for(const popup of restored.popups)await popup.close();
      r.authStats.report_search_reloads=(r.authStats.report_search_reloads||0)+1;
    }
  }
}

export class Runner {
  constructor(dir, pw, deps={}) { this.dir = dir; this.pw = pw; this.ctx = null; this.page = null; this.busy = false;this.prepareAuth=deps.prepareAuth||prepareAuth;this.localVault=deps.localVault||localVault;this.bootstrapTaskSession=deps.bootstrapTaskSession||bootstrapTaskSession;this.authStats={browser_launches:0,report_page_reused:0,report_home_returns:0,report_cleanup_failed:0,task_pages:0,task_session_restored:0,task_session_failed:0,session_reused:0,session_restored:0,credential_fallback:0,mfa_required:0,session_saved:0,session_save_failed:0,session_restore_failed:0}; }
  noteAuth(outcome){if(Object.hasOwn(this.authStats,outcome)){this.authStats[outcome]++;this.authOutcome=outcome;}}
  async canAutoSignIn() {
    if(this.auth)return !!this.auth.saved;
    const { cfg, vault } = await this.localVault();
    return cfg.auto_sign_in && await vault.exists('login');
  }
  async canConnect(){
    if(this.page&&!this.page.isClosed())return true;
    const {cfg,vault}=this.auth||await this.localVault();
    return !!((cfg.reuse_session&&await vault.exists('session'))||(cfg.auto_sign_in&&await vault.exists('login')));
  }
  async isAuthenticated(page=this.page){
    if(!page||page.isClosed())return false;
    if(this.taskAuthInvalid?.context===this.ctx&&this.taskAuthInvalid.anchor===page)return false;
    try{return new URL(page.url()).origin===origin&&await page.getByRole('button',{name:'Logout',exact:true}).isVisible()&&/AVPM\s*\|\s*DIVI\s*\|/.test(await page.locator('body').innerText());}catch{return false;}
  }
  async waitAuthenticated(page=this.page,timeout=5000){
    const until=Date.now()+timeout;do{if(await this.isAuthenticated(page))return true;await new Promise(r=>setTimeout(r,100));}while(Date.now()<until);return false;
  }
  mergeTaskSeed(storage,page,context){
    const seed=this.taskSeed;if(seed?.anchor!==page||seed.context!==context)return storage;
    return {...storage,...Object.fromEntries(Object.entries(seed.latest).filter(([key])=>JSON.stringify(storage[key])===JSON.stringify(seed.baseline[key])))};
  }
  async saveSession({page=this.page,context=this.ctx,auth=this.auth,pages=[],storage=auth?.session?.session_storage||{}}={}) {
    if(!auth?.cfg.reuse_session||!context||!await this.isAuthenticated(page))return false;
    try{
      const snapshot=await captureSession(context,page,{pages});snapshot.session_storage=this.mergeTaskSeed({...storage,...snapshot.session_storage},page,context);
      if(!await this.isAuthenticated(page))return false;
      const hash=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      if(this.sessionCheckpoint?.vault===auth.vault&&this.sessionCheckpoint.hash===hash){auth.session=snapshot;this.authStats.session_unchanged=(this.authStats.session_unchanged||0)+1;return true;}
      await auth.vault.save('session',snapshot);auth.session=snapshot;this.sessionCheckpoint={vault:auth.vault,hash};this.noteAuth('session_saved');return true;
    }catch(e){this.noteAuth('session_save_failed');throw e;}
  }
  async acquireReportPage(spec){
    await this.background();
    const p=this.page,context=this.ctx;
    if(!context||!await this.isAuthenticated(p))fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a report.',409);
    const home=async()=>p.url()===`${origin}/#/home`&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await p.locator('[id^="nxSubmitButton_"]:visible').count()===0;
    if(!await home())fail('UNEXPECTED_OPEN_FORM','Return the dedicated PCNX page to Home before exporting. The existing form was preserved.',409);
    const popups=new Set();let released=false,step='close_viewer';
    const track=page=>{popups.add(page);page.on('popup',track);};p.on('popup',track);
    this.noteAuth('report_page_reused');
    return {page:p,ownedPopupCount:()=>popups.size,release:async({preserveSurface=false}={})=>{
      if(released)return;released=true;
      try{
        if(preserveSurface)return;
        for(const page of popups)await page.close();
        if(this.ctx!==context||this.page!==p||p.isClosed())fail('REPORT_CLEANUP_FAILED','The report session changed before it could return Home.',502);
        step='return_form';await returnReportPage(this,p,spec);
        if(!await this.isAuthenticated(p))fail('SIGN_IN_REQUIRED','PCNX requires verification. The browser was kept open.',409);
        if(!await home()){
          const own=p.locator(`[id="nxSubmitButton_${spec.form_id}"]:visible`),discard=p.getByRole('button',{name:'Discard',exact:true});
          if(new URL(p.url()).origin!==origin||await own.count()!==1||await p.locator('[id^="nxSubmitButton_"]:visible').count()!==1||!await discard.isVisible())
            fail('UNEXPECTED_OPEN_FORM','The report page changed unexpectedly. It was preserved for review.',409);
          step='return_home';await discard.click();await p.waitForURL(`${origin}/#/home`);
        }
        step='verify_home';
        await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).waitFor({state:'visible',timeout:15000});
        await p.locator('[id^="nxSubmitButton_"]:visible').waitFor({state:'hidden',timeout:15000});
        if(!await this.waitAuthenticated(p)||!await home())fail('REPORT_CLEANUP_FAILED','PCNX did not return to an authenticated Home page.',502);
        this.noteAuth('report_home_returns');
        try{await this.saveSession();}catch{/* A cache failure must not invalidate the downloaded report. */}
      }catch(e){this.noteAuth('report_cleanup_failed');console.error(JSON.stringify({event:'report_cleanup_failed',step,code:e.code||e.name||'Error'}));throw e;}
      finally{p.off('popup',track);for(const page of popups)page.off('popup',track);}
    }};
  }
  async acquireTaskPage(){
    await this.background();
    const context=this.ctx,anchor=this.page;
    if(!context||!await this.isAuthenticated(anchor))fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a task page.',409);
    const baseline={...this.auth?.session?.session_storage,...await sessionStorage(context,anchor,{pages:[]})},seed=this.mergeTaskSeed(baseline,anchor,context),page=await context.newPage();let released=false,acquired=false,popups=[];
    this.authStats.task_pages++;
    const release=async()=>{
      if(released)return;released=true;
      try{
        if(this.ctx===context){
          let candidate=null,authLost=false;
          if(acquired&&await this.isAuthenticated(page)){
            try{
              const pages=[...popups,anchor],latest={...seed,...await sessionStorage(context,page,{pages})};
              if(await this.isAuthenticated(page)){
                candidate={context,anchor,baseline,latest};
                try{if(await this.saveSession({page,context,pages,storage:latest}))candidate.latest=this.auth.session.session_storage;else if(this.auth?.cfg.reuse_session)authLost=true;}catch{/* Cache failure must not invalidate captured evidence. */}
              }
            }catch{/* An incomplete session read must not replace the last verified seed. */}
          }
          if(this.ctx===context){
            if(!acquired||authLost||!await this.isAuthenticated(page)){this.taskAuthInvalid={context,anchor};this.authMessage='The task lost PCNX authentication. Click Connect PCNX to refresh the dedicated Home session.';}
            else if(candidate)this.taskSeed=candidate;
          }
        }
      }finally{
        if(this.page===page)this.page=anchor&&!anchor.isClosed()?anchor:null;
        for(const popup of popups)await popup.close().catch(()=>{});
        await page.close().catch(()=>{});
      }
    };
    try{
      await installSessionStorage(page,seed,{replace:true});this.page=page;
      await page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      const result=await this.bootstrapTaskSession(page,()=>this.isAuthenticated(page));popups=result.popups;this.taskAuthDiagnostics=result.diagnostics;
      if(!result.ready){this.noteAuth('task_session_failed');this.taskAuthInvalid={context,anchor};this.authMessage='The task could not reuse PCNX authentication. Click Connect PCNX to refresh the dedicated Home session.';const error=new ReportError('SIGN_IN_REQUIRED','The owned task page could not reuse the verified PCNX session.',409);error.auth_diagnostics=result.diagnostics;throw error;}
      acquired=true;this.noteAuth('task_session_restored');
      return {page,release};
    }catch(e){await release();throw e;}
  }
  async signIn() {
    try { await autoSignIn(this); }
    catch (e) {
      // Microsoft's popup can close during a successful sign-in click.
      if ((await this.status()).state !== 'ready') throw e;
    }
    if (await this.isAuthenticated()) {
      this.authMessage = '';this.authPending=false;
      try { await this.saveSession(); }
      catch { this.authMessage = 'Connected. Session could not be saved; automatic login will run again next time.'; }
    }
  }
  async connect({interactive=true}={}){
    let status=await this.open({interactive:false});
    if(status.state!=='ready'&&interactive)status=await this.open({interactive:true});
    if(status.state==='ready'){await this.background();return this.status();}
    return status;
  }
  async finishVerification(){
    if(!this.page||this.page.isClosed())return this.status();
    // Only routing is retried here. Never repeat passwords or answer MFA prompts.
    if(!await this.isAuthenticated())await this.bootstrapTaskSession(this.page,()=>this.isAuthenticated(),{timeout:1200});
    if(await this.isAuthenticated()){this.authPending=false;await this.background();try{await this.saveSession();}catch{}}
    return this.status();
  }
  async background(){
    if(this.headless!==false||!this.browser||this.auth?.cfg.headless===false)return;
    if(this.busy)fail('BUSY','Wait for the current operation before returning to background mode.',409);
    const browser=this.browser,context=this.ctx,page=this.page;
    const safe=async()=>this.browser===browser&&this.ctx===context&&this.page===page&&!page.isClosed()&&page.url()===`${origin}/#/home`&&await this.isAuthenticated(page)&&!await page.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await page.locator('[id^="nxSubmitButton_"]:visible').count()===0&&context.pages().every(p=>p===page||p.isClosed());
    if(!await safe())fail('UNEXPECTED_OPEN_FORM','Background handoff requires the dedicated PCNX session at Home with no other open pages. Existing pages were preserved.',409);
    const snapshot=await captureSession(context,page,{pages:[]});
    snapshot.session_storage=this.mergeTaskSeed({...this.auth.session?.session_storage,...snapshot.session_storage},page,context);
    let next;
    try{
      next=await this.pw.chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});this.authStats.browser_launches++;
      const ctx=await next.newContext({acceptDownloads:true,storageState:snapshot.storage_state});
      await installSessionStorage(ctx,snapshot.session_storage);ctx.setDefaultTimeout(25000);ctx.setDefaultNavigationTimeout(60000);
      const p=await ctx.newPage();await p.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      const restored=await this.bootstrapTaskSession(p,()=>this.isAuthenticated(p));
      if(!restored.ready)fail('SIGN_IN_REQUIRED','The background session could not be verified. The existing sign-in window was preserved.',409);
      for(const popup of restored.popups)await popup.close();
      if(!await safe()||!await this.isAuthenticated(p)||p.url()!==`${origin}/#/home`||await p.getByRole('button',{name:'Discard',exact:true}).isVisible()||await p.locator('[id^="nxSubmitButton_"]:visible').count())fail('UNEXPECTED_OPEN_FORM','The sign-in session changed during background handoff. Existing pages were preserved.',409);
      // The visible session is closed only after the replacement is authenticated.
      await browser.close();this.browser=next;this.ctx=ctx;this.page=p;this.headless=true;this.taskSeed=null;this.taskAuthInvalid=null;this.authPending=false;
      next.on('disconnected',()=>{if(this.browser===next){this.ctx=null;this.page=null;}});
      this.authStats.background_handoffs=(this.authStats.background_handoffs||0)+1;
      try{await this.saveSession();}catch{}
    }catch(e){if(this.browser!==next)await next?.close().catch(()=>{});this.authStats.background_handoff_failed=(this.authStats.background_handoff_failed||0)+1;throw e;}
  }
  async open({ interactive = true } = {}) {
    if (this.busy) fail('BUSY', 'An export is running. Wait for it to finish.', 409);
    if(this.taskAuthInvalid?.context===this.ctx&&this.taskAuthInvalid.anchor===this.page){
      if(new URL(this.page.url()).origin!==origin||!this.page.url().endsWith('/home')||await this.page.getByRole('button',{name:'Discard',exact:true}).isVisible()||await this.page.locator('[id^="nxSubmitButton_"]:visible').count())fail('UNEXPECTED_OPEN_FORM','Return the dedicated PCNX browser to Home before refreshing authentication. Nothing was discarded.',409);
      await this.page.reload({waitUntil:'domcontentloaded'});this.taskAuthInvalid=null;this.authPending=false;
    }
    if (await this.isAuthenticated()) {
      this.authPending=false;this.authMessage='';this.noteAuth('session_reused');
      if(!interactive)await this.background();
      if (interactive) { await this.page.bringToFront(); try{await this.saveSession();}catch{this.authMessage='Connected. Session checkpoint is unavailable.';} }
      return this.status();
    }
    this.auth ||= await this.prepareAuth();
    if(this.auth.session_error){this.noteAuth('session_restore_failed');this.auth.session_error=false;}
    const headless = !interactive && this.auth.cfg.headless !== false;
    let transfer=null;
    if (this.page && !this.page.isClosed()) {
      if(!interactive&&this.authPending)return this.status();
      if(interactive&&this.headless){
        // A headless MFA prompt needs a visible browser. Keep transient state
        // in memory; never replace the last verified cache with a failed login.
        transfer=await captureSession(this.ctx,this.page).catch(()=>null);await this.close();this.authPending=false;
      }else{if(interactive)await this.page.bringToFront();await this.signIn();return this.status();}
    }
    if(this.browser)await this.close();
    this.authMessage='';
    if (!this.pw) {
      const req = createRequire(import.meta.url);
      try { this.pw = req('playwright'); }
      catch { this.pw = req(path.join(process.env.PCNX_NODE_MODULES || '', 'playwright')); }
    }
    // A dedicated session; any saved login/session is protected by Windows DPAPI.
    this.headless = headless;
    this.browser = await this.pw.chromium.launch({ channel: 'chrome', headless, chromiumSandbox: true });
    this.authStats.browser_launches++;
    let restored=sessionState(transfer||this.auth.session);
    try{this.ctx=await this.browser.newContext({acceptDownloads:true,...(restored?{storageState:restored.storage_state}:{})});}
    catch(e){if(!restored)throw e;this.noteAuth('session_restore_failed');restored=null;this.auth.session=null;this.ctx=await this.browser.newContext({acceptDownloads:true});}
    if(restored)await installSessionStorage(this.ctx,restored.session_storage);
    this.ctx.setDefaultTimeout(25000);
    this.ctx.setDefaultNavigationTimeout(60000);
    this.page = await this.ctx.newPage();
    const browser=this.browser;
    browser.on('disconnected', () => { if(this.browser===browser){this.ctx = null; this.page = null;} });
    await this.page.goto(`${origin}/#/home`, {waitUntil:'domcontentloaded'});
    if(restored&&await this.isAuthenticated()){this.noteAuth('session_restored');this.authPending=false;try{await this.saveSession();}catch{this.authMessage='Connected. Session checkpoint is unavailable.';}return this.status();}
    const fallbacks=this.authStats.credential_fallback;await this.signIn();
    if(restored&&this.authStats.credential_fallback===fallbacks&&await this.isAuthenticated())this.noteAuth('session_restored');
    return this.status();
  }
  async status() {
    const auto_sign_in = await this.canAutoSignIn();
    if (!this.page || this.page.isClosed()) return { state: 'closed', auto_sign_in,auth_session:{...this.authStats,last_outcome:this.authOutcome||null,mfa_pending:!!this.authPending,last_task:this.taskAuthDiagnostics||null}, message: auto_sign_in ? 'Saved login configured. Run a report or click Connect PCNX.' : 'Open PCNX and sign in to start.' };
    const signed = new URL(this.page.url()).origin===origin&&await this.page.getByRole('button', { name: 'Logout', exact: true }).isVisible().catch(() => false);
    const invalid=this.taskAuthInvalid?.context===this.ctx&&this.taskAuthInvalid.anchor===this.page;
    const divi = !invalid&&signed && await this.page.locator('body').innerText().then(t => /AVPM\s*\|\s*DIVI\s*\|/.test(t)).catch(() => false);
    const session_surface={browser_visible:!this.headless,at_home:signed&&this.page.url().endsWith('/home'),discard_visible:await this.page.getByRole('button',{name:'Discard',exact:true}).isVisible().catch(()=>false)};
    return { state: this.busy ? 'running' : divi ? 'ready' : signed&&!invalid ? 'wrong_provider' : 'sign_in_required', auto_sign_in,session_surface,auth_session:{...this.authStats,last_outcome:this.authOutcome||null,mfa_pending:!!this.authPending,last_task:this.taskAuthDiagnostics||null},
      message: this.busy ? 'Export in progress.' : divi ? 'Signed in to Divine Healthcare.' : signed&&!invalid ? 'Select the Divine Healthcare system before exporting.' : this.authMessage || (auto_sign_in ? 'Saved login configured. Click Connect PCNX to sign in automatically.' : 'Complete the normal PCNX sign-in in the separate Chrome window.') };
  }
  async guardReportForm() {
    const p = this.page;
    if (!p || p.isClosed() || new URL(p.url()).origin !== origin) return;
    const discard = await p.getByRole('button', { name: 'Discard', exact: true }).isVisible();
    if (p.url().endsWith('/home') && !discard) return;
    if(!discard&&await p.locator('[id^="nxSubmitButton_"]:visible').count()===0&&await p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible())return;
    const known = p.locator(reports.map(s => `[id="nxSubmitButton_${s.form_id}"]:visible`).join(','));
    if (await known.count() !== 1 || await p.locator('[id^="nxSubmitButton_"]:visible').count() !== 1) fail('UNEXPECTED_OPEN_FORM', 'Report access stopped: an existing form or chart is open. Nothing was discarded. Return the dedicated PCNX window to Home.', 409);
  }
  async reportReviewResolved(){
    const p=this.page;
    let timer;try{return await Promise.race([(async()=>!!p&&!p.isClosed()&&p.url()===`${origin}/#/home`&&await p.locator('[role="dialog"]:visible,[role="alertdialog"]:visible,[id^="nxSubmitButton_"]:visible').count()===0&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await this.isAuthenticated(p))(),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),500);})]);}catch{return false;}finally{clearTimeout(timer);}
  }
  async reportReviewStatus(){
    const [surface,home_verified]=await Promise.all([reportSurface(this.page),this.reportReviewResolved()]);
    return {...surface,home_verified};
  }
  async run(input, id, update) {
    let clock=Date.now();const mark=(key,message)=>{const now=Date.now();update(message,{[key]:Math.max(0,now-clock)});clock=now;};
    const v = validate(input);
    const spec = reportById(v.report);
    if (this.busy) fail('BUSY', 'An export is already running.', 409);
    await this.guardReportForm();
    if ((await this.status()).state!=='ready'&&await this.canConnect()) { update('Connecting to PCNX in the background'); await this.open({ interactive: false }); }
    if ((await this.status()).state !== 'ready') fail('SIGN_IN_REQUIRED', this.headless ? 'PCNX requires sign-in attention. Run Connect-PCNX.ps1, complete any verification, then retry the export.' : this.authMessage || 'Open PCNX and sign in to Divine Healthcare first.', 409);
    await this.guardReportForm();
    const task = await this.acquireReportPage(spec);
    this.busy = true;
    const p = task.page;
    let viewer, download, result, primary,interruptedStage,confirmationReason,preserveSurface=false,stage='report_setup';
    const confirmation=reportDateConfirmation({runner:this,page:p,spec,request:v,origin,dateText,provider,review:reason=>{
      preserveSurface=true;interruptedStage??=stage;confirmationReason??=reason;stage='report_date_confirmation';
      return new ReportError('REPORT_DATE_REVIEW_REQUIRED','The report date confirmation requires review in the dedicated PCNX window. No dates were changed and no unverified warning was accepted.',409);
    }});
    try {
      stage='report_search';
      mark('report_connect_ms','Opening report filters');
      const process = p.locator(`[id="nxSubmitButton_${spec.form_id}"]`);
      if (!(await process.isVisible())) {
        const discard = p.getByRole('button', { name: 'Discard', exact: true });
        if (await discard.isVisible()) { await this.guardReportForm(); await discard.click(); await p.waitForURL(`${origin}/#/home`); }
        if (!p.url().endsWith('/home')) fail('FORM_OPEN', 'Return the dedicated PCNX window to its home screen before exporting.', 409);
        await findReport(this,p,spec);
      }
      await process.waitFor({ state: 'visible', timeout: 60000 });
      stage='report_filters';
      update('Selecting Divine Healthcare');
      await p.getByRole('button', { name: `${spec.provider} Clear`, exact: true }).click();
      await p.getByRole('option', { name: provider, exact: true }).click();
      if (spec.program) await p.getByRole('option', { name: programs[0], exact: true }).waitFor({ state: 'visible' });
      update('Setting report dates');
      if (spec.patient) await p.getByRole('textbox', { name: spec.patient, exact: true }).fill('');
      for (const field of spec.clear || []) await p.getByRole('button', { name: `${field} Clear`, exact: true }).click();
      const choices = [...(spec.choices || []), ...(spec.date_bases ? [['Date Selector', spec.date_bases[v.date_basis]]] : [])];
      for (const [label, value] of choices) {
        const dd = p.locator('.p-dropdown').filter({ has: p.getByRole('combobox', { name: label, exact: true, includeHidden: true }) });
        await dd.getByRole('button', { name: 'dropdown trigger', exact: true }).click();
        await p.getByRole('option', { name: value, exact: true }).click();
        if ((await dd.locator('.p-dropdown-label').innerText()).trim() !== value) fail('FILTER_MISMATCH', `PCNX did not retain ${label}.`, 502);
      }
      const dates={confirmation,dateText,mismatch:()=>fail('FILTER_MISMATCH','PCNX did not retain the requested dates and date basis.',502)};
      await enterReportDates(p,spec,v,dates);
      if (spec.program) await p.getByRole('button', { name: `${spec.program} Clear`, exact: true }).click();
      update('Selecting programs');
      const all = v.programs[0] === 'ALL';
      if (spec.program && all && !spec.all_blank) await p.getByRole('button', { name: `${spec.program} All`, exact: true }).click();
      else if (spec.program && !all) for (const name of v.programs) await p.getByRole('option', { name, exact: true }).click();
      if(confirmation.eligible)await confirmation.check();
      await verifyReportDates(p,spec,v,dates);
      const opts = await p.getByRole('option').evaluateAll(es => es.map(e => ({ name: e.textContent.trim(), selected: e.classList.contains('ui-state-highlight') })));
      const live = opts.filter(x => x.name.startsWith('DIVI ')).map(x => x.name);
      const picked = opts.filter(x => x.selected).map(x => x.name);
      if ((spec.program && !live.length) || !selectedMatches(picked, spec.program && !(all && spec.all_blank) ? [provider, ...(all ? live : v.programs)] : [provider]))
        fail('FILTER_MISMATCH', 'The selected provider/programs could not be verified. Nothing was exported.', 502);
      mark('report_filters_ms','Running PCNX report');
      const popupDeadline=Date.now()+180000;
      const popup = p.waitForEvent('popup', { timeout: 180000 });
      popup.catch(() => {});
      stage='process_click';
      await confirmation.perform(()=>process.click());
      stage='wait_report_popup';
      viewer = await waitReportPopup(popup,confirmation,{deadline:popupDeadline});
      stage='wait_report_viewer';
      update('Waiting for PCNX report viewer');
      await viewer.waitForURL('https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?**', { timeout: 180000, waitUntil: 'domcontentloaded' });
      update('Waiting for report export controls');
      const frame = viewer.frameLocator('#Viewer');
      stage='wait_export_controls';
      await frame.getByRole('button', { name: 'Export', exact: true }).waitFor({ state: 'visible', timeout: spec.history ? 600000 : 180000 });
      // Inspect only the report header/empty-result marker; do not log patient records.
      const content = frame.frameLocator('iframe[id$="_iframe"]:visible');
      update('Verifying report date header');
      stage='verify_report_header';
      let empty = false;
      if (!spec.history || v.format === 'xlsx') {
      const heading = content.getByText(spec.id === 'financial-eligibility-change' ? /Changes\s+for\s+/i : spec.id === 'census' ? /Provider\s+Site\s+Admission\s+Dates\s*:/i : ['discharge-reason','county-aid-code','diagnosis-history'].includes(spec.id) ? /Parameters\s+Selected\s*:/i : /Date\s*Range\s*:/i).first();
      await heading.waitFor({ state: 'visible', timeout: 30000 });
      const header = await (['discharge-reason','county-aid-code','diagnosis-history'].includes(spec.id) ? heading.locator('..') : heading).innerText();
      empty = await content.getByText('No Data Found for Selected Parameters', { exact: true }).count() > 0;
      if (!headerMatches(header, v)) {
        console.error(JSON.stringify({ event: 'date_header_mismatch', dates: header.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || [], characters: header.length }));
        fail('REPORT_MISMATCH', 'The report header did not confirm the requested date range and basis.', 502);
      }
      }
      mark('report_render_ms','Opening report export options');
      stage='report_export_options';
      await openExportDialog(frame);
      update(`Configuring ${v.format.toUpperCase()} export`);
      await frame.locator('#FormatOptions').selectOption({ label: v.format === 'csv' ? 'Separated Values (CSV)' : 'Microsoft Excel Record (XLSX)' });
      if (v.format === 'csv') {
        await frame.locator('#Delimiter').fill('"');
        await frame.locator('#Separator').fill(',');
        await frame.getByRole('radio', { name: 'Isolate Page/Report Sections', exact: true }).check();
        await frame.getByRole('radio', { name: 'Isolate Group Sections', exact: true }).check();
        await frame.getByRole('checkbox', { name: 'Preserve Date Formatting', exact: true }).check();
        await frame.getByRole('checkbox', { name: 'Preserve Number Formatting', exact: true }).uncheck();
      } else {
        await frame.getByRole('checkbox', { name: 'Export object formatting', exact: true }).waitFor({ state: 'visible' });
        await frame.getByRole('combobox').nth(1).selectOption({ label: 'Page Header' });
        for (const name of ['Export object formatting', 'Maintain relative object position', 'Maintain column alignment'])
          await frame.getByRole('checkbox', { name, exact: true }).check();
      }
      download = watchDownload(this.ctx, spec.id === 'census' || spec.history ? 600000 : 120000, viewer);
      mark('report_export_options_ms','Waiting for the report download');
      await frame.getByRole('button', { name: 'Ok', exact: true }).click();
      stage='wait_report_download';
      const dl = await download.promise;
      update('Receiving report file');
      if (await dl.failure()) fail('DOWNLOAD_FAILED', 'PCNX or Chrome blocked the download. Check the report window.', 502);
      await mkdir(this.dir, { recursive: true });
      const name = `${v.report}${v.date_basis ? `_${v.date_basis}` : ''}_${v.start_date}_${v.end_date}_${id}.${v.format}`;
      const file = path.join(this.dir, name);
      await dl.saveAs(`${file}.partial`);
      mark('report_download_ms','Validating downloaded report');
      stage='validate_report';
      const {bytes,csv} = await readExport(`${file}.partial`, v.format, spec);
      await rename(`${file}.partial`, file);
      if (spec.history && csv && !headerMatches(csv.rows.slice(0,csv.header < 0 ? undefined : csv.header).flat().join(' '),v)) fail('REPORT_MISMATCH','Source CSV parameters did not confirm the requested dates and basis.',502);
      const field = spec.id === 'medication-history' ? 'Medication Review Date' : spec.id === 'diagnosis-history' ? (v.date_basis === 'diagnosis-date' ? 'Diagnosis Date' : 'Dx Form Submission Date') : spec.id === 'financial-eligibility-change' ? 'Date of Change' : spec.id === 'county-aid-code' ? '271 Posted Date' : spec.id === 'census' ? 'Site Admission Date' : spec.id === 'discharge-reason' ? 'Date of Discharge' : spec.id === 'authorization-status' ? ({ 'authorization-end': 'End Date', 'authorization-start': 'Begin Date' })[v.date_basis] : 'Date of Service';
      const scope = csv ? dateScope(csv, field, v) : null;
      const warnings = scope && (scope.before_start || scope.after_end || scope.missing_or_unreadable || scope.unavailable) ? ['PCNX returned dates outside the requested range or dates that could not be checked. All source records are preserved; review date_scope before reconciliation.'] : [];
      result = { name, bytes, empty: csv ? csv.empty : empty, ...(csv ? { records: csv.records, header_row: csv.header < 0 ? null : csv.header + 1, charset: csv.charset, ...(spec.status ? { source_batch_status: csv.source_batch_status, empty_marker: csv.empty_marker } : {}) } : {}), format: v.format, date_basis: spec.date_bases?.[v.date_basis] || spec.date_basis, ...(spec.status ? { batch_status: spec.status } : {}), programs: spec.agency_wide ? ['ALL'] : all ? live : v.programs };
      if (spec.id === 'county-aid-code') warnings.push('Eligibility Period, not request dates or 271 Posted Date, defines coverage. Missing responses do not establish ineligibility.');
      if (spec.id === 'financial-eligibility-change') warnings.push('Financial eligibility audit entries include previous values and open-ended setup dates. They do not independently establish monthly Medi-Cal eligibility.');
      if (spec.history) {
        warnings.push(spec.purpose);
        if (spec.id === 'medication-history') warnings.push('PCNX and the guide label only Begin/End Date; the underlying medication date basis is unconfirmed. Empty history does not establish absence of medication treatment. Symptoms apply to all drugs on a form.');
        if (csv?.omitted_fields?.length) warnings.push('Crystal CSV omits Diagnosing Practitioner. It is null, not shifted into Submitted By; original source bytes are retained.');
        Object.assign(result,{source_layout:csv?.source_layout,omitted_fields:csv?.omitted_fields});
      }
      Object.assign(result, { date_scope: scope, warnings });
      if (spec.all_blank && all) Object.assign(result,{programs:['ALL'],available_programs:live,program_selection:'Blank program filter: all provider data (SAPC guide p32)'});
      await writeFile(`${file}.json`, JSON.stringify({ ...v, ...result, provider, generated_at: new Date().toISOString(), source: spec.form, purpose: spec.purpose }, null, 2));
      mark('report_validate_ms','Report validated; returning to Home');
      return result;
    } catch (e) {
      primary={primary_stage:stage,interrupted_stage:interruptedStage,confirmation_reason:confirmationReason,primary_code:reportCode(e instanceof ReportError?e.code:e.name==='TimeoutError'?'PCNX_TIMEOUT':'PCNX_ERROR')};
      // Snapshot before cleanup can close a popup or change the owned page.
      if(e.name==='TimeoutError'||e.code==='REPORT_DATE_REVIEW_REQUIRED'){
        let ownedPopupCount;try{ownedPopupCount=task.ownedPopupCount?.();}catch{}
        primary.surface=await reportSurface(p,{ownedPopupCount});
      }
      if (e instanceof ReportError) {e.report_failure=reportFailure(primary);throw e;}
      if (e.name === 'TimeoutError') {
        const source = String(e.stack || '').match(/report\.mjs:(\d+):(\d+)/)?.[0];
        console.error(JSON.stringify({event:'pcnx_timeout',source,download:e.download_diagnostics,report_failure:reportFailure(primary)}));
        throw Object.assign(new ReportError('PCNX_TIMEOUT', 'PCNX did not finish a step in time. Check the dedicated browser for a sign-in prompt, report error, or blocked download.', 502),{report_failure:reportFailure(primary)});
      }
      const source = String(e.stack || '').split('\n').find(line => /report\.mjs:\d+:\d+/.test(line))?.match(/report\.mjs:(\d+):(\d+)/)?.[0];
      const kind = /strict mode violation/i.test(e.message) ? 'ambiguous_control' : /detached/i.test(e.message) ? 'detached_frame' : /closed/i.test(e.message) ? 'closed_page' : 'other';
      console.error(JSON.stringify({ event: 'export_error', type: e.name || 'Error', kind, source }));
      throw Object.assign(new ReportError('PCNX_ERROR', 'The PCNX export stopped. Check the dedicated browser before trying again.', 502),{report_failure:reportFailure(primary)});
    } finally {
      download?.dispose();
      confirmation.dispose();
      // Keep the authenticated tab and context; restore Home after success or failure.
      let cleanup;
      try{if(!preserveSurface)await viewer?.close();}catch{cleanup=new ReportError('REPORT_CLEANUP_FAILED','The owned report viewer could not close cleanly.',502);}
      try{await task.release({preserveSurface});}catch(e){cleanup=e;}finally{this.busy=false;}
      if(cleanup){
        if(result)result.cleanup_warning='The verified report was saved, but PCNX could not finish returning Home. The browser was kept open for review.';
        else {cleanup.report_failure=reportFailure({...primary,...(!primary?{primary_code:reportCode(cleanup.code),primary_stage:'report_cleanup'}:{}),cleanup_code:reportCode(cleanup.code)});throw cleanup;}
      }
      if(result&&!cleanup)mark('report_cleanup_ms','Report saved; PCNX returned to Home');
    }
  }
  async close() { const browser=this.browser,context=this.ctx,page=this.page,auth=this.auth;if(auth?.cfg.reuse_session&&context&&page)try{await this.saveSession({page,context,auth});}catch{}await browser?.close();if(this.browser===browser){this.browser=null;this.ctx=null;this.page=null;this.taskSeed=null;} }
}
