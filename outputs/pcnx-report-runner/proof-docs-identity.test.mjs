// Invariant proofs, docs area, part 1: patient identity checks and the pure parsers.
// Real exported functions only; invented names and synthetic chart numbers (000999, 000555).
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc,product,RUNS} from './prop.mjs';
import {canon,nameKey,chartIdentityMatches,resolvePatient,validateDocuments} from './documents.mjs';
import {verifyPrintout,describePrintout,pagePrintoutMetadata} from './document-printout.mjs';
import {verifyRows,validateEpisodeChoice,asamColumns} from './chart-summary.mjs';
import {parseEpisode,parseProfile,pageEpisodes,headerSemanticsReadable} from './patient-profile.mjs';
import {provider} from './report.mjs';
import {captureDetail} from './document-detail.mjs';
import {ALPHA,ORIGIN,entry,cellsFor,fakePage,roles} from './proof-docs-support.mjs';

const firstNumber=h=>h.match(/\((\d+)\)/)?.[1];
const headerName=h=>h.replace(/\s*\(\d+\).*$/,'');
const code=(fn)=>{try{fn();return 'ok';}catch(e){return e.code||e.message;}};

// ---------------------------------------------------------------------------------------------------------------
// INV-DOCS-01. Domain (complete product, 157 x 35 x 21 = 115,395 cases):
//   candidates: every list of length 0..2 drawn (with repetition) from 12 search rows = 6 names x 2 chart numbers,
//               names include last-first, first-last, JR suffix, same surname different first name, and the empty
//               name a number-first row produces;
//   request:    patid in {999, 000999, 555, 0} x expected_name in {none + 4 names}, and name-only queries
//               (5 spellings) x expected_name in {none, DOE, JOHN, DOE, JANE};
//   header:     15 "NAME (NUMBER)" headers + number-first, two-number (both orders), number-only, no-number and
//               spaced-number headers.
// Values outside the domain behave like one inside: resolvePatient and chartIdentityMatches look only at
// canon(number) and nameKey(name) (documents.mjs:9-21), so any other name/number maps onto a class the domain hits
// (equal key / different key, equal number / different number, suffix / no suffix).
const NAMES=['DOE, JOHN','JOHN DOE','DOE, JOHN JR','DOE, JANE','ROE, JOHN',''];
const POOL=[...product(NAMES,['999','555'])].map(([name,patid])=>({patid,source_patid:'000'+patid,name,source_text:`${name} (000${patid})`}));
const LISTS=[[],...POOL.map(c=>[c]),...[...product(POOL,POOL)]];
const REQUESTS=[...[...product(['999','000999','555','0'],[undefined,'DOE, JOHN','JOHN DOE JR','DOE, JANE','ROE, JOHN'])].map(([patid,expected_name])=>({patid,...(expected_name?{expected_name}:{})})),
  ...[...product(['DOE, JOHN','JOHN DOE','DOE JOHN','DOE, JOHN JR','ROE, JOHN'],[undefined,'DOE, JOHN','DOE, JANE'])].map(([query,expected_name])=>({query,...(expected_name?{expected_name}:{})}))];
const HEADERS=[...[...product(['DOE, JOHN','JOHN DOE','DOE, JOHN JR','DOE, JANE','ROE, JOHN'],['000999','999','000555'])].map(([n,id])=>`${n} (${id})`),
  '(000999) DOE, JOHN','DOE, JOHN (000999) (000555)','DOE, JOHN (000555) (000999)','(000999)','DOE, JOHN','DOE, JOHN ( 000999 )'];

test('INV-DOCS-01 | PROVED-EXHAUSTIVE | a chart is accepted for a request only when the search hit is the unique row for the requested number (or name) and the chart header names that number and the expected name',()=>{
  let accepted=0,cases=0,twoNumberAccepted=0;
  for(const cands of LISTS)for(const v of REQUESTS){
    const hit=resolvePatient(cands,v);
    for(const h of HEADERS){
      cases++;if(!hit||!chartIdentityMatches(h,hit,v))continue;accepted++;
      if((h.match(/\(\d+\)/g)||[]).length>1)twoNumberAccepted++;
      assert.ok(firstNumber(h)!==undefined,h);
      assert.equal(canon(firstNumber(h)),hit.patid);
      if(v.patid){assert.equal(hit.patid,canon(v.patid));assert.equal(cands.filter(c=>c.patid===hit.patid).length,1);}
      else{assert.equal(cands.filter(c=>nameKey(c.name)===nameKey(v.query)).length,1);assert.equal(nameKey(hit.name),nameKey(v.query));assert.equal(nameKey(headerName(h)),nameKey(v.expected_name??v.query));}
      if(v.expected_name)assert.equal(nameKey(headerName(h)),nameKey(v.expected_name));
      else assert.equal(nameKey(headerName(h)),nameKey(hit.name));
    }
  }
  assert.equal(cases,115395);assert.ok(accepted>0);
  // INV-DOCS-04 (DEFECT-DOCS-02 fixed Dec 3 2026): no accepted header carries a second chart number.
  assert.equal(twoNumberAccepted,0);
});

test('INV-DOCS-02 | PROVED-EXHAUSTIVE | same name with two chart numbers, or the same number twice, never resolves to a patient',()=>{
  // Same domain as INV-DOCS-01 restricted to ambiguous lists.
  let checked=0;
  for(const cands of LISTS)for(const v of REQUESTS){
    const ambiguous=v.patid?cands.filter(c=>c.patid===canon(v.patid)).length>1:cands.filter(c=>nameKey(c.name)===nameKey(v.query)).length>1;
    if(!ambiguous)continue;checked++;assert.equal(resolvePatient(cands,v),null,JSON.stringify([cands,v]));
  }
  assert.ok(checked>100);
});

// INV-DOCS-03: nameKey must tell different names apart. Until Dec 3 2026 everything outside A-Z/0-9 was deleted, so names
// differing only in accented or non-Latin letters collided (DEFECT-DOCS-01). Letters are now folded, not deleted. The key
// stays a pure function of the name; a name-only request or an expected name with no letter matches nobody, while a
// request by chart number alone is decided as before. Word boundaries still collapse on purpose (B-HIST-051 in
// prop-docs-identity).
test('INV-DOCS-03 DEFECT-DOCS-01 | TESTED, fixed Dec 3 2026 | two names that differ in a letter after accent folding never share a name key, and a name-only request or an expected name with no letter matches nobody',()=>{
  assert.notEqual(nameKey('MÜLLER, ANA'),nameKey('MÖLLER, ANA'));
  assert.notEqual(nameKey('李娜'),nameKey('王伟'));
  assert.equal(nameKey('MÜLLER, ANA'),nameKey('MULLER, ANA'));
  for(const s of ['','  ',',','---','.',"'",'123','(000999)','JR','SR.']){
    assert.equal(nameKey(s),nameKey(s),JSON.stringify(s));
    const row={patid:'999',source_patid:'000999',name:s};
    assert.equal(resolvePatient([row],{query:s}),null,JSON.stringify(s));
    if(s){
      assert.equal(resolvePatient([row],{patid:'999',expected_name:s}),null,JSON.stringify(s));
      assert.equal(chartIdentityMatches(`${s} (000999)`,row,{patid:'999',expected_name:s}),false,JSON.stringify(s));
    }
    // Anchored by the chart number alone: unchanged.
    assert.deepEqual(resolvePatient([row],{patid:'999'}),row,JSON.stringify(s));
  }
});
test('INV-DOCS-03 pin | DEFECT-DOCS-01 fixed Dec 3 2026: accented and non-Latin names no longer collide, so expected_name and name-only lookups refuse the other patient',()=>{
  assert.notEqual(nameKey('MÜLLER, ANA'),nameKey('MÖLLER, ANA'));
  assert.equal(nameKey('李娜'),'李娜');assert.equal(nameKey('王伟'),'王伟');
  const moller={patid:'999',source_patid:'000999',name:'MÖLLER, ANA'};
  assert.equal(resolvePatient([moller],{query:'ANA MÜLLER'}),null);
  assert.equal(chartIdentityMatches('MÖLLER, ANA (000999)',moller,{patid:'000999',expected_name:'ANA MÜLLER'}),false);
  assert.deepEqual(resolvePatient([moller],{query:'ANA MÖLLER'}),moller);
  assert.equal(chartIdentityMatches('MÖLLER, ANA (000999)',moller,{patid:'000999',expected_name:'ANA MOLLER'}),true);
  assert.equal(code(()=>validateDocuments({action:'index',query:'李娜'})),'ok');
});

