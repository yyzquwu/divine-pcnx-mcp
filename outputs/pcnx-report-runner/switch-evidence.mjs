// Dec 5 2026: count-only evidence for the five behaviour switches that stay OFF (DEFECT-WORKERS-04 CAREFUL_CANCEL,
// DEFECT-WORKERS-06 KEEP_PERSON_TABS, DEFECT-WORKERS-07 / DEFECT-REPORT-06 HOME_BLOCKER_SWITCHES, DEFECT-AUTH-03
// EXTRA_SIGNIN_HOSTS), plus the Dec 5 stall rule SIGNIN_CLUSTER (hold-policy.mjs), also OFF. At the moments a rule would decide, the connector records what that rule WOULD have
// decided, so each switch can later be decided from real counts. Nothing here clicks, waits or changes a result.
//
// The writer enforces the schema itself, so no caller can leak anything: a line is
//   {"t":ISO time,"v":connector version,"kind":one of SWITCH_EVIDENCE_SCHEMA,"n":occurrences,"facts":{...}}
// and every fact is an integer clamped to 0..9999, a boolean, or a string from the kind's fixed list below. Any other key
// or value is dropped. Never a URL outside the fixed list, host name, title, page text, selector, element id, job id,
// patient or staff detail, file path or error message.
//
// Volume: aggregated in memory; at most one line per distinct (kind, facts) per hour (the first occurrence is written at
// once, later ones are counted and written with n when the hour has passed, by a timer, or on close). The file
// switch-evidence.jsonl in the connector's private directory is capped at SWITCH_EVIDENCE_MAX_BYTES; when full it becomes
// switch-evidence.1.jsonl (replacing the previous one) and a new file starts. Writes are never awaited by an operation
// and never throw into one.
//
// Config: config.json switch_evidence (boolean, default true). false, or any value other than true or absent: off, no
// record and no extra page read at all. Unconfigured (no service, e.g. a unit test): off.
import nodeFs from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const SWITCH_EVIDENCE_FILE='switch-evidence.jsonl';
export const SWITCH_EVIDENCE_PREVIOUS='switch-evidence.1.jsonl';
export const SWITCH_EVIDENCE_MAX_BYTES=512*1024;
export const SWITCH_EVIDENCE_INTERVAL_MS=3600000;
const INT='int',BOOL='bool',MAX_INT=9999,MAX_KEYS=2000,CLOSE_MS=2000;

