// Call sites of switch-evidence.mjs at the sign-in host checks (DEFECT-AUTH-03, Dec 5 2026): closeStaleSignInPopups and the
// identity_unresolved check at the end of a routed pass. Both record the class of each own popup's URL (already in hand)
// and what today's code then did; neither reads anything from a page. GUARD: with switch_evidence off and on, the result,
// every click, close, reload, fill, the number of page reads and the reconnect state are identical.
// Synthetic only: prop-auth-support's fake pages, invented identifiers, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fc,product} from './prop.mjs';
import {closeStaleSignInPopups,autoSignIn,EXTRA_SIGNIN_HOSTS,signinHostClass,signinOriginFor} from './auth.mjs';
import {memFs as reconnectFs,fakeClock,openGuard} from './proof-auth-support.mjs';
import {h,FakeContext,FakePage,HOME,NETSMART_URL,MICROSOFT_URL,matOverlay,loginButton,homeBody,netsmartIdBody,withVirtualTime} from './prop-auth-support.mjs';
import {configureSwitchEvidence,summarizeSwitchEvidence,SWITCH_EVIDENCE_SCHEMA,EVIDENCE_SIGNIN_HOSTS} from './switch-evidence.mjs';

const PINNED='user000999@example.test',HASH=createHash('sha256').update(PINNED).digest('hex');
// Runs fn with evidence off or on (an in-memory journal); returns fn's value and the journal lines.
async function withEvidence(on,fn){
  const files=new Map(),fs={async stat(f){if(!files.has(f))throw Object.assign(new Error('missing'),{code:'ENOENT'});return {size:Buffer.byteLength(files.get(f))};},async rename(a,b){files.set(b,files.get(a));files.delete(a);},async appendFile(f,t){files.set(f,(files.get(f)||'')+t);}};
  const stop=configureSwitchEvidence({dir:'evidence',enabled:on,fs});
  try{const value=await fn();await stop();return {value,journal:[...files.values()].join('').split('\n').filter(Boolean)};}finally{await stop();}
}
const signinRecords=journal=>summarizeSwitchEvidence(journal).kinds.signin_host?.distinct.map(d=>[d.n,d.facts])??[];

// Every URL shape the host checks see: base origins, each extra host in several spellings, look-alikes, other origins,
// plain http, another port, blank, not a URL.
const EXTRA=Object.keys(EXTRA_SIGNIN_HOSTS);
const URLS=[NETSMART_URL,MICROSOFT_URL,'https://LOGIN.MICROSOFTONLINE.COM:443/x',...EXTRA.flatMap(o=>[o+'/verify',o.toUpperCase()+':443/x?y=1',o.replace('https','http')+'/x',o+':8443/x']),
  'https://login.live.com.evil.example/x','https://evil.example/login.live.com','https://lasapcpcnx.netsmartcloud.com/#/home','https://example.test/x?patient=000999','about:blank','not a url',''];
const want=url=>url==='about:blank'?'blank':['https://auth.netsmartcloud.com','https://login.microsoftonline.com'].includes((()=>{try{return new URL(url).origin;}catch{return null;}})())?'accepted_today':(()=>{try{const o=new URL(url).origin;return EXTRA.includes(o)?o:'other';}catch{return 'other';}})();

test('switch evidence | sign-in hosts | PROVED-BOUNDED | signinHostClass names only the fixed list: the two accepted origins, the four EXTRA_SIGNIN_HOSTS keys (any spelling of the same origin), blank, or other',()=>{
  assert.deepEqual([...EVIDENCE_SIGNIN_HOSTS],EXTRA);
  const allowed=new Set(SWITCH_EVIDENCE_SCHEMA.signin_host.host_class);
  for(const u of URLS)assert.equal(signinHostClass(u),want(u),u);
  fc.assert(fc.property(fc.oneof(fc.webUrl(),fc.string(),fc.constantFrom(...URLS).map(u=>u.replace(/x$/,'')+'?q=LAST,FIRST')),u=>{
    const c=signinHostClass(u);assert.ok(allowed.has(c),c);
    // accepted_today exactly where today's check accepts it with every switch off.
    if(u!=='about:blank')assert.equal(c==='accepted_today',signinOriginFor(u,'popup_cleanup'),u);
  }),{numRuns:5000});
});

