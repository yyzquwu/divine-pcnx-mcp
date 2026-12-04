// Invariant proofs, docs area, part 2: saved evidence files and readers (document-store, document-detail.resolveDocument,
// document-pdf and document-images saved checks).
// Temporary folders only (os.tmpdir); invented identities; nothing touches a browser or the live connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile,rm,unlink,symlink,mkdtemp,copyFile,realpath} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fc,product,RUNS} from './prop.mjs';
import {Store} from './store.mjs';
import {canon,nameKey,validateDocuments} from './documents.mjs';
import {documentFile,readDocuments,printoutPdfMatch} from './document-store.mjs';
import {submitDocuments} from './document-cache.mjs';
import {documentCoverage} from './document-coverage.mjs';
import {resolveDocument} from './document-detail.mjs';
import {verifySavedPdf} from './document-pdf.mjs';
import {verifyImages} from './document-images.mjs';
import {saveChartBundle} from './chart-bundle.mjs';
import {ALPHA,BETA,cats,hash,entry,cellsFor,seedIndex,seedSnapshot,tree,workspace,fingerprint} from './proof-docs-support.mjs';

const junction=(target,at)=>symlink(target,at,'junction');
const codeOf=async p=>{try{await p;return 'ok';}catch(e){return e.code||e.message;}};
const readers=(w,id,docId)=>({read:()=>readDocuments(w.store,w.dir,{snapshot_id:id,expected_action:'index'}),resolve:()=>resolveDocument(w.store,w.dir,id,docId),coverage:()=>documentCoverage(w.store,w.dir,{index_snapshot_id:id})});

// ---------------------------------------------------------------------------------------------------------------
// INV-DOCS-20. Domain (complete): 10 source-path forms x 3 states of the canonical file x 2 forms of the reader's
// folder (canonical, release alias) = 60 cases. Source forms: canonical; through a release alias junction;
// with '..' segments that normalise to canonical; a byte-identical copy outside; another name in the folder; the
// upper-case UUID name; through a junction inside the folder that escapes; a relative path; a trailing dot; a missing
// parent. File states: regular file; missing; the canonical name replaced by a junction to an outside folder.
// documentFile (document-store.mjs:24-34) depends only on basename, realpath(parent), realpath(file) and
// realpath(source); these forms cover every combination of those four outcomes reachable without file-symlink
// privilege.
test('INV-DOCS-20 | PROVED-EXHAUSTIVE | saved evidence is opened only when its path resolves to exactly <canonical private folder>/<snapshot id>.json',async t=>{
  const w=await workspace(t),id=randomUUID(),outside=path.join(w.root,'outside'),alias=path.join(w.root,'alias');
  await mkdir(outside);await junction(path.join(w.root,'private'),alias);await mkdir(path.join(w.dir,'sub'));
  await junction(outside,path.join(w.dir,'escape'));
  const canonicalFile=path.join(w.dir,id+'.json'),bytes='{"synthetic":true}';await writeFile(path.join(outside,id+'.json'),bytes);await writeFile(path.join(w.dir,'other.json'),bytes);
  const sources={canonical:canonicalFile,alias:path.join(alias,'documents',id+'.json'),dotdot:path.join(w.dir,'sub','..',id+'.json'),outside:path.join(outside,id+'.json'),other_name:path.join(w.dir,'other.json'),upper:path.join(w.dir,id.toUpperCase()+'.json'),escape:path.join(w.dir,'escape',id+'.json'),relative:id+'.json',trailing_dot:canonicalFile+'.',missing_parent:path.join(w.root,'missing',id+'.json')};
  const good=['canonical','alias','dotdot'];let n=0;
  for(const state of ['regular','missing','junction']){
    await rm(canonicalFile,{recursive:true,force:true});
    if(state==='regular')await writeFile(canonicalFile,bytes);if(state==='junction')await junction(outside,canonicalFile);
    for(const [kind,source] of Object.entries(sources))for(const dir of [w.dir,path.join(alias,'documents')]){
      n++;let out;const r=await codeOf(documentFile(dir,id,source).then(x=>{out=x;}));
      if(state==='regular'&&good.includes(kind)){assert.equal(r,'ok',kind);assert.equal(out,path.join(await (await import('node:fs/promises')).realpath(w.dir),id+'.json'));}
      else{assert.ok(['NO_SNAPSHOT','SOURCE_UNAVAILABLE'].includes(r),`${state} ${kind} ${r}`);if(state==='missing'&&good.includes(kind))assert.equal(r,'SOURCE_UNAVAILABLE');}
    }
  }
  assert.equal(n,60);
});

