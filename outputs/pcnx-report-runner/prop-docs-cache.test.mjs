// Property tests for past bugs of the docs area, part 4: opt-in reuse of saved captures (document-cache.mjs).
// Temporary folders and an in-memory store only; invented identities (DOE, JOHN 000999).
//
// INV-DOCS-28 (proof-docs-cache.test.mjs) states the full reuse rule over a large random product, but at default
// settings it rarely reaches a capture that is valid in every respect but one, so removing the age or the
// expected-name check is not caught there (checked in a scratch copy). This property starts from a capture that IS
// reused and changes exactly one thing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,unlink,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fc,RUNS} from './prop.mjs';
import {validateDocuments} from './documents.mjs';
import {submitDocuments} from './document-cache.mjs';
import {Store} from './store.mjs';
import {ALPHA,hash,tree,workspace} from './proof-docs-support.mjs';

const saved=(action,identity,generated_at,episode)=>({action,identity,identity_verified:true,generated_at,changed_clinical_records:false,
  ...(action==='profile'?{profile:{episodes:[],coverage:{}}}:action==='index'?{entries:[],coverage:{}}:{chart_summary:{assessments:[],records:0,assessment_state:'visible_empty',requested_scope:{requested:episode??null},coverage:{}}})});
// One change that must turn reuse into a fresh capture, and the one control that must keep reuse.
const CHANGES=['none','expired','future','other_name','other_patid','episode_scope','header_unverified','bytes','job_hash','missing','pending','newer_failed','loc_episode','max_age_zero','name_only'];
test('B-DOC-110 | a saved capture that is reused as it stands is no longer reused after any single disqualifying change (expired or future time, another expected name or patient, another episode scope, unverified header, changed bytes or hash, missing file, pending or newer failed exact request, another LOC episode, no max age, name-only request); a fresh capture is queued instead and no file changes',async t=>{
  const w=await workspace(t);
  await fc.assert(fc.asyncProperty(fc.constantFrom('index','profile','loc'),fc.constantFrom(...CHANGES),fc.integer({min:1,max:1440}),fc.constantFrom('DOE, JOHN','JOHN DOE','Doe, John'),async(anyAction,change,maxAge,spelling)=>{
    // A fresh store and folder per run: earlier runs leave pending and failed jobs that would decide later runs.
    const action=change==='loc_episode'?'loc':anyAction,store=new Store(':memory:'),dir=path.join(w.root,randomUUID());
    await mkdir(dir);
    try{
    const id=randomUUID(),episode=action==='loc'?'Episode # 1':undefined;
    const ageMin=change==='expired'?maxAge+1:change==='future'?-5:Math.min(maxAge,30)/2,generated_at=new Date(Date.now()-ageMin*60000).toISOString();
    const identity={...ALPHA,...(change==='episode_scope'?{episode_scope:'Episode # 1'}:{}),...(change==='header_unverified'?{verified_in_chart_header:false}:{})};
    const filters=validateDocuments({action,patid:'000999',...(episode?{episode}:{})}),data=saved(action,identity,generated_at,episode),file=path.join(dir,id+'.json'),b=JSON.stringify(data);
    await writeFile(file,b);
    store.save({id,filters,state:'complete',created_at:generated_at,finished_at:generated_at,result:{snapshot_id:id,action,identity,identity_verified:true,generated_at,source_file:file,sha256:change==='job_hash'?'0'.repeat(64):hash(b)}});
    if(change==='bytes')await writeFile(file,b+' ');if(change==='missing')await unlink(file);
    const req={action,...(change==='name_only'?{query:'DOE, JOHN'}:{patid:change==='other_patid'?'000555':'999'}),...(change==='other_name'?{expected_name:'ROE, JANE'}:{expected_name:spelling}),
      ...(episode?{episode:change==='loc_episode'?'Episode # 2':episode}:{}),max_age_minutes:change==='max_age_zero'?0:maxAge};
    const plain=(({max_age_minutes,...r})=>r)(req);
    if(change==='pending')store.save({id:randomUUID(),filters:validateDocuments(plain),state:'queued',created_at:new Date().toISOString()});
    if(change==='newer_failed')store.save({id:randomUUID(),filters:validateDocuments(plain),state:'failed',code:'SYNTHETIC',created_at:new Date().toISOString(),finished_at:new Date().toISOString()});
    const before=await tree(dir),submitted=[],queue={submit:f=>{submitted.push(f);return {id:randomUUID(),filters:f,state:'queued'};}};
    const out=await submitDocuments(store,queue,dir,req);
    if(change==='none'){assert.equal(out.reused,true);assert.equal(out.id,id);assert.equal(out.cache_hashes_verified,true);assert.equal(submitted.length,0);}
    else{assert.notEqual(out.reused,true,change);assert.equal(submitted.length,1,change);assert.deepEqual(submitted[0],validateDocuments(plain));}
    assert.deepEqual(await tree(dir),before);
    }finally{store.close();}
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:120,examples:CHANGES.map(c=>['index',c,60,'DOE, JOHN'])});
});
