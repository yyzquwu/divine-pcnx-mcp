// Bug property for Home-blocker evidence in the harmless-close classifier and the retained-window Home proof
// (B-HIST-016). The REAL pageKind / autoClose run on fake pages whose in-page probe answer is chosen by the test; the
// REAL Runner.workerTeardownHome runs on prop-workers-support's ProbeWorld. A real-Chrome reproduction is in
// prop-workers-browser.test.mjs. Synthetic only.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {pageKind,autoClose,classifyWorker,homeClean,homeFormCounts,HOME_BLOCKER_FORMS,HOME_BLOCKER_SWITCHES} from './harmless-close.mjs';
import {origin,dateText} from './report.mjs';
import {reports,reportById} from './catalog.mjs';
import {futureDateWarningShape} from './report-date-confirmation.mjs';
import {makePool,patchProbes,retain,personHome,HOME} from './prop-workers-support.mjs';

let restore;
before(()=>{restore=patchProbes({realTeardown:true});});
after(()=>restore?.());

// The value-free probe answer of a clean Home (harmless-close.mjs:20-45), plus the blockers under test.
const HOME_PROBE={secret:0,login:false,dialogs:0,submits:[],discard:false,logout:true,divine:true,editable_values:0,savers:false};
const page=({url,probe,blank=true})=>{const p={closed:false,isClosed:()=>p.closed,url:()=>url,evaluate:async fn=>fn.name==='probe'?{...probe,hash:new URL(url).hash}:blank,opener:async()=>null,
  getByRole:()=>({count:async()=>0,inputValue:async()=>''}),locator:()=>({count:async()=>0,evaluateAll:async()=>false})};return p;};
// A document job's worker: its anchor at Home (with the given probe) and a blank popup the connector created.
function worker(probe){
  const anchor=page({url:HOME,probe}),popup=page({url:'about:blank'});let closes=0;
  const ctx={pages:()=>[anchor,popup].filter(p=>!p.closed)};
  const r={ctx,page:anchor,ownedPages:new Set([anchor,popup]),createdPages:new Set([popup]),
    close:async({context})=>{assert.equal(context,ctx);closes++;anchor.closed=popup.closed=true;r.ctx=null;r.page=null;}};
  return {r,anchor,closes:()=>closes};
}
const JOB={filters:{report:'patient-documents',action:'index',patid:'000999'}};
const HOME_PROBE_HASHED={...HOME_PROBE,hash:'#/home'};
const blocker=fc.record({editable_values:fc.integer({min:0,max:3}),savers:fc.boolean()}).filter(b=>b.editable_values>0||b.savers);

