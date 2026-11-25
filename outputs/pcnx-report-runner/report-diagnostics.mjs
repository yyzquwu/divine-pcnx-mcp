// Fixed shapes only. Never persist page text, URLs, control names or exceptions.
import { headerShape } from './report-header.mjs'; // workstream J: masked header structure of a catalog header mismatch
import { viewerShape } from './report-viewer-wait.mjs'; // workstream J
const stages=new Set(['report_setup','report_search','report_filters','report_date_confirmation','process_click','wait_report_popup','wait_report_viewer','wait_export_controls','verify_report_header','report_export_options','wait_report_download','validate_report','report_cleanup']);
const codes=new Set(['PCNX_TIMEOUT','PCNX_ERROR','SIGN_IN_REQUIRED','FILTER_MISMATCH','FORM_OPEN','INVALID_DOWNLOAD','WORKBOOK_VALIDATION_UNAVAILABLE','CSV_VALIDATION_UNAVAILABLE','REPORT_MISMATCH','IMPORT_INVALID','EXPORT_DIALOG_UNAVAILABLE','DOWNLOAD_FAILED','UNEXPECTED_OPEN_FORM','REPORT_CLEANUP_FAILED','REPORT_RETURN_MISMATCH','REPORT_DATE_REVIEW_REQUIRED','BILLING_FORM_MISMATCH','BILLING_FORMAT_UNAVAILABLE','CHECK_LIST_TOO_LARGE','CHECK_LIST_INCOMPLETE','CHECK_LIST_CHANGED','JOB_TIME_BUDGET','BILLING_HOME_REVIEW_REQUIRED','BILLING_SESSION_FAILED','BILLING_SESSION_CLOSE_FAILED','EMPTY_CHECK_REPORT']);
const origins=new Map([['https://lasapcpcnx.netsmartcloud.com','pcnx'],['https://lasapcnx.netsmartcloud.com','report_viewer'],['https://login.microsoftonline.com','microsoft'],['https://auth.netsmartcloud.com','netsmart_auth']]);
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v);
// 0.18.5 billing dialog diagnostic: fixed vocabularies only. text/heading exist only for an opt-in diagnose_dialogs request (PCNX system dialogs).
export const DIALOG_BUTTONS=['Yes','No','OK','Cancel','Close','Continue','Return','Open','Save','Download','Export'];
export const DIALOG_PHRASES=['has completed','return to form','no data','no records','future date','processing','please wait','export','my reports','queued','error','warning','invalid','required'];
function dialogShape(d){
 const o={},list=(v,ok,n=8)=>Array.isArray(v)?v.slice(0,n).filter(ok):[];
 for(const k of ['leaves','waiting','wrappers','buttons','controls','named'])if(Number.isSafeInteger(d[k])&&d[k]>=0)o[k]=Math.min(64,d[k]);
 for(const k of ['extras','bare','has_form_return_name','heading_matches_form_return'])if(typeof d[k]==='boolean')o[k]=d[k];
 o.roles=list(d.roles,x=>['alertdialog','dialog','other'].includes(x));
 o.button_labels=list(d.button_labels,x=>x==='other'||DIALOG_BUTTONS.includes(x));
 o.text_has=[...new Set(list(d.text_has,x=>DIALOG_PHRASES.includes(x),DIALOG_PHRASES.length))];
 if(typeof d.text==='string')o.text=d.text.slice(0,240);
 if(typeof d.heading==='string')o.heading=d.heading.slice(0,80);
 return o;
}
// 0.18.10 billing check picker: attribute presence, fixed enums, known selectors and numbers only.
const PICKER_SELECTORS=['.p-dropdown-panel','.p-dropdown-items','[role=listbox]','ul','.p-scroller','cdk-virtual-scroll-viewport','.p-dropdown-items-wrapper'];
function pickerShape(d){
 const t=obj(d.trigger)?d.trigger:{},n=obj(d.panel)?d.panel:{},en=(v,ok,dflt)=>ok.includes(v)?v:dflt,int=v=>Number.isSafeInteger(v)&&v>=0?Math.min(100000,v):null,o={trigger:{},panel:{}};
 for(const k of ['aria_owns','aria_controls'])if(typeof t[k]==='boolean')o.trigger[k]=t[k];
 o.trigger.aria_expanded=en(t.aria_expanded,['true','false','none'],'none');o.trigger.aria_haspopup=en(t.aria_haspopup,['listbox','true','none'],'none');o.trigger.role=en(t.role,['combobox','none'],'none');
 for(const k of ['found','role_listbox','virtual','loading_marker','empty_message'])if(typeof n[k]==='boolean')o.panel[k]=n[k];
 o.panel.selectors=Array.isArray(n.selectors)?PICKER_SELECTORS.filter(s=>n.selectors.includes(s)):[];
 o.panel.options=int(n.options)??0;o.panel.option_role=en(n.option_role,['option','none'],'none');o.panel.option_selector=en(n.option_selector,['.p-dropdown-item','li','none'],'none');
 o.panel.setsize=int(n.setsize);o.panel.posinset_max=int(n.posinset_max);o.attempts=int(d.attempts)??0;
 // 0.18.17: the panel's scroll box metrics after scrolling it to its end (numbers, one flag, the fixed paged_reason enum), or null
 // when no single panel is open. paged_reason: paginator, load_more, setsize_above_dom or none (a scrollable wrapper is not paging).
 o.panel.wrapper=obj(n.wrapper)?{scroll_height:int(n.wrapper.scroll_height),client_height:int(n.wrapper.client_height),scroll_top:int(n.wrapper.scroll_top),last_option_in_view:n.wrapper.last_option_in_view===true,paged_reason:en(n.wrapper.paged_reason,['paginator','load_more','setsize_above_dom','none'],'none')}:null;
 return o;
}
const CHAIN_STEPS=['formPresubmit','getReportDataOnSubmit','createReportSessionToken'];
const keyNames=v=>Array.isArray(v)?v.slice(0,12).filter(k=>typeof k==='string'&&/^[A-Za-z0-9_]{1,40}$/.test(k)):[];
function chainShape(c){
 const o={},n=x=>Number.isSafeInteger(x)&&x>=0?Math.min(64,x):0;
 o.before=n(c.before);o.steps=n(c.steps);
 for(const k of ['in_click','outside','foreign','order','async_open','blank_open','viewer_token_issued','viewer_guid_in_chain'])if(typeof c[k]==='boolean')o[k]=c[k];
 if(Array.isArray(c.viewer_params))o.viewer_params=keyNames(c.viewer_params);
 if(obj(c.admission)){const x=c.admission;o.admission={viewer_requests:n(x.viewer_requests)};
  for(const k of ['request_present','request_url_matches','destined','request_main_frame','request_answered','popup_current','href_token_issued'])if(typeof x[k]==='boolean')o.admission[k]=x[k];}
 for(const k of ['step_guid_matches_viewer','step_guid_matches_previous','step_guid_issued_by_previous','chain_links'])
  if(Array.isArray(c[k]))o[k]=c[k].slice(0,3).map(x=>typeof x==='boolean'?x:null);
 // Applied again to an already shaped failure: read each field from admission or from the top level.
 const A={...c,...(obj(c.admission)?c.admission:{})};
 if(obj(A.surface)){const x=A.surface;o.surface={current:x.current===true,opener:x.opener===true,shadow:x.shadow===true,probe_shadow:x.probe_shadow===true,selects:n(x.selects),sections:n(x.sections),panel_fields:Array.isArray(x.panel_fields)?x.panel_fields.slice(0,24).filter(obj).map(f=>Object.fromEntries(['tag','type','id','name','label'].map(k=>[k,typeof f[k]==='string'?f[k].replace(/[^A-Za-z0-9 _.:()/-]/g,'').slice(0,40):'']))):[],live_frames:n(x.live_frames),known_frames:n(x.known_frames),frames_same:x.frames_same===true,
  frames:Array.isArray(x.frames)?x.frames.slice(0,4).map(v=>typeof v==='string'&&/^[a-z0-9_]{1,24}$/.test(v)?v:'other'):[]};}
 if(Array.isArray(A.frame_urls))o.frame_urls=A.frame_urls.slice(0,4).map(v=>['viewer','blank','unparsable','pcnx','other_https','other'].includes(v)?v:'other');
 {const x=A;o.content_frame=x.content_frame===true;o.control_children=n(x.control_children);o.viewer_frames=n(x.viewer_frames);o.secondary_frames=n(x.secondary_frames);if(['viewer','other','unreadable'].includes(x.content_origin))o.content_origin=x.content_origin;
  if(Array.isArray(x.early_navs))o.early_navs=x.early_navs.slice(0,4).filter(obj).map(e=>({role:['main','control','content','secondary','unknown'].includes(e.role)?e.role:'unknown',method:['post','get','other'].includes(e.method)?e.method:'other',same_url:e.same_url===true,viewer_origin:e.viewer_origin===true,stage:e.stage==='receipt'?'receipt':'before_ok',step:['export_click','format_select','csv_fields','none'].includes(e.step)?e.step:'none'}));
  if(obj(x.receipt)){const r=x.receipt,b2=v=>v===true;o.receipt={fail:typeof r.fail==='string'&&/^[a-z_]{1,24}$/.test(r.fail)?r.fail:null,destination:['get','post','none'].includes(r.destination)?r.destination:null,
    control_requests:n(r.control_requests),matching:n(r.matching),
    ...(Array.isArray(r.page_fields)&&Array.isArray(r.sent_names)?(()=>{const p=r.page_fields.map(String),q=r.sent_names.map(String),ok=v=>/^[\w$.:\[\]-]{1,60}$/.test(v)?v:'other';
      return {page_field_count:p.length,sent_field_count:q.length,page_only:p.filter(x=>!q.includes(x)).slice(0,12).map(ok),sent_only:q.filter(x=>!p.includes(x)).slice(0,12).map(ok),
        first_order_difference:p.findIndex((x,i)=>x!==q[i]),value_differs:Array.isArray(r.value_differs)?r.value_differs.slice(0,12).map(v=>ok(String(v))):[]};})():{}),
    ...(!Array.isArray(r.page_fields)&&Number.isSafeInteger(r.page_field_count)?(()=>{const ok=v=>typeof v==='string'&&/^[\w$.:\[\]-]{1,60}$/.test(v)?v:'other',arr=v=>Array.isArray(v)?v.slice(0,12).map(ok):[];
      return {page_field_count:Math.min(10000,r.page_field_count),sent_field_count:Number.isSafeInteger(r.sent_field_count)?Math.min(10000,r.sent_field_count):0,page_only:arr(r.page_only),sent_only:arr(r.sent_only),
        first_order_difference:Number.isSafeInteger(r.first_order_difference)?r.first_order_difference:-1,value_differs:arr(r.value_differs)};})():{}),download_is_destination:b2(r.download_is_destination),
    state:obj(r.state)?Object.fromEntries(['accepted','ambiguous','destination','postback','pin_submit','handler','form'].map(k=>[k,b2(r.state[k])])):null,
    navs:Array.isArray(r.navs)?r.navs.slice(0,6).filter(obj).map(e=>({role:['main','control','content','secondary','unknown'].includes(e.role)?e.role:'unknown',method:['post','get','other'].includes(e.method)?e.method:'other',viewer_origin:b2(e.viewer_origin),redirect:b2(e.redirect),type:typeof e.type==='string'?e.type.replace(/[^a-z/-]/g,'').slice(0,40):''})):[]};}
  for(const k of ['shadow_fail','probe_shadow_fail'])if(typeof x[k]==='string'&&/^[a-z_0-9]{1,24}$/.test(x[k]))o[k]=x[k];
  if(Array.isArray(x.children))o.children=x.children.slice(0,4).filter(obj).map(c=>({content:c.content===true,id:['none','iframe_suffix','other'].includes(c.id)?c.id:'other',url:['blank','viewer','other'].includes(c.url)?c.url:'other'}));
  if(['bind','selector','content_frame','no_control_frame','export_button','parent_check','past_parent','content_load','requests','surface','content_unidentified','content_origin'].includes(x.controls))o.controls=x.controls;
  if(['timeout','interrupted','other'].includes(x.controls_error))o.controls_error=x.controls_error;
  if(typeof x.reason_at_exit==='string'&&/^[a-z_]{1,40}$/.test(x.reason_at_exit))o.reason_at_exit=x.reason_at_exit;
  for(const k of ['control_parent_main','control_parent_null'])if(typeof x[k]==='boolean')o[k]=x[k];}
 if(typeof c.viewer_guid_every_step==='boolean')o.viewer_guid_every_step=c.viewer_guid_every_step;
 if(obj(c.page)){const p=c.page,ms=x=>Number.isSafeInteger(x)?Math.max(-600000,Math.min(600000,x)):null;o.page={};
  for(const k of ['opens','sends','fetches','matched','starts'])o.page[k]=n(p[k]);
  for(const k of ['wrapped','observer','t1_bubble','timed_in_window'])if(typeof p[k]==='boolean')o.page[k]=p[k];
  o.page.dispatch_ms=ms(p.dispatch_ms);o.page.start_offset_ms=ms(p.start_offset_ms);}
 for(const s of CHAIN_STEPS)if(obj(c[s])){const x=c[s],y={};
  for(const k of ['body','json','names_form','names_date','names_program','response','carries_previous_response'])if(typeof x[k]==='boolean')y[k]=x[k];
  y.keys=keyNames(x.keys);y.response_keys=keyNames(x.response_keys);o[s]=y;}
 return o;
}
export const reportCode=code=>codes.has(code)?code:'OTHER_REPORT_ERROR';
export function reportFailure(v){
 if(!obj(v))return {};
 const r={};
 if(stages.has(v.primary_stage))r.primary_stage=v.primary_stage;
 if(stages.has(v.interrupted_stage))r.interrupted_stage=v.interrupted_stage;
 if(['unknown_dialog','repeated_warning','ownership_changed','submission_refused','verification_failed','native_prompt','probe_timeout','date_entry_rejected','processing_timeout'].includes(v.confirmation_reason))r.confirmation_reason=v.confirmation_reason;
 if(['catalog_form_changed','catalog_form_unverified','catalog_return_unverified','catalog_home_unverified','catalog_result_mismatch','catalog_result_scope_unverified','workbook_validation_unavailable','viewer_before_process','viewer_process_unverified','viewer_attempt_unverified','viewer_ownership_changed','viewer_ownership_unverified','viewer_surface_unverified','download_before_ok','download_origin_unverified','export_ok_unverified'].includes(v.review_reason))r.review_reason=v.review_reason;
 if(codes.has(v.primary_code)||v.primary_code==='OTHER_REPORT_ERROR')r.primary_code=v.primary_code;
 if(codes.has(v.cleanup_code)||v.cleanup_code==='OTHER_REPORT_ERROR')r.cleanup_code=v.cleanup_code;
 if(Number.isSafeInteger(v.attempt)&&v.attempt>0)r.attempt=v.attempt;
 // Retained-date mismatch: only the two report date fields and MM/DD/YYYY values. Any other text is withheld.
 if(obj(v.mismatch)&&['start_date','end_date'].includes(v.mismatch.field)){const date=x=>/^\d{2}\/\d{2}\/\d{4}$/.test(x)?x:null;r.mismatch={field:v.mismatch.field,expected:date(v.mismatch.expected),observed:date(v.mismatch.observed)};}
 if(obj(v.surface)){
  const s={},p=v.surface;
  for(const k of ['page_closed','logout_visible','enterprise_login_visible','system_chooser_visible','discard_visible','form_return_visible','owned_popup_count_capped'])if(typeof p[k]==='boolean')s[k]=p[k];
  for(const k of ['modal_count','report_control_count','owned_popup_count','read_failures'])if(Number.isSafeInteger(p[k])&&p[k]>=0)s[k]=Math.min(64,p[k]);
  if(['pcnx','report_viewer','microsoft','netsmart_auth','other','unknown'].includes(p.origin_class))s.origin_class=p.origin_class;
  if(['home','login','form','other','unknown'].includes(p.route_class))s.route_class=p.route_class;
  if(['complete','partial','unavailable','timed_out','page_closed'].includes(p.read_state))s.read_state=p.read_state;
  if(Object.keys(s).length)r.surface=s;
 }
 if(obj(v.dialog))r.dialog=dialogShape(v.dialog);
 if(obj(v.header))r.header=headerShape(v.header); // workstream J (report-header.mjs)
 if(obj(v.viewer_chain))r.viewer_chain=chainShape(v.viewer_chain);
 if(typeof v.form_why==='string'&&/^[a-z_]{1,40}$/.test(v.form_why))r.form_why=v.form_why;
 // Printed-scope proof per CSV section: flags and the catalog's own rule names only.
 if(Array.isArray(v.scope_sections))r.scope_sections=v.scope_sections.slice(0,8).filter(obj).map(x=>({table:x.table===true,title:x.title===true,dates:x.dates===true,defaults:x.defaults===true,
   missing:Array.isArray(x.missing)?x.missing.filter(s=>typeof s==='string'&&/^[a-z_ ()-]{1,40}$/i.test(s)).slice(0,8):[],seen:Array.isArray(x.seen)?x.seen.filter(s=>typeof s==='string'&&/^[a-z_ ()-]{1,40}$/i.test(s)).slice(0,8):[]})); // Process chain structure: flags, counts and key names only
 if(obj(v.viewer))r.viewer=viewerShape(v.viewer); // workstream J (report-viewer-wait.mjs): blank report window diagnosis
 // 0.18.9 billing: the bounded wait after the mode pick, and the check list's fixed read state (no entry text).
 if(Number.isSafeInteger(v.after_mode_wait_ms)&&v.after_mode_wait_ms>=0)r.after_mode_wait_ms=Math.min(600000,v.after_mode_wait_ms);
 if(obj(v.picker))r.picker=pickerShape(v.picker);
 // 0.18.11 billing agency step: fixed enums and a count only.
 if(obj(v.provider)){const d=v.provider;r.provider={preselected:['none','agency','other','multiple'].includes(d.preselected)?d.preselected:'none',clicked:d.clicked===true,selected_after:Number.isSafeInteger(d.selected_after)&&d.selected_after>=0?Math.min(1000,d.selected_after):0,widget:['checklist','dropdown','multiselect','unknown'].includes(d.widget)?d.widget:'unknown',selected_kinds:Array.isArray(d.selected_kinds)?['option_row','header_select_all','checkbox','token','label','other'].filter(k=>d.selected_kinds.includes(k)):[]};}
 // 0.18.23: why the hygiene Discard refused (counts, a flag and control kinds only).
 // 0.18.27 (Sol R3-4): also the shown change, whether the control was visible at bind and its approval (typed_date / picker_input / hidden_state).
 if(obj(v.discard_surface)){const s=v.discard_surface,n=x=>Number.isSafeInteger(x)&&x>=0?Math.min(100,x):0,kinds=['input','textarea','select','contenteditable'];r.discard_surface={...(s.refused==='surface_changed'?{refused:'surface_changed'}:s.clicked===true?{clicked:true}:{}),unpinned:s.unpinned===true,new_controls:n(s.new_controls),edited_controls:n(s.edited_controls),shown_controls:n(s.shown_controls),...(Number.isSafeInteger(s.ignored_controls)?{ignored_controls:n(s.ignored_controls)}:{}),kinds:Array.isArray(s.kinds)?kinds.filter(k=>s.kinds.includes(k)):[],
  ...(Array.isArray(s.controls)?{controls:s.controls.slice(0,20).filter(obj).map(c=>({change:['new','edited','shown'].includes(c.change)?c.change:'edited',kind:kinds.includes(c.kind)?c.kind:'input',...(['text','number','search','checkbox','radio','date','email','tel','url','password','range','file','color','other'].includes(c.input_type)?{input_type:c.input_type}:{}),visible:c.visible===true,...(typeof c.visible_at_bind==='boolean'?{visible_at_bind:c.visible_at_bind}:{}),readonly:c.readonly===true,disabled:c.disabled===true,own_widget:c.own_widget===true,approved:['typed_date','picker_input','hidden_state'].includes(c.approved)?c.approved:null,counted:c.counted===true}))}:{})};}
 // 0.18.24: the export-options step's fixed state after a failure (enums, flags and bounded counts only).
 if(obj(v.export_options)){const x=v.export_options,ms=y=>Number.isSafeInteger(y)&&y>=0?Math.min(3600000,y):0,cnt=y=>Number.isSafeInteger(y)&&y>=0?Math.min(20,y):null,ctl=y=>obj(y)?{count:cnt(y.count),...(typeof y.visible==='boolean'?{visible:y.visible}:{}),...(typeof y.enabled==='boolean'?{enabled:y.enabled}:{})}:{count:null};
  r.export_options={awaited:x.awaited==='format_options'?'format_options':'export_click',elapsed_ms:ms(x.elapsed_ms),bound_ms:ms(x.bound_ms),native_dialogs:cnt(x.native_dialogs)??0,viewer_closed:x.viewer_closed===true,export_button:ctl(x.export_button),format_options:ctl(x.format_options),dialogs_seen:{viewer:cnt(x.dialogs_seen?.viewer),frame:cnt(x.dialogs_seen?.frame)}};}
 if(obj(v.check_list)){const c=v.check_list,o={};for(const k of ['declared','settled','polls'])if(Number.isSafeInteger(c[k])&&c[k]>=0)o[k]=Math.min(100000,c[k]);if(c.declared===null)o.declared=null;if(typeof c.paged==='boolean')o.paged=c.paged;
  // 0.18.18: the first listed label's structure only: A for letters, 9 for digits, spaces and ASCII punctuation (labelTemplate).
  if(typeof c.first_label_template==='string'&&/^[A9 \x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]{0,60}$/.test(c.first_label_template))o.first_label_template=c.first_label_template;
  if(Number.isSafeInteger(c.first_label_token_count)&&c.first_label_token_count>=0)o.first_label_token_count=Math.min(1000,c.first_label_token_count);
  // 0.18.21: the open sequence's fixed enums and flags.
  if(['already_open_own','closed_other','other_open','unowned_panel'].includes(c.open_state))o.open_state=c.open_state;
  for(const k of ['closed_while_reading','own_open_at_close'])if(typeof c[k]==='boolean')o[k]=c[k];
  if(['body','check_dropdown','panel','other_dropdown','form','other','unknown'].includes(c.focus_at_close))o.focus_at_close=c.focus_at_close;
  // 0.18.22: pinned-panel ownership (Sol R2-3) and the network-total counts (Sol R2-2), counts and enums only.
  if(['closed','replaced','owner_changed','aria_mismatch'].includes(c.owner_state))o.owner_state=c.owner_state;
  // 0.18.27 (Sol R3-6): the network diagnostics through the allowlisted sanitizer (networkDiag).
  if(obj(c.network))o.network=networkDiag(c.network);
  r.check_list=o;}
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

// 0.18.27 (Sol R3-6): the durable / public sanitizer of the listing pass's network diagnostics and evidence. Every name is a fixed
// allowlisted name or a counted placeholder; nothing response-controlled survives: JSON keys are the known NX / SignalR structural
// keys or key_<n>, path segments the same (with [] and the m<i> / $ / $text roots), URL paths masked templates (A, 9, . _ ~ - ?),
// operations and fields fixed enums, hosts pcnx_origin / other_origin_<n>, SignalR targets target_<n>.
const DIAG_KEYS = new Set(['status', 'message', 'focusComponent', 'maximumSize', 'childComponentList', 'required', 'components', 'resultData', 'tabs', 'nxjsonLayer', 'id', 'idkey', 'epidkey', 'ids', 'values', 'value', 'text', 'data', 'additionalData', 'drawTypeDefinition', 'modifiedFieldIndexes', 'serverEventData', 'type', 'target', 'arguments', 'invocationId', 'error', 'result', 'rows', 'items', 'total', 'componentId', 'componentIndex', 'eventType', 'event', 'formId', 'refresh', 'page', 'componentID', 'sourceComponentId', 'targetComponentId', 'eventSource', 'eventTarget', 'source']);
const DIAG_OPERATIONS = ['handleComponentEvent', 'initFormData', 'getFormData', 'getFormsAccessibleByUser', 'getRefreshWidgetData', 'getAssignedWidgets', 'getFacilityBannerMessage', 'other'];
const DIAG_FIELDS = ['text', 'value', 'data', 'additionalData', 'drawTypeDefinition', 'nxjsonLayer', 'other'];
const DIAG_DELIMS = ['pipe', 'caret', 'tilde', 'semicolon', 'crlf', 'lf', 'tab', 'rs', 'us', 'gs', 'fs'];
const CONTRACT_REASONS = ['no_request_body', 'request_time_unknown', 'stale_request', 'link_collision', 'duplicate_code', 'picker_unidentified', 'picker_unconfirmed', 'picker_ambiguous', 'observation_gap', 'no_source', 'later_update', 'ambiguous_component', 'no_component_id', 'uncorrelated', 'no_field', 'no_labels', 'duplicate_rendered', 'no_entries', 'malformed_entry', 'code_mismatch', 'decoding_conflict', 'separator_mismatch', 'entry_mismatch', 'placeholder_mismatch', 'envelope_contradiction'];
const DECODINGS = ['raw', 'html', 'json', 'json_html', 'html_json'];
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const dCount = (v, max = 100000) => Number.isSafeInteger(v) && v >= 0 ? Math.min(max, v) : 0;
const dKey = v => typeof v === 'string' && (v === '' || DIAG_KEYS.has(v) || /^key_\d{1,3}$/.test(v)) ? v : 'key_0';
const dPath = v => typeof v === 'string' && v.length <= 120 && v.split('>').every(part => part.split('.').every(seg => { const m = /^(.*?)((?:\[\])*)$/.exec(seg); return m[1] === '' || m[1] === '$' || m[1] === '$text' || /^m\d{1,2}$/.test(m[1]) || DIAG_KEYS.has(m[1]) || /^key_\d{1,3}$/.test(m[1]); })) ? v : '?';
const dUrl = v => typeof v === 'string' && /^[A9\/._~?-]{0,120}$/.test(v) ? v : '?';
const dHost = v => typeof v === 'string' && /^(pcnx_origin|other_origin_\d{1,3})$/.test(v) ? v : 'other_origin_0';
const dTarget = v => typeof v === 'string' && /^target_\d{1,2}$/.test(v) ? v : 'target_0';
const dMasked = v => typeof v === 'string' && v.length <= 1000 && /^(?:\\u[0-9A-F]{4}|[9A \t\r\n!-\/:-@\[-`{-~])*$/.test(v) && !/[0-8B-Za-z]/.test(v.replace(/\\u[0-9A-F]{4}/g, '')) ? v : '?';
const dPairs = (v, cap, max) => Array.isArray(v) ? v.slice(0, cap).filter(p => Array.isArray(p) && p.length === 2 && p.every(x => Number.isSafeInteger(x) && x >= 0) && p[0] <= max).map(([a, b]) => [a, Math.min(2000000, b)]) : [];
const dStruct = s => ({ masked_prefix: dMasked(s.masked_prefix), punct: dPairs(s.punct, 40, 0x10ffff), digit_runs: dPairs(s.digit_runs, 30, 2000000), label_pattern_matches: dCount(s.label_pattern_matches), decoded_label_pattern_matches: dCount(s.decoded_label_pattern_matches), html_entities: s.html_entities === true, json_escapes: s.json_escapes === true });
// The structure of the bound list field (contract diagnostics, and checks.list_source with diagnose_list_source).
// 0.18.28: the value-free correlation diagnostics of the contract: masked templates (A, 9, printable ASCII punctuation, at most 64
// characters) of the picker's DOM facts and of the component ids seen, request key names (allowlist / key_<n>), comparison results.
const COMPARISONS = ['list_entry_vs_rendered', 'request_reference_vs_component', 'request_reference_vs_tree', 'request_index_vs_component', 'dom_id_vs_component_id', 'dom_name_vs_component_id', 'dom_aria_vs_component_id', 'dom_data_vs_component_id', 'ancestor_id_vs_component_id', 'dom_id_in_child_list', 'label_vs_init_label', 'request_url_vs_component', 'request_timing_single', 'label_attr_vs_component_id', 'dom_label_vs_init_label', 'request_sibling_in_init', 'sibling_label_vs_operated', 'request_timing_in_operated_window', 'field_name_vs_label', 'dom_label_text_vs_field_label', 'request_exact_endpoint', 'request_body_captured', 'request_after_last_edit', 'request_same_form', 'sibling_bound_to_operated', 'link_unique', 'request_single_reference', 'request_envelope_consistent'];
const ROLES = ['date', 'mode', 'provider', 'choice'], LABEL_KEYS = ['label', 'toolTip', 'caption', 'title', 'text'];
// 0.18.33: the sibling binding attribute and the value-free attribute inventory of the units (the check picker and the operated controls).
const SIBLING_ATTRS = ['hidden_state_attr', 'label_id', 'label_for', 'dom_id', 'descendant_id', 'row_id', 'name_attr', 'data_attr', 'aria_attr', 'class_token', 'label_attr_other', 'other'];
// 0.18.34: the hidden state inventory (per changed hidden state input group, the role of its edit window).
const dHiddenInventory = v => (Array.isArray(v) ? v.slice(0, 8).filter(isObj).map(u => ({ role: [...ROLES, 'other'].includes(u.role) ? u.role : 'other', elements: dCount(u.elements, 100), attrs: dCount(u.attrs, 1000), nx: dCount(u.nx, 1000), items: Array.isArray(u.items) ? u.items.slice(0, 40).filter(isObj).map(x => ({ el: x.el === 'hidden_parent' ? 'hidden_parent' : 'hidden_input', attr: dAttrName(x.attr), value: dMask64(x.value), nx: x.nx === true, sibling: x.sibling === true, component: x.component === true })) : [] })) : []);
// 0.18.35 (Sol R5-6): ARIA attribute names only from the standard WAI-ARIA list (an arbitrary aria-* name could carry data).
const ARIA = new Set(['aria-activedescendant', 'aria-atomic', 'aria-autocomplete', 'aria-braillelabel', 'aria-brailleroledescription', 'aria-busy', 'aria-checked', 'aria-colcount', 'aria-colindex', 'aria-colindextext', 'aria-colspan', 'aria-controls', 'aria-current', 'aria-describedby', 'aria-description', 'aria-details', 'aria-disabled', 'aria-dropeffect', 'aria-errormessage', 'aria-expanded', 'aria-flowto', 'aria-grabbed', 'aria-haspopup', 'aria-hidden', 'aria-invalid', 'aria-keyshortcuts', 'aria-label', 'aria-labelledby', 'aria-level', 'aria-live', 'aria-modal', 'aria-multiline', 'aria-multiselectable', 'aria-orientation', 'aria-owns', 'aria-placeholder', 'aria-posinset', 'aria-pressed', 'aria-readonly', 'aria-relevant', 'aria-required', 'aria-roledescription', 'aria-rowcount', 'aria-rowindex', 'aria-rowindextext', 'aria-rowspan', 'aria-selected', 'aria-setsize', 'aria-sort', 'aria-valuemax', 'aria-valuemin', 'aria-valuenow', 'aria-valuetext']);
const dAttrName = n => (typeof n === 'string' && (/^(id|for|name|class|other)$/.test(n) || ARIA.has(n) || /^data-[A9?_\-]{0,40}$/.test(n)) ? n : 'other');
const dInventory = v => (Array.isArray(v) ? v.slice(0, 8).filter(isObj).map(u => ({ unit: ['check', ...ROLES, 'other'].includes(u.unit) ? u.unit : 'other', elements: dCount(u.elements, 1000), attrs: dCount(u.attrs, 5000), nx: dCount(u.nx, 5000), items: Array.isArray(u.items) ? u.items.slice(0, 40).filter(isObj).map(x => ({ el: ['label', 'widget', 'descendant', 'box', 'ancestor'].includes(x.el) ? x.el : 'widget', attr: dAttrName(x.attr), value: dMask64(x.value), nx: x.nx === true, sibling: x.sibling === true, component: x.component === true })) : [] })) : []);
const dMask64 = v => typeof v === 'string' && v.length <= 64 && /^[A9\x20-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]*$/.test(v) ? v : '?';
const dMasks = (v, cap) => Array.isArray(v) ? v.slice(0, cap).map(dMask64) : [];
const dDom = e => isObj(e) ? { id: dMask64(e.id), name: dMask64(e.name), aria: Array.isArray(e.aria) ? e.aria.slice(0, 3).filter(isObj).map(a => ({ attr: ['aria-controls', 'aria-owns', 'aria-labelledby'].includes(a.attr) ? a.attr : 'other', value: dMask64(a.value) })) : [], data_names: dMasks(e.data_names, 20) } : null;
export function correlationShape(c) {
  if (!isObj(c)) return null;
  const r = c.request, b = v => v === true;
  return { init_observed: c.init_observed === true, candidate_found: c.candidate_found === true, ...(typeof c.component === 'string' ? { component: dMask64(c.component) } : {}), ...(typeof c.component_parent === 'string' ? { component_parent: dMask64(c.component_parent) } : {}), component_children: dMasks(c.component_children, 20),
    dom: isObj(c.dom) ? { picker: dDom(c.dom.picker), combobox: dDom(c.dom.combobox), ancestors: dMasks(c.dom.ancestors, 4), label: isObj(c.dom.label) ? { id: dMask64(c.dom.label.id), for: dMask64(c.dom.label.for), text: dMask64(c.dom.label.text) } : null } : null,
    ...(isObj(r) ? { request: { ...(r.recorded === false ? { recorded: false } : r.method !== undefined ? { method: ['GET', 'POST', 'PUT', 'PATCH', 'other'].includes(r.method) ? r.method : 'other', content: ['json', 'form', 'multipart', 'text', 'other', 'none'].includes(r.content) ? r.content : 'other', has_post_data: b(r.has_post_data), post_data_length: dCount(r.post_data_length, 2000000), post_data_null: b(r.post_data_null), post_data_buffer_null: b(r.post_data_buffer_null), post_data_error: b(r.post_data_error) } : {}),
      ...(['json', 'form', 'multipart', 'other', 'none'].includes(r.body_format) ? { body_format: r.body_format } : {}), inexact_exchanges: dCount(r.inexact_exchanges, 100), ...(Number.isSafeInteger(r.known_refs) ? { known_refs: dCount(r.known_refs, 20) } : {}), url_has_query: b(r.url_has_query), substring_only_tokens: dMasks(r.substring_only_tokens, 20),
      ...(isObj(r.envelope) ? { envelope: { kind: r.envelope.kind === 'recognized' ? 'recognized' : 'unrecognized', target_key: typeof r.envelope.target_key === 'string' ? dKey(r.envelope.target_key) : null, ref_paths: Array.isArray(r.envelope.ref_paths) ? r.envelope.ref_paths.slice(0, 6).map(dPath) : [], ref_key_class: ['target', 'cache', 'other'].includes(r.envelope.ref_key_class) ? r.envelope.ref_key_class : null, index_refs: dCount(r.envelope.index_refs, 20), contradiction: ['target_names_other', 'index_conflict', 'cache_only_reference'].includes(r.envelope.contradiction) ? r.envelope.contradiction : null } } : {}),
      ...(Array.isArray(r.vs_operations) ? { vs_operations: r.vs_operations.slice(0, 8).filter(isObj).map(o => ({ role: [...ROLES, 'other'].includes(o.role) ? o.role : 'other', edited: b(o.edited), after_start: typeof o.after_start === 'boolean' ? o.after_start : null, after_last_mutation: typeof o.after_last_mutation === 'boolean' ? o.after_last_mutation : null })) } : {}),
      ...(Number.isSafeInteger(r.mutation_marks_missing) ? { mutation_marks_missing: dCount(r.mutation_marks_missing, 20) } : {}), ...(Number.isSafeInteger(r.init_definitions) ? { init_definitions: dCount(r.init_definitions, 20) } : {}) } } : {}),
    ...(typeof c.sibling === 'string' ? { sibling: dMask64(c.sibling) } : {}), ...(Number.isSafeInteger(c.sibling_refs) ? { sibling_refs: dCount(c.sibling_refs, 20) } : {}), ...(typeof c.sibling_same_form === 'boolean' ? { sibling_same_form: c.sibling_same_form } : {}), ...(Number.isSafeInteger(c.sibling_owners) ? { sibling_owners: dCount(c.sibling_owners, 20) } : {}),
    sibling_match: ['sibling_label', 'sibling_dom', 'sibling_hidden_state'].includes(c.sibling_match) ? c.sibling_match : null, sibling_form_relation: ['same_token', 'same_definition'].includes(c.sibling_form_relation) ? c.sibling_form_relation : null,
    ...(isObj(c.hidden_binding) ? { hidden_binding: { groups: dCount(c.hidden_binding.groups, 20), window_components: dCount(c.hidden_binding.window_components, 20), outside: dCount(c.hidden_binding.outside, 100), would_bind: b(c.hidden_binding.would_bind) } } : {}), ...(c.hidden_route === 'diagnostic_only' ? { hidden_route: 'diagnostic_only' } : {}),
    ...(isObj(c.init_dependency) ? { init_dependency: { component_in_init: b(c.init_dependency.component_in_init), sibling_in_init: b(c.init_dependency.sibling_in_init), component_names_sibling: Array.isArray(c.init_dependency.component_names_sibling) ? c.init_dependency.component_names_sibling.slice(0, 6).map(dPath) : [], sibling_names_component: Array.isArray(c.init_dependency.sibling_names_component) ? c.init_dependency.sibling_names_component.slice(0, 6).map(dPath) : [] } } : {}), ...(Array.isArray(c.hidden_state_inventory) ? { hidden_state_inventory: dHiddenInventory(c.hidden_state_inventory) } : {}), sibling_role: ROLES.includes(c.sibling_role) ? c.sibling_role : null, sibling_attr: SIBLING_ATTRS.includes(c.sibling_attr) ? c.sibling_attr : null,
    ...(typeof c.form_template === 'string' ? { form_template: dMask64(c.form_template) } : {}), ...(typeof c.sibling_form_template === 'string' ? { sibling_form_template: dMask64(c.sibling_form_template) } : {}), ...(Array.isArray(c.attribute_inventory) ? { attribute_inventory: dInventory(c.attribute_inventory) } : {}),
    ...(isObj(c.dom_index) ? { dom_index: { elements: dCount(c.dom_index.elements), truncated: b(c.dom_index.truncated), extras_truncated: b(c.dom_index.extras_truncated), derived: b(c.dom_index.derived), ...(c.dom_index.unavailable === true ? { unavailable: true } : {}) } } : {}),
    ...(isObj(c.link_collisions) ? { link_collisions: { outside_check: dCount(c.link_collisions.outside_check, 100), labels: dCount(c.link_collisions.labels, 100), picker_other_components: dCount(c.link_collisions.picker_other_components, 100), aliases: dCount(c.link_collisions.aliases, 100) } } : {}),
    ...(isObj(c.link_normalization) ? { link_normalization: { kind: c.link_normalization.kind === 'normalized' ? 'normalized' : 'literal', prefix_stripped: b(c.link_normalization.prefix_stripped), star_mapped: b(c.link_normalization.star_mapped) } } : {}),
    init_match: c.init_match === 'exact' ? 'exact' : null, label_field: LABEL_KEYS.includes(c.label_field) ? c.label_field : null, init_ids: dMasks(c.init_ids, 60), init_label_ids: dMasks(c.init_label_ids, 5), response_ids: dMasks(c.response_ids, 30), request_keys: Array.isArray(c.request_keys) ? c.request_keys.slice(0, 40).map(dKey) : [], request_tokens: dMasks(c.request_tokens, 20),
    comparisons: Array.isArray(c.comparisons) ? c.comparisons.slice(0, 40).filter(x => isObj(x) && COMPARISONS.includes(x.check)).map(x => ({ check: x.check, result: ['pass', 'fail', 'skipped'].includes(x.result) ? x.result : 'skipped' })) : [] };
}
export function listSourceShape(s) {
  if (!isObj(s)) return null;
  return { ...(Number.isSafeInteger(s.length) ? { length: dCount(s.length, 2000000) } : {}), ...(typeof s.masked_prefix === 'string' ? { masked_prefix: dMasked(s.masked_prefix) } : {}), punct: dPairs(s.punct, 40, 0x10ffff), digit_runs: dPairs(s.digit_runs, 30, 2000000),
    entries: dCount(s.entries), ...(s.format === 'nx_query' ? { format: 'nx_query', malformed: dCount(s.malformed), code_mismatches: dCount(s.code_mismatches), percent_decoded: s.percent_decoded === true } : {}), ...(s.generic_parse === 'ok' || CONTRACT_REASONS.includes(s.generic_parse) ? { generic_parse: s.generic_parse } : {}), separator_template: typeof s.separator_template === 'string' ? dMasked(s.separator_template).slice(0, 80) : null, ...(CONTRACT_REASONS.includes(s.parse) ? { parse: s.parse } : {}), ...(isObj(s.correlation) ? { correlation: correlationShape(s.correlation) } : {}) };
}
const dShape = r => ({ ...(typeof r.host === 'string' ? { host: dHost(r.host) } : {}), ...(['http', 'socket'].includes(r.source) ? { source: r.source } : {}), ...(DIAG_OPERATIONS.includes(r.operation) ? { operation: r.operation } : {}),
  ...(['json', 'text', 'html', 'xml', 'binary', 'other', 'none', 'frame', 'image', 'script', 'css', 'font'].includes(r.content) ? { content: r.content } : {}), ...(Number.isSafeInteger(r.size) ? { size: Math.min(2000000, Math.max(0, r.size)) } : {}),
  ...(['before_dates', 'after_dates_before_open', 'after_open'].includes(r.bucket) ? { bucket: r.bucket } : {}), ...(typeof r.path === 'string' ? { path: dUrl(r.path) } : {}), ...(Array.isArray(r.targets) ? { targets: r.targets.slice(0, 5).map(dTarget) } : {}), ...(Number.isSafeInteger(r.parts) ? { parts: dCount(r.parts) } : {}),
  top: ['object', 'array', 'string', 'number', 'boolean', 'null', 'text', 'multi', 'none'].includes(r.top) ? r.top : 'other', ...(typeof r.before_open === 'boolean' ? { before_open: r.before_open } : {}),
  ...(Array.isArray(r.strings) ? { strings: r.strings.slice(0, 12).filter(isObj).map(s => ({ path: dPath(s.path), length: dCount(s.length), json: s.json === true, delimiters: Array.isArray(s.delimiters) ? s.delimiters.slice(0, DIAG_DELIMS.length).filter(d => isObj(d) && DIAG_DELIMS.includes(d.delimiter)).map(d => ({ delimiter: d.delimiter, entries: dCount(d.entries), with_a: dCount(d.with_a), with_b: dCount(d.with_b), with_id: dCount(d.with_id), with_label: dCount(d.with_label) })) : [], ...(isObj(s.structure) ? { structure: dStruct(s.structure) } : {}) })) } : {}),
  keys: Array.isArray(r.keys) ? r.keys.slice(0, 60).map(dKey) : [], arrays: Array.isArray(r.arrays) ? r.arrays.slice(0, 20).filter(isObj).map(a => ({ path: dPath(a.path), length: dCount(a.length) })) : [],
  objects: Array.isArray(r.objects) ? r.objects.slice(0, 5).filter(isObj).map(a => ({ path: dPath(a.path), length: dCount(a.length), first: Array.isArray(a.first) ? a.first.slice(0, 30).filter(isObj).map(x => ({ key: dKey(x.key), type: ['string', 'number', 'boolean', 'null', 'object', 'array', 'undefined'].includes(x.type) ? x.type : 'other', matches: ['A', 'B', 'id', 'date', 'label'].includes(x.matches) ? x.matches : null })) : [] })) : [] });
const NETWORK_COUNTS = ['json_responses', 'candidates', 'list_like', 'list_like_after', 'http_responses', 'socket_frames', 'sockets', 'binary_frames', 'other_origin_responses', 'other_host_sockets', 'oversize', 'unbounded', 'dropped', 'unreadable', 'timed_out', 'unknown_keys'];
const CONTRACT_COUNTS = ['rendered', 'events', 'dropped', 'oversize', 'unbounded', 'unreadable', 'timed_out', 'sources', 'component_entries', 'entries', 'separator_templates', 'placeholders_in_source'];
// The network diagnostics of a listing that is not proven complete (check_list.network, and list_evidence_detail.network of an
// accept_unknown_coverage run).
export function networkDiag(v) {
  if (!isObj(v)) return {};
  const n = {};
  for (const k of NETWORK_COUNTS) if (Number.isSafeInteger(v[k]) && v[k] >= 0) n[k] = Math.min(100000, v[k]);
  if (isObj(v.contract)) { const c = v.contract; n.contract = { reason: CONTRACT_REASONS.includes(c.reason) ? c.reason : 'no_source', ...(DIAG_FIELDS.includes(c.field) ? { field: c.field } : {}), ...(typeof c.confirmed_by_init === 'boolean' ? { confirmed_by_init: c.confirmed_by_init } : {}) }; for (const k of CONTRACT_COUNTS) if (Number.isSafeInteger(c[k]) && c[k] >= 0) n.contract[k] = Math.min(100000, c[k]); if (isObj(c.structure)) n.contract.structure = listSourceShape(c.structure); if (isObj(c.correlation)) n.contract.correlation = correlationShape(c.correlation); }
  if (isObj(v.classifier)) n.classifier = { rule: ['label_text', 'components', 'delimited_components', 'embedded_json', 'embedded_labels'].includes(v.classifier.rule) ? v.classifier.rule : 'other', ...(DIAG_OPERATIONS.includes(v.classifier.operation) ? { operation: v.classifier.operation } : {}), ...(['http', 'socket'].includes(v.classifier.source) ? { source: v.classifier.source } : {}) };
  if (Array.isArray(v.shape)) n.shape = v.shape.slice(0, 12).filter(isObj).map(dShape);
  if (Array.isArray(v.other_origin)) n.other_origin = v.other_origin.slice(0, 60).filter(isObj).map(x => ({ host: dHost(x.host), path: dUrl(x.path), type: ['xhr', 'fetch', 'document', 'websocket', 'eventsource', 'other', 'script', 'stylesheet', 'image', 'font', 'media', 'manifest', 'texttrack'].includes(x.type) ? x.type : 'other', content: ['json', 'text', 'html', 'xml', 'binary', 'other', 'none', 'image', 'script', 'css', 'font'].includes(x.content) ? x.content : 'other', size: Number.isSafeInteger(x.size) && x.size >= 0 ? Math.min(100000000, x.size) : null, ...(['before_dates', 'after_dates_before_open', 'after_open'].includes(x.bucket) ? { bucket: x.bucket } : {}) }));
  if (Array.isArray(v.other_origin_shapes)) n.other_origin_shapes = v.other_origin_shapes.slice(0, 6).filter(isObj).map(dShape);
  return n;
}
// checks.list_evidence_detail of a result: the rendered-list end facts and either the component-list evidence (fixed enums and
// counts) or, for an accept_unknown_coverage run, the network diagnostics. Applied before the result is returned or stored.
export function listEvidenceDetail(d) {
  if (!isObj(d)) return null;
  const out = { ...(Number.isSafeInteger(d.options) ? { options: dCount(d.options) } : {}), ...(typeof d.wrapper_scrollable === 'boolean' ? { wrapper_scrollable: d.wrapper_scrollable } : {}) };
  const w = d.network;
  if (isObj(w) && w.evidence === 'component_list') out.network = { evidence: 'component_list', operation: 'handleComponentEvent', field: DIAG_FIELDS.includes(w.field) ? w.field : 'other', decoding: DECODINGS.includes(w.decoding) ? w.decoding : 'raw', correlation: ['component', 'tree', 'component_index', 'sibling_event'].includes(w.correlation) ? w.correlation : 'component', ...(w.correlation === 'sibling_event' ? { sibling_match: ['sibling_label', 'sibling_dom', 'sibling_hidden_state'].includes(w.sibling_match) ? w.sibling_match : 'sibling_dom', sibling_role: ROLES.includes(w.sibling_role) ? w.sibling_role : null, sibling_attr: SIBLING_ATTRS.includes(w.sibling_attr) ? w.sibling_attr : null } : {}), link: ['dom_id', 'name', 'aria', 'data', 'label_attr'].includes(w.link) ? w.link : 'dom_id', ...(w.link_normalization === 'normalized' ? { link_normalization: 'normalized' } : {}), confirmed_by_init: w.confirmed_by_init === true,
    entries: dCount(w.entries), rendered: dCount(w.rendered), placeholders_rendered: dCount(w.placeholders_rendered), placeholders_in_source: dCount(w.placeholders_in_source), separator_templates: dCount(w.separator_templates), sources: dCount(w.sources), later_updates: dCount(w.later_updates), gaps: dCount(w.gaps) };
  else if (isObj(w)) out.network = networkDiag(w);
  return out;
}
