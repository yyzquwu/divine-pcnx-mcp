// Bug property for Home-blocker evidence in the harmless-close classifier and the retained-window Home proof
// (B-HIST-016). The REAL pageKind / autoClose run on fake pages whose in-page probe answer is chosen by the test; the
// REAL Runner.workerTeardownHome runs on prop-workers-support's ProbeWorld. A real-Chrome reproduction is in
// prop-workers-browser.test.mjs. Synthetic only.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {pageKind,autoClose} from './harmless-close.mjs';
import {origin} from './report.mjs';
import {makePool,patchProbes,retain,personHome,HOME} from './prop-workers-support.mjs';

let restore;
before(()=>{restore=patchProbes({realTeardown:true});});
after(()=>restore?.());

// The value-free probe answer of a clean Home (harmless-close.mjs:20-45), plus the blockers under test.
const HOME_PROBE={secret:0,login:false,dialogs:0,submits:[],discard:false,logout:true,divine:true,editable_values:0,savers:false};
const page=({url,probe,blank=true})=>{const p={closed:false,isClosed:()=>p.closed,url:()=>url,evaluate:async fn=>fn.name==='probe'?{...probe,hash:new URL(url).hash}:blank,opener:async()=>null,
  getByRole:()=>({count:async()=>0,inputValue:async()=>''}),locator:()=>({count:async()=>0,evaluateAll:async()=>false})};return p;};
// A document job's worker: its anchor at Home (with the given probe) and a blank popup the connector created.
function worker(probe){
  const anchor=page({url:HOME,probe}),popup=page({url:'about:blank'});let closes=0;
  const ctx={pages:()=>[anchor,popup].filter(p=>!p.closed)};
  const r={ctx,page:anchor,ownedPages:new Set([anchor,popup]),createdPages:new Set([popup]),
    close:async({context})=>{assert.equal(context,ctx);closes++;anchor.closed=popup.closed=true;r.ctx=null;r.page=null;}};
  return {r,anchor,closes:()=>closes};
}
const JOB={filters:{report:'patient-documents',action:'index',patid:'000999'}};
const blocker=fc.record({editable_values:fc.integer({min:0,max:3}),savers:fc.boolean()}).filter(b=>b.editable_values>0||b.savers);

test('B-HIST-016 | OPEN DEFECT | a Home page holding a value a person entered or a save-type control is never clean Home, so a window showing it is never auto-closed',{todo:'DEFECT-WORKERS-07'},async()=>{
  await fc.assert(fc.asyncProperty(blocker,async b=>{
    const probe={...HOME_PROBE,...b};
    assert.notEqual(await pageKind(page({url:HOME,probe}),{anchor:true,job:JOB}),'home_clean',JSON.stringify(b));
    const w=worker(probe);
    const res=await autoClose(w.r,{job:JOB,owner:{reportReviewResolved:async()=>true}});
    assert.equal(res.closed,false,JSON.stringify(b));assert.equal(w.closes(),0);
  }),{examples:[[{editable_values:1,savers:false}]]});
});
test('DEFECT-WORKERS-07 pin | current behaviour: pageKind ignores entered values and save-type controls on Home, so a window whose Home holds typed text plus a blank popup is auto-closed',async()=>{
  for(const b of [{editable_values:1,savers:false},{editable_values:0,savers:true}]){
    const probe={...HOME_PROBE,...b};
    assert.equal(await pageKind(page({url:HOME,probe}),{anchor:true,job:JOB}),'home_clean');
    const w=worker(probe);
    const res=await autoClose(w.r,{job:JOB,owner:{reportReviewResolved:async()=>true}});
    assert.deepEqual(res,{closed:true,verified:true,rule:'blank_popup'});assert.equal(w.closes(),1);
  }
});
test('DEFECT-WORKERS-07 pin | current behaviour: the retained-window Home proof (real workerTeardownHome + final fence) never looks at entered values, frames or editable regions, so a window at Home with typed text is closed by out-resolution',async()=>{
  const {world,w}=makePool({limit:2});
  const {key,r}=await retain(w,'h');personHome(r);r.page.typed=true;
  w.markOut(key,{since:new Date().toISOString()});
  assert.equal(await w.resolveOuts(),1);assert.equal(w.held.has(key),false);
  // Every selector the real proof read (the fence's in-page check reads dialogs, Process ids, Logout, Discard, banner).
  const read=[...world.selectors];
  assert.ok(read.length>=3,JSON.stringify(read));
  for(const s of read)assert.ok(!/contenteditable|textarea|iframe|frame|input:not|\binput\b(?!\[type="password"\]|\[autocomplete)/.test(s.replace(/input\[type="password"\]|input\[autocomplete="one-time-code"\]/g,'')),s);
});