test('B-HIST-016 | OPEN DEFECT | a Home page holding a value a person entered or a save-type control is never clean Home, so a window showing it is never auto-closed',{todo:'DEFECT-WORKERS-07'},async()=>{
  await fc.assert(fc.asyncProperty(blocker,async b=>{
    const probe={...HOME_PROBE,...b};
    assert.notEqual(await pageKind(page({url:HOME,probe}),{anchor:true,job:JOB}),'home_clean',JSON.stringify(b));
    const w=worker(probe);
    const res=await autoClose(w.r,{job:JOB,owner:{reportReviewResolved:async()=>true}});
    assert.equal(res.closed,false,JSON.stringify(b));assert.equal(w.closes(),0);
  }),{examples:[[{editable_values:1,savers:false}]]});
});
test('DEFECT-WORKERS-07 pin | current behaviour: pageKind ignores entered values and save-type controls on Home, so a window whose Home holds typed text plus a blank popup is auto-closed',async()=>{
  for(const b of [{editable_values:1,savers:false},{editable_values:0,savers:true}]){
    const probe={...HOME_PROBE,...b};
    assert.equal(await pageKind(page({url:HOME,probe}),{anchor:true,job:JOB}),'home_clean');
    const w=worker(probe);
    const res=await autoClose(w.r,{job:JOB,owner:{reportReviewResolved:async()=>true}});
    assert.deepEqual(res,{closed:true,verified:true,rule:'blank_popup'});assert.equal(w.closes(),1);
  }
});
test('DEFECT-WORKERS-07 pin | current behaviour: the retained-window Home proof (real workerTeardownHome + final fence) never looks at entered values, frames or editable regions, so a window at Home with typed text is closed by out-resolution',async()=>{
  const {world,w}=makePool({limit:2});
  const {key,r}=await retain(w,'h');personHome(r);r.page.typed=true;
  w.markOut(key,{since:new Date().toISOString()});
  assert.equal(await w.resolveOuts(),1);assert.equal(w.held.has(key),false);
  // Every selector the real proof read (the fence's in-page check reads dialogs, Process ids, Logout, Discard, banner).
  const read=[...world.selectors];
  assert.ok(read.length>=3,JSON.stringify(read));
  for(const s of read)assert.ok(!/contenteditable|textarea|iframe|frame|input:not|\binput\b(?!\[type="password"\]|\[autocomplete)/.test(s.replace(/input\[type="password"\]|input\[autocomplete="one-time-code"\]/g,'')),s);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Dec 3 2026 (DEFECT-WORKERS-07): the stricter clean Home is built behind HOME_BLOCKER_SWITCHES, all off. GUARD: with every switch
// off, the new pageKind / classifyWorker / autoClose decide exactly as the frozen copies of the 571c1b8 functions below, and make
// the same page reads in the same order, over generated page states (every URL kind, probe answers, form counts, dates, dialogs,
// openers, jobs, errors, owned/unowned pages). The frozen copies are verbatim apart from their names.
function probe(){
  const visible=e=>!!e&&!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none';
  const q=s=>[...document.querySelectorAll(s)].filter(visible);
  const name=e=>(e.innerText||e.value||e.getAttribute('aria-label')||'').replace(/\s+/g,' ').trim();
  const buttons=q('button,[role="button"],input[type="button"],input[type="submit"]');
  const label=e=>(e.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.innerText||e.value||'').replace(/\s+/g,' ').trim();
  const editable=[...document.querySelectorAll('input:not([type=hidden]):not([readonly]),textarea:not([readonly]),[contenteditable]:not([contenteditable="false"])')].filter(e=>{
    if(e.getAttribute('aria-label')==='What can I help you find?')return false;
    const type=(e.getAttribute('type')||'').toLowerCase();if(['button','submit','reset','image'].includes(type))return false;
    if(['checkbox','radio'].includes(type))return e.checked;
    return e.isContentEditable&&e.tagName!=='INPUT'&&e.tagName!=='TEXTAREA'?!!e.textContent.trim():!!String(e.value??'').trim();
  }).length;
  return {
    editable_values:editable,
    savers:buttons.some(b=>/^(save|submit|sign|finali[sz]e|process|discard)\b/i.test(label(b))),
    logout:buttons.some(b=>!b.closest('[aria-hidden="true"],[inert]')&&label(b)==='Logout'),
    divine:/AVPM\s*\|\s*DIVI\s*\|/.test(document.body?.innerText||''),
    dialogs:q('[role="dialog"],[role="alertdialog"],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show').length+document.querySelectorAll('dialog[open]').length,
    submits:q('[id^="nxSubmitButton_"]').map(e=>e.id),
    discard:buttons.some(b=>name(b)==='Discard'),
    secret:q('input[type="password"],input[autocomplete="one-time-code"]').length,
    login:buttons.some(b=>name(b)==='Login with Enterprise Credentials')||q('#app-login-niam-unlock-button,#app-login-niam-login-button').length>0,
    hash:location.hash
  };
}
const F_VIEWER_URL=/^https:\/\/lasapcnx\.netsmartcloud\.com\/AvatarNX-ReportViewer\/View\.aspx(?:\?|$)/;
const F_ALLOWED=new Set(['own_report_form','own_report_date_warning','own_report_viewer','blank_popup','own_chart_view','home_clean']);
const F_DOC_ACTIONS=new Set(['lookup','index','document','documents','profile','loc','chart','printout','discover']);
async function frozenBlank(p){return p.evaluate(()=>!document.body||!document.body.innerText.trim()&&!document.querySelector('input,textarea,select,button,iframe,[role="dialog"],[role="alertdialog"],dialog[open]'));}
async function frozenFormDates(p,spec,f){
  let all=true;
  for(const [name,value] of [[spec.start,f.start_date],[spec.end,f.end_date]]){
    if(!name||typeof value!=='string')return 'other';
    const box=p.getByRole('textbox',{name,exact:true,includeHidden:true});
    if(await box.count()!==1)return 'other';
    const v=await box.inputValue({timeout:500});
    if(v!==''&&v!==dateText(value))return 'other';
    if(v==='')all=false;
  }
  return all?'requested':'blank';
}
async function frozenPageKind(p,{anchor,task=false,job,error}){
  if(p.isClosed())return 'unknown';
  const f=job?.filters||{},spec=reportById(f.report),docs=f.report==='patient-documents'&&F_DOC_ACTIONS.has(f.action),printout=docs&&f.action==='printout';
  const url=p.url();
  if(!anchor&&url==='about:blank')return await frozenBlank(p)?'blank_popup':'unknown';
  if(!anchor&&F_VIEWER_URL.test(url))return (spec||printout)&&await p.evaluate(probe).then(s=>!s.dialogs&&!s.secret&&!s.login)?'own_report_viewer':'unknown';
  let u;try{u=new URL(url);}catch{return 'unknown';}
  if(u.origin!==origin)return 'unknown';
  const s=await p.evaluate(probe);
  if(s.secret||s.login)return 'unknown';
  if(s.hash==='#/home'&&!s.dialogs&&!s.submits.length&&!s.discard&&s.logout&&s.divine)return 'home_clean';
  if(anchor&&spec&&s.submits.length===1&&s.submits[0]===`nxSubmitButton_${spec.form_id}`){
    const dates=await frozenFormDates(p,spec,f);
    if(dates==='other')return 'unknown';
    if(!s.dialogs)return 'own_report_form';
    if(error?.code==='REPORT_DATE_REVIEW_REQUIRED'&&dates==='requested'&&await futureDateWarningShape(p))return 'own_report_date_warning';
    return 'unknown';
  }
  if(docs&&task&&!anchor&&!s.dialogs&&!s.submits.length&&!s.discard&&!s.editable_values&&!s.savers&&!/^#\/(?:home|login)(?:[/?]|$)/.test(s.hash)&&!await p.opener().catch(()=>true))return 'own_chart_view';
  return 'unknown';
}
const frozenBounded=(promise,ms)=>{let timer;return Promise.race([promise.catch(()=>null),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),ms);})]).finally(()=>clearTimeout(timer));};
async function frozenClassifyWorker(r,{job,error,budgetMs=4000}={}){
  try{
    const ctx=r?.ctx,anchor=r?.page,owned=r?.ownedPages;
    if(!ctx||!anchor||anchor.isClosed()||typeof ctx.pages!=='function')return {harmless:false,reason:'no_window'};
    const pages=ctx.pages();
    if(!Array.isArray(pages)||!pages.includes(anchor)||!owned)return {harmless:false,reason:'provenance'};
    for(let depth=0;depth<8;depth++){let added=false;for(const q of pages){if(owned.has(q)||q.isClosed())continue;const parent=await Promise.resolve().then(()=>q.opener()).catch(()=>null);if(parent&&owned.has(parent)){owned.add(q);added=true;}}if(!added)break;}
    if(pages.some(p=>!owned.has(p)))return {harmless:false,reason:'provenance'};
    const created=r.createdPages instanceof Set?r.createdPages:new Set();
    const kinds=await frozenBounded(Promise.all(pages.map(p=>frozenPageKind(p,{anchor:p===anchor,task:p!==anchor&&created.has(p),job,error}))),budgetMs);
    if(!kinds)return {harmless:false,reason:'timed_out'};
    const rules=[...new Set(kinds.filter(k=>k!=='home_clean'))].sort();
    if(kinds.some(k=>!F_ALLOWED.has(k)))return {harmless:false,reason:'not_on_list',kinds,pages};
    if(!rules.length)return {harmless:false,reason:'clean_home',kinds,pages};
    return {harmless:true,kinds,pages,rule:rules.join('+')};
  }catch{return {harmless:false,reason:'unreadable'};}
}
async function frozenAutoClose(r,{job,error,owner,budgetMs}={}){
  const ctx=r?.ctx,anchor=r?.page;
  const c=await frozenClassifyWorker(r,{job,error,budgetMs});
  if(!c.harmless)return {closed:false,reason:c.reason};
  try{
    const now=ctx.pages();
    if(r.ctx!==ctx||r.page!==anchor||now.length!==c.pages.length||now.some(p=>!c.pages.includes(p)||p.isClosed()))return {closed:false,reason:'changed'};
  }catch{return {closed:false,reason:'changed'};}
  try{await r.close({context:ctx});}catch{return {closed:false,reason:'close_failed'};}
  const gone=r.ctx===null&&c.pages.every(p=>p.isClosed());
  let home=false;if(gone)try{home=await owner?.reportReviewResolved?.()===true;}catch{}
  return {closed:true,verified:gone&&home,rule:c.rule};
}

