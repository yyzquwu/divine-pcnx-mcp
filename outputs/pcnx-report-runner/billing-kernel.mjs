import { spawn } from 'node:child_process';
import { mkdir, lstat, rm, realpath, writeFile, readFile } from 'node:fs/promises';
import {startEgress, egressError} from './billing-egress.mjs';
import {verifyBillingWebRTC,STARTUP_VERIFY_MS} from './billing-webrtc.mjs';
import {billingCDP} from './billing-cdp.mjs';
import {BILLING_LOCAL_STATE,billingResolverFlag,verifyBillingResolver,verifyBillingLocalState,verifyBillingDNS} from './billing-dns.mjs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const helper = fileURLToPath(new URL('./billing-kernel.ps1', import.meta.url));
const error = () => Object.assign(new Error('Billing kernel ownership could not be verified; retain the hold.'), { code: 'BILLING_SESSION_CLOSE_FAILED', review_required: true });
const pause = () => new Promise(r => setTimeout(r, 50));
// Match Playwright's normal scheduling protections for these owned headless pages.
// Background/occlusion throttling must not starve the bounded native startup checks.
const scheduling=['--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding'];
export const BILLING_PREFS = Object.freeze({webrtc:{ip_handling_policy:'disable_non_proxied_udp'},safebrowsing:{enabled:false,enhanced:false},network_prediction_options:2,search:{suggest_enabled:false},signin:{allowed:false},default_search_provider:{enabled:false},credentials_enable_service:false,profile:{password_manager_enabled:false},autofill:{profile_enabled:false,credit_card_enabled:false}});
export const BILLING_FEATURES = 'PasswordManagerEnabled,PasswordLeakDetection,AutofillServerCommunication,AutofillEnableAccountWalletStorage,AutofillAddressEnabled,AutofillCreditCardEnabled,NetworkTimeServiceQuerying,OptimizationHints,OptimizationGuideModelDownloading,MediaRouter,CertificateTransparencyComponentUpdater,AimEnabled,Translate';
export function verifyBillingPrefs(p) {
  if(p?.webrtc?.ip_handling_policy!=='disable_non_proxied_udp')throw egressError();
  if(p?.credentials_enable_service!==false||p?.profile?.password_manager_enabled!==false||p?.autofill?.profile_enabled!==false||p?.autofill?.credit_card_enabled!==false)throw egressError();
}
// A timed-out helper is drained by closing its input, never killed by PID. Launch input cannot arrive after cancellation.
export function kernelCall(mode, value, keep = false) {
  if (process.platform !== 'win32') return Promise.reject(error());
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-Mode', mode], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '', done = false, cancelled = false, seq = 0;
    const pending=new Map();
    const close=()=>new Promise((resolve,reject)=>{
      if(child.exitCode!==null)return resolve();
      const t=setTimeout(()=>reject(error()),15000);child.once('exit',()=>{clearTimeout(t);resolve();});
      child.stdin.end(mode==='lease'?'release\n':undefined);
    });
    const request=(mode,value)=>new Promise((resolve,reject)=>{
      if(child.exitCode!==null||child.stdin.writableEnded)return reject(error());
      const id=++seq,t=setTimeout(()=>{pending.delete(id);reject(error());},15000);
      pending.set(id,{resolve,reject,t});child.stdin.write(JSON.stringify({...value,mode,id})+'\n');
    });
    const finish = (err, result) => { if(done)return;done=true;clearTimeout(timer);if(err||!keep)child.stdin.end();err?reject(err):resolve(result); };
    // A cold Windows PowerShell can take longer than an operation's deadline to start.
    // Only initial ownership acquisition uses this budget. No job can run before its reply.
    const timer = setTimeout(() => {
      cancelled=true;
      if(keep&&!child.stdin.writableEnded)child.stdin.write('release\n');
      finish(error());
    }, mode==='lease'?90000:15000);
    const failed=()=>{finish(error());for(const p of pending.values()){clearTimeout(p.t);p.reject(error());}pending.clear();};
    child.on('error',failed);child.on('exit',failed);child.stdin.on('error',failed);child.stderr.on('data',()=>{});
    child.stdout.on('data',b=>{
      if(cancelled)return;text+=b;
      if(text.length>65536){cancelled=true;child.stdin.end();return;}
      while(text.includes('\n')){
        const i=text.indexOf('\n'),line=text.slice(0,i);text=text.slice(i+1);
        try{
          const data=JSON.parse(line);
          if(!done)finish(null,keep?{...data,close,request,exited:()=>child.exitCode!==null}:data);
          else{const p=pending.get(data.id);if(p){pending.delete(data.id);clearTimeout(p.t);data.error?p.reject(error()):p.resolve(data);}}
        }catch{cancelled=true;child.stdin.end();failed();}
      }
    });
    child.stdin.write(JSON.stringify(value)+'\n');
  });
}
export class BillingKernel {
  constructor(call = kernelCall, cdp = billingCDP, egress = {}) { this.call=call; this.guardian=null; this.cdp=cdp; this.transports=new Map(); this.proxies=new Map(); this.egress=egress; }
  async identity(pid) { return this.call('identity',{pid}); }
  async lease(dir) {
    await mkdir(dir,{recursive:true});dir=await realpath(dir);this.dir=dir;
    const instance=randomUUID();
    const lock=await this.call('lease',{file:path.join(dir,'connector-instance.lock'),owner:{instance,pid:process.pid}},true);
    const owner=lock.owner;
    if(!lock.locked||owner?.instance!==instance||owner.pid!==process.pid||
      typeof owner.born!=='string'||!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(owner.born)||!Number.isFinite(Date.parse(owner.born))){
      if(lock.locked)await lock.close();
      throw error();
    }
    this.guardian=lock;
    return {owner,release:lock.close,valid:()=>!lock.exited()};
  }
  async ownerDead(owner) {
    const born=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s)&&Number.isFinite(Date.parse(s));
    if(!owner?.instance||!Number.isInteger(owner.pid)||owner.pid<=0||owner.pid>2147483647||!born(owner.born))return false;
    const p=await this.identity(owner.pid);
    return p===null||(p.pid===owner.pid&&born(p.born)&&p.born!==owner.born);
  }
  async active(row) {
    if(row.containment!=='windows-job-v1')throw error(); // Legacy PID journals never authorize termination.
    const result=await this.guardian.request('query',{marker:row.marker});
    if(!Number.isSafeInteger(result.active)||result.active<0)throw error();
    return result.active;
  }
  async terminate(row) {
    if(row.containment!=='windows-job-v1')throw error();
    await this.guardian.request('terminate',{marker:row.marker});
    const until=Date.now()+15000;
    while(await this.active(row)){if(Date.now()>until)throw error();await pause();}

  }
  async launch(row,pw,dir,onDeny,{diagnoseNetsmartHost=false}={}) {
    // Chromium has no TCP debugging listener. Only the token-authenticated loopback gateway does.
    const profile=path.join(dir,'billing-profiles',row.marker);await mkdir(profile,{recursive:true});
    await mkdir(path.join(profile,'Default'),{recursive:true});
    await writeFile(path.join(profile,'Default','Preferences'),JSON.stringify(BILLING_PREFS));
    // Windows desktop Chromium reads Secure DNS from Local State, not profile Preferences.
    await writeFile(path.join(profile,'Local State'),JSON.stringify(BILLING_LOCAL_STATE));
    // Chrome 155 starts these Google services despite --disable-background-networking.
    // An inert data URL disables the account-list endpoint; component updates use the same strategy.
    // GCM also uses inert launch-local endpoints below. No host is added to the allowlist.
    await writeFile(path.join(profile,'gaia-off.json'),JSON.stringify({urls:{list_accounts_url:{url:'data:,'}}}));
    const proxy=await startEgress({...this.egress,onDeny,diagnoseNetsmartHost:diagnoseNetsmartHost===true});this.proxies.set(row.marker,proxy);
    const exe=path.join(process.env.ProgramFiles||'C:\\Program Files','Google','Chrome','Application','chrome.exe');
    const args=[...scheduling,'--headless=new','--gcm-checkin-url=data:,','--gcm-registration-url=data:,','--gcm-mcs-endpoint=data:,','--gaia-config='+path.join(profile,'gaia-off.json'),'--component-updater=url-source=data:,','--disable-field-trial-config','--enable-automation','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-domain-reliability','--disable-client-side-phishing-detection','--disable-component-extensions-with-background-pages','--disable-search-engine-choice-screen','--no-pings','--disable-breakpad','--metrics-recording-only','--safebrowsing-disable-auto-update','--disable-component-update','--disable-sync','--disable-extensions','--disable-default-apps','--disable-popup-blocking','--proxy-server='+proxy.url,'--proxy-bypass-list=<-loopback>','--disable-quic',billingResolverFlag(proxy.url),'--webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-features='+BILLING_FEATURES,'--user-data-dir='+profile,'--pcnx-billing-owner='+row.marker,'about:blank'];
    const quote=s=>'"'+s.replace(/(\\*)"/g,'$1$1\\"').replace(/(\\+)$/,'$1$1')+'"';
    const transport=await this.cdp();this.transports.set(row.marker,transport);
    const holder=await this.guardian.request('launch',{marker:row.marker,exe,command:[exe,...args].map(quote).join(' '),pipes:transport.pipes});
    if(!holder.contained)throw error();
    let timer;try {await Promise.race([transport.ready,new Promise((_,reject)=>timer=setTimeout(()=>reject(error()),10000))]);}
    finally{clearTimeout(timer);}
    const browser=await pw.chromium.connectOverCDP(transport.url,{headers:transport.headers,timeout:10000});
    await this.verifyStartup(browser,row,profile);
    return browser;
  }
  // Kept inside the real launch: doubles replacing launch can explicitly invoke/stub this check.
  async verifyStartup(browser,row,profile) {
    try {
      const proxy=this.proxies.get(row.marker),cdp=await browser.newBrowserCDPSession();
      let args;try{args=(await cdp.send('Browser.getBrowserCommandLine')).arguments;}finally{await cdp.detach();}
      for(const flag of [...scheduling,'--proxy-server='+proxy.url,'--proxy-bypass-list=<-loopback>','--disable-quic','--webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-features='+BILLING_FEATURES]){
        const key=flag.split('=')[0];if(args.filter(a=>a===key||a.startsWith(key+'=')).length!==1||!args.includes(flag))throw egressError();
      }
      verifyBillingResolver(args,proxy.url);
      verifyBillingPrefs(JSON.parse(await readFile(path.join(profile,'Default','Preferences'),'utf8')));
      verifyBillingLocalState(JSON.parse(await readFile(path.join(profile,'Local State'),'utf8')));
      await verifyBillingDNS(browser);
      const page=await browser.contexts()[0].newPage();
      try{
        await page.goto(proxy.checkUrl,{timeout:STARTUP_VERIFY_MS});
        if(await page.textContent('body')!==proxy.token||!proxy.checked())throw egressError();
      }finally{await page.close();}
      await verifyBillingWebRTC(browser);
      if(!proxy.checked())throw egressError();
    }catch(e){
      const proxy=this.proxies.get(row.marker);
      // Keep the retained proxy observation; it can never authorize another launch.
      proxy?.startupUncontested();
      throw egressError();
    }
  }
  sessionPhase(row) { this.proxies.get(row.marker)?.sessionPhase(); }
  notePageRequest(row,url) { this.proxies.get(row.marker)?.notePageRequest(url); }
  exportPhase(row) { this.proxies.get(row.marker)?.exportPhase(); }
  async finish(row, dir=this.dir) {
    await this.guardian.request('finish',{marker:row.marker});
    await this.proxies.get(row.marker)?.close();this.proxies.delete(row.marker);
    await this.transports.get(row.marker)?.close();this.transports.delete(row.marker);
    dir=await realpath(dir);
    if(!this.dir||![this.dir,path.join(this.dir,'private')].includes(dir)||!/^[-a-f0-9]{36}$/.test(row.marker))throw error();
    const root=path.join(dir,'billing-profiles'), profile=path.join(root,row.marker);
    if(await lstat(profile).catch(e=>{if(e.code!=='ENOENT')throw e;})){
      if(await realpath(root)!==root||await realpath(profile)!==profile)throw error();
      await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});
    }
  }
}
