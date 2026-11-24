import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store,key } from './store.mjs';
import { patientSource,patientSources } from './source-context.mjs';
import { patientActivity } from './patient-activity.mjs';
import { authorizationReview } from './authorization-review.mjs';

const at='2026-10-20T12:00:00.000Z',make=t=>{const s=new Store(':memory:');t.after(()=>s.close());t.mock.method(Date,'now',()=>Date.parse(at));return s;};
const service={'Client ID':'00123','Contracting Provider Program':'A',Status:'Closed','Date of Service':'10/19/2026'},auth={'Member ID':'00123',Program:'A','Request Status':'Approved','Authorization Level Of Care':'OP','Auth No.':'A','Begin Date':'10/1/2026','End Date':'10/31/2026'};
function seed(s,id,report,rows=[],extra={}) {
  const filters={report,start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'csv',...extra.filters},b={id,report,generated_at:at,records:rows.length,columns:Object.keys(rows[0]??{}),sha256:'a'.repeat(64),empty:!rows.length,...extra,filters};
  const result=verifiedCatalogScopeFixture(b);s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(filters),b.generated_at,JSON.stringify(b));s.save({id,filters,state:'complete',result});
  rows.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,r['Client ID']??r['Member ID']??'00123','','',null,null,JSON.stringify(r)));return b;
}

test('shared source resolution never reads patient rows, counts or previews',t=>{
  const s=make(t);seed(s,'s','provider-services-closed',[service]);seed(s,'legacy','medication-history',[{}]);
  const orig=s.stmt.bind(s),sql=[];t.mock.method(s,'stmt',q=>{sql.push(q);assert.doesNotMatch(q,/\b(?:rows|history_entries)\b/);return orig(q);});
  const q=patientSources(s,{patids:['00123','123'],domains:['services-closed','medications','coverage'],snapshot_ids:null});
  assert.equal(q.sources['services-closed'].state,'available');assert.deepEqual(q.snapshot_ids,{'services-closed':'s'});assert.equal(q.sources.medications.state,'unvalidated');assert.equal(q.sources.coverage.state,'missing');assert.equal(sql.filter(q=>q.includes('COUNT(')).length,0);
});

test('activity and authorization read their patient records once without cohort preparation',t=>{
  const s=make(t);seed(s,'s','provider-services-closed',[service]);seed(s,'a','authorization-status',[auth]);
  const orig=s.stmt.bind(s),sql=[];t.mock.method(s,'stmt',q=>{sql.push(q);return orig(q);});
  for(const [fn,v,available] of [[patientActivity,{domains:['services-closed']},q=>q.results['services-closed'].source_rows],[authorizationReview,{},q=>q.source_rows]]) {
    sql.length=0;assert.equal(available(fn(s,{patids:['00123','123'],as_of:'2026-10-20',...v})),1);
    assert.equal(sql.length,6);assert.equal(sql.filter(q=>q.includes('FROM rows')).length,1);assert.ok(sql.every(q=>!q.includes('COUNT(')&&!q.includes('ROW_NUMBER')));
  }
});

test('exact freshness preserves boundaries, old failures, sign-in and unrelated scope context',t=>{
  const s=make(t),b=seed(s,'a','authorization-status',[auth]);
  for(const [age,stale] of [[-1,false],[-1.001,true],[1440,false],[1440.001,true]]) {
    t.mock.method(Date,'now',()=>Date.parse(at)+age*60000);assert.equal(patientSource(s,'authorizations',undefined,true).snapshot.stale,stale);
  }
  t.mock.method(Date,'now',()=>Date.parse(at));
  s.save({id:'earlier-failure',filters:b.filters,state:'failed',created_at:'2026-10-19T00:00:00.000Z'});assert.equal(patientSource(s,'authorizations',undefined,true).snapshot.stale,false);
  s.save({id:'sign-in',filters:b.filters,state:'waiting_sign_in',created_at:at,code:'SIGN_IN_REQUIRED'});const q=patientSource(s,'authorizations',undefined,true);assert.equal(q.snapshot.stale,true);assert.equal(q.snapshot.last_refresh.code,'SIGN_IN_REQUIRED');
  s.save({id:'pending',filters:b.filters,state:'queued'});s.save({id:'other-window-failure',filters:{...b.filters,start_date:'2026-09-01'},state:'failed'});
  const r=patientSource(s,'authorizations',undefined,true).snapshot;assert.equal(r.stale,false);assert.equal(r.last_refresh.id,'pending');assert.equal(r.report_scope_last_refresh.id,'other-window-failure');
});

test('source selection remains ALL-sites by default, explicit otherwise, with validated-empty separate',t=>{
  const s=make(t);seed(s,'all','authorization-status',[auth]);seed(s,'site','authorization-status',[auth],{filters:{programs:['A']}});
  assert.equal(patientSource(s,'authorizations').snapshot.id,'all');assert.equal(patientSource(s,'authorizations','site').all_sites,false);assert.equal(patientSource(s,'coverage','site').state,'missing');
  seed(s,'empty','authorization-status');const q=patientSource(s,'authorizations');assert.equal(q.state,'available');assert.equal(q.snapshot_empty,true);assert.equal(q.snapshot.records,0);
});

test('metadata and freshness failures return explicit source errors without patient queries',t=>{
  const s=make(t);seed(s,'a','authorization-status',[auth]);const orig=s.stmt.bind(s);
  t.mock.method(s,'stmt',q=>{if(q==='SELECT d FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1')throw Error('Synthetic exact freshness failure');return orig(q);});
  const q=patientSource(s,'authorizations',undefined,true);assert.equal(q.state,'error');assert.equal(q.snapshot.id,'a');assert.match(q.error.message,/freshness/);
  t.mock.method(s,'fresh',()=>{throw Error('Synthetic source metadata failure');});const r=patientSource(s,'authorizations');assert.equal(r.state,'error');assert.equal(r.error.code,'SOURCE_READ_FAILED');assert.equal(r.snapshot.id,'a');
});
