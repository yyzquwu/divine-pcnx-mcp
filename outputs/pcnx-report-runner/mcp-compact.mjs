import { z } from 'zod';
import {
  txt, date, errorResult, invalid, requireOnly, project,
  docRead as sharedDocRead, detailRead as sharedDetailRead, chartRequest as sharedChartRequest, indexRequest as sharedIndexRequest,
} from './mcp-common.mjs';
import { registerSavedTools } from './mcp-saved-tools.mjs';

// Compact toolset (default). Each tool returns one copy of its JSON (content only, no structuredContent).
const DEFAULT_LIMIT = 25;
const DEFAULT_WAIT_MS = 8000;
const MAX_WAIT_MS = 50000;
const SERVER_WAIT_MS = MAX_WAIT_MS; // live-data.mjs dataOptions accepts up to this in one request (server requestTimeout 70 s)
const WAIT_SLACK_MS = 10000;

const uuid = z.string().uuid();
const patientId = z.string().regex(/^\d{1,64}$/);
const patid12 = z.string().regex(/^\d{1,12}$/);
const waitField = z.number().int().min(0).max(MAX_WAIT_MS).optional();
const limitField = max => z.number().int().min(1).max(max).optional();
const offsetField = z.number().int().min(0).optional();
const fieldsField = z.array(txt).min(1).max(64).optional().describe('Keep only these row keys (CSV column names).');

const isPending = d => d?.state === 'queued' || d?.state === 'running';
const pick = (d, keys) => Object.fromEntries(keys.filter(k => k in d).map(k => [k, d[k]]));

// A wait is one request of at most SERVER_WAIT_MS with its own client timeout; the loop only re-polls if the server returns early while still pending.
const readJob = (api, id, { rows, limit, offset }, ms) => {
  const qs = new URLSearchParams({ wait_ms: String(ms) });
  if (rows) { qs.set('limit', String(limit)); qs.set('offset', String(offset)); }
  return api(`/api/jobs/${id}${rows ? '/data' : ''}?${qs}`, undefined, { timeout: ms + WAIT_SLACK_MS });
};
async function followJob(api, id, first, page, { waitMs, started }) {
  let current = first;
  while (isPending(current) && Date.now() - started < waitMs) {
    current = await readJob(api, id, page, Math.ceil(Math.min(SERVER_WAIT_MS, waitMs - (Date.now() - started))));
  }
  return current;
}

