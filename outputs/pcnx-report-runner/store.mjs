import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { attachmentIdentity } from './legacy-attachments.mjs';
import path from 'node:path';
import {isFullyQualified} from './paths.mjs';
import { assertCatalogCsv, catalogIdentifierLabels, CatalogSectionMismatch, inspectCsv, CsvLimit } from './csv.mjs';
import { hasCatalogPatientScope, reportById } from './catalog.mjs';
import { rowColumns, endDateReports } from './catalog-plans-drafts.mjs';
import { ReportError, provider, readCatalogBytes } from './report.mjs';
import { inspectCatalogParameters } from './report-header.mjs';
import { csvUnavailable, maxCsvBytes } from './catalog-validation.mjs';
import { histId, histPid, entries, quality } from './history.mjs';
import {chartRequestId} from './document-preflight.mjs';
import {derivedValue, fallbackSql} from './derived-columns.mjs';
import {jobAttempt,catalogCaptureProof,catalogProofFor,catalogEvidenceCode,catalogEvidenceMessage,catalogMetadataMatches,catalogResultScope,readCatalogMetadata,archivedPatientScopeProved,currentPatientScopeProved,hasCatalogPeriodScope,archivedPeriodProved,currentPeriodProved,catalogScopeIssue,archivedCaptureMatches,attachmentDateProof,isHistoricalAttachmentDateProof,attachmentDateIssue,attachmentDatePending,attachmentDateExhausted} from './catalog-evidence.mjs';

