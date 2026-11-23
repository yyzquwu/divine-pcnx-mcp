import {AsyncLocalStorage} from 'node:async_hooks';

// 0.18.45: caller attribution. requested_by is a short lowercase label stored on jobs and usage events only.
// It never takes part in the request key, so it can never split or merge jobs, and an unknown or malformed
// label is recorded as "unknown" (or normalized), never rejected.
export const CALLER_HEADER='x-pcnx-requested-by';
export const UNKNOWN='unknown';
export function callerSlug(v) {
  if(typeof v!=='string')return null;
  const s=v.slice(0,200).toLowerCase().replace(/[^a-z0-9._-]+/g,'-').replace(/[-._]{2,}/g,m=>m[0]).replace(/^[-._]+/,'').slice(0,48).replace(/[-._]+$/,'');
  return s||null;
}
const scope=new AsyncLocalStorage();
// One HTTP request is one scope; the header gives its default, a body requested_by overrides it.
export const withCaller=(by,fn)=>scope.run({by:callerSlug(by)??UNKNOWN},fn);
export const currentCaller=()=>scope.getStore()?.by??UNKNOWN;
// Removes requested_by from a parsed JSON body (so strict route validation never sees it) and applies it.
export function takeBodyCaller(v) {
  if(v&&typeof v==='object'&&!Array.isArray(v)&&Object.hasOwn(v,'requested_by')){
    const s=callerSlug(v.requested_by),st=scope.getStore();
    delete v.requested_by;
    if(s&&st)st.by=s;
  }
  return v;
}