// Must equal report.mjs HOME_BLOCKER_FORMS and the keys of auth.mjs EXTRA_SIGNIN_HOSTS (switch-evidence.test.mjs checks
// both). Declared here so this module imports nothing from the connector and every caller may import it.
export const EVIDENCE_HOME_FORMS=Object.freeze(['typed_text','save_control','frame']);
export const EVIDENCE_SIGNIN_HOSTS=Object.freeze(['https://login.microsoft.com','https://login.live.com','https://autologon.microsoftazuread-sso.com','https://device.login.microsoftonline.com']);
// report.mjs homeProof states (Runner.homeCheck.state).
export const EVIDENCE_PROOF_STATES=Object.freeze(['verified','ownership_or_route','dialog_or_form','home_content','authentication','surface_changed','timed_out','unavailable']);
const list=a=>Object.freeze([...a]);
const homeCounts={typed_text:INT,save_control:INT,frame:INT};
export const SWITCH_EVIDENCE_SCHEMA=Object.freeze({
  // DEFECT-WORKERS-07, auto-close classifier (harmless-close.mjs pageKind through BrowserWorkers.autoCloseHeld): one per
  // page that passes today's Home evidence. today = today's kind; stricter = the kind with every HOME_BLOCKER_SWITCHES on.
  home_classify:Object.freeze({...homeCounts,read:list(['ok','unreadable']),today:list(['home_clean','unknown']),stricter:list(['home_clean','unknown'])}),
  // DEFECT-REPORT-06 / -WORKERS-07, retained-window Home proof (report.mjs homeProof via Runner.workerTeardownHome): one per
  // proof that reaches the Home-content point. today = the proof's state; stricter = its state with every switch on.
  home_teardown:Object.freeze({...homeCounts,read:list(['ok','unreadable','closed']),today:EVIDENCE_PROOF_STATES,stricter:EVIDENCE_PROOF_STATES}),
  // DEFECT-WORKERS-04, shutdown abort (BrowserWorkers.cancel): one per active worker window, which today is closed unseen.
  // would_abort = CAREFUL_CANCEL would also close it (true) or keep it open (false); absent when the read lost to the close.
  careful_cancel:Object.freeze({pages:INT,one_page:BOOL,url_home:BOOL,read:list(['ok','unreadable','closed','late','skipped']),fence_home:BOOL,fence_logout:BOOL,fence_divine:BOOL,fence_clear:BOOL,in_time:BOOL,would_abort:BOOL}),
  // DEFECT-WORKERS-06, review and out-resolution (BrowserWorkers.resolveOne / reviewAll): one per retained window examined.
  keep_person_tabs:Object.freeze({site:list(['resolve_out','resolve_closed','review']),pages:INT,person_pages:INT,provable:BOOL,would_keep:BOOL}),
  // DEFECT-AUTH-03, sign-in host checks (auth.mjs closeStaleSignInPopups, and the end of a routed sign-in pass): one per own popup checked.
  signin_host:Object.freeze({effect:list(['popup_cleanup','identity_unresolved']),host_class:list(['accepted_today',...EVIDENCE_SIGNIN_HOSTS,'blank','other']),today:list(['examine_prompt','leave_open','identity_unresolved','timeout'])}),
  // Dec 5 2026 stall, SIGNIN_CLUSTER (hold-policy.mjs settleWorkerHold): one per firing of the cluster rule (a second worker
  // window taken out within worker_hold_window_minutes), which today starts the global review hold. The facts of the window
  // being settled (its job's saved failure surface and its extra pages by origin class), how many other recent outs there are
  // and how many pass the same window test, the main window's state from one read-only read, and the verdict:
  // would_sign_in = SIGNIN_CLUSTER would start the sign-in pause instead; applied = it did (only when switched on).
  signin_cluster:Object.freeze({code:list(['WORKER_REVIEW_REQUIRED','UNEXPECTED_OPEN_FORM','REPORT_DATE_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED','other']),stage:list(['report_setup','other','none']),
    read_state:list(['complete','partial','unavailable','timed_out','page_closed','none']),origin_class:list(['pcnx','report_viewer','microsoft','netsmart_auth','other','unknown','none']),route_class:list(['home','login','form','other','unknown','none']),
    logout:BOOL,enterprise:BOOL,chooser:BOOL,discard:BOOL,form_return:BOOL,modals:INT,report_controls:INT,owned_popups:INT,read_failures:INT,
    popups_signin:INT,popups_blank:INT,popups_pcnx:INT,popups_other:INT,inventory:list(['ok','unreadable']),
    outs:INT,outs_ok:INT,this_ok:BOOL,would_sign_in:BOOL,applied:BOOL,
    main_read:list(['ok','unreadable','closed','none']),main_logout:BOOL,main_enterprise:BOOL,main_modals:INT,main_route:list(['home','login','form','other','unknown'])}),
});

const version=(()=>{try{const v=JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'package.json'),'utf8')).version;return typeof v==='string'&&/^\d+\.\d+\.\d+$/.test(v)?v:'unknown';}catch{return 'unknown';}})();

const intOf=v=>v===Infinity?MAX_INT:v===-Infinity?0:Number.isInteger(v)?Math.min(MAX_INT,Math.max(0,v)):undefined;
// Pure. kind + facts -> {kind, facts} with only the schema's keys, in the schema's order, each value valid; null for an
// unknown kind. Never throws.
export function sanitizeSwitchEvidence(kind,facts){
  try{
    if(typeof kind!=='string'||!Object.hasOwn(SWITCH_EVIDENCE_SCHEMA,kind))return null;
    const spec=SWITCH_EVIDENCE_SCHEMA[kind],out={};
    if(facts&&typeof facts==='object'&&!Array.isArray(facts))for(const key of Object.keys(spec)){
      let v;try{if(!Object.hasOwn(facts,key))continue;v=facts[key];}catch{continue;}
      const type=spec[key];
      if(type===INT){if(typeof v==='number'){const n=intOf(v);if(n!==undefined)out[key]=n;}}
      else if(type===BOOL){if(typeof v==='boolean')out[key]=v;}
      else if(typeof v==='string'&&type.includes(v))out[key]=v;
    }
    return {kind,facts:out};
  }catch{return null;}
}
// Pure. true unless the config value is present and not exactly true.
export const switchEvidenceSetting=value=>value===undefined||value===true;

