import { validateDocuments,canon,nameKey } from './documents.mjs';
import { readDocuments } from './document-store.mjs';
import { key } from './store.mjs';
import { ReportError } from './report.mjs';

const actions=['index','profile','loc','chart'];
const same=(a,b)=>a&&b&&canon(a.patid)===canon(b.patid)&&typeof a.name==='string'&&typeof b.name==='string'&&nameKey(a.name)===nameKey(b.name);
const invalid=()=>{throw new ReportError('CACHE_IDENTITY_OR_SCOPE','Cached identity, scope or component references could not be verified.',409);};

// Opt-in reuse checks original evidence bytes on every request; default remains a fresh capture.
export async function submitDocuments(store,queue,dir,input) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new ReportError('INVALID_REQUEST','Supply document request selectors.');
  const {max_age_minutes:age=0,...raw}=input,f=validateDocuments(raw);
  if(!Number.isInteger(age)||age<0||age>1440||input.max_age_minutes!==undefined&&!actions.includes(f.action))throw new ReportError('INVALID_REQUEST','max_age_minutes must be 0–1440 and is supported for index, profile, LOC and chart captures.');
  if(!age||store.pending(f))return queue.submit(f);
  if(!f.patid)return {...queue.submit(f),cache_miss_code:'EXACT_ID_REQUIRED_FOR_REUSE'};
  let code;
  try {
    const exact=store.stmt('SELECT id,state FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(key(f));
    if(exact&&exact.state!=='complete')return queue.submit(f);
    const scope=f.action==='loc'?'episode':f.action==='chart'?'loc_episode':null;
    const r=store.stmt(`SELECT d FROM jobs WHERE state='complete' AND json_extract(d,'$.filters.report')='patient-documents' AND json_extract(d,'$.result.identity.patid')=? AND json_extract(d,'$.filters.action')=?${scope?` AND COALESCE(json_extract(d,'$.filters.${scope}'),'')=?`:''} ORDER BY rowid DESC LIMIT 1`).get(canon(f.patid),f.action,...(scope?[f[scope]??'']:[]));
    const j=r?JSON.parse(r.d):null,minutes=j?(Date.now()-Date.parse(j.result?.generated_at))/60000:null;
    if(j?.state==='complete'&&Number.isFinite(minutes)&&minutes>=0&&minutes<=age&&j.result?.identity_verified===true) {
      const saved=await readDocuments(store,dir,{snapshot_id:j.id,expected_action:f.action,limit:3}),id=saved.source.identity;
      if(saved.source.identity_verified!==true||saved.source.generated_at!==j.result.generated_at||!id||id.verified_in_chart_header!==true||id.episode_scope!=='All Episodes'||canon(f.patid)!==canon(id.patid)||f.expected_name&&nameKey(f.expected_name)!==nameKey(id.name))invalid();
      if(f.action==='chart') {
        if(saved.records!==3||new Set(saved.rows.map(c=>c.action)).size!==3||actions.filter(a=>a!=='chart').some(a=>!saved.rows.some(c=>c.action===a)))invalid();
        const checks=await Promise.allSettled(saved.rows.map(async c=>{
          const child=store.job(c.snapshot_id);
          const childAge=(Date.now()-Date.parse(c.generated_at))/60000;
          if(child?.parent_snapshot_id!==j.id||child.result?.sha256!==c.sha256||child.result?.generated_at!==c.generated_at||child.result?.identity_verified!==true||!Number.isFinite(childAge)||childAge<0||childAge>age)invalid();
          const part=await readDocuments(store,dir,{snapshot_id:c.snapshot_id,expected_action:c.action,limit:1});
          if(part.source.identity_verified!==true||part.source.generated_at!==c.generated_at||!same(part.source.identity,id)||part.source.identity.episode_scope!=='All Episodes')invalid();
        }));
        for(const check of checks)if(check.status==='rejected')throw check.reason;
      }
      // A concurrent fresh request or failed attempt takes precedence over reuse.
      const latest=store.stmt('SELECT id,state FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(key(f));
      if(!store.pending(f)&&(!latest||latest.state==='complete'&&latest.id===exact?.id))return {...j,reused:true,saved_not_live:true,cache_age_minutes:Math.round(minutes*1000)/1000,cache_hashes_verified:true,cache_note:'Explicitly allowed saved evidence reuse; capture time, scope and limitations remain unchanged.'};
    }
  } catch(e) {code=e instanceof ReportError?e.code:'CACHE_READ_FAILED';}
  return {...queue.submit(f),...(code?{cache_miss_code:code}:{})};
}
