// Invariant proofs, docs area, part 2b: patient identity of saved evidence across the three index readers
// (readDocuments, resolveDocument, documentCoverage).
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
import {documentFile,readDocuments,queryNameMatches} from './document-store.mjs';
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


// INV-DOCS-26. Domain (complete): saved identity patid {000999, 555} x saved name {DOE, JOHN; JOHN DOE;
// ROE, JANE} x requested patid {none, 999 (unpadded), 555} x requested expected_name {none, DOE, JOHN; ROE, JANE} x
// completion identity {null, as saved, 555/ROE, JANE} = 162 snapshots, each read by the three
// readers of a saved index. A request with no patid is the name-only request DOE, JOHN (DEFECT-DOCS-06, fixed Dec 3 2026: the
// readers now recheck it too; until then the query was an arbitrary placeholder that no capture could have saved).
test('INV-DOCS-26 | PROVED-EXHAUSTIVE | a saved index is served by every reader only when its saved identity agrees with the requested chart number or name, expected name and completion identity',async t=>{
  const w=await workspace(t);let n=0;
  for(const [sp,sn,fp,fe,ri] of product(['000999','555'],['DOE, JOHN','JOHN DOE','ROE, JANE'],[undefined,'999','555'],[undefined,'DOE, JOHN','ROE, JANE'],['null','saved','beta'])){
    const identity={...ALPHA,patid:sp,name:sn},resultIdentity=ri==='null'?null:ri==='saved'?identity:ri==='alpha'?{patid:'999',name:'DOE, JOHN'}:{patid:'555',name:'ROE, JANE'};
    const id=randomUUID(),x=await seedIndex(w,{id,identity,resultIdentity,filters:{...(fp?{patid:fp}:{}),...(fe?{expected_name:fe}:{}),...(fp?{}:{query:'DOE, JOHN'})}});
    const agrees=(!fp||canon(fp)===canon(sp))&&(fp||nameKey('DOE, JOHN')===nameKey(sn))&&(!fe||nameKey(fe)===nameKey(sn))&&(!resultIdentity||canon(resultIdentity.patid)===canon(sp)&&nameKey(resultIdentity.name)===nameKey(sn));
    for(const [name,read] of Object.entries(readers(w,x.id,x.id+':1'))){const r=await codeOf(read());assert.equal(r,agrees?'ok':'IDENTITY_MISMATCH',`${name} ${sp} ${sn} ${fp} ${fe} ${ri}`);}
    n++;
  }
  assert.equal(n,162);
});

// INV-DOCS-27: a name-only request is also rechecked against the saved identity. Until Dec 3 2026 readers rechecked filters.patid
// and filters.expected_name but never filters.query (DEFECT-DOCS-06; document-store.mjs, document-detail.mjs,
// document-coverage.mjs). All three now call queryNameMatches (document-store.mjs) and refuse with the error they use for a
// patid or expected_name mismatch.
async function queryFixture(t){const w=await workspace(t),id=randomUUID(),x=await seedIndex(w,{id,identity:BETA,filters:{query:'DOE, JOHN'}});return {w,x};}
test('INV-DOCS-27 DEFECT-DOCS-06 | TESTED, fixed Dec 3 2026 | a snapshot requested by name is never served under a patient whose name differs from the request',async t=>{
  const {w,x}=await queryFixture(t);for(const read of Object.values(readers(w,x.id,x.id+':1')))assert.equal(await codeOf(read()),'IDENTITY_MISMATCH');
  for(const [q,name,want] of [['DOE, JOHN','DOE, JOHN',true],['john doe','DOE, JOHN',true],['DOE,JOHN','JOHN DOE',true],['DOE, JOHN','ROE, JANE',false],['DOE, JOHN','DOE, JOHN JR',false],['DOE, JANE','DOE, JOHN',false],['','DOE, JOHN',false],['  ','DOE, JOHN',false],[undefined,'DOE, JOHN',false],['DOE, JOHN',undefined,true]])
    assert.equal(queryNameMatches(q,name===undefined?{patid:'999'}:{patid:'999',name}),want,JSON.stringify([q,name]));
  // Only a saved name that differs is a contradiction; a saved identity without a name is left to the other checks.
  assert.equal(queryNameMatches('DOE, JOHN',null),true);assert.equal(queryNameMatches('DOE, JOHN',{patid:'999',name:7}),false);
});
test('INV-DOCS-27 pin | DEFECT-DOCS-06 fixed Dec 3 2026: a ROE, JANE index recorded for the query DOE, JOHN is refused by every reader',async t=>{
  const {w,x}=await queryFixture(t);for(const read of Object.values(readers(w,x.id,x.id+':1')))assert.equal(await codeOf(read()),'IDENTITY_MISMATCH');
});
// Guard for the DEFECT-DOCS-06 fix: every request by chart number (with or without an expected name), and every name-only
// request whose saved name has the same name key (any case, comma spacing, name order, extra spaces), is served by all three
// readers exactly as before: the decision of the pre-fix readers, which is the INV-DOCS-26 rule without the query.
const GUARD_NAMES=['DOE, JOHN','JOHN DOE','Doe, John','DOE,JOHN','  doe ,  john ','ROE, JANE','DE LA CRUZ, ANA MARIA',"O'BRIEN, JO ANN",'ST. JOHN, MARY JR','MÜLLER, ANA'];
const spell=(n,i)=>{const [l,f]=n.includes(',')?n.split(',').map(s=>s.trim()):[n.split(/\s+/).slice(1).join(' '),n.split(/\s+/)[0]];return [n,n.toLowerCase(),`${f} ${l}`,`${l},${f}`,`${l} ,  ${f}`,n.toUpperCase()][i%6];};
test('INV-DOCS-27 DEFECT-DOCS-06 | guard: a request by chart number, or a name-only request whose saved name has the same key, is served by every reader exactly as before the fix',async t=>{
  const w=await workspace(t);let n=0;
  await fc.assert(fc.asyncProperty(fc.constantFrom(...GUARD_NAMES),fc.nat(5),fc.constantFrom('patid','patid_expected','query'),fc.constantFrom('000999','999','555'),fc.constantFrom(...GUARD_NAMES),async(saved,i,kind,fp,other)=>{
    const identity={...ALPHA,name:saved},expected=kind==='patid_expected'?other:undefined,filters=kind==='query'?{query:spell(saved,i)}:{patid:fp,...(expected?{expected_name:expected}:{})};
    if(kind==='query'&&nameKey(filters.query)!==nameKey(saved))return; // a JR name reordered moves the suffix: another key
    const x=await seedIndex(w,{id:randomUUID(),identity,filters});
    const before=(kind==='query'||canon(fp)===canon(identity.patid))&&(!expected||nameKey(expected)===nameKey(saved))?'ok':'IDENTITY_MISMATCH';
    for(const [name,read] of Object.entries(readers(w,x.id,x.id+':1')))assert.equal(await codeOf(read()),before,`${name} ${JSON.stringify(filters)} ${saved}`);
    n++;
  }),{numRuns:Math.min(RUNS,120)});
  assert.ok(n>0);
});
