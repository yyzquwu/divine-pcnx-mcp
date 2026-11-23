import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {Runner,HOME_URL,origin} from './report.mjs';
import {autoClose} from './harmless-close.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';

const shell='<button>Logout</button><p>AVPM | DIVI | Synthetic</p>';
const field='<input autocomplete="one-time-code" aria-label="Synthetic verification code">';
const doc=body=>`<!doctype html><html><body>${body}</body></html>`;

test('closed author roots preserve synthetic Home, attended proof, and worker closes',{timeout:20000},async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,args:['--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const ctx=await browser.newContext({serviceWorkers:'block'}),page=await ctx.newPage();
  let body=shell;
  await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:doc(body)}));
  const navigate=async content=>{body=shell+content;if(page.url()===HOME_URL)await page.reload();else await page.goto(HOME_URL);};
  const r=Object.assign(new Runner('unused'),{ctx,page,browser});

  await navigate('<div><template shadowrootmode="open"><span>Read only</span></template></div><input>');
  assert.equal(await opaqueShadowClear(page),true);
  assert.equal(await r.reportReviewResolved(),true);
  const clean=await r.attendedHomeProof({liveAuth:true});
  assert.ok(clean);assert.equal(await clean.refresh(),true);await clean.dispose();

  for(const tag of ['div','synthetic-host']){
    for(const mode of ['imperative','declarative']){
      const root=mode==='declarative'?`<template shadowrootmode="closed">${field}</template>`:'';
      await navigate(`<${tag} id="host">${root}</${tag}>`);
      if(mode==='imperative')await page.evaluate(html=>document.querySelector('#host').attachShadow({mode:'closed'}).setHTMLUnsafe(html),field);
      assert.equal(await page.locator('#host').evaluate(el=>el.shadowRoot===null),true);
      assert.equal(await page.locator('input').count(),0);
      assert.equal(await opaqueShadowClear(page),false,`${tag} ${mode}`);
      assert.equal(await r.reportReviewResolved(),false);
      assert.equal(await r.workerTeardownHome(),false);
      assert.equal(await r.attendedHomeProof({liveAuth:true}),null);
    }
  }

  await navigate('<div id="host"></div><script>window.cachedAttach=Element.prototype.attachShadow</script>');
  const watched=await r.attendedHomeProof({liveAuth:true});assert.ok(watched);
  await page.evaluate(()=>window.cachedAttach.call(document.querySelector('#host'),{mode:'closed'}));
  assert.equal(await watched.refresh(),false);
  assert.equal(watched.valid(),false);
  await watched.dispose();

  await navigate('');
  const task=await ctx.newPage(),job={filters:{report:'patient-documents',action:'lookup'}};
  body='<div id="host"></div>';
  await task.goto(origin+'/#/docking/view/chart');
  let attempts=0;
  Object.assign(r,{ownedPages:new Set([page,task]),createdPages:new Set([task]),close:async()=>{attempts++;}});
  const pages=ctx.pages();
  // A new closed root appears after the first classification but before the second.
  let checks=0;
  const opener=task.opener.bind(task);
  task.opener=async()=>{
    const original=await opener();
    if(++checks===1)await task.evaluate(()=>document.querySelector('#host').attachShadow({mode:'closed'}));
    return original;
  };
  const result=await autoClose(r,{job});
  assert.deepEqual(result,{closed:false,reason:'changed'});
  assert.equal(checks,1);
  assert.equal(attempts,0);assert.deepEqual(ctx.pages(),pages);assert.equal(task.isClosed(),false);
  await task.close();

  await navigate('');
  const worker=Object.assign(new Runner('unused'),{ctx,page,preserveTaskReview:true,background:async()=>{},
    bootstrapTaskSession:async()=>({ready:true,popups:[]})});
  const normal=await worker.acquireTaskPage();
  await normal.release();
  assert.equal(normal.page.isClosed(),true);
  const held=await worker.acquireTaskPage();
  await held.page.evaluate(html=>document.body.setHTMLUnsafe(`<button>Logout</button><p>AVPM | DIVI | Synthetic</p><div><template shadowrootmode="closed">${html}</template></div>`),field);
  assert.equal(await opaqueShadowClear(held.page),false);
  await assert.rejects(held.release(),{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(held.page.isClosed(),false);
  assert.equal(worker.taskReviewOrigin.taskPage,held.page);
});

test('an unavailable native probe cannot authorize Home or close',async()=>{
  const page={isClosed:()=>false,url:()=>HOME_URL,context:()=>({})};
  assert.equal(await opaqueShadowClear(page),false);
});
