// Workstream L (Nov 12 2026): authorization blank-program scope, derived status/site columns, changes-since volatile
// columns, SAPC worklist rules. Invented data only; local headless page for the export (every URL is routed, no network).
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Runner,validate,origin,provider,programs} from './report.mjs';
import {reportById} from './catalog.mjs';
import {Store,key} from './store.mjs';
import {verifiedCatalogScopeFixture} from './patient-scope.fixture.mjs';
import {Queue} from './queue.mjs';
import {authorizationScope} from './authorization-scope.mjs';
import {savedChanges,volatileColumns} from './saved-changes.mjs';
import {worklist} from './worklists.mjs';
import {addBusinessDays,businessDaysBetween,authorizationGroup,problemListGroup,submissionWindow} from './worklist-rules.mjs';
import {patientSource} from './source-context.mjs';
import {createServer} from './server.mjs';
import {sheetPath,workbookParts,zipWorkbook} from './workbook-fixture.mjs';

const at='2026-11-12T16:00:00.000Z';
let n=0;
function put(store,report,filters,columns,rows,{id=`L-${report}-${++n}`,generated_at=at,patid=r=>r[columns[0]]}={}){
  const f={report,format:'csv',...filters},b={id,report,filters:f,generated_at,imported_at:generated_at,records:rows.length,columns,sha256:String(n).padStart(64,'0'),empty:!rows.length};
  const result={snapshot_id:id,...verifiedCatalogScopeFixture(b)};
  store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(f),generated_at,JSON.stringify(b));
  const ins=store.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');
  rows.forEach((r,i)=>ins.run(id,i,String(patid(r)),String(r.Program??''),String(r.__status??''),String(r.__loc??''),r.__end??null,JSON.stringify(Object.fromEntries(columns.map(c=>[c,r[c]??''])))));
  store.save({id,state:'complete',filters:f,result});
  return b;
}

// ---------- 1. Authorization Request Status with the Program control left blank ----------
const auth={report:'authorization-status',start_date:'2026-10-01',end_date:'2026-10-02',date_basis:'authorization-end',format:'csv'};
test('BLANK is an explicit scope for authorization-status only, distinct from ALL in the request identity', () => {
  const blank=validate({...auth,programs:['BLANK']}),all=validate({...auth,programs:['ALL']});
  assert.deepEqual(blank.programs,['BLANK']);assert.notEqual(key(blank),key(all));
  for(const programs_ of [['BLANK','ALL'],['BLANK',programs[0]],['blank']])assert.throws(()=>validate({...auth,programs:programs_}),e=>e.code==='INVALID_PROGRAMS');
  assert.throws(()=>validate({report:'census',start_date:'2026-01-01',end_date:'2026-01-02',programs:['BLANK']}),e=>e.code==='INVALID_PROGRAMS');
  assert.throws(()=>validate({report:'medication-history',start_date:'2026-01-01',end_date:'2026-01-02',programs:['BLANK']}),e=>e.code==='INVALID_PROGRAMS');
});

const spec=reportById('authorization-status'),vo='https://lasapcnx.netsmartcloud.com';
const authCsv='"Authorization Request Status Report"\r\n"Member ID","Program","Request Status","Begin Date","End Date","Auth No."\r\n"90001","","Approved","09/01/2026","10/01/2026","A-1"\r\n';
const shell='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button>';
const home=shell+`<input aria-label="What can I help you find?"><div role="row"><button>Undock ${spec.form}</button><span onclick="window.form()">${spec.form}</span></div>`;
const opts=programs.slice(0,2).map(p=>`<div role="option" class="">${p}</div>`).join('');
const form=shell+`<button onclick="window.home()">Discard</button><button id="nxSubmitButton_${spec.form_id}" onclick="window.run()">Process</button><button>${spec.provider} Clear</button><div role="option" class="ui-state-highlight">${provider}</div>${opts}<input aria-label="${spec.patient}"><input aria-label="${spec.start}"><input aria-label="${spec.end}">`
  +`<div class="p-dropdown"><input role="combobox" aria-label="Date Selector"><span class="p-dropdown-label">Data Entry Date</span>
    <button aria-label="dropdown trigger" onclick="basisOption.hidden=false">v</button>
    <div id="basisOption" role="option" hidden onclick="document.querySelector('.p-dropdown-label').textContent=this.textContent;this.hidden=true">End Date of Auth</div></div>`
  +`<button>${spec.program} Clear</button><button onclick="window.allClicked=(window.allClicked||0)+1;document.querySelectorAll('[role=option]').forEach(o=>{if(o.textContent.startsWith('DIVI '))o.className='ui-state-highlight'})">${spec.program} All</button>`;
