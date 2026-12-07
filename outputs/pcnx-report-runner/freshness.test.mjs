import test,{after,mock} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {Store,key} from './store.mjs';
import {Queue} from './queue.mjs';
import {validate,provider,programs} from './report.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import {buildServer} from './mcp-server.mjs';
import {configureFreshness,configureLiveReuse,policyFor,savedSnapshot,pacificDay,pacificDayBounds,policyAllows,freshnessConfig,DEFAULT_POLICY} from './freshness.mjs';
import {callerSlug,withCaller} from './caller.mjs';
import {usageReport,ensureUsage,noteReuse,joinedBy} from './usage.mjs';
import {fetchRequest} from './cached-fetch.mjs';
import {sourceReadiness} from './source-readiness.mjs';
import {reports} from './catalog.mjs';

// All data below is invented. No real patients, sites or identifiers.
const census={report:'census',start_date:'2000-01-01',end_date:'2026-11-11',programs:['ALL']};
const f=(r=census)=>validate({...r,format:'csv'});
const ago=m=>new Date(Date.now()-m*60000).toISOString();
function saved(s,id,r=census,{mins=5,generated_at=ago(mins),extra={}}={}) {
  const filters=f(r),b={id,report:r.report,filters,generated_at,imported_at:generated_at,coverage_start:r.start_date,coverage_end:r.end_date,date_basis:'x',programs:filters.programs,sha256:'b'.repeat(64),source_file:`${id}.csv`,records:1,unique_clients:1,empty:false,...extra};
  s.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,r.report,key(filters),generated_at,JSON.stringify(b));
  s.save({id,filters,state:'complete',created_at:generated_at,started_at:generated_at,finished_at:generated_at,result:{snapshot_id:id}});return b;
}
const withStore=fn=>async()=>{const s=new Store(':memory:');ensureUsage(s);try{await fn(s);}finally{s.close();}};
// integ 0.18.45: tests whose fixtures are minutes or hours old run at Pacific midday, so a same-Pacific-day rule never depends on the
// wall clock (between 00:00 and 02:00 Pacific a 120-minute-old capture is from the previous day). Only Date is mocked.
const noon=()=>Date.parse(`${pacificDay(Date.now())}T20:00:00Z`);
const atNoon=fn=>async()=>{mock.timers.enable({apis:['Date'],now:noon()});try{await fn();}finally{mock.timers.reset();}};
const queue=s=>{const q=new Queue(s,{status:async()=>({state:'ready'})},'unused');q.paused=true;return q;};
after(()=>configureFreshness({}));

test('policy table: named defaults, 720/same-day for every other catalog report, none for billing or patient jobs',()=>{
  assert.deepEqual(policyFor('census'),{report:'census',minutes:360,same_day:true,source:'default'});
  assert.deepEqual(policyFor('authorization-status'),{report:'authorization-status',minutes:360,same_day:true,source:'default'});
  assert.equal(policyFor('discharge-reason').minutes,360);assert.equal(policyFor('discharge-reason').same_day,false);
  for(const r of ['progress-note-status','provider-services-closed','provider-services-submitted'])assert.equal(policyFor(r).minutes,180);
  for(const r of ['county-aid-code','financial-eligibility-change','medication-history','diagnosis-history'])assert.deepEqual([policyFor(r).minutes,policyFor(r).same_day],[720,true]);
  for(const r of ['eob-summary','check-eft','billing-auth-probe','patient-documents','historical-eligibility','report-discovery'])assert.equal(policyFor(r),null);
  assert.equal(Object.keys(DEFAULT_POLICY).length,6);
});

