import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readBoundedFile } from './bounded-file.mjs';
import { pdfPython } from './document-pdf.mjs';

export const maxPrintoutBytes = 20 * 1024 * 1024;
export const maxPrintoutMetadataBytes = 32 * 1024 * 1024;
const extract = promisify(execFile), script = fileURLToPath(new URL('./pdf_text.py',import.meta.url));

export async function readPrintout(file, errors) {
  const data=await readBoundedFile(file,maxPrintoutBytes,errors);
  if(data.length<100||data.subarray(0,5).toString('ascii')!=='%PDF-')throw errors.changed();
  return {data,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};
}

export async function inspectPrintout(data, unavailable) {
  let pages;
  try{
    const extraction=extract(pdfPython(),[script,'-','--inspect'],{windowsHide:true,timeout:30000,maxBuffer:24*1024*1024});
    extraction.child.stdin?.on('error',()=>{}).end(data);
    const {stdout}=await extraction;
    pages=JSON.parse(stdout.split('\n').find(line=>line.startsWith('PCNX_PDF_JSON='))?.slice(14)||'null');
  }catch{throw unavailable();}
  if(!Array.isArray(pages)||!pages.length||pages.length>200||pages.some((p,i)=>p?.page!==i+1||typeof p.text!=='string'||
    (p.coverage!=='uninspectable'&&p.coverage!==(p.text.trim()?'text':'blank'))))throw unavailable();
  return pages;
}