// Generated page states. Every read the classifier can make is answered from the state and logged by name, in order.
const SPECS=reports.filter(x=>x.form_id&&x.start&&x.end).slice(0,2);
const STARTS=new Set(SPECS.map(x=>x.start));
const RANGE={start_date:'2026-11-01',end_date:'2026-11-30'};
const JOBS=[undefined,{filters:{report:SPECS[0].id,...RANGE}},{filters:{report:SPECS[1].id,...RANGE}},{filters:{report:SPECS[0].id,start_date:'2026-11-01'}},
  {filters:{report:'patient-documents',action:'index',patid:'000999'}},{filters:{report:'patient-documents',action:'printout',patid:'000999'}},{filters:{report:'patient-documents',action:'sage_lookup'}}];
const ERRORS=[undefined,{code:'REPORT_DATE_REVIEW_REQUIRED'},{code:'PCNX_TIMEOUT'}];
const URLS=[HOME,`${origin}/#/home?tab=1`,`${origin}/#/form/report`,`${origin}/#/chart/000999`,'about:blank','https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?r=1','https://example.test/#/home','not a url'];
const homeLike=fc.record({hash:fc.constant('#/home'),dialogs:fc.constantFrom(0,0,0,1),submits:fc.constantFrom([],[],[],[`nxSubmitButton_${SPECS[0].form_id}`]),discard:fc.constantFrom(false,false,true),
  logout:fc.constantFrom(true,true,false),divine:fc.constantFrom(true,true,false),secret:fc.constantFrom(0,0,1),login:fc.constantFrom(false,false,true),editable_values:fc.nat(2),savers:fc.boolean()});
