import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { envPath } from './paths.mjs';
import { callerSlug } from './caller.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
// Read on each call, not at import: a relative or root-relative env value fails the call with INVALID_CONFIG and never reads a cwd-relative file.
export function connectionFile(env = process.env) {
  if (env.PCNX_CONNECTION_FILE) return envPath('PCNX_CONNECTION_FILE', env);
  return path.resolve(envPath('PCNX_STATE_DIR', env) || path.resolve(root,'../../work/pcnx-runner'),'private/connection.json');
}
const error = (code,message,status) => Object.assign(new Error(message),{code,...(status ? {status} : {})});
const same = (a,b) => a?.base === b?.base && a?.token === b?.token;
// Budget for POST /api/workflows. server.mjs answers a resume still running after WORKFLOW_RESUME_ANSWER_MS, well inside it.
export const WORKFLOW_CLIENT_TIMEOUT_MS = 65000;
const savedReads=new Set(['/api/patient/authorization-review','/api/data/changes','/api/data/readiness','/api/patient/cohort','/api/patient/activity','/api/jobs/read','/api/patient/documents/read','/api/patient/data','/api/patient/overview','/api/patient/ids','/api/patient/snapshots','/api/patient/document-coverage','/api/data/census','/api/data/authorizations','/api/data/eligibility','/api/data/financial-eligibility','/api/data/medications','/api/data/diagnoses']);
for(const p of ['/api/data/plan-reviews','/api/data/draft-documents'])savedReads.add(p); // 0.18.45
// Preflight and snapshot-metadata reads are POSTs that change nothing, so transport failures may be retried.
savedReads.add('/api/data/source-set');
savedReads.add('/api/data/readiness');
savedReads.add('/api/patient/snapshots');
savedReads.add('/api/usage');
savedReads.add('/api/data/changes-since');savedReads.add('/api/data/worklist');savedReads.add('/api/patient/match');
savedReads.add('/api/data/authorization-scope'); // L
export function runLauncher(command,args,{spawn:start=spawn,timeout=90000}={}) {
  return new Promise((resolve,reject)=>{
    let child,timer,settled=false;
    const finish=e=>{if(settled)return;settled=true;clearTimeout(timer);e?reject(e):resolve();};
    const failed=()=>error('SERVICE_UNAVAILABLE','PCNX service launcher failed.');
    try { child=start(command,args,{windowsHide:true,stdio:'ignore'}); }
    catch { finish(failed());return; }
    child.once('error',()=>finish(failed()));
    // Start-Process descendants can retain pipes after PowerShell exits.
    child.once('exit',code=>finish(code===0?null:failed()));
    timer=setTimeout(()=>{finish(error('SERVICE_UNAVAILABLE','PCNX service launcher timed out.'));try{child.kill();}catch{}},timeout);
  });
}
const launch = async () => {
  if (process.env.PCNX_CONNECTION_FILE) throw error('SERVICE_UNAVAILABLE','Local PCNX service is unavailable.');
  await runLauncher('powershell.exe',['-NoProfile','-NonInteractive','-File',path.join(root,'Start.ps1'),'-NoOpen']);
};

