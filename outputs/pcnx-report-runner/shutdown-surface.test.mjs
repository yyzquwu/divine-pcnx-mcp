import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Runner,origin} from './report.mjs';

function fakePage({url=`${origin}/#/home`,closed=false,submit=0,dialog=0,authInput=0,late=false}={}){
  return {context:()=>shadowFreeContext,isClosed:()=>closed,url:()=>url,
    locator:sel=>({count:async()=>Number(!!(sel.includes('nxSubmit')&&submit||sel.includes('dialog')&&dialog||sel.includes('autocomplete')&&authInput)),innerText:async()=>'AVPM | DIVI | Synthetic'}),
    getByRole:(_,{name})=>({isVisible:async()=>name==='Logout'}),
    evaluate:async(_,args)=>({home:url===args.href,logout:true,divine:true,clear:!submit&&!dialog&&!authInput&&!late})};
}

// Runner whose status() reports a fixed session surface; no Chrome, no vault, no network.
function runnerWith({page=null,pages=null,surface={at_home:true,discard_visible:false},busy=false,browser=true}={}){
  const r=new Runner('unused');
  Object.assign(r,{busy,browser:browser?{}:null,page,ctx:page?{pages:()=>pages??[page]}:null});
  r.status=async()=>({session_surface:surface});
  return r;
}

test('nothing launched is the only state that is safe without a page',async()=>{
  assert.deepEqual(await new Runner('unused').shutdownSurface(),{safe:true,reason:'not_launched'});
});

test('a busy runner, a launched browser without a usable page, and a closed page are all unverifiable',async()=>{
  assert.deepEqual(await runnerWith({busy:true,page:fakePage()}).shutdownSurface(),{safe:false,reason:'browser_busy'});
  assert.deepEqual(await runnerWith({page:null,browser:true}).shutdownSurface(),{safe:false,reason:'surface_unknown'});
  assert.deepEqual(await runnerWith({page:fakePage({closed:true})}).shutdownSurface(),{safe:false,reason:'surface_unknown'});
});

test('any other owned page in the context makes the surface unverifiable',async()=>{
  const page=fakePage(),other=fakePage({url:`${origin}/#/form/census`});
  assert.deepEqual(await runnerWith({page,pages:[page,other]}).shutdownSurface(),{safe:false,reason:'extra_pages_open'});
  const closedOther=fakePage({closed:true});
  assert.deepEqual(await runnerWith({page,pages:[page,closedOther]}).shutdownSurface(),{safe:true,reason:'home'});
});

test('a page that is not at verified Home, or shows a discard control, a submit control or a dialog, is not safe to close',async()=>{
  assert.deepEqual(await runnerWith({page:fakePage(),surface:{at_home:false,discard_visible:false}}).shutdownSurface(),{safe:false,reason:'not_at_home'});
  assert.deepEqual(await runnerWith({page:fakePage(),surface:{at_home:true,discard_visible:true}}).shutdownSurface(),{safe:false,reason:'form_open'});
  assert.deepEqual(await runnerWith({page:fakePage({submit:1})}).shutdownSurface(),{safe:false,reason:'form_open'});
  assert.deepEqual(await runnerWith({page:fakePage({dialog:1})}).shutdownSurface(),{safe:false,reason:'dialog_open'});
  assert.deepEqual(await runnerWith({page:fakePage({authInput:1})}).shutdownSurface(),{safe:false,reason:'auth_input_open'});
  assert.deepEqual(await runnerWith({page:fakePage({late:true})}).shutdownSurface(),{safe:false,reason:'surface_unknown'});
});

test('a verified Home surface with no form, dialog or extra page is safe',async()=>{
  assert.deepEqual(await runnerWith({page:fakePage()}).shutdownSurface(),{safe:true,reason:'home'});
});

test('the verdict never closes, discards or clicks anything',async()=>{
  let actions=0;const touch=()=>{actions++;return Promise.resolve();};
  const page={...fakePage(),click:touch,close:touch,goto:touch,reload:touch,getByRole:()=>({click:touch,count:async()=>0,isVisible:async()=>false})};
  const r=runnerWith({page});r.close=touch;
  await r.shutdownSurface();
  assert.equal(actions,0);
});
