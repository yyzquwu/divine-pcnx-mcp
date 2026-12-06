import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {guard,canon,nameKey} from './documents.mjs';
import {ReportError,provider,openExportDialog,DIALOG_SELECTOR} from './report.mjs';
export {openExportDialog} from './report.mjs';
import {watchDownload} from './download.mjs';
import {pdfPython} from './document-pdf.mjs';
import {setInquiryDates} from './inquiry.mjs';
import {readPdfInspection,pdfPageForms,pdfReaderFailure} from './pdf-inspection.mjs';

const viewerOrigin='https://lasapcnx.netsmartcloud.com';
const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
// Patient designations a printout page may carry besides the Parameters line (DEFECT-DOCS-03/08). Any one naming
// another chart number, or the requested number with another name (nameKey), sends the printout to review. Each
// form can be switched off by removing its name here. Tier 1 = after a label; tier 2 = a whole line that is only
// the designation (uppercase LAST, FIRST with a comma, at least 4 digits), never under a staff label, because staff
// names with staff numbers look the same.
export const PRINTOUT_DESIGNATION_FORMS=Object.freeze([
 'patid_label_number',        // every "Patient Name (PATID):" label must yield a chart number (else review)
 'patid_label_name',          // Patient Name (PATID): [DOB: [date]] NAME (digits) -> that name is compared too
 'patid_label_spaced',        // Patient Name (PATID): NAME ( digits )
 'patid_label_number_first',  // Patient Name (PATID): digits [NAME]   /   (digits) NAME
 'patid_label_bare_number',   // Patient Name (PATID): NAME digits
 'patient_label','client_label','mrn_label','id_label', // Patient: / Client: / MRN: / ID#: with LAST, FIRST and a number
 'line_name_parens',          // LAST, FIRST (digits) [Episode N | - Group Note | continued]
 'line_number_slash_name',    // digits / LAST, FIRST
 // 'line_name_dash_number',  // LAST, FIRST - digits: OFF; real accepted printouts carry free text of this shape
 'patid_label_clipped',       // Patient Name (PATID): / DOB: / NAME (digits / M/D/YYYY: a name line the form's field cut
                              //   off, read as the requested patient only under printoutClippedHeadings (FINDING-DOCS-01)
]);
export const PRINTOUT_DESIGNATION_FORMS_ALL=Object.freeze([...PRINTOUT_DESIGNATION_FORMS,'line_name_dash_number']);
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
// The chart number of each "Patient Name (PATID):" label, or null: the first "(digits)" within 100 characters
// before the next label (as the heading check reads it), else a number in a tier 1 form on the label's own line.
function patidLabelNumbers(text,on){
 const at=[...text.matchAll(PATID_LABEL)].map(m=>m.index);
 return at.map((i,k)=>{const win=text.slice(i,at[k+1]??text.length),p=win.match(/^Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/);
  if(p)return p[1];const rest=win.split('\n')[0].slice('Patient Name (PATID):'.length).trim();
  return rest&&Object.entries(PATID_FORMS).filter(([f])=>on.has(f)).map(([,[rx]])=>rest.match(rx)?.slice(1).find(x=>/^\d+$/.test(x??''))).find(Boolean)||null;});
}
// [regex, index of name group, index of number group] for labelled whole lines; the label word precedes or follows.
const labelForms=label=>[[new RegExp(String.raw`^${label}[ \t]*(${NAME_UC})[ \t]*\([ \t]*(\d{3,})[ \t]*\)${SUFFIX}$`),1,2],
 [new RegExp(String.raw`^${label}[ \t]*(\d{3,})[ \t]*(?:/|${DASH})?[ \t]*(${NAME_UC})$`),2,1],
 [new RegExp(String.raw`^${label}[ \t]*(${NAME_UC})[ \t]*(?:${DASH})?[ \t]*(\d{3,})$`),1,2],
 [new RegExp(String.raw`^(${NAME_UC})[ \t]+${label}[ \t]*(\d{3,})$`),1,2]];
