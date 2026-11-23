import {ReportError,validate} from './report.mjs';
import {patientScopeReviewCode,patientScopeReviewMessage} from './catalog-evidence.mjs';

const fail=message=>{throw new ReportError('INVALID_REQUEST',message);};
export function dataOptions(v={}){
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['wait_ms','limit','offset'].includes(k)))fail('Use wait_ms, limit and offset.');
  const o={wait_ms:v.wait_ms===undefined?0:v.wait_ms,limit:v.limit===undefined?100:v.limit,offset:v.offset===undefined?0:v.offset};
  for(const [k,min,max]of [['wait_ms',0,50000],['limit',1,500],['offset',0,Number.MAX_SAFE_INTEGER]])
    if(!Number.isSafeInteger(o[k])||o[k]<min||o[k]>max)fail(`${k} must be an integer from ${min} to ${max}.`);
  return o;
}
export function liveRequest(v){
  if(!v||typeof v!=='object'||Array.isArray(v))fail('Send report filters as a JSON object.');
  const {wait_ms,limit,offset,...filters}=v,options=dataOptions({wait_ms,limit,offset});
  if(filters.format!==undefined&&filters.format!=='csv')fail('Live data requires CSV.');
  return {filters:validate({...filters,format:'csv'}),options};
}
export function jobData(store,id,options={},newExport=false){
  const {limit,offset}=dataOptions(options),j=store.job(id);
  if(!j)throw new ReportError('NOT_FOUND','Job not found.',404);
  if(j.filters.format!=='csv')throw new ReportError('UNSUPPORTED_RESULT','This endpoint reads validated CSV report rows.',400);
  const base={...j,read_only:true,live_refresh_performed:newExport&&j.state==='complete',read_mode:newExport?'new_export':'pinned_job_result',status_url:`/api/jobs/${id}`,data_url:`/api/jobs/${id}/data`,limit,offset};
  if(j.state!=='complete')return {...base,records:null,rows:null,source_row_numbers:null,next_offset:null,snapshot:null};
  const b=store.batch(id);
  if(!b||b.report!==j.filters.report||b.id!==j.result?.snapshot_id)throw new ReportError('SOURCE_READ_FAILED','The completed job has no matching validated report snapshot.',502);
  if(!store.snapshotEligible(b,j))throw new ReportError(patientScopeReviewCode,patientScopeReviewMessage,409);
  const rr=store.stmt('SELECT seq,d FROM rows WHERE batch=? ORDER BY seq LIMIT ? OFFSET ?').all(id,limit,offset);
  return {...base,snapshot:store.fresh(b),records:b.records,unique_clients:b.unique_clients,columns:b.columns,record_unit:'original source report row',rows:rr.map(r=>JSON.parse(r.d)),source_row_numbers:rr.map(r=>r.seq+1),next_offset:offset+rr.length<b.records?offset+rr.length:null,source_note:'Rows and hash were validated at import. Export time is not a guarantee of the source record last-update time. Preserve report dates, warnings, programs and episode distinctions.'};
}
