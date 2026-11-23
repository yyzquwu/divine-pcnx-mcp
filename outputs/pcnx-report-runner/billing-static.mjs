import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

// Exact public HTML dependencies, fulfilled locally only AFTER the AUTH credential decision.
// No hostname permission, configurable asset path, fetch, redirect or network fallback is added.
export const BILLING_JQUERY_URL='https://code.jquery.com/jquery-3.5.0.min.js';
export const BILLING_FONT_URL='https://fonts.googleapis.com/css?family=Roboto:400,500';
export const BILLING_JQUERY_SHA256='c4dccdd9ae25b64078e0c73f273de94f8894d5c99e4741645ece29aeefc9c5a4';
export const BILLING_JQUERY_SRI='sha256-xNzN2a4ltkB44Mc/Jz3pT4iU1cmeR0FkXs4pru/JxaQ=';
const appOrigin='https://lasapcpcnx.netsmartcloud.com';
// Optional public monitoring scripts. AUTH keeps the SDK absent while defining only
// its empty namespace, which the application explicitly checks before initialization.
export const BILLING_MONITOR_URLS=Object.freeze(['observer','boomerang','guardiant','rt','navtiming','errors','auto-xhr','spa','history'].map(name=>appOrigin+'/assets/js/vendor/'+name+'.js'));
export const BILLING_MONITOR_EMPTY_NAMESPACE='globalThis.BOOMR = Object.freeze({});';
export function verifyBillingStatic(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length!==89493)throw Error('BILLING_STATIC_ASSET_INVALID');
  const hash=createHash('sha256').update(bytes);
  if(hash.copy().digest('hex')!==BILLING_JQUERY_SHA256||'sha256-'+hash.digest('base64')!==BILLING_JQUERY_SRI)throw Error('BILLING_STATIC_ASSET_INVALID');
}
function ownedFrame(req,context){
  try{
    const frame=req.frame(),page=frame.page();
    if(page.context()!==context||page.isClosed()||frame.isDetached())return false;
    let last=null;
    for(let f=frame;f;f=f.parentFrame()){
      if(f.page()!==page||f.isDetached())return false;
      const u=new URL(f.url());if(u.origin!==appOrigin||u.username||u.password)return false;
      last=f;
    }
    return last===page.mainFrame();
  }catch{return false;}
}
export function billingStatic(context){
  let body;
  try{body=readFileSync(new URL('./billing-jquery-3.5.0.min.js',import.meta.url));verifyBillingStatic(body);}
  catch{throw Error('BILLING_STATIC_ASSET_INVALID');}
  return req=>{
    if(req.method()!=='GET')return null;
    const jquery=req.url()===BILLING_JQUERY_URL&&req.resourceType()==='script';
    const font=req.url()===BILLING_FONT_URL&&req.resourceType()==='stylesheet';
    const monitor=req.resourceType()==='script'&&BILLING_MONITOR_URLS.includes(req.url());
    if((!jquery&&!font&&!monitor)||!ownedFrame(req,context))return null;
    return {status:200,contentType:font?'text/css; charset=utf-8':'application/javascript; charset=utf-8',headers:{'access-control-allow-origin':appOrigin,'cache-control':'no-store','x-content-type-options':'nosniff'},body:jquery?Buffer.from(body):monitor&&req.url()===BILLING_MONITOR_URLS[1]?BILLING_MONITOR_EMPTY_NAMESPACE:''};
  };
}

// Bundled jQuery copyright/license banner is unchanged. Full MIT notice, source and hash: README.md.