const LABEL_FORMS={patient_label:labelForms('Patient:'),client_label:labelForms('Client:'),mrn_label:labelForms('MRN:'),id_label:labelForms('ID#:')};
const LINE_FORMS={line_name_parens:[new RegExp(String.raw`^(${NAME_UC})[ \t]*\([ \t]*(\d{4,})[ \t]*\)${SUFFIX}$`),1,2],
 line_number_slash_name:[new RegExp(String.raw`^(\d{4,})[ \t]*/[ \t]*(${NAME_UC})$`),2,1],
 line_name_dash_number:[new RegExp(String.raw`^(${NAME_UC})[ \t]*${DASH}[ \t]*(\d{4,})$`),1,2]};
const STAFF_LABEL=/provider|signed|signature|staff|practitioner|counsel(?:or|er)|clinician|supervisor|co-?sign|entered|reviewed|approved|completed by|author|therapist|facilitator|physician|prescriber|nurse|case manager|witness|\bby\s*:|date\/time\s*:/i;
// Pure: the patient designations recognised in printout text, as [{form, tier, patid, name}] (name null when absent).
// Lines are trimmed; blank lines are skipped, so "the line before" is the previous non-blank line, across pages.
export function printoutDesignations(text,enabled=PRINTOUT_DESIGNATION_FORMS){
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
  // After a line carrying a staff label, unlabelled lines are staff (a signer, a list of staff names) until the next
  // line that carries any label (a colon).
  staff=STAFF_LABEL.test(line)||staff&&!line.includes(':');
 }
 return out;
}
// Service dates (DEFECT-DOCS-09). The original rule stays as it was: the exact label "Date of Service:" (or
// "Medication Review Date:") anywhere, then M/D/YYYY ("exact"). Each form below adds one more way the label or its
// date may be written; switch one off by removing its line. A date read in an added form that lies outside the
// requested range refuses the printout; an added-form label whose date cannot be read is ignored. Added forms are
// read only where a label is printed: at the start of a line, or (label starting with a capital) after another field
// on the same line (a colon earlier on the line, then a tab, two or more spaces or "|"); the date follows the colon
// on the same line or stands alone on the next line.
export const PRINTOUT_DATE_FORMS=Object.freeze([
 'label_any_case',        // DATE OF SERVICE: / Date Of Service: / Date of service: (first letter a capital)
 'label_spacing',         // Date of  Service: / Date of Service : (spaces or tabs inside the label or before the colon)
 'iso_date',              // <label> 2026-09-30
 'dashed_date',           // <label> 9-30-2026
 // 'label_lowercase',    // date of service: (first letter lowercase; needs label_any_case too): OFF; a wrapped
 //                       //   sentence can start a line with it ("Client's last\ndate of service: 09/15/2026.")
 // 'service_date_label', // Service Date: (Progress Note): OFF; a plan or free-text line can start the same way
]);
export const PRINTOUT_DATE_FORMS_ALL=Object.freeze([...PRINTOUT_DATE_FORMS,'label_lowercase','service_date_label']);
const dateValue=g=>String.raw`(?<${g}>\d{1,2}/\d{1,2}/\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}-\d{1,2}-\d{4})(?!\d)`;
// A whitespace run is taken whole (it starts only where a run starts, and the lookahead capture cannot backtrack),
// so a long run of spaces costs linear time. Whether the run is a field separator is decided in printoutServiceDates.
const dateLabelRx=label=>new RegExp(String.raw`(?<![ \t])(?=(?<run>[ \t]*))\k<run>(?:\|(?=(?<run2>[ \t]*))\k<run2>)?(?<label>${label.split(' ').join(String.raw`[ \t]+`)})(?<pad>[ \t]*):(?:[ \t]*${dateValue('same')}|[ \t]*\r?\n[ \t]*${dateValue('next')}[ \t\r]*$)?`,'gimd');
// The label is where a label is printed: only whitespace before it on its line, or, for a label starting with a
// capital letter, a colon earlier on the line and then a separator (a tab, two or more spaces, or "|").
function printedLabelAt(s,start,labelAt){
 const lineStart=s.lastIndexOf('\n',start-1)+1,sep=s.slice(start,labelAt);
 if(!s.slice(lineStart,labelAt).trim())return true;
 return /[A-Z]/.test(s[labelAt])&&(/[|\t]/.test(sep)||sep.length>=2)&&s.slice(lineStart,start).includes(':');
}
// Pure: every service date recognised in printout text for the printout form ('Progress Note Printout' reads Date
// of Service, any other form Medication Review Date), in text order, as [{form, iso}]. form is 'exact' for the
// original rule (and for an exactly written label with nothing readable after it), else the added forms it needed
// joined by '+'; iso is null when the date cannot be read.
export function printoutServiceDates(text,form,enabled=PRINTOUT_DATE_FORMS){
 const on=new Set(enabled),s=String(text??''),field=form==='Progress Note Printout'?'Date of Service':'Medication Review Date',out=[],exactAt=new Set();
 for(const m of s.matchAll(new RegExp(`${field}:\\s*(\\d{1,2}/\\d{1,2}/\\d{4})`,'g'))){exactAt.add(m.index);out.push({at:m.index,form:'exact',iso:iso(m[1])});}
 const labels=form==='Progress Note Printout'?[[field,null],['Service Date','service_date_label']]:[[field,null]];
 for(const [label,labelForm] of labels)for(const m of s.matchAll(dateLabelRx(label))){
  const g=m.groups,at=m.indices.groups.label[0];
  if(exactAt.has(at)||!printedLabelAt(s,m.index,at))continue; // the original rule already read this label, or not a printed label
  const words=g.label.replace(/[ \t]+/g,' '),need=[labelForm,words!==label&&'label_any_case',/^[a-z]/.test(words)&&'label_lowercase',(words!==g.label||g.pad!=='')&&'label_spacing'].filter(Boolean);
  if(!need.every(f=>on.has(f)))continue;
  const raw=g.same??g.next,dateForm=!raw||raw.includes('/')?null:/^\d{4}-/.test(raw)?'iso_date':'dashed_date';
  if(!need.length&&raw&&!dateForm)continue; // only the original rule reads an exact label with M/D/YYYY
  let value=null;
  if(raw&&(!dateForm||on.has(dateForm))){const p=raw.split(/[/-]/),[y,mo,d]=dateForm==='iso_date'?p:[p[2],p[0],p[1]];
   if(+mo>=1&&+mo<=12&&+d>=1&&+d<=31)value=`${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}`;}
  out.push({at,form:(value&&dateForm?[...need,dateForm]:need).join('+')||'exact',iso:value});
 }
 return out.sort((a,b)=>a.at-b.at).map(({form,iso})=>({form,iso}));
}
// Clipped headings (FINDING-DOCS-01, Dec 5 2026). A heading prints as four lines: "Patient Name (PATID):", "DOB:",
// "NAME (digits)" and the birth date. For a long name the form's field cuts the name line off: "NAME (digits" with no
// closing bracket and the last digits missing. Such a line is read as the requested patient only when all hold:
// (1) NAME equals the requested name under nameKey (as the Parameters Selected name is compared); (2) the printed
// digits, at least 2, are the leading part of the requested number; (3) the next line is a date alone (M/D/YYYY);
// (4) the printout has a "Parameters Selected:" line and every one reads "Patient: NAME (digits)" with the whole
// requested number and the requested name. The layout must be exactly those four lines (each trimmed).
// Pure: the text with each such name line completed to "NAME (requested number)", and how many were completed. Anything
// else, a heading with a closing bracket included, is left as printed and decided as before.
const CLIPPED_NAME_LINE=/^([^()]*?)[ \t]*\((\d+)$/,DATE_ALONE=/^\d{1,2}\/\d{1,2}\/\d{4}$/,PARAMS_PATIENT=/Parameters Selected:\s*Patient:\s*([^\n]*?)\s*\((\d+)\)/g;
export function printoutClippedHeadings(text,identity){
 const s=String(text??''),want=identity?.patid,name=identity?.name,none={text:s,clipped:0};
 if(typeof want!=='string'||!/^\d+$/.test(want)||typeof name!=='string'||!/\p{L}/u.test(name))return none;
 const marks=s.match(/Parameters Selected:/g)?.length??0,params=[...s.matchAll(PARAMS_PATIENT)];
 if(!marks||params.length!==marks||!params.every(m=>canon(m[2])===want&&nameKey(m[1])===nameKey(name)))return none;
 const lines=s.split('\n');let clipped=0;
 for(let i=0;i+3<lines.length;i++){
  if(lines[i].trim()!=='Patient Name (PATID):'||lines[i+1].trim()!=='DOB:'||!DATE_ALONE.test(lines[i+3].trim()))continue;
  const m=lines[i+2].trim().match(CLIPPED_NAME_LINE);
  if(!m||!/\p{L}/u.test(m[1])||nameKey(m[1])!==nameKey(name)||m[2].length<2||!want.startsWith(m[2]))continue;
  lines[i+2]=lines[i+2].replace(/\s+$/,'')+want.slice(m[2].length)+')';clipped++;
 }
 return clipped?{text:lines.join('\n'),clipped}:none;
}
export function verifyPrintout(pages,v,identity,{forms=PRINTOUT_DESIGNATION_FORMS,dateForms=PRINTOUT_DATE_FORMS,inspection}={}){
 // A clipped heading that printoutClippedHeadings reads as the requested patient is decided as the completed heading;
 // clipped_headings_accepted says how many (identity then rests on the name, a partial number and the parameters line).
 const printed=pages.map(p=>p.text).join('\n'),{text,clipped}=new Set(forms).has('patid_label_clipped')?printoutClippedHeadings(printed,identity):{text:printed,clipped:0},rx=/Parameters Selected:\s*Patient:\s*([^\n]*?)\s*\((\d+)\),\s*Date Range:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/g,params=[...text.matchAll(rx)];
 const ids=[...text.matchAll(/Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/g)].map(m=>canon(m[1]));
 const providers=[...text.matchAll(/Provider:\s*([^\n]+)/g)].map(m=>m[1].trim());
 const on=new Set(forms),found=printoutDesignations(text,forms),labelIds=on.has('patid_label_number')?patidLabelNumbers(text,on):[];
 const other=d=>canon(d.patid)!==identity.patid||d.name!==null&&nameKey(d.name)!==nameKey(identity.name);
 const before=params.length>0&&params.every(m=>canon(m[2])===identity.patid&&nameKey(m[1])===nameKey(identity.name))&&ids.length>0&&ids.every(p=>p===identity.patid)&&providers.length>0&&providers.every(s=>s===provider)&&text.includes(v.form.toUpperCase());
 // Every heading label must yield the requested number (DEFECT-DOCS-03), and no other designation may name another
 // patient (DEFECT-DOCS-08). Both only add refusals to the checks above.
 const unnumbered=labelIds.filter(x=>x===null).length,mismatched=before?found.filter(other).length+labelIds.filter(x=>x!==null&&canon(x)!==identity.patid).length:null;
 const identity_ok=before&&unnumbered===0&&mismatched===0;
 const ranges_ok=params.length>0&&params.every(m=>iso(m[3])===v.start_date&&iso(m[4])===v.end_date);
 // Dates read by the original rule decide dates_ok and document_dates as before; a date read in an added form
 // (DEFECT-DOCS-09) can only refuse, when it lies outside the requested range.
 const field=v.form==='Progress Note Printout'?'Date of Service':'Medication Review Date',served=printoutServiceDates(text,v.form,dateForms),inRange=d=>d>=v.start_date&&d<=v.end_date;
 const dates=served.filter(d=>d.form==='exact'&&d.iso!==null).map(d=>d.iso),added=served.filter(d=>d.form!=='exact'&&d.iso!==null).map(d=>d.iso);
 // A page with paint outside its text layer (pdfPageForms, DEFECT-DATAIN-14) was not fully inspected, so the printout is
 // neither identity- nor date-verified. Without inspection facts, or when they are unavailable, nothing changes.
 const unseen=inspection?.pages_recognised>0;
 return {identity_ok:identity_ok&&!unseen,dates_ok:!unseen&&ranges_ok&&dates.length>0&&dates.every(inRange)&&added.every(inRange),date_field:field,document_dates:[...new Set(dates)],parameters_verified:ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text),designation_counts:{labelled:found.filter(d=>d.tier===1).length,unlabelled:found.filter(d=>d.tier===2).length,labels_without_number:unnumbered,other_patient:mismatched},clipped_headings_accepted:clipped,service_date_counts:{added_forms:added.length,added_out_of_range:added.filter(d=>!inRange(d)).length,unread:served.filter(d=>d.iso===null).length},...(inspection===undefined?{}:{page_inspection:inspection})};
}
// Note fields (DEFECT-DOCS-10). The original reader took the text after the first "<Label>:" anywhere in the note
// (exact letter case, also inside a longer label), and when nothing followed on that line, the next non-blank line
// whatever it was. Each rule below narrows that; switch one off by removing its line (with none, the original reader).
export const PRINTOUT_NOTE_FIELD_RULES=Object.freeze([
 'whole_label',         // the label counts only where a label is printed: at the start of a line, or after a colon, a
                        //   tab, two or more spaces or "|" on its line; never inside a longer label ("Prior Program:")
 'label_after_field',   // also after a single space when the text before it on its line holds a colon, i.e. another
                        //   field: "<Other Label>: <value> Service Type: <value>" (measured in 61 saved notes, where
                        //   two form columns were extracted onto one line)
 'original_fallback',   // a note with no whole label (in any recognised case) reads the field as the original reader
                        //   did, from the first exact label anywhere; "Prior Program: Beta" alone still gives "Beta"
 'value_not_label',     // a value on the label's own line that begins with another known label is no value: null
                        //   ("Note Type: Service Type: Counseling" -> note type null, service type Counseling)
 'next_line_not_label', // a value taken from the next line is no value when that line begins like a label ("Service
                        //   Type: ...", "Heart Rate: 72", the "Final - Electronically Signed:" line): null
 'label_any_case',      // NOTE TYPE: / Note type: (first letter a capital), read only when the note has no exact label
 // 'label_lowercase',  // note type: (first letter lowercase; needs label_any_case): OFF; a wrapped sentence can start
 //                     //   a line with it ("... enrolled in the\nprogram: ...")
]);
export const PRINTOUT_NOTE_FIELD_RULES_ALL=Object.freeze([...PRINTOUT_NOTE_FIELD_RULES,'label_lowercase']);
const NOTE_LABELS=['Program Completing Form','Program','Service Type','Note Type','Service Start Time','Service End Time','Provider Name','Date of Service','Medication Review Date','Final - Electronically Signed','Draft - Electronically Signed'];
const KNOWN_LABEL=new RegExp(String.raw`^(?:${NOTE_LABELS.join('|')})[ \t]*:`,'i'),LABEL_LIKE=/^[A-Za-z][A-Za-z ()#\/-]*:/;
// Pure: the value of one note field in a note's text, or null. The exact label is preferred; another letter case is
// looked for only when no exact label is found (label_any_case); with neither, the original reader (original_fallback).
// The value is the rest of the label's line, trimmed; when that is empty, the next non-blank line, trimmed.
export function printoutNoteField(text,label,rules=PRINTOUT_NOTE_FIELD_RULES){
 const on=new Set(rules),s=String(text??'');
 const whole=i=>{if(!on.has('whole_label'))return true;const before=s.slice(s.lastIndexOf('\n',i-1)+1,i);
  return /(?:^|\t| {2}|\||:)[ \t]*$/.test(before)||on.has('label_after_field')&&/:.*[^ \t] $/.test(before);};
 const find=(flags,ok)=>{for(const m of s.matchAll(new RegExp(`${label}:`,flags)))if(ok(m[0])&&whole(m.index))return m;return null;};
 const m=find('g',()=>true)??(on.has('label_any_case')?find('gi',w=>w!==`${label}:`&&(/^[A-Z]/.test(w)||on.has('label_lowercase'))):null);
 if(!m)return on.has('whole_label')&&on.has('original_fallback')?s.match(new RegExp(`${label}:\\s*([^\\n]+)`))?.[1]?.trim()||null:null;
 const at=m.index+m[0].length,eol=s.indexOf('\n',at),same=s.slice(at,eol<0?s.length:eol).trim();
 if(same)return on.has('value_not_label')&&KNOWN_LABEL.test(same)?null:same;
 for(let p=eol;p>=0;){const q=s.indexOf('\n',p+1),line=s.slice(p+1,q<0?s.length:q).trim();
  if(line)return on.has('next_line_not_label')&&(LABEL_LIKE.test(line)||KNOWN_LABEL.test(line))?null:line;p=q;}
 return null;
}
// Note boundaries (DEFECT-DOCS-11). The original rule stays: a note starts at the top of each page that holds a
// service-date line. Each form below adds a start part-way down a page, only on positive evidence; switch one off by
// removing its line (with none, the original rule). A note that starts part-way down a page shares that page with
// the note before it; it carries first_page_note (its position among the notes on its first page, 2 or more) and a
// document_ref ending in ":n<position>", so references never repeat.
export const PRINTOUT_NOTE_SPLIT_FORMS=Object.freeze([
 'shared_page',         // a second (third, ...) service-date line on a page starts another note at the start of its line
 'signed_before_start', // a note-start page that shows, above its first service-date line, a "Final - Electronically
                        //   Signed:" or "Draft - Electronically Signed:" label that the previous note does not hold: the
                        //   previous note ends there and this note starts at the start of its service-date line
]);
const SIGNATURE_LABELS=['Final - Electronically Signed:','Draft - Electronically Signed:'];
const lineStartAt=(s,i)=>s.lastIndexOf('\n',i-1)+1;
// The text of pages from note start a to note start b (or the end), and the 1-based last page. Starts at the top of a
// page are joined exactly as the original rule joined whole pages.
function noteSpan(pages,a,b){
 const end=b?b.page:pages.length;
 if(!a.at&&!b?.at)return {text:pages.slice(a.page,end).map(p=>p.text).join('\n'),last:end};
 if(b?.page===a.page)return {text:String(pages[a.page].text).slice(a.at,b.at),last:a.page+1};
 const parts=[a.at?String(pages[a.page].text).slice(a.at):pages[a.page].text,...pages.slice(a.page+1,end).map(p=>p.text)];
 if(b?.at)parts.push(String(pages[b.page].text).slice(0,b.at));
 return {text:parts.join('\n'),last:b?.at?b.page+1:end};
}
// Pure: where each note of a printout starts, as [{page (0-based), at (character offset in that page's text, 0 = the
// top of the page), note (position among the notes on that page, 1 = the note at its top or the first one on it)}].
export function printoutNoteStarts(pages,form,splitForms=PRINTOUT_NOTE_SPLIT_FORMS){
 const on=new Set(splitForms),field=form==='Progress Note Printout'?'Date of Service':'Medication Review Date',src=`${field}:\\s*\\d{1,2}/\\d{1,2}/\\d{4}`,starts=[];
 pages.forEach((p,i)=>{
  if(!new RegExp(src).test(p.text))return;
  const t=String(p.text),hits=[...t.matchAll(new RegExp(src,'g'))];let at=0;
  if(on.has('signed_before_start')&&starts.length){const cut=lineStartAt(t,hits[0].index),above=t.slice(0,cut),before=noteSpan(pages,starts.at(-1),{page:i,at:0}).text;
   if(cut>0&&SIGNATURE_LABELS.some(l=>above.includes(l)&&!before.includes(l)))at=cut;}
  const add=at=>{const prev=starts.at(-1);starts.push({page:i,at,note:at?(prev.page===i?prev.note:1)+1:1});};
  add(at);
  if(on.has('shared_page'))for(const h of hits.slice(1)){const prev=starts.at(-1),line=lineStartAt(t,h.index);add(line>prev.at?line:h.index);}
 });
 return starts;
}
export function describePrintout(pages,form,sha,{fieldRules=PRINTOUT_NOTE_FIELD_RULES,splitForms=PRINTOUT_NOTE_SPLIT_FORMS}={}){
 const field=form==='Progress Note Printout'?'Date of Service':'Medication Review Date',starts=printoutNoteStarts(pages,form,splitForms);
 return starts.map((a,k)=>{const {text,last:end}=noteSpan(pages,a,starts[k+1]),i=a.page,value=label=>printoutNoteField(text,label,fieldRules),ds=text.match(new RegExp(`${field}:\\s*([^\\n]+)`))?.[1]?.trim().match(/\d{1,2}\/\d{1,2}\/\d{4}/)?.[0],sig=text.match(/Final - Electronically Signed:\s*(\d{2}\/\d{2}\/\d{4});\s*([^\n]+)\s*Date\/Time:\s*([^\n]+)/);
  return {document_ref:`${sha}:p${i+1}-${end}${a.at?`:n${a.note}`:''}`,source_record_id:null,document_type:form,first_page:i+1,last_page:end,service_date:field==='Date of Service'&&ds?iso(ds):null,document_date:ds?iso(ds):null,date_basis:field,site:value(form==='Progress Note Printout'?'Program':'Program Completing Form'),episode:null,service_type:value('Service Type'),note_type:value('Note Type'),service_start_time:value('Service Start Time'),service_end_time:value('Service End Time'),provider_name:value('Provider Name'),status:sig?'Final':/Draft - Electronically Signed:\s*\d{2}\//.test(text)?'Draft':null,finalized_date:sig?iso(sig[1]):null,finalized_time:sig?.[2].trim()||null,finalized_by:sig?.[3].trim()||null,...(a.at?{first_page_note:a.note}:{})};
 });
}
// Page reads include only the documents covering those PDF pages, including continuations. Page ranges must increase
// without overlap, except that a note marked as starting part-way down a page (first_page_note, DEFECT-DOCS-11) may
// begin on the page where the note before it ends, numbered one after the note before it on that page.
export function pagePrintoutMetadata(d,{limit=50,offset=0}={}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 if(!Array.isArray(d?.pages)||d.documents!==undefined&&!Array.isArray(d.documents))throw new ReportError('SOURCE_CHANGED','Saved printout page metadata is invalid.',409);
 const derived=d.documents===undefined;
 if(derived&&(!['Progress Note Printout','Patient Medications Printout'].includes(d.form)||!/^([a-f0-9]{64})$/.test(d.pdf?.sha256||'')))throw new ReportError('SOURCE_CHANGED','Legacy printout provenance is incomplete.',409);
 const docs=derived?describePrintout(d.pages,d.form,d.pdf.sha256):d.documents;
 let end=0,prev=null;
 for(const m of docs){
  const shared=!!m&&prev!==null&&m.first_page===end&&Object.hasOwn(m,'first_page_note')&&m.first_page_note===(prev.first_page===end&&Object.hasOwn(prev,'first_page_note')?prev.first_page_note:1)+1;
  if(!m||!Number.isInteger(m.first_page)||!Number.isInteger(m.last_page)||m.first_page<=end&&!shared||m.last_page<m.first_page||m.last_page>d.pages.length)throw new ReportError('SOURCE_CHANGED','Saved printout metadata has invalid or overlapping page references.',409);
  end=m.last_page;prev=m;
 }
 const first=offset<d.pages.length?offset+1:null,last=first===null?null:Math.min(d.pages.length,offset+limit);
 const fields=['document_ref','source_record_id','document_type','first_page','last_page','service_date','document_date','date_basis','site','episode','service_type','note_type','service_start_time','service_end_time','provider_name','status','finalized_date','finalized_time','finalized_by','first_page_note'];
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
// Dec 3 2026 (DEFECT-DOCS-12, as REPORT_VIEWER_BINDING in download.mjs for the report viewer): only a popup that fires after this
// printout's Process click is called is its viewer; one delivered before is skipped by the wait's predicate and the wait goes on
// to the same deadline. Only synchronous code runs between registering the wait and calling the click, so with Playwright no popup
// can be delivered in that gap: this changes nothing observable today. A popup that arrives after the click call and before the
// printout's own viewer is still taken (it cannot be told apart by timing).
export const PRINTOUT_VIEWER_BINDING=true;
export async function openPrintoutViewer(p,{timeout=120000,bound=PRINTOUT_VIEWER_BINDING}={}){
 let processClicked=false;
 const popup=p.waitForEvent('popup',{timeout,...(bound?{predicate:()=>processClicked}:{})});popup.catch(()=>{});
 const button=p.getByRole('button',{name:'Process',exact:true});
 processClicked=true;
 await button.click();
 return await popup;
}
// The printout's PDF text through pdf_text.py --inspect: its stdout. FINDING-PDF-01 (Dec 5 2026): a run that ends with an exit
// status (which used to reach the job as a bare number in its code) is refused with a named code and a message saying what
// happened and what to do (pdfReaderFailure); every other failure (a named Node code such as ENOENT, a time-out) is rethrown
// unchanged. The options exist for tests; printout() uses the defaults.
export async function readPrintoutPdf(file,{python=pdfPython(),script=fileURLToPath(new URL('./pdf_text.py',import.meta.url)),timeout=30000,maxBuffer=24*1024*1024}={}){
 try{return (await promisify(execFile)(python,[script,file,'--inspect'],{windowsHide:true,timeout,maxBuffer})).stdout;}
 catch(e){const f=pdfReaderFailure(e);if(f)throw new ReportError(f.code,f.message,f.status);throw e;}
}
export async function printout(r,v,id,dir,identity,update){
 const p=r.page,med=v.form==='Patient Medications Printout',field=p.getByRole('textbox',{name:med?'Patient Name (PATID) search':'PATID search',exact:true});
 guard(p);const patient=await field.inputValue();
 if(canon(patient.match(/\((\d+)\)/)?.[1]||'')!==identity.patid)throw new ReportError('IDENTITY_MISMATCH','Printout patient differs from the verified chart.',409);
 await p.getByRole('button',{name:`${med?'Provider':'Select Provider(s)'} Clear`,exact:true}).click();
 await p.getByRole('option',{name:provider,exact:true}).click();
 const selected=await p.getByRole('option').evaluateAll(es=>es.filter(e=>e.classList.contains('ui-state-highlight')).map(e=>e.textContent.trim()));
 if(selected.length!==1||selected[0]!==provider)throw new ReportError('SCOPE_MISMATCH','Printout provider did not match Divine.',409);
 await setInquiryDates(p,p.getByRole('textbox',{name:'Start Date date',exact:true}),p.getByRole('textbox',{name:'End Date date',exact:true}),v.start_date,v.end_date);
 guard(p);if(await field.inputValue()!==patient)throw new ReportError('IDENTITY_MISMATCH','Printout patient changed before generation.',409);
 update('Generating the patient-specific source printout');
 let viewer,download;
 try{
  viewer=await openPrintoutViewer(p);
  await viewer.waitForURL(`${viewerOrigin}/AvatarNX-ReportViewer/View.aspx?**`,{timeout:120000,waitUntil:'domcontentloaded'});
  if(new URL(viewer.url()).origin!==viewerOrigin)throw new ReportError('UNVERIFIED_ORIGIN','Report viewer origin was not approved.',403);
  const frame=viewer.frameLocator('#Viewer');await frame.getByRole('button',{name:'Export',exact:true}).waitFor({state:'visible',timeout:180000});
  await openExportDialog(frame);await frame.locator('#FormatOptions').selectOption({label:'Adobe Acrobat (PDF)'});
  download=watchDownload(r.ctx,120000);await frame.getByRole('button',{name:'Ok',exact:true}).click();const dl=await download.promise;
  if(new URL(dl.url()).origin!==viewerOrigin)throw new ReportError('UNVERIFIED_ORIGIN','Download did not come from the approved report viewer.',403);
  await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.pdf`);await dl.saveAs(file);const b=await readFile(file);
  if(b.length<100||b.length>20*1024*1024||b.subarray(0,5).toString()!=='%PDF-')throw new ReportError('INVALID_DOWNLOAD','Printout was not a supported PDF.',502);
  const stdout=await readPrintoutPdf(file);
  const pages=JSON.parse(stdout.split('\n').find(s=>s.startsWith('PCNX_PDF_JSON='))?.slice(14)||'null');if(!Array.isArray(pages))throw new ReportError('PDF_TEXT_UNAVAILABLE','PDF text extraction failed; original retained.',502);
  const verification=verifyPrintout(pages,v,identity,{inspection:pdfPageForms(readPdfInspection(stdout),pages.length)});
  const data={action:'printout',form:v.form,identity,request:{patient,provider,start_date:v.start_date,end_date:v.end_date,verified_before_generation:true},pdf:{source_file:file,bytes:b.length,sha256:createHash('sha256').update(b).digest('hex'),source_origin:viewerOrigin},document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok,verification,pages,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['A patient/date-specific printout does not establish all chart or medication history.','Clinical date and identity checks are retained separately from report parameter checks.']}};
  data.documents=describePrintout(pages,v.form,data.pdf.sha256);
  await writeFile(path.join(dir,`${id}.printout-review.json`),JSON.stringify(data,null,2));
  if(!verification.identity_ok||!verification.dates_ok)throw new ReportError('DOCUMENT_IDENTITY_REVIEW','PDF identity/date labels require review; the original is retained privately and has not been accepted as a verified document.',422);
  return data;
 }finally{download?.dispose();if(viewer&&!viewer.isClosed()&&(!r.preserveTaskReview||!await viewer.locator(DIALOG_SELECTOR).count()))await viewer.close().catch(()=>{});}
}
