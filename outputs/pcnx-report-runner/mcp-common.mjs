import { z } from 'zod';
import { createHash } from 'node:crypto';

// Shared by the legacy and compact toolsets. Both receive the same injected `api` and `readFile`.
export const txt = z.string().min(1).max(250);
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const errorResult = e => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code: e.code || 'PCNX_UNAVAILABLE', message: e.message, ...(e.job_id ? { job_id: e.job_id, status_url: `/api/jobs/${e.job_id}` } : {}), ...(Number.isSafeInteger(e.retry_after_seconds) ? { retry_after_seconds: e.retry_after_seconds } : {}) }) }] });

export const invalid = message => Object.assign(new Error(message), { code: 'INVALID_REQUEST' });

// Rejects a parameter that the selected mode/domain/part does not use, instead of silently dropping it.
export const requireOnly = (label, v, allowed) => {
  for (const k of Object.keys(v)) if (v[k] !== undefined && !allowed.includes(k)) throw invalid(`"${k}" does not apply to ${label}.`);
};

// Returns the rows with only the requested keys. Unknown keys are reported so a typo is not mistaken for empty data.
export function project(data, fields) {
  if (!fields || !Array.isArray(data?.rows) || data.rows.length === 0) return data;
  const has = (row, k) => row !== null && typeof row === 'object' && Object.hasOwn(row, k);
  const missing = fields.filter(k => !data.rows.some(row => has(row, k)));
  return {
    ...data,
    rows: data.rows.map(row => Object.fromEntries(fields.filter(k => has(row, k)).map(k => [k, row[k]]))),
    ...(missing.length ? { fields_not_found: missing } : {}),
  };
}

export const docRead = (api, v, expected_action) => {
  if (['query', 'patid', 'name', 'expected_name', 'kind', 'start_date', 'end_date', 'index_snapshot_id', 'document_id', 'document_ids', 'episode', 'loc_episode', 'max_age_minutes'].some(k => v[k] !== undefined))
    throw Object.assign(new Error('Use snapshot_id alone with paging/metadata filters, or supply live request selectors without snapshot_id.'), { code: 'INVALID_QUERY' });
  return api('/api/patient/documents/read', {
    snapshot_id: v.snapshot_id, limit: v.limit, offset: v.offset, expected_action,
    ...Object.fromEntries(['category', 'document_type', 'status'].filter(k => v[k] !== undefined).map(k => [k, v[k]])),
  });
};

// Saved rendered-preview reads return at most `maxImages` inline PNGs; each file is hash-checked before it is sent.
export const detailRead = async (api, readFile, v, maxImages = 3) => {
  let d = await docRead(api, v, 'document');
  if (d.record_unit !== 'rendered preview images') return d;
  if (d.rows.length > maxImages) d = await docRead(api, { ...v, limit: maxImages }, 'document');
  const _images = await Promise.all(d.rows.map(async r => {
    const b = await readFile(r.source_file);
    if (createHash('sha256').update(b).digest('hex') !== r.sha256) throw Object.assign(new Error('Rendered preview image failed its hash check.'), { code: 'SOURCE_CHANGED' });
    return { type: 'image', mimeType: 'image/png', data: b.toString('base64') };
  }));
  return { ...d, _images };
};

export const chartRequest = (api, action, v) => api('/api/patient/documents', {
  action,
  ...Object.fromEntries(['patid', 'name', 'expected_name', ...(action === 'loc' ? ['episode'] : action === 'chart' ? ['loc_episode'] : []), 'max_age_minutes']
    .filter(k => v[k] !== undefined).map(k => [k === 'name' ? 'query' : k, v[k]])),
});

export const indexRequest = (api, v) => {
  if (['category', 'document_type', 'status'].some(k => v[k] !== undefined)) throw Object.assign(new Error('Metadata filters require a saved index snapshot_id.'), { code: 'INVALID_QUERY' });
  return chartRequest(api, 'index', v);
};
