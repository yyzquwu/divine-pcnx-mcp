import test from 'node:test';
import assert from 'node:assert/strict';
import {keepAliveMinutes,keepAliveSkip,startKeepAlive,HOME_URL} from './keep-alive.mjs';

function fake({url=HOME_URL,locked=false,clean=true,extraPage=false,closed=false}={}){
  const moves=[];
  const page={url:()=>url,isClosed:()=>closed,evaluate:async()=>locked,viewportSize:()=>({width:1600,height:900}),mouse:{move:async(x,y)=>{moves.push([x,y]);}},
    click:()=>{throw Error('never clicks');},keyboard:{press:()=>{throw Error('never types');}}};
  const other={isClosed:()=>false};
  const ctx={pages:()=>extraPage?[page,other]:[page]};
  const runner={page,ctx,busy:false,authPending:false,passwordSubmission:null,reportReviewResolved:async()=>clean};
  const queue={closing:false,busy:false,paused:false};
  return {page,runner,queue,moves};
}

test('config: 1..30 integer minutes, otherwise off', () => {
  assert.equal(keepAliveMinutes({}),0);
  assert.equal(keepAliveMinutes({keep_alive_minutes:2}),2);
  assert.equal(keepAliveMinutes({keep_alive_minutes:0}),0);
  assert.equal(keepAliveMinutes({keep_alive_minutes:31}),0);
  assert.equal(keepAliveMinutes({keep_alive_minutes:'2'}),0);
  assert.equal(keepAliveMinutes({keep_alive_minutes:2.5}),0);
  assert.equal(keepAliveMinutes(undefined),0);
});

test('skips every unsafe surface', async () => {
  const cases=[
    [{},q=>{q.queue.closing=true;},'closing'],
    [{},q=>{q.queue.busy=true;},'busy'],
    [{},q=>{q.queue.paused=true;},'busy'],
    [{},q=>{q.runner.page=null;},'no_page'],
    [{closed:true},()=>{},'no_page'],
    [{},q=>{q.runner.authPending=true;},'auth_in_progress'],
    [{},q=>{q.runner.passwordSubmission={};},'auth_in_progress'],
    [{extraPage:true},()=>{},'other_page'],
    [{url:'https://lasapcpcnx.netsmartcloud.com/#/client'},()=>{},'not_home'],
    [{locked:true},()=>{},'locked'],
    [{clean:false},()=>{},'not_clean_home'],
  ];
  for(const [opts,mut,want] of cases){
    const f=fake(opts);mut(f);
    assert.equal(await keepAliveSkip({runner:f.runner,queue:f.queue,isConnecting:()=>false}),want,want);
  }
  const f=fake();
  assert.equal(await keepAliveSkip({runner:f.runner,queue:f.queue,isConnecting:()=>true}),'busy');
});

test('unreadable page counts as locked', async () => {
  const f=fake();f.page.evaluate=async()=>{throw Error('detached');};
  assert.equal(await keepAliveSkip({runner:f.runner,queue:f.queue,isConnecting:()=>false}),'locked');
});

test('nudges only by pointer movement at clean Home, alternating points', async () => {
  const f=fake();
  const k=startKeepAlive({runner:f.runner,queue:f.queue,minutes:2,now:()=>Date.parse('2026-11-11T20:00:00Z')});
  try{
    assert.equal(await k.tick(),null);
    assert.equal(await k.tick(),null);
    assert.equal(f.moves.length,2);
    assert.notDeepEqual(f.moves[0],f.moves[1]);
    assert.equal(k.state.nudges,2);
    assert.equal(k.state.last_nudge_at,'2026-11-11T20:00:00.000Z');
    f.queue.busy=true;
    assert.equal(await k.tick(),'busy');
    assert.equal(f.moves.length,2);
    assert.equal(k.state.last_skip,'busy');
  }finally{k.stop();}
});

test('off when minutes is 0', async () => {
  const f=fake();
  const k=startKeepAlive({runner:f.runner,queue:f.queue,minutes:0});
  assert.equal(k.state.enabled,false);
  assert.equal(await k.tick(),null);
  assert.equal(f.moves.length,0);
});
