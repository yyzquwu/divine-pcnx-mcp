// Fixed shapes only. Never persist page text, URLs, control names or exceptions.
const stages=new Set(['report_setup','report_search','report_filters','report_date_confirmation','process_click','wait_report_popup','wait_report_viewer','wait_export_controls','verify_report_header','report_export_options','wait_report_download','validate_report','report_cleanup']);
const codes=new Set(['PCNX_TIMEOUT','PCNX_ERROR','SIGN_IN_REQUIRED','FILTER_MISMATCH','FORM_OPEN','INVALID_DOWNLOAD','REPORT_MISMATCH','EXPORT_DIALOG_UNAVAILABLE','DOWNLOAD_FAILED','UNEXPECTED_OPEN_FORM','REPORT_CLEANUP_FAILED','REPORT_RETURN_MISMATCH','REPORT_DATE_REVIEW_REQUIRED']);
const origins=new Map([['https://lasapcpcnx.netsmartcloud.com','pcnx'],['https://lasapcnx.netsmartcloud.com','report_viewer'],['https://login.microsoftonline.com','microsoft'],['https://auth.netsmartcloud.com','netsmart_auth']]);
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v);
export const reportCode=code=>codes.has(code)?code:'OTHER_REPORT_ERROR';
export function reportFailure(v){
 if(!obj(v))return {};
 const r={};
 if(stages.has(v.primary_stage))r.primary_stage=v.primary_stage;
 if(stages.has(v.interrupted_stage))r.interrupted_stage=v.interrupted_stage;
 if(['unknown_dialog','repeated_warning','ownership_changed','verification_failed','native_prompt','probe_timeout'].includes(v.confirmation_reason))r.confirmation_reason=v.confirmation_reason;
 if(codes.has(v.primary_code)||v.primary_code==='OTHER_REPORT_ERROR')r.primary_code=v.primary_code;
 if(codes.has(v.cleanup_code)||v.cleanup_code==='OTHER_REPORT_ERROR')r.cleanup_code=v.cleanup_code;
 if(Number.isSafeInteger(v.attempt)&&v.attempt>0)r.attempt=v.attempt;
 if(obj(v.surface)){
  const s={},p=v.surface;
  for(const k of ['page_closed','logout_visible','enterprise_login_visible','system_chooser_visible','discard_visible','form_return_visible','owned_popup_count_capped'])if(typeof p[k]==='boolean')s[k]=p[k];
  for(const k of ['modal_count','report_control_count','owned_popup_count','read_failures'])if(Number.isSafeInteger(p[k])&&p[k]>=0)s[k]=Math.min(64,p[k]);
  if(['pcnx','report_viewer','microsoft','netsmart_auth','other','unknown'].includes(p.origin_class))s.origin_class=p.origin_class;
  if(['home','login','form','other','unknown'].includes(p.route_class))s.route_class=p.route_class;
  if(['complete','partial','unavailable','timed_out','page_closed'].includes(p.read_state))s.read_state=p.read_state;
  if(Object.keys(s).length)r.surface=s;
 }
 return r;
}
export async function reportSurface(page,{ownedPopupCount,timeoutMs=500}={}){
 const base={origin_class:'unknown',route_class:'unknown',read_state:'unavailable'};
 try{
  const u=new URL(page.url());base.origin_class=origins.get(u.origin)??'other';
  base.route_class=u.hash==='#/home'?'home':/^#\/login(?:\/|$)/.test(u.hash)?'login':/^#\/form(?:\/|$)/.test(u.hash)?'form':'other';
 }catch{}
 try{base.page_closed=page.isClosed();}catch{}
 if(Number.isSafeInteger(ownedPopupCount)&&ownedPopupCount>=0){base.owned_popup_count=Math.min(64,ownedPopupCount);base.owned_popup_count_capped=ownedPopupCount>64;}
 if(base.page_closed)return {...base,read_state:'page_closed'};
 const reads=[
  ['logout_visible',()=>page.getByRole('button',{name:'Logout',exact:true}).isVisible()],
  ['enterprise_login_visible',()=>page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible()],
  ['system_chooser_visible',()=>page.locator('#niam-system-code-header:visible').isVisible()],
  ['discard_visible',()=>page.getByRole('button',{name:'Discard',exact:true}).isVisible()],
  ['form_return_visible',()=>page.getByRole('alertdialog',{name:'Form Return',exact:true}).isVisible()],
  ['modal_count',()=>page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible').count()],
  ['report_control_count',()=>page.locator('[id^="nxSubmitButton_"]:visible').count()]
 ];
 const probe=Promise.all(reads.map(async([k,read])=>{try{return [k,await read()];}catch{return null;}})).then(values=>{
  const read_failures=values.filter(v=>v===null).length;
  return reportFailure({surface:{...base,...Object.fromEntries(values.filter(Boolean)),read_failures,read_state:read_failures?'partial':'complete'}}).surface;
 });
 let timer;
 try{return await Promise.race([probe,new Promise(resolve=>{timer=setTimeout(()=>resolve({...base,read_state:'timed_out'}),Number.isSafeInteger(timeoutMs)&&timeoutMs>0?Math.min(500,timeoutMs):500);})]);}
 catch{return base;}finally{clearTimeout(timer);}
}
