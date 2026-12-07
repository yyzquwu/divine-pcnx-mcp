// Invariant proofs, docs area, part 4: saved-evidence reuse (document-cache) and chart-bundle publishing (chart-bundle).
// Temporary folders only (os.tmpdir); invented identities; nothing touches a browser or the live connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile,rm,unlink,symlink,mkdtemp,copyFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fc,product,RUNS} from './prop.mjs';
import {Store} from './store.mjs';
import {canon,nameKey,validateDocuments} from './documents.mjs';
import {documentFile,readDocuments} from './document-store.mjs';
import {submitDocuments} from './document-cache.mjs';
import {documentCoverage} from './document-coverage.mjs';
import {resolveDocument} from './document-detail.mjs';
import {verifySavedPdf} from './document-pdf.mjs';
import {verifyImages} from './document-images.mjs';
import {saveChartBundle} from './chart-bundle.mjs';
import {ALPHA,BETA,cats,hash,entry,cellsFor,seedIndex,seedSnapshot,tree,workspace,fingerprint} from './proof-docs-support.mjs';

const junction=(target,at)=>symlink(target,at,'junction');
const codeOf=async p=>{try{await p;return 'ok';}catch(e){return e.code||e.message;}};
const readers=(w,id,docId)=>({read:()=>readDocuments(w.store,w.dir,{snapshot_id:id,expected_action:'index'}),resolve:()=>resolveDocument(w.store,w.dir,id,docId),coverage:()=>documentCoverage(w.store,w.dir,{index_snapshot_id:id})});