const dialog=`<div role="alertdialog" aria-label="Form Return"><p>${spec.form} has completed. Do you wish to return to form?</p><button onclick="window.form()">Yes</button></div>`;
const main=`<script>window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};window.form=()=>{location.hash='/form/report';document.body.innerHTML=${JSON.stringify(form)}};window.run=()=>{window.ranWith=[...document.querySelectorAll('[role=option].ui-state-highlight')].map(o=>o.textContent);document.body.innerHTML=${JSON.stringify(dialog)};window.open('${vo}/AvatarNX-ReportViewer/View.aspx?synthetic')};onload=home;</script>`;
const controls='<button onclick="document.querySelector(\'#options\').hidden=false">Export</button><iframe id="report_iframe" src="/heading"></iframe><div id="options" hidden><select id="FormatOptions"><option>Separated Values (CSV)</option></select><input id="Delimiter"><input id="Separator"><label><input type="radio">Isolate Page/Report Sections</label><label><input type="radio">Isolate Group Sections</label><label><input type="checkbox">Preserve Date Formatting</label><label><input type="checkbox">Preserve Number Formatting</label><button onclick="location.href=\'/download\'">Ok</button></div>';
const xlsxControls=`<button onclick="options.hidden=false">Export</button><iframe id="report_iframe" src="/heading"></iframe>
  <div id="options" hidden><select id="FormatOptions"><option>Microsoft Excel Record (XLSX)</option></select>
  <select id="Widths"><option>Details</option><option>Page Header</option></select>
  <label><input type="checkbox">Export object formatting</label>
  <label><input type="checkbox">Maintain relative object position</label>
  <label><input type="checkbox">Maintain column alignment</label>
  <button onclick="location.href='/download'">Ok</button></div>`;
async function exportFixture(t,{format='csv',download=()=>authCsv}={}){
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking',
    '--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const ctx=await browser.newContext({acceptDownloads:true,serviceWorkers:'block'});
  const xlsx=format==='xlsx';
  await ctx.routeWebSocket('**/*',ws=>ws.close());
  await ctx.route('**/*',route=>{const u=new URL(route.request().url());
    if(u.pathname==='/download')return route.fulfill({contentType:xlsx?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'text/csv',
      headers:{'Content-Disposition':`attachment; filename="synthetic.${format}"`},body:download()});
    return route.fulfill({contentType:'text/html',body:u.origin===origin?main:u.pathname==='/controls'?(xlsx?xlsxControls:controls):u.pathname==='/heading'?'<p>Date Range: 10/01/2026 - 10/02/2026 End Date of Auth</p>':'<iframe id="Viewer" src="/controls"></iframe>'});});
  const p=await ctx.newPage();await p.goto(origin+'/#/home');await p.getByRole('button',{name:'Logout',exact:true}).waitFor();
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-l-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const r=new Runner(dir);Object.assign(r,{ctx,page:p,browser,headless:true,auth:{saved:false,cfg:{reuse_session:true},vault:{save:async()=>{}}}});
  return {r,p,dir};
}
test('export: BLANK leaves the Program control empty (All never clicked); ALL still clicks All; saved scopes stay separate', async t => {
  const f=await exportFixture(t,{download:()=>authCsv.replace('\r\n','\r\n"Program(s): All"\r\n')}),
    store=new Store(':memory:'),q=new Queue(store,f.r,f.dir);
  t.after(async()=>{q.closing=true;while(q.busy)await new Promise(r=>setTimeout(r,10));store.close();});
  const blankJob=q.submit(validate({...auth,programs:['BLANK']})),blank=await q.wait(blankJob.id);
  assert.equal(blank.state,'complete',blank.message);
  assert.equal(await f.p.evaluate(()=>window.allClicked??0),0);
  const meta=JSON.parse(await readFile(path.join(f.dir,blank.result.name+'.json'),'utf8'));
  assert.deepEqual(meta.programs,['BLANK']);assert.match(meta.program_selection,/left blank/);
  const b=store.batch(blank.result.snapshot_id);assert.deepEqual(b.filters.programs,['BLANK']);
  assert.equal(store.latest('authorization-status'),undefined,'a BLANK capture is never the default ALL source');
  assert.equal(store.cached(validate({...auth,programs:['ALL']}),60),null,'an ALL request never reuses the BLANK capture');
  assert.equal(patientSource(store,'authorizations').state,'missing');
  const allJob=q.submit(validate({...auth,programs:['ALL']})),all=await q.wait(allJob.id);
  assert.equal(all.state,'complete',all.message);assert.equal(await f.p.evaluate(()=>window.allClicked??0),1);
  assert.equal(store.latest('authorization-status').id,all.result.snapshot_id);
  assert.equal(store.cached(validate({...auth,programs:['BLANK']}),60).id,blank.id);
  assert.equal(store.cached(validate({...auth,programs:['ALL']}),60).id,all.id);
  assert.notEqual(blank.id,all.id);
});

