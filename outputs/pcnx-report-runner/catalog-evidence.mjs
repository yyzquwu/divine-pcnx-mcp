import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readBoundedFile } from './bounded-file.mjs';
import { maxCsvBytes, validationUnavailable } from './catalog-validation.mjs';
import { maxWorkbookBytes } from './ooxml.mjs';
import { hasCatalogPatientScope } from './catalog.mjs';

export const jobAttempt = j => j ? JSON.stringify([j.attempts??null,j.last_started_at??null,j.surface_requeues??0]) : '';
export const catalogEvidenceCode = 'CATALOG_EVIDENCE_REVIEW_REQUIRED';
export const catalogEvidenceMessage = 'Saved catalog evidence requires review. The original files are retained and this request will not run again.';
export const patientScopeReviewCode = 'PATIENT_SCOPE_REVIEW_REQUIRED';
export const patientScopeReviewMessage = 'This snapshot has no verified all-patient selection. Refresh the report for validated rows.';
export const hasCatalogPeriodScope = report => report==='progress-note-status';
export const catalogViewerProofRevision = 8;
export const attachmentDateProof = 'catalog-attachment-dates-v4';
export const historicalAttachmentDateProof = 'catalog-attachment-dates-v1';
export const isHistoricalAttachmentDateProof = proof => proof===historicalAttachmentDateProof||['catalog-attachment-dates-v2','catalog-attachment-dates-v3'].includes(proof);
export const attachmentDatePending = {code:'ATTACHMENT_DATE_VALIDATION_PENDING',message:'The saved attachment date check is pending. Retry after verification.'};
export const attachmentDateExhausted = {code:'ATTACHMENT_DATE_VALIDATION_RETRY_EXHAUSTED',message:'The saved attachment could not be checked after repeated verifier errors. Refresh the report for validated rows.'};
export const attachmentDateIssue = {code:'ATTACHMENT_DATE_REVIEW_REQUIRED',message:'This snapshot has no verified attachment date bounds. Refresh the report for validated rows.'};
export const catalogScopeIssue = report => hasCatalogPeriodScope(report) ?
  {code:'DATE_SCOPE_REVIEW_REQUIRED',message:'This snapshot has no verified report period. Refresh the report for validated rows.'} :
  {code:patientScopeReviewCode,message:patientScopeReviewMessage};
export const catalogCaptureProof = 'owned-report-export-v2';
const previousCaptureProof = 'owned-report-export-v1';
const countyCaptureProof = 'owned-report-export-v8-county-selector';
const dischargeCaptureProof = 'owned-report-export-v8-discharge-selector';
const progressPeriodProof = 'owned-report-export-v8-progress-note-period';
const historicalPeriodProofs = ['owned-report-export-v5-progress-note-period','owned-report-export-v6-progress-note-period','owned-report-export-v7-progress-note-period'];
const historicalPatientProofs = {
  'county-aid-code':['owned-report-export-v3-county-selector','owned-report-export-v4-county-selector','owned-report-export-v5-county-selector','owned-report-export-v6-county-selector','owned-report-export-v7-county-selector'],
  'discharge-reason':['owned-report-export-v3-discharge-selector','owned-report-export-v4-discharge-selector','owned-report-export-v5-discharge-selector','owned-report-export-v6-discharge-selector','owned-report-export-v7-discharge-selector']
};
const patientCaptureProofs = new Set([countyCaptureProof,dischargeCaptureProof,...Object.values(historicalPatientProofs).flat()]);
export const catalogProofFor = report => report === 'discharge-reason' ? dischargeCaptureProof :
  report === 'county-aid-code' ? countyCaptureProof : hasCatalogPeriodScope(report) ? progressPeriodProof : catalogCaptureProof;
export const patientScopeProved = scope => ['all','omitted'].includes(scope?.viewer) &&
  ['all','omitted'].includes(scope.attachment) && (scope.viewer === 'all' || scope.attachment === 'all') &&
  Object.keys(scope).length === 2;
export const currentPatientScopeProved = (report,record) => hasCatalogPatientScope(report) &&
  record?.patient_scope_proof===catalogProofFor(report)&&patientScopeProved(record.patient_scope);
