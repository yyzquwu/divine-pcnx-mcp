// harmless-close.mjs: the owner's allow-list of windows the connector may close by itself.
// The REAL pageKind / classifyWorker / autoClose run against fake pages whose every answer is chosen by the test.
// A fake page records every member the code touches, so "never clicks, types or navigates" is checked on every call.
import test from 'node:test';
import assert from 'node:assert/strict';
import {pageKind,classifyWorker,autoClose,ALLOW_LIST,VIEWER_URL} from './harmless-close.mjs';
import {reports} from './catalog.mjs';
import {origin} from './report.mjs';
import {product} from './prop.mjs';

const spec=reports.find(r=>r.form_id&&r.start&&r.end);
const START='2026-01-05',END='2026-01-30',REQ=['01/05/2026','01/30/2026'];
const JOBS={
  none:null,
  catalog:{filters:{report:spec.id,start_date:START,end_date:END}},
  docs_lookup:{filters:{report:'patient-documents',action:'lookup',patid:'000999'}},
  docs_printout:{filters:{report:'patient-documents',action:'printout',patid:'000999'}},
  docs_sage:{filters:{report:'patient-documents',action:'sage_lookup',patid:'000999'}},
  unknown_report:{filters:{report:'not-a-report',start_date:START,end_date:END}}
};
const URLS={blank:'about:blank',viewer:'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?s=1',home:origin+'/#/home',chart:origin+'/#/chart/000999',login:origin+'/#/login',idp:'https://auth.netsmartcloud.com/x',bad:'not a url'};
const OWN=`nxSubmitButton_${spec.form_id}`;
const SUBMITS={none:[],own:[OWN],other:['nxSubmitButton_USER_Report999'],both:[OWN,'nxSubmitButton_USER_Report999']};
// formDates fixtures: the two date boxes (count, value).
const DATES={requested:[[1,REQ[0]],[1,REQ[1]]],blank:[[1,''],[1,'']],half:[[1,''],[1,REQ[1]]],other:[[1,'02/01/2026'],[1,REQ[1]]],missing:[[0,''],[1,REQ[1]]],dup:[[2,REQ[0]],[1,REQ[1]]]};
const ALLOWED_METHODS=new Set(['isClosed','url','evaluate','getByRole','locator','opener','then']);

// A fake page. probe: the value-free fields harmless-close's in-page probe returns. Records every member read.
function fakePage({life=null,url,closed=false,blank=true,probe,dates='requested',warn=false,opener=null,touched}){
  const target={
    isClosed:()=>closed||!!life?.closed,url:()=>url,
    evaluate:async fn=>{if(fn.name==='probe')return {...probe,hash:(()=>{try{return new URL(url).hash;}catch{return '';}})()};return blank;},
    getByRole:(role,{name})=>{const i=name===spec.start?0:name===spec.end?1:-1;const [count,value]=i<0?[0,'']:DATES[dates][i];return {count:async()=>count,inputValue:async()=>value};},
    locator:()=>({count:async()=>warn?1:0,evaluateAll:async()=>warn}),
    opener:async()=>{if(opener==='throws')throw new Error('opener unreadable');return opener==='page'?{}:null;}
  };
  return new Proxy(target,{get(t,k){if(typeof k==='string'){touched.add(k);if(!ALLOWED_METHODS.has(k))throw new Error('touched '+k);}return t[k];}});
}
const PROBE_KEYS=['secret','login','dialogs','discard','logout','divine','editable_values','savers'];
function* probes(){for(const bits of product(...PROBE_KEYS.map(()=>[0,1])))for(const s of Object.keys(SUBMITS)){const p=Object.fromEntries(PROBE_KEYS.map((k,i)=>[k,typeof bits[i]==='number'&&['login','discard','logout','divine','savers'].includes(k)?!!bits[i]:bits[i]]));p.submits=SUBMITS[s];p.submitsKind=s;yield p;}}

