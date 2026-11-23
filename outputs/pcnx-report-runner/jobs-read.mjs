import { ReportError } from './report.mjs';
import {jobTiming} from './job-timing.mjs';
import {reportFailure} from './report-diagnostics.mjs';

const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const pick = (v,keys) => Object.fromEntries(keys.filter(k=>v?.[k]!==undefined).map(k=>[k,v[k]]));

function result(v) {
  if(!obj(v))return null;
  const r=pick(v,['snapshot_id','parent_snapshot_id','index_snapshot_id','document_id','action','state','batch_status','records','pages','document_count','generated_at','file_count','format','empty','exported','auth_probe','home_verified','teardown_verified']);
  if(Array.isArray(v.snapshot_ids))r.snapshot_ids=v.snapshot_ids.filter(s=>typeof s==='string').slice(0,25); // one archive capture per Check/EFT file
  if(obj(v.counts))r.counts=pick(v.counts,['requested','captured','failed','not_attempted']);
  if(v.stop_error===null)r.stop_error=null;
  else if(obj(v.stop_error))r.stop_error=pick(v.stop_error,['code','message','phase','document_id']);
  if(Array.isArray(v.warnings)){r.warnings=v.warnings.filter(s=>typeof s==='string').slice(0,10);r.warnings_truncated=v.warnings.length>r.warnings.length;}
  if(Array.isArray(v.components)){r.components=v.components.slice(0,10).map(c=>pick(c,['action','snapshot_id','generated_at','records','record_unit']));r.components_truncated=v.components.length>10;}
  return r;
}

export function jobsRead(store,v) {
  if(!obj(v)||Object.keys(v).some(k=>k!=='ids')||!Array.isArray(v.ids)||v.ids.length<1||v.ids.length>50||v.ids.some(id=>!uuid(id))||new Set(v.ids).size!==v.ids.length)throw new ReportError('INVALID_QUERY','Supply 1–50 distinct exact job UUIDs.');
  const found=new Map(store.stmt(`SELECT id,d FROM jobs WHERE id IN (${v.ids.map(()=>'?').join(',')})`).all(...v.ids).map(r=>[r.id,r.d]));
  const jobs=v.ids.map(id=>{
    if(!found.has(id))return {id,state:'not_found',terminal:false,code:'NOT_FOUND',message:'No saved job has this exact ID.',result:null};
    let j;
    try{j=JSON.parse(found.get(id));if(!obj(j)||j.id!==id||typeof j.state!=='string')throw Error();}
    catch{return {id,state:'error',terminal:false,code:'JOB_READ_FAILED',message:'Saved job could not be read.',result:null};}
    const patient_scope_status=store.savedPatientScopeStatus(j);
    return {...pick(j,['id','state','code','message','created_at','started_at','last_started_at','finished_at','attempts']),requested_by:typeof j.requested_by==='string'?j.requested_by:'unknown',...(patient_scope_status?{patient_scope_status}:{}),...(obj(j.quarantine)?{quarantine:pick(j.quarantine,['name','location','bytes','sha256','verified','storage_warning'])}:{}),...(obj(j.performance)?{performance:jobTiming(j.performance)}:{}),...(obj(j.report_failure)?{report_failure:reportFailure(j.report_failure)}:{}),terminal:['complete','failed','cancelled'].includes(j.state),filters:pick(j.filters,['report','action','target']),result:result(j.result)};
  });
  const count=s=>jobs.filter(j=>j.state===s).length,queued=count('queued'),running=count('running');
  return {read_only:true,jobs,requested:jobs.length,all_terminal:jobs.every(j=>j.terminal),counts:{queued,running,waiting_sign_in:count('waiting_sign_in'),complete:count('complete'),failed:count('failed'),cancelled:count('cancelled'),not_found:count('not_found'),error:count('error')},next_poll_seconds:queued+running?5:null,completion_note:'Terminal means the queue attempt ended, including failed or cancelled attempts; it does not mean success. A completed document batch can be partial; read its saved manifest for item outcomes. Sign-in attention must be resolved before waiting jobs can resume.'};
}
