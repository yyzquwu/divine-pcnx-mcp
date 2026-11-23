import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Runner,origin,DIALOG_SELECTOR} from './report.mjs';

// Real handoff logic, synthetic pages only: no browser, sockets, credentials or private state.
for(const mode of ['clean','before','source_launch','target_bootstrap','source_target_auth','target_extra_page','source_discard'])test(`background handoff preserves review surfaces: ${mode}`,async()=>{
  const st={dialog:mode==='before',discard:false,closed:false},ns={dialog:false,discard:false,closed:false},events=[];
  let extra=false;
  const page=(s,target=false)=>({context:()=>shadowFreeContext,isClosed:()=>s.closed,url:()=>origin+'/#/home',
    getByRole:(_,{name}={})=>({isVisible:async()=>name==='Logout'||name==='Discard'&&s.discard}),
    locator:sel=>({count:async()=>sel.includes(DIALOG_SELECTOR)&&s.dialog?1:0,innerText:async()=>{if(target&&mode==='source_target_auth')st.dialog=true;return 'AVPM | DIVI | Synthetic';},first:()=>({innerText:async()=>'Review this session'})}),
    evaluate:async(_,args)=>args?.href?{home:true,logout:true,divine:true,clear:!s.dialog&&!s.discard}:{origin,entries:[]},goto:async()=>{},on(){},off(){}});
  const p=page(st),np=page(ns,true),ctx={pages:()=>[p],storageState:async()=>({cookies:[],origins:[]})};
  const nc={pages:()=>extra?[np,{isClosed:()=>false}]:[np],addInitScript:async()=>{},setDefaultTimeout(){},setDefaultNavigationTimeout(){},newPage:async()=>np};
  const old={contexts:()=>[ctx],close:async()=>{events.push('old_closed');st.closed=true;}},next={newContext:async()=>nc,on(){},close:async()=>{events.push('replacement_closed');ns.closed=true;}};
  const r=new Runner('unused',{chromium:{launch:async()=>{events.push('launch');if(mode==='source_launch')st.dialog=true;if(mode==='source_discard')st.discard=true;return next;}}});
  Object.assign(r,{browser:old,ctx,page:p,headless:false,auth:{saved:false,cfg:{headless:true,reuse_session:false},session:null},bootstrapTaskSession:async()=>{if(mode==='target_bootstrap')ns.dialog=true;if(mode==='target_extra_page')extra=true;return {ready:true,popups:[]};}});
  if(mode==='clean'){
    assert.equal((await r.finishVerification()).state,'ready');assert.equal(st.closed,true);assert.equal(ns.closed,false);assert.equal(r.page,np);
  }else{
    await assert.rejects(r.finishVerification(),e=>e.code==='UNEXPECTED_OPEN_FORM');
    assert.equal(st.closed,false,'the visible source must survive a changed review surface');assert.equal(r.page,p);assert.equal(r.browser,old);
    assert.equal(ns.closed,mode!=='before','only the unaccepted replacement is closed');assert.equal(events.includes('old_closed'),false);
  }
});
