import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {asamColumns,verifyRows,validateEpisodeChoice,captureChartSummary} from './chart-summary.mjs';

const identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes'},episode=n=>({label:`Episode # ${n} Admit : 01/02/2020 Discharge : None Program : PROVIDER A`,value:`episode-${n}`,selected:false}),options=[episode(1),episode(2),{label:'All Episodes',value:'all',selected:true}],row=(provider='PROVIDER A')=>['000123','ASAM assessment',provider,'01/02/2020','01/03/2020','Fictional clinician','Final','2.1'];
test('LOC validates every observed column and identity while preserving different providers',()=>{
 const rr=verifyRows([asamColumns,row(),row('PROVIDER B')],'123');assert.equal(rr.length,2);assert.equal(rr[1].Provider,'PROVIDER B');assert.equal(rr[0].PATID,'000123');assert.equal(rr[0]['Actual Level of Care'],'2.1');
 const wrong=[...asamColumns];wrong[4]='Different date';assert.throws(()=>verifyRows([wrong,row()],'123'),e=>e.code==='ASAM_LAYOUT_REVIEW');assert.throws(()=>verifyRows([asamColumns,['999',...row().slice(1)]],'123'),e=>e.code==='IDENTITY_MISMATCH');assert.throws(()=>verifyRows([asamColumns,row(),['No data found']],'123'),e=>e.code==='ASAM_LAYOUT_REVIEW');assert.deepEqual(verifyRows([asamColumns,['No records found.']],'123'),[]);
});
test('episode selection is exact and never chooses an open episode by position',()=>{
 assert.equal(validateEpisodeChoice(options).label,'All Episodes');assert.equal(validateEpisodeChoice(options,'episode-2').label,episode(2).label);assert.equal(validateEpisodeChoice(options,episode(1).label).value,'episode-1');
 for(const [opts,value] of [[options,'PROVIDER A'],[[...options,options[2]],'All Episodes'],[options.slice(0,2),'All Episodes'],[[{label:'Unsupported format',value:'x'}],'x']])assert.throws(()=>validateEpisodeChoice(opts,value));
});
async function fixture(browser,mode='normal'){
 const p=await browser.newPage(),columns=mode==='bad-header'?asamColumns.map((s,i)=>i===4?'Different date':s):asamColumns;
 const rr=mode==='empty'?[['No data found']]:mode==='heading-only'?[]:[row(),row('PROVIDER B')],table='<table><tr>'+columns.map(c=>'<th>'+c+'</th>').join('')+'</tr>'+rr.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</table>';
 const select=(name,id)=>'<select aria-label="'+name+'" id="'+id+'">'+options.map(o=>'<option value="'+o.value+'" '+(o.selected?'selected':'')+'>'+o.label+'</option>').join('')+'</select>';
 const html='<a href="#" aria-label="Client Name" id="patient">ALPHA EXAMPLE (000123)</a><ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123 <button aria-label="Launch Chart Button">Launch</button></li></ul>'+select('Header Episode','headerEpisode')+select('Chart View Episode','chartEpisode')+'<div>Patient ASAM Finalization</div><button aria-label="Patient ASAM Finalization Refresh Widget" onclick="refresh()">Refresh</button>'+table+(mode==='duplicate'?table:'')+'<table><tr><th>Unrelated clinical table</th></tr><tr><td>UNRELATED_SENTINEL</td></tr></table><script>const mode='+JSON.stringify(mode)+';chartEpisode.onchange=()=>{if(mode==="refuse-all"&&chartEpisode.value==="all")chartEpisode.value="episode-1";};function refresh(){if(mode==="scope-change")chartEpisode.value="episode-2";if(mode==="identity-change")patient.textContent="OTHER PERSON (999)";}</script>';
 await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');return p;
}
test('LOC capture verifies actual scope, retains source rows, and rejects UI/context changes',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});
 try{
  for(const [name,choice] of [['all episodes',undefined],['exact episode value','episode-2']])await t.test(name,async()=>{const p=await fixture(browser);try{const d=await captureChartSummary(p,identity,choice?{episode:choice}:{});assert.equal(d.records,2);assert.equal(d.scope_verified,true);assert.equal(d.assessment_state,'available');assert.equal(d.assessments[1].Provider,'PROVIDER B');assert.equal(d.episodes.length,2);assert.equal(d.actual_scope.chart_view.value,choice||'all');assert.equal(d.coverage.placement_level_of_care,null);assert.equal(d.coverage.longitudinal_completeness,false);assert.match(d.coverage.episode_linkage,/no episode identifier/);assert.doesNotMatch(JSON.stringify(d),/UNRELATED_SENTINEL/);assert.equal(d.source_tables,undefined);}finally{await p.close();}});
  for(const [mode,state,records] of [['empty','visible_empty',0],['heading-only','unavailable',null]])await t.test(mode,async()=>{const p=await fixture(browser,mode);try{const d=await captureChartSummary(p,identity);assert.equal(d.assessment_state,state);assert.equal(d.records,records);assert.deepEqual(d.assessments,[]);}finally{await p.close();}});
  for(const [mode,code] of [['refuse-all','SCOPE_MISMATCH'],['scope-change','SCOPE_MISMATCH'],['identity-change','IDENTITY_MISMATCH'],['bad-header','ASAM_LAYOUT_REVIEW'],['duplicate','ASAM_LAYOUT_REVIEW']])await t.test(mode,async()=>{const p=await fixture(browser,mode);try{await assert.rejects(captureChartSummary(p,identity),e=>e.code===code);}finally{await p.close();}});
 }finally{await browser.close();}
});
