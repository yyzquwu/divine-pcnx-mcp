import dgram from 'node:dgram';
import {egressError} from './billing-egress.mjs';

// Compatibility for retained independent reproducers: no error authorizes retry.
export const STARTUP_VERIFY_MS=15000;
export const startupDeadlineMiss=()=>false;

// Runs before session restoration, without the page credential shims. Native ICE must
// finish in both a normal and an opaque realm, without candidates or UDP delivery.
async function gather(port) {
  const peers=[];let candidates=0;
  try {
    for(const host of ['127.0.0.1','localhost'])for(const protocol of ['stun','turn']) {
      const pc=new RTCPeerConnection({iceServers:[{urls:`${protocol}:${host}:${port}${protocol==='turn'?'?transport=udp':''}`,username:'SYNTHETIC',credential:'SYNTHETIC'}]});
      peers.push(pc);pc.onicecandidate=e=>{if(e.candidate)candidates++;};pc.createDataChannel('startup');
      await pc.setLocalDescription(await pc.createOffer());
    }
    const until=Date.now()+2000;
    while(peers.some(p=>p.iceGatheringState!=='complete')&&Date.now()<until)await new Promise(r=>setTimeout(r,25));
    return peers.length===4&&candidates===0&&peers.every(p=>p.iceGatheringState==='complete');
  }finally{for(const pc of peers)pc.close();}
}
export async function verifyBillingWebRTC(browser) {
  const udp=dgram.createSocket('udp4');let bytes=0,failed=false,context,timer,work,expired=false,invalid=false,rejected=false,dispatched=false,closed;
  // Bound previously unbounded drains. These reuse the 100ms observation and
  // 3000ms session-close budgets; the inner two-second ICE limit is unchanged.
  const drain=async(p,ms)=>{let t;try{return await Promise.race([p.then(()=>true,()=>false),new Promise(r=>{t=setTimeout(()=>r(false),ms);})]);}finally{clearTimeout(t);}};
  const close=()=>context?(closed??=Promise.resolve().then(()=>context.close()).catch(()=>{failed=true;})):Promise.resolve();
  udp.on('message',b=>{bytes+=b.length;});udp.on('error',()=>{failed=true;});
  try {
    await new Promise((r,j)=>{udp.once('error',j);udp.bind(0,'127.0.0.1',()=>{udp.removeListener('error',j);r();});});
    work=(async()=>{
      context=await browser.newContext({serviceWorkers:'block'});
      if(!context){invalid=true;throw egressError();}
      if(expired){await close();return;}
      const page=await context.newPage();
      if(!page){invalid=true;throw egressError();}
      if(expired)return;
      if(await page.setContent('<iframe sandbox="allow-scripts" srcdoc="<body>synthetic</body>"></iframe>')===false){invalid=true;throw egressError();}
      if(expired)return;
      const element=await page.locator('iframe').elementHandle();
      if(!element){invalid=true;throw egressError();}
      if(expired)return;
      const frame=await element.contentFrame();
      if(!frame){invalid=true;throw egressError();}
      if(expired)return;
      // Latch each observation before waiting for its sibling. allSettled also
      // drains both realms: a late negative survives our own deadline closure.
      const observe=p=>p.then(v=>{if(v!==true)invalid=true;},()=>{invalid=true;});
      dispatched=true;
      await Promise.allSettled([observe(page.evaluate(gather,udp.address().port)),observe(frame.evaluate(gather,udp.address().port))]);
      await new Promise(r=>setTimeout(r,100));
      if(invalid||bytes||failed){invalid=true;throw egressError();}
    })().catch(e=>{invalid=true;throw e;});
    await Promise.race([work,new Promise((_,j)=>{timer=setTimeout(()=>{expired=true;j(egressError());},STARTUP_VERIFY_MS);})]);
  }catch{
    // Preserve late observations through bounded cleanup. Every expiry is terminal.
    rejected=true;clearTimeout(timer);
    if(expired&&!dispatched&&work&&!await drain(work,100))invalid=true;
  }
  finally{
    clearTimeout(timer);
    if(!await drain(close(),3000))failed=true;
    if(work&&!await drain(work,100))invalid=true;
    if(!await drain(new Promise(r=>{try{udp.close(r);}catch{failed=true;r();}}),100))failed=true;
  }
  if(rejected||bytes||failed||invalid)throw egressError();
}
