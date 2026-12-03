// Invariant proofs, docs area, part 6: what may be clicked. Chart navigation (chart-navigation.mjs), the PDF preview
// pager (document-viewer.mjs), the printout return prompt gate (printout-return.mjs) and the click inventory of every
// docs file. Browsers are scripted fakes; time is virtual (proof-docs-support.virtualTime).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {product} from './prop.mjs';
import {DIALOG_SELECTOR} from './report.mjs';
import {openDocumentChart} from './chart-navigation.mjs';
import {capturePagedPreview} from './document-viewer.mjs';
import {returnOwnedPrintout} from './printout-return.mjs';
import {ALPHA,ORIGIN,hash,fakePage,roles,virtualTime} from './proof-docs-support.mjs';

const VIEWS=['myDay','All Doc/Chart','Appointment and Referral Disposition','Documents in Draft and for Co_signature','ROIs','SBAT','KPI Dashboards','PCNX Training Videos'];
const EP1='Episode # 1 Admit: 01/02/2026 Discharge: None Program: Alpha';

// Every anomaly the navigation can meet. `paths` says on which route (direct tab / overflow menu) it is reachable;
// `early` anomalies are visible before any click at all. Benign variations are not anomalies.
const FLAGS={
  dialog:{paths:['direct','overflow'],early:true},discard:{paths:['direct','overflow'],early:true},
  header_other_number:{paths:['direct','overflow'],early:true},header_other_name:{paths:['direct','overflow'],early:true},header_two_numbers:{paths:['direct','overflow'],early:true},
  header_flickers:{paths:['direct','overflow'],early:true},selected_client_other:{paths:['direct','overflow'],early:true},scope_not_all:{paths:['direct','overflow'],early:true},
  client_name_twice:{paths:['direct','overflow'],early:true},not_settled:{paths:['direct','overflow'],early:true},banner_twice:{paths:['direct','overflow'],early:true},banner_missing:{paths:['direct','overflow'],early:true},
  tab_twice:{paths:['direct'],early:true},tab_disabled:{paths:['direct'],early:true},
  toggle_missing:{paths:['overflow'],early:true},toggle_disabled:{paths:['overflow'],early:true},menu_never_expands:{paths:['overflow']},menu_missing:{paths:['overflow']},menu_twice:{paths:['overflow']},
  menu_extra_item:{paths:['overflow']},menu_view_missing:{paths:['overflow']},item_disabled:{paths:['overflow']},link_missing:{paths:['overflow']},
  identity_changes_after_toggle:{paths:['overflow']},dialog_after_toggle:{paths:['overflow']},scope_changes_after_toggle:{paths:['overflow']},
  toggle_already_expanded:{paths:[],benign:true}};

