import {mkdir,readFile,writeFile,stat,realpath} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {ReportError} from './report.mjs';
import {isWebnow,captureWebnow} from './document-webnow.mjs';
import {envPath} from './paths.mjs';
import {readPdfInspection,pdfPageForms} from './pdf-inspection.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex'),max=20*1024*1024,PREVIEW_PAGE_LIMIT=200;
const fail=(code,message)=>{throw new ReportError(code,message,422);};
const valid=b=>b.length>=100&&b.length<=max&&b.subarray(0,5).toString()==='%PDF-';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

// Only bytes already attached to the selected preview are read. No arbitrary
// HTTP endpoint, browser PDF extension, record editor or print dialog is used.
async function bind(content){
 const frames=content.locator('iframe,frame');
 if(await frames.count()!==1||!await frames.isVisible())fail('DOCUMENT_PREVIEW_UNSUPPORTED','One visible embedded PDF frame is required.');
 const h=await frames.elementHandle();
 const s=await h.evaluate(e=>({tag:e.tagName,src:e.getAttribute('src'),srcdoc:e.hasAttribute('srcdoc'),origin:e.ownerDocument.location.origin}));
 let kind;
 if(s.tag==='IFRAME'&&!s.srcdoc&&typeof s.src==='string'){
  if(/^data:application\/pdf;base64,[A-Za-z0-9+/=\r\n]+$/.test(s.src)&&s.src.length<=Math.ceil(max*4/3)+100)kind='data_pdf';
  else if(s.src.startsWith('blob:')&&new URL(s.src).origin===s.origin)kind='same_origin_blob_pdf';
 }
 if(!kind){await h.dispose();let u;try{u=new URL(s.src);}catch{}const e=new ReportError('DOCUMENT_PREVIEW_UNSUPPORTED','Embedded preview is not a bounded PDF data URL or an owned same-origin PDF blob.',422);e.document_pdf_diagnostics={tag:s.tag,srcdoc:s.srcdoc,src_length:s.src?.length??null,scheme:u?.protocol??null,origin:u&&['http:','https:','blob:'].includes(u.protocol)?u.origin:null,data_mime:s.src?.match(/^data:([^;,]{1,100})/)?.[1]??null,fragment_present:!!u?.hash,fragment_length:u?.hash.length??null,path_segments:u&&['http:','https:'].includes(u.protocol)?u.pathname.split('/').filter(Boolean).map(x=>/^[a-zA-Z_.-]{1,64}$/.test(x)?x:'[identifier]'):null};throw e;}
 const check=async()=>{
  if(await frames.count()!==1||!await frames.isVisible()||!await frames.evaluate((e,x)=>e===x&&e.isConnected,h)||!await h.evaluate((e,x)=>e.getAttribute('src')===x.src&&!e.hasAttribute('srcdoc')&&e.ownerDocument.location.origin===x.origin,s))fail('DOCUMENT_SOURCE_CHANGED','The embedded PDF frame changed during capture.');
 };
 const bytes=async()=>{
  await check();let b;
  if(kind==='data_pdf')b=Buffer.from(s.src.slice(s.src.indexOf(',')+1),'base64');
  else {
   let raw;
   try{raw=await h.evaluate(async(e,limit)=>{
    const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),10000);
    try{
     const r=await fetch(e.getAttribute('src'),{signal:ctl.signal});
     if(!r.ok||r.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/pdf')throw Error('Not a PDF');
     const reader=r.body.getReader(),parts=[];let n=0;
     for(;;){const {done,value}=await reader.read();if(done)break;if((n+=value.length)>limit){await reader.cancel();throw Error('Size');}parts.push(value);}
     const b=new Uint8Array(n);let pos=0;for(const part of parts){b.set(part,pos);pos+=part.length;}
     let str='';for(let i=0;i<n;i+=32768)str+=String.fromCharCode(...b.subarray(i,i+32768));return btoa(str);
    }finally{clearTimeout(timer);}
   },max);}catch{fail('DOCUMENT_PDF_UNAVAILABLE','The selected PDF blob could not be read within its format, size and time bounds.');}
   b=Buffer.from(raw,'base64');
  }
  await check();if(!valid(b))fail('DOCUMENT_PDF_INVALID','The selected preview bytes are not a supported PDF.');return b;
 };
 return {kind,bytes,check,dispose:()=>h.dispose()};
}

