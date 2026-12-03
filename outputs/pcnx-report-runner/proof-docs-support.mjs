// Shared helpers for proof-docs-*.test.mjs (development only; nothing in the service imports this file).
// All names, chart numbers and dates are invented. Synthetic chart numbers look like 000999.
import {mkdtemp,mkdir,writeFile,rm,readdir,readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';

export const hash=b=>createHash('sha256').update(b).digest('hex');
export const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
export const fingerprint=(category,cells)=>hash(JSON.stringify([category,cells]));
export const ORIGIN='https://lasapcpcnx.netsmartcloud.com';
export const ALPHA={patid:'999',source_patid:'000999',name:'DOE, JOHN',search_name:'DOE, JOHN',header:'DOE, JOHN (000999)',episode_scope:'All Episodes',verified_in_chart_header:true};
export const BETA={patid:'555',source_patid:'000555',name:'ROE, JANE',search_name:'ROE, JANE',header:'ROE, JANE (000555)',episode_scope:'All Episodes',verified_in_chart_header:true};

// A private temporary evidence folder plus an in-memory job store, removed after the test.
export async function workspace(t){
  const root=await mkdtemp(path.join(tmpdir(),'pcnx-proof-docs-')),dir=path.join(root,'private','documents'),store=new Store(':memory:');
  await mkdir(dir,{recursive:true});
  t.after(async()=>{try{store.close();}catch{}assert.equal(path.dirname(root),path.resolve(tmpdir()));await rm(root,{recursive:true,force:true});});
  return {root,dir,store};
}

export function entry(id,n,category,cells,extra={}){
  return {document_id:`${id}:${n}`,source_record_id:null,metadata_fingerprint:fingerprint(category,cells),category,historical:category==='Historical Forms',document_type:cells[0],document_date:null,service_date:null,time:cells[3],episode:null,site:null,author:cells[4],status:cells[5],source:{cells},...extra};
}
export const cellsFor=(type,k=1)=>[type,String(k),'10/01/2026','10 AM','Fictional Author','Final'];

// Write a saved index snapshot and its completed job exactly as the service would.
export async function seedIndex(w,{id=randomUUID(),identity=ALPHA,entries,sections,coverage={all_visible_category_pages_captured:true,longitudinal_completeness:false},filters={patid:'000999'},resultIdentity=identity,data={},generated_at=new Date().toISOString()}={}){
  entries??=[entry(id,1,'Clinical Documentation',cellsFor('Fictional Assessment'))];
  const d={action:'index',url:ORIGIN+'/#/home',candidates:[],identity,identity_verified:true,entries,...(sections?{sections}:{}),coverage,controls:'',generated_at,changed_clinical_records:false,...data};
  const file=path.join(w.dir,id+'.json'),b=JSON.stringify(d,null,2);await writeFile(file,b);
  const job=w.store.save({id,state:'complete',filters:{report:'patient-documents',action:'index',...filters,programs:['ALL'],format:'json'},created_at:generated_at,finished_at:generated_at,result:{snapshot_id:id,source_file:file,sha256:hash(b),generated_at,identity:resultIdentity,identity_verified:true,records:entries.length,coverage}});
  return {id,file,bytes:b,data:d,job,entries};
}

// Generic saved snapshot of any action.
export async function seedSnapshot(w,{id=randomUUID(),action,data,filters={},result={}}){
  const file=path.join(w.dir,id+'.json'),b=JSON.stringify(data,null,2);await writeFile(file,b);
  const job=w.store.save({id,state:'complete',filters:{report:'patient-documents',action,...filters,programs:['ALL'],format:'json'},created_at:data.generated_at,finished_at:data.generated_at,result:{snapshot_id:id,source_file:file,sha256:hash(b),generated_at:data.generated_at,identity:data.identity,identity_verified:data.identity_verified,...result}});
  return {id,file,bytes:b,job};
}

// Every file under dir with its bytes, to prove a read changed nothing.
export async function tree(dir){
  const out={};for(const name of (await readdir(dir)).sort())out[name]=hash(await readFile(path.join(dir,name)));return out;
}

// A scripted stand-in for a Playwright page. Every locator is a chain of steps; answer(chain, method, args) decides
// what each method returns. Like Playwright, url() and isClosed() answer synchronously and every other method returns a
// promise (so a refusal is a rejection, not a synchronous throw). Nothing here starts a browser.
export function fakePage(answer){
  const make=chain=>new Proxy(function(){},{get(_,prop){
    if(prop==='then')return undefined;
    if(['getByRole','locator','filter','or','nth','first','getByText'].includes(prop))return (...args)=>make([...chain,{kind:prop,args}]);
    if(prop==='url'||prop==='isClosed')return (...args)=>answer(chain,prop,args);
    return (...args)=>Promise.resolve().then(()=>answer(chain,prop,args));
  }});
  return make([]);
}
// Short description of the roles in a chain: ['button:Discard', 'tabpanel:/re/', ...]
export const roles=chain=>chain.filter(s=>s.kind==='getByRole').map(s=>`${s.args[0]}:${s.args[1]?.name instanceof RegExp?'/re/':s.args[1]?.name??''}${s.args[1]?.includeHidden?':hidden':''}`);
export const lastRole=chain=>roles(chain).at(-1)??null;

// Run fn with a virtual clock: every setTimeout advances Date.now by its delay and fires on the next turn.
export async function virtualTime(fn){
  const realSetTimeout=globalThis.setTimeout,realNow=Date.now;let now=1_800_000_000_000;
  globalThis.setTimeout=(cb,ms=0,...a)=>{now+=Math.max(0,Number(ms)||0);setImmediate(cb,...a);return {unref(){},ref(){},hasRef(){return false;}};};
  Date.now=()=>now;
  try{return await fn();}finally{globalThis.setTimeout=realSetTimeout;Date.now=realNow;}
}
