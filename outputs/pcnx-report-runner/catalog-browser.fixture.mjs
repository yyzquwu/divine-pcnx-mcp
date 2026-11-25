import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Runner,origin,provider,programs} from './report.mjs';
import {reportById} from './catalog.mjs';

const spec=reportById('progress-note-status'),vo='https://lasapcnx.netsmartcloud.com';
export const filters={report:spec.id,start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
export const csv='"Progress Note Status Report"\r\n"Patient ID","Patient Name","Date of Service","Status"\r\n"00123","Fictional Person","10/01/2026","Final"\r\n';
const auth='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button>';
const homeMarkup=report=>auth+`<input aria-label="What can I help you find?" oninput="candidate.hidden=!['123','456'].includes(this.value);candidate.querySelector('td').textContent=this.value==='123'?'ALPHA EXAMPLE (000123)':'BETA EXAMPLE (000456)'"><table hidden id="candidate"><tr><td>ALPHA EXAMPLE (000123)</td></tr></table><div role="row"><button>Undock ${report.form}</button><span onclick="window.form()">${report.form}</span></div>`;
const censusChoices=report=>report.id==='census'?[...report.choices,['Report Criteria',report.reporting_criteria]].map(([label,value])=>
  `<div class="p-dropdown"><input role="combobox" aria-label="${label}"><span class="p-dropdown-label">Select</span>
    <button aria-label="dropdown trigger" onclick="this.nextElementSibling.hidden=false">Open</button>
    <div role="option" hidden onclick="this.parentElement.querySelector('.p-dropdown-label').textContent=this.textContent;this.hidden=true">${value}</div></div>`).join(''):'';
const formMarkup=report=>auth+`<button onclick="window.home()">Discard</button><button id="nxSubmitButton_${report.form_id}" onclick="window.run()">Process</button><button>${report.provider} Clear</button><div role="option" class="ui-state-highlight">${provider}</div>${report.program?`<div role="option" class="ui-state-highlight">${programs[0]}</div>`:''}<input aria-label="${report.patient}"><input aria-label="${report.start}"><input aria-label="${report.end}">${report.program?`<button>${report.program} Clear</button><button>${report.program} All</button>`:''}`;
export const form=formMarkup(spec);
export {auth};
const dialogMarkup=report=>`<div role="alertdialog" aria-label="Form Return"><p>${report.form} has completed. Do you wish to return to form?</p><button onclick="window.form()">Yes</button></div>`;
export const dialog=dialogMarkup(spec);
const controls='<button onclick="document.querySelector(\'#options\').hidden=false">Export</button><iframe id="report_iframe" src="/heading"></iframe><div id="options" hidden><select id="FormatOptions"><option>Separated Values (CSV)</option></select><input id="Delimiter"><input id="Separator"><label><input type="radio">Isolate Page/Report Sections</label><label><input type="radio">Isolate Group Sections</label><label><input type="checkbox">Preserve Date Formatting</label><label><input type="checkbox">Preserve Number Formatting</label><button onclick="location.href=\'/download\'">Ok</button></div>';

export const catalogBrowser=()=>chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-component-update',
  '--disable-sync','--no-pings','--disable-quic','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});

export async function fixture(t,{report=spec,homeDelay=0,parallel=false,holdControls,retainQuery=false,download=()=>csv,missingPopup=false,
 browser:provided,processMode='inline',attachment,heading=()=>'<p>Date Range: 10/01/2026 - 10/02/2026</p>',
 okAction="location.href='/download'",controlScript='',nativeSubmit=false,viewerForm=false,controlExtra='',viewerExtra='',writtenContent=null,exportPostback=null,namedSections=null,dropdownFilter=0,rerender=null,highlight=null,returnDelay=0}={}){
 const browser=provided??await catalogBrowser();
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-catalog-fixture-'));
 const ctx=await browser.newContext({acceptDownloads:true,serviceWorkers:'block'});
 t.after(async()=>{await (provided?ctx:browser).close();await rm(dir,{recursive:true,force:true});});
 const viewer=vo+'/AvatarNX-ReportViewer/View.aspx?synthetic';
 const button='document.querySelector("[id^=nxSubmitButton_]")';
 // dropdownFilter: opening a dropdown mounts that many empty search boxes beside its options (live PrimeNG: one).
 const filterBoxes=dropdownFilter?";if(!this.parentElement.querySelector('.p-dropdown-filter'))this.insertAdjacentHTML('afterend','"+'<input class=&quot;p-dropdown-filter&quot; type=&quot;text&quot;>'.repeat(dropdownFilter)+"')":'';
 const baseForm=formMarkup(report)+(report.clear??[]).map(label=>`<button>${label} Clear</button>`).join('')+
   censusChoices(report).replaceAll('onclick="this.nextElementSibling.hidden=false"',`onclick="this.nextElementSibling.hidden=false${filterBoxes}"`)
     // highlight: live PrimeNG gives the chosen option id="p-highlighted-option" and aria-selected="true" ('chosen').
     // 'other-id' gives the chosen option some other id; 'outside' moves the highlight id onto an option of another list.
     .replaceAll('<div role="option" hidden onclick=',highlight?'<div role="option" aria-selected="false" hidden onclick=':'<div role="option" hidden onclick=')
     .replaceAll("this.hidden=true\"",highlight?`${highlight==='chosen'?"this.id='p-highlighted-option';":highlight==='other-id'?"this.id='pn_id_7_0';":"document.querySelector('.ui-state-highlight').id='p-highlighted-option';"}this.setAttribute('aria-selected','true');this.hidden=true\"`:"this.hidden=true\"")
     // rerender: choosing a value re-mounts the other dropdown's label (same, or with changed text).
     .replaceAll("this.hidden=true\"",rerender?`this.hidden=true;{const all=[...document.querySelectorAll('.p-dropdown-label')],o=all.find(l=>!this.parentElement.contains(l));if(o){const c=o.cloneNode(true);${rerender==='changed'?"c.textContent='Other';":''}o.replaceWith(c);}}\"`:"this.hidden=true\""), home=homeMarkup(report);
 const markup=['inline','named','bound-blank','blank-inline','stale-blank-inline'].includes(processMode)?baseForm:baseForm.replace(' onclick="window.run()"','');
 const bind=processMode==='delegated'?`if(!window.bound){window.bound=true;document.addEventListener('click',e=>{if(e.target===${button})window.run();})}`:
   markup===baseForm?'':`${button}.addEventListener('click',window.run);`;
 const staleBlank=processMode.startsWith('stale-blank');
 const staleListener=processMode==='listener-old-microtask';
 const previous=staleListener?`let releaseOld;new Promise(resolve=>{releaseOld=resolve}).then(()=>window.open(${JSON.stringify(viewer.replace('synthetic','old'))}));`:
   staleBlank?`let pending;const old=setInterval(()=>{if(pending){
   clearInterval(old);pending.location.href=${JSON.stringify(viewer.replace('synthetic','old'))};
 }},25);`:'';
 // Live PCNX shape: the Process listener sends formPresubmit; each load callback sends the next step;
 // the token callback opens a blank popup and navigates it to the viewer with the issued token.
 const chainMode=processMode.startsWith('pcnx-chain');
 const chainForm=processMode==='pcnx-chain-other-form'?'USER_Report999':report.form_id;
 const chainRun=`(()=>{const guid='synthetic-guid';
   const post=(name,body,done)=>{const x=new XMLHttpRequest();x.open('POST','/'+name);x.setRequestHeader('Content-Type','application/json');
     x.onload=()=>done(JSON.parse(x.responseText));(window.capturedSend??x.send).call(x,JSON.stringify({statelessGuid:guid,...body}));};
   const next=${processMode.endsWith('new-guid')?'p=>p.data.statelessGuid':processMode.endsWith('unlinked')?"()=>'unrelated-guid-0000'":'()=>guid'};
   post('formPresubmit',{homeviewGuid:'synthetic-home'},p=>{const g=next(p);post('getReportDataOnSubmit',{statelessGuid:g},d=>post('createReportSessionToken',
     {statelessGuid:g,value:JSON.stringify({form:${JSON.stringify(chainForm)},reportData:${processMode.endsWith('unlinked')?"'client-side-data'":'d.data.reportData'}})},t=>{
     const w=window.open('about:blank');const u=new URL(${JSON.stringify(vo+'/AvatarNX-ReportViewer/View.aspx')});
     u.searchParams.set('baseUrl','synthetic-base');u.searchParams.set('statelessGuid',g);
     u.searchParams.set('reportTokenID',${processMode==='pcnx-chain-stale-token'?"'tok-stale-000000'":'t.reportTokenID'});
     w.location.href=u.href;}))});})()`;
 // -captured modes send through a reference taken at page load, as a framework that caches native methods would.
 const chainOpen=processMode.endsWith('timer')?`setTimeout(()=>${chainRun},1500)`:processMode.endsWith('deferred')?`setTimeout(()=>${chainRun},70)`:processMode==='pcnx-chain-double'?`${chainRun};${chainRun}`:chainRun;
 let tokens=0;
 const open=chainMode?chainOpen:staleListener?'releaseOld()':staleBlank?"pending=window.open('about:blank')":processMode.startsWith('blank')?
   `const popup=window.open('about:blank');setTimeout(()=>{popup.location.href=${JSON.stringify(viewer)};},80);`:processMode==='bound-blank'?
   `window.open('about:blank','pcnxReportViewer');window.open(${JSON.stringify(viewer)},'pcnxReportViewer');`:
   `window.open(${JSON.stringify(viewer)}${processMode==='named'?",'pcnxReportViewer'":''})`;
 const main=`<script>${processMode.includes('-captured')?'window.capturedSend=XMLHttpRequest.prototype.send;':''}${previous}window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};window.form=()=>{location.hash='/form/report';document.body.innerHTML=${JSON.stringify(markup)};${bind}};${returnDelay?`window.returning=()=>{document.body.innerHTML='<div aria-hidden="true">'+${JSON.stringify(markup)}+'</div>'+${JSON.stringify(dialogMarkup(report))};setTimeout(window.form,${returnDelay});};`:''}window.run=()=>{document.body.innerHTML=${JSON.stringify(returnDelay?dialogMarkup(report).replace('onclick="window.form()"','onclick="window.returning()"'):dialogMarkup(report))};${missingPopup?'':open}};onload=home;</script>`;
 // namedSections: the live CSV panel's section radio groups (name attribute, lower-case "not").
 const sectionGroups=extra=>['ReportPageSections','Isolate Page/Report Sections','GroupSections','Isolate Group Sections'].reduce((html,_,i,a)=>i%2?html:
   html+['Export',a[i+1],'Do not export',...(extra&&i===0?['Archive']:[])].map(l=>'<label><input type="radio" name="'+a[i]+'">'+l+'</label>').join(''),'');
 const sectioned=html=>namedSections?html.replace('<label><input type="radio">Isolate Page/Report Sections</label><label><input type="radio">Isolate Group Sections</label>',sectionGroups(namedSections==='extra')):html;
 const options=sectioned(nativeSubmit?`<form id="aspnetForm" method="post" action="/download">
    <input type="hidden" name="__VIEWSTATE" value="fixture">${controls.replace(/<button onclick="location[^>]+>Ok/,'<button id="submit" type="submit">Ok').replace('<button onclick=', '<button type="button" onclick=')}</form>`:
    controls.replace("location.href='/download'",okAction))+controlScript;
 const routeHandler=async route=>{
  const u=new URL(route.request().url());
  if(u.origin===origin&&['formPresubmit','getReportDataOnSubmit','createReportSessionToken'].includes(u.pathname.slice(1)))
   return route.fulfill({status:200,json:u.pathname==='/formPresubmit'?{data:{statelessGuid:'synthetic-issued-guid'}}:u.pathname==='/getReportDataOnSubmit'?
     {data:{timeStamp:'synthetic-time',stackPointer:'synthetic-pointer',reportData:'synthetic-report-data'}}:{reportTokenID:'tok-'+String(++tokens).padStart(12,'0')}});
  if(u.pathname==='/controls')await holdControls?.();
  if(u.pathname==='/download'){
   const send=()=>route.fulfill({contentType:'text/csv',headers:{'Content-Disposition':'attachment; filename="synthetic.csv"'},body:download(u)});
   return attachment?attachment(route,send):send();
  }
  const app=homeDelay?main.replace('location.hash=\'/home\';document.body.innerHTML=',`location.hash='/home';document.body.innerHTML='<p>Loading</p>';setTimeout(()=>document.body.innerHTML=`).replace('};window.form=',`,${homeDelay})};window.form=`):main;
  const retained=retainQuery?`<script>
    const drawHome=window.home,drawForm=window.form;let originalSearch;
    window.form=()=>{originalSearch=document.querySelector('input[aria-label="What can I help you find?"]')||originalSearch;drawForm();};
    window.home=()=>{drawHome();if(originalSearch)document.querySelector('input[aria-label="What can I help you find?"]').replaceWith(originalSearch);};
  </script>`:'';
  const query=u.search==='?old'?u.search:'';
  return route.fulfill({contentType:'text/html',body:u.origin===origin?app+retained:
    // exportPostback: the live viewer re-renders its control frame by a postback when Export is clicked.
    // exportPostback 'select': the format list posts the whole control form back on change.
    u.pathname==='/controls'&&exportPostback==='select'?'<form id="form1" method="post" action="/controls?format">'+
      (route.request().method()==='POST'?options.replace('<div id="options" hidden>','<div id="options">').replace('<option>Separated Values (CSV)</option>','<option selected>Separated Values (CSV)</option>'):options)
        .replace('<select id="FormatOptions">','<select id="FormatOptions" onchange="this.form.submit()"><option>Choose</option>').replace(/<button onclick=/g,'<button type="button" onclick=').replace('src="/heading"',`src="/heading${query}"`)+'</form>':
    u.pathname==='/controls'&&exportPostback&&route.request().method()==='POST'?
      options.replace('<div id="options" hidden>','<div id="options">').replace('src="/heading"',`src="/heading${query}"`):
    u.pathname==='/controls'&&exportPostback?
      options.replace('<button onclick="document.querySelector(\'#options\').hidden=false">Export</button>',
        exportPostback==='page'?'<button onclick="top.location.href=top.location.href+\'&again\'">Export</button>':
        '<form id="exportForm" method="post" action="/controls?export"><button type="submit">Export</button></form>').replace('src="/heading"',`src="/heading${query}"`):
    u.pathname==='/controls'?(writtenContent?options.replace('<iframe id="report_iframe" src="/heading"></iframe>',
      `<iframe id="report_iframe"${writtenContent==='sandboxed'?' sandbox="allow-same-origin"':''}></iframe><script>setTimeout(()=>{document.getElementById('report_iframe').contentDocument.body.innerHTML=${JSON.stringify(heading(u))};},50)</script>`):
      options.replace('src="/heading"',`src="/heading${query}"`))+controlExtra:
    u.pathname==='/heading'?heading(u):viewerForm?`<form id="viewerPage" method="post"><iframe id="Viewer" src="/controls${query}"></iframe></form>${viewerExtra}`:`<iframe id="Viewer" src="/controls${query}"></iframe>`});
 };
 const routePage=async context=>{
  await context.routeWebSocket('**/*',ws=>ws.close());
  await context.route('**/*',routeHandler);
 };
 await routePage(ctx);
 if(parallel){
  const create=browser.newContext.bind(browser);
  browser.newContext=async options=>{const c=await create({...options,serviceWorkers:'block'});await routePage(c);return c;};
 }
 const p=await ctx.newPage();await p.goto(origin+'/#/home');await p.getByRole('button',{name:'Logout',exact:true}).waitFor();
 let saves=0,closes=0;
 const r=new Runner(dir);Object.assign(r,{ctx,page:p,browser,headless:true,auth:{saved:false,cfg:{reuse_session:true},vault:{save:async()=>{saves++;}}}});
 if(parallel)r.pw={chromium:{launch:async()=>browser}};
 const close=r.close.bind(r);r.close=async()=>{closes++;await close();};
 return {r,p,ctx,counts:()=>({saves,closes})};
}
