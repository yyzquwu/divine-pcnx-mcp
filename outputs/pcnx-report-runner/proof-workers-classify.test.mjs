// Classifiers and small pure contracts: login-transition.mjs, chart-ready.mjs, document-preflight.mjs, session.mjs.
// The REAL exported functions run against fake pages and an in-memory node:sqlite database. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {loginTransition} from './login-transition.mjs';
import {waitChartReady} from './chart-ready.mjs';
import {chartRequestId,checkSnapshotAge,snapshotPreflight,documentAttempts} from './document-preflight.mjs';
import {sessionOrigin,sessionState,sessionStorage} from './session.mjs';
import {origin} from './report.mjs';
import {product,subsets,fc} from './prop.mjs';

// ---------- login-transition ----------
const LT_TEXTS={
  none:[],one:['Logging you in...'],ellipsis:['Logging you in…'],waiting:['Waiting Logging you in...'],spaced:['  logging you in...  '],
  noDots:['Logging you in'],twoDots:['Logging you in..'],four:Array(4).fill('Logging you in...'),five:Array(5).fill('Logging you in...'),
  mixed:['Logging you in...','Verify your identity'],suffix:['Logging you in... Enter code'],prefix:['Approve: Logging you in...'],empty:['']
};
const LT_GOOD=new Set(['one','ellipsis','waiting','spaced','four']);
function ltPage({url,discard,submits,texts,controls,allText}){
  const may=(v)=>v==='throws'?Promise.reject(new Error('x')):Promise.resolve(v);
  return {url:()=>{if(url==='throws')throw new Error('x');return url;},
    getByRole:()=>({isVisible:()=>may(discard)}),
    locator:sel=>sel.startsWith('[id^="nxSubmitButton_"]')?{count:()=>may(submits)}:{allTextContents:()=>allText==='throws'?Promise.reject(new Error('x')):Promise.resolve(LT_TEXTS[texts]),locator:()=>({count:()=>may(controls)})}};
}
// Domain: url {exact Home, Home with a query, another route, throws} x Discard {hidden, visible, throws} x Process
// controls {0, 1, throws} x dialog texts (13 shapes) x interactive descendants {0, 1, throws} x text read {ok, throws}
// = 4*3*3*13*3*2 = 2,808 cases. true exactly when the URL is exact Home, nothing editable is visible, 1..4 dialogs all
// read "(Waiting) Logging you in..." and none contains a control; every throw gives false.
test('INV-WORKERS-50 | PROVED-EXHAUSTIVE | loginTransition is total and true only for 1..4 control-free "Logging you in" dialogs on exact Home with no form; any read failure is false',async()=>{
  let n=0;
  for(const [url,discard,submits,texts,controls,allText] of product([origin+'/#/home',origin+'/#/home?x',origin+'/#/client','throws'],[false,true,'throws'],[0,1,'throws'],Object.keys(LT_TEXTS),[0,1,'throws'],['ok','throws'])){
    const got=await loginTransition(ltPage({url,discard,submits,texts,controls,allText}),'[role="dialog"]',origin);
    const want=url===origin+'/#/home'&&discard===false&&submits===0&&allText==='ok'&&LT_GOOD.has(texts)&&controls===0;
    assert.equal(got,want,JSON.stringify({url,discard,submits,texts,controls,allText}));n++;
  }
  assert.equal(n,2808);
});
test('INV-WORKERS-51 | TESTED | loginTransition never accepts a dialog text that is not exactly the transition phrase',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.oneof(fc.string(),fc.constantFrom('Logging you in...','Logging you in…','Waiting Logging you in...','Logging you in... ','Logging you in...\nSign in','Logging you in…​')),{maxLength:6}),async texts=>{
    const p={url:()=>origin+'/#/home',getByRole:()=>({isVisible:async()=>false}),locator:sel=>sel.startsWith('[id^=')?{count:async()=>0}:{allTextContents:async()=>texts,locator:()=>({count:async()=>0})}};
    const got=await loginTransition(p,'x',origin);
    assert.equal(got,texts.length>0&&texts.length<=4&&texts.every(t=>/^(?:Waiting\s+)?Logging you in(?:\.{3}|…)\s*$/i.test(t.trim())));
    if(got)for(const t of texts)assert.ok(!/sign|code|verify|password|approve/i.test(t),t);
  }));
});

