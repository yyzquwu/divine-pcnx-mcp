import {mkdir,writeFile,mkdtemp,copyFile,unlink,rmdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {canon,explicitPatientIdsMatch,guard,nameKey,patientIdFields,patientLabelIdentity,patientNameFields,printoutFieldAt,qualifiedIdentityRole,sameChartPatient,savedChartIdentityMatches,validPatid} from './documents.mjs';
import {ReportError,provider,dateText,openExportDialog,HOME_BLOCKERS} from './report.mjs';
export {openExportDialog} from './report.mjs';
import {setInquiryDates} from './inquiry.mjs';
import {viewerOrigin,viewerUrl,watchReportViewer} from './report-viewer-proof.mjs';
import {inspectPrintout,readPrintout} from './printout-io.mjs';

const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
const date=String.raw`\d{1,2}/\d{1,2}/\d{4}`;
const dateField=form=>form==='Progress Note Printout'?'Date of Service':'Medication Review Date';
const clock=String.raw`:[0-5]\d(?::[0-5]\d)?`;
const time=String.raw`(?:(?:0?[1-9]|1[0-2])${clock}[^\S\r\n]*(?:AM|PM)|(?:[01]?\d|2[0-3])${clock})`;
const weekdays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const dateValue=new RegExp(String.raw`^(${date})(?:(?:[^\S\r\n]+|,[^\S\r\n]*)(${time})(?:[^\S\r\n]*[-\p{Pd}−][^\S\r\n]*(${time}))?|[^\S\r\n]+\((${weekdays.join('|')})\)|(?:[^\S\r\n]*[-\p{Pd}−][^\S\r\n]*|[^\S\r\n]+(?:to|through|thru)[^\S\r\n]+)(${date}))?$`,'iu');
const legacyDateValue=new RegExp(String.raw`^\s*(${date})(?![\p{L}\p{N}/]|[^\S\r\n]*(?:[-/,;|]|to\b)[^\S\r\n]*\d{1,4}[/.-])`,'iu');
const serviceFields=String.raw`Date\s+of\s+Service|Service\s+Date(?:[ \t]*/[ \t]*Time)?|DOS`;
const medicationField=String.raw`Medication\s+Review\s+Date`;
const clinicalField=`${serviceFields}|${medicationField}`;
const fieldSeparator=String.raw`(?:\s*[:=#]|\s+[-\p{Pd}−](?=\s|$)|\s+(?=\d{1,4}[/.-]))`;
const visitField=String.raw`(Location|Duration|(?:Service )?(?:Start|End) Time|CPT Code)[ \t]*[:=][ \t]*`;
const neighboringField=new RegExp(String.raw`[^\S\r\n]+(?=(?:${clinicalField}|Provider(?: Name)?|Program(?: Completing Form)?|DOB|Date of Birth|Age|Phone|Telephone|Service (?:Type|Start Time|End Time)|Note(?: Type)?|Chart(?=[ \t]*#))\b${fieldSeparator}|${visitField})`,'iu');
const namedDate=String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?[ \t]+\d{1,2}\b`;
const continuedDate=new RegExp(String.raw`^(?:(?:[-\p{Pd}−/,;|+&]|(?:to|through|thru|until|and|or)\b)(?:$|[ \t]*(?:\d{1,4}[/.-]|${namedDate}))|\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$|${namedDate}(?:,?[ \t]+\d{4})?$)`,'iu');
const rescheduledDos=new RegExp(String.raw`^DOS[ \t]+${date}[ \t]+was[ \t]+(?:rescheduled|canceled|cancelled)\b`,'i');
const visitDetail=new RegExp(String.raw`(?:^|[^\S\r\n]+)${visitField}`,'gi');
const timeValue=new RegExp(String.raw`^${time}$`,'iu');
const visitValue={duration:/^\d{1,4}(?:\s*min(?:ute)?s?)?$/i,'cpt code':/^[a-z0-9]{5}$/i};
const dateInValue=new RegExp(String.raw`\b(?:\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{1,4})?|${namedDate})`,'iu');
function dateBoundary(line){
 const neighbor=line.search(neighboringField);
 return Math.min(neighbor<0?line.length:neighbor,patientNameFields(line)[0]?.index??line.length,patientIdFields(line)[0]?.index??line.length);
}
function visitDetailsAgree(tail){
 for(const match of tail.matchAll(visitDetail)){
  const rest=tail.slice(match.index+match[0].length),value=rest.slice(0,dateBoundary(rest)).trim();
  const field=match[1].toLowerCase();
  if(field==='location'? !value||dateInValue.test(value) : !(visitValue[field]??timeValue).test(value))return false;
 }
 return true;
}
const meridiem=s=>s.match(/(?:AM|PM)$/i)?.[0]?.toUpperCase();
function seconds(s){
 const [h,m,n=0]=s.match(/\d+/g).map(Number),period=meridiem(s);
 return ((period?h%12+(period==='PM'?12:0):h)*60+m)*60+n;
}
function dateContinues(next,after){
 return continuedDate.test(next.trim())||continuedDate.test((next+' '+after).trim());
}
function clinicalDateValue(tail){
 const [line,next='',after='']=tail.trimStart().split(/\r?\n\s*/,3),end=dateBoundary(line);
 const parsed=line.slice(0,end).trim().match(dateValue);
 if(!parsed||dateContinues(next,after)||
    !visitDetailsAgree(line.slice(end).trimStart()))return null;
 const [,day,start,finish,weekday,lastDay]=parsed;
 if(lastDay&&iso(lastDay)!==iso(day))return null;
 if(weekday&&weekdays[new Date(iso(day)).getUTCDay()]?.toLowerCase()!==weekday.toLowerCase())return null;
 if(finish&&(!!meridiem(start)!==!!meridiem(finish)||seconds(finish)<seconds(start)))return null;
 return day;
}
function clinicalDateFields(text,field){
 const labels=field==='Date of Service'?serviceFields:medicationField;
 const label=new RegExp(String.raw`\b(?:${labels})\b${fieldSeparator}`,'giu');
 return [...text.matchAll(label)].filter(m=>printoutFieldAt(text,m.index)&&!rescheduledDos.test(text.slice(m.index)))
  .map(m=>({at:m.index,day:clinicalDateValue(text.slice(m.index+m[0].length))}));
}
export function legacyPrintoutDates(pages,field){
 const dates=pages.map(p=>p.text).join('\n').split(field+':').slice(1).map(value=>value.match(legacyDateValue)?.[1]);
 return dates.length>0&&dates.every(Boolean)?[...new Set(dates.map(iso))]:null;
}
const matchingPatient=(text,identity)=>sameChartPatient(patientLabelIdentity(text),identity);
const identityContinuation=/^\s*(?:[([]\s*(?:\d|PATID\b|MRN\b|ID\b)|ID\s*[:=#]|(?:DOB|Age|Phone|Telephone):)/i;
const headingName=String.raw`(?:[/|]\s*)?([\p{L}][\p{L}\p{M}.,'’ -]{0,100}?(?:[ ,]+\d{1,2}(?:st|nd|rd|th))?)`;
const bracketNumber=String.raw`(?:(?:PATID|ID)\s*[:=#]?\s*|#\s*)?(\d+(?:-\d+)?)`;
const bracketId=String.raw`(?:\(\s*${bracketNumber}\s*\)|\[\s*${bracketNumber}\s*\]|\{\s*${bracketNumber}\s*\}|<\s*${bracketNumber}\s*>)`;
const nativeTuple=new RegExp(String.raw`^${headingName}\s*${bracketId}(.*)$`,'iu');
const labelledTuple=new RegExp(String.raw`^${headingName}\s+(PATID|MRN|Medical Record Number|Chart(?:\s+ID)?|(?:(?:Patient|Client)\s+)?ID)(?:\s*(?:#\s*[:=]?|[:=])\s*|\s+)(?:${bracketId}|(\d+)\b)(.*)$`,'iu');
const bareTuple=new RegExp(String.raw`^${headingName}(?:\s*([#/:;]|\s+No\.)\s*|\s+(?:[-–—]\s+)?)(\d+)\b(.*)$`,'iu');
const firstChartId=new RegExp(String.raw`^(?:${bracketId}(?=\s|\p{L}|[;|:,/])|#?\s*(\d+)(?=\s|[;|:,/]\s*\p{L}))\s*(?:[-–—;|:,/]\s*(?=\p{L}))?`,'iu');
const completeHeadingName=new RegExp(String.raw`^${headingName}$`,'iu');
const wrappedHeadingId=/^(?:[([]\s*)?\d+\s*[)\]]/;
const shortNameLabel=/^(?:Patient|Client)\s*[:=]$/i;
const displayName=/^\p{Lu}[\p{L}\p{M}.'’-]*(?:[ ,]+\p{Lu}[\p{L}\p{M}.'’-]*)*$/u;
const adjacentDob=new RegExp(String.raw`^DOB:\s*(?:${date})?$`,'i');
const pageChrome=/^(?:PROGRESS NOTE PRINTOUT|PATIENT MEDICATIONS PRINTOUT)(?:\s+(?:[-–]\s+)?\(?continued\)?)?$/i;
const pageNumberToken=String.raw`(?:Page|Pg\.?)\s+\d+(?:\s*(?:of|\/)\s*\d+)?`;
const pageNumber=new RegExp(`^${pageNumberToken}$`,'i');
const printedAt=new RegExp(String.raw`^Printed:\s*${date}(?:\s+${time})?$`,'iu');
const countLabel=/^(?:(?:Treatment Plan )?Problem|(?:Group|Individual) Session|Episode|Goal|Objective|Intervention|Phase|Naltrexone|(?:Total )?(?:Units|Minutes|Hours)|(?:Urine|Blood|Saliva|Hair) (?:Drug|Toxicology) Screen|Drug Test|Urinalysis|(?:ASAM )?Dimension|Stage of Change|Level of Care|Group Counseling|Case Management|Crisis Intervention)$/i;
const countedNarrative=/^(?:Client|Patient) (?:Attended|Completed|Discussed|Reported|Participated in) \p{L}/iu;
const staffCredential=/(?:[ ,]+(?:LMFT|LCSW|LPCC|LPC|RN|LVN|LPN|PsyD|Ph\.?D\.?|M\.?D\.?|NP|CADC(?:-[IV]+|-CAS)?|RADT(?:-[IV]+)?|SUDCC|AMFT|ACSW|LAADC|MSW))+$/;
const staffTitle=/^(?:Dr\.|Counselor|Signed by)\s+/i;
const episodeLabel=String.raw`Episode\s+(?:Number|No\.?|ID|Status|Opened|Admit Date)`;
const episodeSeparator=String.raw`(?:\s*(?:#\s*[:=]?|[:=])\s*|\s+)`;
const careSetting=String.raw`(?:Intensive )?Outpatient(?: Services| Program)?|Residential(?: \d\.\d)?|Inpatient|IOP|OP|ODF|OTP|RBH`;
const episodeKey=String.raw`(?:Ep\.?|Epi\.?|Episodes?(?:\s+(?:Number|Num\.?|No\.?|ID))?)`;
const episodeField=new RegExp(String.raw`^\(?(?:${episodeLabel}(?=$|[\s:.=#])|${episodeKey}(?=\s*(?:[:=#]|\d|One\b|Two\b|Three\b)))`,'i');
const episodeIndex=String.raw`(?:All(?:\s+Episodes)?|One|Two|Three|\(\s*\d+\s*\)|\[\s*\d+\s*\]|\d+(?:\s+of\s+\d+)?)`;
const statusValue=String.raw`Open|Closed|Active|Inactive`;
const episodeValue=String.raw`(?:All Episodes|${episodeKey}${episodeSeparator}${episodeIndex}|Episode\s+(?:Opened|Admit Date)${episodeSeparator}${date}|Episode\s+Status${episodeSeparator}(?:${statusValue}))`;
const episodeToken=String.raw`(?:\(${episodeValue}\)|${episodeValue})`;
const annotationEnd=String.raw`(?=$|[\s.,;|])`;
const episodeAnnotation=new RegExp(`^${episodeToken}(?=:|$|[\s.,;|])`,'i');
const episodeMetadata=new RegExp(String.raw`^(?:${episodeToken}|(?:${episodeLabel}|Episode)\s*[:=#])$`,'i');
const headingAnnotation=new RegExp(String.raw`^(?:${pageNumberToken}|${episodeToken}|(?:(?:Progress|Group|Individual) Note|Medication Review)(?:\s+Printout)?|\(?(?:(?:Active|Inactive)\s+)?(?:${careSetting}|\p{L}+ Outpatient|\b${statusValue})\)?|Intake|Treatment Plan|(?:Group|Individual) Session|\(?(?:Continued from previous page|continued|cont(?:['’]d|\.))\)?|(?:Female|Male|[MF])(?:[, ]+\d{1,3})?|\d{1,3}\s+(?:yrs\.?|y/o)|(?:Day|Phase)\s+\d{1,3}|(?:LOC|ASAM)\s+\d\.\d|Counselor\s+\p{Lu}[\p{L}'’-]*|(?:(?:Admit(?:ted| Date)?|Admission(?: Date)?|Start|Opened|Discharge(?: Date)?|Seen|Printed)${episodeSeparator})?${date}(?:\s+${time})?|\*)${annotationEnd}`,'iu');
const structuredHeadingTail=/^\p{Lu}[\p{L}\p{M} .\/-]{0,42}\s*[:=]/u;
const descriptiveHeadingTail=/^\p{Lu}[\p{L}\p{M} .\/-]{0,42}\s*[:=]\s*\p{L}[\p{L}\p{M} .'’/&-]*$/u;
const descriptiveHeadingFields=tail=>tail.split(/[|;]/).every(field=>descriptiveHeadingTail.test(field.trim()));
const firstHeadingSeparator=/^(.*?)((?:\s*[|;•]\s*|\s+[/–—-]\s+).+)$/u;
const titleCaseField=/^\p{Lu}\p{Ll}+/u;
const headingLead=new RegExp(String.raw`^(?:(?:Name|Re|Chart|Patient)\s*[:=]\s*|${pageNumberToken}\s+)`,'i');
const subjectLead=/^(?:Name|Chart|Patient)\s*[:=]/i;
const headingField=/^(?:(?:Primary |Assigned )?Counselor|(?:Treatment|Care) Team|Clinician|Staff|Case Manager|Therapist|Nurse|Room|Bed|Wing|Diagnosis|Dx|Payer|Funding|Language|Allergies|Status|Site|Facility|LOS|Insurance|Medi-Cal|Unit|LOC|Level of Care)\s*[:=]/i;
const chartLabel=String.raw`PATID(?:-EP)?|(?:Patient|Client|Member)\s+ID(?:\s+Number)?|(?:Patient|Client)(?=\s*#)|ID|MRN(?:\s+No\.?)?|MR(?=\s*#)|Chart(?:\s+(?:ID|No\.?|Number))?|Medical Record(?: Number)?|Acct|Case`;
const chartValue=new RegExp(String.raw`\b(${chartLabel})(?:\s*#\s*[:=]?\s*|\s*[:=]\s*|\s+(?=[([{<]?\s*\d))\s*(?:${bracketId}|(\d+(?:-\d+)?))(?![\p{L}\p{N}./-])`,'giu');
const extraBracketId=new RegExp(bracketId,'gu');
const tailNameLabel=/\b(?:(?:Patient|Client)\s+Name(?:\s*\((?:PATID|ID)\))?|Patient|Client)\s*[:=]\s*/giu;
const joinedChartName=new RegExp(String.raw`(?:^|\s)(?:(?:and|aka|[-–—])\s+|[&/|]\s*)${headingName}(?=\s*(?:[([{<]|\b(?:${chartLabel})\b|$))`,'gu');
const bareChartTail=/^(?:(?:#|No\.)\s*)?(\d+)(?=$|[\s,;|])/i;
const medicalRecordCaption=String.raw`Medical[ \t]+Record[ \t]+(?:Number|No\.?|ID)(?:[ \t]*\(MRN\))?`;
const patientNameCaption=String.raw`(?:(?:Patient|Client)[ \t]+(?:Full[ \t]+)?Name|Name[ \t]+of[ \t]+(?:Patient|Client))(?:[ \t]*\((?:Last[ \t]*,[ \t]*First(?:[ \t]*,[ \t]*Middle)?|First[ \t]+Last)\))?`;
const patientNamePart=String.raw`(?:Patient|Client)[ \t]+(?:First|Last)[ \t]+Name`;
const separatedChartNumber=/(?:^|\s)[/#|]\s*(\d+)(?=$|[\s,;|])/g;
const namedNumberTail=/\b\p{Lu}[\p{L}\p{M}'’-]+,\s*\p{Lu}[\p{L}\p{M}'’-]+(?:\s+\p{Lu}[\p{L}\p{M}'’.-]*)?\s+(\d+)\s*$/u;
const columnBoundary=/[^\S\r\n]{2,}|[\t|;]/;
const spacedColumn=/[^\S\r\n]{2,}|\t/;
const additionalNameNumber=/^(?:[\p{L}\p{M} /-]{1,42}\s*[:=]\s*\d+\s+)?(\p{Lu}[\p{L}\p{M}'’-]+(?:[ ,]+\p{Lu}[\p{L}\p{M}'’-]+){1,3})\s+#?(\d+)(?=$|[;|\s])/u;
const alternateChart=/^(?:duplicate\s+(?:chart|of)|(?:old|prior|alt(?:ernate)?|legacy)\s+(?:chart|ID|PATID)|merged\s+(?:with|from)|also)\s*(?:[:=#]\s*)?(\d+)(?![\d./-])/i;
const addressValue=/^\d+\s+[\p{L}\p{M}\d .'-]+\b(?:Ave(?:nue)?|St(?:reet)?|Rd|Road|Blvd|Boulevard|Dr(?:ive)?|Way|Ln|Lane)\b(?:[., ]+[\p{L}\p{M} ,.'-]+)?(?:\s+\d{5}(?:-\d{4})?)?$/iu;
const headerAddress=/^Address\s*[:=]\s*(.+)$/i;
const headerCount=/^(?:Treatment Day|Length of Stay|Cohort|Bed|Wing|Track|Room)\s*(?::\s*|\s+)(?:\d{1,3}(?:\s+days?)?|[A-Z])$/i;
const locationNumber=/^(?:Unit|Track|Level|Ward|Building|Suite|Floor|(?:Group )?Room|Rm|Apt|Bunk|Mailbox|Parking Spot|Room Key)\.?\s+#?\d{1,3}[A-Z]?$/i;
const namedClinicNumber=/^\p{L}[\p{L} .’'-]+ Clinic\s+[1-9]\d?$/iu;
const participationNumber=/^(?:(?:Session|Visit|Appointment|Day|Cycle|Module|Lesson|Step|Class|Bus)\s+#?\d{1,3}|Week\s+\d{1,3}(?:\s+of\s+\d{1,3})?)$/i;
const progressAnnotation=tail=>locationNumber.test(tail)||participationNumber.test(tail)||
 /^(?:\d{1,3}[MF]|IOP \d{1,2}x (?:weekly|daily|monthly))$/i.test(tail);
const pageReference=/^(?:see|review(?: on)?|continued from)\s+(?:prior|previous|next)\s+page$/i;
const placementAnnotation=/^Recovery Bridge Housing$/i;
const headerDateLabel=/^(?:(?:Date of )?(?:Birth|Admission|Discharge|Intake|Enrollment)(?: Date)?|(?:Expected|Actual|Projected) Discharge|Next (?:Appointment|Review)|Admit(?:ted)?(?: Date)?|as of|on|since)\s*(?::\s*|\s+)/i;
const headerPage=/^(?:\(\s*pg\.?\s*\d+\s*\)|\[\s*\d{1,3}\s*\/\s*\d{1,3}\s*\]|(?:see|review)\s+(?:(?:prior|previous|next)\s+page|(?:page|pg\.?)\s*\d{1,3})|contd\.?)$/i;
const headerStatus=/^(?:Admitted|Transferred|Discharged|Protected Health Information|HIPAA|(?:Drug )?Medi-Cal|Withdrawal Management|(?:Treatment|Care) Team)$/i;
const headerUnit=/^(?:(?:Pod|Group|Tier|Floor)\s*(?::\s*|\s+)(?:[A-Z]|\d{1,3})|(?:ASAM|Level(?: of Care)?|LOC)\s*(?::\s*|\s+)\d\.\d)$/i;
const headerAge=/^\d{1,3}\s*(?:yo|y\/o|years?(?: old)?|yrs\.?)(?:\s+(?:Male|Female|[MF]))?$/i;
const headerCode=/^(?:Aid Code:\s*[A-Z]\d|(?:ICD-10|(?:Primary )?Dx(?: Code)?|Diagnosis Code):\s*[A-Z]\d{2}(?:\.\d{1,4})?)$/i;
const headerVenue=/^\p{L}[\p{L}\p{M}.'’-]*(?:\s+\p{L}[\p{L}\p{M}.'’-]*){0,2}\s+(?:House|Residence|Dormitory)$/iu;
const headerMarker=tail=>headerPage.test(tail)||headerStatus.test(tail)||headerUnit.test(tail)||headerAge.test(tail)||headerCode.test(tail);
// A typed quantity or schedule provides a role for its number even when
// the renderer has placed that entire field at the beginning of a page.
const quantityField=/^(?:(?:[\p{L} -]+ )?(?:Hours|Minutes|Servings|Ounces|Attempts|Factors|Measurement|Mg|Intake|Triggers|Relapses|Dates|Cases|Strength|Size|Signs)|(?:Days|Children) In [\p{L} -]+|(?:Use|Missed) Days|(?:Drinks|Respirations) Per (?:Week|Minute)|(?:[\p{L} -]+ )?(?:Taken|Smoked|Met|Held|Left)|(?:Peak|Trough) Level|Blood Sugar Fasting|Steps Today)\s*[:=]\s*(?:0|[1-9]\d{0,3})$/iu;
const countField=/^[1-9]\d{0,2}\s+(?:(?:Day|Hour|Month|Year|Bedroom|Bath)\s+(?:Pass(?: (?:Approved|Denied))?|Blackout|Quarantine|Taper|Extension|Limit|Lease|Probation|Sentence|Fitness|House|Unit|Coin|Chip|Medallion)|Days (?:Abstinent|Sober|Clean)|(?:Overnight|Weekend) Pass|(?:Kids|Dogs|Cats|Pets|Felonies|DUIs|Priors|Relapses|Beers|Pints|Ounces?|Bags|Pills|Meetings)|Step (?:Sponsor|Work)|Cents(?: Store)?)$/i;
const scheduleField=/^(?:Wake|Meds|Community|Break|Rest|Chow|Journaling|Count|Med Line|Visit (?:Start|End)|(?:Snack|Recreation) Time|(?:Random|Observed) UA|Relapse Prevention)$/i;
const clockField=/^(?:(\d{4})\s+(.+?)|(.+?)\s+(\d{4}))$/;
const clinicalTiming=line=>{
 const clock=line.match(clockField);
 return !!clock&&hhmm.test(clock[1]??clock[4])&&scheduleField.test(clock[2]??clock[3]);
};
const episodeDates=new RegExp(String.raw`^(?:\(${date}\s*[-–—]\s*(?:${date}|Present)?\)|Opened\s*:?\s*${date}(?:\s+Closed\s*:\s*(?:${date})?)?|Closed\s*:\s*(?:${date})?)$`,'i');
const headerFooter=/^(?:\(?cont(?:inued)?\.?\)?|continued\.{2,3}|\.{2,3}continued|\((?:page|pg\.?)\s+\d+\)|p\.\s*\d+|\(\d{1,2}\/\d{1,2}\)|Confidential|Medi-Cal|42 CFR Part 2|Progress Notes?|Discharged)$/i;
const labeledClinical=/^(?:[\p{L}\d-]+(?: +[\p{L}\d-]+)* (?:Score|Scale|Rating|Index|Intensity|Count|Total|Composite|Circumference)|(?:Days|Weeks|Months|Hours|Years) [\p{L}-]+|(?:\p{L}+(?: +\p{L}+)? )?(?:Attended|Completed|Remaining|Dispensed|Returned|Violations|Admissions|Visits|Overdoses)|(?:No Shows|Late Arrivals|Sponsor Contacts|Urine Screens|Positive Tests|Job Applications|Nights Away|Passes Used|Standard Drinks|Bags Daily|Cravings Today|Prior Treatments|Carry Doses|Suboxone Films|Narcan Doses|O2 Sat|SpO2|Quality Of Life|Perceived Stress|Heart Rhythm Check|Weight Change))$/iu;
const ordinaryProseTail=/^(?:(?:[,/&|–—-]\s*)?(?:and|with|where|on|at|in|for|to|without)\s+\p{Ll}|[,/&|–—-]\s*\p{Ll}|\p{Ll}[\p{L}-]*(?:$|\s))/u;
const institutionalTitle=/\b(?:Housing|Program|Clinic|Site|Services|Hospital|Center|Centre|Counseling|Treatment|Courthouse|Campus|Facility|Annex|University)$/i;
const separateYear=/^(?:and|where|while)\s+(?:has|had|is|was|attends|reported|continues|returned|lives)\b/;
const upperAcronym=/\b[A-Z]{2,6}$/;
const wrappedPlaceLead=/\b(?:moved|stay(?:ed)?|lived|resides?|treated|hospitalized|work|program|released|enrolled)\b[^.!?]*\b(?:at|in|from|to|on)\s*$/i;
const documentNumber=/^(?:(?:Printing|Reporting|Audit) (?:Copy|Run)|Printed By|Retention Schedule|(?:SAPC|DHCS|DMC|CalOMS|Medi-Cal) (?:Provider|Contract|Site)|(?:Service|Treatment) Location|(?:County|Region|Facility) Code)$/i;
const participants=/^(?:[A-Z]+ )?(?:Family Members|Positive Tests?|Prior (?:Episodes|Detoxes)|Meetings Attended|Steps|Traditions)$/i;
const localizedField=/^(?:(?:Housing|Motel|Shelter|Storage|Parole) (?:Unit|Room|Bed)|Gate Code|Security Deposit|EBT Balance|Bus Fare|Rent Paid|Fines Owed|Unemployment Benefit|(?:Sponsor|Work|Home) Phone|(?:Prior|Last|First) (?:Arrest|Detox|Treatment)|(?:Probation|Parole) (?:Until|Ends)|(?:GED Earned|Army Discharge))$/i;
const localRecord=/^(?:Service|Unit|Key|Shipment|Work Order|Incident|Custody|Fax|Log|Entry|Row|Printed By)$/i;
const numberedActivity=/\b(?:Group|Goal|Plan|Worksheet|Assignment|Contract|Meeting|Workshop|Practice|Series|Support|Check|Intervention|Step (?:One|Two|Three|Four))$/i;
const countUnits=/^(?:(?:Day|Hour|Minute|Week|Month|Year|Panel)\s+(?:Follow Up|Chip|Cake|Hold|Milestone|Checks|Screen)|Hours Weekly|Strikes Policy)$/i;
const timedField=/^(?:(?:House|Speaker) Meeting|(?:Individual|Group) Counseling|(?:Life|Job) Skills|Gym|Psychoeducation|Job Search|Outing|Dinner Prep|Step Study|Reflection|(?:Return|Appointment|Pickup) Time|Pass Start|Client Left Campus)$/i;
const briefService=/^(?:211 Referral|988 Lifeline|911 Called|5150 Hold)$/i;
const ancillaryIdLabel=/\b(?:Episode|Encounter|Group|Room|Session|Staff|Provider|Counselor|Payer Member|Insurance|Program|Site|Facility|Document|Note|Order|Claim|Auth(?:orization)?|Chain)$/i;
const insuranceField=/^(?:Insurance(?: Plan)?|Payer|Payor|Coverage)\s*[:=]/i;
const staffField=/^(?:(?:Primary )?Counselor|Case Manager|Staff|Therapist|Clinician|(?:Rendering )?Provider Name)\s*[:=]/i;
const clinicalCountTail=/^(?:(?:Group|Room|Week|Phase)\s+#?[1-9]\d?|(?:Session\s+)?[1-9]\d?\s*(?:of|\/)\s*[1-9]\d?|\([1-9]\d?\s+of\s+[1-9]\d?\))$/i;
const bodyAnnotation=/^(?:\(?Page\s+\d+\)?(?:\s+cont\.?)?|p\.\s*\d+|[MF]\s*[/ ]\s*\d{1,3}|(?:Male|Female)\/\d{1,3}|\d{1,3}\s+(?:yo|years? old|yrs? old)|(?:ASAM\s+Level|Level|WM|Res)\s+\d\.\d|(?:Seen on|DOS|Intake)\s+\d{1,2}\/\d{1,2}\/\d{4}|Day\s+\d{1,3}\s+of\s+\d{1,3})$/i;
const qualifiedProgramCode=new RegExp(String.raw`^Program(?: Completing Form)?\s*[:=]\s*(\p{L}[\p{L}\p{N} .+&'’-]*)\s+\((?:[1-9]\d*)\)(?=$|\s+(?:${episodeKey}|\||;))`,'iu');
// Unlabelled place shorthand in these printouts has a California postal suffix.
// Other state abbreviations can also be printed patient initials.
const postalNumber=/[,\s](?:CA|California)\s+9[0-6]\d{3}(?:-\d{4})?(?:\s*[.,])?$/;
const placeTail=/^(?:(?:Location|Site)\s*[:=]\s*)?[\p{L}\p{M}.'’ -]+(?:(?:,|\s)\s*(?:CA|California)(?:\s+9[0-6]\d{3}(?:-\d{4})?)?|,\s*Inc\.?)$/u;
const streetName=/\s(?:Ave(?:nue)?|Street|Blvd|Boulevard|Rd|Road)\.?$/i;
const phoneLine=/^(?:Phone|Telephone|Fax)\s*(?:[:=]\s*)?(?:\(\d{3}\)|\d{3})[ -]*\d{3}[ -]\d{4}$/i;
const specimenRecord=String.raw`Specimen|Sample|Lab(?:oratory)?|(?:Lab )?Accession|Requisition|Test|Drug Test|UA|Urinalysis|Kit|Lot`;
const medicationRecord=String.raw`Rx|Prescription|Order`;
const ancillaryRecord=String.raw`(?:Charge|Invoice|Billing|Ticket|Request|Message|Device|Cup|Panel|Result|Vendor|Plan|Goal|Signature|Template|Transaction|Receipt|Voucher|Booking|Inmate|Probation|CDCR|Parole|Bus Pass|Housing|Court Case)`;
const nonChartIdRole=new RegExp(String.raw`^(?:${specimenRecord}|${medicationRecord}|${ancillaryRecord}|Referral|CalOMS|Visit|Medicaid|Employee|Counselor|Staff Badge|Badge|Location|Medication|Pharmacy|Tax|Bed|Room|Batch|Case|Assessment|Diagnosis|Screening|Admission|Policy|Locker|Auth(?:orization)?|Chain)$`,'i');
const administrativeNumber=new RegExp(String.raw`^(?:P\.?\s*O\.?\s+Box|Post Office Box|(?:${specimenRecord}|${medicationRecord}|Room|NPI|Auth(?:orization)?|Facility|Provider|Claim|Policy|Group|Referral|DEA|Clinic|Program|Site|Certification|Contract|Form) (?:Number|No\.?)|(?:Program Code|Report Version|DMC Cert(?:ification)?|Reporting Unit|Legal Entity|Main Line|Prescriber NPI|Pharmacy Phone|Document Version|Lab Accession)|(?:Intensive )?(?:${careSetting}) Program)$`,'i');
const officeLocation=/^[\p{L} -]+ (?:Office|Clinic|Site)$/iu;
const providerNameKey=name=>name.replace(/,? INC\.?$/i,'').trim().toUpperCase();
const providerLabel=providerNameKey(provider);
const yearNumber=/^(?:19|20)\d{2}$/;
const hhmm=/^(?:[01]\d|2[0-3])[0-5]\d$/;
const clockActivity=/^(?:Breakfast|Lunch|Dinner|Wake Up|Lights Out|Bed Check|Dosing|(?:Med|Medication) Pass|Methadone|Suboxone|Vitals|BP|Dose|Group|(?:Morning|Afternoon|Evening|Process|Education) Group|Group Session|Individual Session|(?:Morning|Community) Meeting|Morning Meditation|Check In|Session End|Next Appointment|Dosed|Arrived|Checked in|Left group|Called client)$/i;
const clockAction=new RegExp(`^(?:${[
 '(?:Client|Patient) (?:dosed|(?:arrived|late)(?: (?:at|for|to) group)?|signed in|checked in|left(?: (?:the )?facility)?|departed|seen by nurse|returned(?: from pass)?|slept|refused medication|woke(?: up)?|called sponsor)',
 '(?:Medication|Methadone|Suboxone|Buprenorphine|Dose|Meds) (?:dosed|given(?: at)?|administered|dispensed|observed|passed|taken)',
 '(?:UA|Vitals|Vital Signs|BP) (?:collected|observed|obtained|taken|checked|recorded)',
 `(?:Group|Session) (?:starts?|began|ended)|Next Session(?: (?:${weekdays.join('|')}))?`
].join('|')})$`,'i');
const timedObservation=(label,id)=>hhmm.test(id)&&(clockActivity.test(label)||clockAction.test(label));
const scheduleLabel=/^(?:Snack|Chores|Recreation|Visitation|Curfew|Shower|Yoga|Transport|Bedtime|Pickup|Wake Up Call|(?:Visiting|Quiet|Free|Phone) (?:Hours|Time)|(?:Smoke|Meal|Lunch) Break|(?:Room|Counselor) Check(?: In)?|(?:Shift|Staff) Change|(?:Sign|Check) (?:In|Out)|(?:Wake|Bed|Dose|Arrival|Departure|Count) Time|Time Seen|(?:AA|NA|SMART|Twelve Step) Meeting|(?:Alcoholics|Narcotics) Anonymous|(?:Family|Therapist) Session|(?:Case|Medication|Anger) Management|(?:Doctor|Nurse|Family) Visit|Art (?:Therapy|Group)|Peer Support|Medication Education|Seeking Safety Group|Drug Test|(?:Medication|Dosing) Line|(?:Vivitrol|Sublocade) Injection)$/i;
const scheduleAction=/^(?:Client|Patient|Staff|Counselor|Nurse|Transport|Dinner)\s+(?:[\p{L}]+\s+)*?(?:Showered|Napped|Ate(?: Breakfast| Lunch| Dinner)?|Tested Negative|Took Medication|Met With Client|Checked Vitals|Arrived|Attended Group|Served)$/iu;
const doseActivity=/^(?:Vivitrol|Naltrexone|Sublocade|Lorazepam)\s+(?:Dosed|Given|Administered)$/i;
const scheduleNumber=(name,id)=>hhmm.test(id)&&(timedObservation(name,id)||scheduleLabel.test(name)||scheduleAction.test(name)||doseActivity.test(name));
const unitsAfterNumber=/^(?:(?:Day|Hour|Minute|Week|Month|Year|Bedroom|Panel)\s+(?:Notice|Review|Break|Pass|Test|Cup|Supply|Program|Class|Session|Group|Sober|Apartment|Shift|Detox|Residential|Treatment|Course|Walk|Check|UA)|(?:Days|Weeks|Months|Years) (?:Clean|Sober)|Hours (?:Community Service|Sleep)|(?:Prior Treatments|Missed Groups|(?:Positive|Clean) Tests|Groups Attended|Sessions Completed|Bus Tokens|Referrals Given)|(?:Meals Provided|Urine Samples|Refills? Remaining|Tablets Daily|Strikes|Children|Daughters|Sons|Grandchildren|Siblings|Roommates))$/i;
const countBeforeLabel=(label,id)=>/^[1-9]\d{0,2}$/.test(id)&&(unitsAfterNumber.test(label)||id==='12'&&/^Step (?:Meeting|Group|Study)$/i.test(label));
const emergencyNumber=(label,id)=>/^(?:211|311|988|911)$/.test(id)&&/^Call(?:ed| Made)?$/i.test(label)||
 /^(?:5150|5250)$/.test(id)&&/^(?:Evaluation|Hold)$/i.test(label);
const countedProgress=(label,id)=>/^[1-9]\d{0,2}$/.test(id)&&/^(?:(?:Year|Month|Day) (?:Medallion|Coin)|Hour Supervision|(?:Grandkids|Nephews|Nieces|Brothers|Sisters)|(?:Parole|Probation) Violations|Steps Completed|(?:Late Arrivals|No Shows|Urine Screens))$/i.test(label);
const scoredObservation=/^(?:(?:Pain|Anxiety|Withdrawal|Craving|Sleep) (?:Severity|Strength|Interference(?: Level)?|Frequency)|(?:Hunger Level|Mood|Functional Impairment)|PHQ-9|GAD-7|BDI-II|Days Since Last Use|(?:Drinks|Cigarettes) Per Day|Number of Drinks|(?:Meetings|Groups) This Week)\s*[:=]\s*(?:0|[1-9]\d{0,2})$/i;
const contactNumber=/^(?:(?:Cell|Probation) Phone|NPI)\s*[:=]?\s*\d{10}$/i;
const numericMeasurement=/^(?:(?:Heart|Pulse) Rate|Oxygen Saturation|Blood (?:Glucose|Sugar)|Temperature|Weight|(?:Pain|Risk|ASAM) Level|Craving Scale|Mood Rating|Urine Result|Breathalyzer (?:Reading|Result))$/i;
const observationLabel=/^(?:(?:Resp(?:iratory|iration)? Rate|Pulse Ox|Blood (?:Oxygen|Alcohol)|Body (?:Weight|Temperature)|Fasting Glucose|Total Cholesterol|Systolic Pressure)|Fall Risk|Recovery Capital|(?:Depression|Craving|Fall Risk|Recovery Capital|PHQ|GAD|COWS|CIWA) Score|(?:Anxiety|Depression|Stress|Craving|Urge|Motivation|Energy) Level|(?:Mood|Pain) Scale|(?:Dimension|Severity) Rating)$/i;
const numericDetail=new RegExp(`^(?:${[
 'Session (?:Duration|Minutes)|(?:Documentation|Face to Face|Travel|Start|End) Time|(?:Diagnosis|Service(?: Charge)?|Procedure) Code',
 'Group (?:Size|Members|Attendance|Minutes)|Number of (?:Participants|Sessions)|(?:Sessions|Meetings) Attended|Missed Sessions|Total Sessions|Billing Units|(?:Units|Minutes) Billed',
 'Step Work|(?:Step|Goal|Objective|Visit) Number|Total Attendance|Hours (?:Completed|Worked|Slept)|Sleep Hours|Meals Eaten|Contact Minutes|(?:Staff|Participants) Present|Participants',
 'Days (?:Sober|Clean|Abstinent|of Sobriety)|(?:Sober|Sobriety|Clean) Days|Clean Date|Last Drink|Clean Time',
 'Monthly (?:Rent|Income)|(?:Weekly|Annual) Income|Outstanding Fines|Child Support|Housing Voucher|Bus Route|Metro Line|Interstate|at (?:least|most)|no (?:more|less) than|up to',
 'Refills? (?:Remaining|Count)|(?:Quantity|Tablets) Dispensed|Days Supply|Take Home Bottles|Dose Amount|Dosage Strength'
].join('|')})$`,'i');
const numberedGroup=/^(?:[\p{L} -]+ Group|Relapse Prevention|Seeking Safety|Anger Management|Group Therapy|Matrix (?:Session|Week|Model)|Life Skills|Parenting Class|Living In Balance|Early Recovery|Family Education|Coping Skills|(?:Short Term|Long Term|Treatment(?: Plan)?) Goal|Homework Assignment|Big Book|Curriculum Week|Workbook Page|Phase Two|Group Note|Step Study|Session|Module|Lesson|Topic|Week|Chapter)$/iu;
const assignedStaff=/^(?:Case Manager|Counselor|Probation Officer)\s+\p{Lu}[\p{L}\p{M}.'’-]*(?:[ ,]+\p{Lu}[\p{L}\p{M}.'’-]*){0,2}$/u;
const numberedField=/^(?:(?:[\p{L} -]+ )?Dose|Blood Pressure|CPT(?: Code)?|Sober Date|Date of Last Use|Session Length|Time (?:In|Out)|(?:(?:Family )?Group )?Room|(?:Bed|Unit|Case|Authorization|License|Session) Number|(?:Postal|Zip|Site) Code|Highway|(?:[\p{L} -]+ )?(?:Fax|Extension)|Tel|Medi-Cal CIN|Total Score|Form Version|Probation Officer(?: [\p{L} -]+)?)$/iu;
const typedClinicalNumber=new RegExp(`^(?:${[
 'Pulse Oximetry|Resting Pulse|(?:Systolic|Diastolic) Pressure|Peak Flow|Body Mass Index|Patient Health Questionnaire|Resp(?:irations)?|BAC|Glucose Reading',
 '(?:AUDIT|DAST|BAM|PCL|ACE|URICA|Columbia|Withdrawal|Readiness|Wellness|Anxiety|Pain|Mood|Credit) Score',
 '(?:Appetite|Self|Importance|Urge|Anxiety|Pain|SUDS) Rating|(?:Insight|Confidence|Appetite|Distress|Readiness) Level|Sleep Quality|Pain Interference|(?:Suicide|Relapse) Risk|Stress Scale|Readiness Ruler|SUDS',
 '(?:Triggers Identified|Goals Met|(?:Sessions|Tablets|Quantity) (?:Remaining|Completed|Ordered)|Groups Attended|(?:Days|Weeks|Months|Years) (?:Present|Housed|Employed|Enrolled|Sober|Using)|Household Size)',
 'Cigarettes Daily|Phone Calls|Collateral Contacts|Negative Tests|(?:Treatment|Program) Day|Phase Level|Service Units|Attendance Count|Steps Walked|Calories Consumed',
 'Pill Count|Milligrams Daily|Doses Missed|Missed Doses|Take Homes|Dispense Quantity|Supply Days|Active Medications|Naloxone Kits'
].join('|')})$`,'i');
const structuredRecordNumber=new RegExp(`^(?:${ancillaryRecord}|NDC|Bottle|Refill|Fill|Pharmacy|Apartment|Agency|Document|Control|Reference|Docket|Confirmation|Tracking|Account) (?:Number|No\\.?)$`,'i');
const administrativeField=/^(?:Pharmacy NPI|(?:Facility|Location) Code|Cost Center|(?:DHCS|DMC) (?:License|Number)|Fiscal Period|Print Job|Service Area|Requested By|(?:DHCS|SAPC) Form|Template Version|Avatar Release|Form Revision)$/i;
const narrativeAmount=/^(?:Rent (?:Due|Owed)|Back Rent|Owes Landlord|Bail Amount|Court Fees|Restitution Owed|Monthly Benefit|General Relief|(?:Food Stamps|Calfresh Benefits|SSI Income|(?:GR|SSI) Monthly)|Savings Balance|Car Payment|Weekly Wage|Suite)$/i;
const historicalEvent=/^(?:(?:Mother|Father|Sibling|Parent|Spouse) (?:Died|Passed)|(?:Lease|Contract) (?:Ends|Year)|Form Rev|Avatar NX)$/i;
const institutionalYear=/\b(?:Hospital|Mission|Industries)$/i;
const titledStaffNumber=/^(?:Officer|Deputy|Nurse)\s+\p{Lu}[\p{L}\p{M}'’-]+\s+[1-9]\d{0,3}$/u;
const scopedPhone=/^(?:(?:Landlord|Mother|Father|Emergency|Sponsor) Phone|Sponsor\s+\p{Lu}[\p{L}\p{M}'’-]+)\s+\d{10}$/iu;
const curriculumTitle=/^(?:(?:Recovery|Cognitive|Coping) Skills|Moral Reconation|Helping Women Recover|Wellness Recovery|Problem Statement|Treatment Objective|Action Step|Discharge Criteria|Daily Reflection|Twelve Steps|Thinking Errors|Incident Report|Grievance|Random Screen|Just For Today|Staying Sober|Client Strength|Recovery Milestone|Recovery Dynamics|Celebrate Recovery|SMART Recovery|MRT Step|Thinking For A Change|Healthy Relationships|Family Night|Matrix Early Recovery|(?:Relapse Prevention|Anger Management|DUI|Parenting|Seeking Safety) (?:Session|Week|Topic|Class))$/i;
const numberedMedication=/^(?:Vivitrol|Sublocade) Injection$/i;
const narrativeName=/\b(?:has been|have been|was|were|diagnosed|attended|discussed|reported|reviewed|developed|said|spoke|stated)\b|\b(?:since|during|from|at|in|on|of|until)$/iu;
const monthName=/\b(?:January|February|March|April|May|June|July|August|September|October|November|December)$/i;
const reportYear=(name,id)=>yearNumber.test(id)&&(/^(?:(?:Fiscal|Calendar) Year|Year|(?:Annual|Semiannual|Quarterly) Review|Annual Update|Treatment Plan|Copyright(?: Netsmart)?|Revised|Rev\.?|Version|Netsmart Technologies)$/i.test(name)||
 /^(?:(?:Form )?Revised|Rev\.?|Updated|Effective) \S+$/i.test(name)&&monthName.test(name));
const narrativeYear=(name,id)=>yearNumber.test(id)&&(/^(?:(?:Abstinent|Clean(?: and sober)?|Sober)(?: (?:since|through))?|Since|Sobriety Date|Last Use|Narcotics Anonymous)$/i.test(name)||
 /^(?:(?:(?:Abstinent|Clean|Sober) )?Since|Graduated) \S+$/i.test(name)&&monthName.test(name));
const calendarContext=(name,id)=>yearNumber.test(id)&&(
 /^(?:\p{L}+ Since|Released From Jail|Graduated High School|Moved Here|High School|(?:First|Last) (?:Use|Relapse|Overdose)|Sober Anniversary|(?:Alcoholics|Cocaine) Anonymous|Celebrate Recovery|Drug Court|Biennial Review)$/iu.test(name)||
 monthName.test(name)&&/^(?:Printed|Approved|Reviewed|Issued|Released|Paroled|Arrested|Married|Enrolled|Discharged|Relapsed) \p{L}+$/iu.test(name));
const nameParticle=/ (?:(?:d[aeiou]|del|della|la|le|van|von|der|den) )+/g;
const pageField=new RegExp(String.raw`^(?:Parameters Selected|Provider(?: Name)?|Program(?: Completing Form)?|DOB|Date of Birth|${clinicalField})\b${fieldSeparator}`,'iu');
const pageDate=new RegExp(String.raw`^(?:${clinicalField})\b${fieldSeparator}`,'iu');
const noteLabels=String.raw`Note Type|Service Type|(?:Rendering )?Provider Name|Program(?: Completing Form)?|(?:Service )?(?:Start|End) Time|Location|Duration|CPT Code`;
const noteField=new RegExp(`^(${noteLabels})\\s*[:=]\\s*(.*)$`,'i');
const printedClockField=new RegExp(String.raw`^(?:Service )?(?:Start|End) Time\s*[:=]\s*${time}$`,'i');
const printedNoteLabel=new RegExp(String.raw`(?:^|[ \t]+)(${noteLabels}|${clinicalField}|${patientNameCaption}(?: \(PATID\))?|${patientNamePart}|${medicalRecordCaption}|Episode(?: Number)?|DOB|(?:Final|Draft) - Electronically Signed)[ \t]*[:=]`,'gi');
const demographicSeparator=String.raw`(?:\s*[:=]\s*|\s+)`;
const demographicValue=String.raw`(?:(?:DOB|Date of Birth)${demographicSeparator}\(?${date}\)?|Age${demographicSeparator}\(?\d{1,3}\)?|(?:Phone|Telephone)${demographicSeparator}\(?\d{3}\)?[ -]*\d{3}[ -]\d{4}|(?:Sex|Gender)${demographicSeparator}(?:Female|Male|F|M|X|Unknown))`;
const patientDemographic=new RegExp(String.raw`^\(?(?:(?:DOB|Date of Birth|Age|Phone|Telephone|Sex|Gender)\s*[:=]|${demographicValue}(?=$|[\s,;|)]))`,'i');
const demographicPrefix=new RegExp(String.raw`^\(?${demographicValue}\)?[\s,;|]+`,'i');
const demographicAnnotation=new RegExp(String.raw`^(?:(?:DOB|Date of Birth)${demographicSeparator}(?:\(${date}\)|${date})(?:\s+\(\d{1,3}\))?|Age${demographicSeparator}(?:\(\d{1,3}\)|\d{1,3})(?:\s+(?:yrs\.?|y/o))?|\(?${demographicValue}\)?)${annotationEnd}`,'i');
const demographicsInTail=new RegExp(String.raw`(?:^|[\s,;|]+)${demographicAnnotation.source.slice(1)}`,'gi');
const standaloneDate=new RegExp(String.raw`^\(?${date}\)?$`);
const printedHeaderDate=value=>headerDateLabel.test(value)&&standaloneDate.test(value.replace(headerDateLabel,''));
const otherHeaderId=/^(?:Encounter|Episode|Payer Member|Insurance|Program|Staff|Provider|Site|Facility|Document|Note|Form|Report|Appointment|Group|Session|Authorization|Claim|Record|Treatment Plan|User) ID(?:\s*[:=#]|\s+(?=\d))/i;
const pageSection=/^Clinical Documentation(?:\s+[-–]\s+continued)?$/i;
const pageFurniture=line=>line===provider||pageChrome.test(line)||pageNumber.test(line)||pageSection.test(line)||printedAt.test(line);
const formField=line=>!rescheduledDos.test(line)&&(pageField.test(line)||noteField.test(line)||patientDemographic.test(line)||episodeMetadata.test(line)||otherHeaderId.test(line)||patientIdFields(line,true)[0]?.index===0);
const pageLines=page=>[...page.matchAll(/[^\r\n]+/g)].map(m=>({
 at:m.index,raw:m[0].trim(),line:m[0].trim().replace(/[^\S\r\n]+/g,' ')
})).filter(l=>l.line);
function headingTail(value){
 const tail=value.trim(),field=tail.replace(/^[\s.,;|:/~•\p{Pd}−]+/u,'');
 return headingAnnotation.test(field)||demographicAnnotation.test(field)||structuredHeadingTail.test(field)||
  headingField.test(field)||formField(field)||episodeField.test(field)||bareChartTail.test(field)||
  headerMarker(field)||headerVenue.test(field)||printedHeaderDate(field)?field:tail.replace(/^[\s.,;]+/,'');
}
function stripHeadingAnnotations(rest){
 let tail=headingTail(rest), annotated=false;
 const first=tail;
 while(headingAnnotation.test(tail)||demographicAnnotation.test(tail)||episodeAnnotation.test(tail)){
  const annotation=episodeAnnotation.test(tail)?episodeAnnotation:headingAnnotation;
  const stripped=tail.replace(annotation,'');
  tail=headingTail(stripped===tail?tail.replace(demographicAnnotation,''):stripped);
  annotated=true;
 }
 return {tail,annotated,episode:episodeField.test(first)||episodeAnnotation.test(first)};
}
function clinicalAnnotation(rest,tail,independent){
 const label=headingTail(rest);
 const value=tail.replace(/^[\s:–—-]+/u,'');
 const address=label.match(headerAddress);
 const episode=episodeField.test(label);
 const knownEpisode=/^Episode\s*:\s*(?:Current|Most Recent|Latest|Active|Inactive|Open|Closed)$/i.test(label)||
  episode&&episodeDates.test(value)||
  episode&&/^(?:\(\d{1,2}\/\d{1,2}\/\d{4}\s*-\s*\)|\d{1,2}\/\d{1,2}\/\d{4}\s+to Present|Admit Date:\s*\d{1,2}\/\d{1,2}\/\d{4}\s+Discharge Date:|(?:LOC|Level of Care):?\s*\d\.\d)$/i.test(value);
 return knownEpisode||headerCount.test(value)||headerFooter.test(value)||progressAnnotation(label)||
  progressAnnotation(value)||namedClinicNumber.test(value)||placeTail.test(label)||pageReference.test(value)||placementAnnotation.test(value)||
  headerMarker(value)||headerVenue.test(value)||quantityField.test(value)||
  /^\(?\d{1,3}\s*(?:years?(?: old)?|yrs\.?|y\/o)(?:\s+(?:Male|Female|[MF]))?\)?$/i.test(tail)||
  /^(?:Age:\s*\d{1,3}\s*years?|(?:ICD-10|(?:Primary )?Dx):\s*[A-Z]\d{2}(?:\.\d{1,4})?|CIN:\s*\d{8}[A-Z])$/i.test(label)||
  (printedHeaderDate(label)||printedHeaderDate(value))||!!address&&addressValue.test(address[1])||
  /^(?:SSN:\s*(?:\*{3}|X{3})-(?:\*{2}|X{2})-\d{4}|Race:\s*[\p{L} -]+ Ethnicity:\s*[\p{L} -]+)$/iu.test(value)||
  /^(?:Pronouns|Gender Identity):\s*[\p{L}/ -]+$/iu.test(tail)||
  /^\(\d{1,3}\s*(?:y\/o|years? old)\)$/i.test(tail)&&patientDemographic.test(label)||
  independent&&(clinicalCountTail.test(value)||/^Treatment Team$/i.test(value))||
  (independent||episode)&&institutionalTitle.test(value)&&/^\p{L}[\p{L}\p{M} '&.-]*$/u.test(value);
}
const chartValueId=match=>match.slice(2).find(Boolean);
const agreesWithChart=(value,id)=>validPatid(value)&&validPatid(id)&&canon(value)===canon(id);
function ancillaryChartLabel(label,prior,fieldRow=false){
 if(/^Member\s+ID(?:\s+Number)?$/i.test(label))return insuranceField.test(prior)||/\bPayer$/i.test(prior);
 if(/^ID$/i.test(label)){
  const staff=prior.replace(staffField,'').trim();
  return ancillaryIdLabel.test(prior)||qualifiedIdentityRole(prior)||
   staff!==prior&&displayName.test(staff.replace(staffCredential,'').replace(nameParticle,' '));
 }
 return fieldRow&&/^Case$/i.test(label);
}
function printedChartIdsMatch(text,id){
 return patientIdFields(text,true).every(hit=>{
  const before=text.slice(text.lastIndexOf('\n',hit.index-1)+1,hit.index).trim();
  return ancillaryChartLabel(hit[1],before)||explicitPatientIdsMatch(hit[0],id);
 });
}
function corroboratingName(content,match){
 const value=content.slice(match.index+match[0].length);
 const chart=patientLabelIdentity(value);
 if(chart)return chart;
 const field=value.split(columnBoundary,1)[0].trim();
 if(/^Client\s*[:=]/i.test(match[0])&&/^(?:No Show|Not Present|Absent|Did Not Attend)$/i.test(field))return null;
 return {name:field,nameOnly:displayName.test(field.replace(nameParticle,' '))};
}
function tailChartEvidence(tail,name,id,labelsOnly=false){
 if(!tail)return {present:false,conflict:false};
 const code=tail.match(qualifiedProgramCode);
 const afterProgram=code&&institutionalTitle.test(code[1])?tail.slice(code[0].length):tail;
 const content=(afterProgram===tail?tail:stripHeadingAnnotations(afterProgram).tail).replace(demographicsInTail,' ').trim();
 const administrative=content.match(otherHeaderId);
 const labels=[...content.matchAll(chartValue)].filter(m=>{
  const prior=content.slice(0,m.index).trim();
  return !(labelsOnly&&!prior||administrative&&m.index<administrative[0].length)&&
   !ancillaryChartLabel(m[1],prior,labelsOnly);
 });
 const names=[...content.matchAll(tailNameLabel)].filter(m=>!labelsOnly||m.index>0)
  .map(m=>corroboratingName(content,m)).filter(Boolean);
 const labelledConflict=labels.some(m=>{
  const value=chartValueId(m);
  return !agreesWithChart(/-EP$/i.test(m[1])&&/^\d+-\d+$/.test(value)?value.split('-')[0]:value,id);
 })||names.some(value=>value.nameOnly?nameKey(value.name)!==nameKey(name):!sameChartPatient(value,{name,patid:id}));
 if(labelsOnly)return {conflict:labelledConflict};
 // Typed staff and place cells permit ordinary names, and labelled counts retain their role.
 // Identity labels were checked above, including any labels after an ancillary field.
 const staff=content.replace(staffField,'').trim();
 const typedStaff=staff!==content&&displayName.test(staff.replace(staffCredential,'').replace(nameParticle,' '));
 if(typedStaff||placeTail.test(content)||clinicalCountTail.test(content)||bodyAnnotation.test(content)||
  clinicalAnnotation(tail,content,false)||/^[–—-]\s+\p{L}[\p{L}\p{M} '&.-]*$/u.test(content)&&institutionalTitle.test(content))
  return {present:!!(labels.length||names.length),conflict:labelledConflict};
 const bare=content.match(bareChartTail)??content.match(namedNumberTail)??content.match(alternateChart);
 const candidate=content.match(additionalNameNumber);
 const additional=candidate&&!labels.some(label=>label.index+label[0].length>=candidate[0].length&&
  label.index<=candidate[0].length-candidate[2].length)?candidate:null;
 const brackets=[...content.matchAll(extraBracketId)];
 const joinedNames=[...content.matchAll(joinedChartName)].flatMap(m=>{
  const value=m[1].trim(),after=content.slice(m.index+m[0].length);
  if(!displayName.test(value.replace(nameParticle,' ')))return [];
  const identifier=/^\s*(?:[([{<]|\b(?:PATID|MRN|ID|Chart|Patient|Client)\b)/i.test(after);
  return identifier||value.includes(',')||value.includes(' ')&&!officeLocation.test(value)?[value]:[];
 });
 const looseNumbers=[...content.matchAll(separatedChartNumber)].map(m=>m[1]);
 const commaName=content.match(/(\p{Lu}[\p{L}\p{M}'’-]+,\s*\p{Lu}[\p{L}\p{M}'’-]+)(?=\s+(?:[([{<]|\d)|$)/u)?.[1];
 const standaloneName=content.split(/\s*[([{<]/,1)[0].trim();
 const repeat=!!brackets.length&&displayName.test(standaloneName.replace(nameParticle,' '));
 const conflict=labelledConflict||
  brackets.some(m=>!labels.some(label=>label.index<=m.index&&m.index<label.index+label[0].length)&&!agreesWithChart(m.slice(1).find(Boolean),id))||
  joinedNames.some(value=>nameKey(value)!==nameKey(name))||
  looseNumbers.some(value=>!agreesWithChart(value,id))||
  !!bare&&!agreesWithChart(bare[1],id)||!!commaName&&nameKey(commaName)!==nameKey(name)||
  repeat&&nameKey(standaloneName)!==nameKey(name)||
  !!additional&&!clinicalAnnotation(content,content,true)&&
   (!agreesWithChart(additional[2],id)||nameKey(additional[1])!==nameKey(name));
 return {present:!!(labels.length||names.length||brackets.length||joinedNames.length||looseNumbers.length||bare||commaName||additional),conflict};
}
function numberFirstHeading(candidate,headingPosition=false){
 const prefix=candidate.match(firstChartId);
 if(!prefix)return null;
 const namePart=candidate.slice(prefix[0].length),id=prefix.slice(1).find(Boolean);
 const plain=prefix[0].startsWith(id)&&!/[;|:,/]/.test(prefix[0]);
 for(const column of namePart.matchAll(/[^\S\r\n]{2,}|\t/g)){
  const name=namePart.slice(0,column.index).trim().replace(/,$/,''),rest=namePart.slice(column.index+column[0].length);
  if(/[ ,]/.test(name)&&displayName.test(name.replace(nameParticle,' ')))return {name,id,rest,plain,independent:true};
 }
 const divided=namePart.match(firstHeadingSeparator);
 const dividedName=divided?.[1].trim().replace(/,$/,'');
 if(dividedName&&displayName.test(dividedName.replace(nameParticle,' ')))return {name:dividedName,id,rest:divided[2],plain,independent:true};
 let inferred;
 for(const delimiter of namePart.matchAll(/\s+/g)){
  const before=namePart.slice(0,delimiter.index),rest=namePart.slice(delimiter.index),tail=headingTail(rest);
  const name=before.replace(/,$/,'');
  if(!displayName.test(name.replace(nameParticle,' ')))continue;
  const independent=episodeField.test(tail)||headingAnnotation.test(tail)||demographicAnnotation.test(tail)||
   headingField.test(tail)||formField(tail);
  // A change from a full uppercase name to a title-case label is a visible boundary even in one text cell.
  const caseBoundary=name.includes(' ')&&name===name.toUpperCase()&&titleCaseField.test(tail)&&structuredHeadingTail.test(tail);
  // A following lowercase phrase also bounds a printed name when spacing was collapsed.
  const proseBoundary=/[ ,]/.test(name)&&/^\p{Ll}{2}/u.test(tail)&&ordinaryProseTail.test(tail);
  if(before.endsWith(',')&&!name.includes(' '))continue;
  if(independent)return {name,id,rest,plain};
  const venueBoundary=headerVenue.test(tail)&&(before.endsWith(',')||name===name.toUpperCase()&&titleCaseField.test(tail));
  const typedTail=/[ ,]/.test(name)&&(headerCount.test(tail)||progressAnnotation(tail)||headerMarker(tail)||venueBoundary||
   pageReference.test(tail)||placementAnnotation.test(tail)||printedHeaderDate(tail));
  if(typedTail)return {name,id,rest,plain,independent:true};
  if(!inferred&&(caseBoundary||proseBoundary))inferred={name,id,rest,plain,independent:proseBoundary};
 }
 if(inferred)return inferred;
 const name=namePart.match(completeHeadingName)?.[1];
 if(name&&displayName.test(name.replace(nameParticle,' ')))return {name,id,rest:'',plain};
 const field=namePart.match(structuredHeadingTail);
 const uncertain=field?.[0].slice(0,-1).trim();
 // On a heading row, a lost field boundary needs review before any remainder can be called part of the name.
 if(headingPosition&&uncertain?.includes(' ')&&displayName.test(uncertain.replace(nameParticle,' ')))
  return {name:uncertain,id,rest:'',plain,unresolved:true};
 // A strong leading identifier followed by a person-shaped value remains
 // evidence even when an additional field has lost its column boundary.
 const probable=namePart.match(/^(\p{Lu}[\p{L}\p{M}.'’-]*(?:[ ,]+\p{Lu}[\p{L}\p{M}.'’-]*){1,3})(?=\s|[;|,]|$)/u)?.[1];
 return probable&&(id.length>=5||!plain||headingPosition||probable.includes(','))?
  {name:probable,id,rest:namePart.slice(probable.length),plain,unresolved:true}:null;
}
function chartTuple(line,headingPosition=false){
 let candidate=line.replace(/[^\S\r\n\t]/g,' ').replace(/^[;|•–—-]+\s+/u,''),explicitSubject=false;
 while(demographicPrefix.test(candidate)||headingLead.test(candidate)){
  if(demographicPrefix.test(candidate)){explicitSubject=true;candidate=candidate.replace(demographicPrefix,'');}
  else{explicitSubject||=subjectLead.test(candidate);candidate=candidate.replace(headingLead,'');}
 }
 const labelled=candidate.match(labelledTuple),native=labelled?null:candidate.match(nativeTuple);
 const first=numberFirstHeading(candidate,headingPosition||explicitSubject),bare=labelled||native||first?null:candidate.match(bareTuple);
 const tuple=labelled??native??bare??first;
 if(!tuple)return null;
 const name=(first?.name??tuple[1]).replace(/,\s*$/,'').replace(/\s+/g,' '),label=labelled?.[2];
 const id=first?.id??(bare?bare[3]:tuple.slice(label?3:2,-1).find(Boolean)),rest=first?.rest??tuple.at(-1);
 const named=displayName.test(name.replace(nameParticle,' '));
 if(labelled&&!explicitSubject&&!named)return null;
 if(first){
  const streetAddress=/^[1-9]\d{0,3}$/.test(id)&&streetName.test(name)&&
   /^(?:Apt|Apartment|Unit|Suite|#)\.?\s*(?:[1-9]\d{0,3}[A-Z]?|[A-Z]\d{0,3})$/i.test(rest.trim());
  const ordinary=!first.unresolved&&first.plain&&
   (streetAddress||(scheduleNumber(name,id)||hhmm.test(id)&&timedField.test(name)||streetName.test(name)||countBeforeLabel(name,id)||
    emergencyNumber(name,id)||countedProgress(name,id)||
    /^[1-9]\d{0,2}$/.test(id)&&(participants.test(name)||countUnits.test(name))||briefService.test(candidate))&&
   (!rest||structuredHeadingTail.test(headingTail(rest))&&!episodeField.test(headingTail(rest))||
    ordinaryProseTail.test(rest.trim())&&!tailChartEvidence(rest.trim(),name,id).present));
  if(!explicitSubject&&(ordinary||reportYear(name,id)||first.plain&&!displayName.test(name.replace(nameParticle,' '))))return null;
 }
 const {tail,annotated,episode}=stripHeadingAnnotations(rest);
 const evidence=tailChartEvidence(tail,name,id);
 const unresolvedEpisode=episodeField.test(tail);
 const independent=first?.independent||spacedColumn.test(rest.match(/^\s*/)[0]);
 const qualifiedTail=clinicalAnnotation(rest,tail,independent);
 const knownTail=qualifiedTail||!tail||!unresolvedEpisode&&(formField(tail)||headingField.test(tail)||standaloneDate.test(tail)||evidence.present||
  (native||first)&&descriptiveHeadingFields(tail));
 // Keep the chart tuple when a header-like suffix needs attended review.
 const namedHeading=(native||first||bare&&id.length>=5&&/[ ,]/.test(name))&&named;
 const bodyDescription=namedHeading&&!headingPosition&&!episode&&!unresolvedEpisode&&
  (!/\d/.test(tail)||placeTail.test(tail)||clinicalCountTail.test(tail)||bodyAnnotation.test(headingTail(rest)));
 const ambiguous=!!first?.unresolved||evidence.conflict||!knownTail&&!bodyDescription&&(episode||unresolvedEpisode||
  namedHeading||!!labelled||headingPosition&&structuredHeadingTail.test(tail));
 if(!knownTail&&!ambiguous&&!bodyDescription)return null;
 const subjectField=explicitSubject||patientDemographic.test(headingTail(rest))||standaloneDate.test(tail)||patientIdFields(tail,true)[0]?.index===0;
 return {heading:`${name} (${id})`,name,id,bare:!!bare,marker:bare?.[2]?.trim(),labelled:label,subjectField,context:annotated||subjectField||!!tail,ambiguous,rest};
}
function patientHeading(line,headingPosition=false,previous='',next=''){
 const [chart]=line.matchAll(chartValue);
 if(chart?.index===0&&chart[0]===line&&/^(?:Chart\b|Patient$|Client$)/i.test(chart[1]))return null;
 if(episodeField.test(line)||episodeMetadata.test(line)||otherHeaderId.test(line)||phoneLine.test(line)||contactNumber.test(line)||
  scoredObservation.test(line)||progressAnnotation(line)||quantityField.test(line)||countField.test(line)||clinicalTiming(line)||headerFooter.test(line)||
  scopedPhone.test(line)||titledStaffNumber.test(line)||/^(?:Tax Identification|Taxpayer Identification)\s+\d{9}$/i.test(line)||
  /^\d{4}\s+(?:Tax )?Form$/i.test(line)||printedClockField.test(line)||pageDate.test(line)||
  /^(?:Final|Draft) - Electronically Signed:/i.test(line)||
  patientIdFields(line,true)[0]?.index===0)return null;
 if(patientDemographic.test(line)&&!stripHeadingAnnotations(line).tail)return null;
 const address=line.match(headerAddress);
 if(address&&addressValue.test(address[1]))return null;
 const tuple=chartTuple(line,headingPosition);
 if(!tuple)return null;
 const {heading,name,id,bare,marker,labelled,subjectField,context,ambiguous,rest}=tuple;
 if(labelled&&!subjectField&&!ambiguous&&(qualifiedIdentityRole(name)||/^ID$/i.test(labelled)&&nonChartIdRole.test(name)||
  /^ID$/i.test(labelled)&&localRecord.test(name)||/^Chart$/i.test(labelled)&&/^Medication$/i.test(name)))return null;
 const person=name.replace(nameParticle,' ').replace(/[ ,]+\d{1,2}(?:st|nd|rd|th)$/i,'');
 const staff=person.replace(staffTitle,'').replace(staffCredential,''),words=person.split(/[ ,]+/);
 if(!labelled&&!subjectField&&staff!==person&&staff.includes(' ')&&displayName.test(staff))return null;
 // Recognised clinical counts can look like a single-name patient heading.
 if(!labelled&&!subjectField&&/^[1-9]\d{0,2}$/.test(id)&&(countLabel.test(name)||countedNarrative.test(name)))return null;
 if(bare){
  const california=/ CA$/i.test(name)&&/^9[0-6]\d{3}$/.test(id);
  const address=!marker&&(words.length>=3||name.includes(',')||california)&&postalNumber.test(line);
  const plain=!context&&(!marker||marker===':');
  const observation=plain&&(/^(?:0|[1-9]\d{0,2})$/.test(id)&&observationLabel.test(name)||/^(?:0|[1-9]\d{0,3})$/.test(id)&&typedClinicalNumber.test(name));
  const joinedPlace=/\b(?:moved|relocated|transferred)\b.+\bto\s*$/i.test(previous)&&/^(?:and|where|before|after)\s+\p{Ll}/u.test(next);
  const yearAfterPlace=!context&&!marker&&!name.includes(',')&&yearNumber.test(id)&&/\b(?:Client|Patient)\b/i.test(previous)&&
   (joinedPlace||/[.!?]$/.test(line)&&/ (?:College|University|School)$/i.test(name)&&/\b(?:at|from)\s*$/i.test(previous));
  const curriculum=!context&&(!marker||marker==='#'||marker==='/'||/^No\.$/i.test(marker))&&
   (numberedGroup.test(name)||curriculumTitle.test(name)||marker==='#'&&numberedMedication.test(name));
  const otherNumber=numberedField.test(name)||administrativeNumber.test(name)||numericMeasurement.test(name)||numericDetail.test(name)||
   observation||plain&&(reportYear(name,id)||narrativeYear(name,id)||calendarContext(name,id)||assignedStaff.test(name)||scheduleNumber(name,id)||
    structuredRecordNumber.test(name)||administrativeField.test(name)||narrativeAmount.test(name))||yearAfterPlace||
   providerNameKey(name)===providerLabel||headingPosition&&officeLocation.test(name)||curriculum;
  const numericField=/^(?:0|[1-9]\d{0,2})$/.test(id)&&marker===':'&&(labeledClinical.test(name)||/^(?:Prior Arrests|(?:Dose|Injection) Number)$/i.test(name))||
   !marker&&/^[1-9]\d{0,5}$/.test(id)&&(localizedField.test(name)||documentNumber.test(name))||
   !marker&&hhmm.test(id)&&timedField.test(name)||
   !marker&&/^\d{10}$/.test(id)&&/^(?:Sponsor|Work|Home) Phone$/i.test(name)||
   !marker&&/^[1-9]\d{0,2}$/.test(id)&&/^(?:Sertraline Daily|Dr \p{Lu}[\p{L}'’-]+)$/iu.test(name)||
   /^(?:#|\/|No\.)$/i.test(marker??'')&&/^[1-9]\d?$/.test(id)&&
    (numberedActivity.test(name)||/^(?:Stages of Change|Gratitude List|Thinking Report|(?:CBT|DBT) (?:Module|Skill))$/i.test(name));
  const ending=rest.trim();
  const safeComment=ordinaryProseTail.test(ending)&&!tailChartEvidence(ending,name,id).present;
  const placeInNarrative=institutionalTitle.test(name)||headerVenue.test(name)||upperAcronym.test(name)||/\b(?:Jail|Mission|Towers)$/i.test(name);
  const narrativeReference=!marker&&!name.includes(',')&&yearNumber.test(id)&&
   ((institutionalTitle.test(name)||upperAcronym.test(name)&&name!==name.toUpperCase())&&separateYear.test(ending)||
    (!ending||ending==='.')&&(historicalEvent.test(name)||institutionalYear.test(name)||
     /\bhospitalized\b[^.!?]*\bat$/i.test(previous)&&/^(?:and|where|before|after)\s+\p{Ll}/u.test(next))||
    placeInNarrative&&wrappedPlaceLead.test(previous)&&
     (/^(?:and|where|while|when|after|before)\s+\p{Ll}/u.test(next)||ending==='.')||
    !ending&&/^(?:\p{L}+ (?:Courthouse|Treatment)|(?:Navy|Army) Veteran|Diagnosed \p{L}+|Hepatitis [A-Z]|Lost Job|Harbor UCLA)$/iu.test(name));
  if(!subjectField&&((numericField||otherNumber)&&(!ending||safeComment)||narrativeReference))return null;
  if(!validPatid(id)||!subjectField&&(address||!ambiguous&&otherNumber))return null;
  // A standalone full name with a plausible chart number can be a heading
  // within the body as well as in the opening block of a page.
  const namedId=words.length>=2&&words.length<=4&&displayName.test(person);
  const chartNumber=marker||/^0\d{3,}$/.test(id)||namedId&&id.length>=3;
  const narrative=narrativeName.test(name)&&(words.length>=3||!displayName.test(person));
  if(!subjectField&&(!chartNumber&&(!headingPosition||narrative||/^\d{4}$/.test(id)&&monthName.test(name))||
   !context&&(words.length<2||!marker&&id.length<3)))return null;
 }
 return displayName.test(person)||(labelled||context||id.length>=4)&&words.length<=5?
  {heading,name,id,ambiguous:ambiguous||!validPatid(id)}:null;
}
function wrappedHeading(line,next,headingPosition){
 if(!wrappedHeadingId.test(next)||pageFurniture(line))return null;
 const independent=numberFirstHeading(next);
 return independent&&!headingAnnotation.test(independent.name)?null:patientHeading(line+' '+next,headingPosition);
}
const chartCaption=String.raw`${patientNamePart}|${patientNameCaption}|${medicalRecordCaption}|(?:Patient|Client)[ \t]+(?:ID(?:[ \t]+Number)?|Number|No\.?)|Chart(?:[ \t]+(?:Number|No\.?|ID))?|PATID|MRN(?:[ \t]+No\.?)?`;
const stackedCaption=new RegExp(String.raw`(${chartCaption})[ \t]*([:=#])?`,'giu');
const inlineChartCaption=new RegExp(String.raw`^(${chartCaption})(?![\p{L}\p{N}])[ \t]*[:=#][ \t]*(.+)$`,'iu');
const ordinaryNameCaption=/^(?:Patient|Client)[ \t]+Name$/i;
const captionKey=title=>/\bFirst\s+Name$/i.test(title)?'first':/\bLast\s+Name$/i.test(title)?'last':
 /Name/i.test(title)?'name':'id';
const stackedId=/^(?:#\s*)?(\d{1,12})$/;
const stackedBracket=new RegExp('^'+bracketId+'$','iu');
const stackedIdValue=value=>value.match(stackedId)?.[1]??value.match(stackedBracket)?.slice(1).find(Boolean);
const stackedName=value=>displayName.test(value.replace(/[^\S\r\n]+/g,' ').replace(nameParticle,' '))?value:null;
function chartCaptions(raw){
 const labels=[...raw.matchAll(stackedCaption)];
 if(!labels.length||raw.replace(stackedCaption,'').replace(/[|;/\s]/g,''))return [];
 return labels.map(([,field,mark])=>({key:captionKey(field),mark,ordinary:ordinaryNameCaption.test(field)}));
}
function chartValues(labels,row){
 const columns=row.split(columnBoundary).map(value=>value.trim());
 if(columns.length>1)return columns;
 if(labels.length!==2)return columns;
 // A collapsed ID/name row still has a numeric cell at a known end.
 const keys=labels.map(label=>label.key).join(',');
 const value=keys==='id,name'?row.match(/^(#?\s*\d{1,12})\s+(.+)$/):
  keys==='name,id'?row.match(/^(.+?)\s+(#?\s*\d{1,12})$/):null;
 return value?value.slice(1):columns;
}
function inlineChartValue(row){
 const inline=row.match(inlineChartCaption);
 if(!inline||ordinaryNameCaption.test(inline[1]))return null;
 const key=captionKey(inline[1]);
 return key!=='id'||/^(?:Medical Record|(?:Patient|Client) (?:No\.?|Number)\b)/i.test(inline[1])?[key,inline[2]]:null;
}
function stackedChart(lines,i,headingPosition){
 const {raw}=lines[i],next=lines[i+1]?.raw??'',labels=chartCaptions(raw);
 const later=lines[i+2]?.raw??'';
 const result={stacked:true,end:i+1};
 const set=(key,value)=>{
  const parsed=key==='id'?stackedIdValue(value):stackedName(value);
  if(!parsed||Object.hasOwn(result,key))result.ambiguous=true;
  else result[key]=parsed;
 };
 const complete=()=>{
  if(result.first||result.last){
   if(!result.first||!result.last||result.name)result.ambiguous=true;
   else result.name=result.first+' '+result.last;
  }
  return result;
 };
 const adjacent=()=>{
  while(!result.ambiguous){
   const row=lines[result.end]?.raw??'',inline=inlineChartValue(row),captions=chartCaptions(row);
   if(inline){
    set(...inline);
    result.end++;
   }else if(captions.length===1){
    set(captions[0].key,lines[result.end+1]?.raw??'');
    result.end+=2;
   }else break;
  }
  return complete();
 };
 if(!labels.length){
  const inline=inlineChartValue(raw);
  if(inline){
   set(...inline);
   return adjacent();
  }
  const id=headingPosition&&stackedIdValue(raw),name=id&&/[ ,]/.test(next)&&stackedName(next);
  return name?{stacked:true,id,name,end:i+2}:null;
 }
 const nextLabels=chartCaptions(next);
 if(labels.length>1||nextLabels.length){
  const captions=[...labels,...nextLabels],firstValue=i+(nextLabels.length?2:1);
  const cells=chartValues(captions,lines[firstValue]?.raw??'');
  const values=cells.length===1?lines.slice(firstValue,firstValue+captions.length).map(({raw})=>raw):cells;
  if(values.length!==captions.length)return {...result,ambiguous:true};
  captions.forEach(({key},j)=>set(key,values[j]));
  result.end=firstValue+(cells.length===1?captions.length:1);
  return adjacent();
 }
 const [label]=labels,after=chartCaptions(later);
 // Ordinary "Client Name:" print fields can contain a native tuple or
 // demographics across lines. Keep the existing parser for those fields.
 if(label.ordinary&&(/^\(\s*(?:PATID|ID)\s*\)\s*[:=]?$/i.test(next)||
  label.mark&&!after.some(other=>other.key==='id')))return null;
 set(label.key,next);
 result.end=i+2;
 return adjacent();
}
const followsPatientLabel=(lines,i)=>patientNameFields(lines[i-1]?.raw??'',true)[0]?.index===0;
function pageHeadings(page){
 const headings=[];
 const lines=pageLines(page);
 let leading=true;
 for(let i=0;i<lines.length;i++){
  const {at,line,raw}=lines[i];
  const next=lines[i+1]?.line??'';
  const headingPosition=leading||formField(next);
  const stacked=stackedChart(lines,i,headingPosition);
  // A chart reference under a patient label belongs to the printed subject.
  // Check the reference against the chart below instead of treating its caption as a name.
  const reference=alternateChart.test(raw)&&followsPatientLabel(lines,i);
  const standalone=stacked||!reference&&patientHeading(raw,headingPosition,lines[i-1]?.line,next);
  const wrapped=!reference&&!standalone&&wrappedHeading(line,next,headingPosition);
  const patient=standalone||wrapped,after=stacked?.end??i+(wrapped?2:1);
  if(patient){
   let introduction=false;
   for(let j=after;j<lines.length&&formField(lines[j].line);j++){
    if(pageDate.test(lines[j].line)||/^Note Type\s*[:=]/i.test(lines[j].line)){introduction=true;break;}
   }
   headings.push({at,...patient,endAt:lines[after]?.at??page.length,introduction});
  }
  if(!pageFurniture(line)&&!formField(line))leading=false;
  if(stacked||wrapped)i=after-1;
 }
 return headings;
}
function printedAdditionalChartConflicts(page,identity){
 const lines=pageLines(page);
 return lines.some(({raw},i)=>{
  const [direct]=raw.matchAll(chartValue);
  if(direct?.index===0&&/^(?:Chart\b|Patient$|Client$)/i.test(direct[1])&&!agreesWithChart(chartValueId(direct),identity.patid))return true;
  if(!followsPatientLabel(lines,i))return false;
  const {tail,episode,annotated}=stripHeadingAnnotations(raw);
  const linked=/^(?:[,&:]|c\/o\s+|(?:Site|Guarantor|Roommate|Sibling|Spouse|Parent|Sponsor|Family Member|Emergency Contact)\s*[:=])/i.test(raw);
  if(linked){
   const subject=raw.replace(/^(?:[,&:]\s*|c\/o\s+|[^:]+:\s*)/i,'').trim();
   if(chartTuple(subject)||/^\p{L}.+\s+#\d+$/u.test(subject))
    return tailChartEvidence(subject,identity.name,identity.patid).conflict;
  }
  const headerAnnotation=episode||annotated||alternateChart.test(tail)||/^(?:Guarantor|Roommate|Sibling|Emergency Contact|Bed|Program(?: Completing Form)?)\s*[:=]/i.test(tail);
  return headerAnnotation&&tailChartEvidence(tail,identity.name,identity.patid).conflict;
 });
}
function printedPatients(page,headings){
 const labels=patientNameFields(page,true).filter(m=>!/Parameters Selected:\s*$/i.test(page.slice(Math.max(0,m.index-100),m.index))&&
  !headings.some(h=>h.stacked&&m.index>=h.at&&m.index<h.endAt));
 // Return one value per label, including empty values. A later patient
 // label cannot supply a missing value for the preceding label.
 return labels.flatMap((m,i)=>{
  const lines=page.slice(m.index+m[0].length,labels[i+1]?.index).split(/\r?\n/);
  let next=0,patient='';
  // Some extracts place the DOB label between a patient label and its value.
  while(next<lines.length&&(!patient||adjacentDob.test(patient)))patient=lines[next++].trim();
  if(adjacentDob.test(patient))patient='';
  const first=patient,heading=patientHeading(first,true);
  let continuationConflict=false;
  while(next<lines.length){
   const line=lines[next].trim();
   if(!identityContinuation.test(line)&&!patientDemographic.test(line)&&patientIdFields(line)[0]?.index!==0)break;
   const {tail,annotated}=stripHeadingAnnotations(line);
   if(heading&&annotated){
    continuationConflict||=tailChartEvidence(tail,heading.name,heading.id).conflict||
     !explicitPatientIdsMatch(tail,heading.id);
   }else patient+='\n'+line;
   next++;
  }
  // Bare Client/Patient labels also introduce quoted speech in note bodies.
  if(shortNameLabel.test(m[0])&&patient&&!displayName.test(first.split(/[([]/,1)[0].trim())&&
   !heading&&!patientIdFields(patient).length)return [];
  return [{at:m.index,patient:heading?heading.heading+patient.slice(first.length):patient,nameOnly:!m[0].includes('('),ambiguous:heading?.ambiguous||continuationConflict}];
 });
}
const parameterRange=new RegExp(String.raw`Parameters Selected:\s*Patient:\s*([^\r\n]+?(?:\r?\n[ \t]*[([][^\r\n]+?)?),\s*Date Range:\s*(${date})\s*[-\p{Pd}−]\s*(${date})(?![\d/])([^\r\n]*)`,'giu');
const intervalEndpoint=String.raw`(?:\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}|${namedDate}(?:,?\s+\d{4})?)`;
const competingRange=new RegExp(String.raw`^${intervalEndpoint}(?:\s*[-\p{Pd}−]\s*|\s+(?:to|through|thru|until)\s+)${intervalEndpoint}(?![\d/])`,'iu');
const rangeQualifier=(line,field)=>line.toLowerCase()===`(${field.toLowerCase()})`||/^inclusive$/i.test(line);
function parameterRangeAgrees({match,text},field,v){
 const suffix=match[4].trim();
 if(suffix&&!rangeQualifier(suffix,field)&&!pageNumber.test(suffix)&&!printedAt.test(suffix))return false;
 const rest=text.slice(match.index+match[0].length).trimStart();
 const rows=rest.split(/\r?\n\s*/);
 const i=rows.findIndex(line=>!rangeQualifier(line.trim(),field));
 const next=i<0?'':rows[i].trim(),after=rows[i+1]?.trim()??'';
 // The next independent field or detail line ends the parameter. A second
 // interval in the adjacent value block needs no explicit conjunction.
 return !dateContinues(next,after)&&!competingRange.test(rows.slice(Math.max(0,i),i+3).join(' '))&&
  !/^Date Range\s*:/i.test(next)&&iso(match[2])===v.start_date&&iso(match[3])===v.end_date;
}
export function verifyPrintout(pages,v,identity){
 const text=pages.map(p=>p.text).join('\n');
 const params=pages.flatMap(({text})=>[...text.matchAll(parameterRange)].map(match=>({match,text})));
 const completeParams=params.length>0&&params.length===[...text.matchAll(/Parameters Selected:/gi)].length;
 const parameterPatient=completeParams&&params.every(({match})=>matchingPatient(match[1],identity));
 const headings=pages.map(p=>pageHeadings(p.text));
 const printed=pages.flatMap((p,i)=>printedPatients(p.text,headings[i])).map(({patient,nameOnly,ambiguous})=>({
  matches:!ambiguous&&matchingPatient(patient,identity),
  supplemental:!ambiguous&&nameOnly&&displayName.test(patient)&&nameKey(patient)===nameKey(identity.name)
 }));
 const providers=[...text.matchAll(/\bProvider\s*:/gi)].filter(m=>printoutFieldAt(text,m.index)).map(m=>{
  const value=text.slice(m.index+m[0].length).trimStart().split(/\r?\n/,1)[0];
  const next=Math.min(patientNameFields(value)[0]?.index??value.length,patientIdFields(value)[0]?.index??value.length);
  return value.slice(0,next).trim();
 });
 const headingMatches=h=>!h.ambiguous&&(h.stacked?
  (h.id===undefined||agreesWithChart(h.id,identity.patid))&&(h.name===undefined||nameKey(h.name)===nameKey(identity.name)):
  matchingPatient(h.heading,identity));
 const fullStacked=headings.some(page=>page.some(h=>h.stacked&&h.name&&h.id&&headingMatches(h)));
 const pageIdentity=pages.every(({text},i)=>printedChartIdsMatch(text,identity.patid)&&!printedAdditionalChartConflicts(text,identity)&&
  pageLines(text).every(({line,raw})=>!(formField(line)||headingField.test(line))||
   !tailChartEvidence(raw,identity.name,identity.patid,true).conflict)&&
  headings[i].every(headingMatches));
 const inspectable=pages.every(({text,coverage})=>text.trim()?coverage===undefined||coverage==='text':coverage==='blank');
 const identity_ok=inspectable&&parameterPatient&&(fullStacked||printed.some(p=>p.matches))&&printed.every(p=>p.matches||p.supplemental)&&pageIdentity&&providers.length>0&&providers.every(s=>s===provider)&&['Progress Note Printout','Patient Medications Printout'].includes(v.form)&&text.split(/\r?\n/).some(line=>line.trim()===v.form.toUpperCase());
 const field=dateField(v.form),ranges_ok=completeParams&&params.every(p=>parameterRangeAgrees(p,field,v));
 const dates=pages.flatMap(p=>clinicalDateFields(p.text,field)).map(({day})=>day&&iso(day));
 const dates_ok=inspectable&&ranges_ok&&dates.length>0&&dates.every(d=>d!==null&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d&&d>=v.start_date&&d<=v.end_date);
 return {identity_ok,dates_ok,date_field:field,document_dates:[...new Set(dates.filter(Boolean))],parameters_verified:parameterPatient&&ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text)};
}
const lineStart=(text,at)=>text.lastIndexOf('\n',at-1)+1;
const signature=new RegExp(String.raw`^[ \t]*(Final|Draft) - Electronically Signed:\s*(${date})(?:;\s*([^\r\n]+?)\s*Date/Time:\s*([^\r\n]+))?`,'gim');
const completeFinal=sig=>sig?.[1].toLowerCase()==='final'&&!!sig[3]?.trim()&&!!sig[4]?.trim();
const finalSignatureAtEnd=text=>{
 const body=text.trimEnd(),sig=[...body.matchAll(signature)].at(-1);
 return completeFinal(sig)&&sig.index+sig[0].length===body.length;
};
function notePreamble(line){
 if(pageFurniture(line)||formField(line))return true;
 const heading=patientHeading(line,true);
 if(heading)return !heading.ambiguous;
 const label=patientNameFields(line)[0];
 if(label?.index!==0)return false;
 const labelledHeading=chartTuple(line.slice(label[0].length).trim(),true);
 return labelledHeading?!labelledHeading.ambiguous:!shortNameLabel.test(label[0]);
}
function preamble(text,datesOnly=false){
 const lines=pageLines(text);
 for(let i=0;i<lines.length;i++){
  const {line}=lines[i],next=lines[i+1]?.line??'';
  const stacked=stackedChart(lines,i,i===0||lines.slice(0,i).every(({line})=>pageFurniture(line)));
  if(stacked){
   if(stacked.ambiguous)return false;
   i=stacked.end-1;
   continue;
  }
  if(notePreamble(line)&&(!datesOnly||!noteField.test(line)))continue;
  const heading=wrappedHeading(line,next,true);
  if(!heading||heading.ambiguous)return false;
  i++;
 }
 return true;
}
function noteHeaders(text){
 const headings=pageHeadings(text),native=headings.filter(h=>!h.ambiguous&&(!h.stacked||h.name&&h.id)),labelled=printedPatients(text,headings)
  .filter(h=>!h.ambiguous&&patientLabelIdentity(h.patient)&&!text.slice(lineStart(text,h.at),h.at).trim())
  .map(h=>({at:lineStart(text,h.at),introduction:true}));
 return [...native,...labelled].sort((a,b)=>a.at-b.at);
}
function trailingPreamble(text,headers,after){
 const [header,...otherHeaders]=headers.filter(h=>h.at>=after&&preamble(text.slice(h.at)));
 if(header){
  const {at}=header,typed=pageLines(text.slice(at)).some(({line})=>noteField.test(line));
  // Two separate metadata blocks without an intervening date do not identify
  // which block owns the first date on the next page.
  const ambiguous=!typed&&!finalSignatureAtEnd(text.slice(after,at))||otherHeaders.some(h=>pageLines(text.slice(at,h.at)).some(({line})=>noteField.test(line))&&
   pageLines(text.slice(h.at)).some(({line})=>noteField.test(line)));
  return {cut:at,typed,ambiguous};
 }
 const lastFinal=[...text.slice(after).matchAll(signature)].filter(completeFinal).at(-1);
 if(lastFinal){
  const tail=text.slice(after+lastFinal.index+lastFinal[0].length);
  if(preamble(tail)&&pageLines(tail).some(({line})=>noteField.test(line)))return {typed:true,ambiguous:true};
 }
 return null;
}
function conflictingNoteFields(text){
 const fields=new Map();
 for(const {line} of pageLines(text)){
  const field=line.match(noteField);
  if(!field)continue;
  const key=field[1].toLowerCase(),value=field[2].trim();
  if(fields.has(key)&&fields.get(key)!==value)return true;
  fields.set(key,value);
 }
 return false;
}
function noteStarts(pages,field){
 const starts=[];
 let pending;
 for(const [page,{text}] of pages.entries()){
  const dates=clinicalDateFields(text,field),allHeaders=noteHeaders(text),headers=allHeaders.filter(h=>h.introduction).map(h=>h.at);
  if(!dates.length){
   if(pending&&!pageLines(text).every(({line})=>pageFurniture(line))){
    if(pending.typed)return null;
    pending=undefined;
   }
   const trailing=trailingPreamble(text,allHeaders,0);
   if(trailing)pending={page,...trailing};
   continue;
  }
  let prior,headerIndex=0,latestHeader;
  for(const {at,day} of dates){
   if(!day)return null;
   const line=lineStart(text,at),afterPrior=prior?text.indexOf('\n',prior.at)+1:0;
   // Work in extracted text order. The last complete patient header in the
   // new note's preamble can establish a boundary within a physical page.
   while(headerIndex<headers.length&&headers[headerIndex]<=at)latestHeader=headers[headerIndex++];
   const header=latestHeader>=afterPrior&&(!prior||latestHeader>prior.at)&&preamble(text.slice(latestHeader,line))?latestHeader:undefined;
   let cut=0;
   if(!prior){
    if(pending){
     const prefix=text.slice(0,line);
     if(pending.ambiguous||header!==undefined||!preamble(prefix)||
      conflictingNoteFields(pages[pending.page].text.slice(pending.cut)+'\n'+prefix))return null;
     starts.push({page:pending.page,cut:pending.cut,day});
     pending=undefined;
     prior={at,line,day};
     continue;
    }
    if(starts.length&&!preamble(text.slice(0,line))){
     if(header===undefined)return null;
     cut=header;
    }
    if(starts.length&&iso(day)===iso(starts.at(-1).day)&&header===undefined)return null;
   }else if(header!==undefined&&line>prior.line){
    cut=header;
   }else if(line>prior.line&&finalSignatureAtEnd(text.slice(afterPrior,line))){
    cut=line;
   }else{
    const onlyFields=line===prior.line||preamble(text.slice(afterPrior,line));
    if(onlyFields&&iso(day)===iso(prior.day)){
     prior={at,line,day};
     continue;
    }
    // A page containing only header fields may list distinct date-only
    // records. Without a new heading, any note content makes the split unsafe.
    if(!onlyFields||line===prior.line||!preamble(text,true))return null;
    cut=line;
   }
   if(cut&&cut===header&&noteField.test(pageLines(text.slice(afterPrior,cut)).at(-1)?.line??''))return null;
   starts.push({page,cut,day});
   prior={at,line,day};
  }
  const endOfDateRow=text.indexOf('\n',prior.at);
  const trailing=endOfDateRow<0?null:trailingPreamble(text,allHeaders,endOfDateRow+1);
  if(trailing)pending={page,...trailing};
 }
 return pending?.typed?null:starts;
}
// A wrapped provider can be the last labelled field before narrative begins.
// Each name component starts with a capital or is a single printed initial.
const providerNamePart=String.raw`(?:St\.|\p{Lu}[\p{L}\p{M}'’-]+|\p{Lu}\.?)`;
const providerParticle=String.raw`(?:d[aeiou]|del|della|la|las|le|los|van|von|der|den|di|bin|al)`;
const providerSuffix=String.raw`(?:Jr\.?|Sr\.?|II|III|IV|V)`;
const printedProviderName=new RegExp(String.raw`^(?:Dr\.\s+)?${providerNamePart}(?:,? +(?:${providerParticle} +)*${providerNamePart}){1,5}(?:,? +${providerSuffix})?$`,'u');
const providerNarrativeHeading=/^(?:(?:Client|Patient)\b|(?:Progress|Data)\b.*\b(?:Goals|Plan)$|Check In$|Subjective$|Mental Status$|Strengths and Needs$|Response to Interventions?$|Relapse Prevention Group$|.*\b(?:Note|Assessment|Review|Summary|Education|Observations|Update|Interventions?|Session|Counseling|Exam|Problems?|Goals?|Objectives?|Concerns?|Barriers?|Symptoms?|Observed|Collected)$)/i;
const qualifiedProviderValue=/\s+\((?:Counselor|Clinician|Provider|Therapist|Prescriber|\d{4,12})\)$/i;
const wrappedProviderValue=value=>!providerNarrativeHeading.test(value)&&printedProviderName.test(value.replace(qualifiedProviderValue,''));
export function describePrintout(pages,form,sha){
 const field=dateField(form),starts=noteStarts(pages,field);
 if(!starts)return null;
 const docs=[];
 for(const [k,{page,cut,day}] of starts.entries()){
  const next=starts[k+1],end=next?next.page+Number(next.cut>0):pages.length;
  const parts=pages.slice(page,end).map((p,i)=>p.text.slice(i?0:cut,page+i===next?.page?next.cut:undefined));
  const text=parts.join('\n');
  const fields=new Map();
  for(const part of parts){
   const rows=part.split(/\r\n?|\n/);
   for(const [row,line] of rows.entries()){
    const labels=[...line.matchAll(printedNoteLabel)];
    if(!labels.length||!/^(?:\d{1,3}[.)])?$/.test(line.slice(0,labels[0].index).trim()))continue;
    for(const [i,m] of labels.entries()){
     const key=m[1].toLowerCase().replace(/^rendering provider name$/,'provider name');
     let val=line.slice(m.index+m[0].length,labels[i+1]?.index).trim();
     if(!val&&labels.length===1&&noteField.test(line.trim())){
      const below=rows[row+1]?.trim()??'';
      const clockField=/^(?:service )?(?:start|end) time$/.test(key),following=rows[row+2]?.trim()??'';
      const providerValue=key==='provider name'&&wrappedProviderValue(below);
      const isolatedValue=clockField ? /^\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?$/i.test(below)
       : !!below&&!pageFurniture(below)&&!formField(below)&&
         (key==='provider name'?providerValue:!patientHeading(below,true)&&
          !/[:=!?]|[.;]$/.test(below)&&(formField(following)||/^(?:Final|Draft) - Electronically Signed:/i.test(following)));
      if(isolatedValue)val=below;
     }
     if(!fields.has(key))fields.set(key,val);
    }
   }
  }
  const value=label=>fields.get(label.toLowerCase())||null;
  const [sig,...otherSignatures]=text.matchAll(signature),final=sig?.[1].toLowerCase()==='final';
  if(otherSignatures.some(m=>m.slice(1).some((s,i)=>s?.trim()!==sig[i+1]?.trim())))return null;
  if(final&&(!sig[3]||!sig[4]))return null;
  if(next&&iso(next.day)===iso(day)&&!sig)return null;
  docs.push({document_ref:`${sha}:p${page+1}-${end}${cut?'@'+cut:''}`,source_record_id:null,document_type:form,first_page:page+1,last_page:end,service_date:field==='Date of Service'?iso(day):null,document_date:iso(day),date_basis:field,site:value(form==='Progress Note Printout'?'Program':'Program Completing Form'),episode:null,service_type:value('Service Type'),note_type:value('Note Type'),service_start_time:value('Service Start Time'),service_end_time:value('Service End Time'),provider_name:value('Provider Name'),status:final?'Final':sig?'Draft':null,finalized_date:final?iso(sig[2]):null,finalized_time:final?sig[3].trim():null,finalized_by:final?sig[4].trim():null});
 }
 return docs;
}
// Page reads include only the documents covering those PDF pages, including continuations.
export function pagePrintoutMetadata(d,{limit=50,offset=0}={},sourceDocuments){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 if(!Array.isArray(d?.pages)||d.documents!==undefined&&!Array.isArray(d.documents))throw new ReportError('SOURCE_CHANGED','Saved printout page metadata is invalid.',409);
 const derived=d.documents===undefined;
 if(derived&&(!['Progress Note Printout','Patient Medications Printout'].includes(d.form)||!/^([a-f0-9]{64})$/.test(d.pdf?.sha256||'')))throw new ReportError('SOURCE_CHANGED','Legacy printout provenance is incomplete.',409);
 const source=sourceDocuments??(derived?describePrintout(d.pages,d.form,d.pdf.sha256):undefined),docs=derived?source:d.documents;
 if(!docs)throw new ReportError('DOCUMENT_IDENTITY_REVIEW','Saved printout note boundaries require review.',409);
 let end=0;
 for(const [i,m] of docs.entries()){
  const split=m?.first_page===end&&source?.[i]?.first_page===end&&source[i-1]?.last_page===end;
  if(!m||!Number.isInteger(m.first_page)||!Number.isInteger(m.last_page)||!split&&m.first_page<=end||m.last_page<m.first_page||m.last_page>d.pages.length)throw new ReportError('SOURCE_CHANGED','Saved printout metadata has invalid page references.',409);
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
export async function openPrintoutViewer(p,{timeout=120000,element,viewerGuard=watchReportViewer({page:p,ctx:p.context()},p,'patient-documents',HOME_BLOCKERS)}={}){
 const process=element??await p.getByRole('button',{name:'Process',exact:true}).elementHandle({timeout:5000});
 const popup=p.waitForEvent('popup',{timeout});popup.catch(()=>{});
 const unverified=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The original printout Process window requires review.',409),
  {worker_review_required:true,review_reason:viewerGuard.refusal()??'viewer_process_unverified'});
 try{
  if(!await viewerGuard.process(process))throw unverified();
  const viewer=await viewerGuard.wait(popup);
  if(!await viewerGuard.bindPopup(viewer))throw unverified();
  return viewer;
 }catch(error){
  if(viewerGuard.refusal())throw unverified();
  throw error;
 }finally{if(!element)await process.dispose().catch(()=>{});}
}
export async function printout(r,v,id,dir,identity,update,rememberInput,{acceptCapture,pinInput}={}){
 const p=r.page,med=v.form==='Patient Medications Printout',field=p.getByRole('textbox',{name:med?'Patient Name (PATID) search':'PATID search',exact:true});
 guard(p);const patient=await field.inputValue();
 if(!matchingPatient(patient,identity)||!savedChartIdentityMatches(identity,identity)||!sameChartPatient({patid:v.patid??identity.patid,name:v.expected_name??identity.name},identity))throw new ReportError('IDENTITY_MISMATCH','Printout patient differs from the verified chart.',409);
 const process=await p.getByRole('button',{name:'Process',exact:true}).elementHandle({timeout:5000});
 const viewerGuard=watchReportViewer(r,p,'patient-documents',HOME_BLOCKERS);
 let received=false,verifiedPrintout,primary;
 const review=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED',verifiedPrintout
  ?'The verified printout download is retained privately. Its original viewer requires review before cleanup.'
  :received?'The original printout file is retained privately. Its viewer requires review before cleanup.':'The printout viewer requires review in its original window before a download can be accepted.',409),
  {worker_review_required:true,preserve_viewer:true,review_reason:viewerGuard.refusal()??'viewer_surface_unverified'});
 const requireViewer=async()=>{if(!await viewerGuard.clear())throw review();};
 try{
 const patientInput=await pinInput?.(field);
 await p.getByRole('button',{name:`${med?'Provider':'Select Provider(s)'} Clear`,exact:true}).click();
 await p.getByRole('option',{name:provider,exact:true}).click();
 const selected=await p.getByRole('option').evaluateAll(es=>es.filter(e=>e.classList.contains('ui-state-highlight')).map(e=>e.textContent.trim()));
 if(selected.length!==1||selected[0]!==provider)throw new ReportError('SCOPE_MISMATCH','Printout provider did not match Divine.',409);
 const start=p.getByRole('textbox',{name:'Start Date date',exact:true}),end=p.getByRole('textbox',{name:'End Date date',exact:true});
 const startInput=await pinInput?.(start),endInput=await pinInput?.(end);
 await setInquiryDates(p,startInput??start,endInput??end,v.start_date,v.end_date);
 guard(p);if(await field.inputValue()!==patient)throw new ReportError('IDENTITY_MISMATCH','Printout patient changed before generation.',409);
 if(await start.inputValue()!==dateText(v.start_date)||await end.inputValue()!==dateText(v.end_date))throw new ReportError('FILTER_MISMATCH','Printout dates changed before generation.',409);
 if(rememberInput){await rememberInput(field,patient);await rememberInput(start,dateText(v.start_date));await rememberInput(end,dateText(v.end_date));}
 update('Generating the patient-specific source printout');
 await acceptCapture?.([patientInput,startInput,endInput].filter(Boolean));
  const viewer=await openPrintoutViewer(p,{element:process,viewerGuard});
  await viewerGuard.wait(viewer.waitForURL(viewerUrl,{timeout:120000,waitUntil:'domcontentloaded'}));
  const frame=await viewerGuard.waitForControls(viewer,180000);if(!frame)throw review();
  await openExportDialog(frame,requireViewer);
  if(!await viewerGuard.selectFormat('Adobe Acrobat (PDF)'))throw review();
  const dl=await viewerGuard.receive(120000);
  if(!dl)throw review();
  await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.pdf`),stage=await mkdtemp(path.join(dir,'.printout-')),copy=path.join(stage,'download.pdf');
  try{
   await dl.saveAs(copy);
   if(!viewerGuard.receiptCurrent())throw review();
   await copyFile(copy,file,constants.COPYFILE_EXCL);
  }finally{await unlink(copy).catch(()=>{});await rmdir(stage).catch(()=>{});}
  received=true;
  const {data:pdfBytes,...fingerprint}=await readPrintout(file,{
   limited:()=>new ReportError('PDF_VALIDATION_UNAVAILABLE','Printout exceeds the supported PDF size. The original is retained privately.',503),
   changed:()=>new ReportError('INVALID_DOWNLOAD','Printout was not a supported PDF.',502)
  });
  const pages=await inspectPrintout(pdfBytes,()=>{
   viewerGuard.retain('printout_text_unavailable');
   return new ReportError('PDF_TEXT_UNAVAILABLE','PDF page text and graphical coverage could not be inspected. The original is retained privately.',502);
  });
  const verification=verifyPrintout(pages,v,identity);
  const verified=verification.identity_ok&&verification.dates_ok&&verification.parameters_verified&&!verification.empty_marker;
  const documents=verified?describePrintout(pages,v.form,fingerprint.sha256):null;
  const reviewFile=path.join(dir,`${id}.printout-review.json`);
  if(!documents){
   const uninspectable=pages.some(p=>p.coverage==='uninspectable');
   viewerGuard.retain(verified?'printout_note_boundaries_unverified':uninspectable?'printout_page_uninspectable':'catalog_result_mismatch');
   await writeFile(reviewFile,JSON.stringify({code:'DOCUMENT_IDENTITY_REVIEW',document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok}),{flag:'wx'}).catch(()=>{});
   throw Object.assign(new ReportError('DOCUMENT_IDENTITY_REVIEW',verified?'PDF note boundaries or signatures require review; the original is retained privately.':uninspectable
    ?'A PDF page contains content whose identity and dates require visual review. The original is retained privately.'
    :'PDF identity/date labels require review; the original is retained privately and has not been accepted as a verified document.',422),
    {worker_review_required:true,preserve_viewer:true});
  }
  if(!viewerGuard.acceptResultScope())throw review();
  const data={action:'printout',form:v.form,identity,request:{patient,provider,start_date:v.start_date,end_date:v.end_date,verified_before_generation:true},pdf:{source_file:file,...fingerprint,source_origin:viewerOrigin},document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok,verification,pages,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['A patient/date-specific printout does not establish all chart or medication history.','Clinical date and identity checks are retained separately from report parameter checks.']}};
  data.documents=documents;
  await writeFile(reviewFile,JSON.stringify(data,null,2),{flag:'wx'});
  verifiedPrintout=data;
  return data;
 }catch(error){primary=error;throw error;}
 finally{
  await process.dispose().catch(()=>{});
  if(!await viewerGuard.finish()){
   const error=review();
   if(primary instanceof ReportError&&primary.code!=='WORKER_REVIEW_REQUIRED'){
    Object.assign(primary,{worker_review_required:true,preserve_viewer:true,review_reason:error.review_reason});
   }else{
    if(verifiedPrintout)Object.defineProperty(error,'verifiedPrintout',{value:verifiedPrintout});
    throw error;
   }
  }
 }
}
