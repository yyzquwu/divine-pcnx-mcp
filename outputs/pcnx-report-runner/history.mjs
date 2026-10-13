export const clean = s => String(s ?? '').replace(/\s+/g,' ').trim();
export const medCols = ['Program','Patient Name','Patient ID','Completed By','Medication Review Date','Prescribing/Furnishing Practitioner','Prescribing/Furnishing Practitioner Free Text','Symptoms being treated',...Array.from({length:6},(_,i)=>[`Medication Name ${i+1}`,`Unlisted Medication ${i+1}`,...['Start Date','End Date','Status','Dosage','Frequency','Route','Additional'].map(k=>`Medication ${i+1} ${k}`)]).flat(),'Possible Side Effects','Other Side Effects','Comments','Form Status'];
export const dxCols = ['Provider','Client Name (PATID)','Record ID','Type of Diagnosis','Diagnosis Date','ICD-10 Code','Diagnosis Description','Status','Bill Order','Ranking','Classification','Present on Admission','Diagnosing Practitioner','Submitted By','Resolved Date','Remarks','Diagnosis Entry Date','Dx Form Submission Date'];
export const histId = report => report === 'diagnosis-history' ? 'Client Name (PATID)' : 'Patient ID';
export const histPid = (report,s) => report === 'diagnosis-history' ? clean(s).match(/\((\d+)\)$/)?.[1] : /^\d+$/.test(clean(s)) ? clean(s) : null;
export const isoDate = s => { const m=clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/),d=m&&`${m[3]}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`; return d&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d?d:null; };

export function inspectHistory(rows,spec) {
  const cols=spec.id==='medication-history'?medCols:dxCols;
  const header=rows.findIndex(r=>r.some(c=>clean(c)===histId(spec.id)));
  const flat=rows.flat().map(clean).join(' '),empty=/no data found|no records found/i.test(flat);
  if (!flat.toLowerCase().includes(spec.form.toLowerCase())) throw new Error('Wrong history report.');
  if (header<0 || rows[header].length!==cols.length || !rows[header].every((c,i)=>clean(c)===cols[i])) throw new Error('History report schema changed.');
  const id=cols.indexOf(histId(spec.id)), dataRows=[], layouts=new Set();
  for (const r of rows.slice(header+1)) {
    if (r.every(c=>!clean(c)) || r.length<=2 && /^Page\b/i.test(clean(r[0]))) continue;
    // Crystal CSV omits the Diagnosing Practitioner subreport. Verified against
    // the original XLSX N/O/P/Q/R cell positions; never shift those cells left.
    const omitted=spec.id==='diagnosis-history'&&r.length===17;
    const row=omitted?[...r.slice(0,12),null,...r.slice(12)]:r;
    if (row.length!==cols.length || !histPid(spec.id,row[id]) || spec.id==='diagnosis-history'&&!/^\d+$/.test(clean(row[2]))) throw new Error('History row width or patient identity invalid; source retained for review.');
    layouts.add(omitted?'diagnosis-csv-17-no-practitioner':'full-width');
    dataRows.push(row);
  }
  if (empty&&dataRows.length) throw new Error('History empty marker contradicts records.');
  if (!empty&&!dataRows.length) throw new Error('History export has headers but no records or explicit empty-result marker. Completeness is unverified; previous data retained.');
  if (layouts.size>1) throw new Error('Mixed history record layouts require review.');
  return {rows,header,dataRows,records:dataRows.length,empty,empty_marker:empty?'No Data Found':null,source_layout:[...layouts][0]||'empty',omitted_fields:layouts.has('diagnosis-csv-17-no-practitioner')?['Diagnosing Practitioner']:[],charset:'utf-8'};
}

export function entries(report,r,seq) {
  const patid=histPid(report,r[histId(report)]), source={source_row:seq+1,patid,source:r};
  if (report==='diagnosis-history') return [{...source,slot:0,site:null,record_id:r['Record ID'],code:r['ICD-10 Code'],description:r['Diagnosis Description'],status:r.Status||null,diagnosis_date:isoDate(r['Diagnosis Date']),resolved_date:isoDate(r['Resolved Date']),entry_date:isoDate(r['Diagnosis Entry Date']),submission_date:isoDate(r['Dx Form Submission Date']),practitioner:r['Diagnosing Practitioner']||null}];
  return Array.from({length:6},(_,i)=>i+1).filter(i=>medCols.slice(8+(i-1)*9,8+i*9).some(k=>clean(r[k]))).map(i=>({...source,slot:i,site:r.Program||null,name:r[`Medication Name ${i}`]||null,unlisted_name:r[`Unlisted Medication ${i}`]||null,status:r[`Medication ${i} Status`]||null,review_date:isoDate(r['Medication Review Date']),start_date:isoDate(r[`Medication ${i} Start Date`]),end_date:isoDate(r[`Medication ${i} End Date`]),route:r[`Medication ${i} Route`]||null,dosage:r[`Medication ${i} Dosage`]||null,frequency:r[`Medication ${i} Frequency`]||null,additional:r[`Medication ${i} Additional`]||null,symptoms:r['Symptoms being treated']||null,symptoms_scope:'all medications on source form; not drug-specific indication',practitioner:r['Prescribing/Furnishing Practitioner']||null,practitioner_free_text:r['Prescribing/Furnishing Practitioner Free Text']||null,form_status:r['Form Status']||null}));
}

export function quality(report,data) {
  const ee=data.flatMap((r,i)=>entries(report,r,i));
  const fields=report==='medication-history'?['name','unlisted_name','route','symptoms','review_date','start_date','end_date','status']:['code','diagnosis_date','resolved_date','entry_date','submission_date','status'];
  return {source_rows:data.length,entries:ee.length,forms_without_medication:report==='medication-history'?data.filter((r,i)=>!entries(report,r,i).length).length:undefined,missing_or_unreadable:Object.fromEntries(fields.map(k=>[k,ee.filter(r=>r[k]===null||r[k]==='').length])),interpretation:'Blank fields remain unknown. Repeated forms and medications are not unique patients or confirmed treatment exposure.'};
}
