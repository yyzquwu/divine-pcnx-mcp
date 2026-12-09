import { z } from 'zod';
import { createHash } from 'node:crypto';

// Shared by the compact toolset modules (mcp-compact.mjs, mcp-saved-tools.mjs, mcp-caller.mjs).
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
  if (d.rows.length > maxImages) {
    const { records, limit, offset } = d;
    if (Number.isSafeInteger(records) && Number.isSafeInteger(limit) && Number.isSafeInteger(offset) &&
        offset >= 0 && d.rows.length === Math.min(limit, records - offset)) {
      const next = offset + maxImages;
      d = { ...d, limit: maxImages, next_offset: next < records ? next : null, rows: d.rows.slice(0, maxImages) };
    } else {
      d = await docRead(api, { ...v, limit: maxImages }, 'document');
    }
  }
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
// DEFECT-SURFACE-03 (fixed Dec 3 2026): an argument a tool does not define is refused before any local API call, at every
// object level the tool defines, instead of being stripped by the SDK. Open-on-purpose fields stay open: record keys
// (filters, pins, snapshot_ids) and objects that already declare a catchall. The published schema gains
// additionalProperties:false on each object that becomes strict and nothing else.
const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// True when a and b differ by one inserted, deleted or substituted character, or by two adjacent characters swapped.
export function oneEditApart(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const d = [...a].flatMap((c, i) => (c === b[i] ? [] : [i]));
    return d.length === 1 || (d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]]);
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < s.length && s[i] === l[i]) i++;
  return s.slice(i) === l.slice(i + 1);
}
// The message names unknown argument names only (never a value). A name that does not look like an argument name (it could
// be an identifier typed in the wrong place) is not repeated.
export function unknownArgumentsMessage(tool, keys, accepted, nested) {
  const shown = keys.filter(k => ARG_NAME.test(k)), hidden = keys.length - shown.length;
  const place = `for ${tool}${nested ? ' (inside a nested object)' : ''}`;
  const withheld = n => `${n === 1 ? 'a name that does' : 'names that do'} not look like an argument name ${n === 1 ? 'is' : 'are'} not repeated`;
  const hints = shown.flatMap(k => { const near = accepted.filter(a => oneEditApart(k, a)); return near.length ? [`"${k}" is one edit away from ${near.map(a => `"${a}"`).join(' or ')}.`] : []; });
  return [
    !shown.length ? `${hidden === 1 ? 'Unknown argument' : `${hidden} unknown arguments`} ${place} (${withheld(hidden)}).`
      : `Unknown argument${keys.length === 1 ? '' : 's'} ${shown.map(k => `"${k}"`).join(', ')}${hidden ? ` and ${hidden} more` : ''} ${place}${hidden ? ` (${withheld(hidden)})` : ''}.`,
    accepted.length ? `Accepted arguments${nested ? ' there' : ''}: ${accepted.join(', ')}.` : `${tool} accepts no arguments${nested ? ' there' : ''}.`,
    ...hints,
  ].join(' ');
}
const unknownKeysError = (tool, accepted, nested, previous) => iss =>
  iss.code === 'unrecognized_keys' ? unknownArgumentsMessage(tool, iss.keys, accepted, nested) : previous?.(iss);

const WRAPPERS = { optional: 'innerType', nullable: 'innerType', default: 'innerType', prefault: 'innerType', readonly: 'innerType', nonoptional: 'innerType', catch: 'innerType', array: 'element', record: 'valueType' };
// Same schema with copied metadata (description) but a changed definition.
const rebuilt = (s, def) => { const c = s.clone(def); const meta = z.globalRegistry.get(s); if (meta) z.globalRegistry.add(c, meta); return c; };
function strictDeep(s, tool, nested) {
  const def = s?._zod?.def;
  if (!def) return s;
  if (def.type === 'object') {
    const shape = def.shape, out = {};
    let changed = false;
    for (const [k, v] of Object.entries(shape)) { out[k] = strictDeep(v, tool, true); changed ||= out[k] !== v; }
    const error = unknownKeysError(tool, Object.keys(shape), nested, def.error);
    if (def.catchall === undefined) return rebuilt(s, { ...def, shape: out, catchall: z.never(), error });
    // Already strict (.strict()): same refusal, now with the same plain-words message.
    if (def.catchall?._zod?.def?.type === 'never') return rebuilt(s, { ...def, shape: out, error });
    // An object that declares an open catchall (passthrough or a value schema) stays open.
    return changed ? rebuilt(s, { ...def, shape: out }) : s;
  }
  if (def.type === 'union') {
    const options = def.options.map(o => strictDeep(o, tool, nested));
    return options.some((o, i) => o !== def.options[i]) ? rebuilt(s, { ...def, options }) : s;
  }
  const field = WRAPPERS[def.type];
  if (!field) return s;
  const inner = strictDeep(def[field], tool, def.type === 'array' || def.type === 'record' ? true : nested);
  return inner === def[field] ? s : rebuilt(s, { ...def, [field]: inner });
}
// The tool's input schema as a strict zod object. A raw shape (what every tool here registers) or a zod object is accepted.
export function strictInputSchema(tool, inputSchema) {
  const isZod = !!inputSchema?._zod;
  return strictDeep(isZod ? inputSchema : z.object(inputSchema), tool, false);
}
// Wraps server.registerTool so every tool registered afterwards gets a strict input schema. Install it before any other
// registerTool wrapper (tagServer adds requested_by to the raw shape, so it must see the shape first).
export function strictRegistration(server) {
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, cb) => register(name, config?.inputSchema === undefined ? config : { ...config, inputSchema: strictInputSchema(name, config.inputSchema) }, cb);
  return server;
}
