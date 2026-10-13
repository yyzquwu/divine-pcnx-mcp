import {randomUUID} from 'node:crypto';

const origins=new Set(['https://lasapcpcnx.netsmartcloud.com','https://auth.netsmartcloud.com','https://login.microsoftonline.com']);
const marker='__pcnx_runner_session_restore_v2';
export const sessionOrigin=url=>{try{const origin=new URL(url).origin;return origins.has(origin)?origin:null;}catch{return null;}};
const entries=value=>Array.isArray(value)&&value.length<=2000&&value.every(v=>Array.isArray(v)&&v.length===2&&v.every(x=>typeof x==='string'))&&Buffer.byteLength(JSON.stringify(value))<=2*1024*1024;

export function sessionState(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  if(Object.hasOwn(value,'version')&&value.version!==2)return null;
  const state=value.version===2?value.storage_state:value;
  if(!state||!Array.isArray(state.cookies)||!Array.isArray(state.origins))return null;
  if(state.cookies.some(c=>!c||!['name','value','domain','path'].every(k=>typeof c[k]==='string')||!Number.isFinite(c.expires)||typeof c.httpOnly!=='boolean'||typeof c.secure!=='boolean'||!['Strict','Lax','None'].includes(c.sameSite)))return null;
  if(state.origins.some(o=>!o||typeof o.origin!=='string'||!Array.isArray(o.localStorage)||o.localStorage.some(v=>!v||typeof v.name!=='string'||typeof v.value!=='string')))return null;
  const storage={};
  if(value.version===2){
    if(!value.session_storage||typeof value.session_storage!=='object'||Array.isArray(value.session_storage))return null;
    for(const [origin,values]of Object.entries(value.session_storage)){if(!origins.has(origin)||!entries(values))return null;storage[origin]=values.filter(([key])=>key!==marker);}
  }
  return {version:2,storage_state:state,session_storage:storage};
}

export async function sessionStorage(context,preferred,{pages=context.pages()}={}){
  const out={};
  for(const page of [...new Set([preferred,...pages].filter(Boolean))]){
    if(page.isClosed())continue;
    const origin=sessionOrigin(page.url());if(!origin||Object.hasOwn(out,origin))continue;
    const data=await page.evaluate(key=>({origin:location.origin,entries:Object.entries(window.sessionStorage).filter(([name])=>name!==key)}),marker).catch(()=>null);
    if(data?.origin!==origin){if(page===preferred)throw new Error('The authenticated page session could not be captured.');continue;}
    if(!entries(data.entries))throw new Error('Session storage exceeds the supported bounds.');
    out[origin]=data.entries;
  }
  return out;
}

export async function captureSession(context,page,options){
  return {version:2,storage_state:await context.storageState({indexedDB:true}),session_storage:await sessionStorage(context,page,options)};
}

export async function installSessionStorage(target,storage,{replace=false}={}){
  const nonce=randomUUID();
  await target.addInitScript(({storage,marker,nonce,replace})=>{
    const values=storage[location.origin];if(!values)return;
    try{
      const prior=sessionStorage.getItem(marker);
      if(prior===nonce||(!replace&&prior))return;
      // A task page may inherit an older context initializer. Its first load
      // receives the anchor's current values; later navigations retain refreshes.
      if(replace)sessionStorage.clear();
      for(const [key,value]of values)if(replace||sessionStorage.getItem(key)===null)sessionStorage.setItem(key,value);
      sessionStorage.setItem(marker,nonce);
    }catch{/* Browser restrictions are surfaced by subsequent authentication checks. */}
  },{storage,marker,nonce,replace});
}