test('blank-program XLSX uses the captured job scope in restart and completed-file read', {timeout:90000}, async t=>{
  let label='All';
  const output=value=>zipWorkbook({...workbookParts,[sheetPath]:workbookParts[sheetPath].replace('Synthetic &amp; small',`Program(s): ${value}`)});
  const {r,dir}=await exportFixture(t,{format:'xlsx',download:()=>output(label)});
  const store=new Store(':memory:'),q=new Queue(store,r,dir),captured=new Map(),run=r.run.bind(r);
  t.after(()=>store.close());
  r.run=(filters,id,...args)=>{captured.set(id,structuredClone(store.job(id)));return run(filters,id,...args);};
  const request=programs_=>({...auth,format:'xlsx',programs:programs_});
  const blank=await q.wait(q.submit(request(['BLANK'])).id,{timeoutMs:20000});
  const all=await q.wait(q.submit(request(['ALL'])).id,{timeoutMs:20000});
  for(const j of [blank,all])assert.equal(j.state,'complete',JSON.stringify(j.report_failure));
  assert.deepEqual(blank.result.programs,['BLANK']);
  assert.notEqual(blank.id,all.id);

  const privateDir=path.join(dir,'private');
  await mkdir(privateDir);
  const open=()=>new Store(path.join(privateDir,'reports.sqlite'));
  const seed=rows=>{const s=open();try{rows.forEach(j=>s.save(j));}finally{s.close();}};
  const read=async ids=>{
    const replays=[];
    const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async(_,id)=>{replays.push(id);}};
    const ownershipKernel={lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})};
    const app=await createServer({port:0,stateDir:dir,downloads:dir,runner,ownershipKernel,browserWorkers:1,
      alertWebhook:'',workflowBridge:{close:async()=>{}}});
    try{
      const rows=[];
      for(const id of ids){
        const job=app.store.job(id),res=await fetch(app.base+`/api/jobs/${id}/download`,{headers:{'X-PCNX-Token':app.token}});
        rows.push({state:job.state,code:job.code??null,http:res.status,exact:Buffer.from(await res.arrayBuffer()).equals(output('All'))});
      }
      assert.deepEqual(replays,[]);
      return rows;
    }finally{await app.close({forceWorkerReview:true});}
  };
  seed([blank,all]);
  const completed=await read([blank.id,all.id]);
  seed([captured.get(blank.id),captured.get(all.id)]);
  const recovered=await read([blank.id,all.id]),again=await read([blank.id,all.id]);
  t.diagnostic(JSON.stringify({capture:[blank.state,all.state],completed,recovered,again}));
  const complete={state:'complete',code:null,http:200,exact:true};
  for(const pair of [completed,recovered,again])assert.deepEqual(pair,[complete,complete]);

  label='Fictional Other Program';
  const badStore=new Store(':memory:'),other=new Queue(badStore,r,dir);
  t.after(()=>badStore.close());
  const bad=await other.wait(other.submit(request(['BLANK'])).id,{timeoutMs:20000});
  assert.equal(bad.code,'REPORT_MISMATCH');
  assert.equal(bad.result,undefined);
});

test('authorizationScope reports counts only: rows, distinct numbers, only-in-blank and their empty Program', () => {
  const store=new Store(':memory:');
  try{
    assert.equal(authorizationScope(store,{}).state,'source_not_captured');
    const cols=['Member ID','Program','Request Status','Begin Date','End Date','Auth No.','Authorization Level Of Care'];
    const row=(id,prog,num,status='Approved',loc='ASAM 1.0')=>({'Member ID':id,Program:prog,'Request Status':status,'Begin Date':'09/01/2026','End Date':'10/01/2026','Auth No.':num,'Authorization Level Of Care':loc});
    const f={start_date:'2026-01-01',end_date:'2026-11-12',date_basis:'authorization-entry'};
    put(store,'authorization-status',{...f,programs:['ALL']},cols,[row('901','DIVI X','N1'),row('902','DIVI X','N2'),row('903','DIVI Y','')]);
    put(store,'authorization-status',{...f,start_date:'2025-01-01',programs:['BLANK']},cols,[row('901','DIVI X','N1')]);
    assert.equal(authorizationScope(store,{}).state,'source_not_captured','a BLANK capture with another window has no ALL partner');
    put(store,'authorization-status',{...f,programs:['BLANK']},cols,[row('901','DIVI X','N1'),row('902','DIVI X','N2'),row('903','DIVI Y',''),row('904','','N4','Approved','RBH - Recovery Bridge Housing'),row('904','','N4','Approved','RBH - Recovery Bridge Housing'),row('905','DIVI Y','N5','Denied Something'),row('906','','')]);
    const r=authorizationScope(store,{});
    assert.equal(r.state,'compared');
    assert.deepEqual([r.blank.rows,r.blank.distinct_authorization_numbers,r.blank.empty_program_rows,r.all.rows,r.all.distinct_authorization_numbers],[7,4,3,3,2]);
    assert.deepEqual(r.only_in_blank,{authorization_numbers:2,rows:3,authorization_numbers_with_empty_program:1,rows_with_empty_program:2,rows_by_request_status:{Approved:2,'Denied Something':1},rows_by_level_of_care:{'RBH - Recovery Bridge Housing':2,'ASAM 1.0':1},rows_without_authorization_number:1,rows_without_authorization_number_with_empty_program:1});
    assert.deepEqual(r.only_in_all,{authorization_numbers:0,rows:0});
    const text=JSON.stringify(r);for(const s of ['901','904','N4','N5'])assert.ok(!text.includes(`"${s}"`),'no identifiers or numbers in the output');
    assert.throws(()=>authorizationScope(store,{other:1}),e=>e.code==='INVALID_QUERY');
  }finally{store.close();}
});