const anyProbe=fc.record({hash:fc.constantFrom('#/home','#/home/','#/home?x=1','#/login','#/form/report','#/chart/1',''),dialogs:fc.nat(2),
  submits:fc.constantFrom([],[`nxSubmitButton_${SPECS[0].form_id}`],[`nxSubmitButton_${SPECS[1].form_id}`],['nxSubmitButton_USER_Other','nxSubmitButton_USER_Two']),
  discard:fc.boolean(),logout:fc.boolean(),divine:fc.boolean(),secret:fc.nat(1),login:fc.boolean(),editable_values:fc.nat(2),savers:fc.boolean()});
const formsArb=fc.oneof({arbitrary:fc.record({typed_text:fc.nat(3),save_control:fc.nat(3),frame:fc.nat(3)}),weight:4},
  {arbitrary:fc.constantFrom(null,true,'none',{typed_text:-1,save_control:0,frame:0},{typed_text:1},'throw'),weight:1});
const dateArb=fc.constantFrom('','11/01/2026','11/30/2026','01/01/2020');
// A clean Home answer (today's home_clean evidence) and pages biased toward it, so the cases that matter are generated often.
const cleanProbe=fc.record({hash:fc.constant('#/home'),dialogs:fc.constant(0),submits:fc.constant([]),discard:fc.constant(false),logout:fc.constant(true),divine:fc.constant(true),
  secret:fc.constant(0),login:fc.constant(false),editable_values:fc.nat(2),savers:fc.boolean()});