test('reuse within policy beats a smaller caller age and says so plainly',atNoon(withStore(s=>{
  saved(s,'cap',census,{mins:120});
  const q=queue(s),j=q.submit(f(),60,{requested_by:'Codex Dash'});
  assert.equal(j.id,'cap');assert.equal(j.reused,true);assert.equal(s.jobs().length,1);
  assert.equal(j.reuse.allowed_by,'report_policy');assert.equal(j.reuse.snapshot_id,'cap');assert.ok(Math.abs(j.reuse.age_minutes-120)<1);
  assert.equal(j.reuse.requested_max_age_minutes,60);assert.deepEqual(j.reuse.policy,{minutes:360,same_day:true,source:'default'});
  // Dec 5 2026: live_reuse defaults to "policy", so mode live may return this same capture; the message names max_age_minutes 0
  // only. With live_reuse "off" (end of this test) live always exports and the message still offers it, as before.
  assert.match(j.reuse.message,/Reused the saved export captured .* \(1\d\d(\.\d)? minutes old\).*census freshness policy \(360 min, same Pacific day\)\. For fresh data use max_age_minutes 0\.$/);
  const caller=s.stmt("SELECT requested_by,kind,d FROM usage_events").all();assert.equal(caller.length,1);assert.equal(caller[0].requested_by,'codex-dash');assert.equal(JSON.parse(caller[0].d).allowed_by,'report_policy');
  // Inside the caller's own age the old rule applies and is named.
  assert.equal(q.submit(f(),180).reuse.allowed_by,'requested_max_age');
  try{configureLiveReuse({live_reuse:'off'});assert.match(q.submit(f(),60).reuse.message,/census freshness policy \(360 min, same Pacific day\)\. For fresh data use mode live, or max_age_minutes 0\.$/);}finally{configureLiveReuse({});}
})));

test('max_age_minutes 0 and live force a fresh export; policy 0 restores the old rule',atNoon(withStore(s=>{
  saved(s,'cap',census,{mins:2});const q=queue(s);
  const a=q.submit(f(),0);assert.notEqual(a.id,'cap');assert.equal(a.reused,undefined);
  const b=q.submit(f(),0);assert.equal(b.id,a.id,'an identical pending job is still shared');
  const c=q.submit(f(),0,{coalesce:false});assert.notEqual(c.id,a.id,'live never reuses');
  s.save({...s.job(a.id),state:'failed',code:'X'});s.save({...s.job(c.id),state:'failed',code:'X'}); // later failures block reuse (existing rule)
  assert.equal(savedSnapshot(s,f(),60),null);
})));

test('policy 0 for a report restores the previous max_age rule for it',atNoon(withStore(s=>{
  saved(s,'cap',census,{mins:120});
  configureFreshness({freshness_policy:{reports:{census:0}}});
  try{assert.equal(savedSnapshot(s,f(),60),null);assert.equal(savedSnapshot(s,f(),180).reuse.allowed_by,'requested_max_age');}finally{configureFreshness({});}
  configureFreshness({freshness_policy:{enabled:false}});
  try{assert.equal(savedSnapshot(s,f(),60),null);assert.equal(policyFor('census').source,'disabled');}finally{configureFreshness({});}
})));

test('never reuses across window, programs, date basis or format, nor an unvalidated history capture',atNoon(withStore(s=>{
  saved(s,'cap',census,{mins:30});
  for(const r of [{...census,start_date:'2001-01-01'},{...census,end_date:'2026-11-10'},{...census,programs:[programs[0]]}])assert.equal(savedSnapshot(s,f(r),1),null);
  assert.equal(savedSnapshot(s,{...f(),format:'xlsx'},1),null);
  const auth={report:'authorization-status',start_date:'2020-01-01',end_date:'2026-11-11',programs:['ALL'],date_basis:'authorization-end'};
  saved(s,'auth',auth,{mins:30});assert.equal(savedSnapshot(s,f(auth),1).job.id,'auth');assert.equal(savedSnapshot(s,f({...auth,date_basis:'authorization-entry'}),1),null);
  const med={report:'medication-history',start_date:'2026-01-01',end_date:'2026-11-11',programs:['ALL']};
  saved(s,'med',med,{mins:30});assert.equal(savedSnapshot(s,f(med),1),null,'history without saved quality');
  saved(s,'med2',med,{mins:20,extra:{quality:{source_rows:1,entries:1}}});assert.equal(savedSnapshot(s,f(med),1).job.id,'med2');
})));