// INV-DOCS-04: every chart-header check requires exactly one chart number in the header, by the rule parseProfile, captureIndex,
// batch cleanup and the ASAM capture already used ([...h.matchAll(/\((\d+)\)/g)].length===1). Until Dec 3 2026
// chartIdentityMatches and captureDetail's per-poll check read only the first number (DEFECT-DOCS-02); both now apply the rule.
const count=h=>[...h.matchAll(/\((\d+)\)/g)].length;
test('INV-DOCS-04 DEFECT-DOCS-02 | TESTED, fixed Dec 3 2026 | a chart header that shows a second chart number is never accepted, and every header check agrees with parseProfile on the number count',()=>{
  const h='DOE, JOHN (000999) ROE, JANE (000555)';
  assert.equal(chartIdentityMatches(h,{patid:'999',name:'DOE, JOHN'},{patid:'999'}),false);
  const id={patid:'999',name:'DOE, JOHN'},profileOk=h=>parseProfile({header:h,episode_options:[{label:'All Episodes',selected:true}]},id).identity_verified;
  for(const cands of LISTS)for(const v of REQUESTS){const hit=resolvePatient(cands,v);if(hit)for(const h of HEADERS)if(chartIdentityMatches(h,hit,v))assert.equal(count(h),1,h);}
  for(const h of ['DOE, JOHN (000999) (000555)','DOE, JOHN (000999)(000555)','DOE, JOHN (000999) / ROE, JANE (000555)','DOE, JOHN (000999) ROE, JANE (000999)','DOE, JOHN (000999) (000999)'])
    assert.deepEqual([h,chartIdentityMatches(h,{patid:'999',name:'DOE, JOHN'},{patid:'999'}),profileOk(h)],[h,false,false]);
  assert.deepEqual([chartIdentityMatches('DOE, JOHN (000999)',{patid:'999',name:'DOE, JOHN'},{patid:'999'}),profileOk('DOE, JOHN (000999)')],[true,true]);
});
test('INV-DOCS-04 pin | DEFECT-DOCS-02 fixed Dec 3 2026: chartIdentityMatches refuses the two-number header that parseProfile rejects',()=>{
  const h='DOE, JOHN (000999) ROE, JANE (000555)',id={patid:'999',name:'DOE, JOHN'};
  assert.equal(chartIdentityMatches(h,{patid:'999',name:'DOE, JOHN'},{patid:'999'}),false);
  assert.equal(parseProfile({header:h,episode_options:[{label:'All Episodes',selected:true}]},id).identity_verified,false);
});
const detailRun=async header=>{try{await captureDetail(fakePage((chain,method)=>{const r=roles(chain)[0];if(method==='url')return ORIGIN+'/#/home';if(r==='link:Client Name'&&method==='innerText')return header;if(r==='combobox:Header Episode'&&method==='innerText')return 'All Episodes';if(r==='button:Console Widget Viewer Undock Widget'&&method==='count')return 0;throw new Error('unexpected '+r+'.'+method);}),{...ALPHA},entry('0f0e0d0c-0b0a-4909-8807-060504030201',1,'Clinical Documentation',cellsFor('Fictional Assessment')));return 'ok';}catch(e){return e.code||e.message;}};
test('INV-DOCS-04 pin b | DEFECT-DOCS-02 fixed Dec 3 2026: captureDetail stops at its chart-header check on a two-number header (a one-number header still passes it and stops later, at the missing viewer)',async()=>{
  // The fake page answers only the header, scope and viewer-anchor calls; the error code shows how far it got.
  assert.equal(await detailRun('DOE, JOHN (000999) ROE, JANE (000555)'),'IDENTITY_MISMATCH');
  assert.equal(await detailRun('DOE, JOHN (000999)'),'DOCUMENT_PREVIEW_UNSUPPORTED');
  assert.equal(await detailRun('ROE, JANE (000555) DOE, JOHN (000999)'),'IDENTITY_MISMATCH');
});
// Guard for the DEFECT-DOCS-02 fix: a frozen copy of chartIdentityMatches and of captureDetail's header check as they were
// before the fix (documents.mjs and document-detail.mjs at a114eba, including the private name helpers). For every header
// with exactly one chart number the decision is the old one: the INV-DOCS-01 domain, and generated headers with clinical
// free text after the number (dates, phone numbers, parentheses without digits, staff names with credentials).
const OLD_FOLD={Ø:'O',Ł:'L',Đ:'D',Ð:'D',Æ:'AE',Œ:'OE',Þ:'TH',ẞ:'SS'};
const oldFold=s=>s.toUpperCase().normalize('NFKD').toUpperCase().replace(/[ØŁĐÐÆŒÞẞ]/g,c=>OLD_FOLD[c]).replace(/(^|[^\p{L}\p{M}]|[A-Z])\p{M}+/gu,'$1').replace(/[^\p{L}\p{M}0-9]/gu,'');
const oldSuffix=s=>s.toUpperCase().match(/\b(JR|SR)\.?\s*$/)?.[1]||'';
const oldBase=s=>oldFold(s.replace(/\b(JR|SR)\.?\s*$/i,'').split(',').reverse().join(' '));
const oldKey=s=>oldBase(s)+oldSuffix(s),oldLettered=s=>/\p{L}/u.test(oldBase(s));
const oldSearch=(a,b)=>oldKey(a)===oldKey(b)||(!oldSuffix(a)&&!!oldSuffix(b)&&oldBase(a)===oldBase(b));
const OLD_CHART=(header,hit,v)=>{const name=header.replace(/\s*\(\d+\).*$/,'');return canon(header.match(/\((\d+)\)/)?.[1]||'')===hit.patid&&(!v.expected_name||oldLettered(v.expected_name))&&oldKey(name)===oldKey(v.expected_name||hit.name)&&oldSearch(hit.name,name);};
const OLD_DETAIL_OK=(h,identity)=>!(canon(h.match(/\((\d+)\)/)?.[1]||'')!==identity.patid||oldKey(h.replace(/\s*\(\d+\).*$/,''))!==oldKey(identity.name));
const TRAIL=fc.constantFrom('',' ',' DOB: 01/02/1980',' Age 45',' (Female)',' Phone: 213-555-0100',' Episode: All',' Provider: SMITH, ANN LCSW #4521',' 123 Main St. Apt 4',' Dose 10 mg (2x daily)',' (DOB 1/2/1980)',' - Group B',' (No Insurance)');
const HNAME=fc.constantFrom('DOE, JOHN','JOHN DOE','Doe, John','DOE,JOHN','DOE, JOHN JR','DOE, JANE','ROE, JOHN','MÜLLER, ANA','ST. JOHN, MARY ANN','O\'BRIEN, JO','',' DOE , JOHN ');
const HEADER=fc.tuple(fc.constantFrom('',' '),HNAME,fc.constantFrom('000999','999','0999','000555','555','0'),TRAIL,fc.constantFrom('',' ','(',')','( )')).map(([lead,n,id,trail,junk])=>`${lead}${n} (${id})${trail}${junk}`);
test('INV-DOCS-04 DEFECT-DOCS-02 | guard: for every chart header with exactly one chart number, chartIdentityMatches and captureDetail\'s header check decide exactly as before the fix',async()=>{
  let one=0;
  for(const cands of LISTS)for(const v of REQUESTS){const hit=resolvePatient(cands,v);if(hit)for(const h of HEADERS){if(count(h)!==1)continue;one++;assert.equal(chartIdentityMatches(h,hit,v),OLD_CHART(h,hit,v),JSON.stringify([h,v]));}}
  assert.ok(one>10000);
  fc.assert(fc.property(HEADER,fc.constantFrom(...POOL),fc.constantFrom(...REQUESTS),(h,hit,v)=>{
    assert.equal(count(h),1);assert.equal(chartIdentityMatches(h,hit,v),OLD_CHART(h,hit,v),JSON.stringify([h,hit,v]));
  }),{numRuns:Math.max(RUNS,2000)});
  await fc.assert(fc.asyncProperty(HEADER,async h=>{
    const want=OLD_DETAIL_OK(h,ALPHA)?'DOCUMENT_PREVIEW_UNSUPPORTED':'IDENTITY_MISMATCH';
    assert.equal(await detailRun(h),want,h);
  }),{numRuns:Math.min(RUNS,200)});
});