// ---------- 2. Derived status/site columns ----------
async function ingest(store,dir,report,columns,rows,extra={}){
  const f={report,start_date:'2026-10-01',end_date:'2026-10-31',programs:['ALL'],format:'csv',...extra},s=reportById(report),id=`ing-${++n}`,name=`${report}_${id}.csv`;
  const q=v=>`"${String(v).replace(/"/g,'""')}"`,csv=[q(s.id==='census'?'Census Report':s.form),...(s.status?[q('Batch Status: '+s.status)]:[]),columns.map(q).join(','),...rows.map(r=>columns.map(c=>q(r[c]??'')).join(','))].join('\r\n')+'\r\n';
  const j={id,filters:f,state:'running',attempts:1,last_started_at:new Date().toISOString(),result:{name,records:rows.length,format:'csv'}};
  const file=path.join(dir,name);
  const meta={...f,...j.result,provider,generated_at:new Date().toISOString(),programs:['ALL']};
  if(report==='discharge-reason'||report==='progress-note-status'){
    const {catalogProofFor,jobAttempt,stageCatalog,publishCatalog}=await import('./catalog-evidence.mjs');
    const proof=catalogProofFor(report);
    if(report==='discharge-reason') Object.assign(j.result,{patient_scope:{viewer:'all',attachment:'omitted'},patient_scope_proof:proof});
    else j.result.date_scope_proof=proof;
    const bytes=await stageCatalog(file,Buffer.from(csv));
    await publishCatalog(file,bytes,{...meta,...j.result},{id,attempt:jobAttempt(j),filters:f,result:j.result,proof});
  }else{
    const {writeFile}=await import('node:fs/promises');
    await writeFile(file,csv);
    await writeFile(file+'.json',JSON.stringify(meta));
  }
  store.save(j);return store.ingest(j,dir);
}
test('Progress Note Status, Discharge Reason and Provider Services fill status/site on new captures; old empty captures still filter', async t => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-l-ing-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new Store(':memory:');t.after(()=>store.close());
  const pnsCols=['Provider','Program','Patient Name','PATID','Date of Service','Note Type','Service Type','Form Status'];
  const b=await ingest(store,dir,'progress-note-status',pnsCols,[{Program:'DIVI A',PATID:'101',['Patient Name']:'Invented One','Date of Service':'10/02/2026','Form Status':'Final'},{Program:'DIVI A',PATID:'102','Date of Service':'10/03/2026','Form Status':'Draft'},{Program:'DIVI B',PATID:'103','Date of Service':'10/04/2026','Form Status':'Final'}]);
  assert.deepEqual(store.db.prepare('SELECT status FROM rows WHERE batch=? ORDER BY seq').all(b.id).map(r=>r.status),['Final','Draft','Final']);
  assert.equal(store.query('progress-note-status',{status:'final'}).records,2);
  assert.deepEqual(store.query('progress-note-status',{}).groups.map(g=>[g.site,g.status,g.records]),[['DIVI A','Draft',1],['DIVI A','Final',1],['DIVI B','Final',1]]);
  // A capture saved before this change (status column empty) still filters through the row's Form Status.
  store.db.prepare("UPDATE rows SET status='' WHERE batch=?").run(b.id);
  assert.equal(store.query('progress-note-status',{status:'Draft'}).records,1);
  assert.deepEqual(store.query('progress-note-status',{}).groups.map(g=>g.status),['Draft','Final','Final']);
  const dr=await ingest(store,dir,'discharge-reason',['Client Name','PATID','Date of Discharge','Reason for Discharge','Program','Form Status'],[{PATID:'201',Program:'DIVI A','Form Status':'Final'},{PATID:'202',Program:'DIVI A','Form Status':'Draft'}]);
  assert.equal(store.query('discharge-reason',{snapshot_id:dr.id,status:'Draft'}).records,1);
  const psCols=['Provider','Contracting Provider Program','Client ID','Client Name','Date of Service','Status'];
  const ps=await ingest(store,dir,'provider-services-closed',psCols,[{'Contracting Provider Program':'DIVI A','Client ID':'301',Status:'Paid'},{'Contracting Provider Program':'DIVI B','Client ID':'302',Status:'Denied'}]);
  assert.deepEqual(store.db.prepare('SELECT site,status FROM rows WHERE batch=? ORDER BY seq').all(ps.id).map(r=>[r.site,r.status]),[['DIVI A','Paid'],['DIVI B','Denied']]);
  store.db.prepare("UPDATE rows SET site='',status='' WHERE batch=?").run(ps.id);
  assert.equal(store.query('provider-services-closed',{site:'divi b',status:'Denied'}).records,1);
  // Reports already using the generic names are unchanged.
  const census=await ingest(store,dir,'census',['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge','Level of Care Admitted'],[{['Patient ID']:'401',Program:'DIVI A',['Patient Status']:'Active',['Level of Care Admitted']:'ASAM 1.0'}],{start_date:'2000-01-01'});
  assert.deepEqual({...store.db.prepare('SELECT site,status,loc FROM rows WHERE batch=?').get(census.id)},{site:'DIVI A',status:'Active',loc:'ASAM 1.0'});
});