test('same Pacific day boundary at midnight (and daylight-saving bounds)',withStore(s=>{
  // 23:50 PST on Nov 10 2026 is 07:50Z on Nov 11.
  saved(s,'late',census,{generated_at:'2026-11-11T07:50:00.000Z'});
  const dis={...census,report:'discharge-reason',start_date:'2020-01-01'};saved(s,'dis',dis,{generated_at:'2026-11-11T07:50:00.000Z'});
  mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-11T07:58:00Z')});
  try{
    assert.equal(pacificDay(Date.now()),'2026-11-10');
    assert.equal(savedSnapshot(s,f(),5)?.reuse.allowed_by,'report_policy','8 minutes old, same Pacific day');
    mock.timers.setTime(Date.parse('2026-11-11T08:10:00Z'));
    assert.equal(pacificDay(Date.now()),'2026-11-11');
    assert.equal(savedSnapshot(s,f(),5),null,'20 minutes old but captured yesterday (Pacific): census needs today');
    assert.equal(savedSnapshot(s,f(dis),5)?.reuse.allowed_by,'report_policy','discharge-reason has no same-day rule');
    assert.equal(savedSnapshot(s,f(),30)?.reuse.allowed_by,'requested_max_age','an explicit larger caller age still applies');
  }finally{mock.timers.reset();}
  assert.equal(policyAllows({minutes:360,same_day:true},Date.parse('2026-11-11T07:59:59Z'),Date.parse('2026-11-11T08:00:00Z')),false);
  assert.equal(policyAllows({minutes:360,same_day:true},Date.parse('2026-11-11T08:00:00Z'),Date.parse('2026-11-11T13:59:00Z')),true);
  assert.deepEqual(pacificDayBounds('2026-11-01').map(t=>new Date(t).toISOString()),['2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z']);
  assert.deepEqual(pacificDayBounds('2026-03-08').map(t=>new Date(t).toISOString()),['2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z']);
}));

test('auto fetch, window plan and readiness follow the policy; readiness max 0 stays fresh-required',atNoon(withStore(s=>{
  saved(s,'cap',census,{mins:120});
  const x=withCaller('script-a',()=>fetchRequest(s,{...census,max_age_minutes:60}));
  assert.equal(x.saved.id,'cap');assert.equal(x.reuse.allowed_by,'report_policy');
  assert.equal(s.stmt('SELECT requested_by FROM usage_events').get().requested_by,'script-a');
  assert.equal(fetchRequest(s,{...census,max_age_minutes:0}).saved,undefined);
  let r=sourceReadiness(s,{requests:[census],max_age_minutes:60}).requests[0];
  assert.equal(r.ready,true);assert.ok(r.reasons.includes('source_within_report_freshness_policy'));assert.equal(r.source.allowed_by,'report_policy');assert.deepEqual(r.source.freshness_policy,{minutes:360,same_day:true});
  r=sourceReadiness(s,{requests:[census],max_age_minutes:0}).requests[0];assert.equal(r.ready,false);assert.ok(r.reasons.includes('fresh_export_required'));assert.equal(r.refresh_request.max_age_minutes,0);
  // Note windows: each ≤31-day part is reused by its own exact window only.
  const notes={report:'progress-note-status',start_date:'2026-09-01',end_date:'2026-10-31',programs:['ALL']};
  saved(s,'sep',{...notes,end_date:'2026-10-01'},{mins:150});
  const plan=fetchRequest(s,{...notes,max_age_minutes:60}).plan;
  assert.deepEqual(plan.parts.map(p=>p.state),['saved','missing']);assert.equal(plan.parts[0].snapshot_id,'sep');
})));

test('caller tag: stored on new jobs, never keyed; joins record the extra caller',withStore(s=>{
  const q=queue(s),doc={report:'patient-documents',action:'lookup',query:'invented',programs:['ALL']};
  const a=withCaller('codex-reminder',()=>q.submit(doc));assert.equal(s.job(a.id).requested_by,'codex-reminder');
  const b=q.submit(doc,0,{requested_by:'internal-db'});assert.equal(b.id,a.id);assert.equal(b.reused,true);assert.equal(b.reuse,undefined);
  withCaller(undefined,()=>q.submit(doc));
  assert.deepEqual(joinedBy(s,a.id),[{requested_by:'internal-db',joins:1},{requested_by:'unknown',joins:1}]);
  assert.equal(s.jobs().length,1);assert.equal(key(s.job(a.id).filters),key(doc));
  assert.equal(q.submit({...doc,query:'other'}).requested_by,'unknown');
  assert.equal(callerSlug('  Codex: Daily Check!! '),'codex-daily-check');assert.equal(callerSlug(''),null);assert.equal(callerSlug(7),null);assert.equal(callerSlug('x'.repeat(90)).length,48);
}));