export const currentPeriodProved = (report,record) => hasCatalogPeriodScope(report) && record?.date_scope_proof===progressPeriodProof;
// Both records were committed together after import verified the capture receipt and file.
export function archivedCaptureMatches(job,batch,{legacyDigest=false}={}){
  const result=job?.result;
  return job?.state==='complete'&&job.id===batch.id&&result?.snapshot_id===batch.id&&
    job.filters?.report===batch.report&&isDeepStrictEqual(job.filters,batch.filters)&&
    /^[a-f0-9]{64}$/.test(batch.sha256)&&(result.sha256===batch.sha256||legacyDigest&&!Object.hasOwn(result,'sha256'));
}
export function archivedPatientScopeProved(job,batch){
  return archivedCaptureMatches(job,batch)&&currentPatientScopeProved(batch.report,batch)&&
    job.result.patient_scope_proof===batch.patient_scope_proof&&isDeepStrictEqual(job.result.patient_scope,batch.patient_scope);
}
export function archivedPeriodProved(job,batch){
  return archivedCaptureMatches(job,batch)&&currentPeriodProved(batch.report,batch)&&currentPeriodProved(batch.report,job.result);
}
export const catalogRejected = code => ['INVALID_DOWNLOAD','REPORT_MISMATCH','IMPORT_INVALID'].includes(code);
export const catalogResultScope = result => ({
  programs: Array.isArray(result.programs) ? result.programs : undefined,
  defaults: result.form_defaults
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function catalogName(f,id){
  if(typeof id!=='string'||!/^[a-z0-9-]+$/i.test(id)||!/^[a-z0-9-]+$/.test(f.report)||f.date_basis&&!/^[a-z0-9-]+$/.test(f.date_basis)||
    ![f.start_date,f.end_date].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d))||!['csv','xlsx'].includes(f.format))return null;
  return `${f.report}${f.date_basis?`_${f.date_basis}`:''}_${f.start_date}_${f.end_date}_${id}.${f.format}`;
}
const entries = file => [file,`${file}.json`,`${file}.partial`,`${file}.json.partial`];
const entry = file => {
  try{return lstatSync(file,{bigint:true});}
  catch(e){return e.code==='ENOENT'?null:false;}
};
export const hasCatalogEvidence = file => entries(file).some(f=>entry(f)!==null);
export async function readCatalogMetadata(file) {
  const refuse = () => Object.assign(new Error(catalogEvidenceMessage),{code:catalogEvidenceCode});
  return JSON.parse(await readBoundedFile(`${file}.json`,2*1024*1024,{limited:refuse,changed:refuse}));
}

export function catalogMetadataMatches(meta,job,digest,{historical=false}={}){
  if(!meta||typeof meta!=='object'||Array.isArray(meta))return false;
  if([job.result,meta].some(record=>Object.hasOwn(record,'sha256')&&record.sha256!==digest))return false;
  const capture=meta.catalog_capture, scope=job.result.patient_scope, report=job.filters.report;
  const records=[job.result,meta,capture?.result];
  const fileProof=meta.attachment_date_proof, jobFileProof=job.result.attachment_date_proof;
  if(fileProof!==capture?.result?.attachment_date_proof||
    fileProof!==undefined&&fileProof!==attachmentDateProof&&!isHistoricalAttachmentDateProof(fileProof))return false;
  // Recovery may record a new validation of historical bytes without replacing
  // the original sidecar. Its new result still needs the exact archived digest.
  if(jobFileProof!==fileProof&&(!historical||jobFileProof!==attachmentDateProof||
    fileProof===attachmentDateProof||job.result.sha256!==digest))return false;
  const hasScopeClaim=records.some(record=>record&&(Object.hasOwn(record,'patient_scope')||Object.hasOwn(record,'patient_scope_proof')));
  if(patientCaptureProofs.has(capture?.proof)||hasScopeClaim){
    if(!hasCatalogPatientScope(report)||!patientScopeProved(scope)||
      !isDeepStrictEqual(scope,meta.patient_scope)||!isDeepStrictEqual(scope,capture?.result?.patient_scope))return false;
    // A completed original can retain a valid v3 byte receipt even when its
    // viewer proof predates the corrected page and footer checks.
    if(capture?.proof===catalogProofFor(report)){
      if(records.some(record=>!currentPatientScopeProved(report,record)))return false;
    }else{
      const earlier=historicalPatientProofs[report]?.indexOf(capture?.proof)??-1;
      if(!historical||earlier<0||records.some(record=>earlier===0 ? Object.hasOwn(record,'patient_scope_proof') :
        record.patient_scope_proof!==capture.proof))return false;
    }
  }
  if(capture?.proof===progressPeriodProof||historicalPeriodProofs.includes(capture?.proof)||
    records.some(record=>record&&Object.hasOwn(record,'date_scope_proof'))){
    if(!hasCatalogPeriodScope(report)||!(capture?.proof===progressPeriodProof||
      historical&&historicalPeriodProofs.includes(capture?.proof))||records.some(record=>record?.date_scope_proof!==capture.proof))return false;
  }else if(hasCatalogPeriodScope(report)&&!historical)return false;
  if(!Object.hasOwn(meta,'catalog_capture'))return true;
  return capture?.id===job.id&&capture.attempt===jobAttempt(job)&&
    isDeepStrictEqual(capture.filters,job.filters)&&capture.result?.name===job.result.name&&
    capture.sha256===digest;
}