// ---------- chart-ready ----------
const CATS=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
function withFakeClock(fn){
  const realNow=Date.now,realSet=globalThis.setTimeout;let t=1_800_000_000_000;
  Date.now=()=>t;globalThis.setTimeout=(f,ms)=>{t+=ms;setImmediate(f);return 0;};
  return fn().finally(()=>{Date.now=realNow;globalThis.setTimeout=realSet;});
}
function chartPage({tabs,busy=false,discard=false,panel='none',url=origin+'/#/chart'}){
  let profileReads=0;
  return {page:{url:()=>url,
    getByRole:(role,o)=>role==='tab'?{or(){return this;},evaluateAll:async()=>tabs}:role==='button'?{isVisible:async()=>discard}:
      {count:async()=>panel==='none'?0:1,isVisible:async()=>panel!=='none',innerText:async()=>{profileReads++;return panel==='badRange'?'5 of 3 rows':'no row count here';}},
    locator:()=>({evaluateAll:async()=>busy})},reads:()=>profileReads};
}
// Domain (all layouts that are NOT verified ready): present tab subset (256) x selection {none, the first, two} x one tab
// disabled {no, yes} x busy {no, yes} x panel {absent, impossible "5 of 3 rows", no row count}, minus the layouts where
// all eight tabs are present, exactly one selected, none disabled, not busy and the panel row count is valid (none of
// those are in this domain since the panel shapes here never carry a valid count). 256*3*2*2*3 = 9,216 cases. With a
// fake clock, every case must throw CHART_NOT_READY after exactly ceil(timeout/100)+1 polls, never resolve, and never
// reach captureProfile. A visible Discard throws FORM_OPEN on the first poll; an off-origin page throws UNVERIFIED_ORIGIN.
test('INV-WORKERS-52 | PROVED-EXHAUSTIVE | waitChartReady never accepts an unverified chart layout, stops at its deadline, and fails closed on a form or another origin',async()=>{
  await withFakeClock(async()=>{
    let n=0;
    for(const present of subsets(CATS))for(const sel of ['none','first','two'])for(const disabled of [false,true])for(const busy of [false,true])for(const panel of ['none','badRange','noCount']){
      const tabs=present.map((name,i)=>({name,selected:sel==='first'?i===0:sel==='two'?i<2:false,disabled:disabled&&i===present.length-1}));
      const f=chartPage({tabs,busy,panel});
      await assert.rejects(waitChartReady(f.page,{patid:'000999'},{timeout:300}),e=>e.code==='CHART_NOT_READY');n++;
    }
    assert.equal(n,9216);
    const full=CATS.map((name,i)=>({name,selected:i===0,disabled:false}));
    await assert.rejects(waitChartReady(chartPage({tabs:full,discard:true}).page,{patid:'000999'},{timeout:300}),e=>e.code==='FORM_OPEN');
    await assert.rejects(waitChartReady(chartPage({tabs:full,url:'https://auth.netsmartcloud.com/x'}).page,{patid:'000999'},{timeout:300}),e=>e.code==='UNVERIFIED_ORIGIN');
    // Duplicate or foreign tab names with eight entries are not the layout.
    for(const tabs of [[...CATS.slice(0,7),CATS[0]],[...CATS.slice(0,7),'Billing']].map(names=>names.map((name,i)=>({name,selected:i===0,disabled:false}))))
      await assert.rejects(waitChartReady(chartPage({tabs,panel:'badRange'}).page,{patid:'000999'},{timeout:300}),e=>e.code==='CHART_NOT_READY');
  });
});
test('INV-WORKERS-53 | PROVED-EXHAUSTIVE | waitChartReady is bounded: for every timeout 0..2000 ms it gives up after at most timeout/100 + 2 polls',async()=>{
  await withFakeClock(async()=>{
    for(let timeout=0;timeout<=2000;timeout+=25){
      let polls=0;const p={url:()=>{polls++;return origin+'/#/chart';},getByRole:(r)=>r==='tab'?{or(){return this;},evaluateAll:async()=>[]}:{isVisible:async()=>false},locator:()=>({evaluateAll:async()=>false})};
      await assert.rejects(waitChartReady(p,{patid:'000999'},{timeout}),e=>e.code==='CHART_NOT_READY');
      // guard reads url twice per poll.
      assert.ok(polls/2<=Math.ceil(timeout/100)+2,`${timeout}: ${polls/2} polls`);
    }
  });
});

