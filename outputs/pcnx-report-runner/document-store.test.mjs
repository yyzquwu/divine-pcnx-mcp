import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,unlink,rm,realpath} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from './store.mjs';
import {readDocuments} from './document-store.mjs';
import {resolveDocument} from './document-detail.mjs';
import {submitDocuments} from './document-cache.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const link=(target,file)=>symlink(target,file,process.platform==='win32'?'junction':'dir');
async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'pcnx-document-alias-')),privateDir=path.join(root,'private'),dir=path.join(privateDir,'documents'),old=path.join(root,'old-private'),current=path.join(root,'new-private'),id=randomUUID(),store=new Store(':memory:');
 await mkdir(dir,{recursive:true});await link(privateDir,old);await link(privateDir,current);
 t.after(async()=>{store.close();assert.equal(path.dirname(root),path.resolve(tmpdir()));await rm(root,{recursive:true,force:true});});
 const cells=['Fictional Assessment','1','10/01/2026','10 AM','Fictional Author','Final'],category='Clinical Documentation',identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true},generated_at=new Date().toISOString();
 const data={action:'index',identity,identity_verified:true,generated_at,entries:[{document_id:id+':1',category,document_type:cells[0],metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}}],coverage:{longitudinal_completeness:false}};
 const bytes=JSON.stringify(data),file=path.join(dir,id+'.json');await writeFile(file,bytes);
 const job=store.save({id,state:'complete',filters:{report:'patient-documents',action:'index',patid:'000123',programs:['ALL'],format:'json'},created_at:generated_at,finished_at:generated_at,result:{action:'index',identity,identity_verified:true,generated_at,source_file:path.join(old,'documents',id+'.json'),sha256:hash(bytes)}});
 const readDir=path.join(current,'documents'),readers=[()=>readDocuments(store,readDir,{snapshot_id:id,expected_action:'index'}),()=>resolveDocument(store,readDir,id,id+':1')];
 return {root,dir,readDir,id,file,job,store,data,bytes,readers,save:()=>store.save(job)};
}

test('saved document evidence accepts directory release aliases without recapture or metadata mutation',async t=>{
 const f=await fixture(t),before=JSON.stringify(f.store.job(f.id));
 assert.notEqual(path.resolve(f.job.result.source_file),path.join(f.readDir,f.id+'.json'));
 assert.equal(await realpath(f.job.result.source_file),await realpath(f.file));
 const [saved,resolved]=await Promise.all(f.readers.map(read=>read()));
 assert.equal(saved.source.sha256,f.job.result.sha256);assert.equal(resolved.source.sha256,f.job.result.sha256);assert.equal(resolved.entry.document_id,f.id+':1');assert.equal(saved.rows[0].document_id,f.id+':1');
 const reused=await submitDocuments(f.store,{submit:()=>assert.fail('Valid saved index must not queue another capture')},f.readDir,{action:'index',patid:'000123',max_age_minutes:60});
 assert.equal(reused.id,f.id);assert.equal(reused.cache_hashes_verified,true);assert.equal(reused.saved_not_live,true);assert.equal(JSON.stringify(f.store.job(f.id)),before);
});

test('saved document aliases reject outside directories and different or missing evidence files',async t=>{
 for(const kind of ['outside','wrong-file','missing-parent','missing-file','junction-escape','expected-file-escape']){
  const f=await fixture(t),outside=path.join(f.root,'outside');await mkdir(outside);await writeFile(path.join(outside,f.id+'.json'),f.bytes);
  if(kind==='outside')f.job.result.source_file=path.join(outside,f.id+'.json');
  if(kind==='wrong-file'){f.job.result.source_file=path.join(f.dir,'other.json');await writeFile(f.job.result.source_file,f.bytes);}
  if(kind==='missing-parent')f.job.result.source_file=path.join(f.root,'missing',f.id+'.json');
  if(kind==='missing-file')await unlink(f.file);
  if(kind==='junction-escape'){await link(outside,path.join(f.dir,'escape'));f.job.result.source_file=path.join(f.readDir,'escape',f.id+'.json');}
  // Directory reparse points require no file-symlink privilege on Windows. A
  // UUID-named link must not redirect the expected private evidence location.
  if(kind==='expected-file-escape'){await unlink(f.file);await link(outside,f.file);}
  f.save();for(const read of f.readers)await assert.rejects(read(),e=>e.code===(kind.startsWith('missing-')?'SOURCE_UNAVAILABLE':'NO_SNAPSHOT'),kind);
 }
});

test('saved directory aliases still enforce content hashes, document types and recorded identity',async t=>{
 const f=await fixture(t);await writeFile(f.file,f.bytes+' ');for(const read of f.readers)await assert.rejects(read(),e=>e.code==='SOURCE_CHANGED');
 await writeFile(f.file,f.bytes);f.job.result.identity={...f.data.identity,patid:'999'};f.save();for(const read of f.readers)await assert.rejects(read(),e=>e.code==='IDENTITY_MISMATCH');
 f.job.result.identity=f.data.identity;f.data.action='profile';const bytes=JSON.stringify(f.data);await writeFile(f.file,bytes);f.job.result.sha256=hash(bytes);f.save();for(const read of f.readers)await assert.rejects(read(),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
});