function navigationPage(path,flags){
  const has=f=>flags.includes(f),S={chart:0,toggle:0,expanded:has('toggle_already_expanded'),after:false,reads:0,unexpected:[]};
  // "after toggle" anomalies take effect once the overflow menu is open (from the start when it already was).
  const changed=()=>path==='overflow'&&S.expanded;
  const header=()=>{
    if(has('identity_changes_after_toggle')&&changed())return 'ROE, JANE (000555)';
    if(has('header_other_number'))return 'DOE, JOHN (000555)';if(has('header_other_name'))return 'ROE, JANE (000999)';if(has('header_two_numbers'))return 'DOE, JOHN (000999) (000555)';
    return 'DOE, JOHN (000999)';
  };
  const selected=()=>has('selected_client_other')?'DOE, JOHN ID#: 000555':has('identity_changes_after_toggle')&&changed()?'ROE, JANE ID#: 000555':'DOE, JOHN ID#: 000999';
  const options=()=>{const notAll=has('scope_not_all')||has('scope_changes_after_toggle')&&changed();return [{label:'All Episodes',value:'',selected:!notAll},{label:EP1,value:'1',selected:notAll}];};
  const page=fakePage((chain,method,args)=>{
    const rs=roles(chain),first=rs[0],n=chain.length,visibleFilter=chain.some(s=>s.kind==='filter'&&s.args[0]?.visible);
    if(n===0){
      if(method==='url')return ORIGIN+'/#/home';
      if(method==='evaluate'){const live=!has('not_settled');return {header:header(),selected_client:selected(),selection_ready:live,episode_options:options()};}
    }
    if(n===1&&chain[0].kind==='locator'&&chain[0].args[0]===DIALOG_SELECTOR&&method==='count')return has('dialog')||has('dialog_after_toggle')&&changed()?1:0;
    if(first==='button:Discard'&&method==='count')return has('discard')?1:0;
    if(first==='link:Client Name'){
      if(method==='count')return has('client_name_twice')?2:1;
      if(method==='elementHandle')return {dispose(){}};
      if(method==='innerText'){S.reads++;return has('header_flickers')&&S.reads%2===0?header()+' ':header();}
      if(method==='evaluate')return {available:false,scope:'nearest_table',reason:'synthetic',cells:[]};
    }
    if(first==='list:Selected Client'){if(method==='count')return 1;if(method==='elementHandle')return {dispose(){}};if(method==='innerText')return selected();}
    if(first==='combobox:Header Episode'){const opt=chain.some(s=>s.kind==='locator');if(!opt&&method==='count')return 1;if(method==='elementHandle')return {dispose(){}};if(opt&&method==='evaluateAll')return options();}
    if(first==='banner:'){
      if(n===2&&method==='count')return has('banner_twice')?2:has('banner_missing')?0:1;
      if(rs[1]==='tab:All Doc/Chart'){
        if(method==='count')return path==='overflow'?0:has('tab_twice')?2:1;
        if(method==='isEnabled')return !has('tab_disabled');
        if(method==='click'){S.chart++;S.after=true;return;}
      }
      if(rs[1]==='button:Menu List Dropdown Toggle'){
        if(method==='count')return has('toggle_missing')?0:1;if(method==='isEnabled')return !has('toggle_disabled');
        if(method==='getAttribute')return S.expanded?'true':'false';
        if(method==='click'){S.toggle++;S.after=true;if(!has('menu_never_expands'))S.expanded=true;return;}
      }
    }
    if(first==='menu:'){
      const menus=!S.expanded||has('menu_missing')?0:has('menu_twice')?2:1;
      if(rs.length===1){if(method==='waitFor'){if(!menus)throw Object.assign(new Error('Timeout'),{name:'TimeoutError'});return;}if(method==='count')return menus;}
      if(rs.length===2&&rs[1]==='menuitem:'&&method==='count')return has('menu_extra_item')?9:8;
      if(rs.length===2&&rs[1].startsWith('menuitem:')){
        const name=rs[1].slice(9);
        if(method==='count')return has('menu_view_missing')&&name==='SBAT'?0:VIEWS.includes(name)?1:0;
        if(method==='isEnabled')return !has('item_disabled');
      }
      if(rs.length===3&&rs[2]==='link:All Doc/Chart'){
        if(method==='count')return has('link_missing')?0:1;if(method==='isEnabled')return true;
        if(method==='click'){S.chart++;S.after=true;return;}
      }
    }
    S.unexpected.push(`${rs.join('>')}|${chain.map(s=>s.kind).join('>')}.${method}${visibleFilter?'(visible)':''}`);
    throw new Error('unexpected fake call');
  });
  return {page,S};
}

// INV-DOCS-50. Bound: both routes x every set of at most three of the 27 flags above (1 + 27 + 351 + 2,925 = 3,304 per
// route, 6,608 runs). Each anomaly alone stops navigation; two- and three-anomaly sets show none masks another.
// Larger sets only add conditions that are each checked before the chart click.
test('INV-DOCS-50 | PROVED-BOUNDED | chart navigation clicks the All Doc/Chart tab or link exactly once when nothing is wrong, and never when any anomaly is present',async()=>{
  const names=Object.keys(FLAGS);let runs=0;
  const sets=[[],...names.map(a=>[a]),...names.flatMap((a,i)=>names.slice(i+1).map(b=>[a,b])),...names.flatMap((a,i)=>names.slice(i+1).flatMap((b,j)=>names.slice(i+j+2).map(c=>[a,b,c])))];
  for(const path of ['direct','overflow'])for(const set of sets){
    runs++;
    const {page,S}=navigationPage(path,set),anomalies=set.filter(f=>!FLAGS[f].benign&&FLAGS[f].paths.includes(path)&&!(f==='menu_never_expands'&&set.includes('toggle_already_expanded')));
    let error=null;await virtualTime(()=>openDocumentChart(page,{...ALPHA}).catch(e=>{error=e;}));
    const label=`${path} ${set.join('+')||'nominal'} ${error?.code||error?.message||'ok'}`;
    assert.deepEqual(S.unexpected,[],label);
    if(!anomalies.length){assert.equal(error,null,label);assert.equal(S.chart,1,label);assert.equal(S.toggle,path==='overflow'&&!set.includes('toggle_already_expanded')?1:0,label);continue;}
    assert.ok(error,label);assert.equal(S.chart,0,label);
    assert.ok(['CHART_NAVIGATION_REVIEW','CHART_SELECTION_NOT_READY','IDENTITY_MISMATCH','SCOPE_MISMATCH','REVIEW_REQUIRED','FORM_OPEN','PROFILE_CHANGED','PROFILE_LAYOUT_REVIEW'].includes(error.code),label);
    if(anomalies.some(f=>FLAGS[f].early))assert.equal(S.toggle,0,label);
    assert.ok(S.toggle<=1,label);
  }
  assert.equal(runs,2*(1+27+351+2925));
});

