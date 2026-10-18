import {liveRequest,jobData} from './live-data.mjs';
import {exportWindows} from './export-policy.mjs';
import {ReportError} from './report.mjs';

export function fetchRequest(store,input) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new ReportError('INVALID_REQUEST','Use report filters and optional paging, wait_ms and max_age_minutes.');
  const {max_age_minutes=60,...rest}=input;
  if(!Number.isInteger(max_age_minutes)||max_age_minutes<0||max_age_minutes>1440)throw new ReportError('INVALID_REQUEST','max_age_minutes must be 0–1440.');
  const {filters,options}=liveRequest(rest),saved=!store.pending(filters)&&max_age_minutes>0&&store.cached(filters,max_age_minutes);
  if(saved)return {filters,options,saved,max_age_minutes};
  const windows=exportWindows(filters);
  if(windows.length===1)return {filters,options,max_age_minutes};
  const parts=windows.map(f=>{
    const b=max_age_minutes>0&&store.cached(f,max_age_minutes),pending=store.pending(f);
    return {filters:f,state:pending?'pending':b?'saved':'missing',snapshot_id:b?.id??null,job_id:pending?.id??b?.id??null,...(!pending&&!b?{fetch_request:{...f,format:undefined,max_age_minutes}}:{})};
  });
  return {plan:{state:'window_plan',live_refresh_performed:false,max_age_minutes,request:filters,parts,
    missing_windows:parts.filter(p=>p.state==='missing').length,
    message:'Read saved/pending jobs by ID. Fetch only the missing windows; each spans at most 31 days. Keep each source scope separate when combining results.'}};
}
export const fetched=(store,id,options,reused)=>({...jobData(store,id,options,!reused),read_mode:reused?'saved_snapshot':'bounded_refresh',reused:!!reused});