// INV-DOCS-05. Domain: every digit string of length 1..5 (111,110 strings). canon(a)===canon(b) iff a and b denote
// the same integer, because canon(s)===String(BigInt(s)) for every s in the domain; the regex only removes leading
// zeros before a digit, so the same holds at every length.
test('INV-DOCS-05 | PROVED-EXHAUSTIVE | chart numbers compare equal after canon exactly when they are the same number',()=>{
  let n=0;
  for(let len=1;len<=5;len++)for(let i=0;i<10**len;i++){const s=String(i).padStart(len,'0');assert.equal(canon(s),BigInt(s).toString());n++;}
  assert.equal(n,111110);
});

// INV-DOCS-06. Domain: (a) every string YYYY-MM-DD with YYYY 2020..2028, MM 00..13, DD 00..32 as both dates
// (2,646 strings, each tested as start and end of a one-day range); (b) every start date 2020-01-01..2028-12-31
// with end = start + {-1,0,1,364,365,366,367} days (3,288 x 7 = 23,016 pairs). The predicate is monotone in the end date for a
// fixed start, so the offsets around 365 decide every longer or shorter range.
const daysIn=(y,m)=>[31,y%4===0&&(y%100!==0||y%400===0)?29:28,31,30,31,30,31,31,30,31,30,31][m-1];
const ymd=t=>new Date(t).toISOString().slice(0,10);
test('INV-DOCS-06 | PROVED-EXHAUSTIVE | a printout request is accepted only for real calendar dates with start <= end and at most 366 inclusive days',()=>{
  const base={action:'printout',patid:'000999',form:'Progress Note Printout'};
  for(let y=2020;y<=2028;y++)for(let m=0;m<=13;m++)for(let d=0;d<=32;d++){
    const s=`${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`,real=m>=1&&m<=12&&d>=1&&d<=daysIn(y,m);
    assert.equal(code(()=>validateDocuments({...base,start_date:s,end_date:s}))==='ok',real,s);
  }
  let pairs=0;
  for(let t=Date.UTC(2020,0,1);t<=Date.UTC(2028,11,31);t+=86400000)for(const k of [-1,0,1,364,365,366,367]){
    const r=code(()=>validateDocuments({...base,start_date:ymd(t),end_date:ymd(t+k*86400000)}));pairs++;
    assert.equal(r,k>=0&&k<=365?'ok':'INVALID_RANGE',`${ymd(t)} +${k}`);
  }
  assert.equal(pairs,3288*7);
});

// INV-DOCS-07. Domain: every action x every subset of the 11 non-action keys, each present key holding a valid
// value (9 x 2,048 = 18,432 requests). Value validation is covered by INV-DOCS-06 and the existing tests.
const U='0f0e0d0c-0b0a-4909-8807-060504030201';
const VALID={query:'DOE, JOHN',patid:'000999',form:'Progress Note Printout',start_date:'2026-10-01',end_date:'2026-10-31',expected_name:'DOE, JOHN',index_snapshot_id:U,document_id:U+':1',document_ids:[U+':1',U+':2'],episode:'Episode #1',loc_episode:'Episode #1'};
const ALLOWED={discover:['form','patid','expected_name'],lookup:['query'],index:['patid','query','expected_name'],profile:['patid','query','expected_name'],loc:['patid','query','expected_name','episode'],chart:['patid','query','expected_name','loc_episode'],document:['index_snapshot_id','document_id'],documents:['index_snapshot_id','document_ids'],printout:['patid','form','start_date','end_date','expected_name']};
test('INV-DOCS-07 | PROVED-EXHAUSTIVE | a document request is accepted exactly when its fields are allowed for its action and it names its patient or source exactly once',()=>{
  const keys=Object.keys(VALID);let n=0,acceptedCount=0;
  for(const action of Object.keys(ALLOWED))for(let mask=0;mask<2**keys.length;mask++){
    const ks=keys.filter((_,i)=>mask&(1<<i)),v={action,...Object.fromEntries(ks.map(k=>[k,VALID[k]]))};n++;
    const has=k=>ks.includes(k),allowed=ks.every(k=>ALLOWED[action].includes(k));
    const required={lookup:has('query'),discover:true,index:has('patid')!==has('query'),profile:has('patid')!==has('query'),loc:has('patid')!==has('query'),chart:has('patid')!==has('query'),document:has('index_snapshot_id')&&has('document_id'),documents:has('index_snapshot_id')&&has('document_ids'),printout:has('patid')&&has('form')&&has('start_date')&&has('end_date')}[action];
    let out;const r=code(()=>{out=validateDocuments(v);});
    assert.equal(r==='ok',allowed&&required,JSON.stringify(v)+' '+r);
    if(out){acceptedCount++;assert.equal(out.report,'patient-documents');assert.deepEqual(out.programs,['ALL']);for(const k of ks)assert.deepEqual(out[k],v[k]);}
  }
  assert.equal(n,18432);assert.ok(acceptedCount>9);
});

// ---------------------------------------------------------------------------------------------------------------
// Printout identity and dates (document-printout.mjs:16-24).
const V={form:'Progress Note Printout',start_date:'2026-10-01',end_date:'2026-10-31'},ME={patid:'999',name:'DOE, JOHN'};
const params=(id,name,a='10/01/2026',b='10/31/2026')=>`Parameters Selected: Patient: ${name} (${id}), Date Range: ${a} - ${b}`;
const notePage=(id,name,day=5,opts={})=>[ 'PROGRESS NOTE PRINTOUT',opts.params??params(id,name),`Provider: ${provider}`,`Patient Name (PATID): ${name} (${id})`,`Date of Service: 10/${String(day).padStart(2,'0')}/2026`,'Note Type: Fictional'].join('\n');
const pagesArb=fc.array(fc.integer({min:1,max:31}),{minLength:1,maxLength:5});

test('INV-DOCS-08 | TESTED | a printout whose pages carry another patient in a standard heading or parameter line is never identity-verified',()=>{
  // Random testing only: the printout text is free-form PDF text, so no finite domain covers it.
  const foreign=fc.constantFrom(['000555','ROE, JANE'],['000555','DOE, JOHN'],['000999','ROE, JANE'],['0009990','DOE, JOHN'],['99','DOE, JANE']);
  fc.assert(fc.property(pagesArb,foreign,fc.nat(),fc.constantFrom('heading','params','both'),(days,[fid,fname],at,kind)=>{
    const pages=days.map(d=>({text:notePage('000999','DOE, JOHN',d)}));
    assert.equal(verifyPrintout(pages,V,ME).identity_ok,true);
    const i=at%pages.length,extra=kind==='heading'?`Patient Name (PATID): ${fname} (${fid})`:kind==='params'?params(fid,fname):`${params(fid,fname)}\nPatient Name (PATID): ${fname} (${fid})`;
    pages[i]={text:pages[i].text+'\n'+extra};
    const sameNumber=canon(fid)==='999',sameName=nameKey(fname)===nameKey('DOE, JOHN');
    // A foreign heading or parameter line is caught by its number or its name (heading names are compared since
    // Dec 3 2026, DEFECT-DOCS-03; before that a heading with the requested number and another name passed).
    assert.equal(verifyPrintout(pages,V,ME).identity_ok,false,extra);
    if(kind!=='heading'&&sameNumber&&sameName)assert.fail('domain excludes the requested patient');
  }));
});