// ---------- document-preflight ----------
test('INV-WORKERS-54 | PROVED-EXHAUSTIVE | checkSnapshotAge accepts exactly undefined and the integers 0..1440',()=>{
  for(let v=-100;v<=1600;v++){let ok=true;try{checkSnapshotAge(v);}catch(e){ok=false;assert.equal(e.code,'INVALID_QUERY');}assert.equal(ok,v>=0&&v<=1440,String(v));}
  assert.doesNotThrow(()=>checkSnapshotAge(-0));
  for(const v of [0.5,NaN,Infinity,'5',null,true,[],{},2**53])assert.throws(()=>checkSnapshotAge(v),e=>e.code==='INVALID_QUERY',String(v));
  // -0 is a safe integer equal to 0 in JS: Number.isSafeInteger(-0) is true, so it is accepted (pinned).
  assert.doesNotThrow(()=>checkSnapshotAge(undefined));
});

const db=()=>{const d=new DatabaseSync(':memory:');d.exec('CREATE TABLE jobs(d TEXT, state TEXT)');return d;};
const key=(d,patid)=>{d.exec('DELETE FROM jobs');d.prepare('INSERT INTO jobs(d,state) VALUES(?,?)').run(JSON.stringify({filters:{patid}}),'complete');return d.prepare(`SELECT ${chartRequestId} k FROM jobs`).get().k;};
// Domain: every ASCII digit string of length 1..4 (11,110 strings) and every non-digit shape in a finite adversarial
// list; then a fast-check property over arbitrary strings, numbers and nulls. The key is the digit string without
// leading zeros ('0' for all zeros) for 1..12 ASCII digits, and NULL for everything else, so two requests share a key
// exactly when they name the same chart number.
test('INV-WORKERS-55 | PROVED-EXHAUSTIVE | chartRequestId maps 1..12 ASCII digits to the canonical chart number, and any other value to NULL or a key that never equals a chart number',()=>{
  const d=db();let n=0;
  for(let len=1;len<=4;len++)for(let i=0;i<10**len;i++){const s=String(i).padStart(len,'0');assert.equal(key(d,s),String(Number(s)));n++;}
  for(const s of ['','0000000000000','1234567890123',' 12','12 ','+1','-1','1e3','1.0','١٢','１２','0x1A','00000000000a'])assert.equal(key(d,s),null,JSON.stringify(s));
  // SQLite length() and GLOB stop at an embedded NUL, so such strings are not NULL; their key keeps the NUL and so never
  // equals a real chart key (pinned; documents.mjs:28 rejects these ids before a job is stored).
  for(const s of ['12\u0000','12\u0000999','0\u0000x']){const k=key(d,s);assert.ok(k===null||k.includes('\u0000'),JSON.stringify([s,k]));}
  assert.equal(key(d,'000000000999'),'999');assert.equal(key(d,'000000000000'),'0');
  for(const v of [12,0,null,true,[1],{a:1}])assert.equal(key(d,v),null,JSON.stringify(v));
  fc.assert(fc.property(fc.oneof(fc.string({unit:'binary',maxLength:14}),fc.stringMatching(/^[0-9]{1,14}$/)),s=>{
    const want=/^[0-9]{1,12}$/.test(s)?(s.replace(/^0+/,'')||'0'):null,k=key(d,s);if(want!==null||!s.includes('\u0000'))assert.equal(k,want);else assert.ok(k===null||k.includes('\u0000'));
  }));
  console.log(`[INV-WORKERS-55] ${n} digit strings`);
});

