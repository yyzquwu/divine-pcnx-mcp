import {ReportError} from './report.mjs';
import {guard,canon,nameKey} from './documents.mjs';
import {parseEpisode} from './patient-profile.mjs';

export const asamColumns=['PATID','Assessment','Provider','Created on','Date Finalized','Finalized By','Status','Actual Level of Care'];
const fail=(code,message)=>{throw new ReportError(code,message,422);};
const same=(a,b)=>a?.label===b?.label&&a?.value===b?.value;
const empty=row=>row.length===1&&/^No (?:data|records|results)(?:\s+(?:found|available))?(?:\s+for selected parameters)?[.!]?$/i.test(row[0].trim());
export function verifyRows(rows,id){
 if(!Array.isArray(rows)||JSON.stringify(rows[0])!==JSON.stringify(asamColumns))fail('ASAM_LAYOUT_REVIEW','The full assessment table layout is not verified.');
 const rr=rows.slice(1).filter(r=>r.some(Boolean)&&!empty(r));
 if(rr.length&&rows.slice(1).some(empty))fail('ASAM_LAYOUT_REVIEW','The assessment table contains both rows and an empty marker.');
 if(rr.some(r=>r.length!==asamColumns.length||typeof r[0]!=='string'||canon(r[0])!==canon(id)))fail('IDENTITY_MISMATCH','The assessment rows do not match the selected patient.');
 return rr.map(r=>Object.fromEntries(asamColumns.map((h,i)=>[h,r[i]])));
}
export function validateEpisodeChoice(options,episode='All Episodes'){
 if(typeof episode!=='string'||!episode.trim()||episode.length>500||!Array.isArray(options)||options.some(o=>!o||typeof o.label!=='string'||typeof o.value!=='string'))fail('INVALID_EPISODE','Use an exact observed episode label or option value.');
 const matches=options.filter(o=>o.label===episode||o.value===episode);
 if(matches.length!==1)fail('EPISODE_SELECTION_REQUIRED','The requested episode is missing or ambiguous. Choose one exact observed label or value.');
 const target=matches[0];if(target.label!=='All Episodes'&&!parseEpisode(target).parsed)fail('EPISODE_LAYOUT_REVIEW','The requested episode label is not a recognized source episode.');
 return {...target,matched_by:target.label===episode?'label':'value'};
}
const readOptions=ep=>ep.locator('option').evaluateAll(os=>os.map(o=>({label:o.textContent.trim(),value:o.value,selected:o.selected})));
const selected=opts=>{const rows=opts.filter(o=>o.selected);if(rows.length!==1)fail('SCOPE_MISMATCH','The UI did not retain one explicit episode selection.');return rows[0];};
const tables=p=>p.getByRole('table').evaluateAll(ts=>{
 const visible=e=>!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]');
 return ts.filter(visible).map(t=>({rows:[...t.querySelectorAll('tr:not([role]),[role="row"]')].filter(visible).map(r=>[...r.querySelectorAll('td:not([role]),th:not([role]),[role="cell"],[role="columnheader"]')].filter(visible).map(c=>c.textContent.replace(/\s+/g,' ').trim())).filter(r=>r.length),busy:t.getAttribute('aria-busy')==='true'||[...t.querySelectorAll('[aria-busy="true"],[role="progressbar"]')].some(visible)})).filter(t=>t.rows.some(r=>r.includes('Actual Level of Care')||r.includes('PATID')&&r.includes('Assessment')));
});
export async function captureChartSummary(p,identity,options={},{pinEpisode,acceptScope}={}){
 if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>k!=='episode'))fail('INVALID_REQUEST','Only an exact optional episode selection is supported.');
 guard(p);
 if(await p.getByRole('list',{name:'Selected Client',exact:true}).count()===0)await p.getByRole('tab',{name:'All Doc/Chart',exact:true}).click();
 const client=p.getByRole('list',{name:'Selected Client',exact:true}),header=p.getByRole('combobox',{name:'Header Episode',exact:true});await client.waitFor({state:'visible',timeout:20000});
 if(await client.count()!==1||await header.count()!==1)fail('ASAM_LAYOUT_REVIEW','Patient identity and episode controls are missing or ambiguous.');
 const identityCheck=async()=>{
  guard(p);const h=await p.getByRole('link',{name:'Client Name',exact:true}).innerText(),t=await client.innerText(),m=t.match(/^([\s\S]*?)\s+ID#:\s*(\d+)(?!\d)/);
  if([...h.matchAll(/\((\d+)\)/g)].length!==1||canon(h.match(/\((\d+)\)/)?.[1]||'')!==canon(identity.patid)||nameKey(h.replace(/\s*\(\d+\).*$/,''))!==nameKey(identity.name)||!m||canon(m[2])!==canon(identity.patid)||nameKey(m[1])!==nameKey(identity.name)||[...t.matchAll(/ID#:\s*\d+/g)].length!==1)fail('IDENTITY_MISMATCH','Selected patient changed during the chart review.');
 };
 await identityCheck();const initialHeader=selected(await readOptions(header));if(initialHeader.label!=='All Episodes')fail('SCOPE_MISMATCH','Start from the verified All Episodes patient chart.');
 await client.getByRole('button',{name:'Launch Chart Button',exact:true}).click();
 await p.getByText('Patient ASAM Finalization',{exact:true}).waitFor({state:'visible',timeout:20000});await identityCheck();
 const ep=p.getByRole('combobox',{name:'Chart View Episode',exact:true});if(await ep.count()!==1)fail('ASAM_LAYOUT_REVIEW','One Chart View Episode control is required.');
 const opts=await readOptions(ep),requested=options.episode??'All Episodes',target=validateEpisodeChoice(opts,requested);
 const chartEpisode=await pinEpisode?.(ep);
 const uniqueValue=opts.filter(o=>o.value===target.value).length===1;
 await (chartEpisode??ep).selectOption(uniqueValue?{value:target.value}:{label:target.label});
 const actual=selected(await readOptions(ep));if(!same(actual,target))fail('SCOPE_MISMATCH','The chart did not retain the requested episode.');
 const actualHeader=selected(await readOptions(header));if(actualHeader.label!=='All Episodes'&&actualHeader.label!==target.label)fail('SCOPE_MISMATCH','Header episode conflicts with the requested chart episode.');
 const actual_scope={chart_view:{label:actual.label,value:actual.value},header:{label:actualHeader.label,value:actualHeader.value}};
 await acceptScope?.(actual_scope,chartEpisode);
 const optionKeys=os=>JSON.stringify(os.map(({label,value})=>({label,value}))),check=async()=>{await identityCheck();const live=await readOptions(ep);if(optionKeys(live)!==optionKeys(opts)||!same(selected(live),target)||!same(selected(await readOptions(header)),actualHeader))fail('SCOPE_MISMATCH','Episode scope changed during assessment capture.');};
 await check();const refresh=p.getByRole('button',{name:'Patient ASAM Finalization Refresh Widget',exact:true});if(await refresh.count()!==1)fail('ASAM_LAYOUT_REVIEW','One assessment refresh control is required.');
 await refresh.click();
 const start=Date.now();let last,since=start,captured,found=false;
 for(;;){
  await check();const tt=await tables(p),now=Date.now();if(tt.length>1)fail('ASAM_LAYOUT_REVIEW','Multiple assessment tables are visible; no table was assumed.');
  const current=tt[0],sig=JSON.stringify(current);
  if(current){found=true;if(!current.busy)verifyRows(current.rows,identity.patid);}
  if(!current||current.busy||sig!==last)since=now;
  if(current&&!current.busy&&now-start>=1500&&now-since>=300){captured=current;break;}
  if(now-start>=15000){if(found)fail('ASAM_SOURCE_UNREADY','Assessment data did not settle after refresh.');break;}
  last=sig;await new Promise(r=>setTimeout(r,100));
 }
 await check();await acceptScope?.(actual_scope,chartEpisode);
 const assessments=captured?verifyRows(captured.rows,identity.patid):[],emptyVerified=!!captured&&captured.rows.slice(1).some(empty),state=assessments.length?'available':emptyVerified?'visible_empty':'unavailable';
 return {identity,identity_verified:true,requested_scope:{requested,label:target.label,value:target.value,matched_by:target.matched_by},actual_scope,episode_scope:actual.label,scope_verified:true,episodes:opts.map((o,i)=>({o,i})).filter(({o})=>o.label!=='All Episodes').map(({o,i})=>{const e=parseEpisode(o,i);e.source.control='Chart View Episode';return e;}),assessment_state:state,assessments,records:state==='unavailable'?null:assessments.length,assessment_widget_has_records:state==='available',source_table:captured?{columns:asamColumns,rows:captured.rows.slice(1)}:null,captured_at:new Date().toISOString(),coverage:{requested_episode_verified:true,all_episodes_requested:target.label==='All Episodes',all_episode_options_captured:true,longitudinal_completeness:false,recorded_loc_field:'Actual Level of Care',placement_level_of_care:null,episode_linkage:'Assessment rows contain no episode identifier. The verified UI episode is capture scope, not a row-level episode join.',limitations:['Recorded Actual Level of Care is an assessment field; no current placement, enrollment, housing, authorization, or coverage is inferred.','The visible assessment widget is not a complete longitudinal assessment history. No table, blank rows, and an explicit empty marker are distinct states.','Provider labels and every verified patient row are preserved, including different providers. No first-open episode is selected.']}};
}