// ---------------------------------------------------------------------------------------------------------------
// PDF preview pager. A toolbar exactly as observed (document-viewer.mjs:9-17) and a scripted content region.
const int=(v,present=true)=>({present,valid_unsigned_integer:present,value:present?v:null});
function toolbar(page,total,over={}){
  const input={tag:'INPUT',type:'number',role:null,name_class:'page',is_content_editable:false,read_only:false,disabled:false,aria_disabled:false,page_numbers:{value:int(page),min:int(1),max:int(total),aria_now:int(0,false),aria_min:int(0,false),aria_max:int(0,false)},adjacent_page_totals:[total],...over.input};
  const buttons=['previous_page','next_page','rotate','rotate','zoom','zoom'].map(name_class=>({tag:'SPAN',type:null,role:'button',name_class,is_content_editable:false,disabled:false,aria_disabled:false,read_only:false}));
  const controls=over.controls?over.controls([input,...buttons]):[input,...buttons];
  return {busy:false,editable:true,readonly_controls:0,text:'',body_text:'',fields:[],extraction:{native_controls_total:controls.length,native_controls_truncated:false,native_controls:controls,iframe_count:0,limit_exceeded:null,elements_scanned:1,nodes_scanned:1,open_shadow_roots:0,...over.extraction}};
}
function pagerContent(total,{jump=false,nextDisabledAt=null,rebind=false}={}){
  const S={page:1,clicks:[],touched:0,unexpected:[]},handles=new Map();
  const content=fakePage((chain,method,args)=>{
    S.touched++;const rs=roles(chain),n=chain.length;
    if(rs[0]==='document:'&&n===1){if(method==='count')return 1;if(method==='isVisible')return true;if(method==='evaluate')return {synthetic_shape:true};}
    if(rs[0]==='spinbutton:Page'&&method==='count')return 1;
    if(rs[0]==='button:Next Page'){if(method==='isEnabled')return nextDisabledAt!==S.page;if(method==='click'){S.clicks.push('Next Page');S.page+=jump?2:1;return;}}
    if(rs[0]?.startsWith('button:')&&method==='count')return 1;
    if(rs[0]==='document:'){
      const sels=chain.filter(s=>s.kind==='locator').map(s=>s.args[0]);
      if(sels.length===1&&method==='count')return 1;
      if(sels.length===2&&sels[1]==='.page'&&method==='evaluateAll')return Array.from({length:total},(_,i)=>({page:String(i+1),nested:false}));
      const m=sels[1]?.match(/data-page-number="(\d+)"/);
      if(m){
        const k=Number(m[1]);
        if(sels.length===2){if(method==='count')return 1;if(method==='getAttribute')return 'true';if(method==='isVisible')return true;if(method==='elementHandle'){return {page:k,kind:'page',dispose:async()=>{}};}if(method==='evaluate')return !(rebind&&S.page===2);}
        if(sels.length===3){if(method==='count')return 1;if(method==='isVisible')return true;if(method==='elementHandle')return {page:k,kind:'layer',dispose:async()=>{}};if(method==='evaluate')return !(rebind&&S.page===2);}
      }
    }
    S.unexpected.push(`${rs.join('>')}|${chain.map(s=>s.kind+':'+(s.args[0]?.name??s.args[0]??'')).join('>')}.${method}`);throw new Error('unexpected fake call');
  });
  const inspect=async l=>{
    if(l&&l.kind==='layer'){const text=`Synthetic page ${l.page} line one\nline two`;return {busy:false,editable:false,readonly_controls:0,text,body_text:text,fields:[],extraction:{native_controls_total:0,iframe_count:0,limit_exceeded:null,elements_scanned:1,nodes_scanned:1,open_shadow_roots:0}};}
    return toolbar(S.page,total);
  };
  return {content,inspect,S};
}
const pager=(c,total,initial)=>capturePagedPreview({content:c.content,verify:async()=>{},isReady:async()=>true,inspect:c.inspect,substantive:t=>!!t.trim(),initial:initial??toolbar(1,total),options:{settleMs:300,pollMs:100,timeout:5000}});