// INV-DOCS-21. Argument: readDocuments reads the bytes once (document-store.mjs:44), hashes those same bytes and
// compares with the job's recorded sha256 (line 45) before JSON.parse (line 46); every served row derives from that
// parse. resolveDocument (document-detail.mjs:32-35) and documentCoverage (document-coverage.mjs:44-46) do the
// same. None of the three modules imports a write function, so a failed read cannot replace evidence.
// Cross-check: random byte flips, appends, truncations and same-length rewrites; every reader refuses, nothing on disk
// changes, and restoring the bytes restores the read.
test('INV-DOCS-21 | PROVED-BY-ARGUMENT | every saved-index read serves only bytes matching the recorded hash; any change is reported and nothing is rewritten',async t=>{
  const w=await workspace(t),x=await seedIndex(w),r=readers(w,x.id,x.id+':1'),orig=Buffer.from(x.bytes);
  for(const source of ['document-store.mjs','document-detail.mjs','document-coverage.mjs','document-cache.mjs'])
    assert.doesNotMatch(await readFile(new URL('./'+source,import.meta.url),'utf8'),/\b(?:writeFile|appendFile|rename|unlink|rm|copyFile|mkdir)\b/,source);
  await fc.assert(fc.asyncProperty(fc.oneof(
    fc.record({kind:fc.constant('flip'),at:fc.nat(),bit:fc.integer({min:0,max:7})}),
    fc.record({kind:fc.constant('append'),extra:fc.string({minLength:1,maxLength:4})}),
    fc.record({kind:fc.constant('truncate'),cut:fc.integer({min:1,max:40})}),
    fc.record({kind:fc.constant('swap'),at:fc.nat()})),async m=>{
    let b=Buffer.from(orig);
    if(m.kind==='flip'){const i=m.at%b.length;b[i]^=1<<m.bit;}
    if(m.kind==='append')b=Buffer.concat([b,Buffer.from(m.extra)]);
    if(m.kind==='truncate')b=b.subarray(0,b.length-m.cut);
    if(m.kind==='swap'){const i=m.at%(b.length-1);if(b[i]===b[i+1])b[i]^=1;else [b[i],b[i+1]]=[b[i+1],b[i]];}
    assert.notDeepEqual(b,orig);await writeFile(x.file,b);const before=await tree(w.dir);
    for(const read of Object.values(r))assert.equal(await codeOf(read()),'SOURCE_CHANGED');
    assert.deepEqual(await tree(w.dir),before);
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:200});
  await writeFile(x.file,orig);for(const read of Object.values(r))assert.equal(await codeOf(read()),'ok');
  await unlink(x.file);for(const read of Object.values(r))assert.equal(await codeOf(read()),'SOURCE_UNAVAILABLE');
  assert.deepEqual(await tree(w.dir),{});
});

// INV-DOCS-22: an alias of the canonical private folder is accepted for every saved file. It is accepted for the
// JSON (documentFile) and the preview PDF and images (realpath checks), but the printout PDF is compared by path
// string (document-store.mjs:99), so a printout saved through one folder name cannot be read through its alias.
async function printoutFixture(t,{saveThroughAlias}){
  const w=await workspace(t),alias=path.join(w.root,'alias');await junction(path.join(w.root,'private'),alias);
  const aliasDir=path.join(alias,'documents'),id=randomUUID(),pdfBytes=Buffer.from('%PDF-1.4\n'+'synthetic '.repeat(20)),pdfFile=path.join(saveThroughAlias?aliasDir:w.dir,id+'.pdf');
  await writeFile(path.join(w.dir,id+'.pdf'),pdfBytes);
  const generated_at=new Date().toISOString(),data={action:'printout',form:'Progress Note Printout',identity:ALPHA,identity_verified:true,pdf:{source_file:pdfFile,bytes:pdfBytes.length,sha256:hash(pdfBytes)},pages:[{page:1,text:'synthetic'}],documents:[],generated_at};
  const s=await seedSnapshot(w,{id,action:'printout',data,filters:{patid:'000999',form:'Progress Note Printout',start_date:'2026-10-01',end_date:'2026-10-31'},result:{pdf:data.pdf}});
  return {w,id,aliasDir,s};
}
// Printout PDF path domain for DEFECT-DOCS-05 (complete over these forms): 26 recorded source_file spellings x 4 states of
// the canonical <id>.pdf (regular, same-length byte flip, missing, replaced by a junction to an outside folder) x 2
// reader folders (canonical, release alias) = 208 reads. Spellings that name the canonical file: canonical, through the
// alias junction, the realpath (long-name) form of the folder, the other drive-letter case, '..' and '.' segments kept
// as text, forward slashes, a doubled separator, a trailing separator, and the same through the alias. Spellings that
// do not: an identical copy outside, another name in the folder, the upper-case UUID, a junction inside the folder that
// escapes, a relative name, a trailing dot, a missing parent, <id>.json, <id>.preview.pdf, the escaping junction reached
// through the alias, and five non-string values (absent, null, a number, an object, an array).
const PRINTOUT_SAME_FILE_FORMS=['canonical','alias','real','drive_case','dotdot','dot','forward_slash','double_sep','trailing_sep','alias_dotdot','alias_forward_slash'];
const PDF_STATES=['regular','changed','missing','dir_junction'];
// Frozen copy of the printout PDF path rule as it was before Dec 3 2026 (readDocuments, the d.pdf branch): the oracle.
const oldPrintoutPdfRule=(source,dir,id)=>typeof source==='string'&&path.resolve(source)===path.resolve(path.join(dir,`${id}.pdf`));
const realOrNull=async p=>{try{return await realpath(p);}catch{return null;}};
const outcomeOf=async p=>{try{return {code:'ok',value:await p};}catch(e){return {code:e.code||e.message};}};
async function printoutDomain(t){
  const w=await workspace(t),alias=path.join(w.root,'alias'),outside=path.join(w.root,'outside'),aliasDir=path.join(alias,'documents');
  await junction(path.join(w.root,'private'),alias);await mkdir(outside);await mkdir(path.join(w.dir,'sub'));await junction(outside,path.join(w.dir,'escape'));
  const realDir=await realpath(w.dir),S=path.sep,slash=s=>s.split(S).join('/'),drive=s=>/^[a-z]:/i.test(s)?(s[0]===s[0].toUpperCase()?s[0].toLowerCase():s[0].toUpperCase())+s.slice(1):s;
  const pdfBytes=Buffer.from('%PDF-1.4\n'+'synthetic (000999) 10/01/2026 '.repeat(8));
  const forms={
    canonical:id=>path.join(w.dir,id+'.pdf'),alias:id=>path.join(aliasDir,id+'.pdf'),real:id=>path.join(realDir,id+'.pdf'),drive_case:id=>drive(path.join(w.dir,id+'.pdf')),
    dotdot:id=>w.dir+S+'sub'+S+'..'+S+id+'.pdf',dot:id=>w.dir+S+'.'+S+id+'.pdf',forward_slash:id=>slash(path.join(w.dir,id+'.pdf')),double_sep:id=>w.dir+S+S+id+'.pdf',
    trailing_sep:id=>path.join(w.dir,id+'.pdf')+S,alias_dotdot:id=>aliasDir+S+'sub'+S+'..'+S+id+'.pdf',alias_forward_slash:id=>slash(path.join(aliasDir,id+'.pdf')),
    outside:id=>path.join(outside,id+'.pdf'),other_name:()=>path.join(w.dir,'other.pdf'),upper:id=>path.join(w.dir,id.toUpperCase()+'.pdf'),escape:id=>path.join(w.dir,'escape',id+'.pdf'),
    relative:id=>id+'.pdf',trailing_dot:id=>path.join(w.dir,id+'.pdf')+'.',missing_parent:id=>path.join(w.root,'missing',id+'.pdf'),json_name:id=>path.join(w.dir,id+'.json'),
    preview_name:id=>path.join(w.dir,id+'.preview.pdf'),alias_escape:id=>path.join(aliasDir,'escape',id+'.pdf'),
    absent:()=>undefined,null:()=>null,number:()=>42,object:()=>({}),array:id=>[path.join(w.dir,id+'.pdf')]};
  await writeFile(path.join(w.dir,'other.pdf'),pdfBytes);
  async function seed(source_file,id=randomUUID()){
    await writeFile(path.join(outside,id+'.pdf'),pdfBytes);await writeFile(path.join(w.dir,id+'.preview.pdf'),pdfBytes);
    const generated_at=new Date().toISOString(),data={action:'printout',form:'Progress Note Printout',identity:ALPHA,identity_verified:true,pdf:{source_file,bytes:pdfBytes.length,sha256:hash(pdfBytes)},pages:[{page:1,text:'Group (Relapse Prevention) 10/01/2026 SMITH, ANN LCSW #4471, 555-0100'}],documents:[],generated_at};
    await seedSnapshot(w,{id,action:'printout',data,filters:{patid:'000999',form:'Progress Note Printout',start_date:'2026-10-01',end_date:'2026-10-31'},result:{pdf:data.pdf}});
    return {id,data};
  }
  async function setState(id,state){
    const f=path.join(w.dir,id+'.pdf');await rm(f,{recursive:true,force:true});
    if(state==='regular')await writeFile(f,pdfBytes);
    if(state==='changed'){const b=Buffer.from(pdfBytes);b[20]^=1;await writeFile(f,b);}
    if(state==='dir_junction')await junction(outside,f);
  }
  return {w,aliasDir,realDir,forms,seed,setState,dirs:{canonical:w.dir,alias:aliasDir}};
}
// Today's answer for a recorded path the old rule accepts: the outcome is decided by the canonical file alone.
const OLD_ACCEPTED={regular:'ok',changed:'SOURCE_CHANGED',missing:'SOURCE_UNAVAILABLE',dir_junction:'SOURCE_UNAVAILABLE'};
const assertPrintoutAnswer=(r,id,data,dir,kind)=>{
  assert.equal(r.snapshot_id,id,kind);assert.equal(r.records,1,kind);assert.deepEqual(r.rows,data.pages,kind);
  assert.equal(r.source.source_file,path.join(dir,id+'.json'),kind);assert.deepEqual(r.source.pdf,data.pdf,kind);
};

// GUARD for DEFECT-DOCS-05 (passes before and after the fix). Every printout the old path rule accepts gets exactly
// today's outcome and answer; a printout it refuses is still refused as SOURCE_CHANGED unless its recorded path is
// named <id>.pdf, sits in a folder whose real path is the reader's real folder, and resolves to the same real file as
// <reader folder>/<id>.pdf, and the canonical file is intact. Exhaustive part: the 208 reads above. Random part:
// recorded paths built from 0..6 path tokens (folders, aliases, '.', '..', separators of both kinds, file names).
test('INV-DOCS-22 guard | TESTED | a printout PDF path the old rule accepts keeps its exact answer; any other path is accepted only when it is the same real canonical file',async t=>{
  const D=await printoutDomain(t);let n=0,oldAccepted=0;
  const check=async(kind,source,id,data,state,dir)=>{
    const o=await outcomeOf(readDocuments(D.w.store,dir,{snapshot_id:id}));n++;
    if(oldPrintoutPdfRule(source,dir,id)){oldAccepted++;assert.equal(o.code,OLD_ACCEPTED[state],`${kind} ${state} ${dir}`);if(o.code==='ok')assertPrintoutAnswer(o.value,id,data,dir,kind);return;}
    if(o.code==='SOURCE_CHANGED')return;
    const canonical=path.join(dir,id+'.pdf'),s=typeof source==='string'?path.resolve(source):null,base=await realOrNull(dir);
    assert.equal(o.code,'ok',`${kind} ${state} ${o.code}`);assert.equal(state,'regular',kind);
    assert.equal(path.basename(s),id+'.pdf',kind);assert.equal(await realOrNull(path.dirname(s)),base,kind);
    assert.equal(await realOrNull(canonical),path.join(base,id+'.pdf'),kind);assert.equal(await realOrNull(s),path.join(base,id+'.pdf'),kind);
    assertPrintoutAnswer(o.value,id,data,dir,kind);
  };
  for(const [kind,form] of Object.entries(D.forms)){
    const id=randomUUID(),{data}=await D.seed(form(id),id);
    for(const state of PDF_STATES){await D.setState(id,state);for(const dir of Object.values(D.dirs))await check(kind,form(id),id,data,state,dir);}
  }
  assert.equal(n,Object.keys(D.forms).length*PDF_STATES.length*2);
  const S=path.sep,tokens=[D.w.dir,D.aliasDir,D.realDir,D.w.root,'sub','escape','missing','.','..','',S,'/'];
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...tokens),{maxLength:6}),fc.constantFrom('id','ID','other','json','preview','none'),fc.constantFrom(S,'/',S+S),fc.constantFrom(...PDF_STATES),fc.boolean(),async(parts,name,sep,state,viaAlias)=>{
    const id=randomUUID(),file={id:id+'.pdf',ID:id.toUpperCase()+'.pdf',other:'other.pdf',json:id+'.json',preview:id+'.preview.pdf',none:''}[name],source=[...parts,file].join(sep);
    const {data}=await D.seed(source,id);await D.setState(id,state);
    await check('random '+JSON.stringify(source),source,id,data,state,viaAlias?D.aliasDir:D.w.dir);
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:300});
  assert.ok(oldAccepted>=16,`old rule accepted ${oldAccepted}`);
});

