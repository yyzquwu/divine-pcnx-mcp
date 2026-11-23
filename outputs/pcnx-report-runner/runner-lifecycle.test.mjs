import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Runner} from './report.mjs';
test('closing an older browser cannot erase a replacement session',async()=>{
 const r=new Runner('unused');let release;r.browser={close:()=>new Promise(ok=>{release=ok;})};r.ctx={old:true};r.page={old:true};const closing=r.close(),next={close:async()=>{}};r.browser=next;r.ctx={new:true};r.page={new:true};release();await closing;assert.equal(r.browser,next);assert.deepEqual(r.ctx,{new:true});assert.deepEqual(r.page,{new:true});await r.close();assert.equal(r.browser,null);assert.equal(r.ctx,null);assert.equal(r.page,null);
});
