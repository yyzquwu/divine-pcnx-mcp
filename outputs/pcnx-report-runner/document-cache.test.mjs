import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{ mkdtemp,writeFile,rm } from 'node:fs/promises';
import { randomUUID,createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { Store } from './store.mjs';
import { validateDocuments } from './documents.mjs';
import { submitDocuments } from './document-cache.mjs';
import { saveChartBundle } from './chart-bundle.mjs';

const identity={patid:'123',source_patid:'000123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-cache-')),s=new Store(':memory:'),submitted=[];
  t.after(async()=>{s.close();assert.equal(path.dirname(dir),path.resolve(tmpdir()));await rm(dir,{recursive:true,force:true});});
  const queue={submit:f=>{const p=s.pending(f);if(p)return {...p,reused:true};const j={id:randomUUID(),filters:f,state:'queued',created_at:new Date().toISOString()};submitted.push(j);return s.save(j);}};
  const seed=async(action='profile',extra={})=>{
    const id=randomUUID(),generated_at=new Date(Date.now()-(extra.age??5)*60000).toISOString(),filters=validateDocuments({action,patid:'123',...extra.filters}),who={...identity,...extra.identity},data={action,identity:who,identity_verified:true,generated_at,changed_clinical_records:false,...(action==='profile'?{profile:{episodes:[],coverage:{longitudinal_completeness:false}}}:action==='index'?{entries:[],coverage:{longitudinal_completeness:false}}:{chart_summary:{assessments:[],records:0,assessment_state:'visible_empty',requested_scope:{requested:filters.episode??null},coverage:{longitudinal_completeness:false}}}),...extra.data};
    const file=path.join(dir,id+'.json'),bytes=JSON.stringify(data);await writeFile(file,bytes);
    const j=s.save({id,filters,state:'complete',created_at:generated_at,finished_at:generated_at,result:{snapshot_id:id,action,identity:who,identity_verified:true,generated_at,source_file:file,sha256:createHash('sha256').update(bytes).digest('hex'),coverage:data.profile?.coverage??data.coverage??data.chart_summary?.coverage}});return {j,file,data};
  };
  return {s,dir,seed,submitted,read:v=>submitDocuments(s,queue,dir,v)};
}

test('explicit recent-cache reuse verifies source bytes and avoids new jobs; default and zero stay fresh',async t=>{
  const f=await fixture(t),x=await f.seed(),n=f.s.count('complete');let r=await f.read({action:'profile',patid:'000123',max_age_minutes:60});assert.equal(r.id,x.j.id);assert.equal(r.reused,true);assert.equal(r.saved_not_live,true);assert.equal(r.cache_hashes_verified,true);assert.equal(f.submitted.length,0);assert.equal(f.s.count('complete'),n);assert.equal(r.result.generated_at,x.data.generated_at);
  r=await f.read({action:'profile',patid:'123',max_age_minutes:0});assert.equal(r.state,'queued');assert.notEqual(r.id,x.j.id);assert.equal(f.submitted.length,1);
});

test('name-only requests, expected-name conflicts and different patients require source reads',async t=>{
  const f=await fixture(t);await f.seed();const a=await f.read({action:'profile',query:'ALPHA EXAMPLE',max_age_minutes:60});assert.equal(a.state,'queued');assert.equal(a.cache_miss_code,'EXACT_ID_REQUIRED_FOR_REUSE');
  const b=await f.read({action:'profile',patid:'123',expected_name:'BETA EXAMPLE',max_age_minutes:60});assert.equal(b.state,'queued');assert.equal(b.cache_miss_code,'CACHE_IDENTITY_OR_SCOPE');
  assert.equal((await f.read({action:'profile',patid:'456',max_age_minutes:60})).state,'queued');
});

test('expired or future captures, unverified headers and altered episode scopes cannot be reused',async t=>{
  for(const extra of [{age:61},{age:-1},{identity:{verified_in_chart_header:false}},{identity:{episode_scope:'Episode 2'}},{data:{identity_verified:false}}]) {
    const f=await fixture(t),x=await f.seed('profile',extra),r=await f.read({action:'profile',patid:'123',max_age_minutes:60});assert.equal(r.state,'queued');assert.notEqual(r.id,x.j.id);assert.equal(f.submitted.length,1);
  }
});

