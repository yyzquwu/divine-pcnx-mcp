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
// B-HIST-050 (DEFECT-DOCS-02): chartIdentityMatches (documents.mjs) takes the name before the first "(digits)" and that
// first number. Until Dec 3 2026 everything after the first number was ignored; the header must now show exactly one chart
// number, as every other header check requires (guard and fixed test: INV-DOCS-04 in proof-docs-identity).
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
test('B-HIST-050 pin | DEFECT-DOCS-02 fixed Dec 3 2026: which chart headers are accepted for request 000999 and which neighbours are refused',()=>{
  const ok=h=>chartIdentityMatches(h,HIT,{patid:'999'});
  // Refused since Dec 3 2026 (accepted before): the requested patient first, then a second chart number (with or without a second name).
  for(const h of ['DOE, JOHN (000999) ROE, JANE (000555)','DOE, JOHN (000999) (000555)','DOE, JOHN (000999)(000555)','DOE, JOHN (000999) / ROE, JANE (000555)','DOE, JOHN (000999) ROE, JANE (000999)'])
    assert.deepEqual([h,ok(h)],[h,false]);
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
// Guard for the DEFECT-DOCS-01 fix: a frozen copy of the name key as it was before Dec 3 2026 (documents.mjs:10-13 at
// 7d0cf98) and of the two checks built on it. For every ASCII name the new key must be byte-for-byte the old one, and
// for names with a letter resolvePatient and chartIdentityMatches must decide as before. The one deliberate change is for a
// name with no letter at all (empty, digits or punctuation only): a name-only request or an expected name like that matches
// nobody (asserted in the fixed property below); a request by chart number alone is decided as before.
const OLD_SUFFIX=s=>s.toUpperCase().match(/\b(JR|SR)\.?\s*$/)?.[1]||'';
const OLD_BASE=s=>s.replace(/\b(JR|SR)\.?\s*$/i,'').split(',').reverse().join(' ').toUpperCase().replace(/[^A-Z0-9]/g,'');
const OLD_KEY=s=>OLD_BASE(s)+OLD_SUFFIX(s);
const OLD_SEARCH=(a,b)=>OLD_KEY(a)===OLD_KEY(b)||(!OLD_SUFFIX(a)&&!!OLD_SUFFIX(b)&&OLD_BASE(a)===OLD_BASE(b));
const OLD_CHART=(header,hit,v)=>{const name=header.replace(/\s*\(\d+\).*$/,'');return (header.match(/\((\d+)\)/)?.[1]||'').replace(/^0+(?=\d)/,'')===hit.patid&&OLD_KEY(name)===OLD_KEY(v.expected_name||hit.name)&&OLD_SEARCH(hit.name,name);};
const OLD_RESOLVE=(cands,v)=>{const hits=cands.filter(c=>v.patid?c.patid===v.patid.replace(/^0+(?=\d)/,''):OLD_KEY(c.name)===OLD_KEY(v.query));return hits.length===1&&(!v.expected_name||(v.patid?OLD_SEARCH(hits[0].name,v.expected_name):OLD_KEY(hits[0].name)===OLD_KEY(v.expected_name)))?hits[0]:null;};
const hasLetter=s=>/[A-Z]/.test(OLD_BASE(s));
const ASCII_WORD=fc.stringMatching(/^[A-Za-z]{1,9}$/);
const ASCII_SURNAME=fc.oneof(fc.constantFrom('DOE','SMITH',"O'BRIEN",'DE LA CRUZ','VAN DYKE','SMITH-JONES','MC DONALD','ST. JOHN',"D'ANGELO",'LEE','DEL RIO','VON DER HEIDE','JONES-O\'NEIL','LE','NG'),ASCII_WORD,
  fc.tuple(ASCII_WORD,fc.constantFrom('-',' ',"'"),ASCII_WORD).map(([a,j,b])=>a+j+b));
const ASCII_GIVEN=fc.oneof(fc.constantFrom('JOHN','MARY ANN','JO ANN','JOHN Q.','ANNE-MARIE','J.','JO','ALEX','MARIA DEL CARMEN','JR','SR'),ASCII_WORD,fc.tuple(ASCII_WORD,ASCII_WORD).map(([a,b])=>`${a} ${b}`));
const ASCII_PERSON=fc.record({last:ASCII_SURNAME,first:ASCII_GIVEN,mid:fc.constantFrom('',' A',' A.',' B','  Q.'),suf:fc.constantFrom('',' JR',' JR.',' SR',' SR.',' II',' III',' IV',' Jr',' jr.',' Sr','JR',',JR'),
  order:fc.nat(4),mask:fc.nat(),gaps:fc.nat(3),pad:fc.constantFrom('',' ','  ')});
const render=p=>{
  const flip=s=>[...s].map((c,i)=>(p.mask>>(i%30))&1?c.toLowerCase():c.toUpperCase()).join('');
  const f=p.first+p.mid,body=[`${p.last}, ${f}`,`${f} ${p.last}`,`${p.last},${f}`,`${p.last} , ${f}`,`${p.last} ${f}`][p.order];
  return p.pad+flip(body+p.suf).replace(/ /g,' '.repeat(1+p.gaps))+p.pad;
};
const ASCII_ANY=fc.stringMatching(/^[A-Za-z0-9 ,\-'.]{0,30}$/);
const ASCII_NAME=fc.oneof(ASCII_PERSON.map(render),ASCII_ANY);
test('B-HIST-051 DEFECT-DOCS-01 | guard: for every ASCII name (particles, hyphens, apostrophes, JR/SR/II/III, middle initials, any case, extra spaces, both name orders, arbitrary letters, digits and punctuation) the name key is byte-for-byte the pre-fix key, and name-only lookups and chart-header checks decide exactly as before',()=>{
  fc.assert(fc.property(ASCII_NAME,ASCII_NAME,fc.boolean(),(a,b,sameNumber)=>{
    assert.equal(nameKey(a),OLD_KEY(a),a);assert.equal(nameKey(b),OLD_KEY(b),b);
    assert.equal(nameKey(a)===nameKey(b),OLD_KEY(a)===OLD_KEY(b),`${a} | ${b}`);
    if(!hasLetter(a)||!hasLetter(b))return;
    const hit={patid:'999',source_patid:'000999',name:a},other={patid:'555',source_patid:'000555',name:b};
    for(const v of [{query:b},{query:a},{query:b,expected_name:a},{patid:'000999'},{patid:'999',expected_name:b},{patid:'999',expected_name:a}]){
      for(const cands of [[hit],[hit,other],[other,hit]])assert.deepEqual(resolvePatient(cands,v),OLD_RESOLVE(cands,v),JSON.stringify([cands,v]));
      for(const h of [`${b} (${sameNumber?'000999':'000555'})`,`${a} (000999)`,`${b} (000999) DOB: 01/02/1980`])assert.equal(chartIdentityMatches(h,hit,v),OLD_CHART(h,hit,v),JSON.stringify([h,v]));
    }
  }),{examples:[['SMITH, JO ANN','SMITH, JOANN',true],['DOE, JOHN JR','JOHN DOE',true],['ST. JOHN, MARY ANN','MARYANN STJOHN',true],["O'BRIEN, JO",'OBRIEN, JO',false]]});
  // Same person, two spellings: the decision is the old one for every pair of renderings.
  fc.assert(fc.property(ASCII_PERSON,fc.nat(4),fc.nat(),fc.nat(3),(p,order,mask,gaps)=>{
    const a=render(p),b=render({...p,order,mask,gaps});
    for(const x of [a,b])assert.equal(nameKey(x),OLD_KEY(x),x);
    if(!hasLetter(a)||!hasLetter(b))return;
    const hit={patid:'999',source_patid:'000999',name:a};
    for(const v of [{query:b},{patid:'999',expected_name:b},{patid:'999'}]){
      assert.deepEqual(resolvePatient([hit],v),OLD_RESOLVE([hit],v));
      assert.equal(chartIdentityMatches(`${b} (000999)`,hit,v),OLD_CHART(`${b} (000999)`,hit,v));
    }
  }));
});
test('B-HIST-051 pin | DEFECT-DOCS-01 fixed Dec 3 2026: names that differ only in word boundaries still share a key (deliberate tolerance), accented letters fold to their base letter instead of being deleted',()=>{
  // Current and intended: word boundaries collapse, so these spellings share a key (deliberate tolerance, not part of the fix).
  for(const [a,b] of [['SMITH, JO ANN','SMITH, JOANN'],['ANN, MARY JO','ANN, MARYJO']])
    assert.equal(nameKey(a),nameKey(b),`${a} | ${b}`);
  // Fixed: an accented letter folds to its base letter instead of being deleted.
  for(const [a,b] of [['ANA, JOSÉ','ANA, JOS'],['ANA, ZOË','ANA, ZO']])assert.notEqual(nameKey(a),nameKey(b),`${a} | ${b}`);
  for(const [a,b] of [['ANA, JOSÉ','ANA, JOSE'],['ANA, ZOË','ANA, ZOE']])assert.equal(nameKey(a),nameKey(b),`${a} | ${b}`);
  // Also equal, but plausibly the same person (not counted as wrong): particles and hyphens.
  for(const [a,b] of [['DE LA CRUZ, ANA','DELACRUZ, ANA'],['SMITH-JONES, ANA','SMITH JONES, ANA']])assert.equal(nameKey(a),nameKey(b));
  // Consequence: a name-only lookup resolves the other spelling, and expected_name passes for it.
  const row={patid:'999',source_patid:'000999',name:'SMITH, JOANN'};
  assert.deepEqual(resolvePatient([row],{query:'SMITH, JO ANN'}),row);
  assert.equal(chartIdentityMatches('SMITH, JOANN (000999)',row,{patid:'999',expected_name:'SMITH, JO ANN'}),true);
  // Neighbours refused: one different A-Z letter, swapped surname and given name.
  assert.notEqual(nameKey('SMITH, JOANN'),nameKey('SMITH, JOANNE'));assert.notEqual(nameKey('DOE, JOHN'),nameKey('JOHN, DOE'));
});
// DEFECT-DOCS-01 fixed property. Reference folding written independently of documents.mjs: accented Latin letters map to
// their base letter, ø ł đ ð ß æ œ þ ı by the explicit table, every other letter (Cyrillic incl. й and ё, Greek, Han,
// Arabic, Hebrew, Hangul, Devanagari with vowel signs) to itself; then upper case. Names are "SURNAME, GIVEN" of whole
// words, so the key is the folded given name followed by the folded surname.
const REF_FOLD={'Ü':'U','ü':'u','Ö':'O','ö':'o','É':'E','é':'e','È':'E','Ñ':'N','ñ':'n','Ç':'C','Å':'A','ã':'a','Ë':'E','ó':'o',
  'Ø':'O','ø':'o','Ł':'L','ł':'l','Đ':'D','đ':'d','Ð':'D','ð':'d','ß':'SS','Æ':'AE','æ':'ae','Œ':'OE','œ':'oe','Þ':'TH','þ':'th','ı':'i'};
const refKey=(s,g)=>[...(g+s)].map(c=>REF_FOLD[c]??c).join('').toUpperCase();
const UNITS=['A','D','E','I','L','N','O','S','T','U','o','e',...Object.keys(REF_FOLD),'д','и','й','е','ё','α','ά','李','王','娜','ب','س','ש','ל','김','민','क','कि','का'];
const UWORD=fc.array(fc.constantFrom(...UNITS),{minLength:1,maxLength:6}).map(a=>a.join(''));
test('B-HIST-051 DEFECT-DOCS-01 | PROVED-BOUNDED, fixed Dec 3 2026 | two names share a key exactly when they are equal after folding (accents off, ø ł đ ð ß æ œ þ ı folded, other scripts kept, case ignored); a name and its accent-free spelling are accepted for each other; a name-only request or an expected name with no letter matches nobody',()=>{
  fc.assert(fc.property(UWORD,UWORD,UWORD,UWORD,(s,g,s2,g2)=>{
    const a=`${s}, ${g}`,b=`${s2}, ${g2}`,plain=`${refKey(s,'')}, ${refKey('',g)}`;
    assert.equal(nameKey(a)===nameKey(b),refKey(s,g)===refKey(s2,g2),`${a} | ${b}`);
    assert.equal(nameKey(a),nameKey(plain),`${a} | ${plain}`);
    assert.equal(nameKey(a),nameKey(`${g.toLowerCase()} ${s.toLowerCase()}`));
    const row={patid:'999',source_patid:'000999',name:a};
    assert.deepEqual(resolvePatient([row],{query:plain}),row);
    assert.equal(chartIdentityMatches(`${plain} (000999)`,row,{patid:'999',expected_name:plain}),true);
    if(refKey(s,g)!==refKey(s2,g2)){
      assert.equal(resolvePatient([row],{query:b}),null);
      assert.equal(chartIdentityMatches(`${b} (000999)`,row,{patid:'999'}),false);
      assert.equal(chartIdentityMatches(`${a} (000999)`,row,{patid:'999',expected_name:b}),false);
    }
  }),{examples:[['MÜLLER','ANA','MÖLLER','ANA'],['ĐANG','ANA','ANG','ANA'],['李','娜','王','娜'],['ли','на','лй','на'],['ØRSTED','ANA','ORSTED','ANA']]});
  // No letter: empty, punctuation, digits or a bare suffix. The key is the pre-fix key and is stable, but a name-only
  // request or an expected name with no letter matches nobody. A request by chart number alone is decided as before.
  fc.assert(fc.property(fc.stringMatching(/^[0-9 ,\-'.()]{0,12}$/),fc.constantFrom('',' JR',' SR.'),(junk,suf)=>{
    const n=junk+suf;
    assert.equal(nameKey(n),OLD_KEY(n),JSON.stringify(n));
    assert.equal(nameKey(n),nameKey(n),JSON.stringify(n));
    const row={patid:'999',source_patid:'000999',name:n};
    assert.equal(resolvePatient([row],{query:n}),null);
    if(n){ // '' is "no expected name", as before
      assert.equal(resolvePatient([row],{patid:'999',expected_name:n}),null);
      assert.equal(chartIdentityMatches(`${n} (000999)`,row,{patid:'999',expected_name:n}),false);
    }
    assert.deepEqual(resolvePatient([row],{patid:'999'}),OLD_RESOLVE([row],{patid:'999'}));
    assert.equal(chartIdentityMatches(`${n} (000999)`,row,{patid:'999'}),OLD_CHART(`${n} (000999)`,row,{patid:'999'}),JSON.stringify(n));
  }));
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
