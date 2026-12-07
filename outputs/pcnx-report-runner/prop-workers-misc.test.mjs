// Bug properties for keep-alive skip accounting (keep-alive.mjs) and the session checkpoint format (session.mjs).
// Real exported functions; only the page, runner and queue are plain objects. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {startKeepAlive,HOME_URL} from './keep-alive.mjs';
import {sessionState} from './session.mjs';

// ---- B-DOC-147: every tick is either one nudge or one counted skip ------------------------------------------------------
const STATES=['ok','closing','busy','paused','connecting','no_page','auth','other_page','not_home','locked','probe_throws','not_clean','late_busy','closed_page','password'];
const REASON={closing:'closing',busy:'busy',paused:'busy',connecting:'busy',no_page:'no_page',auth:'auth_in_progress',other_page:'other_page',not_home:'not_home',locked:'locked',probe_throws:'locked',not_clean:'not_clean_home',late_busy:'busy',closed_page:'no_page',password:'auth_in_progress',ok:null};
test('B-DOC-147 | for every trace of main-page states, each keep-alive tick either nudges by one pointer move (only at clean Home) or records exactly one skip under its reason; skip_counts always sums to the skipped ticks and last_skip is the latest skip',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...STATES),{minLength:1,maxLength:20}),async trace=>{
    const queue={closing:false,busy:false,paused:false};let connecting=false;const moves=[];
    const page={closed:false,isClosed(){return this.closed;},url:()=>cur.url,viewportSize:()=>({width:1280,height:720}),
      evaluate:async()=>{if(cur.s==='probe_throws')throw new Error('unreadable');return cur.s==='locked';},mouse:{move:async(x,y)=>moves.push([x,y])}};
    const other={isClosed:()=>false};
    const runner={page,ctx:{pages:()=>cur.s==='other_page'?[page,other]:[page]},busy:false,authPending:false,passwordSubmission:null,
      reportReviewResolved:async()=>{if(cur.s==='late_busy')queue.busy=true;return cur.s!=='not_clean';}};
    let cur={s:'ok',url:HOME_URL};
    // Off (minutes 0): enabled false and an inert tick.
    const off=startKeepAlive({runner,queue,minutes:0});assert.equal(off.state.enabled,false);assert.equal(await off.tick(),null);assert.equal(moves.length,0);
    const NOW=Date.parse('2026-06-01T12:00:00Z');
    const ka=startKeepAlive({runner,queue,isConnecting:()=>connecting,minutes:5,now:()=>NOW});
    try{
      let skipped=0,last=null;
      for(const [i,s] of trace.entries()){
        cur={s,url:s==='not_home'?HOME_URL+'x':HOME_URL};
        Object.assign(queue,{closing:s==='closing',busy:s==='busy',paused:s==='paused'});connecting=s==='connecting';
        runner.page=s==='no_page'?null:page;runner.authPending=s==='auth';runner.passwordSubmission=s==='password'?{}:null;page.closed=s==='closed_page';
        const before=moves.length,got=await ka.tick();
        assert.equal(got,REASON[s],s);
        if(got===null){assert.equal(moves.length,before+1,s);if(before)assert.notDeepEqual(moves[before],moves[before-1],'two nudges in a row at the same point');assert.equal(ka.state.last_nudge_at,new Date(NOW).toISOString());}else{assert.equal(moves.length,before,s);skipped++;last=got;}
        const counts=ka.state.skip_counts;
        assert.equal(Object.values(counts).reduce((a,b)=>a+b,0),skipped);
        assert.equal(ka.state.nudges+skipped,i+1);
        assert.equal(ka.state.last_skip,last);
      }
      assert.equal(ka.state.nudges+skipped,trace.length);
      for(const [k,v] of Object.entries(ka.state.skip_counts))assert.equal(v,trace.filter(s=>REASON[s]===k).length,k);
    }finally{ka.stop();}
  }),{examples:[[['ok','locked','ok','late_busy','probe_throws']],[STATES]]});
});

// ---- B-DOC-250: the session cache accepts v2 and legacy storage state exactly ---------------------------------------------
const ORIGINS=['https://lasapcpcnx.netsmartcloud.com','https://auth.netsmartcloud.com','https://login.microsoftonline.com'];
const MARKER='__pcnx_runner_session_restore_v2';
// Expiry: Playwright's -1 (session cookie), 0, fractional seconds and far future must all survive exactly (no -0: JSON
// writes it as 0, which is the same expiry).
const expires=fc.oneof(fc.constantFrom(-1,0,1767225600.5,4102444800,1.25),fc.double({noNaN:true,noDefaultInfinity:true}).filter(x=>!Object.is(x,-0)));
const cookie=fc.record({name:fc.string(),value:fc.string(),domain:fc.string(),path:fc.string(),expires,httpOnly:fc.boolean(),secure:fc.boolean(),sameSite:fc.constantFrom('Strict','Lax','None')});
const storage=fc.record({cookies:fc.array(cookie,{maxLength:4}),origins:fc.array(fc.record({origin:fc.oneof(fc.constantFrom(...ORIGINS),fc.webUrl()),localStorage:fc.array(fc.record({name:fc.string(),value:fc.string()}),{maxLength:3})}),{maxLength:3})});
const v2=fc.record({version:fc.constant(2),storage_state:storage,session_storage:fc.dictionary(fc.constantFrom(...ORIGINS),fc.array(fc.tuple(fc.string().filter(k=>k!==MARKER),fc.string()),{maxLength:4}),{maxKeys:3})});
test('B-DOC-250 | every v2 session cache survives a JSON round trip exactly (expiry to the bit), every legacy Playwright storage state is accepted as v2 with no session storage, and any other version or session storage outside the three sign-in origins is rejected',()=>{
  fc.assert(fc.property(v2,storage,fc.constantFrom(...ORIGINS.map(o=>o+'.evil.example'),'http://lasapcpcnx.netsmartcloud.com','https://lasapcpcnx.netsmartcloud.com:444'),fc.constantFrom(1,3,'2',null),(s,legacy,bad,version)=>{
    // fast-check may build null-prototype records; compare against the JSON form a cache file actually holds.
    const S=JSON.parse(JSON.stringify(s)),L=JSON.parse(JSON.stringify(legacy));
    assert.deepEqual(sessionState(JSON.parse(JSON.stringify(s))),S);
    for(const [i,c] of s.storage_state.cookies.entries())assert.ok(Object.is(S.storage_state.cookies[i].expires,c.expires),'expiry changed');
    assert.deepEqual(sessionState(JSON.parse(JSON.stringify(legacy))),{version:2,storage_state:L,session_storage:{}});
    assert.equal(sessionState({...s,session_storage:{...s.session_storage,[bad]:[]}}),null,bad);
    assert.equal(sessionState({...s,version}),null,String(version));
    // Unsupported shapes (auth-session.test.mjs cases): not an object, a broken cookie, a malformed session entry.
    for(const v of [null,[],'x',{cookies:[{}],origins:[]},{...s,session_storage:{[ORIGINS[0]]:[['broken']]}},{...s,session_storage:[]}])assert.equal(sessionState(v),null,JSON.stringify(v));
  }));
});
