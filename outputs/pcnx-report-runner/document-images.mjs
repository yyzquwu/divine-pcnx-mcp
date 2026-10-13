import {mkdir,readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError} from './report.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const fail=(code,message)=>{throw new ReportError(code,message,422);};
const shape=root=>[...root.querySelectorAll('img')].map((e,index)=>({index,src:e.currentSrc||e.src,loaded:e.complete&&e.naturalWidth>0&&e.naturalHeight>0,width:Math.ceil(e.getBoundingClientRect().width),height:Math.ceil(e.getBoundingClientRect().height),natural_width:e.naturalWidth,natural_height:e.naturalHeight,visible:!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]')&&!['hidden','collapse','none'].includes(getComputedStyle(e).visibility)&&getComputedStyle(e).display!=='none'}));
const pixels=e=>{if(!e.complete||!e.naturalWidth||!e.naturalHeight||e.naturalWidth*e.naturalHeight>20000000)throw Error('Image unavailable');const c=e.ownerDocument.createElement('canvas');c.width=e.naturalWidth;c.height=e.naturalHeight;c.getContext('2d').drawImage(e,0,0);const s=c.toDataURL('image/png');if(s.length>Math.ceil(2*1024*1024*4/3)+32)throw Error('Image exceeds capture size');return s.slice('data:image/png;base64,'.length);};

export async function captureImages(content,verify,dir,id){
 if(!dir||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id||''))fail('DOCUMENT_PREVIEW_IMAGE_ONLY','This preview uses images; use an individual document preview to capture its visual evidence.');
 const state=await content.evaluate(shape),images=state.filter(e=>e.visible&&e.width>1&&e.height>1);
 if(!images.length||images.length>8||images.some(e=>!e.loaded||e.width<1||e.height<1||e.natural_width*e.natural_height>20000000))fail('DOCUMENT_PREVIEW_IMAGE_UNAVAILABLE','The image-only preview was not fully loaded or exceeded capture bounds.');
 const sig=hash(JSON.stringify(state)),result=[],buffers=[];let total=0;
 for(const [i,img]of images.entries()){
  await verify();const loc=content.locator('img').nth(img.index),get=async()=>{try{return Buffer.from(await loc.evaluate(pixels),'base64');}catch{fail('DOCUMENT_IMAGE_PIXELS_UNAVAILABLE','Native preview image pixels could not be read safely. No cropped or occluded screenshot was accepted.');}},b=await get();
  if(b.length>2*1024*1024||(total+=b.length)>8*1024*1024)fail('DOCUMENT_TOO_LARGE','Rendered preview images exceed the supported evidence size.');
  const again=await get();await verify();
  if(hash(b)!==hash(again)||hash(JSON.stringify(await content.evaluate(shape)))!==sig)fail('DOCUMENT_SOURCE_CHANGED','The rendered images changed during source capture.');
  buffers.push(b);result.push({image:i+1,source_file:path.resolve(dir,`${id}.preview.${i+1}.png`),sha256:hash(b),bytes:b.length,width:b.readUInt32BE(16),height:b.readUInt32BE(20),natural_width:img.natural_width,natural_height:img.natural_height,capture_method:'native_image_canvas'});
 }
 await verify();await mkdir(dir,{recursive:true});for(const [i,r]of result.entries())await writeFile(r.source_file,buffers[i],{flag:'wx'});return result;
}

export async function verifyImages(dir,id,images){
 if(!Array.isArray(images)||!images.length||images.length>8)fail('SOURCE_CHANGED','Invalid saved preview image references.');
 let total=0;for(const [i,r]of images.entries()){
  if(!r||r.image!==i+1||typeof r.source_file!=='string'||path.resolve(r.source_file)!==path.resolve(dir,`${id}.preview.${i+1}.png`)||!Number.isSafeInteger(r.bytes)||r.bytes<1||r.bytes>2*1024*1024||!['width','height','natural_width','natural_height'].every(k=>Number.isSafeInteger(r[k])&&r[k]>0)||r.width*r.height>20000000||!/^[a-f0-9]{64}$/.test(r.sha256||''))fail('SOURCE_CHANGED','Saved preview image metadata failed verification.');
  let b;try{if((await stat(r.source_file)).size!==r.bytes)fail('SOURCE_CHANGED','Rendered preview image size changed.');b=await readFile(r.source_file);}catch(e){if(e instanceof ReportError)throw e;fail('SOURCE_UNAVAILABLE','The saved preview image could not be read.');}
  if(b.length<24||b.length!==r.bytes||(total+=b.length)>8*1024*1024||hash(b)!==r.sha256||!b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||b.readUInt32BE(16)!==r.width||b.readUInt32BE(20)!==r.height)fail('SOURCE_CHANGED','Rendered preview image failed its hash or format check.');
 }
}