const pageState=fc.record({url:fc.oneof({arbitrary:fc.constant(HOME),weight:3},{arbitrary:fc.constantFrom(...URLS),weight:2}),closed:fc.constantFrom(false,false,false,false,true),
  probe:fc.oneof({arbitrary:cleanProbe,weight:3},{arbitrary:homeLike,weight:3},{arbitrary:anyProbe,weight:2}),
  probeThrows:fc.constantFrom(false,false,false,false,false,false,true),forms:formsArb,blank:fc.boolean(),opener:fc.constantFrom('none','none','owned','throws'),
  boxes:fc.constantFrom(1,1,1,0,2),dates:fc.tuple(dateArb,dateArb),dlg:fc.nat(1),shape:fc.boolean()});
function statePage(st,log){
  const p={st,closed:st.closed,isClosed:()=>p.closed,url:()=>st.url,
    evaluate:async fn=>{log.push(`evaluate:${fn.name}`);
      if(fn.name==='probe'){if(st.probeThrows)throw new Error('synthetic: target closed');return {...st.probe,submits:[...st.probe.submits]};}
      if(fn.name==='homeFormsInPage'){if(st.forms==='throw')throw new Error('synthetic: target closed');return st.forms&&typeof st.forms==='object'?{...st.forms}:st.forms;}
      return st.blank;},
    opener:async()=>{log.push('opener');if(st.opener==='throws')throw new Error('synthetic');return st.opener==='owned'?{}:null;},
    getByRole:(role,{name}={})=>({count:async()=>{log.push(`count:${role}:${name}`);return st.boxes;},inputValue:async()=>{log.push(`value:${name}`);return st.dates[STARTS.has(name)?0:1];}}),
    locator:sel=>({count:async()=>{log.push(`locator:${sel}`);return st.dlg;},evaluateAll:async()=>{log.push('evaluateAll');return st.shape;}})};
  return p;
}
// Dec 5 2026: with no form switched on the observer is called when its (never awaited) count read settles.
const settle=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));};
const outcome=async f=>{try{return {value:await f()};}catch(e){return {error:String(e?.message??e)};}};
const ctxArb=fc.record({job:fc.constantFrom(...JOBS),error:fc.constantFrom(...ERRORS),anchor:fc.boolean(),task:fc.boolean()});

test('DEFECT-WORKERS-07 guard | PROVED-BOUNDED | with every Home-content switch off, pageKind gives the frozen 571c1b8 kind, with the same page reads in the same order, for every generated page state',async()=>{
  assert.deepEqual(HOME_BLOCKER_FORMS,['typed_text','save_control','frame']);
  assert.deepEqual({...HOME_BLOCKER_SWITCHES},{typed_text:false,save_control:false,frame:false});
  let home=0,runs=0,blocked=0;
  await fc.assert(fc.asyncProperty(pageState,ctxArb,async(st,c)=>{
    const oldLog=[],newLog=[],allOff=[],offLog=[];
    const want=await outcome(()=>frozenPageKind(statePage(st,oldLog),c));
    assert.deepEqual(await outcome(()=>pageKind(statePage(st,newLog),c)),want);
    assert.deepEqual(newLog,oldLog);
    // The same with the switches passed explicitly off.
    assert.deepEqual(await outcome(()=>pageKind(statePage(st,offLog),{...c,switches:{typed_text:false,save_control:false,frame:false}})),want);
    assert.deepEqual(offLog,oldLog);
    // An observer changes no verdict (it may add the one count read on a page that passes today's Home evidence).
    const seen=[];
    assert.deepEqual(await outcome(()=>pageKind(statePage(st,allOff),{...c,observe:o=>seen.push(o)})),want);await settle();
    runs++;if(want.value==='home_clean')home++;if(want.value==='unknown'&&st.probe.hash==='#/home')blocked++;
    assert.ok(seen.length<=1);
    for(const o of seen){
      assert.deepEqual(Object.keys(o).sort(),['blocking','home_clean','seen']);assert.deepEqual(o.blocking,[]);assert.equal(o.home_clean,want.value==='home_clean');
      if(o.seen!==null){assert.deepEqual(Object.keys(o.seen),[...HOME_BLOCKER_FORMS]);for(const v of Object.values(o.seen))assert.ok(Number.isSafeInteger(v)&&v>=0);}
    }
  }),{numRuns:3000});
  assert.equal(runs,3000);assert.ok(home>300&&blocked>300,`home_clean ${home}, unknown at #/home ${blocked} of ${runs}`);console.log(`[guard] pageKind runs ${runs}, home_clean ${home}, unknown at #/home ${blocked}`);
});
// Extra pages are mostly the connector's own blank popup (what makes a window harmless), sometimes anything.
const popupState=pageState.map(st=>({...st,url:'about:blank',closed:false,blank:true}));
const workerArb=fc.record({pages:fc.tuple(pageState,fc.array(fc.oneof({arbitrary:popupState,weight:3},{arbitrary:pageState,weight:1}),{maxLength:2})).map(([a,rest])=>[a,...rest]),owned:fc.constantFrom('all','all','all','opener','none'),created:fc.boolean(),
  job:fc.constantFrom(...JOBS),error:fc.constantFrom(...ERRORS),verified:fc.constantFrom(true,true,false,'throws'),closeFails:fc.constantFrom(false,false,false,true)});
