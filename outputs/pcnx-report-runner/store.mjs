import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { inspectCsv, CENSUS_SITE_CHECK } from './csv.mjs';
import { reportById } from './catalog.mjs';
import { rowColumns, requiredColumns, endDateReports } from './catalog-plans-drafts.mjs';
import { ReportError, provider, headerMatches } from './report.mjs';
import { histId, histPid, entries, quality } from './history.mjs';
import {chartRequestId} from './document-preflight.mjs';
import {derivedValue, fallbackSql, registerReadFunctions} from './derived-columns.mjs';

export const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
// Dec 3 2026 (DEFECT-STORE-02): programs is spread and sorted only when it is an array (or another iterable object); any other
// value (a string, null, a number, a plain object) is keyed as its own JSON value, so programs:'BA' no longer keys like
// ['A','B'] and programs:null no longer throws. Keys of array programs (every validated request) are byte-identical.
const programsKey = p => p !== null && typeof p === 'object' && typeof p[Symbol.iterator] === 'function' ? [...p].sort() : p;
export const key = f => JSON.stringify(Object.fromEntries(Object.keys(f).sort().map(k=>[k,k==='programs'?programsKey(f[k]):f[k]])));
const scopeCols = "json_extract(k,'$.report'),json_extract(k,'$.programs'),COALESCE(json_extract(k,'$.date_basis'),'')";
const scopeWhere = "json_extract(k,'$.report')=? AND json_extract(k,'$.programs')=? AND COALESCE(json_extract(k,'$.date_basis'),'')=?";
const states = v => Array.isArray(v) ? v : [v];
const now = () => new Date().toISOString();
const iso = s => { const m = norm(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/); const d = m && `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; return d && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d) ? d : null; };
const err = (code, message, status = 400) => { throw new ReportError(code, message, status); };

export class Store {
  constructor(file,{readOnly=false}={}) {
    this.db = new DatabaseSync(file,{readOnly});
    this.stmts = new Map();
    if(readOnly)this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    else {
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, k TEXT NOT NULL, state TEXT NOT NULL, d TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_k ON jobs(k,state);
      CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, report TEXT NOT NULL, k TEXT NOT NULL, at TEXT NOT NULL, d TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_outbox (snapshot_id TEXT PRIMARY KEY REFERENCES batches(id), state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, receipt TEXT);
      CREATE INDEX IF NOT EXISTS archive_due ON archive_outbox(state,next_at);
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
      DROP INDEX IF EXISTS rows_patient_nocase;
      CREATE INDEX IF NOT EXISTS rows_patient_query ON rows(batch,patid COLLATE NOCASE,seq,site,status) WHERE patid != '';
      CREATE INDEX IF NOT EXISTS rows_site_status ON rows(batch,site COLLATE NOCASE,status COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS rows_end_date_query ON rows(batch,end_date,seq,patid,site,status) WHERE end_date IS NOT NULL;
      CREATE INDEX IF NOT EXISTS rows_loc_query ON rows(batch,loc COLLATE NOCASE,seq,patid,site,status) WHERE loc IS NOT NULL AND loc != '';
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
      // Hold metadata column for databases created before durable hold details. Checked by schema rather than
      // a store_migrations marker so existing migration bookkeeping is unchanged.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('queue_review_hold') WHERE name='d'").get())this.db.exec('ALTER TABLE queue_review_hold ADD COLUMN d TEXT');
      this.db.exec('COMMIT');
    } catch(e){this.db.exec('ROLLBACK');this.db.close();throw e;}
    }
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
    let s = this.stmts.get(sql);
    if (s) { this.stmts.delete(sql); this.stmts.set(sql, s); return s; }
    if (this.stmts.size >= 128) this.stmts.delete(this.stmts.keys().next().value);
    s = this.db.prepare(sql); this.stmts.set(sql, s);
    return s;
  }
  job(id) { const r = this.stmt('SELECT d FROM jobs WHERE id=?').get(id); return r ? JSON.parse(r.d) : null; }
  // The first hold keeps its original metadata; repeated holds do not move hold_since or the triggering job.
  queueReview(value,meta) { if(value===true){this.reviewHold=true;const {changes}=this.stmt('INSERT OR IGNORE INTO queue_review_hold (id) VALUES (1)').run();if(changes&&meta)this.stmt('UPDATE queue_review_hold SET d=? WHERE id=1').run(JSON.stringify(meta));}else if(value===false){this.stmt('DELETE FROM queue_review_hold WHERE id=1').run();this.reviewHold=false;}return this.reviewHold||!!this.stmt('SELECT 1 FROM queue_review_hold WHERE id=1').get(); }
  // Metadata for an active report-date hold: { hold_since, code, job_id, report }. Null when no hold is recorded.
  queueHold() { try{const r=this.stmt('SELECT d FROM queue_review_hold WHERE id=1').get();return r?JSON.parse(r.d??'{}'):null;}catch{return null;} }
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
  batch(id) { const r = this.stmt('SELECT d FROM batches WHERE id=?').get(id); return r ? JSON.parse(r.d) : null; }
  pending(f) { const r=this.stmt("SELECT d FROM jobs WHERE k=? AND state IN ('queued','running','waiting_sign_in') ORDER BY rowid LIMIT 1").get(key(f)); return r ? JSON.parse(r.d) : undefined; }
  cached(f, mins) {
    const k=key(f),r=this.stmt('SELECT d FROM batches WHERE k=? AND at>=? ORDER BY rowid DESC LIMIT 1').get(k,new Date(Date.now()-mins*60000).toISOString());
    if(!r)return null;
    const b=JSON.parse(r.d),last=this.stmt('SELECT id,state FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(k);
    if(!Number.isFinite(Date.parse(b.generated_at))||Date.parse(b.generated_at)>Date.now()+60000||reportById(b.report)?.history&&!b.quality||last&&last.id!==b.id&&['failed','waiting_sign_in'].includes(last.state))return null;
    return this.job(b.id);
  }
  snapshots() {
    const attempts = new Map();
    return this.stmt('SELECT d FROM batches ORDER BY rowid DESC LIMIT 100').all().map(r => this.fresh(JSON.parse(r.d), attempts));
  }
  latest(report, history=false) {
    for (const r of this.stmt("SELECT d FROM batches WHERE report=? AND json_extract(d,'$.filters.programs')='[\"ALL\"]' ORDER BY rowid DESC").iterate(report)) { const b=JSON.parse(r.d); if (!history || b.quality) return b; }
  }
  fresh(b, attempts) {
    const f=b.filters,progs=JSON.stringify([...f.programs].sort()),basis=f.date_basis||'';
    const scopeKey=attempts?`${f.report}\0${progs}\0${basis}`:null;
    let attempt;
    if(attempts&&attempts.has(scopeKey))attempt=attempts.get(scopeKey);
    else{const r=this.stmt(`SELECT d FROM jobs WHERE ${scopeWhere} ORDER BY rowid DESC LIMIT 1`).get(f.report,progs,basis);attempt=r&&JSON.parse(r.d);if(attempts)attempts.set(scopeKey,attempt);}
    const failed = attempt && ['failed','waiting_sign_in'].includes(attempt.state) && attempt.id !== b.id;
    const ts = Date.now(), gen = Date.parse(b.generated_at);
    return { ...b, age_minutes: Math.round((ts - gen) / 60000), stale: ts - gen > 86400000 || !!failed, last_refresh: attempt ? { id: attempt.id, state: attempt.state, code: attempt.code, message: attempt.message } : null };
  }
  async ingest(j, dir) {
    const f = path.join(dir, j.result.name);
    if (path.basename(j.result.name) !== j.result.name) err('INVALID_DOWNLOAD', 'Invalid report filename.');
    const [bytes, meta] = await Promise.all([readFile(f), readFile(`${f}.json`, 'utf8').then(JSON.parse)]);
    const spec = reportById(j.filters.report), csv = inspectCsv(bytes, spec);
    const h = csv.header < 0 ? [] : csv.rows[csv.header].map(norm);
    if (h.length !== new Set(h).size || h.some(x => !x)) err('IMPORT_INVALID', 'Duplicate or blank report columns.', 502);
    if (meta.report !== j.filters.report || meta.provider !== provider || meta.start_date !== j.filters.start_date || meta.end_date !== j.filters.end_date || meta.records !== csv.records || j.result.records !== csv.records || !Number.isFinite(Date.parse(meta.generated_at)) || Date.parse(meta.generated_at) > Date.now()+60000) err('IMPORT_INVALID', 'Export metadata does not match the downloaded report.', 502);
    const fe = j.filters.report === 'financial-eligibility-change';
    const id = h.findIndex(x => spec.history ? x === histId(spec.id) : spec.id_column ? x.toLowerCase() === spec.id_column.toLowerCase() : fe ? x === 'Client' : /^(patid|patient id|member id|client id|patid-ep)$/i.test(x));
    if (spec.history && (!headerMatches(csv.rows.slice(0,csv.header).flat().join(' '),j.filters) || meta.date_basis !== (spec.date_bases?.[j.filters.date_basis]||spec.date_basis) || JSON.stringify(meta.programs?.slice().sort())!==JSON.stringify(j.filters.programs.slice().sort()))) err('IMPORT_INVALID','History source dates, basis or site scope changed.',502);
    const required = j.filters.report === 'census' ? ['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'] : j.filters.report === 'authorization-status' ? ['Member ID','Program','Request Status','Begin Date','End Date'] : requiredColumns[j.filters.report] ?? [];
    if (csv.records && required.some(x => !h.includes(x))) err('IMPORT_INVALID', 'Required report columns changed. Previous data retained.', 502);
    const eligible = j.filters.report === 'county-aid-code';
    const idPattern = fe || spec.id_in_parens ? /\(\d+\)$/ : eligible ? /^\d+-\d+$/ : /^\d+$/;
    const pid = r => spec.history ? histPid(spec.id,r[id]) : fe || spec.id_in_parens ? norm(r[id]).match(/\((\d+)\)$/)[1] : norm(r[id]).split('-')[0];
    // A numeric identifier on a malformed-width record must never disappear silently.
    if (!spec.history && csv.header >= 0 && csv.rows.slice(csv.header + 1).some(r => idPattern.test(norm(r[id])) && r.length !== h.length)) err('IMPORT_INVALID', 'A client record has an unexpected column count.', 502);
    if (csv.empty && csv.records) err('IMPORT_INVALID', 'Report has contradictory empty-result and client rows.', 502);
    if (!csv.records && !csv.empty_marker && !/no data found|no records found/i.test(csv.rows.flat().join(' '))) err('IMPORT_INVALID','Zero rows without an explicit PCNX empty-result marker. Previous data retained.',502);
    const rowShape = Object.fromEntries(h.map(k => [k, undefined]));
    const data = csv.dataRows.map(cells => {
      // Spread creates own data properties, even for a header named '__proto__'.
      const row = { ...rowShape };
      for (let i = 0; i < h.length; i++) row[h[i]] = cells[i];
      return row;
    });
    // DEFECT-DATAIN-12 (fixed Dec 3 2026): the same site check refuses a census requested for named sites when a row's Program
    // names another site (a blank Program is not another site). An ALL census is untouched. Switch: csv.mjs CENSUS_SITE_CHECK.
    const census = CENSUS_SITE_CHECK && spec.id === 'census';
    if ((spec.history || census) && data.some(r=>spec.agency_wide ? norm(r.Provider)!==provider : j.filters.programs[0]!=='ALL'&&!j.filters.programs.includes(norm(r.Program))&&!(census&&!norm(r.Program)))) err('IMPORT_INVALID',census?'Census site identity differs from the request.':'History provider or site identity differs from the request.',502);
    const b = { id: j.id, report: j.filters.report, filters: j.filters, generated_at: meta.generated_at, imported_at: now(), coverage_start: meta.start_date, coverage_end: meta.end_date, date_basis: meta.date_basis, programs: meta.programs, records: data.length, unique_clients: new Set(csv.dataRows.map(pid)).size, columns: h, sha256: createHash('sha256').update(bytes).digest('hex'), source_file: f, warnings: meta.warnings || [], empty: csv.empty, interpretation: j.filters.report === 'census' ? 'PCNX admission records; Active is not confirmed housing occupancy.' : 'Source report records; preserve service, site and episode distinctions.' };
    if (spec.history) Object.assign(b,{date_scope:meta.date_scope,quality:quality(spec.id,data),source_layout:csv.source_layout,omitted_fields:csv.omitted_fields,available_programs:meta.available_programs,program_selection:meta.program_selection,interpretation:spec.purpose});
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(j.id, b.report, key(j.filters), b.generated_at, JSON.stringify(b));
      const ins = this.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');
      // 0.18.45: reports with rowColumns derive status/loc/end_date from the first populated listed column (catalog-plans-drafts.mjs).
      const dc = rowColumns[j.filters.report], first = (r, names) => names.find(n => norm(r[n])) ?? null;
      if (dc) data.forEach((r,i) => { const s = first(r, dc.status), l = first(r, dc.loc), e = first(r, dc.end_date(j.filters)); ins.run(j.id, i, pid(csv.dataRows[i]), norm(r.Program), s ? norm(r[s]) : '', l ? norm(r[l]) : '', e ? iso(r[e]) : null, JSON.stringify(r)); });
      else data.forEach((r,i) => ins.run(j.id, i, pid(csv.dataRows[i]), derivedValue(j.filters.report, 'site', r, norm(r.Program)), derivedValue(j.filters.report, 'status', r, norm(r['Patient Status'] ?? r['Request Status'] ?? r['Eligibilty Info'] ?? r['Eligibility Info'] ?? r['Audit Value'])), norm(r['Level of Care Admitted'] ?? r['Authorization Level Of Care']), iso(r['End Date']), JSON.stringify(r)));
      if (spec.history) {
        const put=this.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)');
        data.forEach((r,i)=>entries(spec.id,r,i).forEach(e=>put.run(j.id,i,e.slot,e.patid,e.site,e.status,JSON.stringify(e))));
      }
      j.result.snapshot_id = b.id;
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
    const listing = this.continuation('query', report, v, b, offset);
    const w = ['batch=?'], args = [b.id];
    registerReadFunctions(this.db); // DEFECT-DATAIN-08: the fallback normalises whitespace exactly as ingest does
    const siteSql = fallbackSql(report,'site'), statusSql = fallbackSql(report,'status'); // L: derived-columns.mjs read-time fallback for captures stored with an empty column
    for (const [k,c] of [['patid','patid'],['site',siteSql],['status',statusSql],['level_of_care','loc']]) if (v[k]) { w.push(`${c}=? COLLATE NOCASE`); args.push(v[k].trim()); }
    if (v.patid) w.push("patid!=''");
    if (v.level_of_care) w.push("loc!=''");
    if (v.end_from) { w.push('end_date>=?'); args.push(v.end_from); }
    if (v.end_to) { w.push('end_date<=?'); args.push(v.end_to); }
    const where = w.join(' AND ');
    const summary=this.calculation(JSON.stringify(['query-summary-v1',b.id,b.sha256,where,args]),()=>({
      totals:this.stmt(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE ${where}`).get(...args),
      groups:this.stmt(`SELECT ${siteSql} site,${statusSql} status,COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE ${where} GROUP BY 1,2 ORDER BY 1,2`).all(...args)
    })),{totals,groups}=summary;
    const rows = this.stmt(`SELECT d FROM rows WHERE ${where} ORDER BY seq LIMIT ? OFFSET ?`).all(...args,limit,offset).map(r => JSON.parse(r.d));
    const snapshot=this.fresh(b);this.sourceUnchanged(revision);
    const next = offset + rows.length < totals.records ? offset + rows.length : null;
    this.servedPage(listing, v, b, next);
    return { snapshot, filters: v, ...totals, groups:groups.map(g=>({...g})), rows, offset, limit, next_offset: next, ...(next !== null ? {next_query: {...v, snapshot_id: b.id, limit, offset: next}} : {}) };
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
    const listing=this.continuation('history',report,v,b,offset);
    const w=['batch=?'],args=[b.id];
    for(const k of fields.filter(k=>!['snapshot_id','limit','offset','date_field','date_from','date_to'].includes(k))) if(v[k]) {
      if(k==='name'){w.push("(json_extract(d,'$.name')=? COLLATE NOCASE OR json_extract(d,'$.unlisted_name')=? COLLATE NOCASE)");args.push(v[k].trim(),v[k].trim());}
      else{w.push(k==='patid'?'patid=?':`${['site','status'].includes(k)?k:`json_extract(d,'$.${k}')`}=? COLLATE NOCASE`);args.push(v[k].trim());}
    }
    if(v.date_from){w.push(`json_extract(d,'$.${v.date_field}')>=?`);args.push(v.date_from);}
    if(v.date_to){w.push(`json_extract(d,'$.${v.date_field}')<=?`);args.push(v.date_to);}
    const where=w.join(' AND '),counts=this.calculation(JSON.stringify(['history-summary-v1',b.id,b.sha256,where,args]),()=>this.stmt(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients,COUNT(DISTINCT seq) source_rows FROM history_entries WHERE ${where}`).get(...args));
    const rows=this.stmt(`SELECT d FROM history_entries WHERE ${where} ORDER BY seq,slot LIMIT ? OFFSET ?`).all(...args,limit,offset).map(r=>JSON.parse(r.d));
    const snapshot=this.fresh(b);this.sourceUnchanged(revision);
    const next=offset+rows.length<counts.records?offset+rows.length:null;
    this.servedPage(listing,v,b,next);
    return {snapshot,filters:v,...counts,record_unit:med?'recorded medication slot; repeated form history retained':'source diagnosis row; repeated form history retained',rows,limit,offset,next_offset:next,date_filter_note:'Inclusive filter on the selected recorded date. Missing/unreadable dates do not match. This is not an active-during-quarter calculation.',...(next!==null?{next_query:{...v,snapshot_id:b.id,limit,offset:next}}:{})};
  }
  // DEFECT-STORE-01 (fixed Dec 3 2026): a paged read without snapshot_id re-selects the default capture on every call, so a
  // capture that completed between two pages made the next page come from another capture, silently. Every answer with a next
  // page now carries next_query pinned to the capture it read. continuation() refuses an unpinned later page only on positive
  // evidence (continuationVerdict below); servedPage() remembers, per listing (kind, report, filters other than snapshot_id,
  // limit and offset), which capture this Store answered unpinned and where that page ended. Memory only: a restart forgets
  // it, and then every call answers as before the fix.
  continuation(kind,report,v,b,offset) {
    const listing=JSON.stringify([kind,report,Object.keys(v).filter(k=>!['snapshot_id','limit','offset'].includes(k)).sort().map(k=>[k,v[k]])]);
    const verdict=continuationVerdict({offset,snapshot_id:v.snapshot_id,current:{id:b.id,sha256:b.sha256,records:b.records},served:this.servedPages?.get(listing)??[],now:Date.now()});
    if(verdict.refuse)err('SOURCE_READ_FAILED',`Saved ${report} data changed between pages: the earlier page of this listing came from snapshot ${verdict.earlier[0]}, and the newest capture is now ${b.id}. Repeat this call with snapshot_id "${verdict.earlier[0]}" (as in next_query) to continue the same capture, or start again at offset 0 to read the new capture.`,409);
    return listing;
  }
  servedPage(listing,v,b,next) {
    if(v.snapshot_id)return;
    const at=Date.now(),pages=this.servedPages??=new Map(),list=(pages.get(listing)??[]).filter(e=>at-e.at>=0&&at-e.at<=CONTINUATION_WINDOW_MS);
    list.push({snapshot_id:b.id,sha256:b.sha256,records:b.records,next_offset:next,at});
    pages.delete(listing);pages.set(listing,list.slice(-CONTINUATION_ENTRIES));
    while(pages.size>CONTINUATION_LISTINGS)pages.delete(pages.keys().next().value);
  }
}

// DEFECT-STORE-01 decision, pure (no clock, no store). Switch: CONTINUATION_CHECK=false never refuses (next_query stays).
// An unpinned call with offset > 0 is refused only when all of these hold:
//   - inside the window, this Store answered the same listing unpinned from another capture, and that page ended exactly at
//     this offset (so the caller's earlier page very probably came from it);
//   - inside the window, it never answered that listing from the current default capture (otherwise this call may continue it);
//   - none of those earlier captures has the current capture's content (same sha256 and record count: same rows).
// served entries: {snapshot_id, sha256, records, next_offset, at (ms)}. An entry stamped in the future never counts.
export const CONTINUATION_CHECK=true;
export const CONTINUATION_WINDOW_MS=60*60000;
const CONTINUATION_ENTRIES=16,CONTINUATION_LISTINGS=256;
export function continuationVerdict({offset,snapshot_id,current,served=[],now,window_ms=CONTINUATION_WINDOW_MS,enabled=CONTINUATION_CHECK}) {
  if(!enabled)return {refuse:false,reason:'check_off'};
  if(snapshot_id!==undefined&&snapshot_id!==null)return {refuse:false,reason:'pinned'};
  if(!(offset>0))return {refuse:false,reason:'first_page'};
  const recent=served.filter(e=>Number.isFinite(e?.at)&&now-e.at>=0&&now-e.at<=window_ms);
  if(recent.some(e=>e.snapshot_id===current.id))return {refuse:false,reason:'current_capture_served'};
  const matches=recent.filter(e=>e.next_offset===offset);
  if(!matches.length)return {refuse:false,reason:'no_evidence'};
  const same=e=>/^[a-f0-9]{64}$/.test(e.sha256??'')&&e.sha256===current.sha256&&e.records===current.records;
  if(matches.some(same))return {refuse:false,reason:'same_content'};
  return {refuse:true,reason:'capture_replaced',earlier:[...new Set([...matches].sort((a,b)=>b.at-a.at).map(e=>e.snapshot_id))]};
}
