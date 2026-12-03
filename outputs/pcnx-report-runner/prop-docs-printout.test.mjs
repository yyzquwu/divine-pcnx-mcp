// Property tests for past bugs of the docs area, part 1: printout identity, dates and note metadata
// (document-printout.mjs verifyPrintout, describePrintout, pagePrintoutMetadata).
// Invented data only: the requested patient is DOE, JOHN (000999); other patients use 000555 and 000777.
//
// Every identity or date check here has two sides, because an earlier attempt (dev branch) to tighten these checks
// kept refusing ordinary pages:
//   wrong side  (OPEN DEFECT, todo): a page that names another patient, or an out-of-range service date, is never
//                                    verified. Fails on the base; kept as todo so the suite stays green.
//   guard side  (plain test):        an ordinary right-patient printout, with lines such as "Heart Rate: 72",
//                                    "City, ST 90805", "Attended ... Group (2)" or a sentence wrapped before a year,
//                                    is never refused. Passes on the base and protects any later fix.
// A pin test beside each defect tabulates exactly which inputs the base accepts and which neighbours it refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {verifyPrintout,describePrintout,pagePrintoutMetadata} from './document-printout.mjs';
import {provider} from './report.mjs';

const PN='Progress Note Printout',MED='Patient Medications Printout';
const FIELD={[PN]:'Date of Service',[MED]:'Medication Review Date'};
const REQ=form=>({form,start_date:'2026-10-01',end_date:'2026-10-31'});
const ME={patid:'999',name:'DOE, JOHN'};
const SHA='a'.repeat(64);
const two=n=>String(n).padStart(2,'0');
const mdy=(m,d,y=2026)=>`${two(m)}/${two(d)}/${y}`;
const iso=(m,d,y=2026)=>`${y}-${two(m)}-${two(d)}`;
const params=(name='DOE, JOHN',id='000999')=>`Parameters Selected: Patient: ${name} (${id}), Date Range: 10/01/2026 - 10/31/2026`;
const asPages=texts=>texts.map((text,i)=>({page:i+1,text}));

// Spellings of the requested patient that the base accepts (number padding, comma spacing, word order, case).
const RIGHT_NAMES=['DOE, JOHN','DOE,JOHN','JOHN DOE','Doe, John'],RIGHT_IDS=['000999','999','0999'];
// Ordinary right-patient lines. Several look like a designation or a date to a naive reader.
const ORDINARY=['Heart Rate: 72','BP: 120/80','Temperature: 98.6','City, ST 90805','Springfield, ST 90805',
  'Client reports sobriety since\n2019.','The client described the year as difficult, especially\n2024.',
  'Attended Relapse Prevention Group (2)','Completed worksheet (3) of (4)','Dose increased to (20) mg daily',
  'Phone: (555) 010-0199','Patient stated she is doing well.','Client: reports cravings decreased.',
  'Provider Name: Fictional Clinician','Goal 1 (2026): reduce use','Diagnosis: F10.20','ID#: on file'];
// Ordinary dated lines that are not service dates; some are outside the requested range.
const DATED_ORDINARY=['DOB: 01/02/1980','Admission Date: 01/02/2025','Next Appointment: 11/15/2026','Signed 09/30/2026',
  "Client's last date of service was 09/15/2026.",'Last seen 09/15/2026'];

// A note-start page laid out as pdf_text.py returns it (layout from documents.test.mjs).
function startPage({form=PN,day=5,name='DOE, JOHN',id='000999',pname=name,pid=id,body=[]}={}){
  return [form.toUpperCase(),params(pname,pid),`Provider: ${provider}`,'Patient Name (PATID):','DOB:',`${name} (${id})`,`${FIELD[form]}: ${mdy(10,day)}`,...body].join('\n');
}
const noteArb=lines=>fc.record({day:fc.integer({min:1,max:31}),name:fc.constantFrom(...RIGHT_NAMES),id:fc.constantFrom(...RIGHT_IDS),
  pname:fc.constantFrom(...RIGHT_NAMES),pid:fc.constantFrom(...RIGHT_IDS),
  body:fc.array(fc.constantFrom(...lines),{maxLength:4}),cont:fc.array(fc.array(fc.constantFrom(...lines),{minLength:1,maxLength:3}),{maxLength:2})});
