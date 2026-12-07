// switch-evidence.mjs: the count-only journal for the five switched-off stricter rules (Dec 5 2026). The writer enforces the
// schema (fixed kinds, fixed keys, integers 0..9999, booleans, fixed words), aggregates to one line per distinct observation
// per hour, caps the file with one previous file, never throws into a caller, and is off for any config value but true.
// Synthetic only: temporary folders, invented values.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fc} from './prop.mjs';
import {HOME_BLOCKER_FORMS} from './report.mjs';
import {EXTRA_SIGNIN_HOSTS} from './auth.mjs';
import {SWITCH_EVIDENCE_SCHEMA,SWITCH_EVIDENCE_FILE,SWITCH_EVIDENCE_PREVIOUS,SWITCH_EVIDENCE_MAX_BYTES,EVIDENCE_HOME_FORMS,EVIDENCE_SIGNIN_HOSTS,
  sanitizeSwitchEvidence,switchEvidenceSetting,SwitchEvidenceJournal,configureSwitchEvidence,switchEvidenceOn,recordSwitchEvidence,flushSwitchEvidence,
  summarizeSwitchEvidence,homeClassifyFacts,homeTeardownFacts,carefulCancelFacts} from './switch-evidence.mjs';

const KINDS=Object.keys(SWITCH_EVIDENCE_SCHEMA);
const tempDir=()=>mkdtemp(path.join(tmpdir(),'pcnx-switch-evidence-'));
const lines=async file=>(await readFile(file,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>JSON.parse(l));
// A fake filesystem in memory; append/stat/rename only (what the writer uses).
function memFs({fail}={}){
  const files=new Map(),calls=[];
  return {files,calls,
    async stat(f){calls.push('stat');if(fail==='stat')throw new Error('disk');if(!files.has(f))throw Object.assign(new Error('missing'),{code:'ENOENT'});return {size:Buffer.byteLength(files.get(f))};},
    async rename(a,b){calls.push('rename');if(fail==='rename')throw new Error('disk');files.set(b,files.get(a));files.delete(a);},
    appendFile(f,text){calls.push('append');if(fail==='append-sync')throw new Error('disk');if(fail==='append')return Promise.reject(new Error('disk'));files.set(f,(files.get(f)||'')+text);return Promise.resolve();},
    read(f){return (files.get(f)||'').split('\n').filter(Boolean).map(l=>JSON.parse(l));}};
}
const FILE=path.join('dir',SWITCH_EVIDENCE_FILE);

test('switch evidence | TESTED | the fixed lists equal the switches they observe (report.mjs HOME_BLOCKER_FORMS, auth.mjs EXTRA_SIGNIN_HOSTS)',()=>{
  assert.deepEqual([...EVIDENCE_HOME_FORMS],[...HOME_BLOCKER_FORMS]);
  assert.deepEqual([...EVIDENCE_SIGNIN_HOSTS],Object.keys(EXTRA_SIGNIN_HOSTS));
  assert.deepEqual(KINDS,['home_classify','home_teardown','careful_cancel','keep_person_tabs','signin_host','signin_cluster']);
  // No fact key collides with the record's own keys.
  for(const k of KINDS)for(const key of Object.keys(SWITCH_EVIDENCE_SCHEMA[k]))assert.ok(!['t','v','kind','n','facts'].includes(key));
});

// Arbitrary values a careless caller could pass: text, URLs, names, ids, numbers of every size, nested objects, arrays.
const nasty=fc.oneof(fc.string(),fc.constantFrom('https://lasapcpcnx.netsmartcloud.com/#/home','LAST, FIRST MD','000999','C:\\Users\\x\\file.csv','Error: Target closed','job-123',''),
  fc.integer(),fc.double(),fc.constantFrom(1e12,-1,-1e12,Infinity,-Infinity,NaN,0.5,9999,10000),fc.boolean(),fc.constant(null),fc.constant(undefined),
  fc.object(),fc.array(fc.integer()),fc.string({minLength:5000,maxLength:6000}));
const validValue=spec=>spec==='int'?fc.integer({min:0,max:9999}):spec==='bool'?fc.boolean():fc.constantFrom(...spec);
test('switch evidence writer | PROVED-BOUNDED | whatever a caller passes, a record holds only the kind\'s keys with integers 0..9999, booleans or words from the kind\'s list',async()=>{
  const keyArb=fc.oneof(fc.constantFrom(...new Set(KINDS.flatMap(k=>Object.keys(SWITCH_EVIDENCE_SCHEMA[k])))),fc.string());
  await fc.assert(fc.property(fc.oneof(fc.constantFrom(...KINDS),fc.string()),fc.dictionary(keyArb,fc.oneof(nasty,fc.constantFrom(...KINDS.flatMap(k=>Object.values(SWITCH_EVIDENCE_SCHEMA[k]).filter(Array.isArray).flat())))),(kind,facts)=>{
    const out=sanitizeSwitchEvidence(kind,facts);
    if(!KINDS.includes(kind)){assert.equal(out,null);return;}
    const spec=SWITCH_EVIDENCE_SCHEMA[kind];
    assert.equal(out.kind,kind);
    for(const [key,v] of Object.entries(out.facts)){
      assert.ok(Object.hasOwn(spec,key),key);
      if(spec[key]==='int')assert.ok(Number.isInteger(v)&&v>=0&&v<=9999,`${key}=${v}`);
      else if(spec[key]==='bool')assert.equal(typeof v,'boolean');
      else assert.ok(spec[key].includes(v),`${key}=${v}`);
    }
    // The longest possible line stays short.
    assert.ok(JSON.stringify(out).length<600);
  }),{numRuns:3000});
  // Every valid fact survives unchanged.
  for(const kind of KINDS){
    const spec=SWITCH_EVIDENCE_SCHEMA[kind];
    await fc.assert(fc.property(fc.record(Object.fromEntries(Object.entries(spec).map(([k,s])=>[k,validValue(s)])),{requiredKeys:[]}),facts=>{
      assert.deepEqual(sanitizeSwitchEvidence(kind,facts).facts,Object.fromEntries(Object.keys(spec).filter(k=>Object.hasOwn(facts,k)).map(k=>[k,facts[k]])));
    }),{numRuns:300});
  }
});
test('switch evidence writer | TESTED | strings outside the list, nested objects, long strings, large, negative and fractional numbers, extra keys and throwing getters are dropped or clamped',()=>{
  const facts={typed_text:-3,save_control:1e9,frame:2.5,read:'ok',today:'https://evil.example/#/home',stricter:{home_clean:true},extra:'LAST, FIRST',n:5,kind:'x'};
  assert.deepEqual(sanitizeSwitchEvidence('home_classify',facts),{kind:'home_classify',facts:{typed_text:0,save_control:9999,read:'ok'}});
  assert.deepEqual(sanitizeSwitchEvidence('careful_cancel',{pages:Infinity,one_page:'true',url_home:1,would_abort:false,read:'x'.repeat(5000)}).facts,{pages:9999,would_abort:false});
  assert.deepEqual(sanitizeSwitchEvidence('signin_host',{host_class:'https://login.live.com',effect:'popup_cleanup',today:'leave_open'}).facts,{effect:'popup_cleanup',host_class:'https://login.live.com',today:'leave_open'});
  assert.deepEqual(sanitizeSwitchEvidence('signin_host',{host_class:'https://login.live.com.evil.example'}).facts,{});
  const getter={get pages(){throw new Error('boom');},person_pages:2};
  assert.deepEqual(sanitizeSwitchEvidence('keep_person_tabs',getter).facts,{person_pages:2});
  assert.deepEqual(sanitizeSwitchEvidence('keep_person_tabs',['site']).facts,{});
  assert.deepEqual(sanitizeSwitchEvidence('keep_person_tabs',null).facts,{});
  assert.equal(sanitizeSwitchEvidence('__proto__',{}),null);
  assert.equal(sanitizeSwitchEvidence('toString',{}),null);
  assert.deepEqual(sanitizeSwitchEvidence('keep_person_tabs',JSON.parse('{"__proto__":{"pages":3},"pages":1}')).facts,{pages:1});
});

test('switch evidence writer | TESTED | one line per distinct (kind, facts) per hour: the first at once, later ones counted and written with n after the hour, on the timer, or on close',async()=>{
  let now=Date.parse('2026-12-05T10:00:00Z');const fs=memFs();
  const j=new SwitchEvidenceJournal({dir:'dir',fs,clock:()=>now,v:'0.19.0'});
  const A={site:'review',pages:1,person_pages:0,provable:true,would_keep:false},B={...A,pages:2};
  for(let i=0;i<5;i++){assert.equal(j.record('keep_person_tabs',A),undefined);now+=60000;}
  j.record('keep_person_tabs',B);
  await j.writes;
  assert.deepEqual(fs.read(FILE).map(r=>[r.kind,r.n,r.facts.pages]),[['keep_person_tabs',1,1],['keep_person_tabs',1,2]]);
  assert.deepEqual(Object.keys(fs.read(FILE)[0]),['t','v','kind','n','facts']);
  assert.equal(fs.read(FILE)[0].t,'2026-12-05T10:00:00.000Z');assert.equal(fs.read(FILE)[0].v,'0.19.0');
  // Within the hour: nothing more is written.
  now=Date.parse('2026-12-05T10:59:59Z');j.record('keep_person_tabs',A);await j.writes;assert.equal(fs.read(FILE).length,2);
  // After the hour the next occurrence writes the count so far (4 + 1 + this one).
  now=Date.parse('2026-12-05T11:00:00Z');j.record('keep_person_tabs',A);await j.writes;
  assert.deepEqual(fs.read(FILE).map(r=>r.n),[1,1,6]);
  // Facts are compared after sanitizing: an extra key or a URL does not make a new distinct observation.
  now+=1000;j.record('keep_person_tabs',{...A,url:'https://x.example'});
  // Close writes every pending count once, then records nothing.
  await j.close();
  assert.deepEqual(fs.read(FILE).map(r=>r.n),[1,1,6,1]);
  j.record('keep_person_tabs',A);await j.writes;assert.equal(fs.read(FILE).length,4);
  // A due sweep (the timer's work) writes the pending count of an observation that did not recur.
  const fs2=memFs();now=0;const k=new SwitchEvidenceJournal({dir:'dir',fs:fs2,clock:()=>now});
  k.record('keep_person_tabs',A);k.record('keep_person_tabs',A);k.record('keep_person_tabs',A);
  now=1800000;k.sweep();await k.writes;assert.deepEqual(fs2.read(FILE).map(r=>r.n),[1]);
  now=3600000;k.sweep();await k.writes;assert.deepEqual(fs2.read(FILE).map(r=>r.n),[1,2]);
  await k.close();assert.deepEqual(fs2.read(FILE).map(r=>r.n),[1,2]);
});
test('switch evidence writer | TESTED | the timer writes a pending count by itself (short interval, real timers)',async()=>{
  const fs=memFs(),j=new SwitchEvidenceJournal({dir:'dir',fs,intervalMs:40});
  const F={effect:'popup_cleanup',host_class:'other',today:'leave_open'};
  j.record('signin_host',F);j.record('signin_host',F);j.record('signin_host',F);
  await new Promise(r=>setTimeout(r,150));await j.writes;
  assert.deepEqual(fs.read(FILE).map(r=>r.n),[1,2]);
  await j.close();
});
test('switch evidence writer | PROVED-BOUNDED | over any sequence of observations and clock steps, no distinct observation gets two lines within an hour, and every occurrence is written exactly once by close',async()=>{
  const obs=fc.constantFrom(...[0,1,2].map(p=>({site:'resolve_out',pages:p})));
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(obs,fc.integer({min:0,max:2*3600000}),fc.boolean()),{maxLength:40}),async steps=>{
    let now=0;const fs=memFs(),j=new SwitchEvidenceJournal({dir:'dir',fs,clock:()=>now});
    const want=new Map();
    for(const [o,dt,sweep] of steps){now+=dt;j.record('keep_person_tabs',o);want.set(o.pages,(want.get(o.pages)||0)+1);if(sweep)j.sweep();}
    await j.close();
    const out=fs.read(FILE),got=new Map(),last=new Map();
    for(const r of out){
      got.set(r.facts.pages,(got.get(r.facts.pages)||0)+r.n);
      const t=Date.parse(r.t),prev=last.get(r.facts.pages);
      // Only the final flush on close may follow within the hour.
      if(prev!==undefined&&t-prev<3600000)assert.equal(t,now);
      last.set(r.facts.pages,t);
    }
    assert.deepEqual(got,want);
  }),{numRuns:300});
});