// ---- closeStaleSignInPopups ----
const BODIES={plain:()=>[h('div',{},'Signing you in')],mfa:()=>[h('div',{},'Approve sign in request')],password:()=>[h('input',{type:'password'})],pinned:()=>netsmartIdBody(PINNED,()=>{}),button:()=>[h('button',{},'Continue')],empty:()=>[]};
function cleanupWorld({popups,flags}){
  const ctx=new FakeContext(),log=[],main=new FakePage(ctx,HOME,homeBody(),{log});let reads=0;main.onRead=()=>reads++;
  const list=popups.map(({url,body,listed})=>{const p=main.openPopup(url,BODIES[body]());p.onRead=()=>reads++;if(!listed)ctx.list.splice(ctx.list.indexOf(p),1);return p;});
  const runner={page:main,ctx,signInPopups:list,auth:{cfg:{session_identifier_sha256:HASH}},authStats:{},busy:flags==='busy',authPending:flags==='pending'};
  return {runner,log,reads:()=>reads,list};
}
const popupArb=fc.record({url:fc.constantFrom(...URLS.filter(u=>u&&u!=='not a url')),body:fc.constantFrom(...Object.keys(BODIES)),listed:fc.boolean()});
const switched=effects=>Object.freeze(Object.fromEntries(EXTRA.map(o=>[o,Object.freeze({popup_cleanup:effects.includes('popup_cleanup'),identity_unresolved:effects.includes('identity_unresolved')})])));
async function cleanup(setup,on,options){
  return withEvidence(on,async()=>{
    const w=cleanupWorld(setup);
    const out=await closeStaleSignInPopups(w.runner,options);
    return {out,log:w.log,reads:w.reads(),left:w.runner.signInPopups.length,stats:{...w.runner.authStats},closed:w.list.map(p=>p.closed)};
  });
}
test('switch evidence | sign-in hosts (DEFECT-AUTH-03) | GUARD: closeStaleSignInPopups gives the same result, closes the same popups, makes the same page reads, with switch_evidence off and on; off records nothing',async()=>{
  let records=0;
  await fc.assert(fc.asyncProperty(fc.array(popupArb,{minLength:1,maxLength:3}),fc.constantFrom('none','none','busy','pending'),fc.boolean(),fc.constantFrom([],['popup_cleanup']),async(popups,flags,detail,effects)=>{
    const setup={popups,flags},options={detail,...(effects.length?{signinHosts:switched(effects)}:{})};
    const off=await cleanup(setup,false,options),on=await cleanup(setup,true,options);
    assert.deepEqual(on.value,off.value,JSON.stringify({setup,options}));
    assert.deepEqual(off.journal,[]);
    // One record per own listed popup whose URL was checked (not blank), when no job or sign-in owns the page.
    const checked=flags==='none'?popups.filter(p=>p.listed&&p.url!=='about:blank'):[];
    const got=signinRecords(on.journal),total=got.reduce((a,[n])=>a+n,0);
    assert.equal(total,checked.length,JSON.stringify({setup,got}));
    for(const [,f] of got){
      assert.equal(f.effect,'popup_cleanup');
      assert.equal(f.today,f.host_class==='accepted_today'||effects.length&&EXTRA.includes(f.host_class)?'examine_prompt':'leave_open',JSON.stringify(f));
    }
    records+=total;
  }),{numRuns:800});
  assert.ok(records>300,String(records));
});
test('switch evidence | sign-in hosts | TESTED | what closeStaleSignInPopups records: an own popup left open on login.live.com (switch off) and one examined on the Microsoft origin',async()=>{
  const setup={popups:[{url:'https://login.live.com/verify',body:'plain',listed:true},{url:MICROSOFT_URL,body:'plain',listed:true},{url:'https://example.test/x?patient=000999',body:'plain',listed:true}],flags:'none'};
  const on=await cleanup(setup,true,{detail:true});
  assert.deepEqual(on.value.out,{closed:1,left:2});
  assert.deepEqual(signinRecords(on.journal).sort((a,b)=>a[1].host_class<b[1].host_class?-1:1),[
    [1,{effect:'popup_cleanup',host_class:'accepted_today',today:'examine_prompt'}],
    [1,{effect:'popup_cleanup',host_class:'https://login.live.com',today:'leave_open'}],
    [1,{effect:'popup_cleanup',host_class:'other',today:'leave_open'}]]);
  assert.ok(!on.journal.join('').includes('example.test')&&!on.journal.join('').includes('000999'));
});