// The owner's rules, restated from the release notes and the comments in harmless-close.mjs:1-18,61-92.
// Each allowed kind may be returned ONLY when these conditions hold.
function permitted(kind,{url,anchor,task,job,error,probe:s,blank,dates,warn,opener,closed}){
  const f=job?.filters||{},catalog=!!reports.find(r=>r.id===f.report),docs=f.report==='patient-documents'&&['lookup','index','document','documents','profile','loc','chart','printout','discover'].includes(f.action);
  const pcnx=(()=>{try{return new URL(url).origin===origin;}catch{return false;}})(),hash=pcnx?new URL(url).hash:'';
  const noAuth=!s.secret&&!s.login;
  if(closed)return kind==='unknown';
  switch(kind){
    case 'unknown':return true;
    case 'blank_popup':return !anchor&&url==='about:blank'&&blank;
    case 'own_report_viewer':return !anchor&&VIEWER_URL.test(url)&&(catalog||docs&&f.action==='printout')&&!s.dialogs&&noAuth;
    case 'home_clean':return pcnx&&hash==='#/home'&&noAuth&&!s.dialogs&&!s.submits.length&&!s.discard&&s.logout&&s.divine;
    case 'own_report_form':return pcnx&&anchor&&catalog&&noAuth&&s.submitsKind==='own'&&['requested','blank','half'].includes(dates)&&!s.dialogs;
    case 'own_report_date_warning':return pcnx&&anchor&&catalog&&noAuth&&s.submitsKind==='own'&&dates==='requested'&&!!s.dialogs&&error?.code==='REPORT_DATE_REVIEW_REQUIRED'&&warn;
    case 'own_chart_view':return pcnx&&docs&&task&&!anchor&&noAuth&&!s.dialogs&&!s.submits.length&&!s.discard&&!s.editable_values&&!s.savers&&!/^#\/(home|login)/.test(hash)&&opener===null;
    default:return false;
  }
}

// Default run: opener is varied only for a created non-anchor page and error only on the anchor's own-Process-form path,
// because pageKind reads opener only at harmless-close.mjs:91 after docs&&task&&!anchor (short-circuit) and reads error
// only at :82 inside the anchor&&spec&&own-submit branch; elsewhere both values are unread, so every skipped case
// behaves as the kept case with opener null / error null. PCNX_PROOF_WORKERS_FULL=1 runs the unreduced product.
const FULL=process.env.PCNX_PROOF_WORKERS_FULL==='1';
// Domain (complete for the classifier's inputs): url class 7 x role {anchor, created task, other popup} 3 x job 6 x
// error {none, date review} 2 x opener {none, a page, unreadable} 3 x probe (8 booleans x 4 submit sets = 1024), and,
// where the code reads them, date boxes 6 x date-warning shape 2 (own Process form on the anchor) and blank 2
// (about:blank). Every combination is run through the real pageKind; the result must be a fixed enum and permitted.
test('INV-WORKERS-20 INV-WORKERS-21 INV-WORKERS-22 | PROVED-EXHAUSTIVE | pageKind returns only a fixed kind, returns an allowed kind only when the owner rule for that kind holds (everything else is unknown), and never touches anything but read-only page members',async()=>{
  const touched=new Set(),tally={};let cases=0;
  for(const [uk,url] of Object.entries(URLS))for(const [anchor,task] of [[true,false],[false,true],[false,false]])for(const [jk,job] of Object.entries(JOBS))
  for(const error of [null,{code:'REPORT_DATE_REVIEW_REQUIRED'}])for(const opener of [null,'page','throws']){
    if(!FULL&&opener!==null&&(anchor||!task))continue;
    const probeList=uk==='blank'?[[...probes()][0]]:probes();
    for(const probe of probeList){
      const formPath=anchor&&probe.submitsKind==='own';
      if(!FULL&&error&&!formPath)continue;
      for(const dates of formPath?Object.keys(DATES):['requested'])for(const warn of formPath?[false,true]:[false])for(const blank of uk==='blank'?[true,false]:[true]){
        const c={url,anchor,task,job,error,probe,blank,dates,warn,opener,closed:false};
        const kind=await pageKind(fakePage({...c,touched}),{anchor,task,job,error});
        assert.ok(kind==='unknown'||kind==='home_clean'||ALLOW_LIST.includes(kind),kind);
        if(!permitted(kind,c))assert.fail(`${kind} not permitted for ${JSON.stringify({uk,anchor,task,jk,error,opener,probe,dates,warn,blank})}`);
        tally[kind]=(tally[kind]||0)+1;cases++;
      }
    }
  }
  // A closed page is always unknown.
  assert.equal(await pageKind(fakePage({url:URLS.home,closed:true,probe:[...probes()][0],touched}),{anchor:true,job:JOBS.catalog}),'unknown');
  for(const k of touched)assert.ok(ALLOWED_METHODS.has(k),k);
  // Every allowed kind is reachable (the enumeration exercises each rule, not only 'unknown').
  for(const k of [...ALLOW_LIST,'home_clean'])assert.ok(tally[k]>0,`kind ${k} never produced`);
  console.log(`[INV-WORKERS-20..22] ${cases} cases; kinds ${JSON.stringify(tally)}`);
});