// ---------------------------------------------------------------------------------------------------------------
// INV-DOCS-28: cache reuse. Random scenarios over action, saved identity and scope, age, tampering and request.
const savedData=(action,identity,episode,generated_at,verified=true)=>({action,identity,identity_verified:verified,generated_at,changed_clinical_records:false,...(action==='profile'?{profile:{episodes:[],coverage:{}}}:action==='index'?{entries:[],coverage:{}}:{chart_summary:{assessments:[],records:0,assessment_state:'visible_empty',requested_scope:{requested:episode??null},coverage:{}}})});
test('INV-DOCS-28 | TESTED | saved evidence is reused only for the exact chart number, expected name, scope and age requested, with every hash rechecked; otherwise one fresh capture is queued and no file changes',async t=>{
  // Random testing over a large product of request and saved-state choices; the cache also depends on the clock.
  const root=await mkdtemp(path.join(tmpdir(),'pcnx-proof-docs-cache-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const scenario=fc.record({action:fc.constantFrom('index','profile','loc'),reqAction:fc.constantFrom('same','index','profile','loc'),savedPatid:fc.constantFrom('999','000999'),savedName:fc.constantFrom('DOE, JOHN','JOHN DOE','ROE, JANE'),header:fc.boolean(),scope:fc.constantFrom('All Episodes','Episode #1'),verified:fc.boolean(),age:fc.constantFrom(-5,0.5,30,59.9,61,2000),tamper:fc.constantFrom('none','none','bytes','missing','job_hash'),reqPatid:fc.constantFrom('999','000999','0999','555'),reqName:fc.constantFrom(undefined,'DOE, JOHN','ROE, JANE'),maxAge:fc.constantFrom(0,60),savedEpisode:fc.constantFrom(undefined,'Episode #1'),reqEpisode:fc.constantFrom(undefined,'Episode #1','Episode #2')});
  await fc.assert(fc.asyncProperty(scenario,async s=>{
    const dir=path.join(root,randomUUID());await mkdir(dir);const store=new Store(':memory:');
    try{
      const id=randomUUID(),generated_at=new Date(Date.now()-s.age*60000).toISOString(),identity={...ALPHA,patid:s.savedPatid,name:s.savedName,verified_in_chart_header:s.header,episode_scope:s.scope};
      const filters=validateDocuments({action:s.action,patid:s.savedPatid,...(s.action==='loc'&&s.savedEpisode?{episode:s.savedEpisode}:{})});
      const data=savedData(s.action,identity,filters.episode,generated_at,s.verified),file=path.join(dir,id+'.json'),b=JSON.stringify(data);await writeFile(file,b);
      store.save({id,filters,state:'complete',created_at:generated_at,finished_at:generated_at,result:{snapshot_id:id,action:s.action,identity,identity_verified:true,generated_at,source_file:file,sha256:s.tamper==='job_hash'?'0'.repeat(64):hash(b)}});
      if(s.tamper==='bytes')await writeFile(file,b+' ');if(s.tamper==='missing')await unlink(file);
      const before=await tree(dir),submitted=[],queue={submit:f=>{submitted.push(f);return {id:randomUUID(),filters:f,state:'queued'};}};
      const action=s.reqAction==='same'?s.action:s.reqAction,req={action,patid:s.reqPatid,...(s.reqName?{expected_name:s.reqName}:{}),...(action==='loc'&&s.reqEpisode?{episode:s.reqEpisode}:{}),max_age_minutes:s.maxAge};
      const out=await submitDocuments(store,queue,dir,req);
      // Captures always save the canonical chart number in identity.patid (documents.mjs:84, hit.patid=canon); the cache
      // looks it up by that canonical value (document-cache.mjs:22), so a saved padded number is never reused (a safe miss).
      const expectReuse=s.maxAge>0&&action===s.action&&s.savedPatid===canon(s.savedPatid)&&canon(s.reqPatid)===canon(s.savedPatid)&&s.age>=0&&s.age<=s.maxAge&&s.header&&s.scope==='All Episodes'&&s.verified&&s.tamper==='none'&&(!s.reqName||nameKey(s.reqName)===nameKey(s.savedName))&&(action!=='loc'||(s.reqEpisode??'')===(s.savedEpisode??''));
      assert.equal(out.reused===true,expectReuse,JSON.stringify(s));
      if(out.reused){assert.equal(out.id,id);assert.equal(out.cache_hashes_verified,true);assert.equal(submitted.length,0);assert.equal(canon(out.result.identity.patid),canon(s.reqPatid));}
      else{assert.equal(submitted.length,1);assert.deepEqual(submitted[0],validateDocuments((({max_age_minutes,...r})=>r)(req)));}
      assert.deepEqual(await tree(dir),before);
    }finally{store.close();}
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:100});
});

// INV-DOCS-29. Domain (complete): 3 chart components x 8 mutations + the untouched bundle = 25 cases. Mutations:
// child file altered; child file deleted; child job hash changed; child job generated_at changed; child job parent
// pointer changed; child job deleted; child rewritten for another patient with its own job updated; child rewritten
// for another patient with the parent manifest rewritten to match.
async function bundle(dir,store,{age=5}={}){
  const id=randomUUID(),at=new Date(Date.now()-age*60000).toISOString(),parts=['profile','index','loc'].map(action=>({id:randomUUID(),data:savedData(action,ALPHA,undefined,at),records:0,record_unit:'synthetic',actual_scope:{},coverage:{}}));
  const result=await saveChartBundle(store,dir,id,ALPHA,parts);store.save({id,filters:validateDocuments({action:'chart',patid:'000999'}),state:'complete',created_at:result.generated_at,finished_at:result.generated_at,result});
  return {id,result,parts};
}
test('INV-DOCS-29 | PROVED-EXHAUSTIVE | a cached chart is reused only when all three components are the verified children of that chart for the same patient',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'pcnx-proof-docs-chart-'));t.after(()=>rm(root,{recursive:true,force:true}));let n=0;
  for(const [k,m] of [[null,'none'],...product([0,1,2],['file_bytes','file_deleted','job_hash','job_generated','job_parent','job_deleted','other_patient','other_patient_manifest'])]){
    const dir=path.join(root,randomUUID());await mkdir(dir);const store=new Store(':memory:');
    try{
      const x=await bundle(dir,store),child=k===null?null:x.parts[k],cfile=child&&path.join(dir,child.id+'.json'),cj=child&&store.job(child.id);
      const rewrite=async()=>{const d={...child.data,identity:BETA},b=JSON.stringify(d,null,2);await writeFile(cfile,b);store.save({...cj,filters:{...cj.filters,patid:BETA.patid,expected_name:BETA.name},result:{...cj.result,identity:BETA,sha256:hash(b)}});return hash(b);};
      if(m==='file_bytes')await writeFile(cfile,(await readFile(cfile,'utf8'))+' ');
      if(m==='file_deleted')await unlink(cfile);
      if(m==='job_hash')store.save({...cj,result:{...cj.result,sha256:'0'.repeat(64)}});
      if(m==='job_generated')store.save({...cj,result:{...cj.result,generated_at:new Date().toISOString()}});
      if(m==='job_parent')store.save({...cj,parent_snapshot_id:randomUUID()});
      if(m==='job_deleted')store.stmt('DELETE FROM jobs WHERE id=?').run(child.id);
      if(m==='other_patient')await rewrite();
      if(m==='other_patient_manifest'){const sha=await rewrite(),pj=store.job(x.id),pfile=path.join(dir,x.id+'.json'),pd=JSON.parse(await readFile(pfile,'utf8'));pd.components[k].sha256=sha;const pb=JSON.stringify(pd,null,2);await writeFile(pfile,pb);store.save({...pj,result:{...pj.result,components:pd.components,sha256:hash(pb)}});const c2=store.job(child.id);store.save({...c2,result:{...c2.result}});}
      const before=await tree(dir),submitted=[],out=await submitDocuments(store,{submit:f=>{submitted.push(f);return {state:'queued'};}},dir,{action:'chart',patid:'000999',max_age_minutes:60});
      assert.equal(out.reused===true,m==='none',`${k} ${m}`);assert.equal(submitted.length,m==='none'?0:1);
      if(m!=='none')assert.equal(out.cache_miss_code!==undefined||m==='job_deleted',true,`${k} ${m}`);
      assert.deepEqual(await tree(dir),before);n++;
    }finally{store.close();}
  }
  assert.equal(n,25);
});

