// Property tests for past bugs of the docs area, part 2: chart-header and name identity (documents.mjs) and the
// WebNow frame URL check (document-webnow.mjs). Invented data only; the requested patient is DOE, JOHN (000999).
//
// The wrong-patient sides of B-HIST-050 and B-HIST-051 are already established by the invariant agent
// (proof-docs-identity.test.mjs: INV-DOCS-04 = DEFECT-DOCS-02, INV-DOCS-03 = DEFECT-DOCS-01) and are not repeated.
// This file adds the other side of each identity check (ordinary right-patient input is never refused, so a later
// fix cannot over-tighten) and a table of exactly which inputs the base accepts and which neighbours it refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {chartIdentityMatches,nameKey,resolvePatient} from './documents.mjs';
import {webnowUrl} from './document-webnow.mjs';

const HIT={patid:'999',source_patid:'000999',name:'DOE, JOHN'};

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-050 (DEFECT-DOCS-02): chartIdentityMatches (documents.mjs:14-17) takes the name before the first "(digits)"
// and that first number only; everything after the first number is ignored.
const RIGHT_NAMES=['DOE, JOHN','DOE,JOHN','JOHN DOE','Doe, John','DOE , JOHN'],RIGHT_IDS=['000999','999','0999'];
const TRAILS=['',' ','  ',' DOB: 01/02/1980',' Age 45',' Female',' Episode: All'];
test('B-HIST-050 B-DOC-125 | guard: a chart header naming only the requested patient (any number padding, name order, case or comma spacing, with or without trailing text that holds no other chart number) is always accepted for the unique search hit',()=>{
  fc.assert(fc.property(fc.constantFrom('',' '),fc.constantFrom(...RIGHT_NAMES),fc.constantFrom(...RIGHT_IDS),fc.constantFrom(...TRAILS),fc.constantFrom('DOE, JOHN','JOHN DOE','DOE,JOHN'),
    fc.constantFrom('999','000999'),fc.option(fc.constantFrom(...RIGHT_NAMES),{nil:undefined}),fc.boolean(),(lead,name,id,trail,searchName,patid,expected,jr)=>{
      // PCNX omits JR/SR in search rows; the header carries it and expected_name must then name it too.
      const header=`${lead}${name}${jr?' JR':''} (${id})${trail}`,hit={...HIT,name:searchName},v={patid,...(jr?{expected_name:'DOE, JOHN JR'}:expected?{expected_name:expected}:{})};
      assert.deepEqual(resolvePatient([hit],v),hit);
      assert.equal(chartIdentityMatches(header,hit,v),true,header);
    }));
});
test('B-HIST-050 pin | DEFECT-DOCS-02 current behaviour: which chart headers are accepted for request 000999 and which neighbours are refused',()=>{
  const ok=h=>chartIdentityMatches(h,HIT,{patid:'999'});
  // Wrongly accepted: the requested patient first, then a second chart number (with or without a second name).
  for(const h of ['DOE, JOHN (000999) ROE, JANE (000555)','DOE, JOHN (000999) (000555)','DOE, JOHN (000999)(000555)','DOE, JOHN (000999) / ROE, JANE (000555)','DOE, JOHN (000999) ROE, JANE (000999)'])
    assert.deepEqual([h,ok(h)],[h,true]);
  // Accepted, ambiguous (a trailing name with no number; also accepted are ordinary trailing words such as "Female").
  assert.equal(ok('DOE, JOHN (000999) ROE, JANE'),true);
  // Correctly refused: another patient first, another number, another name, a name before the requested one,
  // number first, a spaced number, no number, and a JR header without a JR expected_name.
  for(const h of ['ROE, JANE (000555) DOE, JOHN (000999)','ROE, JANE (000999)','DOE, JOHN (000555)','DOE, JOHN ROE, JANE (000999)','(000999) DOE, JOHN','DOE, JOHN ( 000999 )','DOE, JOHN','DOE, JOHN JR (000999)'])
    assert.deepEqual([h,ok(h)],[h,false]);
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-051 (DEFECT-DOCS-01): nameKey (documents.mjs:10-12) reverses "LAST, FIRST", upper-cases and deletes every
// character outside A-Z and 0-9, then appends a JR/SR suffix.
const SURNAMES=['DOE','DE LA CRUZ',"O'BRIEN",'SMITH','VAN DYKE'],GIVEN=['JOHN','MARY ANN','JO','ALEX','JOHN Q.'];
const spellings=(s,g)=>{
  const plain=x=>x.replace(/[.'’]/g,'');
  return [`${s}, ${g}`,`${s},${g}`,`${s} , ${g}`,`${g} ${s}`,`${s}, ${g}`.toLowerCase(),`${g} ${s}`.toLowerCase(),
    `${plain(s)}, ${plain(g)}`,`${g} ${plain(s)}`,`${s.replace("'",'’')}, ${g}`,` ${s},  ${g} `];
};
test('B-HIST-051 B-DOC-125 | guard: every ordinary spelling of the same name (letter case, comma spacing, LAST, FIRST or FIRST LAST order, periods and apostrophes, JR. or JR) has the same name key, and names with different letters have different keys',()=>{
  fc.assert(fc.property(fc.constantFrom(...SURNAMES),fc.constantFrom(...GIVEN),fc.nat(),fc.nat(),fc.constantFrom('',' JR',' JR.',' SR'),fc.constantFrom(...SURNAMES),fc.constantFrom(...GIVEN),(s,g,i,j,suf,s2,g2)=>{
    const all=spellings(s,g),a=all[i%all.length],b=all[j%all.length];
    assert.equal(nameKey(a),nameKey(b),`${a} | ${b}`);
    if(suf)assert.equal(nameKey(`${s}, ${g}${suf}`),nameKey(`${s}, ${g}${suf.replace('.','')}`));
    // Neighbours refused: a different letter sequence (given then surname, letters only) never shares a key.
    const letters=(x,y)=>(y+x).replace(/[^A-Z]/g,'');
    if(letters(s,g)!==letters(s2,g2))assert.notEqual(nameKey(`${s}, ${g}`),nameKey(`${s2}, ${g2}`));
    assert.notEqual(nameKey(`${s}, ${g}`),nameKey(`${s}, ${g} JR`));
  }));
});
test('B-HIST-051 pin | DEFECT-DOCS-01 current behaviour: names that differ only in word boundaries or non A-Z letters share a key (accent and non-Latin cases are pinned in INV-DOCS-03)',()=>{
  for(const [a,b] of [['SMITH, JO ANN','SMITH, JOANN'],['ANN, MARY JO','ANN, MARYJO'],['ANA, JOSÉ','ANA, JOS'],['ANA, ZOË','ANA, ZO']])
    assert.equal(nameKey(a),nameKey(b),`${a} | ${b}`);
  // Also equal, but plausibly the same person (not counted as wrong): particles and hyphens.
  for(const [a,b] of [['DE LA CRUZ, ANA','DELACRUZ, ANA'],['SMITH-JONES, ANA','SMITH JONES, ANA']])assert.equal(nameKey(a),nameKey(b));
  // Consequence: a name-only lookup resolves the other spelling, and expected_name passes for it.
  const row={patid:'999',source_patid:'000999',name:'SMITH, JOANN'};
  assert.deepEqual(resolvePatient([row],{query:'SMITH, JO ANN'}),row);
  assert.equal(chartIdentityMatches('SMITH, JOANN (000999)',row,{patid:'999',expected_name:'SMITH, JO ANN'}),true);
  // Neighbours refused: one different A-Z letter, swapped surname and given name.
  assert.notEqual(nameKey('SMITH, JOANN'),nameKey('SMITH, JOANNE'));assert.notEqual(nameKey('DOE, JOHN'),nameKey('JOHN, DOE'));
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-124: the scanned-plan viewer frame is captured only from the exact Netsmart WebNow ContentApps URL.
// URLs are built from parts and the oracle is computed from the parts, not by parsing.
const HOSTS={exact:['lasapcwebnow.netsmartcloud.com','LASAPCWebNow.netsmartcloud.com','LASAPCWEBNOW.NETSMARTCLOUD.COM'],
  other:['lasapcwebnow.netsmartcloud.com.evil.invalid','evil-lasapcwebnow.netsmartcloud.com','x.lasapcwebnow.netsmartcloud.com','lasapcwebnow.netsmartcloud.co','lasapcpcnx.netsmartcloud.com','lasapcwebnow.netsmartcloud.com.','evil.invalid']};
const urlArb=fc.record({scheme:fc.constantFrom('https','HTTPS','http','ftp'),user:fc.constantFrom('','user@','user:pass@',':@'),hostKind:fc.constantFrom('exact','other'),host:fc.nat(),
  port:fc.constantFrom('',':443',':444',':80'),path:fc.constantFrom('/ContentAppsNX','/ContentAppsNX/','/contentappsnx','/Other','/ContentAppsNX/x','/ContentAppsNXy','/Other/ContentAppsNX','/','',"/ContentAppsNX//"),
  tail:fc.constantFrom('','?a=1','#synthetic','?next=https://evil.invalid/ContentAppsNX','#/ContentAppsNX')});
test('B-DOC-124 | a frame URL is accepted as the WebNow viewer exactly when it is https, without user info, on the exact WebNow host (any letter case), on the default port, with path /ContentAppsNX or /ContentAppsNX/; anything else, including unparsable text, is refused',()=>{
  fc.assert(fc.property(urlArb,u=>{
    const host=HOSTS[u.hostKind][u.host%HOSTS[u.hostKind].length],url=`${u.scheme}://${u.user}${host}${u.port}${u.path}${u.tail}`;
    // ':@' is empty user info, which URL drops; a trailing dot names a different origin.
    const expected=u.scheme.toLowerCase()==='https'&&(u.user===''||u.user===':@')&&u.hostKind==='exact'&&['',':443'].includes(u.port)&&['/ContentAppsNX','/ContentAppsNX/'].includes(u.path);
    assert.equal(webnowUrl(url),expected,url);
  }));
  fc.assert(fc.property(fc.oneof(fc.string(),fc.constant(null),fc.constant(undefined),fc.constant('lasapcwebnow.netsmartcloud.com/ContentAppsNX')),s=>{assert.equal(webnowUrl(s),false);}));
});