// Injected dependencies keep transport/recovery tests isolated from the installed service.
export function createClient({read = () => readFile(connectionFile(),'utf8'), start = launch, fetch:send = globalThis.fetch, timeout = 10000, sessionTimeout = 240000} = {}) {
  let cached, loading, starting, recovering;
  const connection = async () => {
    const c = JSON.parse(await read()), port = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(c?.base)?.[1];
    if (!port || +port < 1 || +port > 65535 || typeof c.token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(c.token)) throw error('INVALID_CONNECTION','Invalid local PCNX connection.');
    return {base:c.base,token:c.token};
  };
  const restart = () => starting ||= (async () => {
    try { await start(); return cached = await connection(); }
    catch { throw error('SERVICE_UNAVAILABLE','PCNX service could not start. Run Start PCNX Reports on this computer.'); }
  })().finally(() => { starting = undefined; });
  // A refused env path is a configuration error: do not start the service to paper over it.
  const get = () => cached ? Promise.resolve(cached) : loading ||= connection().catch(e => e?.code === 'INVALID_CONFIG' ? Promise.reject(e) : restart()).then(c => cached = c).finally(() => { loading = undefined; });
  const recover = (c,refused = false) => {
    if (cached && !same(c,cached)) return Promise.resolve(cached);
    return recovering ||= (async () => {
      let fresh;
      try { fresh = await connection(); } catch {}
      if (fresh && !same(c,fresh)) return cached = fresh;
      return refused ? restart() : (cached = fresh || c);
    })().finally(() => { recovering = undefined; });
  };
  const transportError = (signal,post) => error(signal.aborted ? 'REQUEST_TIMEOUT' : 'TRANSPORT_ERROR',
    `Local PCNX request ${signal.aborted ? 'timed out' : 'failed'}.${post ? ' A submitted job may still have been accepted; check job status before resubmitting.' : ' Retry the request or run Start PCNX Reports.'}`);

  // callTimeout overrides the default for one call; wait_ms requests pass wait_ms + allowance.
  // requestedBy (0.18.45) is sent as X-PCNX-Requested-By, a usage label only.
  return async (url,body,{timeout:callTimeout,requestedBy}={}) => {
    const caller = callerSlug(requestedBy);
    let payload;
    try { payload = body === undefined ? undefined : JSON.stringify(body); }
    catch { throw error('INVALID_REQUEST','Local PCNX request could not be serialized.'); }
    const post = body !== undefined,unsafe=post&&!savedReads.has(url);
    let c = await get();
    for (let attempt = 0; attempt < 2; attempt++) {
      const signal = AbortSignal.timeout(callTimeout ?? (url === '/api/session/open' ? sessionTimeout : url === '/api/workflows' ? Math.max(timeout,WORKFLOW_CLIENT_TIMEOUT_MS) : timeout));
      let r;
      try {
        r = await send(c.base + url,{method:post ? 'POST' : 'GET',headers:{'X-PCNX-Token':c.token,...(post ? {'Content-Type':'application/json'} : {}),...(caller ? {'X-PCNX-Requested-By':caller} : {})},body:payload,signal,redirect:'error'});
      } catch (e) {
        // A refusal occurs before delivery. Other POST failures may follow acceptance.
        const refused = e?.cause?.code === 'ECONNREFUSED';
        if (!attempt && !signal.aborted && (!unsafe || refused)) { c = await recover(c,refused); continue; }
        if (same(c,cached)) cached = undefined;
        throw transportError(signal,unsafe);
      }
      // Authentication is checked before the service handles a request, so a 401 is safe to retry.
      if (r.status === 401 && !attempt) {
        const fresh = await recover(c);
        if (!same(c,fresh)) { await r.body?.cancel().catch(() => {}); c = fresh; continue; }
      }
      let d;
      try { d = await r.json(); }
      catch (e) {
        if (signal.aborted) throw transportError(signal,unsafe);
        if(['UND_ERR_SOCKET','ECONNRESET','ECONNABORTED','EPIPE'].includes(e?.cause?.code)) {
          if(!attempt&&!unsafe){c=await recover(c);continue;}
          throw transportError(signal,unsafe);
        }
        throw error(r.ok ? 'INVALID_RESPONSE' : 'HTTP_ERROR',r.ok ? 'Local PCNX service returned an invalid JSON response.' : `Local PCNX request failed (HTTP ${r.status}).`,r.status);
      }
      if (!r.ok) {
        const message = typeof d?.message === 'string' ? d.message.split(c.token).join('[redacted]').split(c.base).join('[local service]').slice(0,500) : `Local PCNX request failed (HTTP ${r.status}).`;
        const code = typeof d?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(d.code) && !d.code.includes(c.token) ? d.code : 'HTTP_ERROR';
        const e=error(code,message,r.status);
        // Only a whole number of seconds in the documented range is carried; anything else is dropped.
        if(Number.isSafeInteger(d?.retry_after_seconds)&&d.retry_after_seconds>=1&&d.retry_after_seconds<=3600)e.retry_after_seconds=d.retry_after_seconds;
        if(typeof d?.id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(d.id))e.job_id=d.id;
        throw e;
      }
      return d;
    }
  };
}

export const api = createClient();