// ---------- 3. changes-since: self-changing census columns ----------
const censusCols=['Provider','Program','Patient Name','Patient ID','Age','Site Admission Date','Level of Care Admitted','Patient Status','Length of Stay','Date of Discharge'];
const person=(id,age,los,extra={})=>({Provider:'P',Program:'DIVI A','Patient Name':'Invented '+id,'Patient ID':id,Age:age,'Site Admission Date':'01/01/2026','Level of Care Admitted':'ASAM 1.0','Patient Status':'Active','Length of Stay':los,'Date of Discharge':'',...extra});
function censusPair(store,cols=censusCols){
  const f={start_date:'2000-01-01',programs:['ALL']},p=r=>r['Patient ID'];
  put(store,'census',{...f,end_date:'2026-11-11'},cols,[person('11',40,100),person('12',50,20),person('13',30,5)],{generated_at:'2026-11-11T23:00:00.000Z',patid:p});
  put(store,'census',{...f,end_date:'2026-11-12'},cols,[person('11',41,101),person('12',50,21),person('13',30,6,{'Patient Status':'Discharged'})],{generated_at:'2026-11-12T21:00:00.000Z',patid:p});
}
test('changes-since admissions ignores Length of Stay and Age by default, names them, and compare_all_columns restores whole rows', () => {
  const store=new Store(':memory:');
  try{
    censusPair(store);
    const r=savedChanges(store,{domains:['admissions']}).domains.admissions;
    assert.equal(r.state,'compared');assert.deepEqual(r.column_handling.excluded_columns,['Length of Stay','Age']);assert.match(r.column_handling.reason,/recomputes/);
    assert.equal(r.totals.changed_patients,1);assert.deepEqual(r.patients.map(p=>p.patid),['13']);
    assert.equal(r.comparison.kind,'selected_fields');assert.ok(!r.comparison.fields.includes('Length of Stay')&&r.comparison.fields.includes('Patient Status'));
    const full=savedChanges(store,{domains:['admissions'],compare_all_columns:true}).domains.admissions;
    assert.equal(full.totals.changed_patients,3);assert.deepEqual(full.column_handling.excluded_columns,[]);assert.match(full.column_handling.not_excluded_reason,/compare_all_columns/);
    assert.throws(()=>savedChanges(store,{compare_all_columns:'yes'}),e=>e.code==='INVALID_QUERY');
    assert.deepEqual(Object.keys(volatileColumns),['admissions'],'no other domain has an excluded column');
  }finally{store.close();}
});
test('changes-since keeps whole rows when the volatile columns are absent, and other domains are untouched', () => {
  const store=new Store(':memory:');
  try{
    censusPair(store,censusCols.filter(c=>!['Age','Length of Stay'].includes(c)));
    const r=savedChanges(store,{domains:['admissions']}).domains.admissions;
    assert.deepEqual(r.column_handling,{excluded_columns:[],compared:'whole rows'});assert.equal(r.comparison.kind,'complete_rows');assert.equal(r.totals.changed_patients,1);
    const cols=['Client Name','PATID','Date of Discharge','Reason for Discharge','Program','Form Status'],f={start_date:'2026-01-01',programs:['ALL']},row=s=>({PATID:'21','Date of Discharge':'10/01/2026',Program:'DIVI A','Form Status':s});
    put(store,'discharge-reason',{...f,end_date:'2026-11-11'},cols,[row('Draft')],{generated_at:'2026-11-11T23:00:00.000Z',patid:r=>r.PATID});
    put(store,'discharge-reason',{...f,end_date:'2026-11-12'},cols,[row('Final')],{generated_at:'2026-11-12T21:00:00.000Z',patid:r=>r.PATID});
    const d=savedChanges(store,{domains:['discharges']}).domains.discharges;
    assert.deepEqual(d.column_handling.excluded_columns,[]);assert.equal(d.totals.changed_patients,1);
  }finally{store.close();}
});