function stateWorker(w,log){
  const pages=w.pages.map((st,i)=>{const p=statePage(st,log);p.i=i;return p;});
  const anchor=pages[0],extra=pages.slice(1);let closes=0;
  if(w.owned==='opener')for(const p of extra)p.opener=async()=>{log.push('opener');return anchor;};
  const ctx={pages:()=>pages.filter(p=>!p.closed)};
  const r={ctx,page:anchor,ownedPages:new Set(w.owned==='none'?[anchor]:w.owned==='opener'?[anchor]:pages),createdPages:new Set(w.created?extra:[]),
    close:async({context})=>{log.push('close');closes++;if(w.closeFails)throw new Error('synthetic close failure');assert.equal(context,ctx);for(const p of pages)p.closed=true;r.ctx=null;r.page=null;}};
  const owner={reportReviewResolved:async()=>{log.push('owner');if(w.verified==='throws')throw new Error('synthetic');return w.verified;}};
  return {r,owner,closes:()=>closes};
}
const shown=v=>v&&typeof v==='object'?{...v,...(v.pages?{pages:v.pages.map(p=>p.i)}:{})}:v;
test('DEFECT-WORKERS-07 guard | PROVED-BOUNDED | with every switch off, classifyWorker and autoClose give the frozen 571c1b8 results (reason, kinds, rule, close count, verification) with the same reads, over generated worker windows',async()=>{
  let closed=0,runs=0,reasons={};
  await fc.assert(fc.asyncProperty(workerArb,async w=>{
    const oldLog=[],newLog=[];
    const a=stateWorker(w,oldLog),b=stateWorker(w,newLog);
    const want=await outcome(()=>frozenClassifyWorker(a.r,{job:w.job,error:w.error}));
    assert.deepEqual(shown((await outcome(()=>classifyWorker(b.r,{job:w.job,error:w.error}))).value),shown(want.value));
    assert.deepEqual(newLog,oldLog);
    const oldClose=[],newClose=[];
    const c=stateWorker(w,oldClose),d=stateWorker(w,newClose);
    const wantClose=await frozenAutoClose(c.r,{job:w.job,error:w.error,owner:c.owner});
    assert.deepEqual(await autoClose(d.r,{job:w.job,error:w.error,owner:d.owner}),wantClose);
    assert.deepEqual(newClose,oldClose);assert.equal(d.closes(),c.closes());
    runs++;if(wantClose.closed)closed++;reasons[wantClose.reason??wantClose.rule]=(reasons[wantClose.reason??wantClose.rule]??0)+1;
  }),{numRuns:1500});
  assert.equal(runs,1500);assert.ok(closed>100,`auto-closed windows generated: ${closed}`);console.log(`[guard] autoClose runs ${runs}, closed ${closed}, outcomes ${JSON.stringify(reasons)}`);
});

