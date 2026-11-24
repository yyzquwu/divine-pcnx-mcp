import test from 'node:test';
import assert from 'node:assert/strict';
import {pagePrintoutMetadata} from './document-printout.mjs';

const sha='a'.repeat(64);
const source=()=>({form:'Progress Note Printout',pdf:{sha256:sha},identity:{patid:'123'},pages:Array.from({length:186},(_,i)=>({page:i+1,text:'Fictional page evidence.'})),documents:Array.from({length:62},(_,i)=>({document_ref:`${sha}:p${3*i+1}-${3*i+3}`,document_type:'Progress Note Printout',first_page:3*i+1,last_page:3*i+3,document_date:'2026-10-01',site:'Fictional Program',source_record_id:null}))});

test('a page read returns only overlapping document metadata and exact total',()=>{
 const d=source(),before=JSON.stringify(d),m=pagePrintoutMetadata(d,{offset:61,limit:1});
 assert.equal(m.documents_total,62);assert.equal(m.documents.length,1);assert.deepEqual(m.documents[0],d.documents[20]);
 assert.equal(m.documents[0].first_page,61);assert.equal(m.documents[0].last_page,63);
 assert.equal(m.document_metadata_scope.first_page,62);assert.equal(m.document_metadata_scope.last_page,62);assert.equal(m.document_metadata_scope.derived,false);
 assert.equal(JSON.stringify(d),before);
 assert(JSON.stringify(m).length<JSON.stringify(d.documents).length/8);
});

test('continuation pages and boundary reads retain each owning document reference',()=>{
 const d=source(),m=pagePrintoutMetadata(d,{offset:62,limit:2});
 assert.deepEqual(m.documents.map(x=>x.document_ref),[d.documents[20].document_ref,d.documents[21].document_ref]);
 assert.equal(m.document_metadata_scope.first_page,63);assert.equal(m.document_metadata_scope.last_page,64);
 assert.equal(pagePrintoutMetadata(d,{offset:185,limit:100}).document_metadata_scope.last_page,186);
 const empty=pagePrintoutMetadata(d,{offset:999,limit:1});assert.equal(empty.documents_total,62);assert.deepEqual(empty.documents,[]);assert.equal(empty.document_metadata_scope.first_page,null);assert.equal(empty.document_metadata_scope.last_page,null);
});

test('legacy printouts derive page linkage without returning every document',()=>{
 const d={form:'Progress Note Printout',pdf:{sha256:sha},pages:[{text:'Date of Service: 10/01/2026\nProgram: Fictional One'},{text:'Continued content.'},{text:'Date of Service: 10/02/2026\nProgram: Fictional Two'}]};
 const m=pagePrintoutMetadata(d,{offset:1,limit:1});assert.equal(m.documents_total,2);assert.equal(m.documents.length,1);assert.equal(m.documents[0].document_ref,`${sha}:p1-2`);assert.equal(m.documents[0].service_date,'2026-10-01');assert.equal(m.document_metadata_scope.derived,true);assert.equal(d.documents,undefined);
});

test('note metadata preserves blank fields and reads only their labelled values',()=>{
 const note=lines=>pagePrintoutMetadata({form:'Progress Note Printout',pdf:{sha256:sha},
  pages:[{text:['Date of Service: 10/01/2026',...lines].join('\n')}]}).documents[0];
 const blank=note(['Note Type:', 'Service Type: Counseling']);
 assert.deepEqual([blank.note_type,blank.service_type],[null,'Counseling']);
 const printed=note(['Narrative mentions Note Type: Other','NOTE TYPE: Group   SERVICE TYPE: Counseling']);
 assert.deepEqual([printed.note_type,printed.service_type],['Group','Counseling']);
 assert.equal(note(['Episode: 1\tNote Type: Group']).note_type,'Group');
 assert.equal(note(['Client Name: Example, Alpha    Note Type: Individual']).note_type,'Individual');
 assert.equal(note(['Rendering Provider Name: SYNTHETIC COUNSELOR']).provider_name,'SYNTHETIC COUNSELOR');
 assert.equal(note(['1. NOTE TYPE: Group']).note_type,'Group');
 const wrapped=note(['Note Type:','Individual','Service Type:','Counseling','Program:','Example Center',
  'Provider Name:','Example Staff','Service Start Time:','09:00 AM','First synthetic narrative.']);
 assert.deepEqual([wrapped.note_type,wrapped.service_type,wrapped.site,wrapped.provider_name,wrapped.service_start_time],
  ['Individual','Counseling','Example Center','Example Staff','09:00 AM']);
 for(const name of ['Example Staff','Jordan Q.',"María O’Neill",'Maria de la Cruz','Dr. Example Staff','Linh van der Berg, LMFT']){
  assert.equal(note(['Provider Name:',name,'The client discussed the visit.']).provider_name,name);
 }
 assert.equal(note(['Rendering Provider Name:','Jordan Q.','Service End Time: 10:00 AM']).provider_name,'Jordan Q.');
 assert.equal(note(['Provider Name:','The client discussed the visit.']).provider_name,null);
 for(const heading of ['Individual Session','Session Summary','Mental Status Exam','Client Arrived On Time']){
  assert.equal(note(['Provider Name:',heading,'The client discussed the visit.']).provider_name,null);
 }
 assert.equal(note(['Provider Name:','Note Type: Individual']).provider_name,null);
 const unbound=note(['Note Type:','This sentence begins the note.','Service Type: Counseling']);
 assert.equal(unbound.note_type,null);
 const cross=pagePrintoutMetadata({form:'Progress Note Printout',pdf:{sha256:sha},
  pages:[{text:'Date of Service: 10/01/2026\nNote Type:'},{text:'Continuation\nService Type: Counseling'}]});
 assert.equal(cross.documents[0].note_type,null);
});