// ---------- 4. Worklist rules ----------
test('business days skip weekends only; day of service is day 0', () => {
  assert.equal(addBusinessDays('2026-11-09',3),'2026-11-12'); // Mon -> Thu
  assert.equal(addBusinessDays('2026-11-13',3),'2026-11-18'); // Fri -> Wed
  assert.equal(addBusinessDays('2026-11-14',3),'2026-11-18'); // Sat (day 0) -> Wed
  assert.equal(addBusinessDays('2026-11-26',1),'2026-11-27','holidays count: no holiday list');
  assert.equal(businessDaysBetween('2026-11-12','2026-11-16'),2);assert.equal(businessDaysBetween('2026-11-16','2026-11-12'),0);
});
test('level-of-care classification follows the labels named in the manual tables', () => {
  for(const s of ['ASAM 1.0','ASAM 1.0 - 21 and Over','ASAM 2.1 - 18-20','ASAM .5 - 12-17','RI Program - Contingency Management','OTP'])assert.equal(authorizationGroup(s),'non_residential',s);
  assert.equal(authorizationGroup('RBH - Recovery Bridge Housing'),'rbh');assert.equal(authorizationGroup('ASAM 3.5'),'residential');
  for(const s of ['RSS - 21 and Over','ASAM 3.2 WM','ASAM 1.0 WM','',null])assert.equal(authorizationGroup(s),null,String(s));
  assert.equal(problemListGroup('ASAM 1.0'),'op_iop_rs');assert.equal(problemListGroup('RECOVERY SERVICES'),'op_iop_rs');assert.equal(problemListGroup('RBH - RECOVERY BRIDGE HOUSING'),null);assert.equal(problemListGroup('RI PROGRAM - CONTINGENCY MANAGEMENT'),null);
  assert.deepEqual(submissionWindow('non_residential','2026-12-20','2026-11-25'),{...submissionWindow('non_residential','2026-12-20','2026-11-25'),window_opens:'2026-11-20',latest_on_time:'2026-11-29',window_status:'open'});
  assert.equal(submissionWindow('non_residential','2026-12-20','2026-12-01').window_status,'past_latest_on_time_date');
  assert.equal(submissionWindow('rbh','2026-12-20','2026-12-01').window_status,'not_yet_open');assert.equal(submissionWindow('rbh','2026-12-20','2026-12-13').window_status,'open');
});

