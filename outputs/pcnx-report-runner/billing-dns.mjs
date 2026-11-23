import {egressError} from './billing-egress.mjs';
import {STARTUP_VERIFY_MS} from './billing-webrtc.mjs';

// Desktop Chromium uses Local State. ChromeOS's profile-pref migration does not
// apply to this Windows-only kernel. The proxy owns all permitted name resolution.
export const BILLING_LOCAL_STATE=Object.freeze({dns_over_https:Object.freeze({mode:'off',templates:''})});
export function billingResolverFlag(proxyUrl) {
  const proxy=new URL(proxyUrl);
  if(proxy.protocol!=='http:'||proxy.hostname!=='127.0.0.1'||!proxy.port||proxy.username||proxy.password||proxy.pathname!=='/'||proxy.search||proxy.hash)throw egressError();
  // MAP supports host:port matches; EXCLUDE only matches hosts. Preserve exactly
  // our proxy socket, not every loopback service or any browser-resolved name.
  return `--host-resolver-rules=MAP 127.0.0.1:${proxy.port} 127.0.0.1, MAP * ~NOTFOUND`;
}
export function verifyBillingResolver(args,proxyUrl) {
  const key='--host-resolver-rules',flag=billingResolverFlag(proxyUrl);
  if(!Array.isArray(args)||args.filter(a=>a===key||typeof a==='string'&&a.startsWith(key+'=')).length!==1||!args.includes(flag))throw egressError();
}
export function verifyBillingLocalState(state) {
  if(state?.dns_over_https?.mode!=='off'||state?.dns_over_https?.templates!=='')throw egressError();
}

// Read the effective resolver configuration, including managed-policy overrides.
// This is a read-only WebUI message in an owned, empty profile, before restoration.
// Return only a boolean: resolver templates and machine DNS settings are not telemetry.
export async function verifyBillingDNS(browser) {
  let page,timer,expired=false,closed;
  const close=()=>page?(closed??=page.close()):Promise.resolve();
  const work=(async()=>{
    page=await browser.contexts()[0].newPage();
    if(expired){await close();throw egressError();}
    await page.goto('chrome://settings/security',{timeout:STARTUP_VERIFY_MS});
    if(expired)throw egressError();
    const safe=await page.evaluate(async()=>{
      const {sendWithPromise}=await import('chrome://resources/js/cr.js');
      const value=await sendWithPromise('getSecureDnsSetting');
      return value?.mode==='off'&&value?.config==='';
    });
    if(safe!==true||expired)throw egressError();
  })();
  let failed=false;
  try {
    await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(egressError());},STARTUP_VERIFY_MS);})]);
  }catch{failed=true;}
  finally {
    clearTimeout(timer);
    let drain;
    try{await Promise.race([close(),new Promise((_,reject)=>{drain=setTimeout(()=>reject(egressError()),3000);})]);}
    catch{failed=true;}
    finally{clearTimeout(drain);}
  }
  if(failed)throw egressError();
}
