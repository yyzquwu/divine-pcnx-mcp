import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Store} from './store.mjs';
import {captureChartBundle,saveChartBundle} from './chart-bundle.mjs';
import {readDocuments,patientSnapshots} from './document-store.mjs';
import {resolveDocument} from './document-detail.mjs';
import {validateDocuments,documents} from './documents.mjs';
import {asamColumns} from './chart-summary.mjs';

const identity={patid:'123',source_patid:'000123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
const coverage={longitudinal_completeness:false};
test('chart request requires one exact selector and confines episode to LOC',()=>{
 assert.equal(validateDocuments({action:'chart',patid:'123',loc_episode:'episode-2'}).loc_episode,'episode-2');
 assert.equal(validateDocuments({action:'chart',query:'ALPHA EXAMPLE'}).action,'chart');
 for(const v of [{action:'chart'},{action:'chart',patid:'123',query:'ALPHA EXAMPLE'},{action:'chart',patid:'123',episode:'episode-2'},{action:'profile',patid:'123',loc_episode:'episode-2'},{action:'chart',patid:'123',loc_episode:''}])assert.throws(()=>validateDocuments(v));
});

const fakeCapture=(seen,fail)=>({
 profile:async(p,id)=>{seen.push('profile');assert.equal(id,identity);if(fail==='profile')throw Error('synthetic profile failure');return {episodes:[],coverage};},
 index:async(p,id,uuid)=>{seen.push('index');assert.equal(id,identity);assert.match(uuid,/^[a-f0-9-]{36}$/);if(fail==='index')throw Error('synthetic index failure');return {entries:[],coverage};},
 loc:async(p,id,opts)=>{seen.push('loc');assert.equal(id,identity);assert.deepEqual(opts,{episode:'episode-2'});if(fail==='loc')throw Error('synthetic loc failure');return {records:null,assessments:[],assessment_state:'unavailable',requested_scope:{requested:'episode-2'},actual_scope:{chart_view:{value:'episode-2'}},coverage};}
});
test('bundle stages run once in order, preserve unknown LOC count, and fail before publishing',async()=>{
 const seen=[],children=await captureChartBundle({},identity,()=>{},{loc_episode:'episode-2'},fakeCapture(seen));
 assert.deepEqual(seen,['profile','index','loc']);assert.equal(new Set(children.map(c=>c.id)).size,3);assert.equal(children[2].records,null);assert.deepEqual(children.map(c=>c.data.action),seen);
 for(const fail of ['profile','index','loc']){const calls=[];await assert.rejects(captureChartBundle({},identity,()=>{},{loc_episode:'episode-2'},fakeCapture(calls,fail)),new RegExp(`synthetic ${fail} failure`));assert.deepEqual(calls,['profile','index','loc'].slice(0,['profile','index','loc'].indexOf(fail)+1));}
});

test('bundle publication retains independently readable children and rolls back interrupted DB publication',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-chart-')),store=new Store(':memory:');t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
 const children=await captureChartBundle({},identity,()=>{},{loc_episode:'episode-2'},fakeCapture([])),id=randomUUID(),result=await saveChartBundle(store,dir,id,identity,children);
 store.save({id,filters:{report:'patient-documents',action:'chart',programs:['ALL']},state:'complete',result});
 assert.equal(result.components.length,3);assert.equal(result.coverage.atomic_chart_transaction,false);
 const q=await readDocuments(store,dir,{snapshot_id:id,expected_action:'chart',limit:1});assert.equal(q.records,3);assert.equal(q.next_offset,1);assert.equal(q.source.components,undefined);
 for(const c of result.components){const d=await readDocuments(store,dir,{snapshot_id:c.snapshot_id,expected_action:c.action});assert.equal(d.source.sha256,c.sha256);assert.equal(d.records,c.records);assert.equal(store.job(c.snapshot_id).parent_snapshot_id,id);}
 assert.equal(patientSnapshots(store,{patid:'000123',action:'chart'}).records,1);
 const newer=await captureChartBundle({},identity,()=>{},{loc_episode:'episode-2'},fakeCapture([])),save=store.save.bind(store);let calls=0;
 store.save=j=>{if(++calls===2)throw Error('synthetic write failure');return save(j);};
 await assert.rejects(saveChartBundle(store,dir,randomUUID(),identity,newer),/synthetic write failure/);for(const c of newer)assert.equal(store.job(c.id),null);
 assert.equal(store.count('complete'),4);assert.equal(JSON.parse(await readFile(path.join(dir,id+'.json'),'utf8')).components.length,3);
});