export async function completedCatalogMatches(file,job,batch,digest,patientSelector,{retryReadError=false}={}){
  if(!/^[a-f0-9]{64}$/.test(digest)||batch&&Object.hasOwn(batch,'sha256')&&batch.sha256!==digest)return false;
  let meta;
  try{meta=await readCatalogMetadata(file);}
  catch(error){
    if(error.code!=='ENOENT'){
      if(retryReadError&&!(error instanceof SyntaxError)&&error.code!==catalogEvidenceCode)throw error;
      return false;
    }
    meta={}; // Some older completed exports have no sidecar; still check the job and batch digests.
  }
  const scope=job.result.patient_scope;
  return catalogMetadataMatches(meta,job,digest,{historical:true})&&(!scope||scope.attachment===patientSelector)&&
    (!batch||isDeepStrictEqual(scope,batch.patient_scope)&&job.result.patient_scope_proof===batch.patient_scope_proof&&
      job.result.date_scope_proof===batch.date_scope_proof&&
      (!job.result.attachment_date_proof||job.result.attachment_date_proof===batch.attachment_date_proof));
}

// Staging filenames are reserved before a download can write to them. A same-ID
// collision can never replace a published file, even if it arrives after the check.
export async function stageCatalog(file,save){
  if(hasCatalogEvidence(file))throw Object.assign(new Error(catalogEvidenceMessage),{code:'EEXIST'});
  const partial=`${file}.partial`;
  if(Buffer.isBuffer(save)){
    const handle=await open(partial,'wx',0o600);
    try{await handle.writeFile(save);await handle.sync();return save;}
    finally{await handle.close();}
  }
  await (await open(partial,'wx',0o600)).close();
  await save(partial);
  const handle=await open(partial,'r+');
  try{await handle.sync();}
  finally{await handle.close();}
  const format=path.extname(file).slice(1), refuse=()=>validationUnavailable(format);
  return readBoundedFile(partial,format==='csv'?maxCsvBytes:maxWorkbookBytes,{limited:refuse,changed:refuse});
}

export async function publishCatalog(file,data,meta,{id,attempt,filters,result,proof,admit}){
  const [artifact,sidecar,partial,metaPartial]=entries(file);
  const handle=await open(metaPartial,'wx',0o600);
  try{
    const capture={id,attempt,filters,result,proof,sha256:sha256(data)};
    await handle.writeFile(JSON.stringify({...meta,catalog_capture:capture},null,2));
    await handle.sync();
  }finally{await handle.close();}
  admit?.();
  await link(partial,artifact);
  await link(metaPartial,sidecar);
  // A crash after either link leaves the original intact. Recovery accepts
  // surplus staging names only when they name the same finalized files.
  await unlink(partial);
  await unlink(metaPartial);
}

export async function readCatalogEvidence(file,j,provider,inspectFile){
  const [artifact,sidecar,partial,metaPartial]=entries(file).map(entry);
  const same=(st,final)=>st===null||st?.isFile?.()&&st.dev===final.dev&&st.ino===final.ino;
  if(!artifact?.isFile?.()||!sidecar?.isFile?.()||!same(partial,artifact)||!same(metaPartial,sidecar))return null;
  const meta=await readCatalogMetadata(file);
  const {report,start_date,end_date,format}=j.filters,c=meta?.catalog_capture,r=c?.result;
  const generated=Date.parse(meta?.generated_at),started=Date.parse(j.last_started_at);
  if(![catalogProofFor(report),...(historicalPatientProofs[report]??[]),...(hasCatalogPeriodScope(report)?historicalPeriodProofs:[]),catalogCaptureProof,previousCaptureProof].includes(c?.proof)||c.id!==j.id||c.attempt!==jobAttempt(j)||!isDeepStrictEqual(c.filters,j.filters)||!r||
    meta.report!==report||meta.start_date!==start_date||meta.end_date!==end_date||meta.format!==format||meta.provider!==provider||
    r.name!==path.basename(file)||r.format!==format||typeof r.empty!=='boolean'||
    !Object.entries(r).every(([k,v])=>isDeepStrictEqual(v,meta[k]))||
    !Number.isSafeInteger(j.attempts)||j.attempts<1||!Number.isFinite(started)||
    !Number.isFinite(generated)||generated>Date.now()+60000||generated<started)return null;
  let checkedReceipt=false;
  const checked=await inspectFile(data=>{
    if(r.bytes!==data.length||c.sha256!==sha256(data)||Object.hasOwn(r,'sha256')&&r.sha256!==c.sha256)return null;
    checkedReceipt=true;
    return catalogResultScope(r);
  }).catch(error=>{
    if(checkedReceipt||error.status===503)throw error;
    return null;
  });
  if(!checked)return null;
  const {csv,data,patientSelector}=checked;
  // Earlier receipts can identify a definite attachment rejection. Current
  // patient-scope receipts bind the viewer check before a new snapshot is created.
  if(c.proof!==catalogProofFor(report)||!catalogMetadataMatches(meta,{...j,result:r},c.sha256)||
    (hasCatalogPatientScope(report)&&r.patient_scope.attachment!==patientSelector))return null;
  if(r.attachment_date_proof!==attachmentDateProof&&!hasCatalogPatientScope(report)&&!hasCatalogPeriodScope(report)&&!checked.attachmentDatesComplete)return null;
  if(csv&&(r.records!==csv.records||meta.records!==csv.records||r.empty!==csv.empty))return null;
  return {data,meta,result:{...r,sha256:c.sha256}};
}