// ---- the identity_unresolved check at the end of a routed pass (as prop-auth-route.test.mjs B-DOC-013) ----
function world(){
  const w={events:[],reads:0,signed:false,delivered:[]};
  class WorldContext extends FakeContext{pages(){w.sync();return super.pages();}}
  w.ctx=new WorldContext();
  w.at=(dt,fn)=>{w.events.push({at:Date.now()+dt,fn});};
  w.sync=()=>{for(let i=0;i<w.events.length;i++){const e=w.events[i];if(e.at<=Date.now()){w.events.splice(i--,1);e.fn();}}};
  w.read=()=>{w.reads++;w.sync();};
  w.page=(url,body,opts)=>{const p=new FakePage(w.ctx,url,body,opts);w.attach(p);return p;};
  w.attach=p=>{
    p.onRead=w.read;
    const dispatch=p.dispatchClick.bind(p);
    p.dispatchClick=el=>{const n=p.log.length;dispatch(el);const e=p.log[n];if(e)w.delivered.push([e[1],e[3]]);};
    const open=p.openPopup.bind(p);p.openPopup=(...a)=>{const q=open(...a);w.attach(q);return q;};
  };
  w.ready=async()=>{w.read();return w.signed;};
  return w;
}
const UNKNOWN_PAGES=[()=>[h('div',{},'More information required')],()=>[h('div',{},'Please continue'),h('button',{},'Continue')],()=>[h('div',{},'Working on it')]];
async function nextThen(url,page,options={}){
  const w=world(),fs=reconnectFs(),c=fakeClock(),g=await openGuard({fs,c});
  const app=h('div',{id:'app'}),main=w.page(HOME,[app]);let popup=null;
  app.append(loginButton(()=>{app.setAttribute('aria-hidden','true');main.document.body.append(matOverlay('Enterprise authentication in progress...'));
    popup=main.openPopup(NETSMART_URL,netsmartIdBody(PINNED,()=>{w.at(50,()=>popup.navigate(url,UNKNOWN_PAGES[page]()));}));}));
  const runner={page:main,ctx:w.ctx,autoReconnect:g,auth:{cfg:{session_identifier_sha256:HASH},vault:new Proxy({},{get(){throw new Error('vault touched');}})},isAuthenticated:w.ready};
  await autoSignIn(runner,{timeout:3000,...options});
  return {message:runner.authMessage,pending:runner.authPending,snapshot:g.snapshot(),delivered:w.delivered,log:main.log,reads:w.reads};
}
test('switch evidence | sign-in hosts (DEFECT-AUTH-03) | GUARD: after Next, the pass ends the same way, with the same clicks, page log, reads and reconnect state, with switch_evidence off and on; each own popup is recorded with its host class and the outcome',async()=>{
  await withVirtualTime(async()=>{
    for(const [url,page,effects] of product(['https://login.live.com/verify','https://login.microsoft.com/verify','https://device.login.microsoftonline.com/x','https://autologon.microsoftazuread-sso.com/x',NETSMART_URL.replace('/oauth2/x','/signin/verify'),MICROSOFT_URL,'https://example.test/x'],[0,1,2],[[],['identity_unresolved']])){
      const options=effects.length?{signinHosts:switched(effects)}:{};
      const off=await withEvidence(false,()=>nextThen(url,page,options)),on=await withEvidence(true,()=>nextThen(url,page,options));
      const facts=JSON.stringify({url,page,effects});
      assert.deepEqual(on.value,off.value,facts);
      assert.deepEqual(off.journal,[],facts);
      const cls=signinHostClass(url),outcome=off.value.message.includes('identity_unresolved')?'identity_unresolved':'timeout';
      assert.deepEqual(signinRecords(on.journal),[[1,{effect:'identity_unresolved',host_class:cls,today:outcome}]],facts);
      // Today: an extra host ends as a retryable timeout unless its switch is on; the accepted origins end as identity_unresolved.
      assert.equal(outcome,cls==='accepted_today'||effects.length&&EXTRA.includes(cls)?'identity_unresolved':'timeout',facts);
    }
  });
});
