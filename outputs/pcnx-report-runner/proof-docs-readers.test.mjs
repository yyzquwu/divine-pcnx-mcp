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


// INV-DOCS-26. Domain (complete): saved identity patid {000999, 555} x saved name {DOE, JOHN; JOHN DOE;
// ROE, JANE} x requested patid {none, 999 (unpadded), 555} x requested expected_name {none, DOE, JOHN; ROE, JANE} x
// completion identity {null, as saved, 555/ROE, JANE} = 162 snapshots, each read by the three
// readers of a saved index.
test('INV-DOCS-26 | PROVED-EXHAUSTIVE | a saved index is served by every reader only when its saved identity agrees with the requested chart number, expected name and completion identity',async t=>{
  const w=await workspace(t);let n=0;
  for(const [sp,sn,fp,fe,ri] of product(['000999','555'],['DOE, JOHN','JOHN DOE','ROE, JANE'],[undefined,'999','555'],[undefined,'DOE, JOHN','ROE, JANE'],['null','saved','beta'])){
    const identity={...ALPHA,patid:sp,name:sn},resultIdentity=ri==='null'?null:ri==='saved'?identity:ri==='alpha'?{patid:'999',name:'DOE, JOHN'}:{patid:'555',name:'ROE, JANE'};
    const id=randomUUID(),x=await seedIndex(w,{id,identity,resultIdentity,filters:{...(fp?{patid:fp}:{}),...(fe?{expected_name:fe}:{}),...(fp?{}:{query:'synthetic name'})}});
    const agrees=(!fp||canon(fp)===canon(sp))&&(!fe||nameKey(fe)===nameKey(sn))&&(!resultIdentity||canon(resultIdentity.patid)===canon(sp)&&nameKey(resultIdentity.name)===nameKey(sn));
    for(const [name,read] of Object.entries(readers(w,x.id,x.id+':1'))){const r=await codeOf(read());assert.equal(r,agrees?'ok':'IDENTITY_MISMATCH',`${name} ${sp} ${sn} ${fp} ${fe} ${ri}`);}
    n++;
  }
  assert.equal(n,162);
});

// INV-DOCS-27: a name-only request is also rechecked against the saved identity. It is not: readers recheck
// filters.patid and filters.expected_name but never filters.query (document-store.mjs:67-68,
// document-detail.mjs:37-38, document-coverage.mjs:49-50).
async function queryFixture(t){const w=await workspace(t),id=randomUUID(),x=await seedIndex(w,{id,identity:BETA,filters:{query:'DOE, JOHN'}});return {w,x};}
test('INV-DOCS-27 | COUNTEREXAMPLE | a snapshot requested by name is never served under a patient whose name differs from the request',{todo:'DEFECT-DOCS-06'},async t=>{
  const {w,x}=await queryFixture(t);for(const read of Object.values(readers(w,x.id,x.id+':1')))assert.equal(await codeOf(read()),'IDENTITY_MISMATCH');
});
test('INV-DOCS-27 pin | current behaviour: a ROE, JANE index recorded for the query DOE, JOHN is served by every reader',async t=>{
  const {w,x}=await queryFixture(t);for(const read of Object.values(readers(w,x.id,x.id+':1')))assert.equal(await codeOf(read()),'ok');
});
