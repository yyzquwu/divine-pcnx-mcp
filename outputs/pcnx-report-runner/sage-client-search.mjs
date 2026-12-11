import {mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError,origin,DIALOG_SELECTOR} from './report.mjs';
import {guard,canon,nameKey} from './documents.mjs';

export const SAGE_FORM='Admission (Outpatient)';
const fail=(code,message)=>{throw new ReportError(code,message,409);};
const clean=s=>String(s??'').replace(/\s+/g,' ').trim();
export function sageDob(s){
 const x=clean(s),m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(x),n=/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(x);
 const iso=m?x:n?`${n[3]}-${n[1].padStart(2,'0')}-${n[2].padStart(2,'0')}`:null;
 return iso&&Number.isFinite(Date.parse(iso))&&new Date(iso).toISOString().slice(0,10)===iso?iso:null;
}
export function validateSageRequest(v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['action','last_name','first_name','dob'].includes(k))||v.action!=='sage_lookup')throw new ReportError('INVALID_REQUEST','Use the read-only Sage client lookup action.');
 for(const k of ['last_name','first_name'])if(k==='last_name'||v[k]!==undefined)if(typeof v[k]!=='string'||!v[k].trim()||v[k].length>100||/[\r\n\0]/.test(v[k]))throw new ReportError('INVALID_REQUEST',`Supply a nonblank ${k} of at most 100 characters.`);
 if(v.dob!==undefined&&(typeof v.dob!=='string'||sageDob(v.dob)!==v.dob||v.dob<'1900-01-01'||v.dob>new Date().toISOString().slice(0,10)))throw new ReportError('INVALID_DATE','DOB must be a real, nonfuture YYYY-MM-DD date.');
 return {action:v.action,last_name:v.last_name.trim(),...(v.first_name!==undefined?{first_name:v.first_name.trim()}:{}),...(v.dob!==undefined?{dob:v.dob}:{})};
}
export const sageCriteria=v=>({last_name:v.last_name.split(/\s+/)[0],...(v.first_name?{first_name:v.first_name.split(/\s+/)[0]}:{}),...(v.dob?{dob:v.dob}:{})});
export function parseSageGrid(headers,rows){
 const hs=headers.map(s=>clean(s).toLowerCase().replace(/[^a-z]/g,'')),cols=['name','id','dateofbirth'].map(h=>hs.indexOf(h));
 if(cols.some(i=>i<0)||['name','id','dateofbirth'].some(h=>hs.filter(x=>x===h).length!==1))fail('SAGE_GRID_CHANGED','Client Search headers do not uniquely identify Name, ID and Date Of Birth.');
 return rows.flatMap(cells=>{
  if(cells.length===1&&/^(?:no (?:records|clients|results|data)(?: (?:were |was )?found| available)?\.?|no data to display\.?)$/i.test(clean(cells[0])))return [];
  if(cells.length!==hs.length)fail('SAGE_GRID_CHANGED','A Client Search result row has an unexpected shape.');
  const [name,source_patid,source_dob]=cols.map(i=>clean(cells[i]));
  if(!name||!/^\d{1,12}$/.test(source_patid)||!/[1-9]/.test(source_patid))fail('SAGE_ID_UNVERIFIED','A Client Search row has no usable name or numeric Patient ID.');
  return [{name,source_patid,patid:canon(source_patid),dob:sageDob(source_dob),source_dob}];
 });
}
// Name parts for the Sage match. nameKey (documents.mjs) is unchanged; partKey only adds the part boundary it does not keep.
const partKey=s=>nameKey(s.replace(/\b(JR|SR)\.?\s*$/i,''));
// DEFECT-DATAIN-05 (Dec 3 2026): a row printed "LAST,FIRST" (exactly one comma) shows where the surname ends, so it is an
// exact match only if the surname and the given name each have the requested letters, the boundary pcnx_match keeps
// (`last|first`). A row with no comma does not print the boundary; every real Sage row is printed "FIRST [MIDDLE] LAST"
// with no comma, and those rows keep the whole-name rule unchanged. A part with no letters is not a contradiction.
export function sageSplitDiffers(request,name){
 const parts=String(name).split(',');if(parts.length!==2||!request.first_name)return false;
 const [rowLast,rowFirst]=parts.map(partKey),last=partKey(request.last_name),first=partKey(request.first_name);
 return !!(rowLast&&rowFirst&&last&&first)&&(rowLast!==last||rowFirst!==first);
}
// near_candidates: rows with the requested date of birth that are not exact matches but differ from the request only in a
// recognised way, each with its reason. They never change the status; that chart must be read by hand. One switch per form:
// a reason left out of this list is not reported.
//   name_parts_differ: a LAST,FIRST row whose letters match only when first and last name are run together (DEFECT-DATAIN-05);
//   middle_initial: the row is the requested first-name words, one single-letter word, then the requested last-name words;
//   middle_name: the same with one or more other words in between;
//   surname_shares_word: the row begins with the requested first-name words and a remaining word is a word of the requested
//   last name (two-part surnames).
// Words are compared by name key (case, accents and punctuation ignored); hyphens and commas separate words, and a LAST,FIRST
// row is read as FIRST LAST. Added Dec 3 2026 (the additive part of DEFECT-DATAIN-06; the status rule stays the owner's call).
export const SAGE_NEAR_REASONS=['middle_initial','middle_name','surname_shares_word','name_parts_differ'];
const wordsOf=s=>String(s).split(/[\s,-]+/).map(nameKey).filter(Boolean);
export function sageNearReason(request,c){
 if(nameKey(c.name)===nameKey(`${request.first_name} ${request.last_name}`))return sageSplitDiffers(request,c.name)?'name_parts_differ':null;
 const w=wordsOf(String(c.name).split(',').reverse().join(' ')),first=wordsOf(request.first_name).join(''),last=wordsOf(request.last_name),lastKey=last.join('');
 if(!first||!lastKey)return null;
 let k=0,s='';while(k<w.length&&s.length<first.length)s+=w[k++];
 if(s!==first)return null;
 for(let m=w.length-1;m>k;m--)if(w.slice(m).join('')===lastKey)return m-k===1&&[...w[k]].length===1?'middle_initial':'middle_name';
 const rest=new Set(w.slice(k));return last.some(x=>rest.has(x))?'surname_shares_word':null;
}
// Pure: the same request, rows and exhaustion give the same result. exact_source_patids lists the exact rows' Patient IDs as
// printed, sorted. Two printed Patient IDs are never merged into one match, even when they differ only by leading zeros
// (DEFECT-DATAIN-04, Dec 3 2026; pcnx_match follows the same rule). near_candidates is sorted by Patient ID and name.
export function sageIdentityMatch(request,candidates,exhausted){
 const full=request.first_name&&request.dob,whole=full?nameKey(`${request.first_name} ${request.last_name}`):null;
 const ids=new Set(),exact=full?candidates.filter(c=>c.dob===request.dob&&nameKey(c.name)===whole&&!sageSplitDiffers(request,c.name)):[];
 for(const c of exact)ids.add(c.patid);
 const sources=[...new Set(exact.map(c=>c.source_patid))].sort();
 const conflicting=exact.some(c=>candidates.some(x=>x.patid===c.patid&&(x.dob!==c.dob||nameKey(x.name)!==nameKey(c.name))));
 const status=!exhausted?'incomplete_search':!request.first_name||!request.dob?'missing_identifiers':conflicting?'identity_conflict':ids.size>1||sources.length>1?'ambiguous_ids':ids.size===1?'unique_name_dob_match':'no_exact_match';
 const near=new Map();
 if(full)for(const c of candidates){
  if(c.dob!==request.dob||exact.includes(c))continue;
  const reason=sageNearReason(request,c);if(reason&&SAGE_NEAR_REASONS.includes(reason))near.set(JSON.stringify([c.source_patid,c.name]),{source_patid:c.source_patid,name:c.name,dob:c.dob,reason});
 }
 const near_candidates=[...near].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,n])=>n);
 return {status,exact_candidate_ids:[...ids],...(status==='unique_name_dob_match'?{source_patid:exact[0].source_patid,name:exact[0].name,dob:exact[0].dob}:{}),clinical_identity_verified:false,exact_source_patids:sources,near_candidates};
}
// Fields added to identity_match on Dec 3 2026. A lookup saved before then has none of them.
const ADDED_MATCH_FIELDS=['exact_source_patids','near_candidates'];
// A saved lookup agrees with this code when its identity_match is what sageIdentityMatch gives now, or, for a lookup saved
// before the added fields existed, what it gives now without them (same status, ids and fields).
export function sageMatchAgrees(saved,now){
 if(JSON.stringify(saved)===JSON.stringify(now))return true;
 if(!saved||typeof saved!=='object'||Array.isArray(saved)||ADDED_MATCH_FIELDS.some(k=>Object.hasOwn(saved,k)))return false;
 return JSON.stringify(saved)===JSON.stringify(Object.fromEntries(Object.entries(now).filter(([k])=>!ADDED_MATCH_FIELDS.includes(k))));
}
async function surface(p){
 guard(p);
 if(await p.getByRole('heading',{name:/^Opening:\s*Admission \(Outpatient\)\s*\[Read-only\]$/}).count()!==1||!await p.getByRole('heading',{name:'Client Search',exact:true}).isVisible()||await p.locator(DIALOG_SELECTOR).count())fail('SAGE_SEARCH_SURFACE_CHANGED','The owned read-only Admission Client Search surface could not be verified.');
 for(const id of ['last','first','dob','nx-admission-search-search','nx-admission-search-cancel'])if(await p.locator(`[id="${id}"]:visible`).count()!==1)fail('SAGE_SEARCH_SURFACE_CHANGED','Required Client Search controls are missing or ambiguous.');
}
async function returnSageHome(p){
 await surface(p);await p.locator('#nx-admission-search-cancel').click();await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).waitFor({state:'visible',timeout:15000});guard(p);
 if(p.url()!==`${origin}/#/home`||await p.getByRole('heading',{name:'Client Search',exact:true}).isVisible()||await p.locator(DIALOG_SELECTOR).count()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())fail('SAGE_SEARCH_CLEANUP_REQUIRED','The owned Client Search did not return to clean Home.');
}
function sameQueryRequest(req,v){
 if(!['xhr','fetch'].includes(req.resourceType()))return false;
 try{if(new URL(req.url()).origin!==origin)return false;let s=req.url()+' '+(req.postData()||'');try{s=decodeURIComponent(s.replace(/\+/g,' '));}catch{}return s.toLocaleLowerCase().includes(v.last_name.toLocaleLowerCase())&&(!v.first_name||s.toLocaleLowerCase().includes(v.first_name.toLocaleLowerCase()));}catch{return false;}
}
async function stableGrid(p){
 const table=p.locator('main table:visible');if(await table.count()!==1)fail('SAGE_GRID_CHANGED','Expected one visible Client Search result grid.');
 if(await p.locator('.p-virtualscroller:visible,.cdk-virtual-scroll-viewport:visible').evaluateAll(es=>es.some(e=>[e,...e.querySelectorAll('*')].some(n=>n.clientHeight>0&&(n.scrollTop>1||n.scrollHeight>n.clientHeight+2)))))fail('SAGE_GRID_INCOMPLETE','Client Search has a virtual result range that is not fully visible.');
 let prev,stable=0,last;
 for(let i=0;i<60;i++){
  if(await p.locator('.p-datatable-loading-overlay:visible,[aria-busy="true"]:visible').count()){stable=0;await new Promise(r=>setTimeout(r,100));continue;}
  const headers=await table.locator('thead th').allTextContents(),rows=await table.locator('tbody tr').evaluateAll(es=>es.map(e=>[...e.querySelectorAll('td')].map(c=>c.innerText)));
  last={headers,rows};const sig=JSON.stringify(last);stable=sig===prev?stable+1:0;prev=sig;if(stable>=2)return last;await new Promise(r=>setTimeout(r,100));
 }
 fail('SAGE_GRID_UNSTABLE','Client Search results did not reach a stable, nonloading state.');
}
export async function captureSageSearch(p,input,update=()=>{}){
 const v=validateSageRequest(input),criteria=sageCriteria(v),home=p.getByRole('textbox',{name:'What can I help you find?',exact:true});
 guard(p);if(p.url()!==`${origin}/#/home`||!await home.isVisible()||await p.locator(DIALOG_SELECTOR).count()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())fail('FORM_OPEN','Start the Sage lookup only from clean authenticated Home.');
 await home.fill('Admission');
 const form=p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${SAGE_FORM}`,exact:true})});await form.waitFor({state:'visible',timeout:30000});
 if(await form.count()!==1)fail('SAGE_FORM_AMBIGUOUS','The Admission (Outpatient) form result is ambiguous.');
 guard(p);await form.getByRole('cell',{name:SAGE_FORM,exact:true}).first().click();
 await p.getByRole('heading',{name:'Client Search',exact:true}).waitFor({state:'visible',timeout:30000});await surface(p);
 const fields={last:criteria.last_name,first:criteria.first_name??'',dob:v.dob?`${v.dob.slice(5,7)}/${v.dob.slice(8,10)}/${v.dob.slice(0,4)}`:''};
 for(const id of Object.keys(fields))if(clean(await p.locator(`[id="${id}"]`).inputValue()))fail('SAGE_SEARCH_NOT_EMPTY','The new Client Search has prefilled identifiers; no search was submitted.');
 const initial=p.locator('main table:visible');if(await initial.count()>1)fail('SAGE_GRID_CHANGED','The new Client Search has ambiguous grids.');
 if(await initial.count()&&await initial.locator('tbody tr').count()){const headers=await initial.locator('thead th').allTextContents(),rows=(await initial.locator('tbody tr').evaluateAll(es=>es.map(e=>[...e.querySelectorAll('td')].map(c=>c.innerText)))).filter(cells=>cells.some(s=>clean(s)));if(rows.length&&parseSageGrid(headers,rows).length)fail('SAGE_SEARCH_NOT_EMPTY','The new Client Search contains prior results; no search was submitted.');}
 for(const [id,value]of Object.entries(fields)){await surface(p);await p.locator(`[id="${id}"]`).fill(value);}
 const verify=async()=>{await surface(p);for(const [id,value]of Object.entries(fields)){const actual=clean(await p.locator(`[id="${id}"]`).inputValue());if(id==='dob'&&value?sageDob(actual)!==v.dob:actual!==value)fail('SEARCH_CHANGED','Client Search identifiers changed before capture.');}};
 await verify();const search=p.locator('#nx-admission-search-search');if(!await search.isEnabled())fail('SAGE_SEARCH_IDENTIFIERS_REQUIRED','PCNX requires more identifiers before this search can run.');
 update('Searching the read-only Admission Client Search');
 const response=p.waitForResponse(res=>sameQueryRequest(res.request(),criteria),{timeout:45000});
 let res;try{[res]=await Promise.all([response,search.click()]);}catch{fail('SAGE_SEARCH_COMPLETION_UNVERIFIED','The request-specific Client Search response could not be verified.');}
 if(!res.ok()||await res.finished())fail('SAGE_SEARCH_RESPONSE_FAILED','The Client Search response did not complete successfully.');
 const candidates=[],seen=new Set();let exhausted=false,pages=0;
 for(;pages<20;pages++){
  await verify();const grid=await stableGrid(p),sig=JSON.stringify(grid.rows);if(seen.has(sig))fail('SAGE_PAGINATION_STALLED','Client Search pagination repeated a result page.');seen.add(sig);
  candidates.push(...parseSageGrid(grid.headers,grid.rows));if(candidates.length>5000)fail('SAGE_GRID_INCOMPLETE','Client Search exceeded the bounded capture limit.');
  const pg=p.locator('.p-paginator:visible');if(await pg.count()>1)fail('SAGE_GRID_CHANGED','Client Search pagination is ambiguous.');
  const next=pg.locator('.p-paginator-next');if(!await pg.count()||await next.count()===1&&(!await next.isEnabled()||await next.getAttribute('aria-disabled')==='true')){exhausted=true;pages++;break;}
  if(await next.count()!==1)fail('SAGE_GRID_INCOMPLETE','Client Search has unsupported pagination.');
  guard(p);await next.click();
  await p.waitForFunction(before=>JSON.stringify([...document.querySelectorAll('main table tbody tr')].filter(e=>e.getClientRects().length).map(e=>[...e.querySelectorAll('td')].map(c=>c.innerText)))!==before,sig,{timeout:15000});
 }
 if(!exhausted)fail('SAGE_GRID_INCOMPLETE','Not all visible Client Search pages were captured.');
 await verify();
 const unique=[...new Map(candidates.map(c=>[JSON.stringify([c.source_patid,c.name,c.source_dob]),c])).values()];
 const data={action:'sage_lookup',method:'Admission (Outpatient) > Client Search',request:v,criteria,url:p.url(),read_only_surface_verified:true,candidates:unique,identity:null,identity_verified:false,identity_match:sageIdentityMatch(v,unique,exhausted),coverage:{visible_results_exhausted:exhausted,captured_pages:pages,longitudinal_completeness:false,limitations:['Results are identity candidates from Admission Client Search; overall Sage search completeness is not established.','PCNX search uses the first token of each name field; exact identity comparison retains the full requested name and DOB.','A name/DOB match is identity evidence only, not an admission, housing placement or billing decision.']},changed_clinical_records:false,generated_at:new Date().toISOString()};
 // Only this owned search is cancelled; result rows, Info, New Client, Submit and Save are never activated.
 await returnSageHome(p);
 return data;
}
export async function sageClientLookup(r,v,id,dir,update){
 const request=validateSageRequest(Object.fromEntries(['action','last_name','first_name','dob'].filter(k=>v[k]!==undefined).map(k=>[k,v[k]])));
 // Dec 8 2026: checks made before the task opens or touches anything. On the main runner a surface they meet is the main
 // window's: the queue waits under the review hold instead of failing (hold-policy.mjs mainSurface, as Runner.run does).
 try{
 if(r.page&&!r.page.isClosed()){guard(r.page);await r.guardReportForm();}await r.open({interactive:false});guard(r.page);
 if((await r.status()).state!=='ready')throw new ReportError('SIGN_IN_REQUIRED','Complete normal PCNX verification.',409);
 await r.guardReportForm();
 }catch(e){if(!r?.preserveTaskReview)try{(await import('./hold-policy.mjs')).mainSurface(e);}catch{/* the error stays as it is */}throw e;}
 // Dec 8 2026: on a pool window with warm windows on, the search runs on the window's own page (Runner.acquireTaskPage
 // ownPage); everywhere else the task opens its own tab exactly as before.
 const task=await r.acquireTaskPage({ownPage:true});r.busy=true;let failure;
 try{
  if(task.ownPage===true)update('Opening the read-only Admission Client Search',{task_own_page:true});
  const data=await captureSageSearch(task.page,request,update),file=path.join(dir,id+'.json'),b=JSON.stringify(data,null,2);await mkdir(dir,{recursive:true});await writeFile(file,b,{flag:'wx'});
  return {snapshot_id:id,action:data.action,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),generated_at:data.generated_at,records:data.candidates.length,identity_verified:false,identity_match:data.identity_match,coverage:data.coverage,changed_clinical_records:false};
 }catch(e){failure=e;if(e instanceof ReportError)try{await returnSageHome(task.page);}catch{/* Unknown surfaces remain preserved by requiredHome release. */}throw e;}finally{try{await task.release({requiredHome:true});}catch(e){if(failure instanceof ReportError)e.message+=` Search stopped: ${failure.code}.`;throw e;}finally{r.busy=false;}}
}