test('switch evidence writer | TESTED | the file is capped: when the next line would pass the cap it becomes the one previous file (replaced each time) and a new file starts',async()=>{
  const dir=await tempDir();
  try{
    const j=new SwitchEvidenceJournal({dir,maxBytes:1000});
    for(let i=0;i<60;i++)j.record('keep_person_tabs',{site:'review',pages:i,person_pages:i});
    await j.close();
    const files=(await readdir(dir)).sort();
    assert.deepEqual(files,[SWITCH_EVIDENCE_FILE,SWITCH_EVIDENCE_PREVIOUS].sort());
    for(const f of files)assert.ok((await stat(path.join(dir,f))).size<=1000,f);
    const cur=await lines(path.join(dir,SWITCH_EVIDENCE_FILE)),prev=await lines(path.join(dir,SWITCH_EVIDENCE_PREVIOUS));
    // The newest lines are kept, in order, and the previous file holds the lines just before them.
    assert.equal(cur.at(-1).facts.pages,59);
    assert.equal(prev.at(-1).facts.pages+1,cur[0].facts.pages);
    assert.ok(cur.length+prev.length<60);
  }finally{await rm(dir,{recursive:true,force:true});}
  assert.equal(SWITCH_EVIDENCE_MAX_BYTES,512*1024);
});
test('switch evidence writer | TESTED | a failing disk never reaches the caller: record returns at once, nothing throws or rejects, and later lines still go out',async()=>{
  for(const fail of ['stat','rename','append','append-sync']){
    const fs=memFs({fail}),j=new SwitchEvidenceJournal({dir:'dir',fs,maxBytes:fail==='rename'?1:SWITCH_EVIDENCE_MAX_BYTES});
    for(let i=0;i<5;i++)assert.equal(j.record('keep_person_tabs',{pages:i}),undefined,fail);
    await j.writes;await j.flush();await j.close();
    assert.ok(fs.calls.length>0,fail);
  }
  // One failed append loses that line only.
  const fs=memFs({fail:'append'}),j=new SwitchEvidenceJournal({dir:'dir',fs});
  j.record('keep_person_tabs',{pages:1});await j.writes;
  const ok=memFs();fs.appendFile=(f,text)=>ok.appendFile(f,text);fs.stat=f=>ok.stat(f);
  j.record('keep_person_tabs',{pages:2});await j.close();
  assert.deepEqual(ok.read(FILE).map(r=>r.facts.pages),[2]);
  // The process-wide entry point with an unwritable folder.
  const stop=configureSwitchEvidence({dir:path.join(tmpdir(),'pcnx-switch-evidence-missing','a','b'),enabled:true});
  try{assert.equal(recordSwitchEvidence('keep_person_tabs',{pages:1}),undefined);await flushSwitchEvidence();}finally{await stop();}
  // A clock that throws, a facts object that throws: still nothing reaches the caller.
  const stop2=configureSwitchEvidence({dir:'dir',enabled:true,fs:memFs(),clock:()=>{throw new Error('clock');}});
  try{assert.equal(recordSwitchEvidence('keep_person_tabs',{pages:1}),undefined);assert.equal(recordSwitchEvidence('keep_person_tabs',new Proxy({},{ownKeys(){throw new Error('x');},getOwnPropertyDescriptor(){throw new Error('x');}})),undefined);}finally{await stop2();}
});
test('switch evidence config | TESTED | switch_evidence is on when absent or true; false and every other value is off: no record, no file',async()=>{
  for(const v of [undefined,true])assert.equal(switchEvidenceSetting(v),true);
  for(const v of [false,'true',1,0,null,'yes',{},[]])assert.equal(switchEvidenceSetting(v),false,String(v));
  const dir=await tempDir();
  try{
    for(const v of [false,'true',1,null,'yes']){
      const stop=configureSwitchEvidence({dir,enabled:v});
      assert.equal(switchEvidenceOn(),false);recordSwitchEvidence('keep_person_tabs',{pages:1});await flushSwitchEvidence();await stop();
    }
    assert.deepEqual(await readdir(dir),[]);
    // Unconfigured: off.
    assert.equal(switchEvidenceOn(),false);
    const stop=configureSwitchEvidence({dir});
    assert.equal(switchEvidenceOn(),true);recordSwitchEvidence('keep_person_tabs',{pages:1});await stop();
    assert.equal(switchEvidenceOn(),false);
    assert.deepEqual((await lines(path.join(dir,SWITCH_EVIDENCE_FILE))).map(r=>[r.kind,r.n,r.facts]),[['keep_person_tabs',1,{pages:1}]]);
    // A second configuration replaces the first; the first one's close does not switch the second off.
    const a=configureSwitchEvidence({dir}),b=configureSwitchEvidence({dir});await a();assert.equal(switchEvidenceOn(),true);await b();assert.equal(switchEvidenceOn(),false);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('summarizeSwitchEvidence | TESTED | totals per kind and per distinct facts, tolerant of bad lines, echoing nothing outside the schema',()=>{
  const L=[
    JSON.stringify({t:'2026-12-05T10:00:00.000Z',v:'0.19.0',kind:'keep_person_tabs',n:1,facts:{site:'review',pages:1}}),
    JSON.stringify({t:'2026-12-05T11:00:00.000Z',v:'0.19.0',kind:'keep_person_tabs',n:6,facts:{site:'review',pages:1}}),
    JSON.stringify({t:'2026-12-05T09:00:00.000Z',v:'0.19.0',kind:'keep_person_tabs',n:2,facts:{site:'review',pages:2,secret:'LAST, FIRST'}}),
    JSON.stringify({t:'2026-12-05T09:30:00.000Z',v:'C:\\x',kind:'signin_host',n:3,facts:{effect:'popup_cleanup',host_class:'other',today:'leave_open'}}),
    '{not json','','   ',JSON.stringify({kind:'nope',n:1,facts:{}}),JSON.stringify({kind:'keep_person_tabs',n:0,facts:{}}),JSON.stringify({kind:'keep_person_tabs',n:'2',facts:{}}),JSON.stringify([1]),'null',42
  ];
  const s=summarizeSwitchEvidence(L);
  assert.equal(s.lines,10);assert.equal(s.records,4);assert.equal(s.bad,6);
  assert.deepEqual(s.versions,{'0.19.0':9,other:3});
  assert.deepEqual(s.kinds.keep_person_tabs,{records:3,n:9,first:'2026-12-05T09:00:00.000Z',last:'2026-12-05T11:00:00.000Z',distinct:[{facts:{site:'review',pages:1},records:2,n:7},{facts:{site:'review',pages:2},records:1,n:2}]});
  assert.deepEqual(s.kinds.signin_host.distinct,[{facts:{effect:'popup_cleanup',host_class:'other',today:'leave_open'},records:1,n:3}]);
  assert.ok(!JSON.stringify(s).includes('LAST'));assert.ok(!JSON.stringify(s).includes('C:'));
  assert.deepEqual(summarizeSwitchEvidence('not an array'),{lines:0,records:0,bad:0,versions:{},kinds:{}});
  // Property: never throws on arbitrary input.
  fc.assert(fc.property(fc.array(fc.oneof(fc.string(),fc.json(),fc.anything())),a=>{summarizeSwitchEvidence(a);}),{numRuns:500});
});

test('switch evidence facts | TESTED | the stricter verdicts: Home with every switch on, the proof with every switch on, and the careful cancel',()=>{
  assert.deepEqual(homeClassifyFacts({home_clean:true,seen:{typed_text:0,save_control:0,frame:0},blocking:[]}),{typed_text:0,save_control:0,frame:0,read:'ok',today:'home_clean',stricter:'home_clean'});
  assert.deepEqual(homeClassifyFacts({home_clean:true,seen:{typed_text:0,save_control:0,frame:2},blocking:[]}),{typed_text:0,save_control:0,frame:2,read:'ok',today:'home_clean',stricter:'unknown'});
  assert.deepEqual(homeClassifyFacts({home_clean:true,seen:null,blocking:[]}),{read:'unreadable',today:'home_clean',stricter:'unknown'});
  assert.deepEqual(homeClassifyFacts({home_clean:false,seen:{typed_text:0,save_control:0,frame:0},blocking:['typed_text']}).stricter,'unknown');
  assert.deepEqual(homeTeardownFacts({typed_text:0,save_control:0,frame:0},'ok','verified'),{typed_text:0,save_control:0,frame:0,read:'ok',today:'verified',stricter:'verified'});
  assert.deepEqual(homeTeardownFacts({typed_text:1,save_control:0,frame:0},'ok','verified').stricter,'home_content');
  assert.deepEqual(homeTeardownFacts({typed_text:1,save_control:0,frame:0},'ok','authentication').stricter,'home_content');
  assert.deepEqual(homeTeardownFacts(null,'unreadable','verified'),{read:'unreadable',today:'verified',stricter:'home_content'});
  assert.deepEqual(homeTeardownFacts(null,'closed','verified'),{read:'closed',today:'verified'});
  const fence={home:true,logout:true,divine:true,clear:true};
  assert.deepEqual(carefulCancelFacts({pages:1,onePage:true,urlHome:true,fence,read:'ok',inTime:true}),{pages:1,one_page:true,url_home:true,read:'ok',fence_home:true,fence_logout:true,fence_divine:true,fence_clear:true,in_time:true,would_abort:true});
  assert.equal(carefulCancelFacts({pages:1,onePage:true,urlHome:true,fence:{...fence,clear:false},read:'ok',inTime:true}).would_abort,false);
  assert.equal(carefulCancelFacts({pages:1,onePage:true,urlHome:true,fence,read:'late',inTime:false}).would_abort,false);
  assert.deepEqual(carefulCancelFacts({pages:2,onePage:false,urlHome:true,read:'skipped'}),{pages:2,one_page:false,url_home:true,read:'skipped',would_abort:false});
  assert.equal('would_abort' in carefulCancelFacts({pages:1,onePage:true,urlHome:true,read:'closed'}),false);
  assert.equal(carefulCancelFacts({pages:1,onePage:true,urlHome:true,read:'unreadable'}).would_abort,false);
});

test('switch evidence | server | TESTED | the service starts the journal in its private directory (beside auto-reconnect.jsonl), with config.json switch_evidence absent it is on, and orderly close flushes it and turns it off',async()=>{
  const {createTestServer}=await import('./test-vault.mjs');
  const root=await tempDir();
  try{
    const app=await createTestServer({port:0,stateDir:path.join(root,'state'),downloads:path.join(root,'downloads'),runner:{status:async()=>({state:'ready'}),close:async()=>{}},alertWebhook:'',browserWorkers:1});
    let closed=false;
    try{
      assert.equal(switchEvidenceOn(),true);
      recordSwitchEvidence('keep_person_tabs',{site:'review',pages:1});recordSwitchEvidence('keep_person_tabs',{site:'review',pages:1});
      await app.close();closed=true;
      assert.equal(switchEvidenceOn(),false);
      const priv=path.join(root,'state','private');
      assert.ok((await readdir(priv)).includes('auto-reconnect.jsonl'));
      assert.deepEqual((await lines(path.join(priv,SWITCH_EVIDENCE_FILE))).map(r=>[r.kind,r.n,r.facts]),[['keep_person_tabs',1,{site:'review',pages:1}],['keep_person_tabs',1,{site:'review',pages:1}]]);
    }finally{if(!closed)await app.close().catch(()=>{});}
  }finally{await rm(root,{recursive:true,force:true}).catch(()=>{});}
});