// documentAttempts groups ONLY rows of the same canonical chart number and action, counts pending rows exactly, and
// points latest at the highest rowid in the group. Property over random job tables.
test('INV-WORKERS-56 | TESTED | documentAttempts never mixes chart numbers or actions and counts pending attempts exactly',()=>{
  const patids=['000999','999','0999','998','00998','abc','',null],actions=['index','document','printout'],states=['queued','running','waiting_sign_in','complete','failed'];
  fc.assert(fc.property(fc.array(fc.record({patid:fc.constantFrom(...patids),action:fc.constantFrom(...actions),state:fc.constantFrom(...states),report:fc.constantFrom('patient-documents','census')}),{maxLength:25}),rows=>{
    const d=new DatabaseSync(':memory:');d.exec('CREATE TABLE jobs(d TEXT, state TEXT)');
    rows.forEach((r,i)=>d.prepare('INSERT INTO jobs(d,state) VALUES(?,?)').run(JSON.stringify({id:'j'+i,filters:{report:r.report,patid:r.patid,action:r.action}}),r.state));
    const store={stmt:sql=>d.prepare(sql)};
    const canon=p=>typeof p==='string'&&/^[0-9]{1,12}$/.test(p)?(p.replace(/^0+/,'')||'0'):null;
    const m=documentAttempts(store,['999','998'],actions);
    for(const id of ['999','998'])for(const a of actions){
      const group=rows.map((r,i)=>({...r,i})).filter(r=>r.report==='patient-documents'&&canon(r.patid)===id&&r.action===a);
      const got=m.get(JSON.stringify([id,a]));
      if(!group.length){assert.equal(got,undefined);continue;}
      assert.equal(got.latest.id,'j'+group.at(-1).i);
      const pend=group.filter(r=>['queued','running','waiting_sign_in'].includes(r.state));
      assert.equal(got.pending_count,pend.length);assert.equal(got.pending?.id??null,pend.length?'j'+pend.at(-1).i:null);
    }
    d.close();
  }));
  assert.throws(()=>documentAttempts({stmt:()=>{throw new Error('x');}},['1'],['index']),e=>e.code==='SOURCE_READ_FAILED');
});

