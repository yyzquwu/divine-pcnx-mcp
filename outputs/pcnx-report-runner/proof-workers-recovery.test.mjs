// Recovery and teardown of retained worker windows: the REAL BrowserWorkers pool, explored on the fake world.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {patchRunnerProbes,OUTCOMES,run} from './proof-workers-support.mjs';

const restore=patchRunnerProbes();
after(restore);

// Same domain, depth 3, and in every state with no lease running: (closed) the person closes every retained window and
// resolveClosed() releases all of them; (home) the person returns every window to Home and reviewResolved() releases all
// of them; (outs) every window marked out and at Home rejoins the pool through resolveOuts(); (teardown) close() closes
// every pool context, never the main session, and clears the bookkeeping.
test('INV-WORKERS-06 INV-WORKERS-07 INV-WORKERS-08 | PROVED-BOUNDED | every set-aside window whose page was created can be released when the person closes it or returns it to Home, and teardown closes every pool context and nothing else (all sequences to depth 3)',async()=>{
  const res=await run({outcomes:OUTCOMES,maxDepth:Number(process.env.PCNX_PROOF_WORKERS_DEPTH)||3,checkRecovery:true});
  assert.equal(res.counterexample,null,JSON.stringify(res.counterexample));
  assert.equal(res.complete,true);
  console.log(`[INV-WORKERS-06..08] states ${res.states}, transitions ${res.transitions}, depth ${res.depth}`);
});

