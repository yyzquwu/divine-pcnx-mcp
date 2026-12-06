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
import {verifyPrintout,describePrintout,pagePrintoutMetadata,printoutDesignations,PRINTOUT_DESIGNATION_FORMS,PRINTOUT_DESIGNATION_FORMS_ALL,
  printoutServiceDates,PRINTOUT_DATE_FORMS,PRINTOUT_DATE_FORMS_ALL,printoutNoteField,PRINTOUT_NOTE_FIELD_RULES,PRINTOUT_NOTE_FIELD_RULES_ALL,
  printoutNoteStarts,PRINTOUT_NOTE_SPLIT_FORMS,printoutClippedHeadings} from './document-printout.mjs';
import {provider,ReportError} from './report.mjs';
import {canon,nameKey} from './documents.mjs';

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

// B-HIST-046 / DEFECT-DOCS-08 guard: the fix may only add refusals for another patient. Oracle = frozen copy of
// verifyPrintout as it was before the fix (base 7d0cf98, document-printout.mjs:16-24); over a wide domain of
// right-patient printouts the fixed function must give the same identity_ok and dates_ok.
function verifyPrintoutBefore(pages,v,identity){
  const text=pages.map(p=>p.text).join('\n'),rx=/Parameters Selected:\s*Patient:\s*([^\n]*?)\s*\((\d+)\),\s*Date Range:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/g,params=[...text.matchAll(rx)];
  const ids=[...text.matchAll(/Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/g)].map(m=>canon(m[1]));
  const providers=[...text.matchAll(/Provider:\s*([^\n]+)/g)].map(m=>m[1].trim());
  const identity_ok=params.length>0&&params.every(m=>canon(m[2])===identity.patid&&nameKey(m[1])===nameKey(identity.name))&&ids.length>0&&ids.every(p=>p===identity.patid)&&providers.length>0&&providers.every(s=>s===provider)&&text.includes(v.form.toUpperCase());
  const isoB=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
  const ranges_ok=params.length>0&&params.every(m=>isoB(m[3])===v.start_date&&isoB(m[4])===v.end_date);
  const field=v.form==='Progress Note Printout'?'Date of Service':'Medication Review Date',dates=[...text.matchAll(new RegExp(`${field}:\\s*(\\d{1,2}/\\d{1,2}/\\d{4})`,'g'))].map(m=>isoB(m[1]));
  return {identity_ok,dates_ok:ranges_ok&&dates.length>0&&dates.every(d=>d>=v.start_date&&d<=v.end_date)};
}
// The requested patient written in every form the fix recognises (and some it does not), any spelling and padding.
const SELF_FORMS=[(n,i)=>`${n} (${i})`,(n,i)=>`${n} (${i}) Episode 2`,(n,i)=>`${n} (${i}) - Group Note`,(n,i)=>`${n} (${i}) continued`,
  (n,i)=>`${i} / ${n}`,(n,i)=>`${n} - ${i}`,(n,i)=>`${n} — ${i}`,(n,i)=>`Patient: ${n} (${i})`,(n,i)=>`Client: ${n} (${i})`,(n,i)=>`MRN: ${i} ${n}`,
  (n,i)=>`MRN: ${n} (${i})`,(n,i)=>`${n} ID#: ${i}`,(n,i)=>`ID#: ${i} ${n}`,(n,i)=>`${n} MRN: ${i}`,(n,i)=>`Patient Name (PATID): ${n} (${i})`,
  (n,i)=>`Patient Name (PATID): ${i} ${n}`,(n,i)=>`Patient Name (PATID): ${n} ( ${i} )`,(n,i)=>`Patient Name (PATID): ${n} ${i}`,
  (n,i)=>`Patient Name (PATID): (${i}) ${n}`,(n,i)=>`Patient Name (PATID): ${i}`,(n,i)=>`${n} (${i}) DOB: 01/02/1980`];
// Staff written as PCNX (Netsmart) might print them: name and staff number, with or without credentials, on a
// labelled line, or alone on the line after a staff label (also across a blank line, a page break or a list).
const STAFF=['Provider Name: SMITH, ALEX (12345)','Provider Name: SMITH,ALEX (012345)','Provider Name:\nSMITH, ALEX (12345)',
  'Signed: SMITH, ALEX, LMFT (12345)','Signed\nSMITH, ALEX (12345)','Electronically Signed By: SMITH, ALEX (12345)','Electronically Signed:\nSMITH, ALEX (012345)',
  'Final - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SMITH, ALEX (12345)','Draft - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SMITH,ALEX (012345)',
  'Date/Time:\nSMITH, ALEX (12345)','Staff: SMITH, ALEX (12345)','Staff:\n12345 / SMITH, ALEX','Practitioner: SMITH, ALEX (12345)','Practitioner:\n\nSMITH, ALEX - 12345',
  'Counselor: SMITH, ALEX, ACSW (12345)','Counselor:\nSMITH, ALEX (12345)','Clinician:\nSMITH,ALEX (012345)\nJONES, PAT (023456)\nLEE, KIM - 034567',
  'Supervisor: JONES, PAT, LCSW (23456)','Supervisor:\nJONES, PAT, LCSW (23456)','Supervisor:\nJONES, PAT (23456)','Co-Signer: JONES, PAT (23456)','Co-Signer:\nJONES, PAT (23456)',
  'Entered By: SMITH, ALEX (12345)','Entered By:\nSMITH, ALEX (12345)','By: SMITH, ALEX (12345)','By:\nSMITH, ALEX (12345)','SMITH, ALEX, LMFT (12345)','SMITH, ALEX, LMFT - 12345',
  'Signature: SMITH, ALEX (12345) 10/05/2026'];
const GUARD_LINES=[...ORDINARY,...DATED_ORDINARY,...STAFF,
  'Weight: 182 lbs','O2 Sat: 98%','Pulse (bpm): 72','BP (sitting): 120/80',
  'Buprenorphine 8 mg (2) tablets daily','METHADONE HCL (100) MG DAILY','Naltrexone (380) mg IM monthly','Sertraline 50 mg, take (1) tablet',
  '(555) 010-0199','Call (555) 010-0123 ext (123)','Emergency Contact: ROE, JANE (555) 010-0177',
  'SPRINGFIELD, ST 90805','LOS ANGELES, CA 90044-1234','123 Main St, Apt 4','405 W Example Blvd, Ste A, Springfield, ST 90805',
  'Since 2019 (7 years)','(2024)','Employment history 2019 - 2024',
  'RELAPSE PREVENTION GROUP (12)','Group: ANGER MANAGEMENT (8 of 12)','Group Members Present: (9)','Relapse Prevention, Session (3)',
  'Goal 1 (2026): reduce use','Objective 2 (2026-10): attend groups','GOAL 2 (2026): MAINTAIN HOUSING',
  'Medi-Cal ID: 91234567A','County ID: 000123456','CIN: 98765432B','Insurance: EXAMPLE HEALTH PLAN (12345)','Policy #: 00012345',
  '2026-10-05','Oct 5, 2026','October 5, 2026','10/5/26','5-Oct-2026','10-05-2026','Page 2 of 3',
  // Shapes seen on real accepted printouts (orchestrator's counts-only replay, Dec 3): staff with a number on a
  // labelled line, with or without a comma, and free text shaped "words, words - number" and "Word (number)".
  'Reviewed By: SMITH,ALEX (012345)','Last Signed By: ALEX SMITH (12345)','Entered By: SMITH ALEX (12345)','Practitioner: SMITH,ALEX (012345)',
  'Practitioner: ALEX SMITH (12345)','Client discussed coping skills, triggers - 45','COPING SKILLS, TRIGGERS - 45','ANXIETY, DEPRESSION - 4512',
  'Session (12)','GROUP (12)','MEETINGS ATTENDED (1234)'];
const SELF_LINES=SELF_FORMS.flatMap(f=>RIGHT_NAMES.flatMap(n=>RIGHT_IDS.map(i=>f(n,i))));
// Real headings come in two layouts: "Patient Name (PATID):" / "DOB:" / "LAST,FIRST (digits)" on three lines, or
// "Patient Name (PATID): DOB: LAST,FIRST (digits) M/D/YYYY" on one line after the Provider line. Body entries (one
// printed field each; a staff label and its value stay together) follow the heading and fill continuation pages;
// half of them are the patient's own designation in some form.
const oneLine=t=>t.replace(/Patient Name \(PATID\):\nDOB:\n([^\n]*\(\d+\))/g,'Patient Name (PATID): DOB: $1 1/2/1980');
const guardPrintoutArb=fc.tuple(rightPrintoutArb([...GUARD_LINES,...GUARD_LINES.slice(0,SELF_LINES.length-GUARD_LINES.length),...SELF_LINES]),fc.array(fc.boolean(),{minLength:20,maxLength:20}))
  .map(([{form,texts},layout])=>({form,texts:texts.map((t,k)=>layout[k%20]?oneLine(t):t)}));