// INV-DOCS-09: every "Patient Name (PATID):" heading in the printout is checked. Before Dec 3 2026 it was not: a
// heading whose chart number was not in parentheses within 100 characters of the label yielded no id and was
// skipped, and heading names were never compared (DEFECT-DOCS-03). Now every label must yield a number (the first
// "(digits)" before the next label, or a number-first, spaced or bare number on its own line), each must be the
// requested one, and a name printed beside it must have the requested name's nameKey.
test('INV-DOCS-09 | TESTED, fixed Dec 3 2026 | a printout with any patient heading that does not name the requested patient is never identity-verified',()=>{
  for(const heading of ['Patient Name (PATID): 000555 ROE, JANE','Patient Name (PATID): ROE, JANE ( 000555 )','Patient Name (PATID): ROE, JANE 000555',
    'Patient Name (PATID): ROE, JANE (000999)','Patient Name (PATID): DOB: ROE,JANE (000999) 1/2/1980','Patient Name (PATID): 000999 ROE, JANE',
    'Patient Name (PATID):','Patient Name (PATID): DOE, JOHN','Patient Name (PATID):\nDOB:\nDOE, JOHN'])
    assert.equal(verifyPrintout([{text:notePage('000999','DOE, JOHN')},{text:heading+'\nDate of Service: 10/06/2026'}],V,ME).identity_ok,false,heading);
});
test('INV-DOCS-09 pin | behaviour since Dec 3 2026: unparenthesised, misnamed and number-less headings are refused; the requested patient in every heading layout is accepted',()=>{
  for(const heading of ['Patient Name (PATID): 000555 ROE, JANE','Patient Name (PATID): ROE, JANE ( 000555 )','Patient Name (PATID): ROE, JANE 000555','Patient Name (PATID):']){
    const r=verifyPrintout([{text:notePage('000999','DOE, JOHN')},{text:heading+'\nDate of Service: 10/06/2026'}],V,ME);
    assert.equal(r.identity_ok,false,heading);assert.equal(r.dates_ok,true);
  }
  for(const heading of ['Patient Name (PATID): 000999 DOE, JOHN','Patient Name (PATID): DOE, JOHN ( 000999 )','Patient Name (PATID): DOE, JOHN 999',
    'Patient Name (PATID): DOB: DOE,JOHN (000999) 1/2/1980','Patient Name (PATID):\nDOB:\nDOE,JOHN (000999)','Patient Name (PATID): JOHN DOE (0999)'])
    assert.equal(verifyPrintout([{text:notePage('000999','DOE, JOHN')},{text:heading+'\nDate of Service: 10/06/2026'}],V,ME).identity_ok,true,heading);
});

test('INV-DOCS-10 | TESTED | dates_ok means the parameter range equals the request and every recognised service date lies inside it',()=>{
  // Random testing: dates are free text inside the PDF.
  fc.assert(fc.property(fc.array(fc.integer({min:-40,max:70}),{minLength:1,maxLength:6}),fc.boolean(),(offsets,shiftRange)=>{
    const date=k=>{const t=Date.UTC(2026,9,1)+k*86400000,d=new Date(t);return `${String(d.getUTCMonth()+1).padStart(2,'0')}/${String(d.getUTCDate()).padStart(2,'0')}/${d.getUTCFullYear()}`;};
    const pages=offsets.map(k=>({text:[ 'PROGRESS NOTE PRINTOUT',params('000999','DOE, JOHN',shiftRange?'10/02/2026':'10/01/2026'),`Provider: ${provider}`,'Patient Name (PATID): DOE, JOHN (000999)',`Date of Service: ${date(k)}`].join('\n')}));
    const r=verifyPrintout(pages,V,ME),inside=offsets.every(k=>k>=0&&k<=30);
    assert.equal(r.dates_ok,inside&&!shiftRange);assert.equal(r.parameters_verified,!shiftRange);
  }));
});

// INV-DOCS-11. Argument: pagePrintoutMetadata (document-printout.mjs:32-55) first rejects any document list whose
// page ranges are not strictly increasing and disjoint within 1..pages (lines 38-42); it then keeps exactly the
// documents with first_page <= last && last_page >= first for the window [offset+1, min(pages, offset+limit)]
// (line 45). So each returned page window lists every document covering one of its pages, including continuations,
// and no other. Cross-check: random partitions, every limit/offset. Since Dec 3 2026 (DEFECT-DOCS-11) one exception is
// accepted: a document carrying first_page_note may start on the page where the one before it ends, numbered one
// after it; no older saved array carries that key, and these partitions never do (pinned in prop-docs-printout).
test('INV-DOCS-11 | PROVED-BY-ARGUMENT | a printout page window lists exactly the documents that overlap its pages, and overlapping saved ranges are refused',()=>{
  fc.assert(fc.property(fc.array(fc.integer({min:1,max:4}),{minLength:1,maxLength:6}),fc.integer({min:0,max:3}),fc.integer({min:1,max:12}),fc.nat({max:14}),(lens,gap,limit,offset)=>{
    const docs=[];let p=1;for(const n of lens){docs.push({document_ref:'r'+p,first_page:p,last_page:p+n-1});p+=n+(gap&&docs.length%2?1:0);}
    const total=p-1+gap,d={form:'Progress Note Printout',pages:Array.from({length:total},(_,i)=>({page:i+1,text:''})),documents:docs};
    const out=pagePrintoutMetadata(d,{limit,offset}),first=offset<total?offset+1:null,last=first&&Math.min(total,offset+limit);
    assert.equal(out.documents_total,docs.length);
    assert.deepEqual(out.documents.map(m=>m.document_ref),first?docs.filter(m=>m.first_page<=last&&m.last_page>=first).map(m=>m.document_ref):[]);
    if(docs.length>1){const bad={...d,documents:[docs[0],{...docs[1],first_page:docs[0].last_page}]};assert.equal(code(()=>pagePrintoutMetadata(bad,{limit,offset})),'SOURCE_CHANGED');}
  }));
});

test('INV-DOCS-12 | TESTED | derived printout documents partition the pages that follow the first dated page, in order, without overlap',()=>{
  fc.assert(fc.property(fc.array(fc.boolean(),{minLength:1,maxLength:12}),starts=>{
    const pages=starts.map((s,i)=>({text:s?`Date of Service: 10/${String(i+1).padStart(2,'0')}/2026\nService Type: Fictional`:'continued'}));
    const docs=describePrintout(pages,'Progress Note Printout','a'.repeat(64)),first=starts.indexOf(true);
    if(first<0){assert.equal(docs.length,0);return;}
    assert.equal(docs[0].first_page,first+1);assert.equal(docs.at(-1).last_page,pages.length);
    for(const [k,m] of docs.entries()){assert.ok(starts[m.first_page-1]);if(k)assert.equal(m.first_page,docs[k-1].last_page+1);assert.equal(m.service_date,`2026-10-${String(m.first_page).padStart(2,'0')}`);}
    assert.doesNotThrow(()=>pagePrintoutMetadata({form:'Progress Note Printout',pages,documents:docs},{}));
  }));
});