const authCols=['Request Date / Time','Member ID','Program','Request Status','Begin Date','End Date','Auth No.','Authorization Level Of Care'];
const authRow=(id,loc,end,num)=>({'Request Date / Time':'01/01/2026','Member ID':id,Program:'DIVI A','Request Status':'Approved','Begin Date':'09/01/2026','End Date':end,'Auth No.':num,'Authorization Level Of Care':loc});
function authStore(){
  const store=new Store(':memory:');
  put(store,'authorization-status',{start_date:'2020-01-01',end_date:'2026-11-12',date_basis:'authorization-entry',programs:['ALL']},authCols,
    [authRow('31','ASAM 1.0','12/10/2026','N31'),authRow('32','RBH - Recovery Bridge Housing','11/30/2026','N32'),authRow('33','RBH - Recovery Bridge Housing','11/16/2026','N33'),authRow('34','RSS - 21 and Over','12/01/2026','N34'),authRow('35','ASAM 1.0','11/20/2026','N35')],{patid:r=>r['Member ID']});
  return store;
}
test('authorizations-ending: default list is unchanged and every item names its SAPC window; rules lists by window', () => {
  const store=authStore();
  try{
    const d=worklist(store,{list:'authorizations-ending',as_of:'2026-11-12'});
    assert.equal(d.days,30);assert.equal(d.rules,false);assert.deepEqual(d.items.map(i=>i.patid),['33','35','32','34','31']);
    const by=Object.fromEntries(d.items.map(i=>[i.patid,i]));
    assert.equal(by['31'].sapc_submission_window.window_status,'open');assert.equal(by['31'].sapc_submission_window.window_opens,'2026-11-10');assert.match(by['31'].sapc_submission_window.source,/Table 15.*p\.176/);
    assert.equal(by['35'].sapc_submission_window.window_status,'past_latest_on_time_date');assert.ok(by['35'].review_flags.includes('past_sapc_latest_on_time_date'));
    assert.equal(by['32'].sapc_submission_window.window_status,'not_yet_open');assert.equal(by['33'].sapc_submission_window.window_status,'open');
    assert.equal(by['34'].sapc_submission_window.rule,null);assert.equal(by['31'].listed_by.rule,'days');
    const r=worklist(store,{list:'authorizations-ending',as_of:'2026-11-12',rules:true});
    assert.equal(r.rules,true);assert.deepEqual(r.items.map(i=>i.patid),['33','35','34','31'],'RBH ending in 18 days waits for its 7-day window');
    const rb=Object.fromEntries(r.items.map(i=>[i.patid,i]));
    assert.equal(rb['33'].listed_by.rule,'sapc-residential-rbh-reauthorization-window');assert.equal(rb['31'].listed_by.rule,'sapc-nonresidential-reverification-window');assert.equal(rb['34'].listed_by.rule,'days');
    assert.match(r.rules_applied['sapc-nonresidential-reverification-window'].text,/at least 21 calendar days but no earlier than 30 days/);
    assert.deepEqual(r.window.rules_to,{non_residential:'2026-12-12',residential_and_rbh:'2026-11-19',other_levels_of_care:'2026-12-12'});
    assert.throws(()=>worklist(store,{list:'no-recent-service',as_of:'2026-11-12',rules:true}),e=>e.code==='INVALID_QUERY');
    assert.throws(()=>worklist(store,{list:'authorizations-ending',as_of:'2026-11-12',rules:'yes'}),e=>e.code==='INVALID_QUERY');
  }finally{store.close();}
});

const draftCols=['Patient Name (ID)','Episode','Form','Program','Form Status','Note Date','Discharge Date','Data Entry Date','Note Type','Provider Name','Data Entry By'];
const draft=(id,form,date,extra={})=>({'Patient Name (ID)':`Invented Person (${id})`,Form:form,Program:'DIVI A','Form Status':'Draft','Note Date':date,...extra});
function draftStore(){
  const store=new Store(':memory:');
  put(store,'documents-in-draft',{start_date:'2026-01-01',end_date:'2026-11-12',programs:['ALL']},draftCols,[
    draft('41','Progress Note','11/09/2026'),               // Mon: due Thu 11/12 -> not late on 11/12
    draft('42','Progress Note','11/06/2026'),               // Fri: due Wed 11/11 -> late on 11/12
    draft('43','Progress Note','11/10/2026',{'Note Type':'Crisis'}), // due 11/11 -> late
    draft('44','Discharge and Transfer','',{'Discharge Date':'11/01/2026'}), // 11 days -> listed by days (7)
    draft('45','Drug Testing','11/08/2026'),                // 4 days -> not listed
    draft('46','Progress Note','11/04/2026',{'Form Status':'Routed for Approval'})
  ],{patid:r=>r['Patient Name (ID)'].match(/\((\d+)\)/)[1]});
  return store;
}
test('drafts-aging: SAPC progress-note rules by default; days keeps the old flat count; each item names its rule', () => {
  const store=draftStore();
  try{
    const d=worklist(store,{list:'drafts-aging',as_of:'2026-11-12'});
    assert.equal(d.rules,true);assert.equal(d.days,7);assert.deepEqual(d.items.map(i=>i.patid).sort(),['42','43','44','46']);
    const by=Object.fromEntries(d.items.map(i=>[i.patid,i]));
    assert.deepEqual([by['42'].listed_by.rule,by['42'].listed_by.completion_due,by['42'].listed_by.business_days_past_due],['sapc-progress-note-3-business-days','2026-11-11',1]);
    assert.match(by['42'].listed_by.source,/Progress Notes, p\.205/);
    assert.equal(by['43'].listed_by.rule,'sapc-crisis-note-1-calendar-day');assert.equal(by['44'].listed_by.rule,'days');
    assert.ok(by['46'].review_flags.includes('routed_note_completion_needs_review'));
    assert.deepEqual(d.counts.listed_by_rule,{'sapc-progress-note-3-business-days':2,'sapc-crisis-note-1-calendar-day':1,days:1});
    const flat=worklist(store,{list:'drafts-aging',as_of:'2026-11-12',days:7});
    assert.equal(flat.rules,false);assert.deepEqual(flat.items.map(i=>i.patid).sort(),['44','46']);assert.equal(flat.items[0].listed_by,undefined,'flat mode output keeps its old shape');
    assert.deepEqual(worklist(store,{list:'drafts-aging',as_of:'2026-11-12',rules:false}).items.map(i=>i.patid).sort(),['44','46']);
    assert.deepEqual(worklist(store,{list:'drafts-aging',as_of:'2026-11-12',days:3,rules:true}).items.map(i=>i.patid).sort(),['42','43','44','45','46']);
  }finally{store.close();}
});