test('usage numbers from invented job metadata: groups, failures, reuse, waits, long runs, repeated windows',withStore(s=>{
  const day='2026-11-10',at=(h,m=0,sec=0)=>new Date(Date.parse(`${day}T08:00:00Z`)+((h*60+m)*60+sec)*1000).toISOString(); // Pacific hour h (PST = UTC-8)
  const job=(id,by,state,{h,wait=10,run=262,code,r=census,action}={})=>s.save({id,filters:{...f(r),...(action?{action}:{})},state,requested_by:by,...(code?{code}:{}),created_at:at(h),started_at:new Date(Date.parse(at(h))+wait*1000).toISOString(),finished_at:new Date(Date.parse(at(h))+(wait+run)*1000).toISOString()});
  job('c1','codex-a','complete',{h:7,wait:10});job('c2','codex-a','complete',{h:9,wait:20});job('c3','codex-a','complete',{h:11,wait:30});
  job('c4','codex-b','failed',{h:12,code:'PCNX_TIMEOUT',run:700});job('c5','codex-b','failed',{h:13,code:'SIGN_IN_REQUIRED',run:5});
  s.save({id:'old',filters:f(),state:'complete',created_at:at(14),started_at:at(14,1),finished_at:at(14,5)}); // pre-tag job
  job('d1','codex-a','complete',{h:15,r:{...census,start_date:'2025-01-01'}});
  s.save({id:'p1',filters:{report:'patient-documents',action:'chart',patid:'999',programs:['ALL']},state:'complete',requested_by:'claude-code',created_at:at(16),started_at:at(16,0,5),finished_at:at(16,1)});
  job('y1','codex-a','complete',{h:-2}); // previous Pacific day: excluded
  mock.timers.enable({apis:['Date'],now:Date.parse(at(17))});
  try{noteReuse(s,f(),{allowed_by:'report_policy',snapshot_id:'c3',age_minutes:90,policy:{minutes:360}},'codex-a');noteReuse(s,f(),{allowed_by:'requested_max_age',snapshot_id:'c3'},'codex-b');}finally{mock.timers.reset();}
  const u=usageReport(s,{from:day,to:day,long_running_minutes:10},Date.parse(at(17)));
  assert.equal(u.totals.jobs,8);assert.equal(u.totals.completed,6);assert.equal(u.totals.failed,2);assert.equal(u.totals.reused,2);assert.equal(u.totals.reused_by_policy,1);assert.equal(u.totals.long_running,1);
  const g=(by,kind)=>u.by_day_caller_kind.find(x=>x.requested_by===by&&x.kind===kind);
  const a=g('codex-a','census');assert.equal(a.day,day);assert.equal(a.jobs,4);assert.equal(a.reused,1);assert.equal(a.reused_by_policy,1);assert.equal(a.browser_seconds,4*262);
  assert.deepEqual(a.queue_wait_seconds,{median:10,p90:30,samples:4});
  const b=g('codex-b','census');assert.deepEqual(b.failed_by_code,{PCNX_TIMEOUT:1,SIGN_IN_REQUIRED:1});assert.equal(b.long_running,1);assert.equal(b.reused,1);
  assert.equal(g('unknown','census').jobs,1);assert.equal(g('claude-code','patient-documents:chart').jobs,1);
  assert.equal(u.most_repeated_windows.length,1);const w=u.most_repeated_windows[0];
  assert.deepEqual([w.report,w.start_date,w.end_date,w.exports,w.repeated_exports,w.max_per_day,w.days],['census','2000-01-01','2026-11-11',6,5,6,1]);assert.deepEqual(w.callers,['codex-a','codex-b','unknown']);
  assert.ok(!JSON.stringify(u).includes('999'),'no patient fields in usage output');
  assert.throws(()=>usageReport(s,{from:'2026-11-10',to:'2026-11-01'}),e=>e.code==='INVALID_QUERY');
  assert.throws(()=>usageReport(s,{from:'2026-01-01',to:'2026-11-01'}),/92 days/);
  assert.throws(()=>usageReport(s,{patid:'1'}),e=>e.code==='INVALID_QUERY');
}));

