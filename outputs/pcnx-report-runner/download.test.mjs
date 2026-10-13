import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchDownload } from './download.mjs';

test('export downloads from a new page are captured and listeners cleaned up',async()=>{
  const ctx=new EventEmitter(),viewer=new EventEmitter(),popup=new EventEmitter();ctx.pages=()=>[viewer];
  const w=watchDownload(ctx,1000),dl={name:'fictional.csv'};ctx.emit('page',popup);popup.emit('download',dl);
  assert.equal(await w.promise,dl);assert.equal(ctx.listenerCount('page'),0);assert.equal(viewer.listenerCount('download'),0);assert.equal(popup.listenerCount('download'),0);
});
test('missing downloads time out with sanitized diagnostics and no request URLs',async()=>{
  const ctx=new EventEmitter();ctx.pages=()=>[];const w=watchDownload(ctx,10);
  ctx.emit('requestfailed',{failure:()=>({errorText:'net::ERR_BLOCKED_BY_CLIENT https://example.com/private-token'})});
  await assert.rejects(w.promise,e=>e.name==='TimeoutError'&&JSON.stringify(e.download_diagnostics)==='[{"failure":"net::ERR_BLOCKED_BY_CLIENT"}]');
  assert.equal(ctx.listenerCount('page'),0);
});

test('report download ownership excludes unrelated pages and follows only its viewer popup chain',async()=>{
 const ctx=new EventEmitter(),viewer=new EventEmitter(),child=new EventEmitter(),nested=new EventEmitter(),unrelated=new EventEmitter();ctx.pages=()=>[viewer,unrelated];
 const w=watchDownload(ctx,1000,viewer),expected={name:'owned.csv'};
 ctx.emit('page',unrelated);unrelated.emit('download',{name:'unrelated.csv'});viewer.emit('popup',child);child.emit('popup',nested);nested.emit('download',expected);
 assert.equal(await w.promise,expected);for(const p of [viewer,child,nested,unrelated]){assert.equal(p.listenerCount('download'),0);assert.equal(p.listenerCount('popup'),0);}assert.equal(ctx.listenerCount('page'),0);
});