test('plans-due: rules list a plan whose recorded date is later than the SAPC interval and name the rule; default unchanged', () => {
  const store=new Store(':memory:');
  try{
    const plCols=['PATID','Program','Date Created','Problem List Type','Next Review Date','Next Update Date','Primary Counselor'];
    const plan=(id,created,review,update)=>({PATID:id,Program:'DIVI A','Date Created':created,'Problem List Type':'Update','Next Review Date':review,'Next Update Date':update});
    put(store,'problem-list-reminder',{start_date:'2026-11-12',end_date:'2027-03-31',date_basis:'next-review',programs:['ALL']},plCols,[
      plan('51','08/25/2026','01/15/2027','03/01/2027'),  // OP: review by rule 09/24 (no review note) -> listed; update by rule 11/23
      plan('52','11/01/2026','11/20/2026','01/30/2027'),  // OP: review note 11/05 -> review by rule 12/05 ; recorded 11/20 listed by recorded date
      plan('53','09/01/2026','01/15/2027','03/01/2027')   // RBH only in census -> not in Table 18, recorded dates only -> not listed
    ]);
    const cen=['Patient ID','Program','Patient Status','Level of Care Admitted','Site Admission Date','Date of Discharge'];
    put(store,'census',{start_date:'2000-01-01',end_date:'2026-11-12',programs:['ALL']},cen,[{['Patient ID']:'51',Program:'DIVI A','Patient Status':'Active','Level of Care Admitted':'ASAM 1.0'},{['Patient ID']:'52',Program:'DIVI A','Patient Status':'Active','Level of Care Admitted':'ASAM 2.1'},{['Patient ID']:'52',Program:'DIVI A','Patient Status':'Active','Level of Care Admitted':'RBH - RECOVERY BRIDGE HOUSING'},{['Patient ID']:'53',Program:'DIVI A','Patient Status':'Active','Level of Care Admitted':'RBH - RECOVERY BRIDGE HOUSING'}],{patid:r=>r['Patient ID']});
    put(store,'progress-note-status',{start_date:'2026-09-13',end_date:'2026-11-12',programs:['ALL']},['PATID','Program','Date of Service','Service Type','Form Status'],[{PATID:'52',Program:'DIVI A','Date of Service':'11/05/2026','Service Type':'Problem List-Tx Plan Development/Review','Form Status':'Final'},{PATID:'51',Program:'DIVI A','Date of Service':'11/06/2026','Service Type':'Counseling','Form Status':'Final'}]);
    const d=worklist(store,{list:'plans-due',as_of:'2026-11-12'});
    assert.equal(d.rules,false);assert.deepEqual(d.items.map(i=>[i.patid,i.kind]),[['52','review']]);assert.equal(d.items[0].listed_by,undefined);
    const r=worklist(store,{list:'plans-due',as_of:'2026-11-12',rules:true});
    assert.deepEqual(r.items.map(i=>[i.patid,i.kind,i.due_date]),[['51','review','2026-09-24'],['52','review','2026-11-20'],['51','update','2026-11-23']]);
    const [rev,rec,upd]=r.items;
    assert.equal(rev.listed_by.rule,'sapc-problem-list-review-interval');assert.equal(rev.past_due,true);assert.ok(rev.review_flags.includes('recorded_date_later_than_sapc_interval'));assert.match(rev.listed_by.source,/Table 18.*p\.202/);
    assert.equal(rec.listed_by.rule,'recorded_next_date');assert.equal(rec.rule_due_date,'2026-12-05');assert.equal(rec.level_of_care_group,'op_iop_rs','a concurrent RBH row does not make the level of care ambiguous');assert.equal(rec.latest_review_note,'2026-11-05');
    assert.equal(upd.listed_by.rule,'sapc-problem-list-update-interval');assert.ok(upd.review_flags.includes('date_created_used_as_signing_date'));
    assert.deepEqual(r.sources.map(s=>s.role),['treatment_plans','level_of_care','problem_list_review_notes']);
    assert.equal(r.counts.listed_by_sapc_interval,2);
  }finally{store.close();}
});