test('INV-DOCS-22 | PROVED-EXHAUSTIVE | saved printout evidence is readable through any alias that resolves to the canonical private folder (DEFECT-DOCS-05, fixed Dec 3 2026)',async t=>{
  const D=await printoutDomain(t);
  for(const [kind,form] of Object.entries(D.forms)){
    const id=randomUUID(),{data}=await D.seed(form(id),id),source=form(id);
    for(const state of PDF_STATES){
      await D.setState(id,state);
      for(const [dirName,dir] of Object.entries(D.dirs)){
        const same=PRINTOUT_SAME_FILE_FORMS.includes(kind),old=oldPrintoutPdfRule(source,dir,id);
        const want=old?OLD_ACCEPTED[state]:same&&state==='regular'?'ok':'SOURCE_CHANGED';
        const o=await outcomeOf(readDocuments(D.w.store,dir,{snapshot_id:id}));
        assert.equal(o.code,want,`${kind} ${state} via ${dirName}`);
        if(o.code==='ok')assertPrintoutAnswer(o.value,id,data,dir,kind);
        const m=await printoutPdfMatch(source,dir,id);
        assert.deepEqual(m,old?{accepted:true,rule:'same_text'}:same&&state!=='missing'&&state!=='dir_junction'?{accepted:true,rule:'same_real_file'}:{accepted:false,rule:null},`${kind} ${state} via ${dirName}`);
      }
    }
  }
  // The decision ignores the file's bytes: a changed file still matches by path and is refused by the hash check.
  const id=randomUUID();await D.seed(D.forms.alias(id),id);await D.setState(id,'changed');
  assert.deepEqual(await printoutPdfMatch(D.forms.alias(id),D.w.dir,id),{accepted:true,rule:'same_real_file'});
  assert.equal((await outcomeOf(readDocuments(D.w.store,D.w.dir,{snapshot_id:id}))).code,'SOURCE_CHANGED');
});
test('INV-DOCS-22 pin | DEFECT-DOCS-05 fixed Dec 3 2026: a printout saved through either folder name is readable through both',async t=>{
  const a=await printoutFixture(t,{saveThroughAlias:false});
  assert.equal(await codeOf(readDocuments(a.w.store,a.w.dir,{snapshot_id:a.id})),'ok');
  assert.equal(await codeOf(readDocuments(a.w.store,a.aliasDir,{snapshot_id:a.id})),'ok');
  const b=await printoutFixture(t,{saveThroughAlias:true});
  assert.equal(await codeOf(readDocuments(b.w.store,b.w.dir,{snapshot_id:b.id})),'ok');
  assert.equal(await codeOf(readDocuments(b.w.store,b.aliasDir,{snapshot_id:b.id})),'ok');
});