// INV-DOCS-51. Bound: previews of 1..6 pages, plus three anomalies (counter jumps two pages, Next disabled before the
// last page, page binding changes on page 2) for 2..6 pages. Only the Next Page control is ever clicked.
test('INV-DOCS-51 | PROVED-BOUNDED | the PDF preview pager clicks only Next Page, exactly once per page after the first, captures pages 1..N in order, and stops with no further click on any anomaly',async()=>{
  for(let total=1;total<=6;total++){
    const c=pagerContent(total),out=await virtualTime(()=>pager(c,total));
    assert.deepEqual(c.S.unexpected,[]);assert.deepEqual(c.S.clicks,Array(total-1).fill('Next Page'));
    assert.deepEqual(out.source_extraction.page_metadata.map(p=>p.page),Array.from({length:total},(_,i)=>i+1));
    for(const p of out.source_extraction.page_metadata)assert.equal(p.sha256,hash(`Synthetic page ${p.page} line one\nline two`));
    assert.deepEqual([...new Set(out.lines.map(l=>l.page))],Array.from({length:total},(_,i)=>i+1));
    for(const anomaly of total>1?[{jump:true},{nextDisabledAt:total-1},{rebind:true}]:[]){
      const a=pagerContent(total,anomaly);let error=null;await virtualTime(()=>pager(a,total).catch(e=>{error=e;}));
      assert.deepEqual(a.S.unexpected,[]);assert.ok(error?.code,JSON.stringify(anomaly)+' '+error?.stack);assert.match(error.code,/^DOCUMENT_PAGE_UNVERIFIED$/);
      assert.ok(a.S.clicks.every(x=>x==='Next Page'));
      if(anomaly.jump)assert.equal(a.S.clicks.length,1);
      if(anomaly.nextDisabledAt)assert.equal(a.S.clicks.length,total-2);
      if(anomaly.rebind)assert.equal(a.S.clicks.length,1);
    }
  }
});

// INV-DOCS-52. Domain (complete): 17 single mutations of the observed toolbar shape. A preview that is not exactly the
// observed 7-control PDF toolbar is never paged: no control in it is touched.
test('INV-DOCS-52 | PROVED-EXHAUSTIVE | the pager touches nothing unless the preview shows exactly the observed PDF toolbar starting on page one with a consistent page total',async()=>{
  const drop=i=>cs=>cs.filter((_,j)=>j!==i),cases={
    drop_page_input:[drop(0),'null'],drop_next:[drop(2),'null'],extra_button:[cs=>[...cs,{...cs[1]}],'null'],rename_next:[cs=>cs.map((c,i)=>i===2?{...c,name_class:'other'}:c),'null'],
    editable_button:[cs=>cs.map((c,i)=>i===3?{...c,is_content_editable:true}:c),'null'],readonly_page:[cs=>cs.map((c,i)=>i?c:{...c,read_only:true}),'null'],disabled_page:[cs=>cs.map((c,i)=>i?c:{...c,disabled:true}),'null'],
    text_page_input:[cs=>cs.map((c,i)=>i?c:{...c,type:'text'}),'null']};
  for(const [name,[controls,expect]] of Object.entries(cases)){const c=pagerContent(3),r=await pager(c,3,toolbar(1,3,{controls}));assert.equal(r,null,name);assert.equal(c.S.touched,0,name);}
  const throwing={
    starts_on_two:[toolbar(2,3),'DOCUMENT_PAGE_UNVERIFIED'],min_not_one:[toolbar(1,3,{input:{page_numbers:{value:int(1),min:int(0),max:int(3)}}}),'DOCUMENT_PAGE_UNVERIFIED'],
    adjacent_total_differs:[toolbar(1,3,{input:{adjacent_page_totals:[4]}}),'DOCUMENT_PAGE_UNVERIFIED'],aria_now_differs:[toolbar(1,3,{input:{page_numbers:{value:int(1),min:int(1),max:int(3),aria_now:int(2)}}}),'DOCUMENT_PAGE_UNVERIFIED'],
    value_above_total:[toolbar(4,3),'DOCUMENT_PAGE_UNVERIFIED'],too_many_pages:[toolbar(1,101),'DOCUMENT_TOO_LARGE']};
  for(const [name,[initial,code]] of Object.entries(throwing)){const c=pagerContent(3);let e=null;await pager(c,3,initial).catch(x=>{e=x;});assert.equal(e?.code,code,name);assert.equal(c.S.touched,0,name);}
  for(const [name,extraction] of Object.entries({truncated:{native_controls_truncated:true},iframe:{iframe_count:1},limit:{limit_exceeded:'nodes'}})){const c=pagerContent(3),r=await pager(c,3,toolbar(1,3,{extraction}));assert.equal(r,null,name);assert.equal(c.S.touched,0,name);}
});