const rightPrintoutArb=(lines=ORDINARY)=>fc.record({form:fc.constantFrom(PN,MED),notes:fc.array(noteArb(lines),{minLength:1,maxLength:4})}).map(({form,notes})=>{
  const texts=[];for(const n of notes){texts.push(startPage({form,...n}));for(const c of n.cont)texts.push(c.join('\n'));}
  return {form,texts};
});

// ---------------------------------------------------------------------------------------------------------------
// Guard side (B-HIST-056 restated for the base): right-patient printouts are never refused.
test('B-HIST-056 B-HIST-046 B-DOC-119 | a right-patient printout whose pages carry ordinary clinical lines (vitals, addresses with ZIP codes, "Words (number)" lines, phone numbers, sentences wrapped before a year) is always identity- and date-verified',()=>{
  fc.assert(fc.property(rightPrintoutArb(),({form,texts})=>{
    const r=verifyPrintout(asPages(texts),REQ(form),ME);
    assert.equal(r.identity_ok,true);assert.equal(r.dates_ok,true);assert.equal(r.parameters_verified,true);
  }),{examples:[[{form:PN,texts:[startPage({body:['Heart Rate: 72','City, ST 90805','Client reports sobriety since\n2019.']}),'Attended Relapse Prevention Group (2)']}]]});
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-046 / DEFECT-DOCS-08: verifyPrintout reads a patient only from "Parameters Selected" lines and from the
// first "(digits)" within 100 characters after each "Patient Name (PATID):" label (document-printout.mjs:17-18).
// Any other designation of a patient, on any page, is never read.
const FOREIGN=[['ROE, JANE','000555'],['DOE, JANE','000555'],['ROE, JANE','000999'],['DOE, JOHN','000555'],['SMITH, ALEX','000777']];
const DESIGNATIONS=[(n,i)=>`${n} (${i})`,(n,i)=>`${n} (${i}) Episode 2`,(n,i)=>`${n} (${i}) - Group Note`,(n,i)=>`${n} (${i}) continued`,
  (n,i)=>`${i} / ${n}`,(n,i)=>`${n} ID#: ${i}`,(n,i)=>`${n} - ${i}`,(n,i)=>`${n} — ${i}`,(n,i)=>`Patient: ${n} (${i})`,
  (n,i)=>`Client: ${n} (${i})`,(n,i)=>`MRN: ${i} ${n}`,(n,i)=>`${n} (${i}) DOB: 02/03/1985`];
const foreignArb=fc.record({who:fc.constantFrom(...FOREIGN),form:fc.nat({max:DESIGNATIONS.length-1}),where:fc.constantFrom('new-page','append','prepend','middle'),page:fc.nat(),line:fc.nat()});
function insertForeign(texts,{who:[n,i],form,where,page,line}){
  const d=DESIGNATIONS[form](n,i),out=[...texts];
  if(where==='new-page'){out.splice(1+page%out.length,0,`${d}\nNote Type: Group`);return out;}
  const k=page%out.length,ls=out[k].split('\n');
  if(where==='append')ls.push(d);else if(where==='prepend')ls.unshift(d);else ls.splice(1+line%ls.length,0,d);
  out[k]=ls.join('\n');return out;
}
test('B-HIST-046 B-DOC-119 | OPEN DEFECT | a printout any page of which designates another patient (other number or other name, in any common heading form, anywhere on the page) is never identity-verified',{todo:'DEFECT-DOCS-08'},()=>{
  fc.assert(fc.property(rightPrintoutArb(),foreignArb,({form,texts},f)=>{
    assert.equal(verifyPrintout(asPages(insertForeign(texts,f)),REQ(form),ME).identity_ok,false);
  }),{examples:[[{form:PN,texts:[startPage()]},{who:FOREIGN[0],form:0,where:'new-page',page:0,line:0}]]});
});
test('B-HIST-046 pin | DEFECT-DOCS-08 current behaviour: which foreign-patient pages are accepted and which neighbours are refused',()=>{
  const page1=startPage(),run=extra=>verifyPrintout(asPages([page1,extra+'\nDate of Service: 10/06/2026']),REQ(PN),ME);
  // Wrongly accepted: an unlabelled designation of another patient on a later page, in every common form.
  for(const extra of ['ROE, JANE (000555)','ROE, JANE (000555) Episode 2','ROE, JANE (000555) - Group Note','000555 / ROE, JANE','ROE, JANE ID#: 000555',
    'ROE, JANE - 000555','Patient: ROE, JANE (000555)','Client: ROE, JANE (000555)','MRN: 000555 ROE, JANE','DOE, JOHN (000555)','ROE, JANE (000999)'])
    assert.deepEqual([extra,run(extra).identity_ok,run(extra).dates_ok],[extra,true,true]);
  // Wrongly accepted: a foreign designation on the right patient's own page after its labelled number.
  assert.equal(verifyPrintout(asPages([page1+'\nROE, JANE (000555)']),REQ(PN),ME).identity_ok,true);
  // Correctly refused neighbours: a labelled heading whose first parenthesised number (within 100 characters,
  // across lines) is foreign, and any Parameters Selected line naming another number or name.
  for(const extra of ['Patient Name (PATID): ROE, JANE (000555)','Patient Name (PATID):\nDOB:\nROE, JANE (000555)','Patient Name (PATID): DOE, JOHN (000555)',
    params('ROE, JANE','000555'),params('DOE, JOHN','000555'),params('ROE, JANE','000999')])
    assert.deepEqual([extra,run(extra).identity_ok],[extra,false]);
  // Observed false holds on the base (right patient refused; safe direction, listed so a fix need not keep them):
  // a "(digits)" between the heading label and the patient number, and any other "...Provider:" line.
  assert.equal(verifyPrintout(asPages([page1.replace('DOB:','Phone: (555) 010-0199')]),REQ(PN),ME).identity_ok,false);
  assert.equal(verifyPrintout(asPages([page1+'\nReferring Provider: Fictional Clinic']),REQ(PN),ME).identity_ok,false);
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-047 / DEFECT-DOCS-09: only the exact-case label "Date of Service:" (or "Medication Review Date:") followed
// by M/D/YYYY is read (document-printout.mjs:22). The same label in another case or spacing is ignored.
const labelVariants=field=>[field.toUpperCase(),field.toLowerCase(),field.replace(/\b[a-z]/g,c=>c.toUpperCase()),field+' ',field.replace(/ /g,'  ')];
const outOfRange=fc.constantFrom([9,30,2026],[11,1,2026],[3,1,2025],[10,1,2027],[1,15,2026]);
test('B-HIST-047 B-DOC-119 | OPEN DEFECT | a service date printed under the service-date label in any letter case or spacing and outside the requested range makes dates_ok false',{todo:'DEFECT-DOCS-09'},()=>{
  fc.assert(fc.property(rightPrintoutArb(),fc.nat(),outOfRange,fc.boolean(),({form,texts},k,[m,d,y],newPage)=>{
    const vs=labelVariants(FIELD[form]),line=`${vs[k%vs.length]}: ${mdy(m,d,y)}`,out=[...texts];
    if(newPage)out.push(line);else out[k%out.length]+='\n'+line;
    assert.equal(verifyPrintout(asPages(out),REQ(form),ME).dates_ok,false);
  }),{examples:[[{form:PN,texts:[startPage()]},0,[3,1,2025],true]]});
});
test('B-HIST-047 B-DOC-119 | guard: ordinary dated lines (birth date, admission, next appointment, signature dates, a narrative last date of service) and in-range service dates under any label case never make a right-range printout fail its date check',()=>{
  fc.assert(fc.property(rightPrintoutArb([...ORDINARY,...DATED_ORDINARY]),fc.array(fc.tuple(fc.nat(),fc.integer({min:1,max:31}),fc.nat()),{maxLength:3}),({form,texts},extra)=>{
    const out=[...texts],vs=labelVariants(FIELD[form]);
    for(const [k,d,p] of extra)out[p%out.length]+=`\n${vs[k%vs.length]}: ${mdy(10,d)}`;
    const r=verifyPrintout(asPages(out),REQ(form),ME);
    assert.equal(r.dates_ok,true);assert.equal(r.identity_ok,true);
  }));
});
test('B-HIST-047 pin | DEFECT-DOCS-09 current behaviour: which out-of-range service-date lines are ignored and which are caught',()=>{
  const run=(form,line)=>verifyPrintout(asPages([startPage({form}),line]),REQ(form),ME).dates_ok;
  // Wrongly accepted (dates_ok stays true although the date is outside 2026-10-01..2026-10-31). Needs at least one
  // recognised in-range date elsewhere: a printout whose only dates are unrecognised has dates_ok false.
  for(const line of ['DATE OF SERVICE: 09/30/2026','date of service: 09/30/2026','Date Of Service: 09/30/2026','Date of Service : 09/30/2026',
    'Date of  Service: 09/30/2026','Service Date: 09/30/2026','Date of Service: 2026-09-30','Date of Service: 09-30-2026'])
    assert.deepEqual([line,run(PN,line)],[line,true]);
  assert.equal(run(MED,'MEDICATION REVIEW DATE: 09/30/2026'),true);
  // Correctly refused neighbours: the exact label with M/D/YYYY, also across a line break and with one-digit parts.
  for(const line of ['Date of Service: 09/30/2026','Date of Service:\n09/30/2026','Date of Service: 9/30/2026','Date of Service: 11/01/2026'])
    assert.deepEqual([line,run(PN,line)],[line,false]);
  assert.equal(run(MED,'Medication Review Date: 09/30/2026'),false);
  assert.equal(verifyPrintout(asPages(['PROGRESS NOTE PRINTOUT\n'+params()+`\nProvider: ${provider}\nPatient Name (PATID): DOE, JOHN (000999)\nDATE OF SERVICE: 10/05/2026`]),REQ(PN),ME).dates_ok,false);
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-048 / DEFECT-DOCS-10: describePrintout reads a field with /Label:\s*([^\n]+)/ (document-printout.mjs:27):
// case-sensitive, not anchored to a line start, and \s* crosses the line break, so a blank field takes the next
// line whatever it is. Reference reader: the first line that starts with the label (any case), its value on the
// same line, else the next line unless that line is itself a "Label:" line, else null.
const FIELDS=[['site','Program'],['service_type','Service Type'],['note_type','Note Type'],['service_start_time','Service Start Time'],['service_end_time','Service End Time'],['provider_name','Provider Name']];
const VALUES=['Individual','Counseling','Group','10:00 AM','11:30 AM','Fictional Clinician','Relapse Prevention Group','Alpha Outpatient'];
const isLabelLine=s=>/^\s*[A-Za-z][A-Za-z ()#\/-]*:/.test(s);
function reference(lines,label){
  const re=new RegExp(`^\\s*${label}\\s*:(.*)$`,'i'),i=lines.findIndex(l=>re.test(l));
  if(i<0)return null;const same=lines[i].match(re)[1].trim();if(same)return same;
  const next=lines[i+1]?.trim();return next&&!isLabelLine(next)?next:null;
}
const fieldArb=(states,cases)=>fc.record({state:fc.constantFrom(...states),kase:fc.constantFrom(...cases),value:fc.constantFrom(...VALUES)});
const noteFieldsArb=(states,cases)=>fc.record({fields:fc.tuple(...FIELDS.map(()=>fieldArb(states,cases))),order:fc.shuffledSubarray(FIELDS.map((_,i)=>i),{minLength:FIELDS.length,maxLength:FIELDS.length}),signed:fc.boolean()});
function noteLines({fields,order,signed}){
  const lines=['Date of Service: 10/05/2026'];
  for(const i of order){const {state,kase,value}=fields[i],l=FIELDS[i][1],label=kase==='upper'?l.toUpperCase():kase==='lower'?l.toLowerCase():l;
    if(state==='same')lines.push(`${label}: ${value}`);else if(state==='next')lines.push(`${label}:`,value);else lines.push(`${label}:`);}
  if(signed)lines.push('Final - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SYNTHETIC');
  return lines;
}
const describeOne=lines=>describePrintout([{page:1,text:lines.join('\n')}],PN,SHA)[0];
test('B-HIST-048 B-DOC-119 | guard: every note field printed with its exact label, on the same line or alone on the next line, is read exactly as the reference reader reads it',()=>{
  fc.assert(fc.property(noteFieldsArb(['same','next'],['exact']),note=>{
    const lines=noteLines(note),m=describeOne(lines);
    for(const [key,label] of FIELDS)assert.equal(m[key],reference(lines,label),key);
  }));
});
test('B-HIST-048 B-DOC-119 | OPEN DEFECT | every note field equals the reference reader: a blank field is null (never the next label line or the signature line) and the label is read in any letter case',{todo:'DEFECT-DOCS-10'},()=>{
  fc.assert(fc.property(noteFieldsArb(['same','next','blank'],['exact','upper','lower']),note=>{
    const lines=noteLines(note),m=describeOne(lines);
    for(const [key,label] of FIELDS)assert.equal(m[key],reference(lines,label),key);
  }));
});
test('B-HIST-048 pin | DEFECT-DOCS-10 current behaviour: which field layouts are misread and which are read correctly',()=>{
  const one=text=>describePrintout([{page:1,text:'Date of Service: 10/05/2026\n'+text}],PN,SHA)[0];
  // Wrongly read.
  assert.equal(one('Note Type:\nService Type: Counseling').note_type,'Service Type: Counseling');
  assert.equal(one('Provider Name:\nFinal - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SYNTHETIC').provider_name,'Final - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SYNTHETIC');
  assert.equal(one('NOTE TYPE: Individual').note_type,null);
  assert.equal(one('note type: Individual').note_type,null);
  assert.equal(one('Prior Program: Beta Outpatient\nProgram: Alpha Outpatient').site,'Beta Outpatient'); // label matched inside a longer label
  // Correctly read.
  assert.equal(one('Note Type: Individual').note_type,'Individual');
  assert.equal(one('Note Type:\nIndividual').note_type,'Individual');
  assert.equal(one('Note Type:').note_type,null);
  // Ambiguous, not counted as wrong: a blank field followed by a plain heading line ("Relapse Prevention Group") cannot
  // be told from a value printed on the next line; the base and the reference reader both return the heading.
  assert.equal(one('Provider Name:\nRelapse Prevention Group').provider_name,'Relapse Prevention Group');
  assert.equal(one('Service Type: Counseling\nNote Type: Group').service_type,'Counseling');
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-049 / DEFECT-DOCS-11: describePrintout starts a document at each PAGE that contains a service-date line
// (document-printout.mjs:26), so notes are split correctly only when every note starts at the top of a page.
// Model: notes are blocks of lines; the printout is the concatenation cut into pages at chosen line breaks.
const SIGNERS=['SIGNER ONE','SIGNER TWO','SIGNER THREE','SIGNER FOUR','SIGNER FIVE'],TYPES=['Individual','Group','Family','Crisis','Intake'];
const layoutArb=fc.record({notes:fc.array(fc.record({day:fc.integer({min:1,max:28}),sig:fc.option(fc.integer({min:1,max:28}),{nil:null}),body:fc.array(fc.constantFrom(...ORDINARY.filter(s=>!s.includes('\n'))),{maxLength:3})}),{minLength:1,maxLength:5}),
  cover:fc.boolean(),cuts:fc.array(fc.boolean(),{maxLength:40}),split:fc.boolean()});
function layout({notes,cover,cuts,split},{freshStarts}){
  const lines=[],owner=[],startAt=[];if(cover){lines.push('PROGRESS NOTE PRINTOUT','Cover page');owner.push(-1,-1);}
  notes.forEach((n,k)=>{startAt.push(lines.length);
    const block=[`Date of Service: ${mdy(10,n.day)}`,`Service Type: ${TYPES[k]}`,...n.body,...(n.sig?[`Final - Electronically Signed: ${mdy(10,n.sig)}; 09:00 AM Date/Time: ${SIGNERS[k]}`]:[])];
    for(const l of block){lines.push(l);owner.push(k);}});
  // A cut before line j starts a new page. Fresh starts: a cut before every note start (and after the cover).
  const cut=new Set();for(let j=1;j<lines.length;j++)if(cuts[j%Math.max(1,cuts.length)]&&split)cut.add(j);
  if(freshStarts)for(const s of startAt)if(s>0)cut.add(s);
  const pageOf=[],texts=[];let cur=[];
  for(let j=0;j<lines.length;j++){if(j&&cut.has(j)){texts.push(cur.join('\n'));cur=[];}cur.push(lines[j]);pageOf.push(texts.length+1);}
  texts.push(cur.join('\n'));
  const expected=notes.map((n,k)=>{const pages=pageOf.filter((_,j)=>owner[j]===k);return {first_page:pages[0],last_page:pages.at(-1),service_date:iso(10,n.day),status:n.sig?'Final':null,finalized_date:n.sig?iso(10,n.sig):null,finalized_by:n.sig?SIGNERS[k]:null,service_type:TYPES[k]};});
  return {texts,expected};
}
const pick=m=>({first_page:m.first_page,last_page:m.last_page,service_date:m.service_date,status:m.status,finalized_date:m.finalized_date,finalized_by:m.finalized_by,service_type:m.service_type});
function checkLayout({texts,expected}){
  const pages=asPages(texts),docs=describePrintout(pages,PN,SHA);
  assert.deepEqual(docs.map(pick),expected);
  // Page reads: every page window lists exactly the notes that have a line on one of its pages.
  for(let p=1;p<=pages.length;p++){
    const got=pagePrintoutMetadata({form:PN,pages,pdf:{sha256:SHA}},{limit:1,offset:p-1}).documents.map(m=>m.service_date);
    assert.deepEqual(got,expected.filter(e=>e.first_page<=p&&e.last_page>=p).map(e=>e.service_date),`page ${p}`);
  }
}
test('B-HIST-049 B-DOC-120 B-DOC-119 | guard: when every note starts at the top of a page, there is one document per note with its own pages, service date, signature and status, and every page read lists exactly the notes on that page',()=>{
  fc.assert(fc.property(layoutArb,l=>checkLayout(layout(l,{freshStarts:true}))));
});
test('B-HIST-049 B-DOC-119 | OPEN DEFECT | for every layout of 1-5 notes over pages (two notes on one page, a note starting at the foot or middle of a page), there is one document per note with its own pages, service date and signature, and every page read lists every note on that page',{todo:'DEFECT-DOCS-11'},()=>{
  fc.assert(fc.property(layoutArb,l=>checkLayout(layout(l,{freshStarts:false}))),
    {examples:[[{notes:[{day:5,sig:5,body:[]},{day:7,sig:8,body:[]}],cover:false,cuts:[],split:false}]]});
});
test('B-HIST-049 pin | DEFECT-DOCS-11 current behaviour: notes that share a page are merged or credited with the wrong signature',()=>{
  const sig=(d,who)=>`Final - Electronically Signed: ${mdy(10,d)}; 09:00 AM Date/Time: ${who}`;
  const run=texts=>describePrintout(asPages(texts),PN,SHA).map(m=>[m.first_page,m.last_page,m.service_date,m.finalized_date,m.finalized_by]);
  // Two notes on one page: one document, the second note's date and signer are lost.
  assert.deepEqual(run([`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026\n${sig(8,'SIGNER TWO')}`]),[[1,1,'2026-10-05','2026-10-05','SIGNER ONE']]);
  // Second note's heading at the foot of page 1: still one document for both pages.
  assert.deepEqual(run([`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026`,`Service Type: Group\n${sig(8,'SIGNER TWO')}`]),[[1,2,'2026-10-05','2026-10-05','SIGNER ONE']]);
  // Second note starting mid-page 2: note 1 loses its own signature page; note 2 is credited with note 1's signer.
  const mid=[`Date of Service: 10/05/2026\nService Type: Individual`,`Heart Rate: 72\n${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026`,sig(8,'SIGNER TWO')];
  assert.deepEqual(run(mid),[[1,1,'2026-10-05',null,null],[2,3,'2026-10-07','2026-10-05','SIGNER ONE']]);
  // A page read of page 2 omits note 1 although its signature is on that page.
  assert.deepEqual(pagePrintoutMetadata({form:PN,pages:asPages(mid),pdf:{sha256:SHA}},{limit:1,offset:1}).documents.map(m=>m.service_date),['2026-10-07']);
  // Correct neighbour: the same notes each starting on a new page.
  assert.deepEqual(run([`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}`,`Date of Service: 10/07/2026\n${sig(8,'SIGNER TWO')}`]),[[1,1,'2026-10-05','2026-10-05','SIGNER ONE'],[2,2,'2026-10-07','2026-10-08','SIGNER TWO']]);
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-119 (signature part): a note is Final only from a complete, dated "Final - Electronically Signed" line,
// never from a generic electronic-signature heading; Draft only from a dated Draft line.
const SIG_LINES={final:'Final - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SYNTHETIC',generic:'Electronically Signed: 10/05/2026',
  finalUndated:'Final - Electronically Signed:',heading:'Electronic Signature',draft:'Draft - Electronically Signed: 10/05/2026; 09:00 AM',draftUndated:'Draft - Electronically Signed:',
  finalNoTime:'Final - Electronically Signed: 10/05/2026'};
test('B-DOC-119 | a note is marked Final exactly when its own span holds a dated final-signature line with its signer, Draft exactly when it holds only a dated draft-signature line, and has no status otherwise',()=>{
  fc.assert(fc.property(fc.array(fc.constantFrom(...Object.keys(SIG_LINES)),{maxLength:4}),fc.array(fc.constantFrom(...ORDINARY.filter(s=>!s.includes('\n'))),{maxLength:3}),(kinds,body)=>{
    const m=describePrintout([{page:1,text:['Date of Service: 10/05/2026',...body,...kinds.map(k=>SIG_LINES[k])].join('\n')}],PN,SHA)[0];
    const fin=kinds.includes('final'),draft=kinds.includes('draft');
    assert.equal(m.status,fin?'Final':draft?'Draft':null);
    assert.equal(m.finalized_date,fin?'2026-10-05':null);assert.equal(m.finalized_by,fin?'SYNTHETIC':null);assert.equal(m.finalized_time,fin?'09:00 AM':null);
  }),{examples:[[['generic'],[]],[['heading','finalUndated'],[]]]});
});