// Build pages that the real pageKind classifies as a given kind (each checked before use).
const base={secret:0,login:false,dialogs:0,discard:false,logout:false,divine:false,editable_values:0,savers:false,submits:[],submitsKind:'none'};
const RECIPES={
  home_clean:{url:URLS.home,probe:{...base,logout:true,divine:true}},
  own_report_form:{url:origin+'/#/form/x',probe:{...base,submits:[OWN],submitsKind:'own'},dates:'blank'},
  own_report_date_warning:{url:origin+'/#/form/x',probe:{...base,dialogs:1,submits:[OWN],submitsKind:'own'},dates:'requested',warn:true},
  unknown:{url:origin+'/#/form/x',probe:{...base,discard:true}},
  blank_popup:{url:'about:blank',probe:base,blank:true},
  own_report_viewer:{url:URLS.viewer,probe:base},
  own_chart_view:{url:URLS.chart,probe:base}
};
const ANCHOR_KINDS=['home_clean','own_report_form','own_report_date_warning','unknown'];
const EXTRA_KINDS=['home_clean','blank_popup','own_report_viewer','own_chart_view','unknown'];

function worker(anchorKind,extras,{job,provenance='owned',touched}){
  const life={closed:false};const mk=(k,o={})=>fakePage({...RECIPES[k],touched,life,...o});
  const anchor=mk(anchorKind);
  const extra=extras.map(k=>mk(k));
  const pages=[anchor,...extra];
  const owned=new Set(pages),created=new Set([anchor,...extra.filter((p,i)=>extras[i]==='own_chart_view')]);
  if(provenance==='stranger')owned.delete(extra[0]??anchor);
  let closes=0;
  const ctx={pages:()=>provenance==='anchor_missing'?extra:pages,close:async()=>{closes++;}};
  const r={ctx,page:anchor,ownedPages:provenance==='no_owned'?undefined:owned,createdPages:created,
    close:async({context}={})=>{assert.equal(context,ctx,'autoClose closes only the worker\'s own context');await ctx.close();r.ctx=null;life.closed=true;}};
  return {r,pages,closes:()=>closes};
}

// Domain: job {catalog with a date-review error, docs printout} x anchor kind 4 x 0..2 extra pages over 5 kinds (31
// lists) x provenance {all owned, one page not owned, anchor not listed, no owned set} = 2*4*31*4 = 992 workers.
// harmless is true exactly when every page is owned, every kind is on the list or clean Home, and at least one page is
// not clean Home; otherwise the result names a fixed reason and autoClose never calls close.
test('INV-WORKERS-23 INV-WORKERS-24 | PROVED-EXHAUSTIVE | classifyWorker is harmless exactly when every page is owned and allowed and one is not clean Home, and autoClose closes only then, only the worker context',async()=>{
  const touched=new Set();let cases=0;const reasons={};
  const lists=[[]];for(const a of EXTRA_KINDS){lists.push([a]);for(const b of EXTRA_KINDS)lists.push([a,b]);}
  for(const job of [{...JOBS.catalog},{...JOBS.docs_printout}])for(const ak of ANCHOR_KINDS)for(const extras of lists)for(const provenance of ['owned','stranger','anchor_missing','no_owned']){
    const error={code:'REPORT_DATE_REVIEW_REQUIRED'};
    // Expected kinds come from the real pageKind on identical fresh pages.
    const probe=worker(ak,extras,{job,touched});
    const kinds=await Promise.all(probe.pages.map(p=>pageKind(p,{anchor:p===probe.r.page,task:p!==probe.r.page&&probe.r.createdPages.has(p),job,error})));
    const expected=provenance==='owned'&&kinds.every(k=>k==='home_clean'||ALLOW_LIST.includes(k))&&kinds.some(k=>k!=='home_clean');
    const w=worker(ak,extras,{job,provenance,touched});
    const c=await classifyWorker(w.r,{job,error});
    assert.equal(c.harmless,expected,JSON.stringify({ak,extras,provenance,job:job.filters.action??job.filters.report,kinds,c:{...c,pages:undefined}}));
    if(!c.harmless){assert.ok(['no_window','provenance','timed_out','not_on_list','clean_home','unreadable'].includes(c.reason),c.reason);reasons[c.reason]=(reasons[c.reason]||0)+1;}
    else assert.equal(c.rule,[...new Set(kinds.filter(k=>k!=='home_clean'))].sort().join('+'));
    const w2=worker(ak,extras,{job,provenance,touched});
    const res=await autoClose(w2.r,{job,error,owner:{reportReviewResolved:async()=>true}});
    assert.equal(res.closed,expected);assert.equal(w2.closes(),expected?1:0);
    cases++;
  }
  assert.equal(cases,2*4*31*4);
  for(const k of touched)assert.ok(ALLOWED_METHODS.has(k),k);
  console.log(`[INV-WORKERS-23..24] ${cases} workers; refusal reasons ${JSON.stringify(reasons)}`);
});