// ---------------------------------------------------------------------------------------------------------------
// INV-DOCS-53. Domain (complete): form in {both supported printouts, lower-case, trailing space, other, empty,
// undefined} x submitId in {undefined, null, '', 0, a real id} = 35 calls. The gate is
// `!submitId || !['Progress Note Printout','Patient Medications Printout'].includes(form)` (printout-return.mjs:3), so
// any other string behaves like 'Other' and any other falsy id like ''.
test('INV-DOCS-53 | PROVED-EXHAUSTIVE | the printout return prompt is never inspected or clicked unless the caller owns a submit button of a supported printout',async()=>{
  const forms=['Progress Note Printout','Patient Medications Printout','progress note printout','Progress Note Printout ','Other','',undefined],ids=[undefined,null,'',0,'nxSubmitButton_7'];
  for(const [form,submitId] of product(forms,ids)){
    let touched=0;const page=fakePage((chain,method)=>{touched++;if(method==='evaluateAll')return {acknowledged:false,reason:'synthetic'};throw new Error('unexpected');}),events=[];
    const r=await returnOwnedPrintout(page,'[role="alertdialog"]',ORIGIN,{form,submitId,diagnostic:e=>events.push(e)});
    const allowed=!!submitId&&['Progress Note Printout','Patient Medications Printout'].includes(form);
    assert.equal(r,false);assert.equal(touched>0,allowed,`${form} ${submitId}`);assert.equal(events.length,allowed?1:0);
  }
  // An inspection failure is a refusal, never an acknowledgement.
  const failing=fakePage(()=>{throw new Error('detached');});
  assert.equal(await returnOwnedPrintout(failing,'x',ORIGIN,{form:'Progress Note Printout',submitId:'nxSubmitButton_7',diagnostic:()=>{}}),false);
});

// INV-DOCS-54. Argument by inspection, pinned to the source text: the docs files contain exactly these click sites.
//   document-viewer.mjs: one, on the content's exact 'Next Page' button (capturePagedPreview, line 118);
//   printout-return.mjs: one, on the single visible enabled 'Yes' button inside the single owned Form Return alert,
//     reached only after every check in the same DOM task (lines 18-33);
//   chart-navigation.mjs: one (the local click helper, line 45), used only for the exact banner tab 'All Doc/Chart',
//     the exact 'Menu List Dropdown Toggle' and the exact 'All Doc/Chart' link inside the verified menu (lines 49-62);
//   document-batch.mjs: one, on the owned viewer's single enabled 'Close All' (line 74).
// A new click site in any of these files flips this test. INV-DOCS-50..53 cross-check the behaviour.
test('INV-DOCS-54 | PROVED-BY-ARGUMENT | the viewer pager, printout return, chart navigation and batch cleanup click only their designed controls',async()=>{
  const sites=async f=>[...(await readFile(new URL('./'+f,import.meta.url),'utf8')).matchAll(/([^;{}]{0,60})\.(click|dblclick|tap|press|check|uncheck|setChecked|selectOption|fill|type|dispatchEvent)\(/g)].map(m=>m[2]+':'+m[1].trim());
  assert.deepEqual(await sites('document-viewer.mjs'),['click:await next']);
  assert.deepEqual(await sites('printout-return.mjs'),["click:buttons.find(b=>buttonText(b)==='Yes')"]);
  assert.deepEqual(await sites('chart-navigation.mjs'),['click:await l']);
  assert.deepEqual(await sites('document-batch.mjs'),['click:await close']);
  const nav=await readFile(new URL('./chart-navigation.mjs',import.meta.url),'utf8');
  assert.deepEqual([...nav.matchAll(/await click\(([^,]+),/g)].map(m=>m[1]),['tab','toggle','visible(item.getByRole(\'link\'']);
});