// ---------------------------------------------------------------------------------------------------------------
// ASAM rows (chart-summary.mjs:9-15).
const cellArb=fc.oneof(fc.constantFrom('','000999','999','0999','000555','No data found','No records','X','Final'),fc.string({maxLength:6}));
test('INV-DOCS-13 | TESTED | assessment rows are returned verbatim, only for the selected chart number, never mixed with an empty marker',()=>{
  // Random testing over row shapes (the table text is free-form).
  fc.assert(fc.property(fc.array(fc.array(cellArb,{minLength:1,maxLength:9}),{maxLength:6}),fc.constantFrom('999','000999','555'),(body,id)=>{
    const rows=[asamColumns,...body];let out;const r=code(()=>{out=verifyRows(rows,id);});
    if(r!=='ok')return assert.ok(['ASAM_LAYOUT_REVIEW','IDENTITY_MISMATCH'].includes(r),r);
    const kept=body.filter(row=>row.some(Boolean)&&!(row.length===1&&/^No (?:data|records|results)/i.test(row[0].trim())));
    assert.equal(out.length,kept.length);
    for(const [i,o] of out.entries()){assert.deepEqual(Object.values(o),kept[i]);assert.equal(canon(o.PATID),canon(id));}
    if(out.length)assert.ok(!body.some(row=>row.length===1&&/^No (?:data|records|results)(?:\s+(?:found|available))?(?:\s+for selected parameters)?[.!]?$/i.test(row[0].trim())));
  }));
  assert.equal(code(()=>verifyRows([asamColumns,['000555','A','P','1','2','F','Final','3.1']],'000999')),'IDENTITY_MISMATCH');
  assert.equal(code(()=>verifyRows([asamColumns.slice(1)],'000999')),'ASAM_LAYOUT_REVIEW');
});

// INV-DOCS-14. Domain: every list of 0..3 options drawn from 6 options (label/value collisions, duplicate labels,
// All Episodes, an unparseable label) and 7 requests: 1+6+36+216 = 259 lists x 7 = 1,813 cases.
const OPTS=[{label:'All Episodes',value:''},{label:'Episode # 1 Admit: 01/02/2026 Discharge: None Program: Alpha',value:'1'},{label:'Episode # 2 Admit: 02/02/2026 Discharge: 03/03/2026 Program: Beta',value:'2'},{label:'Episode # 3 Admit: 02/02/2026 Discharge: None Program: Alpha',value:'1'},{label:'2',value:'9'},{label:'Something else',value:'7'}];
test('INV-DOCS-14 | PROVED-EXHAUSTIVE | an episode choice returns one existing option that is the only option matching the request by label or value',()=>{
  const lists=[[],...OPTS.map(o=>[o]),...[...product(OPTS,OPTS)],...[...product(OPTS,OPTS,OPTS)]];let n=0,ok=0;
  for(const os of lists)for(const req of ['All Episodes','1','2','9','7',OPTS[1].label,'Something else']){
    n++;let out;const r=code(()=>{out=validateEpisodeChoice(os,req);});if(r!=='ok')continue;ok++;
    const matches=os.filter(o=>o.label===req||o.value===req);
    assert.equal(matches.length,1);assert.equal(out.label,matches[0].label);assert.equal(out.value,matches[0].value);
    assert.equal(out.matched_by,matches[0].label===req?'label':'value');
    assert.ok(out.label==='All Episodes'||parseEpisode(matches[0]).parsed);
  }
  assert.equal(n,1813);assert.ok(ok>0);
});

// INV-DOCS-15. Domain: admission text "M/D/YYYY" for YYYY in {2023, 2024}, M 0..13, D 0..32, with and without zero
// padding (2 x 14 x 33 x 4 = 3,696 labels). Outside the domain the reformatter (patient-profile.mjs:6-10) behaves
// the same: it only reorders digits and keeps the result when Date round-trips it to the same string.
test('INV-DOCS-15 | PROVED-EXHAUSTIVE | an episode admission date is reported only when the label holds that real calendar date',()=>{
  let n=0;
  for(const y of [2023,2024])for(let m=0;m<=13;m++)for(let d=0;d<=32;d++)for(const [pm,pd] of [[1,1],[2,1],[1,2],[2,2]]){
    const text=`${String(m).padStart(pm,'0')}/${String(d).padStart(pd,'0')}/${y}`,e=parseEpisode({label:`Episode #7 Admit: ${text} Discharge: None Program: Alpha`,value:'7'});n++;
    const real=m>=1&&m<=12&&d>=1&&d<=daysIn(y,m);
    assert.equal(e.admission_date,real?`${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`:null,text);
    assert.equal(e.parsed,real);assert.equal(e.source.admission_text,text);assert.equal(e.episode_id,'7');assert.equal(e.provider,'Alpha');assert.equal(e.program,null);
  }
  assert.equal(n,3696);
});