test('pending work takes priority and an exact failed refresh cannot be hidden by older saved evidence',async t=>{
  const f=await fixture(t),x=await f.seed(),a=await f.read({action:'profile',patid:'123',max_age_minutes:0}),b=await f.read({action:'profile',patid:'123',max_age_minutes:60});assert.equal(a.id,b.id);assert.equal(b.state,'queued');assert.equal(f.submitted.length,1);
  f.s.save({...a,state:'failed',code:'PCNX_ERROR'});const c=await f.read({action:'profile',patid:'123',max_age_minutes:60});assert.equal(c.state,'queued');assert.notEqual(c.id,x.j.id);assert.notEqual(c.id,a.id);assert.equal(f.submitted.length,2);
});

test('tampered evidence triggers a fresh queued capture and never receives a cache verification flag',async t=>{
  const f=await fixture(t),x=await f.seed();await writeFile(x.file,'altered synthetic evidence');const r=await f.read({action:'profile',patid:'123',max_age_minutes:60});assert.equal(r.state,'queued');assert.equal(r.cache_miss_code,'SOURCE_CHANGED');assert.equal(r.cache_hashes_verified,undefined);
});

test('LOC reuse respects the exact observed episode selector',async t=>{
  const f=await fixture(t),x=await f.seed('loc',{filters:{episode:'Episode 2'}});assert.equal((await f.read({action:'loc',patid:'123',episode:'Episode 2',max_age_minutes:60})).id,x.j.id);assert.equal((await f.read({action:'loc',patid:'123',episode:'Episode 3',max_age_minutes:60})).state,'queued');assert.equal((await f.read({action:'loc',patid:'123',max_age_minutes:60})).state,'queued');
});

const chartRequest={action:'chart',patid:'123',max_age_minutes:60};
async function chart(f,age=5,evidence={}) {
  const id=randomUUID(),at=new Date(Date.now()-age*60000).toISOString(),parts=['profile','index','loc'].map(action=>({id:randomUUID(),data:{action,identity,identity_verified:true,generated_at:at,changed_clinical_records:false,...(action==='profile'?{profile:{episodes:[],coverage:{}}}:action==='index'?{entries:[],coverage:{}}:{chart_summary:{assessments:[],records:0,assessment_state:'visible_empty',requested_scope:{requested:null},coverage:{}}})},records:0,record_unit:'synthetic',actual_scope:{},coverage:{}}));
  for(const c of parts)Object.assign(c.data,evidence);
  const result=await saveChartBundle(f.s,f.dir,id,identity,parts);f.s.save({id,filters:validateDocuments({action:'chart',patid:'123'}),state:'complete',created_at:result.generated_at,finished_at:result.generated_at,result});return {id,result,parts};
}

async function withEvidenceReads(intercept,run) {
  const read=fs.readFile;
  fs.readFile=(file,...options)=>typeof file==='string'?intercept(path.basename(file),()=>read(file,...options)):read(file,...options);
  syncBuiltinESMExports();
  try{return await run();}finally{fs.readFile=read;syncBuiltinESMExports();}
}

test('a chart hit starts all child evidence reads after reading the manifest and waits for them',async t=>{
  const f=await fixture(t),x=await chart(f),seen=[];
  const childFiles=x.parts.map(c=>c.id+'.json'),started=Promise.withResolvers(),release=Promise.withResolvers();
  await withEvidenceReads(async(file,read)=>{
    seen.push(file);
    if(childFiles.includes(file)){
      if(seen.length===4)started.resolve();
      await release.promise;
    }
    return read();
  },async()=>{
    const pending=f.read(chartRequest);
    const timer=setTimeout(()=>started.reject(new Error('Child reads did not overlap')),5000);
    try{
      await started.promise;
      assert.equal(seen[0],x.id+'.json');
      assert.deepEqual(seen.slice(1).sort(),childFiles.sort());
    }finally{
      clearTimeout(timer);
      release.resolve();
      await pending;
    }
    const r=await pending;
    assert.equal(r.id,x.id);
    assert.equal(r.cache_hashes_verified,true);
    assert.equal(f.submitted.length,0);
  });
});