test('a complete final signature can close a note before another date on the same page',()=>{
 const form='Progress Note Printout',pdf={sha256:sha};
 const pages=[{text:['Date of Service: 10/01/2026','First entry.',
  'Final - Electronically Signed: 10/01/2026; 10:15 AM Date/Time: FIRST SYNTHETIC SIGNER',
  'Date of Service: 10/02/2026','Second entry.'].join('\n')}];
 const result=pagePrintoutMetadata({form,pdf,pages},{offset:0,limit:1});
 assert.deepEqual(result.documents.map(m=>[m.service_date,m.finalized_by]),[
  ['2026-10-01','FIRST SYNTHETIC SIGNER'],['2026-10-02',null]
 ]);
 const ambiguous=[{text:['Date of Service: 10/01/2026','Client attended group and completed worksheet (3)',
  'Date of Service: 10/02/2026'].join('\n')}];
 assert.throws(()=>pagePrintoutMetadata({form,pdf,pages:ambiguous}),{code:'DOCUMENT_IDENTITY_REVIEW'});
});
test('provider fields retain printed surname forms and exclude following note headings',()=>{
 for(const form of ['Progress Note Printout','Patient Medications Printout']){
  const field=form==='Progress Note Printout'?'Date of Service':'Medication Review Date';
  const read=rows=>pagePrintoutMetadata({form,pdf:{sha256:sha},
   pages:[{text:[field+': 10/01/2026','Provider Name:',...rows].join('\n')}]}).documents[0];
  for(const value of ['Sample McDonald Jr.','Sample St. James','Sample de los Santos','Sample Staff (Counselor)','Harper Van Buren III'])
   assert.equal(read([value,'The client discussed the visit.']).provider_name,value);
  for(const layout of [[],[''],['Case Management Note','The client attended.'],
   ['Treatment Goals','The client attended.'],['Presenting Concerns','The client discussed the visit.'],
   ['Recovery Objectives','The client discussed the visit.'],['Strengths and Needs','The client attended.'],
   ['Treatment Plan Review','Service Type: Counseling'],['The client discussed the visit.','Service Type: Counseling']])
   assert.equal(read(layout).provider_name,null,layout.join(' / '));
 }
});

test('metadata never duplicates narratives and oversized values are explicitly bounded',()=>{
 const d=source();d.documents[0].text='A narrative that must not repeat.';d.documents[0].raw={body:'Private source text'};d.documents[0].site='x'.repeat(1000);
 const m=pagePrintoutMetadata(d,{offset:0,limit:1});assert.equal(m.documents[0].text,undefined);assert.equal(m.documents[0].raw,undefined);assert.equal(m.documents[0].site.length,500);assert.deepEqual(m.documents[0].truncated_fields,['site']);assert.equal(m.document_metadata_scope.metadata_values_truncated,true);assert.equal(d.documents[0].site.length,1000);
});

test('invalid pagination and untrustworthy page references fail explicitly',()=>{
 for(const v of [{limit:0},{limit:101},{offset:-1},{offset:1.5},{offset:Number.MAX_SAFE_INTEGER+1}])assert.throws(()=>pagePrintoutMetadata(source(),v),e=>e.code==='INVALID_QUERY');
 for(const mutate of [d=>d.documents[0].first_page=0,d=>d.documents[0].last_page=200,d=>d.documents[1].first_page=3,d=>d.documents[0].last_page=0,d=>d.documents[0].site={}]){const d=source();mutate(d);assert.throws(()=>pagePrintoutMetadata(d,{offset:0,limit:100}),e=>e.code==='SOURCE_CHANGED');}
 assert.throws(()=>pagePrintoutMetadata({pages:[{text:'Fictional'}]}),e=>e.code==='SOURCE_CHANGED');
});
