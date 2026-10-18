import {guard} from './documents.mjs';
import {captureProfile} from './patient-profile.mjs';
import {ReportError} from './report.mjs';

const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
// PCNX keeps background connections open. Gate on its observed chart controls instead.
export async function waitChartReady(p,identity,{timeout=10000}={}){
 const start=Date.now(),tabs=cats.map(name=>p.getByRole('tab',{name,exact:true})).reduce((a,b)=>a.or(b));let prev,since=start,polls=0,busySeen=false;
 for(;;){
  guard(p);polls++;
  if(await p.getByRole('button',{name:'Discard',exact:true}).isVisible())throw new ReportError('FORM_OPEN','Chart navigation exposed an editable form.',409);
  const ts=await tabs.evaluateAll(es=>es.filter(e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden').map(e=>({name:e.innerText.trim(),selected:e.getAttribute('aria-selected')==='true',disabled:e.getAttribute('aria-disabled')==='true'}))),selected=ts.filter(t=>t.selected),busy=await p.locator('[aria-busy="true"],[role="progressbar"],.p-datatable-loading-overlay,.p-datatable-loading-icon').evaluateAll(es=>es.some(e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&!e.closest('[hidden],[aria-hidden="true"]')));
  busySeen||=busy;
  const layout=ts.length===cats.length&&new Set(ts.map(t=>t.name)).size===cats.length&&ts.every(t=>cats.includes(t.name)&&!t.disabled)&&selected.length===1;
  let sig;
  if(layout&&!busy){
   const panel=p.getByRole('tabpanel',{name:selected[0].name,exact:true});
   if(await panel.count()===1&&await panel.isVisible()){
    const text=await panel.innerText(),range=text.match(/(\d+)\s+of\s+(\d+)\s+rows/);
    if(range&&Number(range[1])<=Number(range[2])){
     // Reuses the full patient/header/Selected Client/All Episodes verification.
     const profile=await captureProfile(p,identity);
     sig=JSON.stringify([selected[0].name,text,profile.identity,profile.episode_scope,profile.episodes,profile.demographics,profile.source.header_cells,profile.source.selected_client]);
    }
   }
  }
  guard(p);const now=Date.now();if(!sig||sig!==prev)since=now;
  if(now-start>=timeout)throw new ReportError('CHART_NOT_READY','Verified chart controls did not settle before the navigation deadline; no chart evidence was accepted.',409);
  if(sig&&now-since>=500&&now-start>=1000)return {chart_navigation_ms:now-start,chart_ready:true,chart_readiness_polls:polls,chart_busy_observed:busySeen};
  prev=sig;await new Promise(r=>setTimeout(r,100));
 }
}