// Fail closed: every page member the classifier reads on a harmless worker, made to throw or to never answer, turns the
// verdict into a refusal, and autoClose then leaves the window alone. Two harmless workers cover every positive rule's
// reads: a catalog job (anchor date warning + report viewer) and a document printout job (clean Home anchor + created
// chart view + viewer). For each, the members read on a clean run are collected; each one is then failed in turn
// (throw, hang past a 50 ms budget). The context's page listing is failed the same way.
test('INV-WORKERS-25 | PROVED-EXHAUSTIVE | any failing or hanging read the classifier relies on makes classifyWorker refuse and autoClose leave the window alone',async()=>{
  const cases=[
    {job:JOBS.catalog,error:{code:'REPORT_DATE_REVIEW_REQUIRED'},anchor:'own_report_date_warning',extras:['own_report_viewer']},
    {job:JOBS.docs_printout,error:null,anchor:'home_clean',extras:['own_chart_view','own_report_viewer']}
  ];let n=0;
  for(const c of cases){
    const touched=new Set(),clean=worker(c.anchor,c.extras,{job:c.job,touched});
    assert.equal((await classifyWorker(clean.r,{job:c.job,error:c.error})).harmless,true);
    const members=[...touched].filter(k=>k!=='then');
    for(const member of [...members,'pages'])for(const mode of ['throw','hang']){
      const w=worker(c.anchor,c.extras,{job:c.job,touched:new Set()});
      const bad=mode==='throw'?()=>{throw new Error('synthetic');}:()=>new Promise(()=>{});
      if(member==='pages')w.r.ctx.pages=bad;else for(const p of w.pages)Object.defineProperty(p,member,{value:bad,configurable:true});
      const res=await classifyWorker(w.r,{job:c.job,error:c.error,budgetMs:50});
      assert.equal(res.harmless,false,JSON.stringify({member,mode,res:{...res,pages:undefined}}));
      assert.equal((await autoClose(w.r,{job:c.job,error:c.error,budgetMs:50})).closed,false);assert.equal(w.closes(),0);n++;
    }
  }
  console.log('[INV-WORKERS-25] '+n+' failure cases');
});

// autoClose re-checks the inventory after classifying and refuses a changed window; a failing close is reported as
// close_failed and nothing else is tried; verified needs both the window gone and the main session at clean Home.
test('INV-WORKERS-26 | PROVED-EXHAUSTIVE | autoClose closes at most once, refuses a window that changed after classification, and reports verified only when the window is gone and the main session is at clean Home',async()=>{
  const touched=new Set(),job=JOBS.docs_printout,error=null;
  for(const change of ['none','page_added','anchor_swapped'])for(const closeFails of [false,true])for(const ownerHome of [true,false,'throws']){
    const w=worker('home_clean',['own_report_viewer'],{job,touched});
    const pages0=w.r.ctx.pages;let calls=0;
    // The inventory changes after classification (the second listing), as a person opening a tab would.
    if(change==='page_added')w.r.ctx.pages=()=>++calls>1?[...pages0(),fakePage({...RECIPES.blank_popup,touched})]:pages0();
    if(closeFails)w.r.close=async()=>{throw new Error('synthetic');};
    const r0=w.r,anchor=w.r.page;let pageReads=0;
    const res=await autoClose(change==='anchor_swapped'?new Proxy(r0,{get(t,k){if(k==='page'&&++pageReads>2)return w.pages[1];return t[k];}}):w.r,{job,error,owner:{reportReviewResolved:async()=>{if(ownerHome==='throws')throw new Error('x');return ownerHome;}}});
    const tag=JSON.stringify({change,closeFails,ownerHome,res});
    if(change!=='none'){assert.deepEqual(res,{closed:false,reason:'changed'},tag);assert.equal(w.closes(),0);continue;}
    if(closeFails){assert.deepEqual(res,{closed:false,reason:'close_failed'},tag);continue;}
    assert.equal(res.closed,true,tag);assert.equal(w.closes(),1);
    assert.equal(res.verified,ownerHome===true,tag);
    void anchor;
  }
});
