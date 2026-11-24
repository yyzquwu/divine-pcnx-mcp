import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import {mkdtemp,mkdir,rm,readFile,writeFile,open,stat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {BillingKernel} from './billing-kernel.mjs';
import {BillingLifetime,installBillingToken} from './billing-lifetime.mjs';
import {billingEnterprise,autoSignIn} from './auth.mjs';
import {retainUnverified,receiveBillingFile,verifyFile} from './billing-export.mjs';
import {createServer} from './server.mjs';
import {Vault} from './vault.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {BILLING_EXPORTS} from './billing-expected.mjs';
import {crc32} from 'node:zlib';

const owner={instance:'synthetic-service',pid:111,born:'2026-10-24T01:00:00.000Z'};
const temp=async t=>{const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-r9-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;};
test('lease acquisition releases a mismatched guardian identity before accepting work',async t=>{
  const dir=await temp(t);
  for(const wrong of ['instance','pid','born']){
    let released=false;
    const k=new BillingKernel(async(mode,{owner:claim})=>{
      assert.equal(mode,'lease');
      return {locked:true,owner:{...claim,born:owner.born,[wrong]:wrong==='pid'?0:'invalid'},
        close:async()=>{released=true;}};
    });
    await assert.rejects(k.lease(dir),{code:'BILLING_SESSION_CLOSE_FAILED'});
    assert.equal(released,true);assert.equal(k.guardian,null);
  }
});
// A complete fake kernel: identity and job membership are independent of synthetic recycled parent PIDs.
function kernel(){
  const jobs=new Map(),processes=new Map(),calls=[],locks=new Set();let live=true;
  processes.set(owner.pid,{...owner});
  const k=new BillingKernel(async(mode,v)=>{
    if(mode==='identity')return processes.get(v.pid)??null;
    if(mode==='lease'){
      if(locks.has(v.file))throw Error('INSTANCE_LOCKED');locks.add(v.file);
      return{locked:true,owner:{...v.owner,born:processes.get(v.owner.pid).born},exited:()=>!live,close:()=>{for(const ps of jobs.values())ps.clear();locks.delete(v.file);live=false;},request:async(mode,v)=>{
        calls.push({mode,...v});
        if(mode==='launch'){jobs.set(v.marker,new Set([500,501]));return{contained:true};}
        if(mode==='terminate')jobs.get(v.marker)?.clear();
        if(mode==='finish'){assert.equal(jobs.get(v.marker)?.size??0,0);jobs.delete(v.marker);return{finished:true};}
        return{active:jobs.get(v.marker)?.size??0};
      }};
    }
    throw Error('Unexpected kernel operation');
  });
  // identity(process.pid) is synthetic too; no process inspection or signal occurs.
  processes.set(process.pid,{pid:process.pid,born:owner.born});
  return {k,jobs,processes,calls,locks};
}
async function lifetime(t){const dir=await temp(t),f=kernel(),lease=await f.k.lease(dir);t.after(lease.release);const opts={kernel:f.k,owner:lease.owner,valid:lease.valid};return{...f,dir,lease,opts,life:new BillingLifetime(dir,opts)};}

for(const stranger of ['older browser with recycled parent','dead-parent node.exe','live connector node.exe','unmarked chrome.exe','explorer.exe','wrong executable with copied marker'])test('r9 Job containment excludes '+stranger,async t=>{
  const f=await lifetime(t),row=f.life.begin('synthetic');
  const foreign={pid:900,parent:500,born:'1900-01-01',name:stranger,marker:row.marker};f.processes.set(900,foreign);
  f.jobs.set(row.marker,new Set([500,501]));await f.life.register(row);
  await f.life.terminate(row);assert.equal(await f.life.dead(row),true);await f.life.finish(row);
  assert.equal(f.processes.get(900),foreign);assert.equal(f.life.unresolved(),false);
  assert.deepEqual(f.calls.filter(c=>c.mode==='terminate').map(c=>c.marker),[row.marker]);
});
test('r9 recycled child PID in a different job survives exact job termination',async t=>{
  const f=await lifetime(t),row=f.life.begin('one'),other=randomUUID();f.jobs.set(row.marker,new Set([5]));f.jobs.set(other,new Set([6]));
  row.pids=[{pid:6,born:'stale'}];await f.life.terminate(row);assert.deepEqual([...f.jobs.get(other)],[6]);
});
for(const mode of ['live','missing','uncertain','malformed'])test('r9 orphan recovery holds on '+mode+' owner evidence',async t=>{
  const f=await lifetime(t),row=f.life.begin('old');f.jobs.set(row.marker,new Set([5]));
  if(mode==='missing')delete row.owner;
  if(mode==='uncertain')f.k.identity=async()=>{throw Error('access denied');};
  if(mode==='malformed')f.k.identity=async()=>({pid:row.owner.pid});
  f.life.save();const next=new BillingLifetime(f.dir,f.opts);
  await assert.rejects(next.recover());assert.equal(next.unresolved(),true);assert.equal(f.calls.some(c=>c.mode==='terminate'),false);
});
for(const recycled of [false,true])test('r9 dead owner recovery including PID reuse '+recycled,async t=>{
  const f=await lifetime(t),row=f.life.begin('old');f.jobs.set(row.marker,new Set([5]));
  if(recycled)f.processes.set(row.owner.pid,{pid:row.owner.pid,born:'2026-10-24T02:00:00.000Z'});else f.processes.delete(row.owner.pid);
  const next=new BillingLifetime(f.dir,f.opts);assert.equal(await next.recover(),true);assert.equal(next.unresolved(),false);
});
test('r9 legacy PID journals are held without a kill',async t=>{
  const f=await lifetime(t),row=f.life.begin('old');delete row.containment;f.processes.delete(row.owner.pid);f.life.save();
  await assert.rejects(new BillingLifetime(f.dir,f.opts).recover());assert.equal(f.calls.length,0);
});
test('r9 failed termination remains sticky across resume and restart',async t=>{
  const f=await lifetime(t),row=f.life.begin('old');f.jobs.set(row.marker,new Set([5]));f.processes.delete(row.owner.pid);
  f.k.terminate=async()=>{throw Error('synthetic refusal');};await assert.rejects(f.life.recover());assert.throws(()=>f.life.begin('new'));
  assert.equal(new BillingLifetime(f.dir,f.opts).unresolved(),true);
});
test('r9 guardian releases jobs before releasing the instance lock',async t=>{
  const f=await lifetime(t),row=f.life.begin('old');f.jobs.set(row.marker,new Set([5]));f.lease.release();
  assert.equal(f.jobs.get(row.marker).size,0);assert.equal(f.locks.size,0);assert.throws(()=>f.life.begin('late'));
  const native=await readFile(new URL('./billing-kernel.ps1',import.meta.url),'utf8');
  assert.ok(native.indexOf('foreach($job in $jobs.Values)')<native.indexOf('$f.Dispose()'));
});
test('r9 native boundary has atomic job assignment, kill-on-close, no PID killer and no breakaway',async()=>{
  const native=await readFile(new URL('./billing-kernel.ps1',import.meta.url),'utf8');
  assert.match(native,/limits.Basic.Flags=0x2000/);assert.match(native,/0x2000D/);assert.match(native,/0x08080004/);
  assert.doesNotMatch(native,/taskkill\.exe|Stop-Process|TerminateProcess|AssignProcessToJobObject|Get-CimInstance/);
  assert.ok(native.indexOf('UpdateProcThreadAttribute(list,0')<native.indexOf('Check(CreateProcess'));
  assert.ok(native.indexOf('Check(CreateProcess')<native.indexOf('Check(ResumeThread'));
});
test('r9 launch uses unique profile, job marker and contained CDP only',async t=>{
  const f=await lifetime(t),row=f.life.begin('launch'),profile=path.join(f.dir,'billing-profiles',row.marker);
  await mkdir(profile,{recursive:true});f.k.cdp=async()=>({pipes:['synthetic-in','synthetic-out'],ready:Promise.resolve(),url:'ws://127.0.0.1:12345/cdp',headers:{'X-PCNX-Job-Token':'synthetic'},close:async()=>{}});
  let checked=0;f.k.verifyStartup=async()=>{checked++;}; // This ownership test has no real browser; r14 native tests verify startup.
  try {
  const browser={synthetic:true};assert.equal(await f.k.launch(row,{chromium:{connectOverCDP:async (url,opts)=>{assert.match(url,/^ws:\/\/127.0.0.1:12345/);assert.equal(opts.headers['X-PCNX-Job-Token'],'synthetic');return browser;}}},f.dir),browser);
  const launch=f.calls.find(c=>c.mode==='launch');assert.ok(launch.command.includes('--user-data-dir='+profile));assert.ok(launch.command.includes('--pcnx-billing-owner='+row.marker));assert.doesNotMatch(launch.command,/--no-sandbox/);
  assert.equal(checked,1);assert.equal(f.k.proxies.size,1);
  }finally{await f.life.terminate(row);await f.life.finish(row);}
  assert.equal(f.k.proxies.size,0);
});
test('r9 durable browser and sign-in limits including rejection survive reconstruction',async t=>{
  const f=await lifetime(t);for(let i=0;i<3;i++)assert.equal(f.life.signin(),true);assert.equal(f.life.signin(),false);
  assert.equal(new BillingLifetime(f.dir,f.opts).signin(),false);f.life.state.signinHold=0;f.life.state.signinRejected=true;f.life.save();
  assert.equal(new BillingLifetime(f.dir,f.opts).signin(),false);
  f.life.state.launches=Array(60).fill(Date.now());f.life.save();assert.throws(()=>new BillingLifetime(f.dir,f.opts).begin('limit'),e=>e.code==='BILLING_BROWSER_LIMIT');
});

function dom(body='',input=false){let clicks=0;const el={innerText:'Login with Enterprise Credentials',isConnected:true,disabled:false,getClientRects:()=>[1],getAttribute:()=>null,click:()=>clicks++};const ctx={document:{body:{innerText:body},querySelectorAll:()=>input?[el]:[]},getComputedStyle:()=>({visibility:'visible'}),location:{origin:'https://lasapcpcnx.netsmartcloud.com'},__pcnxBilling:{valid:()=>true},el};return{ctx,el,clicks:()=>clicks,run:()=>vm.runInNewContext('('+billingEnterprise.toString()+')(el)',ctx)};}
for(const [name,body,input]of [['rejection','Microsoft rejected the saved login',false],['MFA','Approve sign-in request',false],['password','',true],['verification field','',true],['account','Pick an account',false]])test('r9 atomic Enterprise cancels late '+name,()=>{
  const d=dom();assert.equal(d.run(),'clicked');d.ctx.document.body.innerText=body;d.ctx.document.querySelectorAll=()=>input?[d.el]:[];
  assert.notEqual(d.run(),'clicked');d.ctx.document.body.innerText='';d.ctx.document.querySelectorAll=()=>[];assert.equal(d.run(),'stopped');assert.equal(d.clicks(),1);
});
test('r9 popup arrival cancels a pending Enterprise action',()=>{const d=dom();d.ctx.__pcnxBillingAuthPopup=true;assert.equal(d.run(),'popup');assert.equal(d.clicks(),0);});
test('r9 revoked token refuses late Enterprise click',()=>{const d=dom();d.ctx.__pcnxBilling.valid=()=>false;assert.equal(d.run(),'stopped');assert.equal(d.clicks(),0);});
// Round-10 routing uses a single DOM-task surface/action evaluator. The late-challenge integration cases now live in billing-r10.test.mjs.
test('r9 billing document marks window.open before a popup can route',()=>{
  const source=installBillingToken.toString();assert.match(source,/__pcnxBillingAuthPopup=true;return open.apply/);
});

// Minimal supported XLSX with the contradiction physically after 30 row elements.
function xlsx(rows){const parts={'[Content_Types].xml':'<Types/>','xl/workbook.xml':'<workbook/>','xl/worksheets/sheet1.xml':'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+rows.map((s,i)=>`<row r="${i+1}"><c t="inlineStr"><is><t>${s}</t></is></c></row>`).join('')+'</sheetData></worksheet>'},chunks=[],central=[];let off=0;
  for(const[name,text]of Object.entries(parts)){const n=Buffer.from(name),d=Buffer.from(text),h=Buffer.alloc(30),c=Buffer.alloc(46);h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt32LE(crc32(d),14);h.writeUInt32LE(d.length,18);h.writeUInt32LE(d.length,22);h.writeUInt16LE(n.length,26);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc32(d),16);c.writeUInt32LE(d.length,20);c.writeUInt32LE(d.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(off,42);chunks.push(h,n,d);central.push(c,n);off+=h.length+n.length+d.length;}
  const cd=Buffer.concat(central),tail=Buffer.alloc(22);tail.writeUInt32LE(0x06054b50);tail.writeUInt16LE(3,8);tail.writeUInt16LE(3,10);tail.writeUInt32LE(cd.length,12);tail.writeUInt32LE(off,16);return Buffer.concat([...chunks,cd,tail]);
}
for(const row of [31,100,1000])for(const fmt of ['xlsx','csv'])test(`r9 full ${fmt} identity scan rejects contradiction at row ${row}`,async t=>{
  const dir=await temp(t),file=path.join(dir,'synthetic.'+fmt),rows=[BILLING_EXPORTS['check-eft'].label,'Date Range: 10/01/2026 - 10/07/2026','Check/EFT Number: 1001',...Array(row-4).fill(''),'Check/EFT Number: 1002'];
  await writeFile(file,fmt==='xlsx'?xlsx(rows):rows.join('\n'));
  await assert.rejects(verifyFile(file,fmt,BILLING_EXPORTS['check-eft'],{start_date:'2026-10-01',end_date:'2026-10-07'},'1001'),e=>e.code==='REPORT_MISMATCH');assert.ok((await stat(file)).size>0);
});
test('r9 all-row matching identities succeed without exposing text',async t=>{
  const dir=await temp(t),file=path.join(dir,'synthetic.xlsx');await writeFile(file,xlsx([BILLING_EXPORTS['check-eft'].label,'Date Range: 10/01/2026 - 10/07/2026',...Array(50).fill(''),'Check/EFT Number: 1001']));
  const proof=await verifyFile(file,'xlsx',BILLING_EXPORTS['check-eft'],{start_date:'2026-10-01',end_date:'2026-10-07'},'1001');assert.equal(proof.check_identity_verified,true);assert.ok(!JSON.stringify(proof).includes('1001'));
});
for(const broken of [false,true])test('r9 oversized completed export retained without read/hash; broken quarantine '+broken,async t=>{
  const dir=await temp(t),file=path.join(dir,'received.partial'),f=await open(file,'w');await f.truncate(104857601);await f.close();if(broken)await writeFile(path.join(dir,'quarantine'),'synthetic obstruction');
  let err;await assert.rejects(receiveBillingFile({saveAs:async()=>{}},file,'xlsx',BILLING_EXPORTS['eob-summary'],{},null,async()=>{},dir,'received'),e=>(err=e,e.code==='INVALID_DOWNLOAD'));
  const q=err.quarantine,retained=path.join(dir,q.location==='quarantine'?'quarantine':'',q.name);
  assert.equal((await stat(retained)).size,104857601);assert.equal(q.verified,false);assert.equal(q.hash_status,'not_computed');assert.equal(!!q.storage_warning,broken);
});

async function fakeServer(t,{conflict=false,shared,kernelOverride}={}){
  const dir=shared??await mkdtemp(path.join(os.tmpdir(),'pcnx-r9-server-')),f=kernel(),runner={dir,billingStateDir:dir,close:async()=>{},connect:async()=>({state:'ready'}),status:async()=>({state:'ready'}),reportReviewResolved:async()=>true,run:async()=>({name:'synthetic.xlsx'}),localVault:async()=>{throw Error('Unexpected isolated probe');}};
  const cs=http.createServer,secure=Vault.prototype.secure;let binds=0;
  http.createServer=handler=>Object.assign(new EventEmitter(),{handler,address:()=>({port:1}),listen(_p,_h,cb){binds++;queueMicrotask(()=>conflict?this.emit('error',Object.assign(Error('occupied'),{code:'EADDRINUSE'})):cb());return this;},close(cb){queueMicrotask(cb);},closeAllConnections(){}});
  Vault.prototype.secure=async function(){await mkdir(this.dir,{recursive:true});};
  try{const app=await createServer({port:0,stateDir:dir,downloads:dir,runner,ownershipKernel:kernelOverride??f.k,workflowBridge:{close:async()=>{},status:()=>({enabled:false})},alertWebhook:'',autoRecoverPollMs:100000});t.after(async()=>{await app.close();if(!shared)await rm(dir,{recursive:true,force:true});});return{app,f,dir,runner,binds};}
  finally{http.createServer=cs;Vault.prototype.secure=secure;}
}
async function connect(app,body={},url='/api/session/open'){let result;const text=JSON.stringify(body),res=Object.assign(new EventEmitter(),{destroyed:false,headersSent:false,setHeader(){},writeHead(s){this.status=s;this.headersSent=true;},end(text){result={status:this.status,data:JSON.parse(text)};}}),req=Object.assign(new EventEmitter(),{method:url==='/api/status'?'GET':'POST',url,headers:{host:'127.0.0.1:1','x-pcnx-token':app.token,'content-type':'application/json','content-length':String(Buffer.byteLength(text))},async *[Symbol.asyncIterator](){yield Buffer.from(text);}});await app.server.handler(req,res);return result;}

test('probe API accepts only empty input or the explicit hostname-diagnostic boolean',async t=>{
  const {app}=await fakeServer(t);app.queue.paused=true;
  for(const body of [{report:'eob-summary'},{diagnose_netsmart_host:'true'},{diagnose_netsmart_host:1},{diagnose_netsmart_host:null},{diagnose_netsmart_host:true,host:'arbitrary.example'}])assert.equal((await connect(app,body,'/api/reports/billing-auth-probe')).status,400);
  for(const body of [{},{diagnose_netsmart_host:false},{diagnose_netsmart_host:true}]){
    const out=await connect(app,body,'/api/reports/billing-auth-probe');assert.equal(out.status,202);
    assert.deepEqual(app.store.job(out.data.id).filters,{report:'billing-auth-probe',format:'json',...(body.diagnose_netsmart_host?{diagnose_netsmart_host:true}:{})});
  }
});
test('r10 status exposes only sanitized auth telemetry',async t=>{const {app,runner}=await fakeServer(t);runner.billingAuthTelemetry={reason:'credentials',stage:'failed',events:[{code:'failed',elapsed_ms:20}],token:'SECRET_VALUE',first_route:'https://PRIVATE'};const out=await connect(app,{},'/api/status');assert.equal(out.status,200);assert.equal(out.data.billing_auth.reason,'credentials');assert.ok(!JSON.stringify(out.data).includes('SECRET_VALUE'));assert.equal(out.data.billing_auth.first_route,undefined);});
test('r9 listener conflict occurs before state lock or journal access',async t=>{let leases=0;await assert.rejects(fakeServer(t,{conflict:true,kernelOverride:{lease:async()=>{leases++;throw Error('must not enter');}}}),e=>e.code==='EADDRINUSE');assert.equal(leases,0);});
test('r9 duplicate startup cannot reconstruct active billing or change journal',async t=>{
  const {app,dir,f,runner}=await fakeServer(t);app.queue.paused=true;
  const row=runner.billingLifetime.begin('active');f.jobs.set(row.marker,new Set([500]));
  app.store.save({id:'active',state:'running',filters:{report:'eob-summary'},attempts:1,process_started:true});
  const file=runner.billingLifetime.file,before=await readFile(file,'utf8');
  await assert.rejects(fakeServer(t,{shared:dir,kernelOverride:f.k}),/INSTANCE_LOCKED/);
  assert.equal(await readFile(file,'utf8'),before);assert.equal(f.jobs.get(row.marker).size,1);assert.ok(!f.calls.some(c=>c.mode==='terminate'));
  assert.equal(app.store.job('active').state,'running');assert.equal(app.store.job('active').attempts,1);
});
test('r9 simultaneous instance claims have exactly one winner',async t=>{const dir=await temp(t),f=kernel(),results=await Promise.allSettled([f.k.lease(dir),f.k.lease(dir)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);results.find(r=>r.status==='fulfilled').value.release();});
test('r9 plain Connect with billing disabled performs no isolated probe and catalog completes',async t=>{
  const {app,runner}=await fakeServer(t);runner.billingLifetime.state.disabled=true;runner.billingLifetime.save();
  const result=await connect(app);assert.equal(result.status,200);assert.equal(app.queue.paused,false);assert.equal(runner.billingLifetime.state.disabled,true);
  const j=app.queue.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-07',programs:['ALL'],format:'xlsx'});assert.equal((await app.queue.wait(j.id)).state,'complete');
});
// 0.18.0: "failed explicit enable preserves disabled" was removed: enable starts no isolated browser (billing-export.test.mjs).
test('r9 running billing remains terminal INTERRUPTED on genuine restart',()=>{
  const s=new Store(':memory:');try{s.save({id:'old',state:'running',filters:{report:'eob-summary'},created_at:new Date().toISOString()});const q=new Queue(s,{},'.');assert.equal(s.job('old').state,'failed');assert.equal(s.job('old').code,'INTERRUPTED');assert.equal(s.job('old').process_outcome_unknown,true);assert.equal(q.paused,true);q.closing=true;}finally{s.close();}
});

test('auth-surface probe flag is boolean-only, default absent and never a report selector',async t=>{
 const {app}=await fakeServer(t);app.queue.paused=true;
 for(const body of [{diagnose_auth_surface:'true'},{diagnose_auth_surface:null},{diagnose_auth_surface:1},{diagnose_auth_surface:true,report:'eob-summary'},{diagnose_auth_surface:true,fields:[]}])assert.equal((await connect(app,body,'/api/reports/billing-auth-probe')).status,400);
 for(const body of [{},{diagnose_auth_surface:false},{diagnose_auth_surface:true},{diagnose_auth_surface:true,diagnose_netsmart_host:true}]){const out=await connect(app,body,'/api/reports/billing-auth-probe');assert.equal(out.status,202);assert.deepEqual(app.store.job(out.data.id).filters,{report:'billing-auth-probe',format:'json',...(body.diagnose_netsmart_host===true?{diagnose_netsmart_host:true}:{}),...(body.diagnose_auth_surface===true?{diagnose_auth_surface:true}:{})});}
});