test('a fresh chart submitted during the last child read takes precedence over a verified hit',async t=>{
  const f=await fixture(t),x=await chart(f);
  let fresh;
  await withEvidenceReads(async(file,read)=>{
    const bytes=await read();
    if(file===x.parts.at(-1).id+'.json')fresh=await f.read({...chartRequest,max_age_minutes:0});
    return bytes;
  },async()=>{
    const r=await f.read(chartRequest);
    assert.ok(fresh);
    assert.equal(r.id,fresh.id);
    assert.equal(r.state,'queued');
    assert.equal(r.cache_hashes_verified,undefined);
    assert.equal(r.cache_miss_code,undefined);
    assert.equal(f.submitted.length,1);
  });
});

test('chart reuse verifies every component and its children can satisfy exact-ID profile/index/LOC requests',async t=>{
  const f=await fixture(t),x=await chart(f),r=await f.read({action:'chart',patid:'123',max_age_minutes:60});assert.equal(r.id,x.id);assert.equal(r.cache_hashes_verified,true);
  for(const c of x.parts){const p=await f.read({action:c.data.action,patid:'000123',max_age_minutes:60});assert.equal(p.id,c.id);assert.equal(p.reused,true);}assert.equal(f.submitted.length,0);
});

test('a fresh chart manifest cannot hide expired or changed child evidence',async t=>{
  let f=await fixture(t),x=await chart(f,61);const expired=await f.read({action:'chart',patid:'123',max_age_minutes:60});assert.equal(expired.state,'queued');assert.equal(expired.cache_miss_code,'CACHE_IDENTITY_OR_SCOPE');assert.equal(expired.cache_hashes_verified,undefined);
  f=await fixture(t);x=await chart(f);await writeFile(path.join(f.dir,x.parts[1].id+'.json'),'altered synthetic index');const r=await f.read({action:'chart',patid:'123',max_age_minutes:60});assert.equal(r.state,'queued');assert.equal(r.cache_miss_code,'SOURCE_CHANGED');
});

test('a chart rechecks evidence on subsequent hits and retains the first child error in manifest order',async t=>{
  const f=await fixture(t),x=await chart(f);
  assert.equal((await f.read(chartRequest)).cache_hashes_verified,true);
  await writeFile(x.result.components[0].source_file,'altered synthetic profile');
  const last=f.s.job(x.parts.at(-1).id);
  f.s.save({...last,result:{...last.result,identity_verified:false}});
  const r=await f.read(chartRequest);
  assert.equal(r.state,'queued');
  assert.equal(r.cache_miss_code,'SOURCE_CHANGED');
  assert.equal(r.cache_hashes_verified,undefined);
  assert.equal(f.submitted.length,1);
});

test('bad cache arguments are rejected before submitting work and unsupported actions retain their old contract',async t=>{
  const f=await fixture(t);for(const v of [null,[],{action:'profile',patid:'123',max_age_minutes:-1},{action:'profile',patid:'123',max_age_minutes:1441},{action:'profile',patid:'123',max_age_minutes:'60'},{action:'lookup',query:'ALPHA EXAMPLE',max_age_minutes:0},{action:'profile',patid:'123',unexpected:true}])await assert.rejects(f.read(v));assert.equal(f.submitted.length,0);assert.equal((await f.read({action:'lookup',query:'ALPHA EXAMPLE'})).state,'queued');
});

if(process.env.CHART_CACHE_BENCH==='1')test('chart cache offline benchmark',async t=>{
  const delayMs=Number(process.env.CHART_CACHE_BENCH_DELAY_MS??0),iterations=200,warmups=20,payloadBytes=64*1024;
  assert.ok(Number.isFinite(delayMs)&&delayMs>=0);
  const f=await fixture(t),x=await chart(f,5,{note:'x'.repeat(payloadBytes)});
  const children=new Set(x.parts.map(c=>c.id+'.json')),samples=[];
  await withEvidenceReads(async(file,read)=>{
    if(delayMs&&children.has(file))await delay(delayMs);
    return read();
  },async()=>{
    for(let i=0;i<warmups+iterations;i++){
      const start=performance.now(),r=await f.read(chartRequest),elapsed=performance.now()-start;
      assert.equal(r.id,x.id);
      assert.equal(r.cache_hashes_verified,true);
      if(i>=warmups)samples.push(elapsed);
    }
  });
  samples.sort((a,b)=>a-b);
  const percentile=p=>Number(samples[Math.ceil(samples.length*p)-1].toFixed(3));
  console.log(JSON.stringify({iterations,warmups,payloadBytes,delayMs,p50_ms:percentile(.5),p95_ms:percentile(.95),peak_rss_kib:process.resourceUsage().maxRSS}));
});
