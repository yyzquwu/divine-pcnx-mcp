import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {browserLease} from './browser-fixture.mjs';
import {captureImages,verifyImages,imageSignature,verifyLiveImages} from './document-images.mjs';
import {readDocuments} from './document-store.mjs';
import {Store} from './store.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');

test('image-only evidence is stable, private, source-bound and hash verified on every saved read',async t=>{
 const browser=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage(),dir=await mkdtemp(path.join(tmpdir(),'pcnx-images-')),id=randomUUID(),index=randomUUID(),docid=index+':1';t.after(()=>browser.close());
 const src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="300"><rect width="512" height="300" fill="white"/><text x="20" y="60" font-size="25">Synthetic document image</text></svg>');
 await p.setContent(`<div role="tabpanel"><img src="${src}"><img src="${src}"></div>`);const content=p.getByRole('tabpanel');let checks=0;const images=await captureImages(content,async()=>{checks++;},dir,id);
 assert.equal(images.length,2);assert(checks>=5);await verifyImages(dir,id,images);assert(images.every(i=>i.bytes>0&&i.width===512&&i.height===300));
 assert.match(await imageSignature(content),/^[a-f0-9]{64}$/);assert.equal((await verifyLiveImages(content,async()=>{checks++;},images)).verified,true);
 const identity={patid:'123',name:'ALPHA EXAMPLE',verified_in_chart_header:true,episode_scope:'All Episodes'},d={action:'document',identity,identity_verified:true,index_snapshot_id:index,document_id:docid,parent_sha256:'a'.repeat(64),document:{identity,document:{document_id:docid},lines:[],fields:[],rendered_images:images,source_extraction:{method:'verified_rendered_image_preview',image_count:2,text_state:'unavailable_image_only'},coverage:{preview_only:true,full_document_completeness:false}}},file=path.join(dir,id+'.json'),b=Buffer.from(JSON.stringify(d)),store=new Store(':memory:');t.after(()=>store.close());await writeFile(file,b);
 store.save({id,filters:{report:'patient-documents',action:'document',index_snapshot_id:index,document_id:docid,programs:['ALL'],format:'json'},state:'complete',result:{source_file:file,sha256:hash(b),identity,records:2}});
 const q=await readDocuments(store,dir,{snapshot_id:id,expected_action:'document',limit:1});assert.equal(q.record_unit,'rendered preview images');assert.equal(q.records,2);assert.equal(q.rows.length,1);assert.equal(q.next_offset,1);assert.equal(q.source.document.rendered_images,undefined);assert.equal(q.source.document.text_available,false);assert.equal(q.rows[0].sha256,images[0].sha256);
 const next=await readDocuments(store,dir,{snapshot_id:id,expected_action:'document',limit:1,offset:1});assert.equal(next.rows[0].image,2);assert.equal(next.next_offset,null);
 const png=await readFile(images[1].source_file);await writeFile(images[1].source_file,Buffer.concat([png,Buffer.from('changed')]));await assert.rejects(readDocuments(store,dir,{snapshot_id:id,expected_action:'document',limit:1}),e=>e.code==='SOURCE_CHANGED');
 await assert.rejects(verifyImages(dir,id,[{...images[0],source_file:path.join(dir,'unrelated.png')}]),e=>e.code==='SOURCE_CHANGED');
});

test('live image cleanup verification rejects changed pixels, missing images and lost context',async t=>{
 const browser=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage(),dir=await mkdtemp(path.join(tmpdir(),'pcnx-live-images-'));t.after(()=>browser.close());
 const src=color=>'data:image/svg+xml,'+encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="${color}"/></svg>`);await p.setContent(`<div role="tabpanel"><img src="${src('white')}"></div>`);const content=p.getByRole('tabpanel'),images=await captureImages(content,async()=>{},dir,randomUUID());
 await assert.rejects(verifyLiveImages(content,async()=>{throw Object.assign(Error('changed context'),{code:'IDENTITY_MISMATCH'});},images),e=>e.code==='IDENTITY_MISMATCH');
 await p.locator('img').evaluate(async(e,url)=>{e.src=url;await e.decode();},src('black'));await assert.rejects(verifyLiveImages(content,async()=>{},images),e=>e.code==='DOCUMENT_SOURCE_CHANGED');
 await p.locator('img').evaluate(e=>e.remove());assert.equal(await imageSignature(content),null);await assert.rejects(verifyLiveImages(content,async()=>{},images),e=>e.code==='DOCUMENT_SOURCE_CHANGED');
});

test('image enumeration and pixel capture share shadow-root order and exclude aria-hidden hosts',async t=>{
 const browser=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage(),dir=await mkdtemp(path.join(tmpdir(),'pcnx-shadow-images-'));t.after(()=>browser.close());await p.setContent('<div role="tabpanel"><div id="shown"></div><div id="hidden" aria-hidden="true"></div></div>');
 await p.evaluate(async()=>{for(const name of ['shown','hidden']){const root=document.getElementById(name).attachShadow({mode:'open'}),c=document.createElement('canvas');c.width=100;c.height=80;const x=c.getContext('2d');x.fillStyle=name==='shown'?'white':'black';x.fillRect(0,0,100,80);const img=document.createElement('img');img.src=c.toDataURL();root.append(img);await img.decode();}});
 const content=p.getByRole('tabpanel'),images=await captureImages(content,async()=>{},dir,randomUUID());assert.equal(images.length,1);assert.equal(images[0].width,100);assert.equal((await verifyLiveImages(content,async()=>{},images)).verified,true);
});

test('unloaded, changing and unscoped images cannot become accepted evidence',async t=>{
 const browser=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage(),dir=await mkdtemp(path.join(tmpdir(),'pcnx-images-invalid-'));t.after(()=>browser.close());
 await p.route('https://fixture.invalid/**',route=>route.abort());await p.setContent('<div role="tabpanel"><img src="https://fixture.invalid/missing" width="512" height="300"></div>');const content=p.getByRole('tabpanel');
 await assert.rejects(captureImages(content,async()=>{},dir,randomUUID()),e=>e.code==='DOCUMENT_PREVIEW_IMAGE_UNAVAILABLE');assert.equal((await readdir(dir)).length,0);
 await assert.rejects(captureImages(content,async()=>{},null,null),e=>e.code==='DOCUMENT_PREVIEW_IMAGE_ONLY');
 const src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="300"><rect width="512" height="300" fill="white"/></svg>');await p.setContent(`<div role="tabpanel"><img src="${src}"></div>`);
 await assert.rejects(captureImages(p.getByRole('tabpanel'),async()=>{throw Object.assign(Error('source changed'),{code:'IDENTITY_MISMATCH'});},dir,randomUUID()),e=>e.code==='IDENTITY_MISMATCH');assert.equal((await readdir(dir)).length,0);
 let n=0;await assert.rejects(captureImages(p.getByRole('tabpanel'),async()=>{if(++n===1)await p.locator('img').evaluate(e=>e.src=e.src+'#changed');},dir,randomUUID()),e=>e.code==='DOCUMENT_SOURCE_CHANGED');assert.equal((await readdir(dir)).length,0);
});