// INV-DOCS-16 / 17: profile identity under near-miss headers and Selected Client texts.
const headerArb=fc.constantFrom('DOE, JOHN (000999)','DOE, JOHN (999)','DOE, JOHN (000555)','ROE, JANE (000999)','(000999) DOE, JOHN','DOE, JOHN (000999) (000555)','DOE, JOHN (000999) ROE, JANE (000555)','DOE, JOHN','DOE, JOHN JR (000999)','JOHN DOE (000999)','ID#: 000999 (000999)','',' DOE, JOHN (000999)  ');
const selectedArb=fc.constantFrom(null,'','DOE, JOHN ID#: 000999','DOE, JOHN ID#: 000555','ROE, JANE ID#: 000999','DOE, JOHN ID#: 000999 ID#: 000555','DOE, JOHN ID#:000999','ID#: 000999','DOE, JOHN ID#: 0009990','DOE, JOHN\nID#: 000999');
test('INV-DOCS-16 | TESTED | a profile is identity-verified only when the header has exactly one chart number equal to the request with the same name, and any Selected Client text agrees',()=>{
  // Random selection over a finite near-miss grid (13 x 10 x 3 x 2 options), run 4,000 times by default below.
  fc.assert(fc.property(headerArb,selectedArb,fc.constantFrom('999','000999','555'),fc.constantFrom('DOE, JOHN','JOHN DOE'),(header,selected,patid,name)=>{
    const p=parseProfile({header,selected_client:selected,episode_options:[{label:'All Episodes',value:'',selected:true}]},{patid,name});
    if(!p.identity_verified)return;
    const h=header.trim(),nums=[...h.matchAll(/\((\d+)\)/g)];
    assert.equal(nums.length,1);assert.equal(canon(nums[0][1]),canon(patid));assert.equal(nameKey(h.replace(/\s*\(\d+\).*$/,'')),nameKey(name));
    assert.ok(nameKey(h.replace(/\s*\(\d+\).*$/,'')).length>0);
    if(selected&&selected.trim()){const ids=[...selected.matchAll(/ID#:\s*(\d+)/g)];assert.equal(ids.length,1);assert.equal(canon(ids[0][1]),canon(patid));}
    assert.equal(p.identity.patid,canon(patid));
  }),{numRuns:4000});
});

// Frozen oracle: parseEpisode/parseProfile and their helpers exactly as at commit 9ec381a (before DEFECT-DOCS-04/-07),
// verbatim except for the dropped export keywords. Used by the DOCS-04/-07 guards: wherever the old parser returns, the
// new one must return a deep-equal value.
const oldProfile=(()=>{
const clean=v=>typeof v==='string'?v.trim():'';
const absent=v=>!v||/^(?:-+|None|Unknown|N\/A)$/i.test(v);
const iso=s=>{
 const m=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);if(!m)return null;
 const d=`${m[3]}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`;
 return Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d?d:null;
};
function parseEpisode(option,index=0){
 const o=typeof option==='string'?{label:option}:option||{},label=clean(o.label),m=label.match(/^Episode\s*#\s*(\d+)\s+Admit\s*:\s*(.*?)\s+Discharge\s*:\s*(.*?)\s+Program\s*:\s*(.*?)\s*$/),issues=[];
 const admit=m?clean(m[2]):'',discharge=m?clean(m[3]):'',provider=m?clean(m[4]):'';
 if(!m)issues.push('unrecognized_episode_label');
 if(m&&!absent(admit)&&!iso(admit))issues.push('unreadable_admission_date');
 if(m&&!absent(discharge)&&!iso(discharge))issues.push('unreadable_discharge_date');
 if(iso(admit)&&iso(discharge)&&iso(admit)>iso(discharge))issues.push('discharge_before_admission');
 return {episode_id:m?canon(m[1]):null,source_episode_id:m?.[1]||null,admission_date:iso(admit),discharge_date:iso(discharge),discharge_state:discharge==='None'?'none_recorded':iso(discharge)?'date_recorded':'unknown',provider:absent(provider)?null:provider,program:null,parsed:!!m&&issues.length===0,issues,source:{control:'Header Episode',option_index:index,label,value:o.value??null,selected:o.selected===true,provider_source_label:m?'Program':null,admission_text:admit||null,discharge_text:discharge||null}};
}
function demographic(cells,label){
 const prefix=`${label}:`,values=cells.filter(s=>s.startsWith(prefix)).map(s=>s.slice(prefix.length).trim()),unique=[...new Set(values)];
 return {value:unique.length===1&&!absent(unique[0])?unique[0]:null,state:unique.length>1?'ambiguous':unique.length&&!absent(unique[0])?'recorded':'unknown',source_label:label,source_values:values};
}
const demographicLabels={dob:'date_of_birth','date of birth':'date_of_birth','birth date':'date_of_birth',age:'age',gender:'gender',sex:'sex'};
const labeledValue=/^(DOB|Date of Birth|Birth Date|Age|Gender|Sex)\s*:\s*(.*)$/i;
function labeledDemographics(cells,semantics){
 const fields=Object.fromEntries([...new Set(Object.values(demographicLabels))].map(k=>[k,[]]));
 const add=(label,value,source)=>{const key=demographicLabels[label.toLowerCase().replace(/:$/,'').trim()];if(key){const m=clean(value).match(labeledValue);fields[key].push({label,value:m&&demographicLabels[m[1].toLowerCase()]===key?clean(m[2]):clean(value),source});}};
 for(const [i,text] of cells.entries()){const m=text.match(labeledValue);if(m)add(m[1],m[2],{cell:i,kind:'labeled_cell_text'});}
 for(const [i,cell] of (semantics?.cells||[]).entries())for(const [j,node] of [cell,...(cell.descendants||[])].entries())for(const [attr,text] of Object.entries(node.attributes||{})){
  const label=clean(text).replace(/:$/,'').trim(),m=clean(text).match(labeledValue);
  if(demographicLabels[label.toLowerCase()])add(label,node.text,{cell:i,descendant:j?j-1:null,attribute:attr});else if(m)add(m[1],m[2],{cell:i,descendant:j?j-1:null,attribute:attr});
 }
 return Object.fromEntries(Object.entries(fields).map(([key,source_values])=>{
  const values=source_values.map(s=>absent(s.value)?null:key==='date_of_birth'?iso(s.value):key==='age'?/^\d{1,3}$/.test(s.value)?Number(s.value):null:s.value),unique=[...new Set(values)],unreadable=source_values.some((s,i)=>!absent(s.value)&&values[i]===null);
  return [key,{value:unique.length===1&&!unreadable?unique[0]:null,state:unique.length>1?'ambiguous':unreadable?'unreadable':unique.length&&unique[0]!==null?'recorded':'unknown',source_values}];
 }));
}
function parseProfile(raw,identity){
 const header=clean(raw?.header),selected=clean(raw?.selected_client),options=Array.isArray(raw?.episode_options)?raw.episode_options.map(o=>typeof o==='string'?{label:o}:o):[],cells=Array.isArray(raw?.header_cells)?raw.header_cells.map(clean).filter(Boolean):[];
 const h=header.match(/^(.+?)\s*\((\d{1,12})\)/),ids=[...header.matchAll(/\((\d+)\)/g)],s=selected.match(/^([\s\S]*?)\s+ID#:\s*(\d{1,12})(?!\d)/),selectedIds=[...selected.matchAll(/ID#:\s*(\d+)/g)],issues=[];
 const expected=clean(identity?.patid),name=clean(identity?.name),headerVerified=!!h&&ids.length===1&&/^\d{1,12}$/.test(expected)&&canon(h[2])===canon(expected)&&!!name&&nameKey(h[1])===nameKey(name);
 const selectedVerified=selected?!!s&&selectedIds.length===1&&canon(s[2])===canon(expected)&&nameKey(s[1])===nameKey(name):null;
 const chosen=options.filter(o=>o?.selected===true),all=options.filter(o=>clean(o?.label)==='All Episodes'),scopeVerified=all.length===1&&chosen.length===1&&clean(chosen[0].label)==='All Episodes';
 if(!headerVerified)issues.push('patient_header_mismatch');if(selectedVerified===false)issues.push('selected_client_mismatch');if(!scopeVerified)issues.push('all_episodes_not_verified');
 const episodes=options.map((o,i)=>({o,i})).filter(({o})=>clean(o?.label)!=='All Episodes').map(({o,i})=>parseEpisode(o,i)),seen=new Map();
 for(const e of episodes)if(e.episode_id)seen.set(e.episode_id,(seen.get(e.episode_id)||0)+1);
 const duplicates=[...seen].filter(([,n])=>n>1).map(([id])=>id),providers=[...new Set(episodes.map(e=>e.provider).filter(Boolean))];
 if(duplicates.length)issues.push('duplicate_episode_ids');if(episodes.some(e=>!e.parsed))issues.push('episode_label_review');if(!episodes.length)issues.push('no_episode_options');
 const demographics={phone_number:demographic(cells,'Phone Number'),communication_preference:demographic(cells,'Communication Pref.'),...labeledDemographics(cells,raw?.header_semantics)};
 if(Object.values(demographics).some(d=>d.state==='ambiguous'))issues.push('conflicting_labeled_demographics');
 if(Object.values(demographics).some(d=>d.state==='unreadable'))issues.push('unreadable_labeled_demographics');
 return {identity:{patid:headerVerified?canon(h[2]):null,source_patid:h?.[2]||null,name:headerVerified?clean(h[1]):null,header_verified:headerVerified,selected_client_verified:selectedVerified},identity_verified:headerVerified&&selectedVerified!==false,episode_scope:scopeVerified?'All Episodes':null,scope_verified:scopeVerified,state:issues.length?'needs_review':'verified_visible_profile',issues,demographics,episode_summary:{records:episodes.length,parsed_records:episodes.filter(e=>e.parsed).length,providers,multiple_providers:providers.length>1,duplicate_episode_ids:duplicates,discharge_none_recorded:episodes.filter(e=>e.discharge_state==='none_recorded').length,current_episode:null},episodes,source:{header,selected_client:selected||null,header_cells:cells,episode_control:'Header Episode',option_count:options.length,all_episodes_option_present:all.length>0,selected_options:chosen.map(o=>({label:clean(o.label),value:o.value??null}))},coverage:{longitudinal_completeness:false,scope:'Visible patient header and every captured Header Episode option.',limitations:['Header Episode Program labels identify the recorded provider text; they do not identify service-site programs or level of care.','Discharge: None is a source label, not proof of current enrollment, housing occupancy, coverage, or an active authorization.','Unlabeled header values are retained as source text and are not inferred to be date of birth, age, sex, or diagnosis.','Financial status, insurance coverage, clinical documents, and uncaptured episodes require their own evidence.']}};
}
return {parseProfile,parseEpisode};
})();
// INV-DOCS-17: parsing is total over the shapes the browser produces (readHeaderSemantics returns arrays of cells with
// title / aria-label / data-field attributes). It is not: an attribute whose lower-cased text is __proto__ or
// constructor (any case, optional trailing colon) is looked up in the plain object demographicLabels
// (patient-profile.mjs:24,28,32), finds the inherited member, and add() then pushes onto an undefined field and throws
// a TypeError. Found by a deep run (20,000 runs, seed 999551097); minimal input below.
const semanticRaw=()=>{
  const node=fc.record({tag:fc.constantFrom('td','span'),text:fc.string({maxLength:20}),attributes:fc.dictionary(fc.constantFrom('title','aria-label','data-field'),fc.oneof(fc.constantFrom('DOB','Age','Sex','Gender:','Date of Birth','constructor','__proto__','toString'),fc.string({maxLength:10})))});
  return fc.record({header:fc.oneof(fc.string(),fc.constant(undefined)),selected_client:fc.oneof(fc.string(),fc.constant(null)),episode_options:fc.array(fc.oneof(fc.string(),fc.record({label:fc.string(),value:fc.string(),selected:fc.boolean()}))),header_cells:fc.array(fc.string()),header_semantics:fc.option(fc.record({cells:fc.array(fc.record({tag:fc.constant('td'),text:fc.string({maxLength:20}),attributes:fc.dictionary(fc.constantFrom('title','aria-label'),fc.string({maxLength:10})),descendants:fc.array(node,{maxLength:3})}),{maxLength:4})}),{nil:undefined})},{requiredKeys:[]});
};
const protoCell=title=>({header:'DOE, JOHN (000999)',episode_options:[{label:'All Episodes',selected:true}],header_semantics:{cells:[{tag:'td',text:'',attributes:{title},descendants:[]}]}});
// Fixed Dec 3 2026 (DEFECT-DOCS-07): the label table is read through own keys only (demographicKey), so these labels are
// unknown labels like any other.
test('INV-DOCS-17 | TESTED | parseProfile and parseEpisode never throw on any input shaped like the browser output | DEFECT-DOCS-07 fixed Dec 3 2026',()=>{
  assert.doesNotThrow(()=>parseProfile(protoCell('__proto__'),{patid:'999',name:'DOE, JOHN'}));
  fc.assert(fc.property(semanticRaw(),fc.anything(),(r,id)=>{parseProfile(r,id);for(const o of r.episode_options||[])parseEpisode(o);}));
});
test('INV-DOCS-17 pin | a header attribute named like an Object.prototype member is an unknown label: the profile equals the one for any other unknown label',()=>{
  const id={patid:'999',name:'DOE, JOHN'},plain=parseProfile(protoCell('Unrelated'),id);
  assert.deepEqual(plain.issues,['no_episode_options']); // protoCell lists only All Episodes; no demographic issue
  for(const title of ['__proto__','constructor','Constructor:','CONSTRUCTOR','__PROTO__','__proto__:','toString','valueOf','hasOwnProperty','isprototypeof'])assert.deepStrictEqual(parseProfile(protoCell(title),id),plain,title);
  for(const title of ['DOB','Age','Phone','',' '])assert.doesNotThrow(()=>parseProfile(protoCell(title),id),title);
  // A real label next to the odd one is still read.
  const raw={...protoCell('__proto__'),header_semantics:{cells:[{tag:'td',text:'01/02/1980',attributes:{title:'DOB'},descendants:[{tag:'span',text:'x',attributes:{title:'constructor'}}]}]}};
  assert.equal(parseProfile(raw,id).demographics.date_of_birth.value,'1980-01-02');
});

// Guard for DEFECT-DOCS-04 and -07: ordinary profiles (realistic headers with trailing clinical text, Selected Client
// variants, episode options, labelled cells with dates, ages, phone numbers, staff names and dosage lines, and browser-shaped
// header semantics with title / aria-label / data-field labels on cells and descendants). Wherever the frozen 9ec381a parser
// returns, the new parser returns a deep-equal value (every key, including demographics sources and issues).
const LABEL_TEXT=fc.constantFrom('DOB','DOB:','Date of Birth','Date of Birth:','Birth Date','Age','Age:','Gender','Gender:','Sex','Sex:','dob','AGE','Phone Number','Communication Pref.','Client Name','Provider','Program','DOB: 01/02/1980','Age: 45','Sex: F','Gender: Female','Date of Birth: 1/2/1980','Birth Date: 02/30/1980','Age: 1000','Gender: -','SMITH, ANN LCSW #4521','Dose 10 mg (2x daily)','(213) 555-0100','');
const CELL_TEXT=fc.oneof(fc.constantFrom('DOB: 01/02/1980','DOB: 1/2/1980','DOB: 02/30/1980','DOB: None','Date of Birth: 12/31/1999','Birth Date: 01/02/1980','Age: 45','Age: 045','Age: forty','Age: -','Gender: Female','Gender: Male','Sex: F','Sex: Unknown','Phone Number: 213-555-0100','Phone Number: (213) 555-0100','Phone Number: -','Communication Pref.: Phone','Communication Pref.: Text','Provider: SMITH, ANN LCSW #4521','Dose 10 mg (2x daily)','123 Main St. Apt 4','DOE, JOHN (000999)','Group B','N/A',''),fc.string({maxLength:12}));
const NODE=fc.record({tag:fc.constantFrom('td','span','div','a'),text:CELL_TEXT,attributes:fc.dictionary(fc.constantFrom('title','aria-label','data-field'),LABEL_TEXT,{maxKeys:3})});
const SEMANTICS=fc.oneof(fc.constant(undefined),fc.constant(null),fc.record({available:fc.boolean(),scope:fc.constantFrom('nearest_table','ancestor_2','verified_patient_demographic_table'),cells:fc.array(fc.record({tag:fc.constantFrom('td','th'),text:CELL_TEXT,attributes:fc.dictionary(fc.constantFrom('title','aria-label','data-field'),LABEL_TEXT,{maxKeys:3}),descendants:fc.array(NODE,{maxLength:3})}),{maxLength:5})},{requiredKeys:['cells']}),fc.record({available:fc.constant(false),reason:fc.constant('header_scope_too_broad'),cells:fc.constant([])}));
const EPISODE=fc.oneof(fc.constantFrom(...OPTS),fc.record({label:fc.oneof(fc.constantFrom('All Episodes','Episode # 7 Admit: 1/2/2026 Discharge: None Program: DIVI 405 West Manchester Blvd, Ste A+4','Episode #8 Admit : 03/04/2020 Discharge : 02/01/2020 Program : PROVIDER B','Episode # 9 Admit: 13/45/2026 Discharge: Unknown Program: -'),fc.string({maxLength:10})),value:fc.string({maxLength:3}),selected:fc.boolean()}),fc.string({maxLength:10}));
const profileArb=fc.record({header:fc.oneof(HEADER,headerArb),selected_client:selectedArb,episode_options:fc.oneof(fc.array(EPISODE,{maxLength:5}),fc.constant([{label:'All Episodes',value:'',selected:true},OPTS[1],OPTS[2]])),header_cells:fc.array(CELL_TEXT,{maxLength:8}),header_semantics:SEMANTICS},{requiredKeys:['header','episode_options']});
const identityArb=fc.record({patid:fc.constantFrom('999','000999','555','0999'),name:HNAME});
const guardProfile=(r,id)=>{let old;try{old=oldProfile.parseProfile(r,id);}catch{return 'old_threw';}assert.deepStrictEqual(parseProfile(r,id),old);return 'same';};
test('DEFECT-DOCS-04/-07 guard | TESTED | for every ordinary profile the frozen 9ec381a parser accepts, the new parseProfile returns a deep-equal result',()=>{
  const seen={same:0,old_threw:0};
  fc.assert(fc.property(profileArb,identityArb,(r,id)=>{seen[guardProfile(r,id)]++;}),{numRuns:3000});
  assert.equal(seen.old_threw,0); // the ordinary domain never hit the old crash
  // The browser-shaped generator of INV-DOCS-17 too (it includes the prototype names, which crashed the old parser).
  fc.assert(fc.property(semanticRaw(),identityArb,(r,id)=>{seen[guardProfile(r,id)]++;}),{numRuns:2000});
  assert.ok(seen.same>4000,JSON.stringify(seen));
});
// Fixed Dec 3 2026 (DEFECT-DOCS-04): header_semantics shapes that made the old parser throw (headerSemanticsReadable false)
// are ignored and the profile is needs_review with 'unreadable_header_semantics'.
const MALFORMED_SEMANTICS=[{cells:'x'},{cells:[null]},{cells:1},{cells:true},{cells:{}},{cells:[{descendants:5}]},{cells:[{descendants:{}}]},{cells:[{descendants:[null]}]},{cells:[{},undefined]},{cells:[{descendants:true}]}];
test('INV-DOCS-17b | TESTED | parseProfile never throws on any JSON input; malformed header semantics give needs_review | DEFECT-DOCS-04 fixed Dec 3 2026',()=>{
  assert.doesNotThrow(()=>parseProfile({header_semantics:{cells:'x'}},{}));
  assert.doesNotThrow(()=>parseProfile({header_semantics:{cells:[null]}},{}));
  const json=fc.jsonValue({maxDepth:4});
  const rawArb=fc.oneof(json,fc.record({header:json,selected_client:json,episode_options:json,header_cells:json,header_semantics:fc.oneof(json,fc.record({cells:fc.oneof(json,fc.array(fc.oneof(json,fc.record({text:json,attributes:json,descendants:fc.oneof(json,fc.array(json,{maxLength:3}))})),{maxLength:4}))}))},{requiredKeys:[]}));
  fc.assert(fc.property(rawArb,json,(r,id)=>{
    const p=parseProfile(r,id);
    if(!headerSemanticsReadable(r?.header_semantics)){assert.equal(p.state,'needs_review');assert.ok(p.issues.includes('unreadable_header_semantics'));}
    else assert.ok(!p.issues.includes('unreadable_header_semantics'));
  }),{numRuns:3000});
});
test('INV-DOCS-17b pin | non-array or null semantic cells (and non-iterable or null descendants) give needs_review, never a TypeError; the readable rest of the profile is kept',()=>{
  const id={patid:'999',name:'DOE, JOHN'},base={header:'DOE, JOHN (000999)',episode_options:[{label:'All Episodes',selected:true},OPTS[1]],header_cells:['DOB: 01/02/1980']};
  assert.equal(parseProfile(base,id).state,'verified_visible_profile');
  for(const s of MALFORMED_SEMANTICS){
    assert.equal(headerSemanticsReadable(s),false,JSON.stringify(s));
    assert.throws(()=>oldProfile.parseProfile({...base,header_semantics:s},id),TypeError,JSON.stringify(s)); // the old crash
    const p=parseProfile({...base,header_semantics:s},id);
    assert.equal(p.state,'needs_review');assert.deepEqual(p.issues,['unreadable_header_semantics']);
    assert.equal(p.identity_verified,true);assert.equal(p.demographics.date_of_birth.value,'1980-01-02');
  }
  for(const s of [undefined,null,{},{cells:null},{cells:''},{cells:0},{cells:[]},{cells:['x',1,{}]},{cells:[{descendants:'ab'}]},{cells:[{descendants:[]}]},{cells:[{descendants:['x',{}]}]}]){
    assert.equal(headerSemanticsReadable(s),true,JSON.stringify(s));
    assert.deepStrictEqual(parseProfile({...base,header_semantics:s},id),oldProfile.parseProfile({...base,header_semantics:s},id),JSON.stringify(s));
  }
});
test('DEFECT-DOCS-04 guard | TESTED | headerSemanticsReadable is false exactly when the frozen 9ec381a parser throws on that header_semantics (JSON values, prototype names excluded)',()=>{
  const json=fc.jsonValue({maxDepth:3}).filter(v=>!/__proto__|constructor/i.test(JSON.stringify(v)??''));
  const semArb=fc.oneof(json,fc.record({cells:fc.oneof(json,fc.array(fc.oneof(json,fc.record({attributes:json,descendants:fc.oneof(json,fc.array(json,{maxLength:3}))})),{maxLength:4}))}));
  let readable=0,unreadable=0;
  fc.assert(fc.property(semArb,s=>{
    let threw=false;try{oldProfile.parseProfile({header_semantics:s},{});}catch{threw=true;}
    assert.equal(headerSemanticsReadable(s),!threw,JSON.stringify(s));
    if(threw)unreadable++;else{readable++;assert.deepStrictEqual(parseProfile({header_semantics:s},{}),oldProfile.parseProfile({header_semantics:s},{}));}
  }),{numRuns:4000});
  assert.ok(readable>100&&unreadable>100,JSON.stringify({readable,unreadable}));
});

// INV-DOCS-18: demographics never invent a value. Every recorded value is the text after a label in one of the
// captured cells (or semantic nodes); a date of birth is that text reformatted to a real ISO date; age is that text
// as an integer.
test('INV-DOCS-18 | TESTED | every demographic value a profile reports was present on the page under its label',()=>{
  const label=fc.constantFrom('DOB','Date of Birth','Birth Date','Age','Gender','Sex','Phone Number','Communication Pref.','Name','ID#');
  const value=fc.oneof(fc.constantFrom('01/02/1990','02/30/1990','13/01/1990','45','045','1000','N/A','None','--','Female','Male','DOB: 01/02/1990',''),fc.string({maxLength:8}));
  fc.assert(fc.property(fc.array(fc.tuple(label,value,fc.constantFrom(': ',':','  :  ')),{maxLength:8}),fc.array(fc.string({maxLength:12}),{maxLength:3}),(pairs,noise)=>{
    const cells=[...pairs.map(([l,v,sep])=>`${l}${sep}${v}`),...noise];
    const p=parseProfile({header:'DOE, JOHN (000999)',episode_options:[{label:'All Episodes',selected:true}],header_cells:cells},{patid:'999',name:'DOE, JOHN'});
    const texts=cells.map(s=>s.trim()).filter(Boolean);
    for(const [k,d] of Object.entries(p.demographics)){
      if(d.value===null)continue;
      const sources=d.source_values.map(s=>typeof s==='string'?s:s.value);
      assert.ok(sources.length>0,k);
      if(k==='date_of_birth'){const [y,m,dd]=d.value.split('-');assert.ok(sources.some(s=>{const x=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);return x&&+x[1]===+m&&+x[2]===+dd&&x[3]===y;}));assert.ok(+m>=1&&+m<=12&&+dd>=1&&+dd<=daysIn(+y,+m));}
      else if(k==='age')assert.ok(sources.some(s=>/^\d{1,3}$/.test(s)&&Number(s)===d.value));
      else assert.ok(sources.includes(d.value),k);
      assert.ok(sources.every(s=>texts.some(t=>t.includes(s))),k);
      assert.equal(new Set(sources.filter(s=>!/^(?:-+|None|Unknown|N\/A)?$/i.test(s))).size>=1,true);
    }
  }));
});

test('INV-DOCS-19 | PROVED-BY-ARGUMENT | episode pages cover every episode exactly once in order',()=>{
  // Argument: pageEpisodes (patient-profile.mjs:97-101) returns episodes.slice(offset,offset+limit) with
  // next_offset=offset+limit exactly while rows remain, so following next_offset from 0 visits each index once.
  for(let n=0;n<=12;n++)for(let limit=1;limit<=13;limit++){
    const profile={episodes:Array.from({length:n},(_,i)=>({i}))},seen=[];let offset=0;
    for(let guard=0;guard<=n+1;guard++){const p=pageEpisodes(profile,{limit,offset});seen.push(...p.rows.map(r=>r.i));assert.equal(p.records,n);if(p.next_offset===null)break;assert.equal(p.next_offset,offset+limit);offset=p.next_offset;}
    assert.deepEqual(seen,Array.from({length:n},(_,i)=>i));
  }
});