test('B-HIST-046 B-HIST-056 B-DOC-119 | guard: on right-patient printouts carrying vitals, doses, phone numbers, addresses, years, group counts, goals, staff names with staff numbers and credentials, insurance and county numbers, dates in any format and the patient\'s own designation in every form, identity_ok and dates_ok equal the pre-fix verifyPrintout',t=>{
  let accepted=0,total=0;
  fc.assert(fc.property(guardPrintoutArb,({form,texts})=>{
    const pages=asPages(texts),r=verifyPrintout(pages,REQ(form),ME),o=verifyPrintoutBefore(pages,REQ(form),ME);
    total++;if(o.identity_ok)accepted++;
    assert.deepEqual([r.identity_ok,r.dates_ok],[o.identity_ok,o.dates_ok],texts.join('\n---\n'));
  }),{examples:[[{form:PN,texts:[startPage({body:['Clinician:','SMITH,ALEX (012345)','JONES, PAT (023456)','Patient: DOE, JOHN (000999)','999 / DOE,JOHN']}),'Supervisor:\nJONES, PAT, LCSW (23456)']}]]});
  // The domain must mostly consist of accepted printouts, or the equality says little.
  assert.ok(accepted>=total*0.5,`${accepted} of ${total} accepted by the oracle`);
  t.diagnostic(`${accepted} of ${total} generated printouts accepted by the oracle`);
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-046 / DEFECT-DOCS-08: before Dec 3 2026 verifyPrintout read a patient only from "Parameters Selected" lines
// and from the first "(digits)" within 100 characters after each "Patient Name (PATID):" label, so any other
// designation of a patient was never read. Now printoutDesignations recognises labelled designations (tier 1) and
// whole lines that are only a designation (tier 2, never under a staff label), each form switchable through
// PRINTOUT_DESIGNATION_FORMS; "LAST, FIRST - number" is built but off by default (real free text has that shape).
const FOREIGN=[['ROE, JANE','000555'],['DOE, JANE','000555'],['ROE, JANE','000999'],['DOE, JOHN','000555'],['SMITH, ALEX','000777']];
// [form, forms that must be enabled for it to be refused: 'default', 'all' (needs line_name_dash_number), or null = not recognised]
const DESIGNATIONS=[[(n,i)=>`${n} (${i})`,'default'],[(n,i)=>`${n} (${i}) Episode 2`,'default'],[(n,i)=>`${n} (${i}) - Group Note`,'default'],
  [(n,i)=>`${n} (${i}) continued`,'default'],[(n,i)=>`${i} / ${n}`,'default'],[(n,i)=>`${n} ID#: ${i}`,'default'],[(n,i)=>`${n} - ${i}`,'all'],
  [(n,i)=>`${n} — ${i}`,'all'],[(n,i)=>`Patient: ${n} (${i})`,'default'],[(n,i)=>`Client: ${n} (${i})`,'default'],[(n,i)=>`MRN: ${i} ${n}`,'default'],
  [(n,i)=>`${n} (${i}) DOB: 02/03/1985`,null]];
const foreignArb=(where,forms)=>fc.record({who:fc.constantFrom(...FOREIGN),form:fc.constantFrom(...DESIGNATIONS.map((d,k)=>forms.includes(d[1])?k:-1).filter(k=>k>=0)),where:fc.constantFrom(...where),page:fc.nat(),line:fc.nat()});
function insertForeign(texts,{who:[n,i],form,where,page,line}){
  const d=DESIGNATIONS[form][0](n,i),out=[...texts];
  if(where==='new-page'){out.splice(1+page%out.length,0,`${d}\nNote Type: Group`);return out;}
  const k=page%out.length,ls=out[k].split('\n');
  if(where==='append')ls.push(d);else if(where==='prepend')ls.unshift(d);else ls.splice(1+line%ls.length,0,d);
  out[k]=ls.join('\n');return out;
}
const NOT_STAFF=ORDINARY.filter(l=>!/^Provider Name:/.test(l));
test('B-HIST-046 B-DOC-119 | TESTED, fixed Dec 3 2026 | a printout with another patient (other number, or the same number with another name) designated in a recognised form, on a page of its own or appended to any page, is never identity-verified (with "LAST, FIRST - number" when that form is enabled)',()=>{
  fc.assert(fc.property(rightPrintoutArb(NOT_STAFF),foreignArb(['new-page','append'],['default','all']),({form,texts},f)=>{
    const opts=DESIGNATIONS[f.form][1]==='all'?{forms:PRINTOUT_DESIGNATION_FORMS_ALL}:undefined;
    assert.equal(verifyPrintout(asPages(insertForeign(texts,f)),REQ(form),ME,opts).identity_ok,false);
  }),{examples:[[{form:PN,texts:[startPage()]},{who:FOREIGN[0],form:0,where:'new-page',page:0,line:0}]]});
});
test('B-HIST-046 B-DOC-119 | OPEN DEFECT (rest of DEFECT-DOCS-08) | a foreign designation is also refused right after a staff-label line (Provider:, Provider Name:, Supervisor:), in "LAST, FIRST - number" form with default settings, and as "NAME (number) DOB: date"; these stay unread on purpose (staff lines and real free text have the same shapes)',{todo:'DEFECT-DOCS-08'},()=>{
  fc.assert(fc.property(rightPrintoutArb(),foreignArb(['new-page','append','prepend','middle'],['default','all',null]),({form,texts},f)=>{
    assert.equal(verifyPrintout(asPages(insertForeign(texts,f)),REQ(form),ME).identity_ok,false);
  }),{examples:[[{form:PN,texts:[startPage()]},{who:FOREIGN[0],form:0,where:'new-page',page:0,line:0}]]});
});
test('B-HIST-046 pin | DEFECT-DOCS-08 behaviour since Dec 3 2026: which foreign-patient designations are refused, which are left unread, and which neighbours are refused',()=>{
  const page1=startPage(),run=(extra,opts)=>verifyPrintout(asPages([page1,extra+'\nDate of Service: 10/06/2026']),REQ(PN),ME,opts);
  const recorded=['ROE, JANE (000555)','ROE, JANE (000555) Episode 2','ROE, JANE (000555) - Group Note','000555 / ROE, JANE','ROE, JANE ID#: 000555',
    'ROE, JANE - 000555','Patient: ROE, JANE (000555)','Client: ROE, JANE (000555)','MRN: 000555 ROE, JANE','DOE, JOHN (000555)','ROE, JANE (000999)'];
  // Every form in the DOCS-08 record is refused, on a later page and appended to page 1, with every form enabled.
  for(const extra of recorded){
    assert.deepEqual([extra,run(extra,{forms:PRINTOUT_DESIGNATION_FORMS_ALL}).identity_ok,run(extra).dates_ok],[extra,false,true]);
    assert.deepEqual([extra,verifyPrintout(asPages([page1+'\n'+extra]),REQ(PN),ME,{forms:PRINTOUT_DESIGNATION_FORMS_ALL}).identity_ok],[extra,false]);
  }
  // With the default forms, all but "LAST, FIRST - number" (off by default) are refused.
  for(const extra of recorded)assert.deepEqual([extra,run(extra).identity_ok],[extra,extra==='ROE, JANE - 000555']);
  assert.equal(verifyPrintout(asPages([page1+'\nROE, JANE (000555)']),REQ(PN),ME).identity_ok,false);
  // Each form can be switched off on its own: without line_name_parens the bare "NAME (number)" line is unread again.
  assert.equal(run('ROE, JANE (000555)',{forms:PRINTOUT_DESIGNATION_FORMS.filter(f=>f!=='line_name_parens')}).identity_ok,true);
  assert.equal(run('Patient: ROE, JANE (000555)',{forms:PRINTOUT_DESIGNATION_FORMS.filter(f=>f!=='line_name_parens')}).identity_ok,false);
  // Left unread on purpose: a name and number under a staff label (also after a blank line or a list of names), on
  // a line with other text, a lowercase name, or fewer than 4 digits on an unlabelled line.
  for(const extra of ['Supervisor:\nROE, JANE (000555)','Provider Name:\n\nROE, JANE (000555)','Clinician:\nSMITH, ALEX (012345)\nROE, JANE (000555)',
    'Signed By: ROE, JANE (000555)','ROE, JANE (000555) DOB: 02/03/1985','Roe, Jane (000555)','ROE, JANE (555)','Seen with ROE, JANE (000555)'])
    assert.deepEqual([extra,run(extra).identity_ok],[extra,true]);
  // The record's correctly refused neighbours stay refused.
  for(const extra of ['Patient Name (PATID): ROE, JANE (000555)','Patient Name (PATID):\nDOB:\nROE, JANE (000555)','Patient Name (PATID): DOE, JOHN (000555)',
    params('ROE, JANE','000555'),params('DOE, JOHN','000555'),params('ROE, JANE','000999')])
    assert.deepEqual([extra,run(extra).identity_ok],[extra,false]);
  // Observed false holds on the base (right patient refused; safe direction), unchanged by the fix:
  // a "(digits)" between the heading label and the patient number, and any other "...Provider:" line.
  assert.equal(verifyPrintout(asPages([page1.replace('DOB:','Phone: (555) 010-0199')]),REQ(PN),ME).identity_ok,false);
  assert.equal(verifyPrintout(asPages([page1+'\nReferring Provider: Fictional Clinic']),REQ(PN),ME).identity_ok,false);
  // printoutDesignations reports forms, tiers, numbers and names; verifyPrintout adds counts only.
  assert.deepEqual(printoutDesignations('Patient Name (PATID): DOB: DOE,JOHN (000999) 1/2/1980\nMRN: 000555 ROE, JANE\nROE, JANE (000555) Episode 2\nSupervisor:\nSMITH, ALEX (12345)'),
    [{form:'patid_label_name',tier:1,patid:'000999',name:'DOE,JOHN'},{form:'mrn_label',tier:1,patid:'000555',name:'ROE, JANE'},{form:'line_name_parens',tier:2,patid:'000555',name:'ROE, JANE'}]);
  assert.deepEqual(run('ROE, JANE (000555)').designation_counts,{labelled:0,unlabelled:2,labels_without_number:0,other_patient:1});
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-047 / DEFECT-DOCS-09: before Dec 3 2026 only the exact-case label "Date of Service:" (or "Medication Review
// Date:") followed by M/D/YYYY was read, so the same label in another case or spacing, or with an ISO or dashed date,
// was ignored. printoutServiceDates now also reads those forms (each switchable through PRINTOUT_DATE_FORMS) where a
// label is printed: at the start of a line or after another field on the line. "Service Date:" and an all-lowercase
// label are built but off by default (free text and wrapped sentences can start a line the same way).
const labelVariants=field=>[field.toUpperCase(),field.toLowerCase(),field.replace(/\b[a-z]/g,c=>c.toUpperCase()),field+' ',field.replace(/ /g,'  ')];
const outOfRange=fc.constantFrom([9,30,2026],[11,1,2026],[3,1,2025],[10,1,2027],[1,15,2026]);
test('B-HIST-047 B-DOC-119 | TESTED, fixed Dec 3 2026 | a service date printed under the service-date label in any letter case or spacing and outside the requested range makes dates_ok false (an all-lowercase label when that form is enabled)',()=>{
  fc.assert(fc.property(rightPrintoutArb(),fc.nat(),outOfRange,fc.boolean(),({form,texts},k,[m,d,y],newPage)=>{
    const vs=labelVariants(FIELD[form]),label=vs[k%vs.length],line=`${label}: ${mdy(m,d,y)}`,out=[...texts];
    if(newPage)out.push(line);else out[k%out.length]+='\n'+line;
    const opts=/^[a-z]/.test(label)?{dateForms:PRINTOUT_DATE_FORMS_ALL}:undefined;
    assert.equal(verifyPrintout(asPages(out),REQ(form),ME,opts).dates_ok,false);
  }),{examples:[[{form:PN,texts:[startPage()]},0,[3,1,2025],true]]});
});
test('B-HIST-047 B-DOC-119 | OPEN DEFECT (rest of DEFECT-DOCS-09) | with default settings, an out-of-range date under "Service Date:" or under an all-lowercase label at the start of a line is also refused; both forms stay off on purpose (a plan line or a wrapped sentence can start a line the same way)',{todo:'DEFECT-DOCS-09'},()=>{
  fc.assert(fc.property(rightPrintoutArb().filter(p=>p.form===PN),fc.constantFrom('Service Date','SERVICE DATE','date of service'),outOfRange,({texts},label,[m,d,y])=>{
    assert.equal(verifyPrintout(asPages([...texts,`${label}: ${mdy(m,d,y)}`]),REQ(PN),ME).dates_ok,false);
  }),{examples:[[{form:PN,texts:[startPage()]},'Service Date',[9,30,2026]]]});
});
test('B-HIST-047 B-DOC-119 | guard: ordinary dated lines (birth date, admission, next appointment, signature dates, a narrative last date of service) and in-range service dates under any label case never make a right-range printout fail its date check',()=>{
  fc.assert(fc.property(rightPrintoutArb([...ORDINARY,...DATED_ORDINARY]),fc.array(fc.tuple(fc.nat(),fc.integer({min:1,max:31}),fc.nat()),{maxLength:3}),({form,texts},extra)=>{
    const out=[...texts],vs=labelVariants(FIELD[form]);
    for(const [k,d,p] of extra)out[p%out.length]+=`\n${vs[k%vs.length]}: ${mdy(10,d)}`;
    const r=verifyPrintout(asPages(out),REQ(form),ME);
    assert.equal(r.dates_ok,true);assert.equal(r.identity_ok,true);
  }));
});
// B-HIST-047 / DEFECT-DOCS-09 guard: the fix may only add refusals for a service date outside the range. Oracle =
// verifyPrintout as it was at a114eba (after the DOCS-03/08 patient check), frozen here verbatim apart from dropping
// "export"; canon, nameKey and provider are the imported ones. identity_ok, dates_ok and document_dates must equal it.
const verifyPrintoutA114=(()=>{
const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
const PRINTOUT_DESIGNATION_FORMS=Object.freeze([
 'patid_label_number',        // every "Patient Name (PATID):" label must yield a chart number (else review)
 'patid_label_name',          // Patient Name (PATID): [DOB: [date]] NAME (digits) -> that name is compared too
 'patid_label_spaced',        // Patient Name (PATID): NAME ( digits )
 'patid_label_number_first',  // Patient Name (PATID): digits [NAME]   /   (digits) NAME
 'patid_label_bare_number',   // Patient Name (PATID): NAME digits
 'patient_label','client_label','mrn_label','id_label', // Patient: / Client: / MRN: / ID#: with LAST, FIRST and a number
 'line_name_parens',          // LAST, FIRST (digits) [Episode N | - Group Note | continued]
 'line_number_slash_name',    // digits / LAST, FIRST
 // 'line_name_dash_number',  // LAST, FIRST - digits: OFF; real accepted printouts carry free text of this shape
]);
const NAME_ANY=String.raw`[A-Za-z](?:[A-Za-z .,'-]*[A-Za-z.])?`;
const NAME_UC=String.raw`[A-Z][A-Z.'-]*(?:[ \t][A-Z][A-Z.'-]*){0,2}[ \t]*,[ \t]*[A-Z][A-Z.'-]*(?:[ \t][A-Z][A-Z.'-]*){0,2}`;
const SUFFIX=String.raw`(?:[ \t]+(?:Episode[ \t]+\d{1,3}|[-–—][ \t]*Group[ \t]+Note|\(?continued\)?))?`;
const DASH='[-–—]';
const rxs=(...a)=>a.map(s=>new RegExp(s));
const PATID_FORMS={
 patid_label_name:rxs(String.raw`^(?:DOB:[ \t]*(?:\d{1,2}/\d{1,2}/\d{4}[ \t]*)?)?(${NAME_ANY})[ \t]*\((\d+)\)`),
 patid_label_spaced:rxs(String.raw`^(?:(${NAME_ANY})[ \t]*)?\((?:[ \t]+(\d+)[ \t]*|(\d+)[ \t]+)\)`),
 patid_label_number_first:rxs(String.raw`^\(?[ \t]*(\d+)[ \t]*\)?(?:[ \t]*(?:[/#]|${DASH})?[ \t]*(${NAME_ANY}))?$`),
 patid_label_bare_number:rxs(String.raw`^(${NAME_ANY})[ \t]*(?:#|${DASH})?[ \t]*(\d{3,})$`)};
const PATID_LABEL=/Patient Name \(PATID\):/g;
function patidLabelNumbers(text,on){
 const at=[...text.matchAll(PATID_LABEL)].map(m=>m.index);
 return at.map((i,k)=>{const win=text.slice(i,at[k+1]??text.length),p=win.match(/^Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/);
  if(p)return p[1];const rest=win.split('\n')[0].slice('Patient Name (PATID):'.length).trim();
  return rest&&Object.entries(PATID_FORMS).filter(([f])=>on.has(f)).map(([,[rx]])=>rest.match(rx)?.slice(1).find(x=>/^\d+$/.test(x??''))).find(Boolean)||null;});
}
const labelForms=label=>[[new RegExp(String.raw`^${label}[ \t]*(${NAME_UC})[ \t]*\([ \t]*(\d{3,})[ \t]*\)${SUFFIX}$`),1,2],
 [new RegExp(String.raw`^${label}[ \t]*(\d{3,})[ \t]*(?:/|${DASH})?[ \t]*(${NAME_UC})$`),2,1],
 [new RegExp(String.raw`^${label}[ \t]*(${NAME_UC})[ \t]*(?:${DASH})?[ \t]*(\d{3,})$`),1,2],
 [new RegExp(String.raw`^(${NAME_UC})[ \t]+${label}[ \t]*(\d{3,})$`),1,2]];
const LABEL_FORMS={patient_label:labelForms('Patient:'),client_label:labelForms('Client:'),mrn_label:labelForms('MRN:'),id_label:labelForms('ID#:')};
const LINE_FORMS={line_name_parens:[new RegExp(String.raw`^(${NAME_UC})[ \t]*\([ \t]*(\d{4,})[ \t]*\)${SUFFIX}$`),1,2],
 line_number_slash_name:[new RegExp(String.raw`^(\d{4,})[ \t]*/[ \t]*(${NAME_UC})$`),2,1],
 line_name_dash_number:[new RegExp(String.raw`^(${NAME_UC})[ \t]*${DASH}[ \t]*(\d{4,})$`),1,2]};
const STAFF_LABEL=/provider|signed|signature|staff|practitioner|counsel(?:or|er)|clinician|supervisor|co-?sign|entered|reviewed|approved|completed by|author|therapist|facilitator|physician|prescriber|nurse|case manager|witness|\bby\s*:|date\/time\s*:/i;
function printoutDesignations(text,enabled=PRINTOUT_DESIGNATION_FORMS){
 const on=new Set(enabled),out=[],lines=String(text??'').split('\n').map(s=>s.trim());
 let staff=false;
 for(const line of lines){
  if(!line)continue;
  let hit=null;
  const label=line.match(/^Patient Name \(PATID\):[ \t]*(.*)$/);
  if(label){const rest=label[1].trim();
   for(const [form,[rx]] of Object.entries(PATID_FORMS)){if(!on.has(form)||!rest)continue;const m=rest.match(rx);if(!m)continue;
    const g=m.slice(1).filter(x=>x!==undefined),num=g.find(x=>/^\d+$/.test(x)),name=g.find(x=>!/^\d+$/.test(x))?.trim()??null;
    if(num){hit={form,tier:1,patid:num,name};break;}}
  }else{
   for(const [form,list] of Object.entries(LABEL_FORMS))if(!hit&&on.has(form))for(const [rx,ni,di] of list){const m=line.match(rx);if(m){hit={form,tier:1,patid:m[di],name:m[ni].trim()};break;}}
   if(!hit&&!staff)for(const [form,[rx,ni,di]] of Object.entries(LINE_FORMS)){if(!on.has(form))continue;const m=line.match(rx);
    if(m){hit={form,tier:2,patid:m[di],name:m[ni].trim()};break;}}
  }
  if(hit)out.push(hit);
  staff=STAFF_LABEL.test(line)||staff&&!line.includes(':');
 }
 return out;
}
function verifyPrintout(pages,v,identity,{forms=PRINTOUT_DESIGNATION_FORMS}={}){
 const text=pages.map(p=>p.text).join('\n'),rx=/Parameters Selected:\s*Patient:\s*([^\n]*?)\s*\((\d+)\),\s*Date Range:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/g,params=[...text.matchAll(rx)];
 const ids=[...text.matchAll(/Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/g)].map(m=>canon(m[1]));
 const providers=[...text.matchAll(/Provider:\s*([^\n]+)/g)].map(m=>m[1].trim());
 const on=new Set(forms),found=printoutDesignations(text,forms),labelIds=on.has('patid_label_number')?patidLabelNumbers(text,on):[];
 const other=d=>canon(d.patid)!==identity.patid||d.name!==null&&nameKey(d.name)!==nameKey(identity.name);
 const before=params.length>0&&params.every(m=>canon(m[2])===identity.patid&&nameKey(m[1])===nameKey(identity.name))&&ids.length>0&&ids.every(p=>p===identity.patid)&&providers.length>0&&providers.every(s=>s===provider)&&text.includes(v.form.toUpperCase());
 const unnumbered=labelIds.filter(x=>x===null).length,mismatched=before?found.filter(other).length+labelIds.filter(x=>x!==null&&canon(x)!==identity.patid).length:null;
 const identity_ok=before&&unnumbered===0&&mismatched===0;
 const ranges_ok=params.length>0&&params.every(m=>iso(m[3])===v.start_date&&iso(m[4])===v.end_date);
 const field=v.form==='Progress Note Printout'?'Date of Service':'Medication Review Date',dates=[...text.matchAll(new RegExp(`${field}:\\s*(\\d{1,2}/\\d{1,2}/\\d{4})`,'g'))].map(m=>iso(m[1]));
 return {identity_ok,dates_ok:ranges_ok&&dates.length>0&&dates.every(d=>d>=v.start_date&&d<=v.end_date),date_field:field,document_dates:[...new Set(dates)],parameters_verified:ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text),designation_counts:{labelled:found.filter(d=>d.tier===1).length,unlabelled:found.filter(d=>d.tier===2).length,labels_without_number:unnumbered,other_patient:mismatched}};
}
return verifyPrintout;
})();
// Every way the fix may read a service-date label (any case, spacing inside the label and before the colon, tabs,
// "Service Date" on progress notes), every date format it may read, and every place a label is printed: at the
// start of a line, after another field on the same line (two spaces, a tab or "|"; capitalised labels only), or
// with the date alone on the next line.
const LABEL_WAYS=form=>[FIELD[form],...labelVariants(FIELD[form]),FIELD[form].replace(/ /g,'\t'),FIELD[form].toUpperCase().replace(/ /g,'  ')+' ',
  ...(form===PN?['Service Date','SERVICE DATE','service date','Service  Date ']:[])];
const DATE_WAYS=[(m,d,y)=>mdy(m,d,y),(m,d,y)=>`${m}/${d}/${y}`,(m,d,y)=>iso(m,d,y),(m,d,y)=>`${two(m)}-${two(d)}-${y}`,(m,d,y)=>`${m}-${d}-${y}`];
const PLACES=[(l,d)=>`${l}: ${d}`,(l,d)=>`Program: Alpha Outpatient  ${l}: ${d}`,(l,d)=>`Note Type: Individual\t${l}: ${d}`,(l,d)=>`Service Type: Counseling | ${l}: ${d}`,
  (l,d)=>`Status: Final|${l}:${d}`,(l,d)=>`${l}:\n${d}`,(l,d)=>`  ${l}:\t${d}  Service Start Time: 10:00 AM`];
const MID_LINE=new Set([1,2,3,4]);
// The in-range service date written in every one of those ways, for both printout forms.
const IN_RANGE_WAYS=[PN,MED].flatMap(form=>LABEL_WAYS(form).flatMap((l,a)=>DATE_WAYS.flatMap((f,b)=>PLACES.map((p,c)=>p(l,f(10,1+(a*7+b*5+c*3)%31))))));
// Dates in free text and other fields, in every format the fix reads, many outside the range: future appointments,
// narrative last service dates, signature and birth dates, medication starts, fills and reviews, authorization ranges.
const FREE_DATED=['Next Appointment: 11/15/2026','Next Appointment: 2026-11-15','Next appointment 11-15-2026','Next Appointment:\t12/01/2026',
  'Next Service Date: 12/20/2026','Next service date: 2026-12-20','Last service date: 09/15/2026','LAST SERVICE DATE: 09-15-2026','Last Service Date: 2026-09-15',
  "Client's last date of service was 09/15/2026.","Client's last date of service: 09/15/2026.",'Prior DATE OF SERVICE: 2026-09-15','previous date of service: 9-15-2026',
  'Plan: next date of service: 11/15/2026','Comments: Service Date: 12/20/2026 was rescheduled','Follow-up: next service date 2026-12-20',
  "Note: client's last  date of service: 09/15/2026",'Plan: missed group; DATE OF SERVICE: 2026-09-15 rescheduled','Plan: missed group; Date of service: 09-15-2026',
  'Client missed group  DATE OF SERVICE: 2026-09-15 was rescheduled','Client called back  Service Date: 12/20/2026 confirmed',
  'Client will return on 11/15/2026 for the next date of service.','DATE OF SERVICE NOTE: see 09/15/2026','Next medication review date: 2026-12-01',
  'Last seen 09/15/2026','Last seen 2026-09-15','Last seen 9-15-2026','Signed 2026-09-30','Signed 09-30-2026','Date of Birth: 01/02/1980',
  'DOB: 1980-01-02','DOB: 01-02-1980','Admission Date: 2025-01-02','Discharge Date: 12-31-2026','Intake Date: 2025-01-02','Court date 2026-12-15','Probation ends 03-01-2027',
  'Sertraline 50 mg daily, Start Date: 09/01/2026','Start Date: 2026-09-01','Medication Start Date: 09-01-2026','Buprenorphine 8 mg started 2026-08-15',
  'Rx Date: 08/15/2026','Last Fill Date: 2026-09-28','Review Date: 09/30/2026','Prescribed 08-15-2026 by SMITH, ALEX',
  'Authorization: 09/01/2026 - 11/30/2026','Auth Period: 2026-09-01 to 2026-11-30','Authorized 09-01-2026 through 11-30-2026','Authorization Dates: 9/1/2026-11/30/2026',
  'Program: Alpha Outpatient  Next Appointment: 11/15/2026','Program: Alpha Outpatient  Admission Date: 2025-01-02','Phone: (555) 010-0199  Next Appointment: 2026-11-15'];
// A label the fix may recognise but whose date it cannot parse: ignored, as before.
const UNPARSED=['DATE OF SERVICE: pending','date of service: N/A','Service Date: see attached','DATE OF SERVICE: 13/45/2026','Date Of Service: 2026-13-01',
  'Date of Service: 2026-13-01','DATE OF SERVICE: 10/05/20261','DATE OF SERVICE: 0/12/2026','MEDICATION REVIEW DATE: not done','Medication Review Date: 2026-00-10'];
// Free text that the two forms left off by default would misread: a plan line starting "Service Date:" and a
// sentence wrapped before "date of service:". Compared with the default forms only.
const OFF_FORM_HAZARDS=["Client's last\ndate of service: 09/15/2026.",'The next\nservice date: 2026-12-20 was set.','Service Date: 12/20/2026 (next group)','service date: 12/20/2026'];
const DATE_GUARD_LINES=[...ORDINARY,...DATED_ORDINARY,...STAFF,...FREE_DATED,...UNPARSED,...FREE_DATED,...DATED_ORDINARY];
test('B-HIST-047 B-DOC-119 | guard: on right-patient, right-range printouts carrying dates in free text and other fields in every format (birth, admission, signature, next appointment, a narrative last or next date of service, medication starts, authorization ranges), unparseable service-date labels and the in-range date under every label variant, identity_ok, dates_ok and document_dates equal the a114eba verifyPrintout, with the default forms and (without the off-form hazards) with every date form',t=>{
  const lines=[...DATE_GUARD_LINES,...DATE_GUARD_LINES,...IN_RANGE_WAYS,...OFF_FORM_HAZARDS];
  let accepted=0,total=0,allChecked=0;
  fc.assert(fc.property(rightPrintoutArb(lines),({form,texts})=>{
    const pages=asPages(texts),o=verifyPrintoutA114(pages,REQ(form),ME),hazard=texts.some(x=>OFF_FORM_HAZARDS.some(h=>x.includes(h)));
    total++;if(o.identity_ok&&o.dates_ok)accepted++;if(!hazard)allChecked++;
    for(const opts of hazard?[undefined]:[undefined,{dateForms:PRINTOUT_DATE_FORMS_ALL}]){
      const r=verifyPrintout(pages,REQ(form),ME,opts);
      assert.deepEqual([r.identity_ok,r.dates_ok,r.document_dates,r.date_field],[o.identity_ok,o.dates_ok,o.document_dates,o.date_field],texts.join('\n---\n'));
    }
  }),{examples:[[{form:PN,texts:[startPage({body:['DATE OF SERVICE: 2026-10-05','Next Service Date: 12/20/2026',"Client's last date of service: 09/15/2026."]}),'Last seen 9-15-2026\nDATE OF SERVICE: pending']}]]});
  assert.ok(accepted>=total*0.5,`${accepted} of ${total} accepted by the oracle`);
  t.diagnostic(`${accepted} of ${total} generated printouts accepted by the oracle; ${allChecked} also compared with every date form`);
});
test('B-HIST-047 B-DOC-119 | TESTED, fixed Dec 3 2026 | an out-of-range service date written in any recognised form (the label in any case or spacing, "Service Date:" and an all-lowercase label when enabled; M/D/YYYY, ISO or dashed) and printed where a label is printed (start of a line, after another field on the line, the date alone on the next line), on its own page or appended to any page, makes dates_ok false',()=>{
  fc.assert(fc.property(rightPrintoutArb(DATE_GUARD_LINES),fc.nat(),fc.nat(),fc.nat(),outOfRange,fc.boolean(),({form,texts},a,b,c,[m,d,y],newPage)=>{
    const ls=LABEL_WAYS(form),label=ls[a%ls.length],lower=/^[a-z]/.test(label),place=lower&&MID_LINE.has(c%PLACES.length)?0:c%PLACES.length;
    const line=PLACES[place](label,DATE_WAYS[b%DATE_WAYS.length](m,d,y)),out=[...texts];
    if(newPage)out.push(line);else out[a%out.length]+='\n'+line;
    assert.equal(verifyPrintout(asPages(out),REQ(form),ME,{dateForms:PRINTOUT_DATE_FORMS_ALL}).dates_ok,false,line);
    if(!lower&&!/^service/i.test(label))assert.equal(verifyPrintout(asPages(out),REQ(form),ME).dates_ok,false,line);
  }),{examples:[[{form:PN,texts:[startPage()]},0,2,1,[9,30,2026],false]]});
});
test('B-HIST-047 pin | DEFECT-DOCS-09 behaviour since Dec 3 2026: which out-of-range service-date lines are refused, which are left unread, and what printoutServiceDates reports',()=>{
  const run=(form,line,opts)=>verifyPrintout(asPages([startPage({form}),line]),REQ(form),ME,opts).dates_ok,ALL={dateForms:PRINTOUT_DATE_FORMS_ALL};
  // The record's wrongly accepted lines are now refused (dates_ok false), except "Service Date:" and the all-lowercase
  // label, which are built but off by default; with every date form enabled they are refused too.
  for(const line of ['DATE OF SERVICE: 09/30/2026','date of service: 09/30/2026','Date Of Service: 09/30/2026','Date of Service : 09/30/2026',
    'Date of  Service: 09/30/2026','Service Date: 09/30/2026','Date of Service: 2026-09-30','Date of Service: 09-30-2026'])
    assert.deepEqual([line,run(PN,line),run(PN,line,ALL)],[line,['Service Date: 09/30/2026','date of service: 09/30/2026'].includes(line),false]);
  assert.equal(run(MED,'MEDICATION REVIEW DATE: 09/30/2026'),false);
  // Correctly refused neighbours stay refused: the exact label with M/D/YYYY, also across a line break and with
  // one-digit parts.
  for(const line of ['Date of Service: 09/30/2026','Date of Service:\n09/30/2026','Date of Service: 9/30/2026','Date of Service: 11/01/2026'])
    assert.deepEqual([line,run(PN,line)],[line,false]);
  assert.equal(run(MED,'Medication Review Date: 09/30/2026'),false);
  // Unchanged: a printout needs a date read by the original rule; an in-range date in an added form does not count.
  assert.equal(verifyPrintout(asPages(['PROGRESS NOTE PRINTOUT\n'+params()+`\nProvider: ${provider}\nPatient Name (PATID): DOE, JOHN (000999)\nDATE OF SERVICE: 10/05/2026`]),REQ(PN),ME).dates_ok,false);
  // Left unread on purpose, even with every form enabled: a label inside a sentence or after a word, a label after a
  // field with a single space or "; ", a lowercase label after a field, a next-line date followed by other text, an
  // unreadable date.
  for(const line of ['Next Service Date: 12/20/2026','Last service date: 09/15/2026',"Client's last date of service: 09/15/2026.",'Plan: next date of service: 11/15/2026',
    'Program: Alpha Outpatient DATE OF SERVICE: 2026-09-30','Comments: Service Date: 12/20/2026','Plan: missed group; DATE OF SERVICE: 2026-09-15',
    "Note: client's last  date of service: 09/15/2026",'Program: Alpha Outpatient  date of service: 2026-09-30','Client missed group  DATE OF SERVICE: 2026-09-15','DATE OF SERVICE:\n09/30/2026 per client',
    'DATE OF SERVICE: 13/45/2026','DATE OF SERVICE: pending','Date of Service: 2026-13-01'])
    assert.deepEqual([line,run(PN,line,ALL)],[line,true]);
  // Why "Service Date:" and the all-lowercase label are off by default: a plan line, or a sentence wrapped before the
  // label, starts a line exactly as the note's own label would.
  for(const line of ['Service Date: 12/20/2026',"Client's last\ndate of service: 09/15/2026."])
    assert.deepEqual([line,run(PN,line),run(PN,line,ALL)],[line,true,false]);
  // Each form can be switched off on its own.
  for(const [line,f] of [['DATE OF SERVICE: 09/30/2026','label_any_case'],['Date of  Service: 09/30/2026','label_spacing'],['Date of Service: 2026-09-30','iso_date'],
    ['Date of Service: 09-30-2026','dashed_date'],['date of service: 09/30/2026','label_lowercase'],['Service Date: 09/30/2026','service_date_label']])
    assert.deepEqual([line,run(PN,line,{dateForms:PRINTOUT_DATE_FORMS_ALL.filter(x=>x!==f)})],[line,true]);
  // printoutServiceDates reports each recognised label in text order; verifyPrintout keeps document_dates to the
  // original rule's dates and adds counts only.
  assert.deepEqual(printoutServiceDates('Date of Service: 10/05/2026\nDATE OF SERVICE:\n2026-09-30\nService Date: 9-30-2026\ndate of service: pending\nProgram: X  Date of  Service: 10/06/2026',PN,PRINTOUT_DATE_FORMS_ALL),
    [{form:'exact',iso:'2026-10-05'},{form:'label_any_case+iso_date',iso:'2026-09-30'},{form:'service_date_label+dashed_date',iso:'2026-09-30'},{form:'label_any_case+label_lowercase',iso:null},{form:'label_spacing',iso:'2026-10-06'}]);
  const r=verifyPrintout(asPages([startPage(),'DATE OF SERVICE: 2026-10-07\nDate of Service: 2026-09-30\nDATE OF SERVICE: n/a']),REQ(PN),ME);
  assert.deepEqual([r.dates_ok,r.document_dates,r.service_date_counts],[false,['2026-10-05'],{added_forms:2,added_out_of_range:1,unread:1}]);
  // A long run of spaces or separators costs linear time (an earlier draft took about 96 s on the first line).
  const t0=performance.now();
  for(const text of ['Note:'+' '.repeat(200000),'a:  b  '.repeat(30000),'Field: '+'x | '.repeat(50000),'Note:'+'\t'.repeat(200000)+'x'])printoutServiceDates(text,PN,PRINTOUT_DATE_FORMS_ALL);
  assert.ok(performance.now()-t0<3000,`${Math.round(performance.now()-t0)} ms`);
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
test('B-HIST-048 B-DOC-119 | TESTED, fixed Dec 3 2026 | every note field equals the reference reader: a blank field is null (never the next label line or the signature line) and the label is read in its exact case or all in capitals',()=>{
  fc.assert(fc.property(noteFieldsArb(['same','next','blank'],['exact','upper']),note=>{
    const lines=noteLines(note),m=describeOne(lines);
    for(const [key,label] of FIELDS)assert.equal(m[key],reference(lines,label),key);
  }));
});
test('B-HIST-048 B-DOC-119 | OPEN DEFECT (rest of DEFECT-DOCS-10) | a label printed all in lowercase ("note type:") is read; label_lowercase is built but off, because a wrapped sentence can start a line with "program:"',{todo:'DEFECT-DOCS-10'},()=>{
  fc.assert(fc.property(noteFieldsArb(['same','next','blank'],['exact','upper','lower']),note=>{
    const lines=noteLines(note),m=describeOne(lines);
    for(const [key,label] of FIELDS)assert.equal(m[key],reference(lines,label),key);
  }));
});
test('B-HIST-048 pin | DEFECT-DOCS-10 behaviour since Dec 3 2026: which field layouts are read, which are now null, and what is left',()=>{
  const one=(text,o)=>describePrintout([{page:1,text:'Date of Service: 10/05/2026\n'+text}],PN,SHA,o)[0];
  // Formerly misread, now right.
  assert.equal(one('Note Type:\nService Type: Counseling').note_type,null);
  assert.equal(one('Provider Name:\nFinal - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SYNTHETIC').provider_name,null);
  assert.equal(one('NOTE TYPE: Individual').note_type,'Individual');
  assert.equal(one('Note type: Individual').note_type,'Individual');
  assert.equal(one('Prior Program: Beta Outpatient\nProgram: Alpha Outpatient').site,'Alpha Outpatient'); // whole label only
  // A note with only the longer label falls back to the original reading (original_fallback): today's value.
  assert.equal(one('Prior Program: Beta Outpatient').site,'Beta Outpatient');
  assert.equal(one('Prior Program: Beta Outpatient',{fieldRules:PRINTOUT_NOTE_FIELD_RULES.filter(r=>r!=='original_fallback')}).site,null);
  // The two-column layout measured in 61 saved notes: Service Type after another field and a single space is a whole
  // label (label_after_field); the note type runs into the next column's unknown label, as before (still open).
  const cols=one('Session Format: In Person Group Service Type: Counseling\nNote Type: Individual Counseling Session Note Contact Type: Face To Face');
  assert.equal(cols.service_type,'Counseling');assert.equal(cols.note_type,'Individual Counseling Session Note Contact Type: Face To Face');
  assert.equal(one('Session Format: In Person Group Service Type: Counseling',{fieldRules:PRINTOUT_NOTE_FIELD_RULES.filter(r=>r!=='label_after_field'&&r!=='original_fallback')}).service_type,null);
  // The column after another field is preferred to a longer label earlier in the note; without it, the fallback
  // would read the longer label first.
  assert.equal(one('Prior Service Type: Assessment\nSession Format: In Person Group Service Type: Counseling').service_type,'Counseling');
  assert.equal(one('Prior Service Type: Assessment\nSession Format: In Person Group Service Type: Counseling',{fieldRules:PRINTOUT_NOTE_FIELD_RULES.filter(r=>r!=='label_after_field')}).service_type,'Assessment');
  // Text before the label without a colon is not another field: a single space after it is still a longer label.
  assert.equal(one('Prior Program: Beta\nClient Program: Gamma\nProgram: Alpha').site,'Alpha');
  // A blank field followed on its line by a known label (not seen in saved printouts): no value.
  for(const sep of [' ','  ','\t']){const m=one(`Note Type:${sep}Service Type: Counseling`);assert.equal(m.note_type,null);assert.equal(m.service_type,'Counseling');}
  // The exact label is preferred: another case is looked for only when the note has no exact label.
  assert.equal(one('NOTE TYPE: Group\nNote Type: Individual').note_type,'Individual');
  // A label after another field's value on the same line still counts after a tab, two spaces or "|"; the earlier
  // field's value is not cut at it (not recorded as a defect; unchanged).
  assert.equal(one('Note Type: Individual    Service Type: Counseling').service_type,'Counseling');
  assert.equal(one('Note Type: Individual    Service Type: Counseling').note_type,'Individual    Service Type: Counseling');
  assert.equal(one('Site | Program: Alpha Outpatient').site,'Alpha Outpatient');
  // Left as it was (rest of DEFECT-DOCS-10): an all-lowercase label is not read with default settings.
  assert.equal(one('note type: Individual').note_type,null);
  assert.equal(one('note type: Individual',{fieldRules:PRINTOUT_NOTE_FIELD_RULES_ALL}).note_type,'Individual');
  // Correctly read, unchanged.
  assert.equal(one('Note Type: Individual').note_type,'Individual');
  assert.equal(one('Note Type:\nIndividual').note_type,'Individual');
  assert.equal(one('Note Type:\n\n  Individual').note_type,'Individual');
  assert.equal(one('Note Type:').note_type,null);
  assert.equal(one('Service Start Time: 10:00 AM').service_start_time,'10:00 AM');
  assert.equal(one('Service Start Time:\n10:00 AM').service_start_time,'10:00 AM'); // a time is not a label
  // Ambiguous, unchanged: a blank field followed by a plain heading line ("Relapse Prevention Group") cannot be told
  // from a value printed on the next line; both readers return the heading.
  assert.equal(one('Provider Name:\nRelapse Prevention Group').provider_name,'Relapse Prevention Group');
  assert.equal(one('Service Type: Counseling\nNote Type: Group').service_type,'Counseling');
  // A next line that begins like any label is no value ("Heart Rate: 72").
  assert.equal(one('Provider Name:\nHeart Rate: 72').provider_name,null);
  // The helper reads one field from a note's text; with no rules it is the original reader.
  assert.equal(printoutNoteField('Prior Program: Beta\nProgram: Alpha','Program'),'Alpha');
  assert.equal(printoutNoteField('Prior Program: Beta\nProgram: Alpha','Program',[]),'Beta');
  assert.equal(printoutNoteField('Note Type:\nService Type: Counseling','Note Type',[]),'Service Type: Counseling');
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
const signedLayoutArb=layoutArb.map(l=>({...l,notes:l.notes.map((n,k)=>({...n,sig:n.sig??1+(n.day+k)%28}))}));
test('B-HIST-049 B-DOC-119 | TESTED, fixed Dec 3 2026 | for every layout of 1-5 signed notes over pages (two notes on one page, a note starting at the foot or middle of a page), there is one document per note with its own pages, service date and signature, and every page read lists every note on that page',()=>{
  fc.assert(fc.property(signedLayoutArb,l=>checkLayout(layout(l,{freshStarts:false}))),
    {examples:[[{notes:[{day:5,sig:5,body:[]},{day:7,sig:8,body:[]}],cover:false,cuts:[],split:false}]]});
});
test('B-HIST-049 B-DOC-119 | OPEN DEFECT (rest of DEFECT-DOCS-11) | a note that starts part-way down a page after the last lines of an unsigned note (nothing on the page shows where the earlier note ends) is still split at the top of the page',{todo:'DEFECT-DOCS-11'},()=>{
  fc.assert(fc.property(layoutArb,l=>checkLayout(layout(l,{freshStarts:false}))),
    {examples:[[{notes:[{day:5,sig:null,body:['Heart Rate: 72']},{day:7,sig:8,body:[]}],cover:false,cuts:[false,true],split:true}]]});
});
test('B-HIST-049 pin | DEFECT-DOCS-11 behaviour since Dec 3 2026: notes that share a page get their own documents, dates and signers, and what is left',()=>{
  const sig=(d,who)=>`Final - Electronically Signed: ${mdy(10,d)}; 09:00 AM Date/Time: ${who}`;
  const run=texts=>describePrintout(asPages(texts),PN,SHA).map(m=>[m.first_page,m.last_page,m.service_date,m.finalized_date,m.finalized_by]);
  const refs=texts=>describePrintout(asPages(texts),PN,SHA).map(m=>[m.document_ref.slice(SHA.length),m.first_page_note]);
  // Two notes on one page: two documents, each with its own date and signer, and references that do not repeat.
  const shared=[`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026\n${sig(8,'SIGNER TWO')}`];
  assert.deepEqual(run(shared),[[1,1,'2026-10-05','2026-10-05','SIGNER ONE'],[1,1,'2026-10-07','2026-10-08','SIGNER TWO']]);
  assert.deepEqual(refs(shared),[[':p1-1',undefined],[':p1-1:n2',2]]);
  // Second note's heading at the foot of page 1: note 2 covers pages 1-2 with its own signer.
  const foot=[`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026`,`Service Type: Group\n${sig(8,'SIGNER TWO')}`];
  assert.deepEqual(run(foot),[[1,1,'2026-10-05','2026-10-05','SIGNER ONE'],[1,2,'2026-10-07','2026-10-08','SIGNER TWO']]);
  // Second note starting mid-page 2 below note 1's signature: note 1 keeps its signature page, note 2 its own signer.
  const mid=[`Date of Service: 10/05/2026\nService Type: Individual`,`Heart Rate: 72\n${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026`,sig(8,'SIGNER TWO')];
  assert.deepEqual(run(mid),[[1,2,'2026-10-05','2026-10-05','SIGNER ONE'],[2,3,'2026-10-07','2026-10-08','SIGNER TWO']]);
  assert.deepEqual(refs(mid),[[':p1-2',undefined],[':p2-3:n2',2]]);
  // A page read of page 2 lists both notes.
  assert.deepEqual(pagePrintoutMetadata({form:PN,pages:asPages(mid),pdf:{sha256:SHA}},{limit:1,offset:1}).documents.map(m=>m.service_date),['2026-10-05','2026-10-07']);
  // Correct neighbour, unchanged: the same notes each starting on a new page.
  assert.deepEqual(run([`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}`,`Date of Service: 10/07/2026\n${sig(8,'SIGNER TWO')}`]),[[1,1,'2026-10-05','2026-10-05','SIGNER ONE'],[2,2,'2026-10-07','2026-10-08','SIGNER TWO']]);
  // A signature above the service date that the previous note already holds does not move the start.
  assert.deepEqual(run([`Date of Service: 10/05/2026\n${sig(5,'SIGNER ONE')}`,`${sig(5,'SIGNER ONE')}\nDate of Service: 10/07/2026\n${sig(8,'SIGNER TWO')}`]),[[1,1,'2026-10-05','2026-10-05','SIGNER ONE'],[2,2,'2026-10-07','2026-10-05','SIGNER ONE']]);
  // Left as it was (rest of DEFECT-DOCS-11): after an unsigned note, a start part-way down a page is not recognised.
  const unsigned=[`Date of Service: 10/05/2026\nService Type: Individual`,`Heart Rate: 72\nDate of Service: 10/07/2026`,sig(8,'SIGNER TWO')];
  assert.deepEqual(run(unsigned),[[1,1,'2026-10-05',null,null],[2,3,'2026-10-07','2026-10-08','SIGNER TWO']]);
  // The note starts, and the original rule with no forms switched on.
  assert.deepEqual(printoutNoteStarts(asPages(mid),PN),[{page:0,at:0,note:1},{page:1,at:mid[1].indexOf('Date of Service'),note:2}]);
  assert.deepEqual(describePrintout(asPages(shared),PN,SHA,{splitForms:[]}).map(m=>[m.first_page,m.last_page,m.finalized_by]),[[1,1,'SIGNER ONE']]);
  // Saved metadata: a shared first page is accepted only with first_page_note numbered one after the note before it.
  const docs=describePrintout(asPages(shared),PN,SHA),code=f=>{try{f();return 'ok';}catch(e){return e.code;}};
  const read=documents=>code(()=>pagePrintoutMetadata({form:PN,pages:asPages(shared),documents},{}));
  assert.equal(read(docs),'ok');
  for(const bad of [{first_page_note:undefined},{first_page_note:3},{first_page_note:1},{first_page_note:'2'}]){
    const m={...docs[1],...bad};if(bad.first_page_note===undefined)delete m.first_page_note;assert.equal(read([docs[0],m]),'SOURCE_CHANGED',JSON.stringify(bad));}
  assert.equal(read([docs[0],docs[1],{...docs[1],first_page_note:3}]),'ok');
  assert.equal(read([docs[0],docs[1],{...docs[1],first_page_note:2}]),'SOURCE_CHANGED');
});

// ---------------------------------------------------------------------------------------------------------------
// Guard for DEFECT-DOCS-10 and DEFECT-DOCS-11: the fixes may change an answer only for the recorded wrong cases.
// Oracle = frozen copy of describePrintout and pagePrintoutMetadata as they were before the fixes (2df5613,
// document-printout.mjs:154-183). Domain = ordinary printouts as measured on the 617 saved progress-note printouts:
// every note starts on its own page, 1 to 5 pages per note, every field label once at the start of a line, values
// with colons, times, slashes, parentheses and commas, an optional cover page, page headers repeated or not, extra
// page breaks anywhere inside a note, both signature lines or either or none.
function describePrintoutBefore(pages,form,sha){
 const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
 const field=form==='Progress Note Printout'?'Date of Service':'Medication Review Date',starts=pages.map((p,i)=>new RegExp(`${field}:\\s*\\d{1,2}/\\d{1,2}/\\d{4}`).test(p.text)?i:-1).filter(i=>i>=0);
 return starts.map((i,k)=>{const end=starts[k+1]??pages.length,text=pages.slice(i,end).map(p=>p.text).join('\n'),value=label=>text.match(new RegExp(`${label}:\\s*([^\\n]+)`))?.[1]?.trim()||null,ds=value(field)?.match(/\d{1,2}\/\d{1,2}\/\d{4}/)?.[0],sig=text.match(/Final - Electronically Signed:\s*(\d{2}\/\d{2}\/\d{4});\s*([^\n]+)\s*Date\/Time:\s*([^\n]+)/);
  return {document_ref:`${sha}:p${i+1}-${end}`,source_record_id:null,document_type:form,first_page:i+1,last_page:end,service_date:field==='Date of Service'&&ds?iso(ds):null,document_date:ds?iso(ds):null,date_basis:field,site:value(form==='Progress Note Printout'?'Program':'Program Completing Form'),episode:null,service_type:value('Service Type'),note_type:value('Note Type'),service_start_time:value('Service Start Time'),service_end_time:value('Service End Time'),provider_name:value('Provider Name'),status:sig?'Final':/Draft - Electronically Signed:\s*\d{2}\//.test(text)?'Draft':null,finalized_date:sig?iso(sig[1]):null,finalized_time:sig?.[2].trim()||null,finalized_by:sig?.[3].trim()||null};
 });
}
function pagePrintoutMetadataBefore(d,{limit=50,offset=0}={}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 if(!Array.isArray(d?.pages)||d.documents!==undefined&&!Array.isArray(d.documents))throw new ReportError('SOURCE_CHANGED','Saved printout page metadata is invalid.',409);
 const derived=d.documents===undefined;
 if(derived&&(!['Progress Note Printout','Patient Medications Printout'].includes(d.form)||!/^([a-f0-9]{64})$/.test(d.pdf?.sha256||'')))throw new ReportError('SOURCE_CHANGED','Legacy printout provenance is incomplete.',409);
 const docs=derived?describePrintoutBefore(d.pages,d.form,d.pdf.sha256):d.documents;
 let end=0;
 for(const m of docs){
  if(!m||!Number.isInteger(m.first_page)||!Number.isInteger(m.last_page)||m.first_page<=end||m.last_page<m.first_page||m.last_page>d.pages.length)throw new ReportError('SOURCE_CHANGED','Saved printout metadata has invalid or overlapping page references.',409);
  end=m.last_page;
 }
 const first=offset<d.pages.length?offset+1:null,last=first===null?null:Math.min(d.pages.length,offset+limit);
 const fields=['document_ref','source_record_id','document_type','first_page','last_page','service_date','document_date','date_basis','site','episode','service_type','note_type','service_start_time','service_end_time','provider_name','status','finalized_date','finalized_time','finalized_by'];
 const documents=first===null?[]:docs.filter(m=>m.first_page<=last&&m.last_page>=first).map(m=>{
  const out={},truncated=[];
  for(const k of fields)if(Object.hasOwn(m,k)){
   const v=m[k];
   if(v!==null&&!['string','number','boolean'].includes(typeof v))throw new ReportError('SOURCE_CHANGED','Saved printout metadata contains an unsupported field value.',409);
   out[k]=typeof v==='string'&&v.length>500?(truncated.push(k),v.slice(0,500)):v;
  }
  return {...out,...(truncated.length?{truncated_fields:truncated}:{})};
 });
 return {documents_total:docs.length,documents,document_metadata_scope:{unit:'PDF pages',first_page:first,last_page:last,overlapping_documents:documents.length,derived,metadata_values_truncated:documents.some(m=>m.truncated_fields),limitations:['Metadata describes documents overlapping the returned PDF pages; page ranges refer to the original saved PDF.']}};
}
const outcome=f=>{try{return {ok:f()};}catch(e){return {code:e.code,message:e.message,status:e.status};}};
const NOTE_FIELD_VALUES=['Alpha Outpatient','DIVI 405 West Manchester Blvd, Ste A+4','Individual','Individual Counseling (1:1)','Group: Relapse Prevention',
  'Case Management/Care Coordination','Crisis Intervention, Telehealth','ASAM 1.0 / OP','10:00 AM','1:30 PM','10/05/2026 10:00 AM','09:00',
  'SMITH, ALEX LCSW (12345)','SMITH,ALEX','Fictional Clinician, CADC-II','N/A','(none)','Family - Collateral','Outpatient: Level 1','12:00 PM (PST)'];
const NOTE_BODY=[...ORDINARY,...DATED_ORDINARY].flatMap(l=>l.split('\n')).filter(l=>!/(?:Program|Service Type|Note Type|Service Start Time|Service End Time|Provider Name|Program Completing Form):/.test(l)).concat([
  'Staff: SMITH, ALEX LCSW (12345)','Plan: continue 2x weekly (Tue/Thu), reassess 11/01/2026','Address: 123 Main St., Apt 4, City, ST 90805',
  'Dose: buprenorphine 8 mg SL daily','Group: Relapse Prevention (Mon, Wed)','Client program goals discussed: housing, employment.',
  'Discussed the program: attendance and goals.','NOTE: client arrived late (10 min)','Service type and note type reviewed with client.',
  'Time In: 10:02 AM  Time Out: 10:58 AM','Location: Office / Telehealth (audio)','Next Session: 10/12/2026 at 1:30 PM','','  ',
  'Signature of client on file','Date/Time: 10/05/2026 11:00 AM','Electronic Signature']);
const SIGS={draft:'Draft - Electronically Signed: 10/05/2026; 09:00 AM',final:'Final - Electronically Signed: 10/06/2026; 10:15 AM Date/Time: SMITH, ALEX LCSW'};
const header=(form,k)=>[form.toUpperCase(),params(),`Provider: ${provider}`,'Patient Name (PATID):','DOB:','DOE, JOHN (000999)'].slice(0,k);
const ordinaryNoteArb=form=>fc.record({day:fc.integer({min:1,max:28}),head:fc.integer({min:4,max:6}),pre:fc.array(fc.constantFrom(...NOTE_BODY),{maxLength:4}),
  fields:fc.tuple(...[form===PN?'Program':'Program Completing Form','Service Type','Note Type','Service Start Time','Service End Time','Provider Name'].map(label=>
    fc.record({label:fc.constant(label),value:fc.constantFrom(...NOTE_FIELD_VALUES),next:fc.boolean(),sep:fc.constantFrom(' ','  ','\t','')}))),
  body:fc.array(fc.constantFrom(...NOTE_BODY),{maxLength:10}),sigs:fc.subarray(['draft','final']),
  pages:fc.integer({min:1,max:5}),cuts:fc.array(fc.nat(),{minLength:4,maxLength:4}),heads:fc.array(fc.integer({min:0,max:6}),{minLength:4,maxLength:4}),
  shape61:fc.boolean()}).chain(n=>{
    const items=[...n.fields.map(f=>f.next&&!/^[A-Za-z][A-Za-z ()#\/-]*:/.test(f.value)?`${f.label}:\n${f.value}`:`${f.label}:${f.sep||' '}${f.value}`),...n.body,...n.sigs.map(s=>SIGS[s])];
    return fc.shuffledSubarray(items.map((_,i)=>i),{minLength:items.length,maxLength:items.length}).map(order=>({...n,items:order.map(i=>items[i])}));
  });
// The layout measured in 61 saved notes: two form columns extracted onto one line. A field whose label this code does
// not know (5 or 6 words with a colon) is followed after one space by "Service Type: <value>", and the next line is
// "Note Type: <words> <Unknown Label>: <letters and spaces>". Invented labels and values only.
const OTHER_FIELDS=['Session Format: In Person Group','Location Of Service: Main Office','Billable Service: Yes Billable Visit','Group Name: Relapse Prevention Skills Group'];
const OTHER_TAILS=['Contact Type: Face To Face','Level Of Care: Outpatient Services','Attendance: Present','Session Length: Full Session Attended'];
const NOTE_TYPE_WORDS=['Individual Counseling Session Note','Group Counseling Session Progress Note','Case Management Contact Note'];
function twoColumns(items,n){
  const st=items.find(l=>l.startsWith('Service Type:')),nt=items.find(l=>l.startsWith('Note Type:'));if(!st||!nt)return items;
  const value=st.replace(/^Service Type:\s*/,''),line1=`${OTHER_FIELDS[n.day%4]} Service Type: ${value}`,line2=`Note Type: ${NOTE_TYPE_WORDS[n.day%3]} ${OTHER_TAILS[n.head%4]}`;
  return items.filter(l=>l!==nt).flatMap(l=>l===st?[line1,line2]:[l]);
}
// Pages of one note: page 1 = header, optional lines, the service-date line, items; later pages = optional header, items.
// twoColumns: 'note' applies the measured two-column layout to the notes that drew it, 'all' to every note.
function notePages(form,n,{twoColumn=null}={}){
  let items=n.items;
  if(twoColumn==='all'||twoColumn==='note'&&n.shape61)items=twoColumns(items,n);
  const cuts=[...new Set(n.cuts.slice(0,n.pages-1).map(c=>c%(items.length+1)))].sort((a,b)=>a-b),pages=[];
  let from=0;
  for(const [k,c] of [...cuts,items.length].entries()){
    const lines=k===0?[...header(form,n.head),...n.pre,`${FIELD[form]}: ${mdy(10,n.day)}`]:header(form,n.heads[k-1]);
    pages.push([...lines,...items.slice(from,c)].join('\n'));from=c;
  }
  return pages;
}
const ordinaryPrintoutArb=fc.constantFrom(PN,PN,PN,MED).chain(form=>fc.record({form:fc.constant(form),cover:fc.boolean(),notes:fc.array(ordinaryNoteArb(form),{minLength:1,maxLength:4})}));
const ordinaryPages=({form,cover,notes},opts)=>asPages([...(cover?[`${form.toUpperCase()}\n${params()}\nCover page`]:[]),...notes.flatMap(n=>notePages(form,n,opts))]);
test('B-HIST-048 B-HIST-049 B-DOC-119 | guard: on ordinary printouts (every note on its own page, every field label once at the start of a line) describePrintout returns exactly what it returned before the fixes, every key and value, and so do derived page reads',t=>{
  const seen={printouts:0,notes:0,pages:0,multiPage:0,nextLine:0,final:0};
  fc.assert(fc.property(ordinaryPrintoutArb,fc.integer({min:1,max:100}),fc.nat({max:30}),(p,limit,offset)=>{
    const pages=ordinaryPages(p,{twoColumn:'note'}),before=describePrintoutBefore(pages,p.form,SHA);
    Object.assign(seen,{printouts:seen.printouts+1,notes:seen.notes+before.length,pages:seen.pages+pages.length,multiPage:seen.multiPage+before.filter(m=>m.last_page>m.first_page).length,
      nextLine:seen.nextLine+p.notes.flatMap(n=>n.items).filter(l=>/^[^\n]*:\n/.test(l)).length,final:seen.final+before.filter(m=>m.status==='Final').length});
    assert.deepStrictEqual(describePrintout(pages,p.form,SHA),before);
    const d={form:p.form,pages,pdf:{sha256:SHA}};
    assert.deepStrictEqual(outcome(()=>pagePrintoutMetadata(d,{limit,offset})),outcome(()=>pagePrintoutMetadataBefore(d,{limit,offset})));
  }),{numRuns:2000});
  t.diagnostic(`${seen.printouts} printouts, ${seen.notes} notes (${seen.multiPage} over 2+ pages, ${seen.final} Final), ${seen.pages} pages, ${seen.nextLine} values on the next line`);
});
test('B-HIST-048 B-DOC-119 | guard: the two-column layout measured in 61 saved notes ("<Other Label>: <words> Service Type: <value>", then "Note Type: <words> <Other Label>: <words>") reads every field exactly as before, service type and note type included',()=>{
  fc.assert(fc.property(ordinaryPrintoutArb,p=>{
    const pages=ordinaryPages(p,{twoColumn:'all'}),before=describePrintoutBefore(pages,p.form,SHA);
    for(const m of before){assert.notEqual(m.service_type,null);assert.ok(NOTE_TYPE_WORDS.some(w=>m.note_type.startsWith(w+' '))&&m.note_type.includes(': '),m.note_type);}
    assert.deepStrictEqual(describePrintout(pages,p.form,SHA),before);
  }),{numRuns:1000});
});
test('B-HIST-048 B-DOC-119 | OPEN DEFECT (rest of DEFECT-DOCS-10) | in the two-column layout the note type stops where the next column\'s label begins ("Note Type: <words> <Other Label>: <words>" gives <words>); left as before, because the other labels are not known and a note type value may itself hold a colon',{todo:'DEFECT-DOCS-10'},()=>{
  for(const [k,words] of NOTE_TYPE_WORDS.entries()){const tail=OTHER_TAILS[k];
    const m=describePrintout([{page:1,text:`Date of Service: 10/05/2026\n${OTHER_FIELDS[k]} Service Type: Counseling\nNote Type: ${words} ${tail}`}],PN,SHA)[0];
    assert.equal(m.note_type,words);}
});
// Saved documents arrays written by older versions (every key optional, ranges possibly invalid or overlapping,
// extra keys; never first_page_note, which no older version wrote): page reads answer exactly as before.
const SAVED_MUTATIONS=[d=>d,d=>{delete d[0].site;},d=>{delete d.at(-1).document_ref;delete d.at(-1).status;},d=>{if(d[1])d[1].first_page=d[0].last_page;},
  d=>{if(d[1])d[1].first_page=d[0].last_page-1;},d=>{d[0].first_page=0;},d=>{d.at(-1).last_page+=1;},d=>{d[0].last_page=d[0].first_page-1;},
  d=>{d[0].text='Narrative';d[0].page_note=2;},d=>{d[0].site={};},d=>{d[0].first_page=1.5;},d=>{d[0].note_type='x'.repeat(600);},d=>{d.push(null);},
  d=>{if(d[1])Object.assign(d[1],{first_page:d[0].last_page,note:2,first_page_part:2});}];
test('B-HIST-049 B-DOC-119 | guard: page reads of saved documents arrays as older versions wrote them (valid, overlapping, out of range, missing or extra keys) answer exactly as before the fix',()=>{
  fc.assert(fc.property(ordinaryPrintoutArb,fc.constantFrom(...SAVED_MUTATIONS.keys()),fc.integer({min:1,max:100}),fc.nat({max:30}),(p,k,limit,offset)=>{
    const pages=ordinaryPages(p),docs=structuredClone(describePrintoutBefore(pages,p.form,SHA));SAVED_MUTATIONS[k](docs);
    const d={form:p.form,pages,pdf:{sha256:SHA},documents:docs};
    assert.deepStrictEqual(outcome(()=>pagePrintoutMetadata(d,{limit,offset})),outcome(()=>pagePrintoutMetadataBefore(d,{limit,offset})));
  }),{numRuns:2000});
});
// With every rule and form switched off, describePrintout is the original function on any input, including the
// recorded wrong cases.
const WILD_LINES=['Date of Service: 10/05/2026','Date of Service: 10/07/2026','Medication Review Date: 10/06/2026','Note Type:','NOTE TYPE: Individual','note type: Group',
  'Note Type: Service Type: Counseling','Service Type: Counseling','Service Type:','Provider Name:','Provider Name: SMITH, ALEX','Prior Program: Beta Outpatient',
  'Program: Alpha Outpatient','Program Completing Form: Alpha','Program:','Service Start Time:\t10:00 AM','Service End Time:','SERVICE END TIME: 11:00 AM',
  SIGS.draft,SIGS.final,'Final - Electronically Signed: 10/08/2026; 09:00 AM Date/Time: SIGNER TWO','Heart Rate: 72','Relapse Prevention Group','','Note Type: Individual  Service Type: Group'];
const wildArb=fc.record({form:fc.constantFrom(PN,MED),pages:fc.array(fc.array(fc.constantFrom(...WILD_LINES),{maxLength:8}),{minLength:1,maxLength:6})});
test('B-HIST-048 B-HIST-049 | with no field rules and no split forms switched on, describePrintout equals the original function on any input',()=>{
  fc.assert(fc.property(wildArb,w=>{
    const pages=asPages(w.pages.map(l=>l.join('\n')));
    assert.deepStrictEqual(describePrintout(pages,w.form,SHA,{fieldRules:[],splitForms:[]}),describePrintoutBefore(pages,w.form,SHA));
    for(const [label] of WILD_LINES.map(l=>l.split(':')))assert.equal(printoutNoteField(pages.map(p=>p.text).join('\n'),label,[]),pages.map(p=>p.text).join('\n').match(new RegExp(`${label}:\\s*([^\\n]+)`))?.[1]?.trim()||null);
  }),{numRuns:2000});
});
test('B-HIST-049 | on any input, the documents describePrintout returns have distinct references, follow each other without gaps from the first note start to the last page, and every page read accepts them',()=>{
  fc.assert(fc.property(wildArb,fc.integer({min:1,max:6}),fc.nat({max:6}),(w,limit,offset)=>{
    const pages=asPages(w.pages.map(l=>l.join('\n'))),docs=describePrintout(pages,w.form,SHA);
    assert.equal(new Set(docs.map(m=>m.document_ref)).size,docs.length);
    for(const [k,m] of docs.entries()){if(k)assert.ok(m.first_page===docs[k-1].last_page+1||m.first_page===docs[k-1].last_page&&m.first_page_note>=2);assert.ok(m.last_page>=m.first_page);}
    if(docs.length)assert.equal(docs.at(-1).last_page,pages.length);
    assert.equal(outcome(()=>pagePrintoutMetadata({form:w.form,pages,documents:docs},{limit,offset})).code,undefined);
    assert.equal(outcome(()=>pagePrintoutMetadata({form:w.form,pages,pdf:{sha256:SHA}},{limit,offset})).code,undefined);
  }),{numRuns:2000});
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

// ---------------------------------------------------------------------------------------------------------------
// FINDING-DOCS-01 (Dec 5 2026): a heading whose name line the form's field cut off. Real headings print as four lines:
// "Patient Name (PATID):" / "DOB:" / "LAST, FIRST (digits)" / the birth date. For one patient with a long name the
// field cut the name line short: "LAST, FIRST (digits" with no closing bracket and the last digits missing (measured:
// 121 headings in 7 printouts, all refused before this fix). Such a heading is now read as the requested patient only
// when (1) the printed name equals the requested name under nameKey, (2) the printed digits, at least 2, are the
// leading part of the requested number, (3) the next line is a date alone, and (4) the printout has a "Parameters
// Selected:" line and every one carries the whole requested number and the requested name; the line is then decided
// as the completed heading would be. Anything else is decided exactly as before.
// Oracle: verifyPrintout as it was at 691866d, frozen verbatim apart from dropping "export" (printoutDesignations,
// printoutServiceDates and PRINTOUT_DATE_FORMS are the module's own; this fix does not change them).
const verifyPrintout691=(()=>{
const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
const PRINTOUT_DESIGNATION_FORMS=Object.freeze(['patid_label_number','patid_label_name','patid_label_spaced','patid_label_number_first','patid_label_bare_number',
 'patient_label','client_label','mrn_label','id_label','line_name_parens','line_number_slash_name']);
const NAME_ANY=String.raw`[A-Za-z](?:[A-Za-z .,'-]*[A-Za-z.])?`;
const DASH='[-–—]';
const rxs=(...a)=>a.map(s=>new RegExp(s));
const PATID_FORMS={
 patid_label_name:rxs(String.raw`^(?:DOB:[ \t]*(?:\d{1,2}/\d{1,2}/\d{4}[ \t]*)?)?(${NAME_ANY})[ \t]*\((\d+)\)`),
 patid_label_spaced:rxs(String.raw`^(?:(${NAME_ANY})[ \t]*)?\((?:[ \t]+(\d+)[ \t]*|(\d+)[ \t]+)\)`),
 patid_label_number_first:rxs(String.raw`^\(?[ \t]*(\d+)[ \t]*\)?(?:[ \t]*(?:[/#]|${DASH})?[ \t]*(${NAME_ANY}))?$`),
 patid_label_bare_number:rxs(String.raw`^(${NAME_ANY})[ \t]*(?:#|${DASH})?[ \t]*(\d{3,})$`)};
const PATID_LABEL=/Patient Name \(PATID\):/g;
function patidLabelNumbers(text,on){
 const at=[...text.matchAll(PATID_LABEL)].map(m=>m.index);
 return at.map((i,k)=>{const win=text.slice(i,at[k+1]??text.length),p=win.match(/^Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/);
  if(p)return p[1];const rest=win.split('\n')[0].slice('Patient Name (PATID):'.length).trim();
  return rest&&Object.entries(PATID_FORMS).filter(([f])=>on.has(f)).map(([,[rx]])=>rest.match(rx)?.slice(1).find(x=>/^\d+$/.test(x??''))).find(Boolean)||null;});
}
function verifyPrintout(pages,v,identity,{forms=PRINTOUT_DESIGNATION_FORMS,dateForms=PRINTOUT_DATE_FORMS,inspection}={}){
 const text=pages.map(p=>p.text).join('\n'),rx=/Parameters Selected:\s*Patient:\s*([^\n]*?)\s*\((\d+)\),\s*Date Range:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/g,params=[...text.matchAll(rx)];
 const ids=[...text.matchAll(/Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/g)].map(m=>canon(m[1]));
 const providers=[...text.matchAll(/Provider:\s*([^\n]+)/g)].map(m=>m[1].trim());
 const on=new Set(forms),found=printoutDesignations(text,forms),labelIds=on.has('patid_label_number')?patidLabelNumbers(text,on):[];
 const other=d=>canon(d.patid)!==identity.patid||d.name!==null&&nameKey(d.name)!==nameKey(identity.name);
 const before=params.length>0&&params.every(m=>canon(m[2])===identity.patid&&nameKey(m[1])===nameKey(identity.name))&&ids.length>0&&ids.every(p=>p===identity.patid)&&providers.length>0&&providers.every(s=>s===provider)&&text.includes(v.form.toUpperCase());
 const unnumbered=labelIds.filter(x=>x===null).length,mismatched=before?found.filter(other).length+labelIds.filter(x=>x!==null&&canon(x)!==identity.patid).length:null;
 const identity_ok=before&&unnumbered===0&&mismatched===0;
 const ranges_ok=params.length>0&&params.every(m=>iso(m[3])===v.start_date&&iso(m[4])===v.end_date);
 const field=v.form==='Progress Note Printout'?'Date of Service':'Medication Review Date',served=printoutServiceDates(text,v.form,dateForms),inRange=d=>d>=v.start_date&&d<=v.end_date;
 const dates=served.filter(d=>d.form==='exact'&&d.iso!==null).map(d=>d.iso),added=served.filter(d=>d.form!=='exact'&&d.iso!==null).map(d=>d.iso);
 const unseen=inspection?.pages_recognised>0;
 return {identity_ok:identity_ok&&!unseen,dates_ok:!unseen&&ranges_ok&&dates.length>0&&dates.every(inRange)&&added.every(inRange),date_field:field,document_dates:[...new Set(dates)],parameters_verified:ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text),designation_counts:{labelled:found.filter(d=>d.tier===1).length,unlabelled:found.filter(d=>d.tier===2).length,labels_without_number:unnumbered,other_patient:mismatched},service_date_counts:{added_forms:added.length,added_out_of_range:added.filter(d=>!inRange(d)).length,unread:served.filter(d=>d.iso===null).length},...(inspection===undefined?{}:{page_inspection:inspection})};
}
return verifyPrintout;
})();
// Today's answer with the one additive field: what the fixed verifier must return wherever no heading is read in clipped form.
const asBefore=(pages,v,identity,opts)=>({...verifyPrintout691(pages,v,identity,opts),clipped_headings_accepted:0});
// Invented patients: a short name and a long one (the real clipped line is 33 characters), each with every spelling
// nameKey treats as the same name. Numbers are obviously synthetic.
const CLIP_PATIENTS=[{patid:'999999',name:'DOE, JOHN',spellings:['DOE, JOHN','DOE,JOHN','JOHN DOE','Doe, John','DOE,  JOHN']},
  {patid:'9990999',name:'SAMPLEFORD-EXAMPLE, JOHNATHAN',spellings:['SAMPLEFORD-EXAMPLE, JOHNATHAN','SAMPLEFORD-EXAMPLE,JOHNATHAN','Sampleford-Example, Johnathan','JOHNATHAN SAMPLEFORD-EXAMPLE']}];
const who=p=>({patid:p.patid,name:p.name});
const BIRTH_DATES=['01/02/1980','1/2/1980','12/31/1975','7/04/2001'];
const nameLineOf=(name,id,cut)=>cut===null?`${name} (${id})`:`${name} (${id.slice(0,cut)}`;
// A note-start page in the real heading layout; cut = how many digits the clipped name line keeps (null: not clipped).
function clipPage({form=PN,p=CLIP_PATIENTS[0],spell=0,cut=null,day=5,dob=BIRTH_DATES[0],body=[],pname=p.name,pid=p.patid,nameLine}={}){
  const name=p.spellings[spell%p.spellings.length];
  return [form.toUpperCase(),params(pname,pid),`Provider: ${provider}`,'Patient Name (PATID):','DOB:',nameLine??nameLineOf(name,p.patid,cut),dob,`${FIELD[form]}: ${mdy(10,day)}`,...body].join('\n');
}
// A printout of 1-5 notes for one invented patient, each note-start page followed by 0-2 continuation pages.
const clipPrintoutArb=(lines,cutArb)=>fc.record({form:fc.constantFrom(PN,MED),pk:fc.nat(CLIP_PATIENTS.length-1),
  notes:fc.array(fc.record({spell:fc.nat(),cut:cutArb,day:fc.integer({min:1,max:31}),dob:fc.constantFrom(...BIRTH_DATES),
    body:fc.array(fc.constantFrom(...lines),{minLength:1,maxLength:4}),cont:fc.array(fc.array(fc.constantFrom(...lines),{minLength:1,maxLength:3}),{maxLength:2})}),{minLength:1,maxLength:5})})
  .map(({form,pk,notes})=>{const p=CLIP_PATIENTS[pk],pages=[],full=[];
    for(const n of notes){pages.push(clipPage({form,p,...n}));full.push(clipPage({form,p,...n,cut:null}));for(const c of n.cont){pages.push(c.join('\n'));full.push(c.join('\n'));}}
    return {form,p,pages,full,clipped:notes.filter(n=>n.cut!==null).length};});
// Lines that look like part of a clipped heading but are not one in the recognised layout (no label, no "DOB:" line,
// the heading on one line, or free text ending in "(digits").
const CLIP_NEAR=['DOE, JOHN (999','Attended Relapse Prevention Group (2','Phone: (555','Call back at (555','Dose increased to (20',
  'DOB:\nDOE, JOHN (999\n01/02/1980','Patient Name (PATID): DOE, JOHN (999','Patient Name (PATID): DOB: DOE,JOHN (999 1/2/1980',
  'Patient Name (PATID):\nDOE, JOHN (999\n01/02/1980','Patient Name (PATID):\nDOB: 01/02/1980\nDOE, JOHN (999\n01/02/1980',
  'SAMPLEFORD-EXAMPLE, JOHNATHAN (999','Group: ANGER MANAGEMENT (8'];
const CLIP_FORM_SETS=[undefined,{forms:PRINTOUT_DESIGNATION_FORMS_ALL},{forms:PRINTOUT_DESIGNATION_FORMS.filter(f=>f!=='patid_label_clipped')},{forms:[]},{forms:['patid_label_clipped']}];
const INSPECTIONS=[undefined,{pages_recognised:0},{pages_recognised:1}];

test('FINDING-DOCS-01 B-DOC-119 | guard: on every generated printout with no clipped heading in the recognised layout (the wide free-text list, staff names with numbers, the patient\'s own designation in every form, both heading layouts, both forms, many pages and notes, look-alike "(digits" lines, any form switches and page-inspection facts), verifyPrintout equals the frozen 691866d verifyPrintout in the verdict and every field, with clipped_headings_accepted 0',t=>{
  let accepted=0,total=0;
  const check=(pages,v,identity,k)=>{const opts=CLIP_FORM_SETS[k%CLIP_FORM_SETS.length],inspection=INSPECTIONS[Math.floor(k/CLIP_FORM_SETS.length)%INSPECTIONS.length];
    const o={...opts,...(inspection===undefined?{}:{inspection})},r=verifyPrintout(pages,v,identity,o),b=asBefore(pages,v,identity,o);
    total++;if(b.identity_ok)accepted++;
    assert.deepEqual(r,b,pages.map(p=>p.text).join('\n---\n'));};
  // The existing wide guard domain (requested patient DOE, JOHN 000999; three-line and one-line headings).
  fc.assert(fc.property(guardPrintoutArb,fc.nat(),({form,texts},k)=>check(asPages(texts),REQ(form),ME,k)),{numRuns:400});
  // The real four-line heading layout (birth date on its own line), for both invented patients, with the wide
  // free-text list and look-alike lines in the body.
  const lines=[...GUARD_LINES,...CLIP_NEAR,...CLIP_NEAR];
  fc.assert(fc.property(clipPrintoutArb(lines,fc.constant(null)),fc.nat(),({form,p,pages},k)=>check(asPages(pages),REQ(form),who(p),k)),{numRuns:400});
  fc.assert(fc.property(clipPrintoutArb(ORDINARY,fc.constant(null)),fc.nat(),({form,p,pages},k)=>check(asPages(pages),REQ(form),who(p),k)),{numRuns:200});
  assert.ok(accepted>=total*0.3,`${accepted} of ${total} accepted by the oracle`);
  t.diagnostic(`${accepted} of ${total} generated printouts accepted by the oracle`);
});

test('FINDING-DOCS-01 B-DOC-119 | TESTED, fixed Dec 5 2026 | a printout whose headings are the requested patient with the name line clipped ("LAST, FIRST (digits", any spelling of the name, 2 or more leading digits, the birth date on the next line) and whose every Parameters Selected line names the requested patient and whole number is identity- and date-verified, and verifyPrintout returns exactly what the frozen verifier returns for the same printout with the headings printed whole, plus the number of clipped headings',()=>{
  const cut=fc.option(fc.integer({min:2,max:7}),{nil:null,freq:3});
  fc.assert(fc.property(clipPrintoutArb(ORDINARY,cut).filter(x=>x.clipped>0),fc.nat(INSPECTIONS.length-2),({form,p,pages,full,clipped},k)=>{
    const opts=INSPECTIONS[k]?{inspection:INSPECTIONS[k]}:undefined,r=verifyPrintout(asPages(pages),REQ(form),who(p),opts);
    assert.equal(r.identity_ok,true);assert.equal(r.dates_ok,true);assert.equal(r.clipped_headings_accepted,clipped);
    assert.equal(verifyPrintout691(asPages(pages),REQ(form),who(p),opts).identity_ok,false,'refused before the fix');
    assert.deepEqual(r,{...verifyPrintout691(asPages(full),REQ(form),who(p),opts),clipped_headings_accepted:clipped});
  }),{examples:[[{form:PN,p:CLIP_PATIENTS[1],pages:[clipPage({p:CLIP_PATIENTS[1],cut:4,body:['Heart Rate: 72']})],full:[clipPage({p:CLIP_PATIENTS[1],body:['Heart Rate: 72']})],clipped:1},0]]});
  // The same equality over the wide free-text list (the verdict then follows the whole-heading printout either way).
  fc.assert(fc.property(clipPrintoutArb(GUARD_LINES,cut).filter(x=>x.clipped>0),({form,p,pages,full,clipped})=>{
    assert.deepEqual(verifyPrintout(asPages(pages),REQ(form),who(p)),{...verifyPrintout691(asPages(full),REQ(form),who(p)),clipped_headings_accepted:clipped});
  }),{numRuns:400});
});

// One way to break each condition (or the layout) on one clipped heading of an otherwise right printout.
const OTHER_NAMES=['ROE, JANE','DOE, JANE','DOE, JOH','DOE','JOHN','DOE, JOHN JR','DOE, JOHNNY','SMITH, ALEX','SAMPLEFORD-EXAMPLE, JOHN','SAMPLEFORD, JOHNATHAN'];
const NOT_LEADING=['998','12','9899','099','0999','99998','555','000999','9991','1999'];
const NOT_A_DATE=['','Date of Service: 10/05/2026','01/02/1980 (age 46)','1980-01-02','Jan 2, 1980','01/02/80','Program: Alpha Outpatient','DOB: 01/02/1980','999)','(continued)'];
const AFTER_DIGITS=[' x','-',' -','.','x',' continued',' 1980',' 0',' (',' )'];
const BREAKS={
  other_name:(n,k)=>({nameLine:`${OTHER_NAMES[k%OTHER_NAMES.length]} (${n.p.patid.slice(0,n.cut)}`}),
  digits_not_leading:(n,k)=>({nameLine:`${n.name} (${NOT_LEADING[k%NOT_LEADING.length]}`}),
  one_digit:n=>({nameLine:`${n.name} (${n.p.patid.slice(0,1)}`}),
  no_digits:n=>({nameLine:`${n.name} (`}),
  not_a_date:(n,k)=>({dob:NOT_A_DATE[k%NOT_A_DATE.length]}),
  text_after_digits:(n,k)=>({nameLine:`${n.name} (${n.p.patid.slice(0,n.cut)}${AFTER_DIGITS[k%AFTER_DIGITS.length]}`}),
  no_dob_label:()=>({dropDob:true}),
};
const PARAM_BREAKS={
  no_parameters_line:pages=>pages.map(t=>t.split('\n').filter(l=>!l.startsWith('Parameters Selected:')).join('\n')),
  parameters_other_patient:(pages,p,k)=>{const [n,i]=[['ROE, JANE','555555'],['DOE, JANE',p.patid],[p.name,'999998'],[p.name,p.patid.slice(0,3)]][k%4];
    const at=pages.findIndex(t=>t.includes('Parameters Selected:'));return pages.map((t,j)=>j===at?t.replace(/^Parameters Selected:.*$/m,params(n,i)):t);},
  parameters_line_unread:(pages,p,k)=>{const extra=['Parameters Selected: see page 1','Parameters Selected:',`Parameters Selected: Patient: ${p.name}`,`Parameters Selected: Patient: ${p.name} (${p.patid.slice(0,3)}`][k%4];
    return [pages[0].replace(/^(Parameters Selected:.*)$/m,`$1\n${extra}`),...pages.slice(1)];},
};
const breakArb=fc.record({pk:fc.nat(CLIP_PATIENTS.length-1),form:fc.constantFrom(PN,MED),n:fc.integer({min:1,max:4}),at:fc.nat(),spell:fc.nat(),cut:fc.integer({min:2,max:6}),
  kind:fc.constantFrom(...Object.keys(BREAKS),...Object.keys(PARAM_BREAKS),'switch_off'),k:fc.nat(),others:fc.constantFrom('whole','clipped'),
  body:fc.array(fc.constantFrom(...ORDINARY),{minLength:1,maxLength:3})});
// Builds the broken printout: n notes of the requested patient; the note at "at" carries the broken clipped heading (or,
// for a parameters break or the switch, an intact clipped heading); the others are whole or intact clipped headings.
function brokenPrintout({pk,form,n,at,spell,cut,kind,k,others,body}){
  const p=CLIP_PATIENTS[pk],name=p.spellings[spell%p.spellings.length],bad=at%n,pages=[];
  for(let j=0;j<n;j++){
    let page;
    if(j===bad&&BREAKS[kind]){const b=BREAKS[kind]({p,name,cut},k);page=clipPage({form,p,spell,cut,body,...b});if(b.dropDob)page=page.replace('\nDOB:\n','\n');}
    else page=clipPage({form,p,spell,cut:j===bad||others==='clipped'?cut:null,body,day:1+j});
    pages.push(page);
  }
  return {form,p,pages:PARAM_BREAKS[kind]?PARAM_BREAKS[kind](pages,p,k):pages,opts:kind==='switch_off'?{forms:PRINTOUT_DESIGNATION_FORMS.filter(f=>f!=='patid_label_clipped')}:undefined,
    lone:others==='whole'||!!PARAM_BREAKS[kind]||kind==='switch_off'};
}
test('FINDING-DOCS-01 B-DOC-119 | TESTED, fixed Dec 5 2026 | a clipped heading stays refused, decided exactly as before, when it names another patient (or a leading part of the name), its digits are not a leading part of the requested number, it keeps fewer than 2 digits, text follows the digits, the next line is not a date alone, the "DOB:" line is missing, there is no Parameters Selected line, one names another patient or a partial number, one cannot be read, or the form is switched off',()=>{
  fc.assert(fc.property(breakArb,b=>{
    const {form,p,pages,opts,lone}=brokenPrintout(b),r=verifyPrintout(asPages(pages),REQ(form),who(p),opts),text=pages.join('\n---\n');
    assert.equal(r.identity_ok,false,text);
    // With no other clipped heading in the printout, or when the parameters lines or the switch stop every clipped heading,
    // the answer is today's answer, field for field.
    if(lone)assert.deepEqual(r,asBefore(asPages(pages),REQ(form),who(p),opts),text);
    else assert.equal(r.clipped_headings_accepted,b.n-1,text);
  }),{numRuns:1500,examples:[[{pk:0,form:PN,n:1,at:0,spell:0,cut:3,kind:'other_name',k:0,others:'whole',body:['Heart Rate: 72']}]]});
});

test('FINDING-DOCS-01 pin | Dec 5 2026: which clipped headings are read as the requested patient and which stay refused',()=>{
  const p=CLIP_PATIENTS[1],ID=who(p),run=(page,opts)=>verifyPrintout(asPages([page]),REQ(PN),ID,opts);
  const page=(nameLine,dob='01/02/1980')=>clipPage({p,nameLine,dob,body:['Heart Rate: 72']});
  // Accepted: the measured shape (3 digits missing), more or fewer missing, the whole number with the bracket missing,
  // trailing spaces, another spelling of the same name.
  for(const line of ['SAMPLEFORD-EXAMPLE, JOHNATHAN (9990','SAMPLEFORD-EXAMPLE, JOHNATHAN (99','SAMPLEFORD-EXAMPLE, JOHNATHAN (999099',
    'SAMPLEFORD-EXAMPLE, JOHNATHAN (9990999','SAMPLEFORD-EXAMPLE, JOHNATHAN (9990  ','SAMPLEFORD-EXAMPLE,JOHNATHAN(9990','Sampleford-Example, Johnathan (9990']){
    const r=run(page(line));
    assert.deepEqual([line,r.identity_ok,r.dates_ok,r.clipped_headings_accepted],[line,true,true,1]);
    assert.deepEqual([line,run(page(line),{forms:PRINTOUT_DESIGNATION_FORMS.filter(f=>f!=='patid_label_clipped')}).identity_ok],[line,false]);
  }
  // Refused as before.
  for(const [line,dob] of [['ROE, JANE (9990'],['SAMPLEFORD-EXAMPLE, JOHN (9990'],['SAMPLEFORD-EXAMPLE, JOHNATH (9990'],['SAMPLEFORD-EXAMPLE, JOHNATHAN (9991'],
    ['SAMPLEFORD-EXAMPLE, JOHNATHAN (09990'],['SAMPLEFORD-EXAMPLE, JOHNATHAN (9'],['SAMPLEFORD-EXAMPLE, JOHNATHAN ('],['SAMPLEFORD-EXAMPLE, JOHNATHAN (9990 x'],
    ['SAMPLEFORD-EXAMPLE, JOHNATHAN (9990-'],['SAMPLEFORD-EXAMPLE, JOHNATHAN (99909990'],['SAMPLEFORD-EXAMPLE, JOHNATHAN (9990','Date of Service: 10/05/2026'],
    ['SAMPLEFORD-EXAMPLE, JOHNATHAN (9990','1980-01-02'],['SAMPLEFORD-EXAMPLE, JOHNATHAN (9990','01/02/1980 (age 46)']]){
    const r=run(page(line,dob));
    assert.deepEqual([line,dob,r.identity_ok,r.clipped_headings_accepted],[line,dob,false,0]);
    assert.deepEqual(r,asBefore(asPages([page(line,dob)]),REQ(PN),ID));
  }
  const good=page('SAMPLEFORD-EXAMPLE, JOHNATHAN (9990');
  // No Parameters Selected line, one naming another patient or a partial number, or one that cannot be read.
  for(const t of [good.replace(/^Parameters Selected:.*\n/m,''),good.replace(/^Parameters Selected:.*$/m,params('ROE, JANE','555555')),
    good.replace(/^Parameters Selected:.*$/m,params(p.name,'999')),good.replace(/^(Parameters Selected:.*)$/m,'$1\nParameters Selected: see page 1')]){
    const r=run(t);assert.deepEqual([r.identity_ok,r.clipped_headings_accepted],[false,0]);assert.deepEqual(r,asBefore(asPages([t]),REQ(PN),ID));
  }
  // The heading's "DOB:" line missing, or the heading on one line.
  for(const t of [good.replace('\nDOB:\n','\n'),good.replace('Patient Name (PATID):\nDOB:\nSAMPLEFORD-EXAMPLE, JOHNATHAN (9990\n01/02/1980','Patient Name (PATID): DOB: SAMPLEFORD-EXAMPLE, JOHNATHAN (9990 01/02/1980')]){
    const r=run(t);assert.deepEqual([r.identity_ok,r.clipped_headings_accepted],[false,0]);assert.deepEqual(r,asBefore(asPages([t]),REQ(PN),ID));
  }
  // A mix: the requested patient's whole headings and another patient's clipped heading.
  const mix=[clipPage({p,body:['Heart Rate: 72']}),clipPage({p,nameLine:'ROE, JANE (5555',day:6,body:['Heart Rate: 72']}),clipPage({p,day:7,body:['Heart Rate: 72']})];
  assert.deepEqual([verifyPrintout(asPages(mix),REQ(PN),ID).identity_ok,verifyPrintout(asPages(mix),REQ(PN),ID).clipped_headings_accepted],[false,0]);
  assert.deepEqual(verifyPrintout(asPages(mix),REQ(PN),ID),asBefore(asPages(mix),REQ(PN),ID));
  // A mix of the requested patient's clipped heading and another patient's: one is read, the printout stays refused.
  const mix2=[good,clipPage({p,nameLine:'ROE, JANE (9990',day:6,body:['Heart Rate: 72']})];
  assert.deepEqual([verifyPrintout(asPages(mix2),REQ(PN),ID).identity_ok,verifyPrintout(asPages(mix2),REQ(PN),ID).clipped_headings_accepted],[false,1]);
  // The completed heading is read like any whole heading: its name line becomes a tier 2 designation, no label lacks a number.
  assert.deepEqual(run(good).designation_counts,{labelled:0,unlabelled:1,labels_without_number:0,other_patient:0});
  assert.deepEqual(asBefore(asPages([good]),REQ(PN),ID).designation_counts,{labelled:0,unlabelled:0,labels_without_number:1,other_patient:null});
  // printoutClippedHeadings: the completed text and the count; the text is unchanged when nothing is read.
  assert.deepEqual(printoutClippedHeadings(good,ID),{text:clipPage({p,body:['Heart Rate: 72']}),clipped:1});
  assert.deepEqual(printoutClippedHeadings(page('ROE, JANE (9990'),ID),{text:page('ROE, JANE (9990'),clipped:0});
  assert.ok(PRINTOUT_DESIGNATION_FORMS.includes('patid_label_clipped')&&PRINTOUT_DESIGNATION_FORMS_ALL.includes('patid_label_clipped'));
});
