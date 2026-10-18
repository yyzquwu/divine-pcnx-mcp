import {ReportError} from './report.mjs';

const large=new Set(['progress-note-status','provider-services-closed','provider-services-submitted']);
export function exportWindows(f) {
  if(!large.has(f.report))return [f];
  const out=[],end=Date.parse(f.end_date),day=86400000;
  for(let a=Date.parse(f.start_date);a<=end;a+=31*day)
    out.push({...f,start_date:new Date(a).toISOString().slice(0,10),end_date:new Date(Math.min(end,a+30*day)).toISOString().slice(0,10)});
  return out;
}
export function boundExport(f) {
  const windows=exportWindows(f);
  if(windows.length>1)throw new ReportError('EXPORT_WINDOW_TOO_LARGE','New note/service exports are limited to 31 inclusive days. Use pcnx_fetch for saved data and a nonoverlapping plan of missing windows; use those smaller requests for fresh data.',413);
}