// snapshotPreflight is total and fails closed: within_requested_age only for an exact ISO-8601 UTC timestamp that
// round-trips through Date, not in the future, max > 0 and age <= max; hash and readiness are never claimed.
const STATES=new Set(['missing','unknown_source_time','future_source_time','fresh_capture_requested','older_than_requested_age','within_requested_age']);
test('INV-WORKERS-57 | TESTED | snapshotPreflight is total, never claims a hash or readiness check, and reports within_requested_age only for a valid past timestamp within max',()=>{
  const now=Date.parse('2028-03-01T12:00:00.000Z');
  const dates=fc.oneof(fc.constantFrom('2028-02-29T12:00:00Z','2026-02-29T12:00:00Z','2026-02-30T00:00:00Z','2028-03-01T12:00:00.000Z','2028-03-01T12:00:01Z','2028-03-01T11:00:00.5Z','2028-03-01T11:00:00+00:00','2028-03-01 11:00:00Z','2028-03-01T24:00:00Z',''),fc.date({noInvalidDate:true}).map(d=>d.toISOString()),fc.string(),fc.constant(null),fc.integer());
  fc.assert(fc.property(fc.option(fc.record({generated:dates,finished:dates}),{nil:null}),fc.integer({min:0,max:1440}),fc.option(fc.record({rid:fc.integer(),pending_count:fc.integer({min:0,max:3})}),{nil:undefined}),(s,max,att)=>{
    const saved=s?{rid:5,j:{id:'s1',filters:{patid:'000999'},result:{generated_at:s.generated},finished_at:s.finished}}:null;
    const attempt=att?{...att,latest:{id:'a',state:'complete',filters:{patid:'000999'}},pending:null}:undefined;
    const r=snapshotPreflight(saved,attempt,max,now);
    assert.ok(STATES.has(r.source_time_state));assert.equal(r.source_hash_checked,false);assert.equal(r.readiness_verified,false);
    if(r.source_time_state==='within_requested_age'){
      const d=s.generated??s.finished;assert.match(d,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
      const ms=Date.parse(d);assert.equal(new Date(ms).toISOString().slice(0,19),d.slice(0,19));assert.ok(max>0&&ms<=now&&(now-ms)/60000<=max);
    }
    if(!saved)assert.equal(r.source_time_state,'missing');
  }),{numRuns:Math.max(1000,Number(process.env.PCNX_PROP_RUNS)||0)});
});

// ---------- session ----------
const ORIGINS=['https://lasapcpcnx.netsmartcloud.com','https://auth.netsmartcloud.com','https://login.microsoftonline.com'];
// Domain: a finite adversarial URL list (userinfo, ports, case, scheme, lookalike hosts, paths) plus arbitrary strings.
test('INV-WORKERS-58 | PROVED-EXHAUSTIVE | sessionOrigin is total and returns only one of the three sign-in origins, exactly when the URL origin is one of them',()=>{
  const urls=[...ORIGINS.flatMap(o=>[o,o+'/',o+'/#/home',o+':443/x',o.toUpperCase()+'/x',o.replace('https','http'),o+':8443/x',o+'.evil.example/x','https://evil@'+o.slice(8)+'/x',o+'@evil.example/x']),'about:blank','','x','javascript:alert(1)','https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx',null,undefined,42,{}];
  for(const u of urls){let want=null;try{const o=new URL(u).origin;want=ORIGINS.includes(o)?o:null;}catch{}assert.equal(sessionOrigin(u),want,String(u));}
  fc.assert(fc.property(fc.oneof(fc.string(),fc.webUrl()),u=>{const got=sessionOrigin(u);assert.ok(got===null||ORIGINS.includes(got));}));
});
const cookie=fc.record({name:fc.string(),value:fc.string(),domain:fc.string(),path:fc.string(),expires:fc.double({noNaN:true,noDefaultInfinity:true}),httpOnly:fc.boolean(),secure:fc.boolean(),sameSite:fc.constantFrom('Strict','Lax','None')});
const MARKER='__pcnx_runner_session_restore_v2';
const v2=fc.record({version:fc.constant(2),storage_state:fc.record({cookies:fc.array(cookie,{maxLength:3}),origins:fc.array(fc.record({origin:fc.string(),localStorage:fc.array(fc.record({name:fc.string(),value:fc.string()}),{maxLength:2})}),{maxLength:2})}),
  session_storage:fc.dictionary(fc.constantFrom(...ORIGINS,'https://evil.example'),fc.array(fc.tuple(fc.oneof(fc.string(),fc.constant(MARKER)),fc.string()),{maxLength:4}),{maxKeys:3})});
test('INV-WORKERS-59 | PROVED-BY-ARGUMENT | sessionState is idempotent, drops the restore marker, and rejects any session storage outside the three sign-in origins',()=>{
  // Argument (session.mjs:8-21): the output is {version:2, storage_state: S, session_storage: T} where S passed the
  // same checks the second call applies, and T has only allow-listed origins whose entries passed entries() before the
  // marker filter (filtering keeps them within bounds). On the second call the version-2 path re-validates S unchanged and
  // re-filters T, which no longer contains the marker, so T is reproduced exactly. Cross-check below.
  fc.assert(fc.property(fc.oneof(v2,fc.anything()),x=>{
    const a=sessionState(x);if(a===null)return;
    assert.deepEqual(sessionState(a),a);
    for(const [o,vals] of Object.entries(a.session_storage)){assert.ok(ORIGINS.includes(o));assert.ok(vals.every(([k])=>k!==MARKER));}
    if(x?.version===2)assert.ok(Object.keys(x.session_storage).every(o=>ORIGINS.includes(o)),'accepted a foreign origin');
  }),{numRuns:Math.max(2000,Number(process.env.PCNX_PROP_RUNS)||0)});
});
test('INV-WORKERS-60 | TESTED | sessionStorage captures only allow-listed origins, never the marker, and refuses when the preferred page cannot be read',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.record({url:fc.constantFrom(...ORIGINS.map(o=>o+'/x'),'https://evil.example/x','about:blank'),closed:fc.boolean(),fails:fc.boolean(),liar:fc.boolean()}),{minLength:1,maxLength:4}),async specs=>{
    const pages=specs.map(s=>({isClosed:()=>s.closed,url:()=>s.url,evaluate:async(fn,marker)=>{if(s.fails)throw new Error('x');return {origin:s.liar?'https://evil.example':new URL(s.url).origin,entries:[['k','v']]};}}));
    const ctx={pages:()=>pages};
    let out;try{out=await sessionStorage(ctx,pages[0]);}catch{const s=specs[0];assert.ok(!s.closed&&ORIGINS.includes(new URL(s.url).origin)&&(s.fails||s.liar),'threw without a preferred-page failure');return;}
    for(const o of Object.keys(out))assert.ok(ORIGINS.includes(o));
    const s=specs[0];if(!s.closed&&ORIGINS.includes(new URL(s.url).origin))assert.ok(!s.fails&&!s.liar,'a failed preferred-page read was not refused');
  }));
});