// The server still names legacy tools in messages and continuations. Rewrite them here so the compact surface never shows a legacy name.
const legacyProse = {
  pcnx_fetch: 'pcnx_report (mode auto)', pcnx_refresh: 'pcnx_report (mode refresh)', pcnx_live_report: 'pcnx_report (mode live)',
  pcnx_jobs: 'pcnx_job (job_ids)', pcnx_export: 'pcnx_job (output file)', pcnx_source_readiness: 'pcnx_source_set (readiness true)',
  pcnx_census: 'pcnx_query (domain census)', pcnx_authorizations: 'pcnx_query (domain authorizations)', pcnx_eligibility: 'pcnx_query (domain eligibility)',
  pcnx_financial_eligibility: 'pcnx_query (domain financial_eligibility)', pcnx_medications: 'pcnx_query (domain medications)', pcnx_diagnoses: 'pcnx_query (domain diagnoses)',
  pcnx_patient_profile: 'pcnx_patient_chart (parts profile)', pcnx_patient_documents: 'pcnx_patient_chart (parts documents)', pcnx_patient_loc: 'pcnx_patient_chart (parts loc)',
  pcnx_patient_snapshots: 'pcnx_snapshots', pcnx_patients: 'pcnx_patient_search', pcnx_document: 'pcnx_printout',
};
// Continuation tool references that can be re-issued unchanged under the compact name. Other legacy references are replaced by a note.
const legacyRefs = { pcnx_patient_snapshots: 'pcnx_snapshots' };
const legacyText = new RegExp(`\\b(${Object.keys(legacyProse).join('|')})\\b`, 'g');
// Walks JSON-shaped data only (server responses, errors).
// Dec 3 2026 (DEFECT-SURFACE-06): saved data is never rewritten. The values under SAVED_DATA_KEYS (saved source rows, history
// entries, worklist items built from row values) are returned as they are, and only a continuation object (keys tool and
// arguments, the shape of every service next_query / example_query) is renamed or replaced; any other object with a "tool"
// field keeps its fields. The service names legacy tools only in an error message (export-policy.mjs), a limitations text
// (patient-cohort.mjs) and one next_query (snapshot-bulk.mjs, pcnx_patient_snapshots); all three are rewritten as before.
const SAVED_DATA_KEYS = new Set(['rows', 'entries', 'items']);
const isContinuation = value => typeof value.tool === 'string' && Object.keys(value).every(k => k === 'tool' || k === 'arguments');
const compactOnly = value => {
  if (typeof value === 'string') return value.replace(legacyText, m => legacyProse[m]);
  if (Array.isArray(value)) {
    let copy;
    for (let i = 0; i < value.length; i++) {
      const original = value[i];
      const rewritten = compactOnly(original);
      if (rewritten !== original) (copy ??= value.slice())[i] = rewritten;
    }
    return copy ?? value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (isContinuation(value) && Object.hasOwn(legacyProse, value.tool)) {
    const { tool, ...rest } = value;
    return legacyRefs[tool] ? { tool: legacyRefs[tool], ...compactOnly(rest) } : { note: 'No compact continuation for this result; use the compact tool list.' };
  }
  let copy;
  for (const key of Object.keys(value)) {
    if (SAVED_DATA_KEYS.has(key)) continue;
    const original = value[key];
    const rewritten = compactOnly(original);
    if (rewritten !== original) (copy ??= { ...value })[key] = rewritten;
  }
  return copy ?? value;
};

export function registerCompact(server, { api, readFile }) {
  const add = (name, description, inputSchema, fn, readOnly = true) => server.registerTool(name, {
    description, inputSchema, annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: !readOnly },
  }, async v => {
    try {
      const { _images = [], ...data } = await fn(v);
      // Shared branches are only used for this synchronous serialization, never returned to clients.
      return { content: [{ type: 'text', text: JSON.stringify(compactOnly(data)) }, ..._images] };
    } catch (e) { return errorResult({ ...e, message: compactOnly(e.message) }); }
  });
  const pageOf = v => ({ limit: v.limit ?? DEFAULT_LIMIT, offset: v.offset ?? 0 });
  const paged = v => ({ ...v, ...pageOf(v) });

  // ---- Report exports (replace pcnx_fetch, pcnx_refresh, pcnx_live_report) ----
  const reportFilters = {
    report: z.enum(['census', 'authorization-status', 'progress-note-status', 'provider-services-closed', 'provider-services-submitted', 'discharge-reason', 'county-aid-code', 'financial-eligibility-change', 'medication-history', 'diagnosis-history', 'problem-list-reminder', 'documents-in-draft']).describe('Exact report name; see pcnx_reports.'),
    start_date: date.describe('YYYY-MM-DD'),
    end_date: date.describe('YYYY-MM-DD'),
    programs: z.array(txt).min(1).optional().describe('Exact program names; default ["ALL"].'),
    date_basis: z.enum(['authorization-end', 'authorization-start', 'authorization-entry', 'diagnosis-entry', 'diagnosis-date', 'next-review', 'next-update']).optional(),
  };
  const reportCommon = ['mode', 'report', 'start_date', 'end_date', 'programs', 'date_basis'];
  const reportModeKeys = {
    auto: ['max_age_minutes', 'wait_ms', 'limit', 'offset', 'fields'],
    refresh: ['max_age_minutes', 'priority'],
    live: ['wait_ms', 'limit', 'fields'],
  };
  // Dec 5 2026: live reuses a capture inside the report's freshness window unless config.json live_reuse is "off" (freshness.mjs).
  add('pcnx_report', 'Report CSV rows. auto: reuse ≤max_age_minutes (default 60) else export; refresh: queue only; live: reuse a capture inside the report\'s freshness window (reused:true) else export. Fresh: max_age_minutes 0. Note/service ≤31 days. Page: pcnx_job(output=rows, offset). Archive: database.state=published.', {
    mode: z.enum(['auto', 'refresh', 'live']).optional().describe('Default auto.'),
    ...reportFilters,
    max_age_minutes: z.number().int().min(0).max(1440).optional().describe('auto/refresh; default 60; 0 forces fresh.'),
    wait_ms: waitField.describe('auto/live; default 8000, max 50000.'),
    priority: z.enum(['interactive', 'operational', 'backfill']).optional().describe('refresh only.'),
    limit: limitField(500).describe('Rows per page, default 25, max 500. auto/live only.'),
    offset: offsetField.describe('auto only; default 0.'),
    fields: fieldsField,
  }, async v => {
    const mode = v.mode ?? 'auto';
    requireOnly(`mode "${mode}"`, v, [...reportCommon, ...reportModeKeys[mode]]);
    const base = {
      report: v.report, start_date: v.start_date, end_date: v.end_date, programs: v.programs ?? ['ALL'],
      ...(v.date_basis !== undefined ? { date_basis: v.date_basis } : {}),
    };
    if (mode === 'refresh') {
      return api('/api/data/refresh', { ...base, max_age_minutes: v.max_age_minutes ?? 60, ...(v.priority !== undefined ? { priority: v.priority } : {}) });
    }
    const wait = v.wait_ms ?? DEFAULT_WAIT_MS;
    const limit = v.limit ?? DEFAULT_LIMIT;
    const offset = mode === 'live' ? 0 : (v.offset ?? 0);
    const started = Date.now();
    const sent = Math.min(wait, SERVER_WAIT_MS);
    const body = mode === 'live'
      ? { ...base, wait_ms: sent, limit }
      : { ...base, max_age_minutes: v.max_age_minutes ?? 60, wait_ms: sent, limit, offset };
    const first = await api(mode === 'live' ? '/api/data/live' : '/api/data/fetch', body, { timeout: sent + WAIT_SLACK_MS });
    const page = { rows: true, limit, offset };
    const done = isPending(first) && first.id && wait > 0
      ? await followJob(api, first.id, first, page, { waitMs: wait, started })
      : first;
    if (done === first) return project(first, v.fields);
    // The follow-up read is the pinned job; keep the submission's own read mode and reuse flags.
    return project({ ...done, ...pick(first, ['read_mode', 'reused']), live_refresh_performed: !first.reused && done.state === 'complete' }, v.fields);
  }, false);

  // ---- Job status, rows and files (replace pcnx_job, pcnx_jobs, pcnx_export) ----
  add('pcnx_job', 'Read a job by job_id. output=rows pages its saved CSV. output=file returns verified file names and download references. job_ids[] (≤50) returns compact status without waiting. Pending/failed rows are unknown. For waiting_sign_in, read pcnx_status for retry timing or required action.', {
    job_id: uuid.optional(),
    job_ids: z.array(uuid).min(1).max(50).optional(),
    output: z.enum(['rows', 'file']).optional().describe('Unset = job status.'),
    wait_ms: waitField.describe('job_id only; default 0.'),
    limit: limitField(500).describe('output=rows; default 25.'),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('output=rows only.'),
    fields: fieldsField,
  }, async v => {
    if ((v.job_id === undefined) === (v.job_ids === undefined)) throw invalid('Supply exactly one of job_id or job_ids.');
    if (v.job_ids !== undefined) {
      requireOnly('job_ids status reads', v, ['job_ids']);
      return api('/api/jobs/read', { ids: v.job_ids });
    }
    if (v.output === 'file') {
      requireOnly('output "file"', v, ['job_id', 'output']);
      return api(`/api/jobs/${v.job_id}/export`);
    }
    const rows = v.output === 'rows';
    requireOnly(rows ? 'output "rows"' : 'job status', v, rows ? ['job_id', 'output', 'wait_ms', 'limit', 'offset', 'fields'] : ['job_id', 'output', 'wait_ms']);
    const wait = v.wait_ms ?? 0;
    const page = { rows, limit: v.limit ?? DEFAULT_LIMIT, offset: v.offset ?? 0 };
    const started = Date.now();
    const first = await readJob(api, v.job_id, page, Math.min(wait, SERVER_WAIT_MS));
    return project(await followJob(api, v.job_id, first, page, { waitMs: wait, started }), v.fields);
  });

  // ---- Source preflight (replaces pcnx_source_readiness and pcnx_source_set) ----
  const sourceRequest = z.object({ ...reportFilters }).strict();
  add('pcnx_source_set', 'Preflight report windows from saved data only; exports nothing. Long note/service periods split into windows. Returns missing, stale, empty or pending sources, fingerprints and the archive acknowledgement. readiness=true: 1–10 requests with snapshot IDs and reuse/refresh/wait/connect actions.', {
    requests: z.array(sourceRequest).min(1).max(100),
    max_age_minutes: z.number().int().min(0).max(1440).optional().describe('Default 60.'),
    readiness: z.boolean().optional().describe('true = per-report readiness (max 10 requests).'),
  }, async v => {
    if (v.readiness && v.requests.length > 10) throw invalid('readiness accepts 1–10 requests; use source_set without readiness for more.');
    const body = { requests: v.requests.map(r => ({ ...r, programs: r.programs ?? ['ALL'] })), max_age_minutes: v.max_age_minutes ?? 60 };
    return api(v.readiness ? '/api/data/readiness' : '/api/data/source-set', body);
  });

  // ---- Saved CSV-derived records (replace six per-report query tools) ----
  const queryFilter = {
    snapshot_id: txt.optional(), patid: txt.optional(), status: txt.optional(),
    site: txt.optional(), level_of_care: txt.optional(), end_from: date.optional(), end_to: date.optional(),
    date_from: date.optional(), date_to: date.optional(), name: txt.optional(), route: txt.optional(),
    form_status: txt.optional(), code: txt.optional(), record_id: txt.optional(),
    date_field: z.enum(['review_date', 'start_date', 'end_date', 'diagnosis_date', 'entry_date', 'submission_date', 'resolved_date']).optional()
      .describe('medications: review|start|end_date; diagnoses: diagnosis|entry|submission|resolved_date.'),
  };
  const queryDomains = {
    census: { path: '/api/data/census', keys: ['snapshot_id', 'patid', 'site', 'status', 'level_of_care'] },
    authorizations: { path: '/api/data/authorizations', keys: ['snapshot_id', 'patid', 'site', 'status', 'level_of_care', 'end_from', 'end_to'] },
    eligibility: { path: '/api/data/eligibility', keys: ['snapshot_id', 'patid', 'status'] },
    financial_eligibility: { path: '/api/data/financial-eligibility', keys: ['snapshot_id', 'patid', 'status'] },
    medications: { path: '/api/data/medications', keys: ['snapshot_id', 'patid', 'status', 'date_from', 'date_to', 'site', 'name', 'route', 'form_status', 'date_field'], dates: ['review_date', 'start_date', 'end_date'] },
    plan_reviews: { path: '/api/data/plan-reviews', keys: ['snapshot_id', 'patid', 'site', 'status', 'end_from', 'end_to'] },
    draft_documents: { path: '/api/data/draft-documents', keys: ['snapshot_id', 'patid', 'site', 'status', 'end_from', 'end_to'] },
    diagnoses: { path: '/api/data/diagnoses', keys: ['snapshot_id', 'patid', 'status', 'date_from', 'date_to', 'code', 'record_id', 'date_field'], dates: ['diagnosis_date', 'entry_date', 'submission_date', 'resolved_date'] },
  };
  add('pcnx_query', 'Saved records for one domain: census, authorizations, eligibility, financial_eligibility, medications, diagnoses, plan_reviews, draft_documents. Exact filters and paging; a parameter not for the domain is rejected. Missing is unknown; status is recorded source status, not clinical state.', {
    domain: z.enum(['census', 'authorizations', 'eligibility', 'financial_eligibility', 'medications', 'diagnoses', 'plan_reviews', 'draft_documents']),
    ...queryFilter,
    limit: limitField(500).describe('Default 25, max 500.'),
    offset: offsetField,
    fields: fieldsField,
  }, async v => {
    const spec = queryDomains[v.domain];
    requireOnly(`domain "${v.domain}"`, v, ['domain', 'limit', 'offset', 'fields', ...spec.keys]);
    if (v.date_field !== undefined && spec.dates && !spec.dates.includes(v.date_field)) throw invalid(`date_field must be one of: ${spec.dates.join(', ')}.`);
    const body = Object.fromEntries(spec.keys.filter(k => v[k] !== undefined).map(k => [k, v[k]]));
    const data = await api(spec.path, { ...body, ...pageOf(v) });
    // DEFECT-STORE-01: the service's next_query (the next page's request, pinned to the capture just read) as a pcnx_query call.
    if (data?.next_query && typeof data.next_query === 'object') data.next_query = { tool: 'pcnx_query', arguments: { domain: v.domain, ...data.next_query, ...(v.fields ? { fields: v.fields } : {}) } };
    return project(data, v.fields);
  });

  // ---- Saved snapshots (absorbs pcnx_patient_snapshots) ----
  const snapshotPatientKeys = ['patid', 'patids', 'action', 'actions', 'snapshots_per_action', 'compact', 'max_age_minutes', 'limit', 'offset'];
  const snapshotAction = z.enum(['index', 'printout', 'profile', 'document', 'documents', 'loc', 'discover', 'chart']);
  add('pcnx_snapshots', 'No patient fields: list saved snapshots (dates, coverage, counts, stale/error). With patid/patids: saved chart, profile, document and LOC snapshot IDs per patient. Metadata only; verify evidence through saved readers. No live capture or absence conclusion.', {
    patid: patid12.optional(),
    patids: z.array(patid12).min(1).max(50).optional(),
    action: snapshotAction.optional(),
    actions: z.array(snapshotAction).min(1).max(8).optional(),
    snapshots_per_action: z.number().int().min(1).max(3).optional(),
    compact: z.boolean().optional().describe('Replace repeated coverage values with coverage_ref pointers.'),
    max_age_minutes: z.number().int().min(0).max(1440).optional(),
    limit: limitField(100),
    offset: offsetField,
  }, async v => {
    if (!snapshotPatientKeys.some(k => v[k] !== undefined)) return api('/api/data/snapshots');
    return api('/api/patient/snapshots', Object.fromEntries(snapshotPatientKeys.filter(k => v[k] !== undefined).map(k => [k, v[k]])));
  });

  // ---- Patient search and chart (replace pcnx_patient_profile/documents/loc and rename pcnx_patients) ----
  add('pcnx_sage_client_lookup', 'Read-only Admission (Outpatient) Client Search. Never selects or creates clients. Only a unique exact name+DOB match is unambiguous. near_candidates: same-DOB rows off by a middle name/initial or two-part surname; read that chart before calling a client absent. Poll pcnx_job; read by snapshot_id.', {
    last_name: txt.optional(), first_name: txt.optional(), dob: date.optional().describe('Exact referral DOB, YYYY-MM-DD. Missing DOB never yields a verified match.'),
    snapshot_id: uuid.optional(), limit: limitField(100), offset: offsetField,
  }, async v => {
    if(v.snapshot_id){requireOnly('a saved Sage client lookup',v,['snapshot_id','limit','offset']);return sharedDocRead(api,paged(v),'sage_lookup');}
    requireOnly('a live Sage client lookup',v,['last_name','first_name','dob']);
    if(!v.last_name)throw invalid('Supply last_name for an Admission Client Search.');
    return api('/api/patient/documents',{action:'sage_lookup',...pick(v,['last_name','first_name','dob'])});
  }, false);

  add('pcnx_patient_search', 'Queue a live read-only patient ID/name search, or page a saved search snapshot. Poll pcnx_job. Results are candidates; ambiguous names must not be guessed. Source IDs may contain leading zeros.', {
    query: txt.optional().describe('Live search only.'),
    snapshot_id: uuid.optional(),
    limit: limitField(100).describe('Saved snapshot pages; default 25.'),
    offset: offsetField,
  }, async v => {
    if (!v.snapshot_id) {
      requireOnly('a live search', v, ['query']);
      return api('/api/patient/documents', { action: 'lookup', query: v.query });
    }
    return sharedDocRead(api, paged(v), 'lookup');
  }, false);

  const chartParts = z.array(z.enum(['profile', 'documents', 'loc'])).min(1).max(3).optional()
    .describe('One part (profile, documents = All Doc index, loc = ASAM LOC), or all three together (default; full manifest). No repeats; other subsets are rejected.');
  const partAction = { profile: 'profile', documents: 'index', loc: 'loc' };
  add('pcnx_patient_chart', 'Chart evidence: one part (profile, documents, loc) or all three (default). Queues a live capture, or pages a saved snapshot (snapshot_id). max_age_minutes reuses recent hash-verified evidence for exact PATIDs only. Other part subsets are rejected; bodies: pcnx_document_detail.', {
    parts: chartParts,
    snapshot_id: uuid.optional(),
    patid: patid12.optional(),
    name: txt.optional().describe('Live: exact full name (may be ambiguous).'),
    expected_name: txt.optional(),
    max_age_minutes: z.number().int().min(0).max(1440).optional(),
    category: txt.optional().describe('documents only, saved snapshot only.'),
    document_type: txt.optional().describe('documents only, saved snapshot only.'),
    status: txt.optional().describe('documents only, saved snapshot only.'),
    loc_episode: txt.optional().describe('LOC episode selector.'),
    episode: txt.optional().describe('Alias of loc_episode.'),
    limit: limitField(100),
    offset: offsetField,
  }, async v => {
    const parts = v.parts ?? ['profile', 'documents', 'loc'];
    if (new Set(parts).size !== parts.length) throw invalid('parts must not repeat. Choose one part, or all three parts together.');
    if (parts.length !== 1 && parts.length !== 3) throw invalid('Choose one part, or all three parts together.');
    const action = parts.length === 1 ? partAction[parts[0]] : 'chart';
    const label = `parts ${parts.join(' + ')}`;
    const extra = action === 'index' ? ['category', 'document_type', 'status'] : action === 'profile' ? [] : ['loc_episode', 'episode'];
    requireOnly(label, v, ['parts', 'snapshot_id', 'patid', 'name', 'expected_name', 'max_age_minutes', 'limit', 'offset', ...extra]);
    if (v.loc_episode !== undefined && v.episode !== undefined && v.loc_episode !== v.episode) throw invalid('loc_episode and episode conflict; send one.');
    const episode = v.loc_episode ?? v.episode;
    const norm = { ...v, loc_episode: episode, episode, limit: v.limit ?? DEFAULT_LIMIT, offset: v.offset ?? 0 };
    if (v.snapshot_id) return sharedDocRead(api, norm, action);
    if (action === 'index') return sharedIndexRequest(api, norm);
    return sharedChartRequest(api, action, norm);
  }, false);

  // ---- Printouts (rename of pcnx_document) ----
  const printoutForms = { 'progress-note': 'Progress Note Printout', medications: 'Patient Medications Printout' };
  add('pcnx_printout', 'Queue a patient-specific Progress Note or Patient Medications PDF printout, or page its saved text by snapshot_id. Poll pcnx_job. Confirms identity; keeps original PDF/hash and page references. Clinical decisions must come from the document, not service metadata. Ranges ≤366 inclusive days.', {
    snapshot_id: uuid.optional(),
    patid: patid12.optional(),
    expected_name: txt.optional(),
    kind: z.enum(['progress-note', 'medications']).optional(),
    start_date: date.optional(),
    end_date: date.optional(),
    limit: limitField(100),
    offset: offsetField,
  }, async v => {
    if (v.snapshot_id) return sharedDocRead(api, paged(v), 'printout');
    requireOnly('a live printout', v, ['patid', 'expected_name', 'kind', 'start_date', 'end_date']);
    return api('/api/patient/documents', { action: 'printout', patid: v.patid, form: printoutForms[v.kind], start_date: v.start_date, end_date: v.end_date, ...(v.expected_name ? { expected_name: v.expected_name } : {}) });
  }, false);

  // ---- Documents ----
  add('pcnx_document_detail', 'Preview one exact document_id from a saved All Doc index (live), or read a saved snapshot: text, or rendered page images (max_images 1–3, default 1; page with offset). Image-only previews need visual review; never infer an empty document. Verifies patient and hash. Does not open a clinical record.', {
    snapshot_id: uuid.optional(),
    index_snapshot_id: uuid.optional(),
    document_id: txt.optional(),
    max_images: z.number().int().min(1).max(3).optional().describe('Saved snapshot only; default 1.'),
    limit: limitField(100),
    offset: offsetField,
  }, async v => {
    if (v.snapshot_id) return sharedDetailRead(api, readFile, paged(v), v.max_images ?? 1);
    requireOnly('a live preview', v, ['index_snapshot_id', 'document_id']);
    return api('/api/patient/documents', { action: 'document', index_snapshot_id: v.index_snapshot_id, document_id: v.document_id });
  }, false);
  add('pcnx_document_batch', 'Capture 1–5 exact indexed documents, or page a saved manifest. Each child is verified before PCNX opens and is reusable with pcnx_document_detail. Stops at the first unsupported preview or cleanup failure. batch_status partial: inspect every item before claiming coverage.', {
    snapshot_id: uuid.optional(),
    index_snapshot_id: uuid.optional(),
    document_ids: z.array(txt).min(1).max(5).optional(),
    limit: limitField(100),
    offset: offsetField,
  }, async v => {
    if (v.snapshot_id) return sharedDocRead(api, paged(v), 'documents');
    requireOnly('a live capture', v, ['index_snapshot_id', 'document_ids']);
    return api('/api/patient/documents', { action: 'documents', index_snapshot_id: v.index_snapshot_id, document_ids: v.document_ids });
  }, false);
  add('pcnx_document_coverage', 'Review saved All Doc indexes: captured, unread, ambiguous, failed or preview metadata. One index_snapshot_id, or up to 25 indexes each with expected_patid. rows_per_index 0–10 bounds previews (0 = summaries). Parents are rehashed. Missing evidence never proves a document is absent. No fresh capture.', {
    index_snapshot_id: z.string().uuid().optional(),
    expected_patid: patid12.optional(),
    indexes: z.array(z.object({ index_snapshot_id: z.string().uuid(), expected_patid: patid12 })).min(1).max(25).optional(),
    rows_per_index: z.number().int().min(0).max(10).optional(),
    categories: z.array(z.enum(['Patient Information', 'Admission/Intake', 'CalOMS', 'Financial Eligibility', 'Clinical Documentation', 'Discharge', 'ROI', 'Historical Forms'])).min(1).max(8).optional(),
    document_types: z.array(txt).min(1).max(30).optional(),
    states: z.array(z.enum(['unread', 'ambiguous', 'queued', 'running', 'waiting_sign_in', 'failed', 'preview_captured'])).min(1).max(7).optional(),
    limit: limitField(100),
    offset: offsetField,
  }, v => api('/api/patient/document-coverage', v));

  // ---- Saved patient evidence ----
  const domains = z.enum(['admissions', 'authorizations', 'coverage', 'financial-eligibility', 'services-closed', 'services-submitted', 'discharges', 'medications', 'diagnoses', 'progress-notes', 'plan-reviews', 'draft-documents']);
  const activityDomains = z.enum(['services-closed', 'services-submitted', 'progress-notes']);
  add('pcnx_patient_data', 'Saved rows for one patient domain (admissions/LOC, authorizations, coverage, financial audit, service/billing, discharges, medications, diagnoses, progress-note status). Exact PATID; missing is unknown; no note bodies or inferred status. source_row_numbers needs snapshot_id.', {
    patid: patientId,
    domain: domains,
    snapshot_id: txt.optional(),
    source_row_numbers: z.array(z.number().int().min(1)).min(1).max(50).optional(),
    limit: limitField(500).describe('Default 25.'),
    offset: offsetField,
    site: txt.optional(),
    status: txt.optional(),
    date_field: txt.optional(),
    date_from: date.optional(),
    date_to: date.optional(),
    fields: fieldsField,
  }, async v => {
    const { fields, ...body } = v;
    return project(await api('/api/patient/data', { ...body, ...pageOf(v) }), fields);
  });
  add('pcnx_patient_overview', 'Compact cross-report overview for one exact PATID from saved sources. Each domain keeps its own freshness, scope, availability and next_offset. Coverage, program admissions, authorizations and billing stay separate evidence.', {
    patid: patientId,
    domains: z.array(domains).min(1).optional(),
    snapshot_ids: z.partialRecord(domains, txt).optional(),
    limit: z.number().int().min(1).max(100).default(3),
  }, v => api('/api/patient/overview', v));
  add('pcnx_patient_cohort', 'Saved evidence for 1–50 exact PATIDs in one call, with shared source metadata and bounded per-patient rows (rows_per_domain; 0 = counts only). Default domains: admissions, authorizations, discharges, progress-notes. Preview order is source order. No absence or latest activity is inferred.', {
    patids: z.array(patientId).min(1).max(50),
    domains: z.array(domains).min(1).max(10).optional(),
    snapshot_ids: z.partialRecord(domains, txt).optional(),
    rows_per_domain: z.number().int().min(0).max(10).default(2),
  }, v => api('/api/patient/cohort', v));
  add('pcnx_patient_activity', 'Latest recorded service dates on or before an explicit as_of date for 1–50 exact PATIDs, scanning all matching saved rows. Separates source, program and status; reports missing/future dates and tie references. No Active/Inactive, enrollment or billing decision.', {
    patids: z.array(patientId).min(1).max(50),
    as_of: date,
    domains: z.array(activityDomains).min(1).max(3).optional(),
    snapshot_ids: z.partialRecord(activityDomains, txt).optional(),
    limit: z.number().int().min(1).max(500).default(DEFAULT_LIMIT),
    offset: offsetField,
  }, v => api('/api/patient/activity', v));
  add('pcnx_authorization_review', 'Saved authorization rows for 1–50 exact PATIDs against an explicit as_of date. Separates program, LOC and recorded status; counts missing/invalid dates, overlaps and upcoming end dates. No approval, current-care, coverage, housing or monday.com decision.', {
    patids: z.array(patientId).min(1).max(50),
    as_of: date,
    days_ahead: z.number().int().min(0).max(365).default(30),
    snapshot_id: txt.optional(),
    statuses: z.array(txt).min(1).max(20).optional(),
    limit: z.number().int().min(1).max(500).default(DEFAULT_LIMIT),
    offset: offsetField,
  }, v => api('/api/patient/authorization-review', v));
  add('pcnx_patient_ids', 'Candidate saved-report IDs for one PATID by leading-zero padding, or up to 50 patids for bulk reconciliation. Each requested ID and observed source name stays separate. Verify identity before querying candidates. No ID merging, fresh capture or absence decision.', {
    patid: patientId.optional(),
    patids: z.array(patientId).min(1).max(50).optional(),
    domains: z.array(domains).min(1).optional(),
    snapshot_ids: z.partialRecord(domains, txt).optional(),
  }, v => api('/api/patient/ids', v));
  add('pcnx_snapshot_changes', 'Compare two explicit saved snapshots of one patient domain: changed PATIDs, duplicate-aware added/removed counts and bounded examples. fields selects columns. Different export scope needs allow_scope_difference. A missing row is not a discharge, housing exit or monday.com instruction.', {
    domain: domains,
    before_snapshot_id: txt,
    after_snapshot_id: txt,
    fields: z.array(txt).min(1).max(64).optional(),
    patids: z.array(patientId).min(1).max(50).optional(),
    allow_scope_difference: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).default(DEFAULT_LIMIT),
    offset: offsetField,
  }, v => api('/api/data/changes', v));
  registerSavedTools(add, { api });

  // ---- Status, reference and live actions ----
  add('pcnx_status', 'Connector readiness, queue, browser_workers capacity and current_jobs. Distinct read jobs can run concurrently in isolated contexts; billing and recovery remain exclusive. Reports review holds without releasing them. Does not sign in or start an export.', {}, () => api('/api/status'));
  add('pcnx_reports', 'List supported source reports, exact site names, formats, required date bases and the billing exports (billing_exports).', {}, () => api('/api/reports'));
  add('pcnx_connect', 'Open or verify the dedicated PCNX session (billing shares it). Review holds resume only at verified clean authenticated Home; billing_recovery is accepted for compatibility and only verifies Home. Failed billing jobs never replay.', {billing_recovery:z.enum(['catalog_only_after_review','enable']).optional()}, v => api('/api/session/open', v), false);
  add('pcnx_discover_report', 'Read-only: list a PCNX report form\'s controls (labels, types, required flags, option lists) via the durable queue. Never processes or exports. Give report (stable id) or title (exact report title). Poll pcnx_job.', { report: z.enum(['medication-history', 'diagnosis-history', 'batch-status', 'check-eft', 'eob-summary', 'eob-remittance', 'provider-services-summary', 'billing-by-procedure', 'billing-by-license-loc', 'contract-performance-2023', 'contract-performance-2020', 'cost-of-service-by-client', 'services-denied']).optional(), title: z.string().regex(/^[A-Za-z0-9 _\/&().+-]{3,80}$/).optional() }, v => api('/api/reports/discover', v), false);
  add('pcnx_billing_auth_probe', 'Queue a shared-session check: an owned PCNX page opens at clean authenticated Home, then closes. No reports, credentials or MFA; diagnostic flags are ignored. Poll pcnx_job.', {diagnose_netsmart_host:z.boolean().optional(),diagnose_auth_surface:z.boolean().optional()}, v => api('/api/reports/billing-auth-probe', v), false);
  // Read-only billing exports (0.15.4). The server validates the exact request; the file(s) are saved in the downloads folder and
  // named in the job result. Poll with pcnx_job (output=file lists the download reference).
  add('pcnx_billing_export', 'Queue a read-only billing export on the shared PCNX session: contract-performance-2023 (Detail, service dates; CSV, else XLSX), check-eft (check dates; one XLSX per check) or eob-summary (EOB dates; XLSX). Saves verified files and archive captures. Poll pcnx_job (output=file).', {
    report: z.enum(['contract-performance-2023', 'check-eft', 'eob-summary']),
    start_date: date.describe('YYYY-MM-DD; not in the future (Pacific).'),
    end_date: date.describe('YYYY-MM-DD'),
    wait_ms: waitField.describe('Default 8000, max 50000; exports often take longer, so poll pcnx_job.'),
  }, async v => {
    const first = await api('/api/reports/billing-export', { report: v.report, start_date: v.start_date, end_date: v.end_date });
    const wait = v.wait_ms ?? DEFAULT_WAIT_MS;
    if (!isPending(first) || !first.id || wait <= 0) return first;
    return followJob(api, first.id, first, { rows: false, limit: DEFAULT_LIMIT, offset: 0 }, { waitMs: wait, started: Date.now() });
  }, false);
  add('pcnx_workflow_status', 'Read Divine database workflow bridge readiness. Does not start captures or update Monday.', {}, () => api('/api/workflows/status'));
  const workflowParameters = z.object({
    workflow: z.enum(['daily-counselor', 'rbh', 'productivity', 'mat', 'billing-review', 'monthly', 'quarterly']),
    as_of: date,
    period: z.object({ start: date, end: date }).strict(),
    scope: z.object({ programs: z.array(txt).min(1) }).strict().optional(),
    patids: z.array(z.string().regex(/^\d{1,12}$/)).max(10000).optional(),
    max_age_minutes: z.number().int().min(0).max(43200).optional(),
    require_archive: z.boolean().optional(),
    full_reconciliation: z.boolean().optional(),
    windows: z.array(z.object({ source: z.enum(['pcnx', 'monday']).optional(), report: txt, filters: z.record(z.string(), z.unknown()), date_basis: txt.optional(), snapshot_id: txt.optional() }).strict()).min(1).max(500).optional(),
  }).strict();
  add('pcnx_workflow', 'Start, resume or read a durable Divine database workflow. Reuses complete exact source windows and checkpoints; archive publication stays separate. Compact summary, paged detail. Retain key/run_id. resume_in_progress: read it, never re-resume. Clinical and Monday actions keep their review gates.', {
    action: z.enum(['start', 'resume', 'read']),
    parameters: workflowParameters.optional(),
    run_id: z.string().regex(/^\d{1,20}$/).optional(),
    key: z.string().min(1).max(120).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: offsetField,
    acknowledge_scope: z.boolean().optional(),
  }, v => api('/api/workflows', v), false);
  add('pcnx_inquire_month', 'Queue a fresh historical Medicaid coverage inquiry for one patient and month within the past year. Verifies identity and both month dates without posting to the chart. Coverage does not prove continued outpatient enrollment or billing qualification. Poll pcnx_job.', {
    patid: patid12,
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  }, v => api('/api/eligibility/inquire', v), false);
}
