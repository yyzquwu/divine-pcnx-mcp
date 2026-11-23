// 0.18.44: idle keep-alive, owner opt-in (config.json "keep_alive_minutes", 1..30; absent or invalid = off).
// Owner-approved under LA County SAPC MCP development permission (Nov 11 2026).
// While the queue is idle and the dedicated page is the only owned page at exact, authenticated, clean PCNX Home,
// it moves the pointer inside that page. It never clicks, types, scrolls, reloads, navigates or signs in; a Locked
// page, a dialog, a form, another page, a job, a hold or a Connect in progress all skip the nudge.
import {lockedHome} from './idle-session.mjs';

export const HOME_URL='https://lasapcpcnx.netsmartcloud.com/#/home';

export function keepAliveMinutes(cfg){
  const v=cfg?.keep_alive_minutes;
  return Number.isInteger(v)&&v>=1&&v<=30?v:0;
}

// Pure eligibility, so the order of checks is testable without a browser. It reads only the main page, the main context
// and main-window activity; a retained worker window (its own browser context) is deliberately not a reason to skip.
export async function keepAliveSkip({runner,queue,isConnecting}){
  if(queue.closing)return 'closing';
  if(queue.busy||queue.paused||isConnecting())return 'busy';
  const page=runner.page,ctx=runner.ctx;
  if(!page||page.isClosed?.()||!ctx)return 'no_page';
  if(runner.busy||runner.authPending||runner.passwordSubmission)return 'auth_in_progress';
  if(ctx.pages().some(p=>p!==page&&!p.isClosed()))return 'other_page';
  if(page.url()!==HOME_URL)return 'not_home';
  // A failed probe counts as locked: never nudge a page we cannot read.
  if(await page.evaluate(lockedHome).catch(()=>true))return 'locked';
  if(!await runner.reportReviewResolved?.().catch(()=>false))return 'not_clean_home';
  if(queue.busy||queue.paused||isConnecting()||runner.page!==page||page.isClosed())return 'busy';
  return null;
}

export function startKeepAlive({runner,queue,isConnecting=()=>false,minutes,now=()=>Date.now()}){
  // o-worker-hold: skip_counts keeps every skip reason since start (fixed enums and counts only), because last_skip alone
  // is overwritten each tick and could not show why no nudge happened between two status reads (Nov 13 2026).
  const state={enabled:minutes>0,interval_minutes:minutes||null,nudges:0,last_nudge_at:null,last_skip:null,last_skip_at:null,skip_counts:{}};
  if(!minutes)return {state,stop(){},tick:async()=>null};
  let running=false,flip=false;
  const tick=async()=>{
    // A tick still waiting on the page is counted too, so a stuck probe is visible in status.
    if(running){state.skip_counts.running=(state.skip_counts.running||0)+1;return 'running';}
    running=true;
    try{
      const skip=await keepAliveSkip({runner,queue,isConnecting});
      if(skip){state.last_skip=skip;state.last_skip_at=new Date(now()).toISOString();state.skip_counts[skip]=(state.skip_counts[skip]||0)+1;return skip;}
      const page=runner.page;
      const vp=page.viewportSize?.()||await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
      flip=!flip;
      // Bottom-left background of Home; two alternating points so every nudge is a real movement.
      const x=Math.max(5,Math.round(vp.width*(flip?0.03:0.05))),y=Math.max(5,Math.round(vp.height*(flip?0.6:0.62)));
      await page.mouse.move(x,y,{steps:4});
      state.nudges++;state.last_nudge_at=new Date(now()).toISOString();
      return null;
    }catch{
      state.last_skip='error';state.last_skip_at=new Date(now()).toISOString();state.skip_counts.error=(state.skip_counts.error||0)+1;return 'error';
    }finally{running=false;}
  };
  const timer=setInterval(tick,minutes*60000);timer.unref?.();
  return {state,stop(){clearInterval(timer);},tick};
}