export class SwitchEvidenceJournal{
  constructor({dir,clock=()=>Date.now(),fs=nodeFs,intervalMs=SWITCH_EVIDENCE_INTERVAL_MS,maxBytes=SWITCH_EVIDENCE_MAX_BYTES,v=version}={}){
    Object.assign(this,{clock,fs,intervalMs,maxBytes,v});
    this.file=path.join(dir,SWITCH_EVIDENCE_FILE);this.previous=path.join(dir,SWITCH_EVIDENCE_PREVIOUS);
    this.entries=new Map();this.writes=Promise.resolve();this.timer=null;this.closed=false;
  }
  record(kind,facts){
    if(this.closed)return;
    const clean=sanitizeSwitchEvidence(kind,facts);if(!clean)return;
    const key=clean.kind+'\n'+JSON.stringify(clean.facts),now=this.clock();
    let e=this.entries.get(key);
    if(!e){if(this.entries.size>=MAX_KEYS){this.sweep();if(this.entries.size>=MAX_KEYS){this.dropped=(this.dropped||0)+1;return;}}e={kind:clean.kind,facts:clean.facts,n:0,at:null};this.entries.set(key,e);}
    e.n++;
    if(e.at===null||now-e.at>=this.intervalMs)this.emit(e,now);else this.arm(e.at+this.intervalMs-now);
  }
  emit(e,now){
    let line;try{line=JSON.stringify({t:new Date(now).toISOString(),v:this.v,kind:e.kind,n:Math.min(e.n,Number.MAX_SAFE_INTEGER),facts:e.facts});}catch{return;}
    e.n=0;e.at=now;
    this.writes=this.writes.then(()=>this.write(line)).catch(()=>{});
  }
  async write(line){
    try{
      const text=line+'\n',bytes=Buffer.byteLength(text);
      const size=await this.fs.stat(this.file).then(s=>s.size,()=>0);
      if(size>0&&size+bytes>this.maxBytes)await this.fs.rename(this.file,this.previous);
      await this.fs.appendFile(this.file,text,{mode:0o600});
    }catch{/* best effort: a failed write loses that line only */}
  }
  // Writes every entry whose hour has passed (all: every entry with a count). drop: also forget the written ones.
  sweep(all=false,drop=false){
    const now=this.clock();let next=null;
    for(const [key,e] of this.entries){
      if(e.n>0&&(all||now-e.at>=this.intervalMs))this.emit(e,now);
      if(e.n===0&&(drop||now-e.at>=this.intervalMs))this.entries.delete(key);
      else if(e.n>0)next=Math.min(next??Infinity,e.at+this.intervalMs-now);
    }
    if(next!==null&&!this.closed)this.arm(next);
  }
  arm(ms=this.intervalMs){
    if(this.timer)return;
    this.timer=setTimeout(()=>{this.timer=null;try{this.sweep();}catch{}},Math.max(1,ms));
    this.timer.unref?.();
  }
  async flush(){try{this.sweep(true);}catch{}return this.writes;}
  async close(){
    if(this.closed)return;
    try{this.sweep(true);}catch{}
    this.closed=true;clearTimeout(this.timer);this.timer=null;
    let timer;
    await Promise.race([this.writes,new Promise(r=>{timer=setTimeout(r,CLOSE_MS);timer.unref?.();})]).finally(()=>clearTimeout(timer));
  }
}

let current=null;
// Starts (or replaces) the process-wide journal. enabled is the raw config.json switch_evidence value. Returns an async
// close function (flush, then off) that never throws.
export function configureSwitchEvidence({dir,enabled,...options}={}){
  const previous=current;current=null;previous?.close().catch(()=>{});
  if(!switchEvidenceSetting(enabled)||typeof dir!=='string'||!dir)return async()=>{};
  let journal;try{journal=new SwitchEvidenceJournal({dir,...options});}catch{return async()=>{};}
  current=journal;
  return async()=>{if(current===journal)current=null;try{await journal.close();}catch{}};
}
// True when evidence is being recorded. Call sites test this before any extra page read.
export const switchEvidenceOn=()=>current!==null;
// Never throws, never awaits.
export function recordSwitchEvidence(kind,facts){try{current?.record(kind,facts);}catch{/* evidence never reaches the operation */}}
export function flushSwitchEvidence(){try{return current?current.flush():Promise.resolve();}catch{return Promise.resolve();}}

// ---- Fact builders (pure): the stricter rule's verdict from what the call site already holds ----
const allZero=c=>!!c&&EVIDENCE_HOME_FORMS.every(f=>c[f]===0);
const homeFacts=counts=>{
  const facts={};
  if(counts)for(const f of EVIDENCE_HOME_FORMS)facts[f]=counts[f];
  return facts;
};
// pageKind's observer value {home_clean, seen, blocking}.
export function homeClassifyFacts(o){
  const seen=o?.seen&&typeof o.seen==='object'?o.seen:null,today=o?.home_clean===true?'home_clean':'unknown';
  const facts=homeFacts(seen);
  facts.read=seen?'ok':'unreadable';
  facts.today=today;
  facts.stricter=today==='home_clean'&&allZero(seen)?'home_clean':'unknown';
  return facts;
}
// homeProof: counts (homeFormCounts result or null), read ('ok','unreadable','closed') and today's final state.
export function homeTeardownFacts(counts,read,today){
  const facts=homeFacts(counts);
  facts.read=read;
  facts.today=today;
  // The stricter proof refuses at the content point (before authentication) when any form is counted or the count cannot
  // be read; otherwise it ends as today's. A read that lost to a closing page decides nothing.
  if(read!=='closed')facts.stricter=read==='ok'&&allZero(counts)?today:'home_content';
  return facts;
}
// cancel: inventory facts in hand plus the one fence read ({home,logout,divine,clear} or a read outcome word).
export function carefulCancelFacts({pages,onePage,urlHome,fence,read,inTime}){
  const facts={pages,one_page:onePage,url_home:urlHome,read};
  if(read==='skipped'){facts.would_abort=false;return facts;}
  if(fence&&typeof fence==='object')Object.assign(facts,{fence_home:fence.home===true,fence_logout:fence.logout===true,fence_divine:fence.divine===true,fence_clear:fence.clear===true});
  if(read==='ok'||read==='late')facts.in_time=read==='ok'&&inTime===true;
  if(read==='ok'||read==='late'||read==='unreadable')facts.would_abort=read==='ok'&&inTime===true&&onePage&&urlHome&&['home','logout','divine','clear'].every(k=>fence?.[k]===true);
  return facts;
}