// INV-DOCS-34. Domain (complete): store failure at publish step none/1/2/3, plus a pre-existing child file.
test('INV-DOCS-34 | PROVED-EXHAUSTIVE | a chart bundle publishes all three component jobs together or none of them',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'pcnx-proof-docs-bundle-'));t.after(()=>rm(root,{recursive:true,force:true}));
  for(const failAt of [0,1,2,3,'collision']){
    const dir=path.join(root,String(failAt));await mkdir(dir);const real=new Store(':memory:');let calls=0;
    const store={db:real.db,save(j){if(++calls===failAt)throw new Error('synthetic store failure');return real.save(j);}};
    try{
      const id=randomUUID(),parts=['profile','index','loc'].map(action=>({id:randomUUID(),data:savedData(action,ALPHA,undefined,new Date().toISOString()),records:0,record_unit:'synthetic',actual_scope:{},coverage:{}}));
      if(failAt==='collision')await writeFile(path.join(dir,parts[1].id+'.json'),'existing');
      const r=await codeOf(saveChartBundle(store,dir,id,ALPHA,parts));
      const children=real.stmt("SELECT d FROM jobs WHERE json_extract(d,'$.parent_snapshot_id')=?").all(id).map(x=>JSON.parse(x.d));
      if(failAt===0){
        assert.equal(r,'ok');assert.equal(children.length,3);
        for(const c of children){assert.equal(c.filters.patid,ALPHA.patid);assert.equal(c.result.identity.patid,ALPHA.patid);assert.equal(c.result.sha256,hash(await readFile(c.result.source_file)));}
      }else{assert.notEqual(r,'ok');assert.equal(children.length,0,String(failAt));}
    }finally{real.close();}
  }
});
