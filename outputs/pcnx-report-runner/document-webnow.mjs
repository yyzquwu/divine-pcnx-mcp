import {createHash} from 'node:crypto';
import {DIALOG_SELECTOR,ReportError} from './report.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';
import {captureImages,verifyLiveImages} from './document-images.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=(code,message)=>{throw new ReportError(code,message,422);};
export const webnowUrl=s=>{try{const u=new URL(s);return u.origin==='https://lasapcwebnow.netsmartcloud.com'&&/^\/ContentAppsNX\/?$/.test(u.pathname)&&!u.username&&!u.password;}catch{return false;}};
export async function isWebnow(content){const f=content.locator('iframe,frame');return await f.count()===1&&webnowUrl(await f.getAttribute('src'));}

async function binding(content,verify){
 await verify();const loc=content.locator('iframe,frame');
 if(await loc.count()!==1||!await loc.isVisible()||!webnowUrl(await loc.getAttribute('src')))fail('DOCUMENT_PREVIEW_UNSUPPORTED','One verified Netsmart ContentAppsNX frame is required.');
 const h=await loc.elementHandle(),src=await h.getAttribute('src'),f=await h.contentFrame();
 try{
  if(!f)fail('DOCUMENT_PREVIEW_UNSUPPORTED','The document viewer frame is unavailable.');
  await f.waitForLoadState('domcontentloaded',{timeout:15000});
  const main=f.getByRole('main');await main.waitFor({state:'visible',timeout:15000});
  // The viewer changes its client route during initialization; pin it after its first page loads.
  await main.locator('img').first().waitFor({state:'visible',timeout:15000});
  await f.waitForFunction(()=>{const e=document.querySelector('[role="main"] img,main img');return e?.complete&&e.naturalWidth>0&&e.naturalHeight>0;},{},{timeout:15000});
  const url=f.url();if(!webnowUrl(url))fail('UNVERIFIED_ORIGIN','The document viewer left the verified Netsmart origin.');
  const check=async()=>{
   await verify();
   const stable={frame_count:await loc.count()===1,frame_visible:await loc.isVisible(),same_element:await loc.evaluate((e,old)=>e===old&&e.isConnected,h),same_src:await h.getAttribute('src')===src,same_url:f.url()===url,allowed_url:webnowUrl(f.url()),main_count:await main.count()===1,main_visible:await main.isVisible()};
   if(Object.values(stable).some(x=>!x))fail('DOCUMENT_SOURCE_CHANGED',`The selected Netsmart viewer changed during capture: ${JSON.stringify(stable)}`);
   const unsafe=f.childFrames().length||await f.locator(`${DIALOG_SELECTOR},form:visible,[role="form"]:visible`).count()||await f.locator('input,textarea,select,[contenteditable],iframe,frame,embed,object').evaluateAll(es=>es.some(e=>!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]')&&!['hidden','collapse'].includes(getComputedStyle(e).visibility)&&(e.isContentEditable||e.tagName!=='INPUT'||e.id!=='current-page-display'||(e.getAttribute('aria-label')||e.getAttribute('title'))!=='Current Page'||e.type!=='text')));
   if(unsafe)fail('EDITABLE_DOCUMENT','An unrecognized editable field or nested frame prevents document capture.');
  };
  await check();return {main,f,check,dispose:()=>h.dispose(),frame_sha256:hash(src)};
 }catch(e){await h.dispose();throw e;}
}

const imageShape=es=>es.map(e=>{const li=e.closest('li,[role="listitem"]');return {loaded:e.complete&&e.naturalWidth>0&&e.naturalHeight>0,width:e.naturalWidth,height:e.naturalHeight,list_item:!!li,one_image:li?.querySelectorAll('img').length===1,src:e.currentSrc||e.src};});
export async function captureWebnow(content,verify,dir,id,stage){
 const b=await binding(content,verify);let state;
 try{
  const imgs=b.main.locator('img');await imgs.first().waitFor({state:'visible',timeout:15000});const n=await imgs.count();
  if(!n||n>8)fail('DOCUMENT_TOO_LARGE','The Netsmart image preview exceeds the supported page bound.');
  for(let i=0;i<n;i++){
   await b.check();if(await imgs.count()!==n)fail('DOCUMENT_SOURCE_CHANGED','Netsmart preview page count changed.');
   await imgs.nth(i).scrollIntoViewIfNeeded();const start=Date.now();
   while(!await imgs.nth(i).evaluate(e=>e.complete&&e.naturalWidth>0&&e.naturalHeight>0)){
    if(Date.now()-start>15000)fail('DOCUMENT_PREVIEW_IMAGE_UNAVAILABLE','A Netsmart preview page did not finish loading.');
    await b.check();await new Promise(r=>setTimeout(r,100));
   }
  }
  state=await imgs.evaluateAll(imageShape);
  if(state.length!==n||state.some(s=>!s.loaded||!s.list_item||!s.one_image)||new Set(state.map(s=>s.src)).size!==n)fail('DOCUMENT_PAGE_UNVERIFIED','Netsmart preview page images are missing or ambiguous.');
  const sig=hash(JSON.stringify(state)),check=async()=>{await b.check();if(hash(JSON.stringify(await imgs.evaluateAll(imageShape)))!==sig||!await opaqueShadowClear(content.page(),{frameUrls:[content.page().url(),b.f.url()]}))fail('DOCUMENT_SOURCE_CHANGED','Netsmart preview page images or display changed.');};
  const images=await captureImages(b.main,check,dir,id,stage);
  if(images.length!==n)fail('DOCUMENT_PAGE_UNVERIFIED','Not every observed Netsmart page image was captured.');
  return {lines:[],fields:[],rendered_images:images,text_sha256:hash(''),source_extraction:{method:'verified_rendered_image_preview',viewer_kind:'netsmart_contentapps',image_count:images.length,observed_page_images:n,frame_sha256:b.frame_sha256,capture_method:'native_image_canvas',text_state:'unavailable_image_only',original_document_verified:false},coverage:{preview_only:true,full_document_completeness:false,longitudinal_completeness:false,text_available:false,image_preview:true,observed_page_images:n,original_document_verified:false,limitations:['Captured every loaded base page image in the selected Netsmart preview. This is not an original PDF download.','Viewer annotation overlays are not included; source image pages require visual reading and do not prove full-chart completeness.']}};
 }catch(e){try{e.document_pdf_diagnostics={webnow:{images:await b.main.locator('img').evaluateAll(es=>es.map(e=>({loaded:e.complete,width:e.naturalWidth,height:e.naturalHeight,classes:e.className,parent_tag:e.parentElement.tagName,list_item:!!e.closest('li,[role="listitem"]')}))),snapshot:await b.main.ariaSnapshot({timeout:2000})}};}catch{}throw e;}finally{await b.dispose();}
}

export async function verifyWebnow(content,verify,captured){
 const b=await binding(content,verify);
 try{if(captured.source_extraction.frame_sha256!==b.frame_sha256||captured.rendered_images.length!==captured.source_extraction.observed_page_images)fail('DOCUMENT_SOURCE_CHANGED','The saved Netsmart source frame or page count changed.');await verifyLiveImages(b.main,b.check,captured.rendered_images);}finally{await b.dispose();}
}