// Switched on (not the default): the recorded cases are no longer clean Home, an ordinary Home page still is, and each form blocks
// only through its own switch. The in-page count read (homeFormsInPage) is answered by the fake page; its DOM behaviour is shown in
// real Chrome in prop-workers-browser.test.mjs.
const formsPage=({url=HOME,probe:pr=HOME_PROBE,forms,blank=true}={})=>{const p=page({url,probe:pr,blank});const ev=p.evaluate;p.reads=[];
  p.evaluate=async fn=>{p.reads.push(fn.name);if(fn.name==='homeFormsInPage'){if(forms==='throw')throw new Error('synthetic: unreadable');return forms;}return ev(fn);};return p;};
function formsWorker(forms){
  const anchor=formsPage({forms}),popup=formsPage({url:'about:blank'});let closes=0;
  const ctx={pages:()=>[anchor,popup].filter(p=>!p.closed)};
  const r={ctx,page:anchor,ownedPages:new Set([anchor,popup]),createdPages:new Set([popup]),
    close:async({context})=>{assert.equal(context,ctx);closes++;anchor.closed=popup.closed=true;r.ctx=null;r.page=null;}};
  return {r,anchor,closes:()=>closes};
}
async function withSwitches(on,f){
  const saved={...HOME_BLOCKER_SWITCHES};
  try{for(const k of HOME_BLOCKER_FORMS)HOME_BLOCKER_SWITCHES[k]=on.includes(k);return await f();}
  finally{Object.assign(HOME_BLOCKER_SWITCHES,saved);}
}
const NONE={typed_text:0,save_control:0,frame:0};
test('DEFECT-WORKERS-07 switched on | TESTED | the recorded cases (contenteditable text plus the connector\'s blank popup; a Save-type button; a filled textarea; a frame holding a filled field) are not clean Home and the window is not auto-closed; an ordinary Home page still is',async()=>{
  const cases=[['typed_text',{...NONE,typed_text:1}],['save_control',{...NONE,save_control:1}],['typed_text',{...NONE,typed_text:2}],['frame',{...NONE,frame:1}]];
  for(const [form,forms] of cases)await withSwitches([form],async()=>{
    assert.equal(await pageKind(formsPage({forms}),{anchor:true,job:JOB}),'unknown',form);
    const w=formsWorker(forms);
    assert.deepEqual(await autoClose(w.r,{job:JOB,owner:{reportReviewResolved:async()=>true}}),{closed:false,reason:'not_on_list'},form);
    assert.equal(w.closes(),0);assert.equal(w.anchor.closed,false);
    // The ordinary Home page of the fixtures (nothing typed, no save control, no frame) stays clean Home and still closes.
    assert.equal(await pageKind(formsPage({forms:NONE}),{anchor:true,job:JOB}),'home_clean',form);
    const ok=formsWorker(NONE);
    assert.deepEqual(await autoClose(ok.r,{job:JOB,owner:{reportReviewResolved:async()=>true}}),{closed:true,verified:true,rule:'blank_popup'});
  });
  // The same through an explicit switches option, with the global switches off.
  assert.equal(await pageKind(formsPage({forms:{...NONE,typed_text:1}}),{anchor:true,job:JOB,switches:{typed_text:true}}),'unknown');
  assert.equal(await pageKind(formsPage({forms:{...NONE,typed_text:1}}),{anchor:true,job:JOB}),'home_clean');
});
test('DEFECT-WORKERS-07 switched on | PROVED-BOUNDED | a page with today\'s Home evidence is clean Home exactly when no switched-on form is counted on it, and an unreadable count blocks only when some switch is on (all 8 switch sets x generated counts)',async()=>{
  await fc.assert(fc.asyncProperty(fc.subarray([...HOME_BLOCKER_FORMS]),formsArb,async(on,forms)=>{
    const switches=Object.fromEntries(HOME_BLOCKER_FORMS.map(f=>[f,on.includes(f)]));
    const p=formsPage({forms});const seen=[];
    const kind=await pageKind(p,{anchor:true,job:JOB,switches,observe:o=>seen.push(o)});await settle();
    const counts=homeFormCounts(forms==='throw'?null:forms);
    const blocked=on.length>0&&(!counts||on.some(f=>counts[f]>0));
    assert.equal(kind,blocked?'unknown':'home_clean',JSON.stringify({on,forms}));
    assert.deepEqual(seen,[{home_clean:!blocked,seen:counts,blocking:on.length?(counts?on.filter(f=>counts[f]>0):on):[]}]);
    assert.deepEqual(homeClean(HOME_PROBE_HASHED,counts,switches),{home_clean:!blocked,home_evidence:true,seen:counts,blocking:seen[0].blocking});
  }),{numRuns:600});
  // Without today's Home evidence the forms are never read and decide nothing.
  for(const pr of [{...HOME_PROBE,logout:false},{...HOME_PROBE,dialogs:1},{...HOME_PROBE,discard:true}]){
    const p=formsPage({probe:pr,forms:{...NONE,frame:1}});
    assert.equal(await pageKind(p,{anchor:true,job:JOB,switches:{frame:true}}),'unknown');assert.deepEqual(p.reads,['probe']);
  }
});
test('DEFECT-WORKERS-07 observation | TESTED | the observer receives counts and form names only, never text, and the verdict is unchanged with every switch off',async()=>{
  const seen=[];
  assert.equal(await pageKind(formsPage({forms:{typed_text:2,save_control:1,frame:3}}),{anchor:true,job:JOB,observe:o=>seen.push(o)}),'home_clean');await settle();
  assert.deepEqual(seen,[{home_clean:true,seen:{typed_text:2,save_control:1,frame:3},blocking:[]}]);
  const kinds=[];const w=formsWorker({typed_text:1,save_control:0,frame:0});
  assert.deepEqual(await autoClose(w.r,{job:JOB,owner:{reportReviewResolved:async()=>true},observe:o=>kinds.push(o)}),{closed:true,verified:true,rule:'blank_popup'});await settle();
  assert.deepEqual(kinds,[{home_clean:true,seen:{typed_text:1,save_control:0,frame:0},blocking:[]}]);
  // A throwing observer changes nothing.
  assert.equal(await pageKind(formsPage({forms:NONE}),{anchor:true,job:JOB,observe:()=>{throw new Error('observer');}}),'home_clean');
  assert.equal(JSON.stringify(seen).match(/"[^"]*"/g).every(s=>['"home_clean"','"seen"','"typed_text"','"save_control"','"frame"','"blocking"'].includes(s)),true);
});
test('DEFECT-WORKERS-07 switched on | TESTED | the retained-window Home proof (real workerTeardownHome) keeps a window whose Home holds typed text, a Save-type control or a frame when that form is on; an ordinary Home window is still returned',async()=>{
  for(const [form,count] of [['typed_text','typed'],['save_control','save'],['frame','frame'],['typed_text','unreadable']])await withSwitches([form],async()=>{
    const {world,w}=makePool({limit:2});
    const {key,r}=await retain(w,'h');personHome(r);
    const p=r.page,ev=p.evaluate.bind(p);
    p.evaluate=async(fn,arg)=>fn.name==='homeFormsInPage'?(count==='unreadable'?'none':{...NONE,[count==='typed'?'typed_text':count==='save'?'save_control':'frame']:1}):ev(fn,arg);
    w.markOut(key,{since:new Date().toISOString()});
    assert.equal(await w.resolveOuts(),0,form);assert.equal(w.held.has(key),true,form);assert.equal(p.isClosed(),false,form);
    assert.equal(r.homeCheck?.state,'home_content',form);
    assert.equal(world.closeCalls.length,0);
  });
  await withSwitches([...HOME_BLOCKER_FORMS],async()=>{
    const {w}=makePool({limit:2});
    const {key,r}=await retain(w,'h');personHome(r);
    const p=r.page,ev=p.evaluate.bind(p);p.evaluate=async(fn,arg)=>fn.name==='homeFormsInPage'?{...NONE}:ev(fn,arg);
    w.markOut(key,{since:new Date().toISOString()});
    assert.equal(await w.resolveOuts(),1);assert.equal(w.held.has(key),false);
  });
});