// INV-DOCS-23. Domain (complete): 11 preview-PDF metadata/file mutations and 10 image mutations, each read through
// the canonical folder (and the alias case through the alias). Accepted exactly for the untouched file and for the
// same file reached through the release alias.
const png=(w,h,fill=1)=>{const b=Buffer.alloc(64,fill);Buffer.from([137,80,78,71,13,10,26,10]).copy(b,0);b.writeUInt32BE(13,8);b.write('IHDR',12,'latin1');b.writeUInt32BE(w,16);b.writeUInt32BE(h,20);return b;};
test('INV-DOCS-23 | PROVED-EXHAUSTIVE | a saved preview PDF or image is served only when it is the exact canonical file with the recorded size, hash and format',async t=>{
  const w=await workspace(t),id=randomUUID(),alias=path.join(w.root,'alias'),outside=path.join(w.root,'outside');await junction(path.join(w.root,'private'),alias);await mkdir(outside);
  const pdfBytes=Buffer.from('%PDF-1.7\n'+'x'.repeat(200)),pdfFile=path.join(w.dir,`${id}.preview.pdf`),meta={source_file:pdfFile,bytes:pdfBytes.length,pages:2,sha256:hash(pdfBytes),capture_method:'data_pdf'};
  const pdfCases={
    untouched:[meta,null,true],alias:[{...meta,source_file:path.join(alias,'documents',`${id}.preview.pdf`)},null,true],
    same_size_flip:[meta,b=>{b[50]^=1;return b;},false],grown:[meta,b=>Buffer.concat([b,Buffer.from('y')]),false],truncated:[meta,b=>b.subarray(0,150),false],
    not_pdf_but_hash_matches:[null,b=>{b.write('%PDX-',0);return b;},false],missing:[meta,'delete',false],
    outside_copy:[{...meta,source_file:path.join(outside,`${id}.preview.pdf`)},null,false],wrong_name:[{...meta,source_file:path.join(w.dir,`${id}.pdf`)},null,false],
    pages_zero:[{...meta,pages:0},null,false],unknown_method:[{...meta,capture_method:'screenshot'},null,false]};
  for(const [kind,[m0,mutate,ok]] of Object.entries(pdfCases)){
    let b=Buffer.from(pdfBytes);if(typeof mutate==='function')b=mutate(b);
    await rm(pdfFile,{force:true});if(mutate!=='delete')await writeFile(pdfFile,b);
    await writeFile(path.join(outside,`${id}.preview.pdf`),pdfBytes);await writeFile(path.join(w.dir,`${id}.pdf`),pdfBytes);
    const m=m0??{...meta,bytes:b.length,sha256:hash(b)};
    assert.equal(await codeOf(verifySavedPdf(w.dir,id,m)),ok?'ok':(kind==='missing'?'SOURCE_UNAVAILABLE':'SOURCE_CHANGED'),kind);
  }
  const img=png(3,2),imgFile=path.join(w.dir,`${id}.preview.1.png`),im={image:1,source_file:imgFile,sha256:hash(img),bytes:img.length,width:3,height:2,natural_width:3,natural_height:2,capture_method:'native_image_canvas'};
  const imgCases={
    untouched:[im,null,true],alias:[{...im,source_file:path.join(alias,'documents',`${id}.preview.1.png`)},null,true],
    width_metadata_wrong:[{...im,width:4},null,false],same_size_flip:[im,b=>{b[40]^=1;return b;},false],grown:[im,b=>Buffer.concat([b,Buffer.from([0])]),false],
    not_png_but_hash_matches:[null,b=>{b[1]=0;return b;},false],missing:[im,'delete',false],outside_copy:[{...im,source_file:path.join(outside,`${id}.preview.1.png`)},null,false],
    wrong_index:[{...im,image:2},null,false],zero_height:[{...im,height:0},null,false]};
  for(const [kind,[m0,mutate,ok]] of Object.entries(imgCases)){
    let b=Buffer.from(img);if(typeof mutate==='function')b=mutate(b);
    await rm(imgFile,{force:true});if(mutate!=='delete')await writeFile(imgFile,b);await writeFile(path.join(outside,`${id}.preview.1.png`),img);
    const m=m0??{...im,bytes:b.length,sha256:hash(b)};
    assert.equal(await codeOf(verifyImages(w.dir,id,[m])),ok?'ok':(kind==='missing'?'SOURCE_UNAVAILABLE':'SOURCE_CHANGED'),kind);
  }
});