// PCNX_PYTHON first, then the stable DivineTools PyMuPDF venv, DivineTools python, and the Codex bundled interpreter last.
// A relative PCNX_PYTHON is ignored with a warning: it is an executable lookup, so the next candidate is still safe to use.
export function pdfPython(){
  let py;
  try{py=envPath('PCNX_PYTHON');}catch(e){console.warn(`${e.message} Ignoring it and trying the next Python candidate.`);}
  if(py)return py;
  const rt=process.env.DIVINE_RUNTIME||path.join(os.homedir(),'DivineTools','runtime');
  const found=[path.join(rt,'pcnx-venv','Scripts','python.exe'),path.join(rt,'python','python.exe')].find(p=>existsSync(p));
  return found||path.join(os.homedir(),'.cache','codex-runtimes','codex-primary-runtime','dependencies','python','python.exe');
}
export async function captureEmbeddedPdf({content,verify,dir,id}){
 if(!dir||!uuid.test(id||''))fail('DOCUMENT_PREVIEW_UNSUPPORTED','A private evidence path and exact snapshot ID are required.');
 await verify();if(await isWebnow(content))return captureWebnow(content,verify,dir,id);const binding=await bind(content);
 try{
  const b=await binding.bytes(),sha=hash(b);await verify();
  if(hash(await binding.bytes())!==sha)fail('DOCUMENT_SOURCE_CHANGED','Embedded PDF bytes changed during capture.');
  await mkdir(dir,{recursive:true});const file=path.resolve(dir,`${id}.preview.pdf`);await writeFile(file,b,{flag:'wx'});
  const py=pdfPython();
  let pages,facts=null;
  try{const {stdout}=await promisify(execFile)(py,[fileURLToPath(new URL('./pdf_text.py',import.meta.url)),file,'--inspect'],{windowsHide:true,timeout:30000,maxBuffer:24*1024*1024});pages=JSON.parse(stdout.split('\n').find(s=>s.startsWith('PCNX_PDF_JSON='))?.slice(14)||'null');facts=readPdfInspection(stdout);
   // FINDING-PDF-02 (Dec 5 2026): pdf_text.py --inspect now reads up to 1,500 pages for printouts; an embedded preview keeps
   // its 200-page limit and the refusal it had when the reader refused it (same code and message, below).
   if(Array.isArray(pages)&&pages.length>PREVIEW_PAGE_LIMIT)throw new Error('preview page limit');}
  catch{fail('DOCUMENT_PDF_TEXT_UNAVAILABLE','The private preview PDF was retained, but its page structure could not be verified.');}
  if(!Array.isArray(pages)||!pages.length||pages.length>200||pages.some((p,i)=>p?.page!==i+1||typeof p.text!=='string')||pages.reduce((n,p)=>n+Buffer.byteLength(p.text),0)>2000000)fail('DOCUMENT_PDF_INVALID','The preview PDF page structure or text size is unsupported.');
  await verify();await binding.check();if(hash(await binding.bytes())!==sha)fail('DOCUMENT_SOURCE_CHANGED','Embedded PDF changed before acceptance.');
  // DEFECT-DATAIN-14: pages with paint outside their text layer are listed, additively; nothing is refused here.
  const page_inspection=pdfPageForms(facts,pages.length);
  const lines=[],meta=pages.map(p=>{const rows=p.text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);for(const text of rows)lines.push({line:lines.length+1,page:p.page,text});return {page:p.page,text_sha256:hash(p.text),line_count:rows.length,text_available:rows.length>0};});
  return {lines,fields:[],text_sha256:hash(JSON.stringify(lines)),preview_pdf:{source_file:file,sha256:sha,bytes:b.length,pages:pages.length,capture_method:binding.kind},source_extraction:{method:'verified_embedded_pdf',page_count:pages.length,page_metadata:meta,all_pdf_pages_processed:true,pdf_text_pages:meta.filter(p=>p.text_available).length,original_document_verified:false,page_inspection},coverage:{preview_only:true,full_document_completeness:false,longitudinal_completeness:false,embedded_pdf:true,text_available:lines.length>0,all_pdf_pages_have_text:meta.every(p=>p.text_available),original_document_verified:false,limitations:['Saved PDF is the exact selected preview; it is not independent proof of original-chart completeness.','Pages without extractable text require visual review of the saved PDF; empty text never means an empty document.',...(page_inspection.pages_recognised?['Pages listed in source_extraction.page_inspection.recognised_pages carry content outside their text layer (an image, or text that is not visible); their text is incomplete or not what the page shows and requires visual review.']:[])]}};
 }finally{await binding.dispose();}
}

export async function verifyEmbeddedPdf(content,verify,pdf){
 await verify();const binding=await bind(content);
 try{const b=await binding.bytes();if(binding.kind!==pdf.capture_method||b.length!==pdf.bytes||hash(b)!==pdf.sha256)fail('DOCUMENT_SOURCE_CHANGED','The captured PDF changed before cleanup.');await verify();await binding.check();}finally{await binding.dispose();}
}

export async function verifySavedPdf(dir,id,pdf){
 if(!uuid.test(id||'')||!pdf||typeof pdf.source_file!=='string'||path.basename(pdf.source_file)!==`${id}.preview.pdf`||!Number.isInteger(pdf.bytes)||pdf.bytes<100||pdf.bytes>max||!Number.isInteger(pdf.pages)||pdf.pages<1||pdf.pages>200||!/^[a-f0-9]{64}$/.test(pdf.sha256||'')||!['data_pdf','same_origin_blob_pdf'].includes(pdf.capture_method))fail('SOURCE_CHANGED','Saved preview PDF metadata is invalid.');
 let b;try{const base=await realpath(dir),file=await realpath(pdf.source_file);if(file!==path.join(base,`${id}.preview.pdf`)||await realpath(path.dirname(pdf.source_file))!==base)fail('SOURCE_CHANGED','Saved PDF path is outside its private evidence directory.');if((await stat(file)).size!==pdf.bytes)fail('SOURCE_CHANGED','Saved PDF size changed.');b=await readFile(file);}catch(e){if(e instanceof ReportError)throw e;fail('SOURCE_UNAVAILABLE','The private preview PDF is unavailable.');}
 if(!valid(b)||hash(b)!==pdf.sha256)fail('SOURCE_CHANGED','Saved preview PDF failed format or hash verification.');
}
