import './test-routing-exemption.mjs';
// Synthetic offline Chrome regression. Run: node this-file.mjs [candidate-app-directory].
// No service/lease/state access; all page requests are locally fulfilled and outbound routing is disabled.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const app=path.resolve(process.argv[2]||path.dirname(fileURLToPath(import.meta.url)));
const hashes=()=>Object.fromEntries(['report.mjs','browser-workers.mjs'].map(n=>[n,createHash('sha256').update(readFileSync(path.join(app,n))).digest('hex')]));
const before=hashes(),{chromium}=createRequire(path.join(app,'package.json'))('playwright');
const {Runner,origin}=await import(pathToFileURL(path.join(app,'report.mjs'))),{BrowserWorkers}=await import(pathToFileURL(path.join(app,'browser-workers.mjs')));
const exe=[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],'C:/Program Files','C:/Program Files (x86)'].filter(Boolean).map(p=>path.join(p,'Google/Chrome/Application/chrome.exe')).find(existsSync);
assert.ok(exe,'Installed test Chrome required');process.env.SystemRoot||='C:/Windows';process.env.WINDIR||='C:/Windows';
const browser=await chromium.launch({executablePath:exe,headless:true,args:['--pcnx-offline-review-01716','--disable-background-networking','--disable-component-update','--disable-sync','--no-pings','--disable-quic','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']}),results=[];
try{
 for(const kind of ['clean','late_route','late_modal','late_hidden_dialog','late_zero_logout','late_contents_dialog','late_hidden_logout','late_inert_logout','late_labelled_logout','password','otp']){
  const ctx=await browser.newContext();await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body><div>AVPM | DIVI | SYNTHETIC</div><button>Logout</button></body>'}));
  const a=await ctx.newPage(),b=await ctx.newPage();await a.goto(origin+'/#/home');await b.goto(origin+'/#/home');
  if(kind==='password'||kind==='otp')await a.evaluate(k=>{const i=document.createElement('input');if(k==='password')i.type='password';else i.autocomplete='one-time-code';document.body.appendChild(i);},kind);
  let bReads=0;
  if(kind.startsWith('late_')){
   const locator=b.locator.bind(b);b.locator=(s,o)=>{const l=locator(s,o);if(s==='body'){const inner=l.innerText.bind(l);l.innerText=async(...args)=>{
    // Mutate A only during B's SECOND auth-body read, after A's final full proof.
    if(++bReads===2)await a.evaluate(k=>{if(k==='late_route')location.hash='/form/SYNTHETIC';else if(k==='late_hidden_logout')document.querySelector('button').setAttribute('aria-hidden','true');else if(k==='late_inert_logout')document.querySelector('button').inert=true;else if(k==='late_labelled_logout'){const b=document.querySelector('button'),l=document.createElement('span');l.id='synthetic_label';l.textContent='Not logout';document.body.append(l);b.setAttribute('aria-label','Logout');b.setAttribute('aria-labelledby',l.id);}else if(k==='late_zero_logout'){const b=document.querySelector('button');b.style.cssText='width:0;height:0;padding:0;border:0;overflow:hidden';}else{const d=document.createElement(k==='late_hidden_dialog'?'dialog':'div');d.setAttribute('role','dialog');d.textContent='Synthetic modal';if(k==='late_contents_dialog'){d.style.display='contents';const child=document.createElement('span');child.textContent='Visible synthetic dialog';d.appendChild(child);}if(k==='late_hidden_dialog'){d.open=true;d.style.display='none';}document.body.appendChild(d);}},kind);
    return inner(...args);
   };}return l;};
  }
  const r=new Runner('unused');r.ctx=ctx;r.page=b;r.taskAuthInvalid={context:ctx,anchor:a};r.passwordSubmission={synthetic:true};r.taskSeed={synthetic:true};r.authPending=true;
  const marker=r.taskAuthInvalid,pw=r.passwordSubmission,seed=r.taskSeed;let closed=0;
  r.close=async({context=r.ctx}={})=>{assert.equal(r.ctx,context);const page=r.page;await context.close();if(r.ctx===context&&r.page===page){r.ctx=null;r.page=null;}closed++;};
  const w=new BrowserWorkers(r);w.keep('synthetic',r,'preserved');assert.equal(await r.isAuthenticated(a),false);
  const ok=await w.reviewResolved();assert.equal(ok,kind==='clean',kind);assert.equal(closed,kind==='clean'?1:0,kind);
  assert.equal(r.taskAuthInvalid,marker);assert.equal(r.passwordSubmission,pw);assert.equal(r.taskSeed,seed);assert.equal(r.authPending,true);
  results.push({kind,ok,closed,held:w.held.size,bReads,statePreserved:true});await ctx.close();
 }
}finally{await browser.close();}
assert.deepEqual(hashes(),before,'Candidate changed during native proof');
console.log(JSON.stringify({status:'NATIVE_TEARDOWN_REVIEW_PASSED',hashes:before,results}));