test('one browser capture transitions from paginated All Doc through Historical Forms to exact scoped LOC',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage(),dir=await mkdtemp(path.join(tmpdir(),'pcnx-chart-browser-')),store=new Store(':memory:');
 t.after(async()=>{await browser.close();store.close();await rm(dir,{recursive:true,force:true});});
 const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'],label='Episode # 2 Admit : 01/02/2020 Discharge : None Program : PROVIDER A',options=`<option value="all" selected>All Episodes</option><option value="episode-2">${label}</option>`;
 const html=`<input aria-label="What can I help you find?" oninput="candidate.hidden=!this.value"><table id="candidate" hidden><tr><td>ALPHA EXAMPLE (000123)</td></tr></table><header><button role="tab" onclick="resetChart()">All Doc/Chart</button><a href="#" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select id="headerEpisode" aria-label="Header Episode">${options}</select></header><ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123 <button aria-label="Launch Chart Button" onclick="launch()">Launch</button></li></ul><main><div id="tabs"></div><div id="panel" role="tabpanel"></div><div id="chart"></div></main><script>
 const cats=${JSON.stringify(cats)},columns=${JSON.stringify(asamColumns)};let cat=cats[0],page=0,launches=0;
 tabs.innerHTML=cats.map(c=>'<button role="tab" onclick="cat=this.textContent;page=0;render()">'+c+'</button>').join('');
 function render(){for(const t of tabs.children)t.setAttribute('aria-selected',String(t.textContent===cat));const data=cat===cats[0]?[['Diagnosis','2','07/01/2026','10 AM','Clerk','Final'],['Update Client Data','2','07/02/2026','10 AM','Clerk','Final']]:[],rows=data.slice(page,page+1);panel.setAttribute('aria-label',cat);panel.innerHTML='<table>'+rows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</table><span>'+Math.min(page+1,data.length)+' of '+data.length+' rows</span><button onclick="page=0;render()">Clear Filters</button><button aria-label="Go to first page" '+(!page?'disabled':'')+' onclick="page=0;render()">First</button><button aria-label="Go to next page" '+(page+1>=data.length?'disabled':'')+' onclick="page++;render()">Next</button>';}
 function launch(){if(cat!=='Historical Forms')throw Error('wrong stage order');launches++;panel.hidden=true;chart.innerHTML='<select aria-label="Chart View Episode" onchange="headerEpisode.value=this.value">'+headerEpisode.innerHTML+'</select><div>Patient ASAM Finalization</div><button aria-label="Patient ASAM Finalization Refresh Widget">Refresh</button><table><tr>'+columns.map(c=>'<th>'+c+'</th>').join('')+'</tr><tr>'+['000123','ASAM assessment','PROVIDER A','01/02/2020','01/03/2020','Fictional clinician','Final','2.1'].map(c=>'<td>'+c+'</td>').join('')+'</tr></table>';}
 function resetChart(){chart.innerHTML='';panel.hidden=false;cat=cats[0];page=0;render();}render();</script>`;
 await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<div>AVPM | DIVI | Synthetic</div><button>Logout</button>'+html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');
 const children=await captureChartBundle(p,identity,()=>{},{loc_episode:'episode-2'});assert.equal(children[1].records,2);assert.equal(children[1].data.sections[0].captured_pages,2);assert.equal(children[2].records,1);assert.equal(await p.evaluate(()=>launches),1);
 assert.equal(children[0].data.profile.episode_scope,'All Episodes');assert.equal(children[1].coverage.episode_scope,'All Episodes');assert.equal(children[2].actual_scope.header.label,label);
 const result=await saveChartBundle(store,dir,randomUUID(),identity,children),index=result.components[1],entry=children[1].data.entries[0];assert.equal(entry.document_id,index.snapshot_id+':1');
 const resolved=await resolveDocument(store,dir,index.snapshot_id,entry.document_id);assert.equal(resolved.entry.document_type,'Diagnosis');assert.equal((await readDocuments(store,dir,{snapshot_id:index.snapshot_id,expected_action:'index',limit:1})).next_offset,1);
 let opens=0,releases=0,closes=0;const runner={page:p,ctx:p.context(),guardReportForm:async()=>{},open:async()=>{opens++;},status:async()=>({state:'ready'}),acquireTaskPage:async()=>{await p.reload();return {page:p,captureClear:async()=>true,release:async()=>{releases++;}};},close:async()=>{closes++;}};
 const combined=await documents(runner,validateDocuments({action:'chart',patid:'123',expected_name:'ALPHA EXAMPLE',loc_episode:'episode-2'}),randomUUID(),dir,()=>{},store);
 assert.equal(opens,1);assert.equal(releases,1);assert.equal(closes,0);assert.equal(runner.busy,false);assert.deepEqual(combined.components.map(c=>c.action),['profile','index','loc']);assert.equal(combined.components[1].records,2);
});