test('usage stays fast on a store the size of the live one (10,300 jobs) and reads no rows',withStore(s=>{
  const ins=s.db.prepare('INSERT INTO jobs VALUES (?,?,?,?)'),t0=Date.parse('2026-10-21T15:00:00Z');s.db.exec('BEGIN');
  for(let i=0;i<10300;i++){const c=new Date(t0+i*180000).toISOString(),j={id:`j${i}`,filters:f({...census,end_date:'2026-11-0'+(1+i%9)}),state:i%9?'complete':'failed',code:i%9?undefined:'PCNX_TIMEOUT',requested_by:['a','b','c','d','e','f'][i%6],created_at:c,started_at:c,finished_at:new Date(t0+i*180000+262000).toISOString(),performance:{report_download_ms:227000}};ins.run(j.id,key(j.filters),j.state,JSON.stringify(j));}
  s.db.exec('COMMIT');
  const started=performance.now(),u=usageReport(s,{from:'2026-10-21',to:'2026-11-11'});const ms=performance.now()-started;
  assert.equal(u.totals.jobs,10300);assert.ok(ms<3000,`usage took ${Math.round(ms)} ms`);
  const src=readFileSync(new URL('./usage.mjs',import.meta.url),'utf8')+readFileSync(new URL('./freshness.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(src,/\b(FROM|JOIN)\s+(rows|history_entries)\b/i,'usage and freshness never query rows or history entries');
}));

test('config: overrides, partial objects and invalid entries (ignored, reported, defaults kept)',()=>{
  try{
    const c=configureFreshness({freshness_policy:{default:{minutes:600},reports:{census:{minutes:240},'progress-note-status':{same_day:true},'county-aid-code':5000,'Bad Id':1,'problem-list-reminder':90},extra:1}});
    assert.equal(policyFor('census').minutes,240);assert.equal(policyFor('census').same_day,true);assert.equal(policyFor('census').source,'config');
    assert.deepEqual([policyFor('progress-note-status').minutes,policyFor('progress-note-status').same_day],[180,true]);
    assert.equal(policyFor('county-aid-code').minutes,600);assert.equal(policyFor('diagnosis-history').minutes,600);
    assert.equal(c.errors.length,3);assert.ok(c.errors.some(e=>/county-aid-code/.test(e)));assert.ok(c.errors.some(e=>/extra/.test(e)));
    assert.equal(configureFreshness({freshness_policy:[]}).errors.length,1);assert.equal(policyFor('census').minutes,360);
  }finally{configureFreshness({});}
  assert.deepEqual(freshnessConfig().errors,[]);
});

// End to end through the HTTP routes that scripts and internal-db use, with an invented export runner.
const dirs=[];after(()=>Promise.all(dirs.map(d=>rm(d,{recursive:true,force:true}))));
async function server(){
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-fresh-')),downloads=path.join(stateDir,'downloads');dirs.push(stateDir);await mkdir(downloads);
  const ctl={calls:0};
  const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async(fl,id)=>{
    ctl.calls++;const csv='"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"00001","Invented Person","Invented Site","Active","1/1/2026",""\r\n';
    const result={name:`${id}.csv`,format:'csv',records:1,bytes:Buffer.byteLength(csv),empty:false,programs:fl.programs,warnings:[]};
    await writeFile(path.join(downloads,result.name),csv);await writeFile(path.join(downloads,result.name+'.json'),JSON.stringify({...fl,...result,provider,generated_at:new Date().toISOString()}));return result;
  }};
  const app=await createServer({port:0,stateDir,downloads,runner});
  const call=async(url,body,extra={})=>{const r=await fetch(app.base+url,{method:body===undefined?'GET':'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json',...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};};
  return {app,ctl,call};
}

test('HTTP: refresh/fetch reuse by policy, header and body caller tags, forced refresh, usage and status freshness',atNoon(async()=>{
  const x=await server();try{
    const a=(await x.call('/api/data/refresh',census,{'X-PCNX-Requested-By':'Codex-Daily'})).data;await x.app.queue.wait(a.id);
    assert.equal((await x.call(`/api/jobs/${a.id}`)).data.requested_by,'codex-daily');
    // Make the capture 2 hours old (same Pacific day unless the suite runs just after midnight).
    const old=new Date(Date.now()-120*60000).toISOString(),b=x.app.store.batch(a.id);
    x.app.store.stmt('UPDATE batches SET at=?,d=? WHERE id=?').run(old,JSON.stringify({...b,generated_at:old}),a.id);
    const sameDay=pacificDay(Date.parse(old))===pacificDay(Date.now());
    const r=(await x.call('/api/data/fetch',{...census,max_age_minutes:60,requested_by:'internal-db'})).data;
    if(sameDay){
      assert.equal(r.id,a.id);assert.equal(r.reused,true);assert.equal(r.read_mode,'saved_snapshot');assert.equal(r.live_refresh_performed,false);
      assert.equal(r.reuse.allowed_by,'report_policy');assert.equal(r.reuse.captured_at,old);assert.equal(x.ctl.calls,1);
      const q=(await x.call('/api/data/refresh',{...census,max_age_minutes:60})).data;assert.equal(q.reuse.allowed_by,'report_policy');assert.equal(x.ctl.calls,1);
    }
    const c=(await x.call('/api/data/refresh',{...census,max_age_minutes:0})).data;assert.notEqual(c.id,a.id);await x.app.queue.wait(c.id);assert.equal(x.ctl.calls,2);
    assert.equal((await x.call('/api/jobs/read',{ids:[c.id]})).data.jobs[0].requested_by,'unknown');
    // A body label that is not a string is ignored, never rejected.
    assert.equal((await x.call('/api/data/readiness',{requests:[census],requested_by:42})).status,200);
    const u=(await x.call('/api/usage',{})).data;
    assert.equal(u.read_only,true);assert.equal(u.totals.jobs,2);assert.equal(u.totals.reused,sameDay?2:0);
    if(sameDay)assert.ok(u.by_day_caller_kind.some(g=>g.requested_by==='internal-db'&&g.reused===1));
    const st=(await x.call('/api/status')).data,cen=st.freshness.reports.find(z=>z.report==='census');
    assert.equal(cen.snapshot_id,c.id);assert.equal(cen.captured_today,true);assert.equal(cen.within_policy,true);assert.ok(cen.age_minutes<=1);
    assert.equal(st.freshness.reports.find(z=>z.report==='county-aid-code').latest_capture_at,null);assert.deepEqual(st.freshness.policy_errors,[]);
    assert.equal((await x.call('/api/usage',{from:'bad'})).status,400);
    const fr=(await x.call('/api/freshness')).data;assert.ok(['policy','off'].includes(st.freshness.live_reuse));assert.equal(st.freshness.live_reuse,fr.live_reuse); // Dec 5 2026: pcnx_status shows the live_reuse mode, the same one /api/freshness shows
    assert.equal(fr.reports.find(z=>z.report==='census').snapshot_id,c.id);assert.equal(fr.freshness_policy.policies.length,reports.length); // integ 0.18.45: one policy per catalog report (12 with workstream B's two)
  }finally{await x.app.close();}
}));

test('MCP: requested_by is stripped from tool arguments and sent as a header; default is env, then client name',async()=>{
  const seen=[],api=async(url,body,opts)=>{seen.push({url,body,by:opts?.requestedBy});return url==='/api/data/refresh'?{id:'11111111-1111-4111-8111-111111111111',state:'queued'}:{ok:true};};
  const connect=async(env,name)=>{
    const prev=process.env.PCNX_REQUESTED_BY;if(env===undefined)delete process.env.PCNX_REQUESTED_BY;else process.env.PCNX_REQUESTED_BY=env;
    try{const s=buildServer({api,toolset:'compact'}),[ct,st]=InMemoryTransport.createLinkedPair();await s.connect(st);const c=new Client({name,version:'1'});await c.connect(ct);return c;}
    finally{if(prev===undefined)delete process.env.PCNX_REQUESTED_BY;else process.env.PCNX_REQUESTED_BY=prev;}
  };
  const args={mode:'refresh',report:'census',start_date:'2000-01-01',end_date:'2026-11-11'};
  let c=await connect(undefined,'Codex MCP Client');
  try{
    await c.callTool({name:'pcnx_report',arguments:args});await c.callTool({name:'pcnx_report',arguments:{...args,requested_by:'Monday Dash'}});await c.callTool({name:'pcnx_status',arguments:{}});
    const usage=await c.callTool({name:'pcnx_usage',arguments:{from:'2026-11-10'}});assert.ok(!usage.isError);
  }finally{await c.close();}
  assert.deepEqual(seen.map(x=>x.by),['codex-mcp-client','monday-dash','codex-mcp-client','codex-mcp-client']);
  assert.ok(seen.every(x=>!('requested_by' in (x.body??{}))));assert.deepEqual(seen[3],{url:'/api/usage',body:{from:'2026-11-10'},by:'codex-mcp-client'});
  seen.length=0;c=await connect('rbh-roster-job','whatever');
  try{await c.callTool({name:'pcnx_report',arguments:args});}finally{await c.close();}
  assert.equal(seen[0].by,'rbh-roster-job');
  // Dec 5 2026: the legacy toolset (no requested_by field; calls tagged by the client name) was removed in 0.19.0; its check went with it.
});
