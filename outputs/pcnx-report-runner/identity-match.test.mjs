import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Store,key} from './store.mjs';
import {identityMatch,sourceNameKey,inputNameKey} from './identity-match.mjs';

// Invented data only.
const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
function seed(s,id,report,rows,{start='2026-01-01',end='2026-11-10',at=new Date().toISOString(),programs=['ALL']}={}) {
  const filters={report,start_date:start,end_date:end,programs,format:'csv'},b={id,report,filters,generated_at:at,records:rows.length,columns:[...new Set(rows.flatMap(Object.keys))].filter(k=>k!=='patid'),sha256:'d'.repeat(64),empty:!rows.length};
  const result=verifiedCatalogScopeFixture(b);s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(filters),at,JSON.stringify(b));s.save({id,filters,state:'complete',result});
  rows.forEach((r,i)=>{const {patid,...d}=r;s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,patid,'','','',null,JSON.stringify(d));});
}
const person=(patid,name,dob)=>({patid,'Patient Name':name,'Date of Birth':dob,'Patient ID':patid,Program:'Site A'});
function fixture(s) {
  seed(s,'c','census',[person('1001','Sample,Ana Maria','1/2/1990'),person('1002','Example-Doe,Ben','3/4/1985'),person('1003','Twin,Cam','5/6/1970'),person('1004','Twin,Cam','5/6/1970'),person('0077','Padded,Dee','7/8/1999')]);
  seed(s,'fe','financial-eligibility-change',[{patid:'2001',Client:'Remote, Eve (2001)',DOB:'9/10/1980'}]);
  seed(s,'au','authorization-status',[{patid:'3001','Member ID':'3001',Program:'Site A'},{patid:'1001','Member ID':'1001',Program:'Site A'}]);
}

test('each row gets exactly one outcome: exact, padding, unique name+DOB, ambiguous, not found or insufficient',t=>{
  const s=make(t);fixture(s);
  const q=identityMatch(s,{rows:[
    {ref:'r1',patid:'1001',last_name:'Sample',first_name:'Ana',dob:'1990-01-02'},
    {ref:'r2',patid:'77'},
    {ref:'r3',name:'Ben Example-Doe',dob:'1985-03-04'},
    {ref:'r4',name:'Twin, Cam',dob:'1970-05-06'},
    {ref:'r5',name:'Nobody, Here',dob:'2000-01-01'},
    {ref:'r6',name:'Sample, Ana'},
    {ref:'r7',patid:'3001'},
    {ref:'r8',patid:'9999',name:'Remote, Eve',dob:'1980-09-10'},
    {ref:'r9',patid:'1002',name:'Sample, Ana',dob:'1990-01-02'},
  ]});
  assert.deepEqual(q.results.map(r=>[r.ref,r.outcome,r.patid??null]),[['r1','exact_id','1001'],['r2','padding_id','0077'],['r3','name_dob_unique','1002'],['r4','ambiguous',null],['r5','not_found',null],['r6','insufficient_input',null],['r7','exact_id','3001'],['r8','name_dob_unique','2001'],['r9','exact_id','1002']]);
  const [r1,r2,,r4,r5,r6,r7,r8,r9]=q.results;
  assert.equal(r1.name_dob_check,'agrees');assert.deepEqual(r1.found_in.map(f=>f.report),['census','authorization-status']);
  assert.deepEqual(r2.review_flags,['leading_zero_difference']);assert.equal(r2.requested_patid,'77');
  assert.deepEqual(r4.candidates.map(c=>c.patid),['1003','1004']);assert.deepEqual(r4.review_flags,['several_ids_share_name_dob']);
  assert.deepEqual(r5.review_flags,['not_in_saved_sources']);assert.deepEqual(r6.review_flags,['name_without_dob_not_matched']);
  assert.equal(r7.name_dob_check,'not_checked');assert.deepEqual(r8.review_flags,['supplied_id_not_in_saved_sources']);
  assert.equal(r9.name_dob_check,'differs');assert.deepEqual(r9.name_dob_other_patids,['1001']);assert.deepEqual(r9.review_flags,['name_dob_differs_from_id','name_dob_also_matches_other_id']);
  assert.equal(q.outcome_counts.exact_id,3);assert.equal(q.read_only,true);
  // Output never echoes source names or dates of birth.
  assert.doesNotMatch(JSON.stringify(q.results),/Twin|Padded|1970|Remote/);
  assert.match(q.limitations.join(' '),/unknown, not absent/);
});

test('name keys ignore case, accents, middle names, spaces and hyphens; reversed "First Last" input is supported',()=>{
  assert.equal(sourceNameKey('Sample,Ana Maria'),'sample|ana');assert.equal(sourceNameKey('Remote, Eve (2001)'),'remote|eve');assert.equal(sourceNameKey('NoComma'),null);
  assert.equal(inputNameKey({name:'ANA  sámple'}),'sample|ana');assert.equal(inputNameKey({last_name:'Example Doe',first_name:'ben'}),'exampledoe|ben');assert.equal(inputNameKey({name:'Ana'}),null);
});

test('census selection prefers the widest window captured within 72 hours of the newest; sources are named and missing ones stay unknown',t=>{
  const s=make(t),now=Date.now(),iso=h=>new Date(now-h*36e5).toISOString();
  seed(s,'ancient','census',[person('5','Old,Only','1/1/1950')],{start:'2000-01-01',at:iso(200)});
  seed(s,'wide','census',[person('6','Wide,Win','1/1/1960')],{start:'2016-01-01',at:iso(30)});
  seed(s,'narrow','census',[person('7','New,Est','1/1/1970')],{start:'2026-11-01',at:iso(1)});
  const q=identityMatch(s,{rows:[{name:'Wide, Win',dob:'1960-01-01'},{name:'Old, Only',dob:'1950-01-01'}]});
  assert.equal(q.sources.find(x=>x.report==='census').snapshot_id,'wide');assert.deepEqual(q.results.map(r=>r.outcome),['name_dob_unique','not_found']);
  assert.equal(q.sources.find(x=>x.report==='discharge-reason').state,'missing');
  assert.equal(identityMatch(s,{rows:[{name:'Old, Only',dob:'1950-01-01'}],snapshot_ids:{census:'ancient'}}).results[0].patid,'5');
  assert.throws(()=>identityMatch(s,{rows:[{patid:'1'}],snapshot_ids:{census:'missing'}}),e=>e.code==='NO_SNAPSHOT');
});

test('validation rejects bad rows before reading; nothing is written',t=>{
  const s=make(t);fixture(s);const before=s.db.prepare('SELECT total_changes() n').get().n;identityMatch(s,{rows:[{patid:'1001'}]});assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);
  const m=t.mock.method(s,'stmt');
  for(const v of [null,{rows:[]},{rows:Array.from({length:201},()=>({patid:'1'}))},{rows:[{patid:1}]},{rows:[{patid:'1a'}]},{rows:[{dob:'1990-02-30'}]},{rows:[{name:'A, B',last_name:'A'}]},{rows:[{ssn:'1'}]},{rows:[{patid:'1'}],snapshot_ids:{unknown:'x'}},{rows:[{patid:'1'}],extra:1}])assert.throws(()=>identityMatch(s,v),e=>e.code==='INVALID_QUERY');
  assert.equal(m.mock.callCount(),0);
});