// settleWorkerHold's cluster check: mine = {code, failure (saved report_failure), popups ({signin,blank,pcnx,other} or null)},
// the other-out counts and verdicts, and the main window's reportSurface result (or null) with its read outcome word.
export function signinClusterFacts({mine,outs,outs_ok,this_ok,would_sign_in,applied,main,mainRead}={}){
  const f=mine?.failure,s=f?.surface&&typeof f.surface==='object'?f.surface:null,p=mine?.popups,word=(v,ok,dflt)=>ok.includes(v)?v:dflt;
  const facts={code:word(mine?.code,['WORKER_REVIEW_REQUIRED','UNEXPECTED_OPEN_FORM','REPORT_DATE_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED'],'other'),
    stage:f?.primary_stage==='report_setup'?'report_setup':f?.primary_stage?'other':'none',
    read_state:s?s.read_state:'none',origin_class:s?s.origin_class:'none',route_class:s?s.route_class:'none',
    ...(s?{logout:s.logout_visible,enterprise:s.enterprise_login_visible,chooser:s.system_chooser_visible,discard:s.discard_visible,form_return:s.form_return_visible,
      modals:s.modal_count,report_controls:s.report_control_count,owned_popups:s.owned_popup_count,read_failures:s.read_failures}:{}),
    ...(p&&typeof p==='object'?{popups_signin:p.signin,popups_blank:p.blank,popups_pcnx:p.pcnx,popups_other:p.other,inventory:'ok'}:{inventory:'unreadable'}),
    outs,outs_ok,this_ok,would_sign_in,applied,main_read:mainRead};
  if(main&&typeof main==='object'&&mainRead!=='none')Object.assign(facts,{main_logout:main.logout_visible,main_enterprise:main.enterprise_login_visible,main_modals:main.modal_count,main_route:main.route_class});
  return facts;
}

// ---- Summary for the orchestrator ----
// Pure. lines: array of text lines (the journal, the previous file, or both). Returns
//   {lines, records, bad, versions:{v:n}, kinds:{kind:{records, n, first, last, distinct:[{facts, records, n}]}}}
// with distinct sorted by n (largest first). Bad lines (not JSON, unknown kind, bad n) are counted and skipped; facts are
// re-checked against the schema, so nothing outside it is echoed.
export function summarizeSwitchEvidence(lines){
  const out={lines:0,records:0,bad:0,versions:{},kinds:{}};
  for(const raw of Array.isArray(lines)?lines:[]){
    if(typeof raw!=='string'||!raw.trim())continue;
    out.lines++;
    let r;try{r=JSON.parse(raw);}catch{out.bad++;continue;}
    const clean=r&&typeof r==='object'&&!Array.isArray(r)?sanitizeSwitchEvidence(r.kind,r.facts):null;
    const n=r?.n,t=typeof r?.t==='string'&&!Number.isNaN(Date.parse(r.t))?new Date(Date.parse(r.t)).toISOString():null;
    if(!clean||!Number.isSafeInteger(n)||n<1){out.bad++;continue;}
    out.records++;
    const v=typeof r.v==='string'&&/^(\d+\.\d+\.\d+|unknown)$/.test(r.v)?r.v:'other';out.versions[v]=(out.versions[v]||0)+n;
    const k=out.kinds[clean.kind]??={records:0,n:0,first:null,last:null,distinct:new Map()};
    k.records++;k.n+=n;
    if(t){if(!k.first||t<k.first)k.first=t;if(!k.last||t>k.last)k.last=t;}
    const key=JSON.stringify(clean.facts),d=k.distinct.get(key)??{facts:clean.facts,records:0,n:0};
    d.records++;d.n+=n;k.distinct.set(key,d);
  }
  for(const k of Object.values(out.kinds))k.distinct=[...k.distinct.values()].sort((a,b)=>b.n-a.n||(JSON.stringify(a.facts)<JSON.stringify(b.facts)?-1:1));
  return out;
}