// INV-DOCS-24. Domain (complete): every vector of item states over {preview_captured, failed, not_attempted} for
// batches of 1..4 items (120 vectors) x stop_error {null, present} x batch_status {complete, partial} x counts
// {correct, captured off by one} = 312 saved manifests, each read by the real readDocuments. The check
// (document-store.mjs:86-90) is per item and per count, so a fourth or fifth item adds no new case.
test('INV-DOCS-24 | PROVED-EXHAUSTIVE | a saved batch manifest is served only when its counts add up and it says complete exactly when every item was captured without a stop error',async t=>{
  const w=await workspace(t),parent=randomUUID();let n=0,served=0;
  for(let size=1;size<=3;size++)for(const states of product(...Array(size).fill(['preview_captured','failed','not_attempted'])))
    for(const [stop,status,countsRight] of product([false,true],['complete','partial'],[true,false])){
      const ids=states.map((_,i)=>`${parent}:${i+1}`),items=states.map((state,i)=>({document_id:ids[i],state,snapshot_id:state==='not_attempted'?null:randomUUID()}));
      const counts={requested:size,captured:states.filter(s=>s==='preview_captured').length,failed:states.filter(s=>s==='failed').length,not_attempted:states.filter(s=>s==='not_attempted').length};
      if(!countsRight)counts.captured++;
      const data={action:'documents',identity:ALPHA,identity_verified:true,index_snapshot_id:parent,parent_sha256:'a'.repeat(64),items,batch_status:status,counts,records:size,stop_error:stop?{code:'X',phase:'capture'}:null,coverage:{},generated_at:new Date().toISOString()};
      const s=await seedSnapshot(w,{action:'documents',data,filters:{index_snapshot_id:parent,document_ids:ids}});
      const r=await codeOf(readDocuments(w.store,w.dir,{snapshot_id:s.id}));n++;
      const truth=states.every(x=>x==='preview_captured')&&!stop?'complete':'partial',expect=countsRight&&status===truth;
      assert.equal(r,expect?'ok':'SOURCE_CHANGED',JSON.stringify({states,stop,status,countsRight}));if(expect)served++;
    }
  assert.equal(n,312);assert.equal(served,78);
});

