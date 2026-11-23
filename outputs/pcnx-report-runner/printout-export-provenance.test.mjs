import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir,mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {origin,provider} from './report.mjs';
import {printout} from './document-printout.mjs';
import {originalViewerPages,viewerOrigin} from './report-viewer-proof.mjs';

const v={form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-09'};
const identity={patid:'123',name:'ALPHA EXAMPLE'};
const url=viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?synthetic';
const offline=['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
  '--disable-quic','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND'];

test('printout accepts a pinned Process handler and holds unverified or conflicting output', {timeout:120000}, async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:offline});
  t.after(()=>browser.close());
  const source=await browser.newPage();
  const pdf=async (patid,body)=>{
    await source.setContent(`<p>PROGRESS NOTE PRINTOUT</p>
      <p>Parameters Selected: Patient: EXAMPLE,ALPHA (${patid}), Date Range: 7/8/2026 - 7/9/2026</p>
      <p>Provider: ${provider}</p><p>Patient Name (PATID): EXAMPLE,ALPHA (${patid})</p>
      <p>Date of Service: 07/08/2026</p><p>${body}</p>`);
    return source.pdf();
  };
  const current=await pdf('123','CURRENT SYNTHETIC NOTE'),stale=await pdf('123','PREVIOUS SYNTHETIC NOTE');
  const wrong=await pdf('456','CONFLICTING SYNTHETIC NOTE');
  await source.close();
  for(const mode of ['inline','bound blank','unbound blank','stale fills blank','listener','delegated listener','stale listener microtask','old same-scope PDF after no-op OK','wrong patient from bound blank'])await t.test(mode,async t=>{
    const old=mode.startsWith('old'),unbound=mode==='unbound blank',staleBlank=mode==='stale fills blank',conflict=mode.startsWith('wrong');
    const ctx=await browser.newContext({acceptDownloads:true,serviceWorkers:'block'});
    const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-printout-origin-'));
    t.after(async()=>{await ctx.close();await rm(dir,{recursive:true,force:true});});
    const hit=[];
    const bound=mode==='bound blank'||conflict;
    const listener=mode.includes('listener'),staleListener=mode==='stale listener microtask';
    const open=bound?`window.open('about:blank','syntheticPrintout');window.open(${JSON.stringify(url)},'syntheticPrintout')`:
      unbound?`const p=window.open('about:blank');setTimeout(()=>{p.location=${JSON.stringify(url)}},80)`:
      staleBlank?"window.pending=window.open('about:blank')":staleListener?'releaseOld()':`window.open(${JSON.stringify(url)})`;
    const earlier=staleListener?`let releaseOld;new Promise(resolve=>{releaseOld=resolve}).then(()=>window.open(${JSON.stringify(url+'-old')}));`:
      staleBlank?`const prior=setInterval(()=>{if(window.pending){clearInterval(prior);window.pending.location=${JSON.stringify(url+'-old')}}},25);`:'';
    const bind=mode==='delegated listener'?'document.addEventListener("click",e=>{if(e.target===process)openViewer()})':
      listener?'process.addEventListener("click",openViewer)':'process.onclick=openViewer';
    const form=`<input aria-label="PATID search" value="EXAMPLE,ALPHA (123)">
      <button>Select Provider(s) Clear</button><div role="option" class="ui-state-highlight">${provider}</div>
      <input aria-label="Start Date date"><input aria-label="End Date date"><button id="process">Process</button>
      <script>${earlier}function openViewer(){${open}};${bind}</script>`;
    const toolbar=`<button onclick="document.querySelector('#options').hidden=false">Export</button>
      <iframe id="report_iframe" src="/heading"></iframe><div hidden id="options">
      <select id="FormatOptions"><option>Adobe Acrobat (PDF)</option></select>
      <button onclick="${old?'window.oldReady=true':"location.href='/download'"}">OK</button></div>
      ${old?"<script>const previous=setInterval(()=>{if(window.oldReady){clearInterval(previous);location.href='/download?previous'}},20)</script>":''}`;
    await ctx.routeWebSocket('**/*',ws=>ws.close());
    await ctx.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.pathname==='/download'){
        hit.push(u.search);
        return route.fulfill({contentType:'application/pdf',headers:{'Content-Disposition':'attachment; filename=fixture.pdf'},
          body:conflict?wrong:old||staleBlank||staleListener?stale:current});
      }
      return route.fulfill({contentType:'text/html',body:u.origin===origin?form:u.pathname==='/controls'?toolbar:
        u.pathname==='/heading'?'<p>Synthetic report</p>':'<iframe id="Viewer" src="/controls"></iframe>'});
    });
    const page=await ctx.newPage();
    await page.goto(origin+'/#/printout');
    const r={page,ctx};
    const prior=old?ctx.waitForEvent('request',{predicate:req=>req.url().endsWith('/download?previous'),timeout:8000}):null;
    prior?.catch(()=>{});
    const result=printout(r,v,'fixture',dir,identity,()=>{});
    if(old||conflict||staleBlank||unbound||listener){
      const reason=listener?'viewer_process_unverified':unbound||staleBlank?'viewer_attempt_unverified':
        conflict?'catalog_result_mismatch':'download_origin_unverified';
      await assert.rejects(result,{code:conflict?'DOCUMENT_IDENTITY_REVIEW':'WORKER_REVIEW_REQUIRED',review_reason:reason,worker_review_required:true,preserve_viewer:true});
      await prior;
      const [viewer]=originalViewerPages(r,ctx);
      assert.ok(viewer&&!viewer.isClosed());
      assert.equal(await viewer.opener(),page);
      const files=await readdir(dir);
      if(!conflict)assert.deepEqual(files,[]);
      else assert.equal(JSON.parse(await readFile(path.join(dir,'fixture.printout-review.json'),'utf8')).code,'DOCUMENT_IDENTITY_REVIEW');
    }else{
      const data=await result;
      assert.equal(data.document_identity_verified,true);
      assert.equal(data.verification.parameters_verified,true);
      assert.deepEqual(await readFile(data.pdf.source_file),current);
      assert.deepEqual(ctx.pages(),[page]);
    }
    assert.deepEqual(hit,unbound||staleBlank||listener?[]:[old?'?previous':'']);
  });
});
