import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Runner, ReportError, validate, provider, programs } from './report.mjs';
import { Vault } from './vault.mjs';
import { publicReports } from './catalog.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';
import { inquire, dates } from './inquiry.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {readDocuments} from './document-store.mjs';
import {dataOptions,liveRequest,jobData} from './live-data.mjs';
import {openArchive} from './archive-bridge.mjs';
import {fetchRequest,fetched} from './cached-fetch.mjs';
import {openWorkflows,workflowRequest} from './workflow-bridge.mjs';
import {ComparisonWorker} from './comparison-worker.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
export async function createServer({ port = 4127, stateDir = path.resolve(root, '../../work/pcnx-runner'), downloads = path.join(root, 'downloads'), runner, inquiry, workflowBridge, token = randomBytes(32).toString('hex') } = {}) {
  runner ||= new Runner(downloads);
  const privateDir = path.join(stateDir, 'private');
  await new Vault(privateDir).secure();
  const store = new Store(path.join(privateDir, 'reports.sqlite'));
  const archive = await openArchive(store,privateDir);
  const workflows = workflowBridge ?? await openWorkflows(privateDir);
  const comparisons = new ComparisonWorker(path.join(privateDir,'reports.sqlite'));
  const runInquiry = inquiry || (async (f,id) => {
    const dir=path.join(privateDir,'inquiries',id),r=await inquire({PATID:f.patid,month:f.month},undefined,dir);
    if (r.error?.includes('sign-in')) throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);
    if (!r.request_scope_verified || !r.identity_verified || !['Active Medicaid','Inactive Medicaid'].includes(r.coverage)) throw new ReportError('INQUIRY_REVIEW_REQUIRED','Historical inquiry could not be verified. Private evidence is retained; no count or chart change was made.',422);
    const file=path.join(dir,`${f.month}_${f.patid}.json`);
    return {patid:f.patid,month:f.month,coverage:r.coverage,other_payer:r.other_payer,county_code:r.county_code,aid_code:r.aid_code,agency_episode_covers_month_end:r.agency_episode_covers_month_end,request_scope_verified:true,identity_verified:true,posted:false,source_file:file,sha256:createHash('sha256').update(await readFile(file)).digest('hex'),completed_at:r.completed_at};
  });
  const queue = new Queue(store, runner, downloads, runInquiry);
  const reviewPaused=()=>queue.paused&&queue.pauseReason==='report_review';
  const pauseStatus=()=>({paused_for_sign_in:queue.paused&&!reviewPaused()||store.count(['waiting_sign_in'])>0,paused_for_report_review:reviewPaused()});
  const reviewMessage='Review the report date warning in the dedicated PCNX window and return to Home before using Connect PCNX to resume queued reports.';
  const resumeVerified=async()=>{const reviewed=reviewPaused();if(reviewed&&!await runner.reportReviewResolved?.())throw new ReportError('REPORT_DATE_REVIEW_REQUIRED',reviewMessage,409);queue.resume({reviewed});};
  queue.documents=(v,id,update)=>documents(runner,v,id,path.join(privateDir,'documents'),update,store);
  let connecting = false, app, verificationTimer;
  const watchVerification=()=>{
    clearTimeout(verificationTimer);
    verificationTimer=setTimeout(async()=>{
      if(queue.closing)return;
      if(queue.busy||connecting){watchVerification();return;}
      connecting=true;
      try{
        const status=await runner.finishVerification();
        if(status.state==='ready'){await resumeVerified();return;}
        if(status.state==='closed')return;
      }catch{ return; } // Preserve the window and paused jobs on an unexpected state.
      finally{connecting=false;}
      watchVerification();
    },2000);verificationTimer.unref();
  };
  const readBody = async (req,maxBytes=16384) => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new ReportError('INVALID_REQUEST', 'Use Content-Type: application/json.', 415);
    const chunks=[];let size=0;
    for await (const c of req) { size+=c.length; if (size > maxBytes) throw new ReportError('REQUEST_TOO_LARGE', `Request exceeds ${maxBytes/1024} KB.`, 413);chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ReportError('INVALID_JSON', 'Invalid JSON.'); }
  };
  const assets = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
  const server = http.createServer(async (req, res) => {
    const host = `127.0.0.1:${server.address().port}`;
    const base = `http://${host}`;
    let acceptedId;
    const send = (code, body) => { if(archive&&body?.id&&store.batch(body.id))body={...body,database:archive.receipt(body.id)};res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const waitJob=async(id,ms)=>{
      if(!ms)return;
      const ctl=new AbortController(),abort=()=>ctl.abort();res.once('close',abort);
      try{if(res.destroyed)ctl.abort();await queue.wait(id,{timeoutMs:ms,signal:ctl.signal});}
      finally{res.off('close',abort);}
    };
    const sendData=data=>send(data.state==='complete'?200:['queued','running'].includes(data.state)?202:data.state==='waiting_sign_in'?409:502,data);
    const sendFile = async job => {
      const file = path.join(downloads, job.result.name);
      const info = await stat(file);
      if (job.result.warnings?.length) res.setHeader('X-PCNX-Date-Scope-Review', 'required');
      res.writeHead(200, { 'Content-Type': job.result.format === 'csv' ? `text/csv; charset=${job.result.charset || 'utf-8'}` : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Length': info.size, 'Content-Disposition': `attachment; filename="${job.result.name}"`, 'X-PCNX-Job': job.id });
      createReadStream(file).on('error', () => res.destroy()).pipe(res);
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (req.headers.host !== host || req.headers.origin && req.headers.origin !== base)
        throw new ReportError('FORBIDDEN', 'Only this local application may use the endpoint.', 403);
      const u = new URL(req.url, base);
      if (req.method === 'GET' && assets[u.pathname]) {
        const [name, type] = assets[u.pathname];
        res.setHeader('Content-Type', `${type}; charset=utf-8`);
        const content = await readFile(path.join(root, name));
        res.end(content); return;
      }
      const supplied = Buffer.from(req.headers['x-pcnx-token'] || '');
      const expected = Buffer.from(token);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        throw new ReportError('UNAUTHORIZED', 'Open the app using Start PCNX Reports, or supply X-PCNX-Token.', 401);
      if(queue.closing&&req.method==='POST')throw new ReportError('STOPPING','Service is stopping. Retry after it restarts.',503);
      if (req.method === 'GET' && u.pathname === '/api/reports') {
        send(200, { provider, programs, reports: publicReports() }); return;
      }
      if (req.method === 'GET' && u.pathname === '/api/health') {
        send(200, { version: '0.14.7', state: 'available', ...pauseStatus(), queued: store.count(['queued']) }); return;
      }
      if (req.method === 'GET' && u.pathname === '/api/data/snapshots') { send(200, { snapshots: store.snapshots() }); return; }
      if(req.method==='GET'&&u.pathname==='/api/archive/status'){send(200,archive?.status()??{enabled:false});return;}
      if(req.method==='GET'&&u.pathname==='/api/workflows/status'){send(200,workflows?.status()??{enabled:false,reason:'Divine workflow integration is not configured.'});return;}
      if(req.method==='POST'&&u.pathname==='/api/workflows'){
        const v=workflowRequest(await readBody(req,512*1024));
        if(!workflows)throw new ReportError('WORKFLOW_UNAVAILABLE','Configure the Divine database workflow bridge before starting a workflow.',503);
        send(200,await workflows.request(v));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/readiness'){
        send(200,(await import('./source-readiness.mjs')).sourceReadiness(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/source-set'){
        send(200,(await import('./source-set.mjs')).sourceSet(store,await readBody(req,128*1024),archive));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/cohort'){
        send(200,(await import('./patient-cohort.mjs')).patientCohort(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/activity'){
        send(200,(await import('./patient-activity.mjs')).patientActivity(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/authorization-review'){
        send(200,(await import('./authorization-review.mjs')).authorizationReview(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/changes'){
        send(200,await comparisons.request(await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/jobs/read'){
        send(200,(await import('./jobs-read.mjs')).jobsRead(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/documents'){
        const j=await (await import('./document-cache.mjs')).submitDocuments(store,queue,path.join(privateDir,'documents'),await readBody(req));send(j.state==='complete'?200:202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/documents/read'){
        send(200,await readDocuments(store,path.join(privateDir,'documents'),await readBody(req)));return;
      }
      if(req.method==='POST'&&['/api/patient/data','/api/patient/overview','/api/patient/ids'].includes(u.pathname)){
        const {patientData,patientOverview,patientIds}=await import('./patient-data.mjs');
        const fn={'/api/patient/data':patientData,'/api/patient/overview':patientOverview,'/api/patient/ids':patientIds};send(200,fn[u.pathname](store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/snapshots'){
        send(200,(await import('./document-store.mjs')).patientSnapshots(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/document-coverage'){
        send(200,await (await import('./document-coverage.mjs')).documentCoverage(store,path.join(privateDir,'documents'),await readBody(req)));return;
      }
      if (req.method === 'POST' && u.pathname === '/api/reports/discover') {
        const v=await readBody(req);
        if (!v || Array.isArray(v) || Object.keys(v).some(k=>k!=='report') || !['medication-history','diagnosis-history'].includes(v.report)) throw new ReportError('INVALID_REQUEST','Choose medication-history or diagnosis-history.');
        const j=queue.submit({report:'report-discovery',target:v.report,programs:['ALL'],format:'json'});
        send(202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      if (req.method === 'POST' && u.pathname === '/api/eligibility/inquire') {
        const v=await readBody(req);
        if (!v || Array.isArray(v) || Object.keys(v).some(k=>!['patid','month'].includes(k)) || typeof v.patid!=='string' || !/^\d{1,12}$/.test(v.patid) || typeof v.month!=='string') throw new ReportError('INVALID_REQUEST','Supply only a numeric patid and YYYY-MM month.');
        let d;try {d=dates(v.month);} catch {throw new ReportError('INVALID_REQUEST','Use a valid month within the supported historical year.');}
        const j=queue.submit({report:'historical-eligibility',patid:v.patid,month:v.month,start_date:d.a,end_date:d.z,programs:['ALL'],format:'json'});
        send(202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      if (req.method === 'POST' && ['/api/data/census','/api/data/authorizations','/api/data/eligibility','/api/data/financial-eligibility'].includes(u.pathname)) {
        send(200, store.query(u.pathname.endsWith('/financial-eligibility') ? 'financial-eligibility-change' : u.pathname.endsWith('/census') ? 'census' : u.pathname.endsWith('/eligibility') ? 'county-aid-code' : 'authorization-status', await readBody(req))); return;
      }
      if (req.method === 'POST' && ['/api/data/medications','/api/data/diagnoses'].includes(u.pathname)) {
        send(200,store.history(u.pathname.endsWith('/medications')?'medication-history':'diagnosis-history',await readBody(req)));return;
      }
      if (req.method === 'GET' && u.pathname === '/api/status') {
        const status = reviewPaused()?{state:'report_review_required',message:reviewMessage,...(runner.reportReviewStatus?{report_review_surface:await runner.reportReviewStatus()}: {})}:await runner.status();
        const current = store.first(['running']);
        send(200, { ...status, version: '0.14.7', database_archive:archive?.status()??{enabled:false}, ...pauseStatus(), queued: store.count(['queued']), ...(queue.paused && !reviewPaused() && status.state === 'ready' ? { message: 'Signed in. Click Connect PCNX to save the session and resume queued reports.' } : {}), ...(current ? { current_job: current.id, message: current.message } : {}) }); return;
      }
      if (req.method === 'POST' && u.pathname === '/api/session/open') {
        const v = !req.headers['transfer-encoding'] && (!req.headers['content-length'] || req.headers['content-length'] === '0') ? {} : await readBody(req);
        if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => k !== 'interactive') || v.interactive !== undefined && typeof v.interactive !== 'boolean') throw new ReportError('INVALID_REQUEST','Supply an optional boolean interactive setting.');
        if (queue.busy || connecting) throw new ReportError('BUSY', 'Wait for the current operation to finish.', 409);
        const paused = queue.paused;
        clearTimeout(verificationTimer);
        connecting = true;
        queue.paused = true;
        try {
          if(reviewPaused()&&runner.page&&!runner.page.isClosed()&&!await runner.reportReviewResolved?.())throw new ReportError('REPORT_DATE_REVIEW_REQUIRED',reviewMessage,409);
          const s = await (runner.connect?runner.connect({interactive:v.interactive ?? true}):runner.open({interactive:v.interactive ?? true}));
          if (s.state === 'ready') await resumeVerified();
          else {
            const j = store.first(['queued']);
            if (j) {store.save({ ...j, state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', message: 'Complete required verification. Work resumes automatically when the background session is ready.' });queue.notify(j.id);}
            if(s.session_surface?.browser_visible&&runner.finishVerification)watchVerification();
          }
          send(200,s);
        } catch (e) {
          queue.paused = paused || e.code === 'SIGN_IN_REQUIRED';
          if(e.code==='SIGN_IN_REQUIRED'&&queue.pauseReason!=='report_review')queue.pauseReason='sign_in';
          if (e.code === 'SIGN_IN_REQUIRED') {
            const j = store.first(['queued']);
            if (j) {store.save({...j,state:'waiting_sign_in',code:e.code,message:'Complete required verification. Use Connect PCNX if the verification window is not open.'});queue.notify(j.id);}
          }
          if (!queue.paused) setImmediate(() => queue.pump());
          throw e;
        } finally { connecting = false; }
        return;
      }
      if (req.method === 'POST' && u.pathname === '/api/service/stop') {
        if (queue.busy || connecting) throw new ReportError('BUSY','Wait for the active report before restarting.',409);
        queue.closing=true;
        send(200,{ state: 'stopping' }); setTimeout(() => app.close().catch(() => {}),100); return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/fetch'){
        const f=fetchRequest(store,await readBody(req));
        if(f.plan){send(200,f.plan);return;}
        const j=f.saved||queue.submit(f.filters,f.max_age_minutes);acceptedId=j.id;
        await waitJob(j.id,f.options.wait_ms);
        if(!res.destroyed)sendData(fetched(store,j.id,f.options,!!f.saved||j.reused));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/live'){
        const {filters,options}=liveRequest(await readBody(req)),job=queue.submit(filters,0,{coalesce:false});
        acceptedId=job.id;
        await waitJob(job.id,options.wait_ms);
        if(!res.destroyed)sendData(jobData(store,job.id,options,true));return;
      }
      if (req.method === 'POST' && ['/api/reports/export', '/api/reports/download','/api/data/refresh'].includes(u.pathname)) {
        const direct = u.pathname.endsWith('/download');
        const input = await readBody(req);
        let maxAge = 0;
        let priority='interactive';
        if (u.pathname === '/api/data/refresh') {
          if(!input||typeof input!=='object'||Array.isArray(input))throw new ReportError('INVALID_REQUEST','Send report filters as a JSON object.');
          maxAge = input.max_age_minutes ?? 60;
          if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 1440) throw new ReportError('INVALID_REQUEST','max_age_minutes must be 0–1440.');
          delete input.max_age_minutes;
          priority=input.priority??'interactive';delete input.priority;
          if (input.format && input.format !== 'csv') throw new ReportError('INVALID_REQUEST','Data refresh requires CSV.');
          input.format = 'csv';
        }
        const filters = validate(input);
        const job = queue.submit(filters,maxAge,{priority});
        acceptedId=job.id;
        if (!direct) { send(job.state === 'complete' ? 200 : 202, { ...job, status_url: `/api/jobs/${job.id}` }); return; }
        if (direct) {
          const ctl=new AbortController(),abort=()=>ctl.abort();res.once('close',abort);
          let finished;
          try{if(res.destroyed)ctl.abort();finished=await queue.wait(job.id,{signal:ctl.signal});}finally{res.off('close',abort);}
          if (res.destroyed) return;
          if (finished.state !== 'complete') { send(finished.state === 'waiting_sign_in' ? 409 : 502, { id: job.id, code: finished.code, message: finished.message }); return; }
          await sendFile(finished);
        }
        return;
      }
      const match = u.pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})(\/download|\/export|\/data)?$/);
      if (req.method === 'GET' && match) {
        const job = store.job(match[1]);
        if (!job) throw new ReportError('NOT_FOUND', 'Job not found. Completed files remain in downloads after a restart.', 404);
        if(!match[2]||match[2]==='/data'){
          const args={};for(const [k,v]of u.searchParams){if(!['wait_ms','limit','offset'].includes(k)||Object.hasOwn(args,k)||!/^\d+$/.test(v))throw new ReportError('INVALID_REQUEST','Use distinct integer wait_ms, limit and offset query parameters.');args[k]=Number(v);}
          const options=dataOptions(args);
          if(!match[2]&&(Object.hasOwn(args,'limit')||Object.hasOwn(args,'offset')))throw new ReportError('INVALID_REQUEST','Row paging requires the data endpoint.');
          if(match[2]&&job.filters.format!=='csv')throw new ReportError('UNSUPPORTED_RESULT','This endpoint reads validated CSV report rows.',400);
          await waitJob(job.id,options.wait_ms);if(res.destroyed)return;
          if(match[2])sendData(jobData(store,job.id,options));else send(200,store.job(job.id));return;
        }
        if (job.filters.format === 'json') throw new ReportError('NOT_DOWNLOAD','Read this result through the job endpoint.',400);
        if (job.state !== 'complete') throw new ReportError('NOT_READY', 'The export has not completed.', 409);
        if (match[2] === '/export') {
          const b = store.batch(job.id), source = b ? store.fresh(b) : undefined;
          send(200, { id: job.id, state: job.state, filename: job.result.name, file: source?.source_file, result: job.result, filters: job.filters, source, download_url: job.download_url }); return;
        }
        await sendFile(job); return;
      }
      throw new ReportError('NOT_FOUND', 'Endpoint not found.', 404);
    } catch (e) {
      if(res.destroyed)return;
      if (!res.headersSent) send(e.status || 500, { code: e.code || 'INTERNAL_ERROR', message: e instanceof ReportError ? e.message : 'The local runner could not finish this action. Check that Chrome is installed and restart the app.',...(acceptedId?{id:acceptedId,status_url:`/api/jobs/${acceptedId}`}:{}) });
      else res.end();
    }
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 15000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await writeFile(path.join(privateDir, 'connection.json'), JSON.stringify({ base, token, pid: process.pid }), { mode: 0o600 });
  app = { server, runner, store, queue, archive, workflows, comparisons, token, base, close: async () => { queue.closing = true;clearTimeout(verificationTimer);while(connecting)await new Promise(r=>setTimeout(r,20)); await runner.close(); while (queue.busy) await new Promise(r => setTimeout(r,20)); await workflows?.close();await comparisons.close();server.closeAllConnections(); await new Promise(r => server.close(r)); await archive?.close();store.close(); } };
  setImmediate(() => queue.pump());
  return app;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createServer();
  console.log(`PCNX Report Runner: ${app.base} (local only)`);
  console.log('Use the launcher to open the authenticated control page.');
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await app.close(); process.exit(0); });
}
