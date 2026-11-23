import {mkdir,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {captureProfile} from './patient-profile.mjs';
import {captureIndex} from './document-index.mjs';
import {captureChartSummary} from './chart-summary.mjs';

// One authenticated session, with the existing identity/scope checks at every stage.
// LOC runs last because choosing its episode can change Header Episode.
export async function captureChartBundle(p,identity,update=()=>{},options={},capture={profile:captureProfile,index:captureIndex,loc:captureChartSummary}){
 const children=[];
 for(const action of ['profile','index','loc']){
  const id=randomUUID(),started=Date.now();update(`Reading chart bundle: ${action}`);
  await options.acceptCapture?.();
  const value=action==='profile'?await capture.profile(p,identity):action==='index'?await capture.index(p,identity,id,update):await capture.loc(p,identity,{episode:options.loc_episode},options.locOptions);
  if(action!=='loc')await options.acceptCapture?.();
  const data={action,identity,identity_verified:true,...(action==='profile'?{profile:value}:action==='index'?value:{chart_summary:value}),generated_at:new Date().toISOString(),changed_clinical_records:false};
  children.push({id,data,capture_started_at:new Date(started).toISOString(),capture_duration_ms:Date.now()-started,records:action==='profile'?value.episodes.length:action==='index'?value.entries.length:value.records,record_unit:action==='profile'?'visible episode options':action==='index'?'document index rows':'recorded ASAM assessment rows',actual_scope:action==='loc'?value.actual_scope:{header:{label:identity.episode_scope}},coverage:value.coverage});
 }
 return children;
}

export async function saveChartBundle(store,dir,id,identity,children){
 await mkdir(dir,{recursive:true});
 const save=async(id,data)=>{const source_file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(source_file,b,{flag:'wx'});return {source_file,sha256:createHash('sha256').update(b).digest('hex')};};
 const components=[],jobs=[];
 for(const child of children){
  const evidence=await save(child.id,child.data),component={action:child.data.action,snapshot_id:child.id,generated_at:child.data.generated_at,capture_started_at:child.capture_started_at,capture_duration_ms:child.capture_duration_ms,records:child.records,record_unit:child.record_unit,actual_scope:child.actual_scope,coverage:child.coverage,...evidence};
  components.push(component);
  jobs.push({id:child.id,parent_snapshot_id:id,filters:{report:'patient-documents',action:child.data.action,patid:identity.patid,expected_name:identity.name,programs:['ALL'],format:'json',...(child.data.action==='loc'?{episode:child.data.chart_summary.requested_scope.requested}:{})},state:'complete',message:'Verified component of one-session chart capture.',created_at:child.data.generated_at,finished_at:child.data.generated_at,attempts:1,result:{...component,identity,identity_verified:true,parent_snapshot_id:id}});
 }
 const coverage={single_browser_session:true,atomic_chart_transaction:false,longitudinal_completeness:false,limitations:['Each component has its own capture time and verified scope; this is not an atomic EHR transaction.','Document index rows are metadata, not document contents or verified originals.','Profile, index and LOC preserve their independent unknown, incomplete and review states.']};
 const data={action:'chart',identity,identity_verified:true,components,coverage,generated_at:new Date().toISOString(),changed_clinical_records:false},evidence=await save(id,data);
 // Publish all child references together, only after every capture and file succeeded.
 store.db.exec('BEGIN IMMEDIATE');
 try{for(const j of jobs)store.save(j);store.db.exec('COMMIT');}catch(e){store.db.exec('ROLLBACK');throw e;}
 return {snapshot_id:id,action:'chart',identity,identity_verified:true,components,records:components.length,record_unit:'captured chart components',coverage,generated_at:data.generated_at,...evidence};
}