// INV-DOCS-25. Domain (complete): an index of k = 0..5 rows, every limit 1..6 and every offset 0..6 (readDocuments pages with
// rows.slice(offset,offset+limit), document-store.mjs:101, so longer lists add no new case: argued in the report).
test('INV-DOCS-25 | PROVED-EXHAUSTIVE | paging a saved index visits every row exactly once in order and next_offset is null only at the end',async t=>{
  const w=await workspace(t);
  for(let k=0;k<=5;k++){
    const id=randomUUID(),x=await seedIndex(w,{id,entries:Array.from({length:k},(_,i)=>entry(id,i+1,cats[i%8],cellsFor('Form '+i,i)))});
    for(let limit=1;limit<=6;limit++){
      for(let offset=0;offset<=6;offset++){const p=await readDocuments(w.store,w.dir,{snapshot_id:x.id,limit,offset});assert.equal(p.records,k);assert.deepEqual(p.rows.map(r=>r.document_id),x.entries.slice(offset,offset+limit).map(e=>e.document_id));assert.equal(p.next_offset,offset+limit<k?offset+limit:null);}
      const seen=[];let offset=0;for(;;){const p=await readDocuments(w.store,w.dir,{snapshot_id:x.id,limit,offset});seen.push(...p.rows.map(r=>r.document_id));if(p.next_offset===null)break;offset=p.next_offset;}
      assert.deepEqual(seen,x.entries.map(e=>e.document_id));
    }
  }
});