export const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
export const key = f => JSON.stringify(Object.fromEntries(Object.keys(f).sort().map(k=>[k,k==='programs'?[...f[k]].sort():f[k]])));
const scopeCols = "json_extract(k,'$.report'),json_extract(k,'$.programs'),COALESCE(json_extract(k,'$.date_basis'),'')";
const scopeWhere = "json_extract(k,'$.report')=? AND json_extract(k,'$.programs')=? AND COALESCE(json_extract(k,'$.date_basis'),'')=?";
const states = v => Array.isArray(v) ? v : [v];
const now = () => new Date().toISOString();
const iso = s => { const m = norm(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/); const d = m && `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; return d && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d) ? d : null; };
const err = (code, message, status = 400) => { throw new ReportError(code, message, status); };

const archiveHold = issue => JSON.stringify({state:'held',error:issue.code});
const legacyArchiveHolds = [attachmentDateIssue,attachmentDatePending,attachmentDateExhausted].map(archiveHold);
const retryIssue = retryAt => retryAt ? attachmentDatePending : attachmentDateExhausted;

function archivedViewerScopeIssue(b,job) {
  if(hasCatalogPatientScope(b.report)&&!archivedPatientScopeProved(job,b)||
    hasCatalogPeriodScope(b.report)&&!archivedPeriodProved(job,b))return catalogScopeIssue(b.report);
  return null;
}

function catalogArchiveFilters(filters) {
  return !!filters&&filters.format==='csv'&&Array.isArray(filters.programs)&&filters.programs.length>0&&
    filters.programs.every(p=>typeof p==='string'&&p.length>0)&&[filters.start_date,filters.end_date].every(d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d));
}

function legacyAttachmentCandidate(b,job,downloads) {
  if(!b||!reportById(b.report)||archivedViewerScopeIssue(b,job)||!archivedCaptureMatches(job,b,{legacyDigest:true}))return null;
  const proof=b.attachment_date_proof, filters=job.filters;
  if(proof!==job.result.attachment_date_proof||proof!==undefined&&!isHistoricalAttachmentDateProof(proof)||
    !catalogArchiveFilters(filters)||
    !Number.isSafeInteger(b.records)||b.records<0||typeof b.source_file!=='string'||!b.source_file||
    !isFullyQualified(b.source_file)||path.basename(b.source_file)!==job.result.name||job.result.format!=='csv'||
    downloads&&path.resolve(b.source_file)!==path.join(downloads,job.result.name)||
    job.result.records!==undefined&&job.result.records!==b.records)return null;
  const {programs,form_defaults}=job.result;
  if(programs!==undefined&&(!Array.isArray(programs)||programs.some(p=>typeof p!=='string'))||
    form_defaults!==undefined&&(!form_defaults||typeof form_defaults!=='object'||Array.isArray(form_defaults)))return null;
  const scope=catalogResultScope(job.result), patientSelector=hasCatalogPatientScope(b.report)?job.result.patient_scope.attachment:undefined;
  const binding=JSON.stringify([b.report,b.sha256,b.records,b.source_file,filters,scope,proof,jobAttempt(job),patientSelector,job.result.patient_scope_proof,job.result.date_scope_proof]);
  return {id:b.id,file:b.source_file,sha256:b.sha256,records:b.records,filters,scope,binding,patientSelector,job,batch:b,
    viewerVerified:hasCatalogPatientScope(b.report)||hasCatalogPeriodScope(b.report)};
}

function parsedMetadata(text) {
  if(text==null)return null;
  try{const value=JSON.parse(text);return value&&typeof value==='object'&&!Array.isArray(value)?value:null;}catch{return null;}
}

export class Store {
  constructor(file,{readOnly=false,downloads}={}) {
    this.downloads=downloads===undefined?undefined:path.resolve(downloads);
    this.db = new DatabaseSync(file,{readOnly});
    this.stmts = new Map();

    if(readOnly)this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    else {
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, k TEXT NOT NULL, state TEXT NOT NULL, d TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_k ON jobs(k,state);
      CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, report TEXT NOT NULL, k TEXT NOT NULL, at TEXT NOT NULL, d TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_outbox (snapshot_id TEXT PRIMARY KEY REFERENCES batches(id), state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, receipt TEXT);
      CREATE INDEX IF NOT EXISTS archive_due ON archive_outbox(state,next_at);
      CREATE TABLE IF NOT EXISTS legacy_attachment_checks (
        batch TEXT PRIMARY KEY REFERENCES batches(id) ON DELETE CASCADE, version TEXT NOT NULL,
        binding TEXT NOT NULL, file_identity TEXT NOT NULL, verified INTEGER NOT NULL CHECK(verified IN (0,1))
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS archive_capture AFTER INSERT ON batches BEGIN INSERT OR IGNORE INTO archive_outbox(snapshot_id) VALUES(NEW.id); END;
      CREATE TABLE IF NOT EXISTS store_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS queue_review_hold (id INTEGER PRIMARY KEY CHECK(id=1));
      CREATE TABLE IF NOT EXISTS rows (batch TEXT NOT NULL REFERENCES batches(id), seq INTEGER NOT NULL, patid TEXT NOT NULL, site TEXT, status TEXT, loc TEXT, end_date TEXT, d TEXT NOT NULL, PRIMARY KEY(batch,seq));
      CREATE INDEX IF NOT EXISTS rows_lookup ON rows(batch,patid,site,status);
      CREATE TABLE IF NOT EXISTS history_entries (batch TEXT NOT NULL REFERENCES batches(id), seq INTEGER NOT NULL, slot INTEGER NOT NULL, patid TEXT NOT NULL, site TEXT, status TEXT, d TEXT NOT NULL, PRIMARY KEY(batch,seq,slot));
      CREATE INDEX IF NOT EXISTS history_lookup ON history_entries(batch,patid,site,status);
      CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state);
      CREATE INDEX IF NOT EXISTS jobs_scope ON jobs(${scopeCols});
      CREATE INDEX IF NOT EXISTS jobs_patient_documents ON jobs(json_extract(d,'$.result.identity.patid')) WHERE state='complete' AND json_extract(d,'$.filters.report')='patient-documents';
      CREATE INDEX IF NOT EXISTS jobs_patient_document_requests ON jobs(${chartRequestId},json_extract(d,'$.filters.action')) WHERE json_extract(d,'$.filters.report')='patient-documents';
      CREATE INDEX IF NOT EXISTS jobs_document_parent ON jobs(json_extract(d,'$.filters.index_snapshot_id')) WHERE json_extract(d,'$.filters.report')='patient-documents' AND json_extract(d,'$.filters.action')='document';
      CREATE INDEX IF NOT EXISTS batches_k_at ON batches(k,at);
      CREATE INDEX IF NOT EXISTS batches_all ON batches(report,json_extract(d,'$.filters.programs'));
      CREATE INDEX IF NOT EXISTS rows_patient_nocase ON rows(batch,patid COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS rows_site_status ON rows(batch,site COLLATE NOCASE,status COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS history_site_status ON history_entries(batch,site COLLATE NOCASE,status COLLATE NOCASE);`);
    // JSON field order is not request scope. Migrate internal lookup keys atomically;
    // original filters, source metadata, IDs, rowids and evidence bytes are retained.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const applied=this.db.prepare('SELECT 1 FROM store_migrations WHERE id=?'),mark=this.db.prepare('INSERT INTO store_migrations VALUES (?,?)');
      if(!applied.get('canonical-request-keys-v1')) {
        for(const table of ['jobs','batches']) {
          const update=this.db.prepare(`UPDATE ${table} SET k=? WHERE id=?`);
          for(const r of this.db.prepare(`SELECT id,k FROM ${table} ORDER BY rowid`).iterate()) {
            const canonical=key(JSON.parse(r.k));if(canonical!==r.k)update.run(canonical,r.id);
          }
        }
        mark.run('canonical-request-keys-v1',now());
      }
      if(!applied.get('initial-archive-outbox-v1')) {this.db.exec('INSERT OR IGNORE INTO archive_outbox(snapshot_id) SELECT id FROM batches');mark.run('initial-archive-outbox-v1',now());}
      if(!applied.get('legacy-attachment-retries-v1')){
        this.db.exec(`ALTER TABLE legacy_attachment_checks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE legacy_attachment_checks ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;`);
        mark.run('legacy-attachment-retries-v1',now());
      }
      // Hold metadata column for databases created before durable hold details. Checked by schema rather than
      // a store_migrations marker so existing migration bookkeeping is unchanged.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('queue_review_hold') WHERE name='d'").get())this.db.exec('ALTER TABLE queue_review_hold ADD COLUMN d TEXT');
      // Historical job.worker_hold describes what happened at the time. Only a
      // checkpoint opened by the new lifecycle can prove a hold is still active.
      if(!applied.get('active-worker-holds-v1')){
        this.db.exec(`CREATE TABLE active_worker_holds (id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL,
          hold_since TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('pending','held'))) STRICT`);
        mark.run('active-worker-holds-v1',now());
      }
      // Keep the v1 table compatible with releases using its four-value INSERT.
      if(!applied.get('worker-hold-attempts-v1')){
        this.db.exec(`CREATE TABLE worker_hold_attempts (
          id TEXT PRIMARY KEY REFERENCES active_worker_holds(id) ON DELETE CASCADE,
          attempt TEXT NOT NULL) STRICT`);
        mark.run('worker-hold-attempts-v1',now());
      }
      if(!applied.get('worker-hold-kind-v1')){
        this.db.exec(`CREATE TABLE worker_hold_kinds (
          id TEXT PRIMARY KEY REFERENCES active_worker_holds(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind IN ('serial','legacy_serial','catalog'))) STRICT`);
        mark.run('worker-hold-kind-v1',now());
      }
      this.db.exec('COMMIT');
    } catch(e){this.db.exec('ROLLBACK');this.db.close();throw e;}
    }
    this.hasLegacyAttachmentChecks=!readOnly||!!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_attachment_checks'").get();
    this.hasWorkerAttempts=!readOnly||!!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_hold_attempts'").get();
    this.hasWorkerHoldKind=!readOnly||!!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_hold_kinds'").get();
    this.calculations=new Map();this.calculationBytes=0;
    this.cacheMaxBytes=64*1024*1024;this.cacheMaxEntries=64;this.cacheTtlMs=15*60000;
    this.cacheStamp=this.dataStamp();
  }
  close() { this.calculations.clear();this.db.close(); }
  dataStamp() { return `${this.stmt('PRAGMA data_version').get().data_version}:${this.stmt('SELECT total_changes() n').get().n}`; }
  sourceUnchanged(stamp) {
    const current=this.dataStamp();
    if(current!==stamp){this.calculations.clear();this.calculationBytes=0;this.cacheStamp=current;err('SOURCE_READ_FAILED','Saved source changed during calculation. Retry using the currently selected sources.');}
  }
  calculation(id,calculate) {
    // Raw SQL and other connections are allowed: fail conservatively on any
    // unrecognized mutation, even when source IDs/fingerprints did not change.
    const stamp=this.dataStamp(),at=Date.now();
    if(stamp!==this.cacheStamp){this.calculations.clear();this.calculationBytes=0;this.cacheStamp=stamp;}
    for(const [k,c] of this.calculations)if(c.expires<=at){this.calculations.delete(k);this.calculationBytes-=c.bytes;}
    let c=this.calculations.get(id);
    if(c){this.calculations.delete(id);this.calculations.set(id,c);return c.value;}
    const value=calculate(),bytes=Buffer.byteLength(id)+Buffer.byteLength(JSON.stringify(value));
    this.sourceUnchanged(stamp);
    // Never publish a failed or partial calculation. Oversized values are served
    // once without retention; LRU and fixed expiry bound resident calculations.
    if(bytes<=this.cacheMaxBytes&&this.cacheMaxEntries>0){
      while(this.calculations.size>=this.cacheMaxEntries||this.calculationBytes+bytes>this.cacheMaxBytes){const k=this.calculations.keys().next().value;this.calculationBytes-=this.calculations.get(k).bytes;this.calculations.delete(k);}
      c={value,bytes,expires:at+this.cacheTtlMs};this.calculations.set(id,c);this.calculationBytes+=bytes;
    }
    return value;
  }
  stmt(sql) {
    if (!this.stmts.has(sql)) { if (this.stmts.size >= 64) this.stmts.delete(this.stmts.keys().next().value); this.stmts.set(sql,this.db.prepare(sql)); }
    return this.stmts.get(sql);
  }
  job(id) { return parsedMetadata(this.stmt('SELECT d FROM jobs WHERE id=?').get(id)?.d); }
  // The first hold keeps its original metadata; repeated holds do not move hold_since or the triggering job.
  queueReview(value,meta) { if(value===true){this.reviewHold=true;const {changes}=this.stmt('INSERT OR IGNORE INTO queue_review_hold (id) VALUES (1)').run();if(changes&&meta)this.stmt('UPDATE queue_review_hold SET d=? WHERE id=1').run(JSON.stringify(meta));}else if(value===false){this.stmt('DELETE FROM queue_review_hold WHERE id=1').run();this.reviewHold=false;}return this.reviewHold||!!this.stmt('SELECT 1 FROM queue_review_hold WHERE id=1').get(); }
  // Metadata for an active report-date hold: { hold_since, code, job_id, report }. Null when no hold is recorded.
  queueHold() { try{const r=this.stmt('SELECT d FROM queue_review_hold WHERE id=1').get();return r?JSON.parse(r.d??'{}'):null;}catch{return null;} }
  workerHolds() {
    return this.stmt(this.hasWorkerAttempts?
      `SELECT h.*,a.attempt,${this.hasWorkerHoldKind?'k.kind':'NULL'} AS kind FROM active_worker_holds h LEFT JOIN worker_hold_attempts a ON a.id=h.id ${this.hasWorkerHoldKind?'LEFT JOIN worker_hold_kinds k ON k.id=h.id':''} ORDER BY h.rowid`:
      'SELECT *,NULL AS attempt,NULL AS kind FROM active_worker_holds ORDER BY rowid').all();
  }
  beginWorkerHold(id,jobId,since,phase='pending',{bindAttempt=false,kind=null,failedJob=null}={}) {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.stmt('INSERT INTO active_worker_holds VALUES (?,?,?,?)').run(id,jobId,since,phase);
      if(bindAttempt||kind)this.stmt('INSERT INTO worker_hold_attempts VALUES (?,?)').run(id,bindAttempt?jobAttempt(this.job(jobId)):'');
      if(kind)this.stmt('INSERT INTO worker_hold_kinds VALUES (?,?)').run(id,kind);
      if(failedJob)this.save(failedJob);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  retainWorkerHold(id) {
    if(this.stmt("UPDATE active_worker_holds SET phase='held' WHERE id=? AND phase='pending'").run(id).changes!==1)throw Error('Worker hold checkpoint is missing.');
  }
  interruptWorkerJobs(holds,{legacy=false}={}) {
    for(const {job_id,attempt,kind} of holds){
      const j=this.job(job_id);
      if(!j||!['queued','running','waiting_sign_in'].includes(j.state))continue;
      // A legacy checkpoint can block replay at startup. A live or acknowledged
      // checkpoint needs an exact attempt match before changing any job state.
      if(attempt===null?!legacy:attempt!==jobAttempt(j))continue;
      const message=kind==='catalog'?catalogEvidenceMessage:kind==='serial'?'The original serial task required review before this request could finish. The service did not replay it.':'The worker surface required review before this request could finish. The service did not replay it.';
      this.save({...j,state:'failed',code:kind==='catalog'?catalogEvidenceCode:'INTERRUPTED',message,finished_at:now()});
    }
  }
  settleWorkerHolds(holds,{interrupt=false}={}) {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const read=this.stmt('SELECT h.job_id,a.attempt,k.kind FROM active_worker_holds h LEFT JOIN worker_hold_attempts a ON a.id=h.id LEFT JOIN worker_hold_kinds k ON k.id=h.id WHERE h.id=?');
      const remove=this.stmt('DELETE FROM active_worker_holds WHERE id=?');
      let clearedLegacy=false;
      for(const {id} of holds){
        const row=interrupt?read.get(id):null;
        if(remove.run(id).changes!==1)throw Error('Worker hold checkpoint is missing.');
        if(interrupt)this.interruptWorkerJobs([row]);
        if(row?.kind==='legacy_serial')clearedLegacy=!!this.stmt("DELETE FROM queue_review_hold WHERE json_extract(d,'$.code')='WORKER_REVIEW_REQUIRED' AND json_extract(d,'$.job_id')=?").run(row.job_id).changes||clearedLegacy;
      }
      this.db.exec('COMMIT');
      if(clearedLegacy)this.reviewHold=false;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  jobs(v) { const ss=v===undefined?[]:states(v); return this.stmt(`SELECT d FROM jobs${v===undefined?'':` WHERE state IN (${ss.map(()=>'?').join(',')})`} ORDER BY rowid`).all(...ss).map(r=>JSON.parse(r.d)); }
  first(v) { const ss=states(v),r=this.stmt(`SELECT d FROM jobs WHERE state IN (${ss.map(()=>'?').join(',')}) ORDER BY rowid LIMIT 1`).get(...ss); return r ? JSON.parse(r.d) : undefined; }
  count(v) { const ss=states(v); return this.stmt(`SELECT COUNT(*) n FROM jobs WHERE state IN (${ss.map(()=>'?').join(',')})`).get(...ss).n; }
  save(j) {
    const stamp=this.calculations.size?this.dataStamp():null;
    this.stmt('INSERT INTO jobs VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET k=excluded.k,state=excluded.state,d=excluded.d').run(j.id, key(j.filters), j.state, JSON.stringify(j));
    // A known metadata-only update preserves immutable calculations. Freshness
    // is queried separately on every response, including continuation pages.
    if(stamp){const after=this.dataStamp(),[dv,n]=stamp.split(':'),[nextDv,nextN]=after.split(':');if(stamp===this.cacheStamp&&dv===nextDv&&Number(nextN)===Number(n)+1)this.cacheStamp=after;}
    return j;
  }
  batch(id) { const r = this.stmt('SELECT d FROM batches WHERE id=?').get(id); return parsedMetadata(r?.d); }
  snapshotScopeIssue(b, job) {
    if(!b||typeof b.report!=='string')return attachmentDateIssue;
    if(!reportById(b.report))return null;
    if(job===undefined)job=this.job(b.id);
    const viewerIssue=archivedViewerScopeIssue(b,job);
    if(viewerIssue)return viewerIssue;
    const state=this.attachmentDateState(b,job);
    return state==='verified'?null:state==='pending'?attachmentDatePending:
      state==='exhausted'?attachmentDateExhausted:attachmentDateIssue;
  }
  snapshotEligible(b, job) { return !this.snapshotScopeIssue(b,job); }
  attachmentDateState(b,job) {
    if(!catalogArchiveFilters(b.filters))return 'unresolved';
    if(b.attachment_date_proof===attachmentDateProof)
      return job?.result?.attachment_date_proof===attachmentDateProof&&archivedCaptureMatches(job,b)?'verified':'unresolved';
    const candidate=legacyAttachmentCandidate(b,job,this.downloads);
    if(!candidate)return 'unresolved';
    const receipt=this.hasLegacyAttachmentChecks&&this.stmt('SELECT * FROM legacy_attachment_checks WHERE batch=?').get(b.id);
    if(!receipt||receipt.version!==attachmentDateProof||receipt.binding!==candidate.binding)return 'pending';
    const identity=attachmentIdentity(candidate.file);
    if(!this.legacyAttachmentReceiptMatches(receipt,candidate,identity))return 'pending';
    if(receipt.retry_count)return receipt.retry_at?'pending':'exhausted';
    return receipt.verified===1?'verified':'unresolved';
  }
  legacyAttachmentReceiptMatches(receipt,candidate,identity) {
    return !!identity&&receipt?.version===attachmentDateProof&&receipt.binding===candidate.binding&&receipt.file_identity===identity;
  }
  legacyAttachmentPage(after) {
    return this.stmt(`SELECT b.rowid AS cursor,b.d AS batch,j.d AS job,
      c.version,c.binding,c.file_identity,c.verified,c.retry_count,c.retry_at FROM batches b
      JOIN jobs j ON b.id=j.id LEFT JOIN legacy_attachment_checks c ON b.id=c.batch
      WHERE b.rowid<? AND j.state='complete' AND json_extract(b.d,'$.attachment_date_proof') IS NOT ?
      ORDER BY b.rowid DESC LIMIT 32`).all(after,attachmentDateProof).map(({cursor,batch,job,...receipt})=>({
        cursor,candidate:legacyAttachmentCandidate(parsedMetadata(batch),parsedMetadata(job),this.downloads),receipt:receipt.version?receipt:null
      }));
  }
  syncLegacyArchiveHold(id,issue) {
    if(issue){
      const hold=archiveHold(issue);
      this.stmt(`UPDATE archive_outbox SET state='held',next_at=0,receipt=? WHERE snapshot_id=?
        AND (state IN ('pending','retry') OR state='held' AND receipt IN (?,?,?)) AND (state IS NOT 'held' OR receipt IS NOT ?)`
      ).run(hold,id,...legacyArchiveHolds,hold);
      return false;
    }
    return this.stmt(`UPDATE archive_outbox SET state='pending',next_at=0,receipt=NULL WHERE snapshot_id=?
      AND state='held' AND receipt IN (?,?,?)`).run(id,...legacyArchiveHolds).changes>0;
  }
  reconcileLegacyArchiveHolds() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const held=this.stmt("SELECT snapshot_id FROM archive_outbox WHERE state='held' AND receipt IN (?,?,?)").all(...legacyArchiveHolds);
      for(const {snapshot_id:id} of held)this.syncLegacyArchiveHold(id,this.snapshotScopeIssue(this.batch(id)));
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  recordLegacyAttachmentCheck(candidate,identity,observed,{verified,retry_count=0,retry_at=0}) {
    const {id,binding}=candidate;
    this.db.exec('BEGIN IMMEDIATE');
    let awakened=false;
    try {
      const current=legacyAttachmentCandidate(this.batch(id),this.job(id),this.downloads);
      const prior=this.stmt('SELECT version,binding,file_identity,verified,retry_count,retry_at FROM legacy_attachment_checks WHERE batch=?').get(id);
      if(current?.binding!==binding||attachmentIdentity(current.file)!==identity||
        !isDeepStrictEqual(prior?{...prior}:null,observed)){this.db.exec('ROLLBACK');return false;}
      this.stmt(`INSERT INTO legacy_attachment_checks(batch,version,binding,file_identity,verified,retry_count,retry_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(batch) DO UPDATE SET version=excluded.version,binding=excluded.binding,file_identity=excluded.file_identity,
          verified=excluded.verified,retry_count=excluded.retry_count,retry_at=excluded.retry_at`
      ).run(id,attachmentDateProof,binding,identity,verified?1:0,retry_count,retry_at);
      awakened=this.syncLegacyArchiveHold(id,verified?null:retry_count?retryIssue(retry_at):attachmentDateIssue);
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
    if(awakened)try{this.onCapture?.(id);}catch{/* The eligible outbox entry survives restart. */}
    return true;
  }
  savedPatientScopeStatus(job,batch) {
    if(job?.state!=='complete'||!hasCatalogPatientScope(job.filters?.report))return undefined;
    if(batch===undefined&&job.filters.format==='csv')batch=this.batch(job.id);
    const verified=job.filters.format==='csv'?batch&&archivedPatientScopeProved(job,batch):
      currentPatientScopeProved(job.filters.report,job.result)&&/^[a-f0-9]{64}$/.test(job.result.sha256);
    return verified?'verified_all_patients':'unresolved';
  }
  savedScopeStatus(job,batch) {
    if(job?.state!=='complete')return {};
    const report=job.filters?.report,spec=reportById(report);
    if(!spec)return {};
    if(batch===undefined&&job.filters.format==='csv')batch=this.batch(job.id);
    const patientScope=this.savedPatientScopeStatus(job,batch), period=hasCatalogPeriodScope(report);
    const viewerVerified=!period||(job.filters.format==='csv'?batch&&archivedPeriodProved(job,batch):currentPeriodProved(report,job.result));
    const attachmentState=job.filters.format==='csv'?batch&&this.attachmentDateState(batch,job):
      job.result?.attachment_date_proof===attachmentDateProof&&/^[a-f0-9]{64}$/.test(job.result.sha256)&&'verified';
    const attachmentVerified=attachmentState==='verified';
    return {...(patientScope&&{patient_scope_status:patientScope==='verified_all_patients'&&attachmentVerified?patientScope:'unresolved'}),
      ...(period&&{date_scope_status:viewerVerified&&attachmentVerified?'verified_period':'unresolved'}),
      ...(!attachmentVerified&&{attachment_date_status:'unresolved'}),
      ...(attachmentState==='pending'&&{attachment_date_check:'pending'})};
  }
  pending(f) { const r=this.stmt("SELECT d FROM jobs WHERE k=? AND state IN ('queued','running','waiting_sign_in') ORDER BY rowid LIMIT 1").get(key(f)); return r ? JSON.parse(r.d) : undefined; }
  cached(f, mins) {
    const k=key(f),cutoff=new Date(Date.now()-mins*60000).toISOString();
    for(const r of this.stmt('SELECT d FROM batches WHERE k=? AND at>=? ORDER BY rowid DESC').iterate(k,cutoff)){
      const b=parsedMetadata(r.d);if(!b)continue;const job=this.job(b.id);
      if(!this.snapshotEligible(b,job))continue;
      const last=this.stmt('SELECT id,state FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(k);
      if(!Number.isFinite(Date.parse(b.generated_at))||Date.parse(b.generated_at)>Date.now()+60000||reportById(b.report)?.history&&!b.quality||last&&last.id!==b.id&&['failed','waiting_sign_in'].includes(last.state))return null;
      return job;
    }
    return null;
  }
  snapshots() { return this.stmt('SELECT d FROM batches ORDER BY rowid DESC LIMIT 100').all().map(r => parsedMetadata(r.d)).filter(Boolean).map(b=>this.fresh(b)); }
  latest(report, history=false) {
    for (const r of this.stmt("SELECT d FROM batches WHERE report=? AND json_extract(d,'$.filters.programs')='[\"ALL\"]' ORDER BY rowid DESC").iterate(report)) { const b=parsedMetadata(r.d); if (b&&(!history || b.quality) && this.snapshotEligible(b)) return b; }
  }
  fresh(b) {
    if(!b?.filters||!Array.isArray(b.filters.programs))return {...b,source_file:undefined,attachment_date_proof:undefined,attachment_date_status:'unresolved'};
    const f=b.filters,r=this.stmt(`SELECT d FROM jobs WHERE ${scopeWhere} ORDER BY rowid DESC LIMIT 1`).get(f.report,JSON.stringify([...f.programs].sort()),f.date_basis||'');
    const attempt = parsedMetadata(r?.d);
    const failed = attempt && ['failed','waiting_sign_in'].includes(attempt.state) && attempt.id !== b.id;
    const newer=attempt?.state==='complete'&&attempt.id!==b.id&&attempt.filters&&key(attempt.filters)===key(f)?this.batch(attempt.id):null;
    const newerIssue=newer&&this.snapshotScopeIssue(newer,attempt);
    const job=reportById(b.report)?this.job(b.id):null,scopeStatus=this.savedScopeStatus(job,b);
    if(reportById(b.report)&&(job?.state!=='complete'||Object.values(scopeStatus).includes('unresolved'))){
      if(!Object.keys(scopeStatus).length)scopeStatus.attachment_date_status='unresolved';
      Object.assign(scopeStatus,{source_file:undefined,attachment_date_proof:undefined,
        ...(scopeStatus.patient_scope_status==='unresolved'&&{patient_scope:undefined,patient_scope_proof:undefined}),
        ...(scopeStatus.date_scope_status==='unresolved'&&{date_scope_proof:undefined})});
    }
    return { ...b, ...scopeStatus,
      ...(newerIssue&&{newer_unvalidated_snapshot:{id:newer.id,code:newerIssue.code}}), age_minutes: Math.round((Date.now() - Date.parse(b.generated_at)) / 60000), stale: Date.now() - Date.parse(b.generated_at) > 86400000 || !!failed, last_refresh: attempt ? { id: attempt.id, state: attempt.state, code: attempt.code, message: attempt.message } : null };
  }
  async ingest(j, dir, evidence) {
    const f = path.join(dir, j.result.name);
    if (path.basename(j.result.name) !== j.result.name) err('INVALID_DOWNLOAD', 'Invalid report filename.');
    const [bytes, meta] = evidence?[evidence.data,evidence.meta]:await Promise.all([readCatalogBytes(f,'csv'),readCatalogMetadata(f)]);
    if(bytes.length>maxCsvBytes)throw csvUnavailable();
    const sha256=createHash('sha256').update(bytes).digest('hex');
    // Fresh captures carry a digest in the runner result. Removing the sidecar's
    // capture block must not downgrade them to the old receipt-less import path.
    const requiresProof=hasCatalogPeriodScope(j.filters.report)||Object.hasOwn(j.result,'sha256')||Object.hasOwn(meta??{},'catalog_capture');
    const proof=meta?.catalog_capture?.proof, currentProof=catalogProofFor(j.filters.report);
    if(!catalogMetadataMatches(meta,j,sha256)||requiresProof&&![currentProof,catalogCaptureProof].includes(proof))
      err('IMPORT_INVALID','Saved catalog evidence does not match this job and attempt.',502);
    const spec = reportById(j.filters.report);
    let csv;
    try {
      csv = inspectCsv(bytes, spec);
      assertCatalogCsv(csv, spec);
    } catch (e) {
      if (e instanceof CsvLimit) throw csvUnavailable();
      if (e instanceof CatalogSectionMismatch) err('REPORT_MISMATCH', e.message, 502);
      err('IMPORT_INVALID', 'The saved CSV could not be imported safely. Previous data retained.', 502);
    }
    const h = csv.header < 0 ? [] : csv.rows[csv.header].map(norm);
    if (meta.report !== j.filters.report || meta.provider !== provider || meta.start_date !== j.filters.start_date || meta.end_date !== j.filters.end_date || meta.records !== csv.records || j.result.records !== csv.records || !Number.isFinite(Date.parse(meta.generated_at)) || Date.parse(meta.generated_at) > Date.now()+60000) err('IMPORT_INVALID', 'Export metadata does not match the downloaded report.', 502);
    const { programs = j.filters.programs, defaults } = catalogResultScope(j.result);
    const scope = inspectCatalogParameters(csv, spec, {...j.filters, format:'csv'}, {provider, programs, defaults});
    if (!scope.matches) {
      err('REPORT_MISMATCH', 'The saved report parameters did not match the requested scope.', 502);
    }
    if(hasCatalogPatientScope(j.filters.report)&&(proof!==currentProof||j.result.patient_scope?.attachment!==scope.patientSelector))
      err('IMPORT_INVALID','Saved report evidence does not prove the all-patient selection.',502);
    const fe = j.filters.report === 'financial-eligibility-change';
    const ids = new Set(catalogIdentifierLabels(spec).map(x => x.toLowerCase()));
    const id = h.findIndex(x => spec.history ? x === histId(spec.id) : ids.has(x.toLowerCase()));
    if (spec.history && (meta.date_basis !== (spec.date_bases?.[j.filters.date_basis]||spec.date_basis) || JSON.stringify(meta.programs?.slice().sort())!==JSON.stringify(j.filters.programs.slice().sort()))) err('IMPORT_INVALID','History source dates, basis or site scope changed.',502);
    const pid = r => spec.history ? histPid(spec.id,r[id]) : fe || spec.id_in_parens ? norm(r[id]).match(/\((\d+)\)$/)[1] : norm(r[id]).split('-')[0];
    const data = csv.dataRows.map(r => Object.fromEntries(h.map((k,i) => [k, r[i]])));
    if (spec.history && data.some(r=>spec.agency_wide ? norm(r.Provider)!==provider : j.filters.programs[0]!=='ALL'&&!j.filters.programs.includes(norm(r.Program)))) err('IMPORT_INVALID','History provider or site identity differs from the request.',502);
    const b = { id: j.id, report: j.filters.report, filters: j.filters, attachment_date_proof:attachmentDateProof, generated_at: meta.generated_at, imported_at: now(), coverage_start: meta.start_date, coverage_end: meta.end_date, date_basis: meta.date_basis, programs: meta.programs, records: data.length, unique_clients: new Set(csv.dataRows.map(pid)).size, columns: h, sha256, source_file: f, warnings: meta.warnings || [], empty: csv.empty, interpretation: j.filters.report === 'census' ? 'PCNX admission records; Active is not confirmed housing occupancy.' : 'Source report records; preserve service, site and episode distinctions.' };
    if(j.result.patient_scope)Object.assign(b,{patient_scope:j.result.patient_scope,patient_scope_proof:j.result.patient_scope_proof});
    if(hasCatalogPeriodScope(b.report))b.date_scope_proof=j.result.date_scope_proof;
    if (spec.history) Object.assign(b,{date_scope:meta.date_scope,quality:quality(spec.id,data),source_layout:csv.source_layout,omitted_fields:csv.omitted_fields,available_programs:meta.available_programs,program_selection:meta.program_selection,interpretation:spec.purpose});
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(j.id, b.report, key(j.filters), b.generated_at, JSON.stringify(b));
      const ins = this.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');
      // 0.18.45: reports with rowColumns derive status/loc/end_date from the first populated listed column (catalog-plans-drafts.mjs).
      const dc = rowColumns[j.filters.report], first = (r, names) => names.find(n => norm(r[n])) ?? null;
      const site = r => scope.censusSites?.get(norm(r.Program).toLowerCase()) ?? derivedValue(j.filters.report, 'site', r, norm(r.Program));
      if (dc) data.forEach((r,i) => { const s = first(r, dc.status), l = first(r, dc.loc), e = first(r, dc.end_date(j.filters)); ins.run(j.id, i, pid(csv.dataRows[i]), norm(r.Program), s ? norm(r[s]) : '', l ? norm(r[l]) : '', e ? iso(r[e]) : null, JSON.stringify(r)); });
      else data.forEach((r,i) => ins.run(j.id, i, pid(csv.dataRows[i]), site(r), derivedValue(j.filters.report, 'status', r, norm(r['Patient Status'] ?? r['Request Status'] ?? r['Eligibilty Info'] ?? r['Eligibility Info'] ?? r['Audit Value'])), norm(r['Level of Care Admitted'] ?? r['Authorization Level Of Care']), iso(r['End Date']), JSON.stringify(r)));
      if (spec.history) {
        const put=this.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)');
        data.forEach((r,i)=>entries(spec.id,r,i).forEach(e=>put.run(j.id,i,e.slot,e.patid,e.site,e.status,JSON.stringify(e))));
      }
      j.result.snapshot_id = b.id;
      Object.assign(j.result,{sha256,attachment_date_proof:attachmentDateProof});
      j.state = 'complete'; j.finished_at = now(); j.message = `Downloaded and validated ${b.records} records.`;
      this.save(j);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    try { this.onCapture?.(b.id); } catch { /* The committed outbox resumes after restart. */ }
    return b;
  }
  // 0.18.0: one archive capture per verified billing file, committed with the completed job (the archive_capture trigger queues
  // each row). Metadata only: no check text, rows or file content. Row id: the job id, or <job id>-c<ordinal> per Check/EFT file.
  // 0.18.14: the batches row for one verified billing file. check_count is the number of checks the job listed (per-check files).
  billingRow(j, dir, f, { checkCount = null, dateBasis = null, generatedAt = null, listEvidence = null, listCoverage = null } = {}) {
    const per = f.check_ordinal != null, filters = { report: j.filters.report, start_date: j.filters.start_date, end_date: j.filters.end_date, programs: ['ALL'] };
    if (path.basename(f.name) !== f.name || !['csv', 'xlsx'].includes(f.format) || !/^[a-f0-9]{64}$/.test(f.sha256) || f.title_verified !== true || f.date_range_verified !== true || per && !Number.isSafeInteger(f.check_ordinal)) err('IMPORT_INVALID', 'Billing file metadata is not archivable.', 502);
    // 0.18.15: a per-check row says the list it came from was complete and by which evidence (an incomplete list never exports).
    return { id: per ? `${j.id}-c${f.check_ordinal}` : j.id, report: filters.report, sha256: f.sha256, source_file: path.resolve(dir, f.name), format: f.format, filters, programs: ['ALL'], generated_at: f.generated_at ?? generatedAt, date_basis: dateBasis, records: null, columns: [], title_verified: true, date_range_verified: true, check_ordinal: per ? f.check_ordinal : null, check_count: per ? checkCount : null,
      // 0.18.22: an export run with accept_unknown_coverage records list_coverage 'unknown' and no list evidence, never 'complete'.
      ...(per ? { list_coverage: listCoverage === 'unknown' ? 'unknown' : listEvidence ? 'complete' : 'incomplete', list_evidence: listCoverage === 'unknown' ? null : listEvidence } : {}) };
  }
  // 0.18.15: an existing row is reused only when its columns and its whole serialized metadata equal the proposed capture.
  billingRowMatches(j, b) {
    const r = this.stmt('SELECT report,k,at,d FROM batches WHERE id=?').get(b.id);
    return !r ? null : r.report === b.report && r.k === key(j.filters) && r.at === b.generated_at && r.d === JSON.stringify(b);
  }
  // Inserts the rows not yet archived; returns the ids, and wakes the bridge for new rows.
  insertBillingRows(j, bs, after = () => {}) {
    const fresh = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ins = this.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)');
      for (const b of bs) {
        const same = this.billingRowMatches(j, b);
        if (same === false) err('IMPORT_INVALID', 'A different capture is already archived under this capture id.', 409);
        if (same === null) { ins.run(b.id, b.report, key(j.filters), b.generated_at, JSON.stringify(b)); fresh.push(b.id); }
      }
      after();
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    for (const id of fresh) try { this.onCapture?.(id); } catch { /* The committed outbox resumes after restart. */ }
    return { ids: bs.map(b => b.id), inserted: fresh };
  }
  // 0.18.14: one Check/EFT file is captured as soon as it verifies, so a later check's failure keeps it.
  captureBillingFile(j, dir, f, opts) { return this.insertBillingRows(j, [this.billingRow(j, dir, f, opts)]).ids[0]; }
  captureBilling(j, dir) {
    const r = j.result, files = r.files, per = files.some(f => f.check_ordinal != null);
    const bs = files.map(f => this.billingRow(j, dir, f, { checkCount: r.checks?.listed ?? files.length, dateBasis: r.date_basis, generatedAt: r.generated_at, listEvidence: r.checks?.list_evidence ?? null, listCoverage: r.checks?.list_coverage === 'unknown' ? 'unknown' : null }));
    if (!per && bs.length !== 1) err('IMPORT_INVALID', 'A single-file billing report returned several files.', 502);
    try {
      return this.insertBillingRows(j, bs, () => {
        bs.forEach((b, i) => { files[i].snapshot_id = b.id; });
        if (per) r.snapshot_ids = bs.map(b => b.id); else r.snapshot_id = bs[0].id;
        this.save(j);
      }).ids;
    } catch (e) { for (const f of files) delete f.snapshot_id; delete r.snapshot_id; delete r.snapshot_ids; throw e; }
  }
  query(report, v = {}) {
    const allowed = ['snapshot_id','patid','site','status','level_of_care','end_from','end_to','limit','offset'];
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !allowed.includes(k))) err('INVALID_QUERY', 'Use the supported named query filters.');
    for (const k of ['snapshot_id','patid','site','status','level_of_care','end_from','end_to']) if (v[k] !== undefined && (typeof v[k] !== 'string' || !v[k].trim() || v[k].length > 250)) err('INVALID_QUERY', `Invalid ${k}.`);
    if (report !== 'authorization-status' && !endDateReports.includes(report) && (v.end_from || v.end_to)) err('INVALID_QUERY', 'End-date filtering is only for authorizations, plan deadlines and draft document dates.');
    for (const k of ['end_from','end_to']) if (v[k] && (!/^\d{4}-\d{2}-\d{2}$/.test(v[k]) || !Number.isFinite(Date.parse(v[k])) || new Date(v[k]).toISOString().slice(0,10) !== v[k])) err('INVALID_QUERY', 'Use valid YYYY-MM-DD end dates.');
    if (v.end_from && v.end_to && v.end_from > v.end_to) err('INVALID_QUERY', 'End-date range is reversed.');
    const limit = v.limit ?? 100, offset = v.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) err('INVALID_QUERY', 'Limit must be 1–500 and offset nonnegative.');
    // Default is the latest ALL-sites snapshot, never a later site-only sample.
    const revision=this.dataStamp(),b = v.snapshot_id ? this.batch(v.snapshot_id) : this.latest(report);
    if (!b || b.report !== report) err('NO_SNAPSHOT', 'No matching validated snapshot. Refresh ALL sites or specify a snapshot_id.', 404);
    const issue=v.snapshot_id&&this.snapshotScopeIssue(b);
    if(issue)err(issue.code,issue.message,409);
    const w = ['batch=?'], args = [b.id];
    const siteSql = fallbackSql(report,'site'), statusSql = fallbackSql(report,'status'); // L: derived-columns.mjs read-time fallback for captures stored with an empty column
    for (const [k,c] of [['patid','patid'],['site',siteSql],['status',statusSql],['level_of_care','loc']]) if (v[k]) { w.push(`${c}=? COLLATE NOCASE`); args.push(v[k].trim()); }
    if (v.end_from) { w.push('end_date>=?'); args.push(v.end_from); }
    if (v.end_to) { w.push('end_date<=?'); args.push(v.end_to); }
    const where = w.join(' AND ');
    const summary=this.calculation(JSON.stringify(['query-summary-v1',b.id,b.sha256,where,args]),()=>({
      totals:this.stmt(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE ${where}`).get(...args),
      groups:this.stmt(`SELECT ${siteSql} site,${statusSql} status,COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE ${where} GROUP BY 1,2 ORDER BY 1,2`).all(...args)
    })),{totals,groups}=summary;
    const rows = this.db.prepare(`SELECT d FROM rows WHERE ${where} ORDER BY seq LIMIT ? OFFSET ?`).all(...args,limit,offset).map(r => JSON.parse(r.d));
    const snapshot=this.fresh(b);this.sourceUnchanged(revision);
    return { snapshot, filters: v, ...totals, groups:structuredClone(groups), rows, offset, limit, next_offset: offset + rows.length < totals.records ? offset + rows.length : null };
  }
  history(report,v={}) {
    const med=report==='medication-history', dates=med?['review_date','start_date','end_date']:['diagnosis_date','entry_date','submission_date','resolved_date'];
    const fields=['snapshot_id','patid','status','limit','offset','date_field','date_from','date_to',...(med?['site','name','route','form_status']:['code','record_id'])];
    if (!v || typeof v!=='object' || Array.isArray(v) || Object.keys(v).some(k=>!fields.includes(k))) err('INVALID_QUERY','Use supported history query filters.');
    for (const [k,s] of Object.entries(v)) if (!['limit','offset'].includes(k) && (typeof s!=='string'||!s.trim()||s.length>250)) err('INVALID_QUERY',`Invalid ${k}.`);
    const limit=v.limit??100,offset=v.offset??0;
    if (!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(offset)||offset<0) err('INVALID_QUERY','Limit must be 1–500 and offset nonnegative.');
    if (v.date_field&&!dates.includes(v.date_field)||(v.date_from||v.date_to)&&!v.date_field) err('INVALID_QUERY','Select an explicit supported date_field.');
    for (const k of ['date_from','date_to']) if(v[k]&&(!/^\d{4}-\d{2}-\d{2}$/.test(v[k])||!Number.isFinite(Date.parse(v[k]))||new Date(v[k]).toISOString().slice(0,10)!==v[k])) err('INVALID_QUERY','Use valid YYYY-MM-DD dates.');
    if(v.date_from&&v.date_to&&v.date_from>v.date_to)err('INVALID_QUERY','Date range reversed.');
    const revision=this.dataStamp(),b=v.snapshot_id?this.batch(v.snapshot_id):this.latest(report,true);
    if(!b||b.report!==report||!b.quality)err('NO_SNAPSHOT','Refresh this history report to create a validated snapshot.',404);
    const issue=v.snapshot_id&&this.snapshotScopeIssue(b);
    if(issue)err(issue.code,issue.message,409);
    const w=['batch=?'],args=[b.id];
    for(const k of fields.filter(k=>!['snapshot_id','limit','offset','date_field','date_from','date_to'].includes(k))) if(v[k]) {
      if(k==='name'){w.push("(json_extract(d,'$.name')=? COLLATE NOCASE OR json_extract(d,'$.unlisted_name')=? COLLATE NOCASE)");args.push(v[k].trim(),v[k].trim());}
      else{w.push(k==='patid'?'patid=?':`${['site','status'].includes(k)?k:`json_extract(d,'$.${k}')`}=? COLLATE NOCASE`);args.push(v[k].trim());}
    }
    if(v.date_from){w.push(`json_extract(d,'$.${v.date_field}')>=?`);args.push(v.date_from);}
    if(v.date_to){w.push(`json_extract(d,'$.${v.date_field}')<=?`);args.push(v.date_to);}
    const where=w.join(' AND '),counts=this.calculation(JSON.stringify(['history-summary-v1',b.id,b.sha256,where,args]),()=>this.stmt(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients,COUNT(DISTINCT seq) source_rows FROM history_entries WHERE ${where}`).get(...args));
    const rows=this.db.prepare(`SELECT d FROM history_entries WHERE ${where} ORDER BY seq,slot LIMIT ? OFFSET ?`).all(...args,limit,offset).map(r=>JSON.parse(r.d));
    const snapshot=this.fresh(b);this.sourceUnchanged(revision);
    return {snapshot,filters:v,...counts,record_unit:med?'recorded medication slot; repeated form history retained':'source diagnosis row; repeated form history retained',rows,limit,offset,next_offset:offset+rows.length<counts.records?offset+rows.length:null,date_filter_note:'Inclusive filter on the selected recorded date. Missing/unreadable dates do not match. This is not an active-during-quarter calculation.'};
  }
}
