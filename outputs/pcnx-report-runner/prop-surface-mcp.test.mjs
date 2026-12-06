// Bug-history property tests, area SURFACE: the MCP tool surfaces (mcp-server.mjs, mcp-compact.mjs, mcp-legacy.mjs,
// mcp-common.mjs, mcp-saved-tools.mjs). In-memory MCP transport with a recording API; never the local service.
import test, {after, mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fc} from './prop.mjs';
import {legacyToolsSnapshot} from './mcp-legacy-tools.snapshot.mjs';
import {compactToolsSnapshot} from './mcp-compact-tools.snapshot.mjs';
import {arb} from './proof-surface-mcp-support.mjs';
import {mcpSurface, textOf} from './prop-surface-support.mjs';

const open = [];
after(() => Promise.all(open.map(s => s.close())));
const surfaceOf = async (toolset, respond, readFile) => { const s = await mcpSurface(toolset, (...a) => respond.current(...a), readFile); open.push(s); return s; };
const responder = {current: () => ({state: 'complete', rows: []})};
const compact = await surfaceOf('compact', responder), legacy = await surfaceOf('legacy', responder);
const errOf = r => { try { return JSON.parse(textOf(r)); } catch { return {}; } };
const JOB = '00000000-0000-4000-8000-000000000999';
const compactNames = new Set(compactToolsSnapshot.map(t => t.name));
const legacyOnly = legacyToolsSnapshot.tools.map(t => t.name).filter(n => !compactNames.has(n));
const roundTrips = x => { try { assert.deepStrictEqual(JSON.parse(JSON.stringify(x)), x); return true; } catch { return false; } };

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-153. For every status body (hold null or a random hold object without legacy tool names), pcnx_status returns that
// body unchanged in both toolsets: the parsed output deep-equals the body and a null hold stays null (not dropped).
const holdArb = fc.option(fc.record({reason: fc.constantFrom('report_review', 'sign_in'), code: fc.constantFrom('REPORT_DATE_REVIEW_REQUIRED', 'SIGN_IN_REQUIRED', 'WORKER_REVIEW_REQUIRED'),
  job_id: fc.option(fc.constant(JOB), {nil: null}), next_step: fc.string({maxLength: 20}), blocked_queued: fc.nat(9), extra: fc.jsonValue({maxDepth: 2})}, {requiredKeys: ['reason', 'code']}), {nil: null});
test('B-DOC-153 | pcnx_status passes the service body through unchanged in both toolsets, and a null hold stays null', async () => {
  await fc.assert(fc.asyncProperty(fc.record({state: fc.constantFrom('ready', 'report_review_required', 'status_unavailable'), hold: holdArb, queued: fc.nat(20)})
    .filter(b => roundTrips(b) && !legacyOnly.some(n => JSON.stringify(b).includes(n))), async body => {
    responder.current = () => body;
    for (const s of [compact, legacy]) {
      const {result, calls} = await s.call('pcnx_status', {});
      assert.deepEqual(calls.map(c => [c.url, c.body]), [['/api/status', undefined]]);
      const out = JSON.parse(textOf(result));
      assert.deepEqual(out, body);
      assert.ok(Object.hasOwn(out, 'hold'));
      if (s === compact) assert.equal(result.structuredContent, undefined);
    }
  }), {examples: [[{state: 'ready', hold: null, queued: 0}], [{state: 'report_review_required', hold: {reason: 'report_review', code: 'REPORT_DATE_REVIEW_REQUIRED', hold_since: '2026-10-21T10:00:00.000Z', job_id: JOB, report: 'census', blocked_queued: 2, next_step: 'Use pcnx_connect.'}, queued: 2}]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-154. Parameters outside the selected mode/domain were silently ignored. For pcnx_query (every domain) and pcnx_report
// (every mode), and every argument object built from the tool's own parameters with valid values: the tool makes exactly
// one request when every given key applies to the selection (and a date_field belongs to the domain); otherwise it answers
// INVALID_REQUEST and makes no request. The allowed sets are the documented ones, written out here.
const QUERY_ALLOWED = {census: ['snapshot_id', 'patid', 'site', 'status', 'level_of_care'], authorizations: ['snapshot_id', 'patid', 'site', 'status', 'level_of_care', 'end_from', 'end_to'],
  eligibility: ['snapshot_id', 'patid', 'status'], financial_eligibility: ['snapshot_id', 'patid', 'status'], medications: ['snapshot_id', 'patid', 'status', 'date_from', 'date_to', 'site', 'name', 'route', 'form_status', 'date_field'],
  plan_reviews: ['snapshot_id', 'patid', 'site', 'status', 'end_from', 'end_to'], draft_documents: ['snapshot_id', 'patid', 'site', 'status', 'end_from', 'end_to'],
  diagnoses: ['snapshot_id', 'patid', 'status', 'date_from', 'date_to', 'code', 'record_id', 'date_field']};
const QUERY_DATES = {medications: ['review_date', 'start_date', 'end_date'], diagnoses: ['diagnosis_date', 'entry_date', 'submission_date', 'resolved_date']};
const QUERY_PATH = {census: '/api/data/census', authorizations: '/api/data/authorizations', eligibility: '/api/data/eligibility', financial_eligibility: '/api/data/financial-eligibility', medications: '/api/data/medications', plan_reviews: '/api/data/plan-reviews', draft_documents: '/api/data/draft-documents', diagnoses: '/api/data/diagnoses'};
const QUERY_VALUES = {snapshot_id: fc.constant('snap-1'), patid: fc.constant('000999'), site: fc.constant('Cedar Alpha'), status: fc.constant('Active'), level_of_care: fc.constant('ASAM 1.0'),
  end_from: fc.constant('2026-10-01'), end_to: fc.constant('2026-10-31'), date_from: fc.constant('2026-10-01'), date_to: fc.constant('2026-10-31'), name: fc.constant('Synthetic A'), route: fc.constant('Oral'),
  form_status: fc.constant('Final'), code: fc.constant('F10.20'), record_id: fc.constant('R1'), date_field: fc.constantFrom(...Object.values(QUERY_DATES).flat())};
const REPORT_ALLOWED = {auto: ['max_age_minutes', 'wait_ms', 'limit', 'offset', 'fields'], refresh: ['max_age_minutes', 'priority'], live: ['wait_ms', 'limit', 'fields']};
const REPORT_VALUES = {max_age_minutes: fc.integer({min: 0, max: 1440}), wait_ms: fc.constant(0), priority: fc.constantFrom('interactive', 'backfill'), limit: fc.integer({min: 1, max: 500}), offset: fc.integer({min: 0, max: 50}), fields: fc.constant(['Patient ID'])};
const pickSome = values => fc.subarray(Object.keys(values)).chain(keys => fc.record(Object.fromEntries(keys.map(k => [k, values[k]]))));
test('B-DOC-154 | a parameter that does not apply to the selected domain or mode is rejected with INVALID_REQUEST before any request; applicable ones produce exactly one request', async () => {
  responder.current = () => ({state: 'complete', rows: []});
  await fc.assert(fc.asyncProperty(fc.constantFrom(...Object.keys(QUERY_ALLOWED)), pickSome(QUERY_VALUES), async (domain, extra) => {
    const {result, calls} = await compact.call('pcnx_query', {domain, ...extra});
    const ok = Object.keys(extra).every(k => QUERY_ALLOWED[domain].includes(k)) && (extra.date_field === undefined || QUERY_DATES[domain]?.includes(extra.date_field));
    if (!ok) { assert.equal(result.isError, true); assert.equal(errOf(result).code, 'INVALID_REQUEST'); assert.match(errOf(result).message, new RegExp(`does not apply to domain "${domain}"|date_field must be one of: ${(QUERY_DATES[domain] ?? []).join(', ')}`)); assert.equal(calls.length, 0); return; }
    assert.notEqual(result.isError, true, textOf(result));
    assert.deepEqual(calls.map(c => c.url), [QUERY_PATH[domain]]);
    assert.deepEqual(calls[0].body, {...extra, limit: 25, offset: 0});
  }), {examples: [['census', {end_from: '2026-10-01'}], ['medications', {date_field: 'diagnosis_date'}], ['census', {}]]});
  await fc.assert(fc.asyncProperty(fc.constantFrom(undefined, 'auto', 'refresh', 'live'), pickSome(REPORT_VALUES), async (mode, extra) => {
    const {result, calls} = await compact.call('pcnx_report', {...(mode ? {mode} : {}), report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', ...extra});
    const ok = Object.keys(extra).every(k => REPORT_ALLOWED[mode ?? 'auto'].includes(k));
    if (!ok) { assert.equal(result.isError, true); assert.equal(errOf(result).code, 'INVALID_REQUEST'); assert.match(errOf(result).message, new RegExp(`does not apply to mode "${mode ?? 'auto'}"`)); assert.equal(calls.length, 0); return; }
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, {auto: '/api/data/fetch', refresh: '/api/data/refresh', live: '/api/data/live'}[mode ?? 'auto']);
  }), {examples: [['live', {offset: 3}], ['refresh', {wait_ms: 0}], ['auto', {priority: 'backfill'}]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-155. For every parts array over {profile, documents, loc} (length 0-6, with repeats), live or saved: the call is
// accepted iff the array has no repeats and length 1 or 3; accepted calls make one request with the matching action
// (profile -> profile, documents -> index, loc -> loc, all three -> chart), live to /api/patient/documents and saved
// (snapshot_id) to /api/patient/documents/read as expected_action. Rejected calls make no request.
const ACTION = {profile: 'profile', documents: 'index', loc: 'loc'};
test('B-DOC-155 | pcnx_patient_chart accepts exactly one part or all three distinct parts, and maps them to the matching live or saved action', async () => {
  responder.current = () => ({state: 'queued', id: JOB});
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('profile', 'documents', 'loc'), {maxLength: 6}), fc.boolean(), async (parts, saved) => {
    const {result, calls} = await compact.call('pcnx_patient_chart', {parts, ...(saved ? {snapshot_id: JOB} : {patid: '000999'})});
    const ok = new Set(parts).size === parts.length && (parts.length === 1 || parts.length === 3);
    if (!ok) {
      assert.equal(result.isError, true, JSON.stringify(parts)); assert.equal(calls.length, 0);
      if (parts.length >= 1 && parts.length <= 3) { assert.equal(errOf(result).code, 'INVALID_REQUEST'); assert.match(errOf(result).message, new Set(parts).size !== parts.length ? /must not repeat/ : /Choose one part, or all three parts together/); }
      return;
    }
    assert.notEqual(result.isError, true, textOf(result));
    const action = parts.length === 1 ? ACTION[parts[0]] : 'chart';
    assert.equal(calls.length, 1);
    if (saved) { assert.equal(calls[0].url, '/api/patient/documents/read'); assert.equal(calls[0].body.expected_action, action); }
    else { assert.equal(calls[0].url, '/api/patient/documents'); assert.equal(calls[0].body.action, action); assert.equal(calls[0].body.patid, '000999'); }
  }), {examples: [[['profile', 'loc'], false], [['loc', 'loc', 'loc'], false], [['documents', 'loc', 'profile'], true], [['documents'], false], [['profile', 'profile'], false], [['documents', 'documents', 'documents'], false], [['profile', 'profile', 'loc'], false], [['loc', 'loc'], false], [['loc', 'profile', 'documents'], false], [['profile', 'documents'], false], [['documents', 'loc'], false]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-156. Long waits were split into 8-second chunks. A simulated service holds each job read for its wait_ms (or until
// the job completes, or until an early return after e ms); the clock is mocked. For every wait w in 0..50000, completion
// time c and early-return bound e: pcnx_job sends the whole wait in one request when the service holds it (and otherwise
// re-reads the SAME job page only), each request's client timeout exceeds its wait_ms, the call ends when the job leaves
// queued/running or the wait is used up, and the total wait never exceeds w. pcnx_report follows its pending job the same
// way and never posts a second export.
function jobService(c, e) {
  const start = Date.now();
  const hold = w => { const t = Date.now() - start, h = Math.min(w, e); if (t + h >= c) { mock.timers.tick(Math.max(0, c - t)); return {id: JOB, state: 'complete', rows: [], records: 0}; } mock.timers.tick(h); return {id: JOB, state: 'running'}; };
  return (url, body) => {
    if (url === '/api/data/fetch' || url === '/api/data/live') return hold(body.wait_ms);
    const m = /^\/api\/jobs\/([0-9a-f-]{36})(\/data)?\?(.*)$/.exec(url);
    assert.ok(m, `unexpected request ${url}`);
    return hold(Number(new URLSearchParams(m[3]).get('wait_ms')));
  };
}
test('B-DOC-156 | waits are one request of up to 50 s with a client timeout above it; follow-ups re-read the same job page, never re-export, and never exceed the wait', async () => {
  mock.timers.enable({apis: ['Date']});
  try {
    await fc.assert(fc.asyncProperty(fc.integer({min: 0, max: 50000}), fc.integer({min: 0, max: 120000}), fc.oneof(fc.constant(Infinity), fc.integer({min: 1000, max: 50000})), fc.boolean(), async (w, c, e, rows) => {
      const t0 = Date.now();
      responder.current = jobService(c, e);
      const {result, calls} = await compact.call('pcnx_job', {job_id: JOB, wait_ms: w, ...(rows ? {output: 'rows', limit: 7, offset: 2} : {})});
      const elapsed = Date.now() - t0;
      assert.notEqual(result.isError, true, textOf(result));
      if (e === Infinity) assert.equal(calls.length, 1, 'one request when the service holds the whole wait');
      assert.ok(calls.length <= 1 + Math.ceil(w / Math.min(e, 50000)));
      for (const k of calls) {
        const [p, qs] = k.url.split('?'), q = new URLSearchParams(qs);
        assert.equal(p, rows ? `/api/jobs/${JOB}/data` : `/api/jobs/${JOB}`);
        if (rows) { assert.equal(q.get('limit'), '7'); assert.equal(q.get('offset'), '2'); }
        assert.ok(Number(q.get('wait_ms')) <= 50000 && k.opts.timeout > Number(q.get('wait_ms')));
      }
      assert.equal(Number(new URLSearchParams(calls[0].url.split('?')[1]).get('wait_ms')), w);
      assert.ok(elapsed <= w, `waited ${elapsed} > ${w}`);
      assert.equal(JSON.parse(textOf(result)).state, c <= w ? 'complete' : 'running');
      assert.equal(elapsed, Math.min(c, w));
    }), {examples: [[50000, 30000, Infinity, false], [20000, 60000, Infinity, true], [16000, 100000, 8000, false]]});
    await fc.assert(fc.asyncProperty(fc.option(fc.integer({min: 0, max: 50000}), {nil: undefined}), fc.integer({min: 0, max: 120000}), fc.oneof(fc.constant(Infinity), fc.integer({min: 1000, max: 50000})), fc.constantFrom('auto', 'live'), async (w, c, e, mode) => {
      const t0 = Date.now();
      responder.current = jobService(c, e);
      const {result, calls} = await compact.call('pcnx_report', {mode, report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', ...(w !== undefined ? {wait_ms: w} : {})});
      const wait = w ?? 8000;
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(calls[0].url, mode === 'live' ? '/api/data/live' : '/api/data/fetch');
      assert.equal(calls[0].body.wait_ms, wait); assert.ok(calls[0].opts.timeout > wait);
      for (const k of calls.slice(1)) { assert.equal(k.body, undefined, 'a follow-up posted again'); assert.match(k.url, new RegExp(`^/api/jobs/${JOB}/data\\?`)); assert.ok(k.opts.timeout > Number(new URLSearchParams(k.url.split('?')[1]).get('wait_ms'))); }
      if (e === Infinity) assert.equal(calls.length, 1);
      assert.ok(Date.now() - t0 <= wait);
    }), {examples: [[undefined, 30000, 3000, 'auto']]});
  } finally { mock.timers.reset(); }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-157. Compact responses leaked legacy tool names and repeated content. For every service response (legacy names
// planted in prose, in nested next_query/tool references and in arrays) and every service error carrying legacy names: the
// compact output has one text copy and no structuredContent, contains no legacy-only tool name, rewrites the one re-issuable
// reference (pcnx_patient_snapshots -> pcnx_snapshots) keeping its arguments, replaces other legacy references by a note,
// and keeps the error code.
const prose = fc.array(fc.oneof(fc.constantFrom(...legacyOnly), fc.constantFrom(' ', 'use ', ', then ', '(', ')', '.', 'pcnx_status'), fc.string({unit: fc.constantFrom('a', 'b', ' ', '_'), maxLength: 4})), {maxLength: 6}).map(p => p.join(''));
const toolRef = fc.record({tool: fc.constantFrom(...legacyOnly), arguments: fc.record({patid: fc.constant('000999'), limit: fc.nat(50)}, {requiredKeys: []})});
const response = fc.letrec(tie => ({
  node: fc.oneof({depthSize: 'small', withCrossShrink: true}, prose, fc.integer(), fc.constant(null), toolRef, fc.array(tie('node'), {maxLength: 3}), fc.dictionary(fc.constantFrom('message', 'next_query', 'rows', 'note', 'tool_hint', 'items'), tie('node'), {maxKeys: 3})),
})).node.map(n => ({state: 'complete', body: n}));
const legacyWord = new RegExp(`\\b(${legacyOnly.join('|')})\\b`);
test('B-DOC-157 | compact responses carry one JSON copy, never name a legacy-only tool, rewrite re-issuable references and keep error codes', async () => {
  assert.ok(legacyOnly.length >= 10, legacyOnly.join());
  await fc.assert(fc.asyncProperty(response, fc.boolean(), prose, async (data, fail, message) => {
    responder.current = () => { if (fail) throw Object.assign(new Error(message || 'x'), {code: 'SOURCE_CHANGED'}); return data; };
    const {result} = await compact.call('pcnx_status', {});
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.content.filter(c => c.type === 'text').length, 1);
    const text = textOf(result);
    // Since DEFECT-SURFACE-06 (Dec 3 2026) saved data (the values under rows, entries and items) is returned unchanged, so the
    // "no legacy name" check applies to everything outside those containers, and the containers must equal the input.
    const SAVED = ['rows', 'entries', 'items'];
    const withoutSaved = v => Array.isArray(v) ? v.map(withoutSaved) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !SAVED.includes(k)).map(([k, x]) => [k, withoutSaved(x)])) : v;
    if (fail) { assert.ok(!legacyWord.test(text), `legacy name left in ${text}`); assert.equal(result.isError, true); assert.equal(errOf(result).code, 'SOURCE_CHANGED'); return; }
    assert.ok(!legacyWord.test(JSON.stringify(withoutSaved(JSON.parse(text)))), `legacy name left in ${text}`);
    // Every reference object became either the compact name with the same arguments or a note; saved data is unchanged.
    const walk = (a, b) => {
      if (a && typeof a === 'object' && !Array.isArray(a) && typeof a.tool === 'string' && legacyOnly.includes(a.tool)) {
        if (a.tool === 'pcnx_patient_snapshots') { assert.equal(b.tool, 'pcnx_snapshots'); assert.deepEqual(b.arguments, JSON.parse(JSON.stringify(a.arguments))); }
        else assert.deepEqual(Object.keys(b), ['note']);
        return;
      }
      if (Array.isArray(a)) a.forEach((x, i) => walk(x, b[i]));
      else if (a && typeof a === 'object') for (const k of Object.keys(a)) { if (SAVED.includes(k)) assert.deepEqual(b[k], JSON.parse(JSON.stringify(a[k])), k); else walk(a[k], b[k]); }
    };
    walk(data, JSON.parse(text));
  }), {examples: [[{state: 'complete', body: {next_query: {tool: 'pcnx_patient_snapshots', arguments: {patid: '000999'}}}}, false, ''], [{state: 'complete', body: 'use pcnx_census then pcnx_fetch'}, true, 'see pcnx_refresh']]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-158 (MCP half). An automation client could claim to be a person. For every pcnx_connect argument object, in both
// toolsets, including an attended field of any type: the forwarded body never contains attended. (The HTTP half, attended
// honoured only with same-origin browser headers, stays with auto-reconnect-routing.test.mjs.)
test('B-DOC-158 | pcnx_connect never forwards an attended claim from an MCP client, whatever its type, in either toolset', async () => {
  responder.current = () => ({state: 'ready'});
  await fc.assert(fc.asyncProperty(fc.record({attended: fc.oneof(fc.boolean(), fc.constant('true'), fc.integer(), fc.constant(null), fc.jsonValue({maxDepth: 1})), billing_recovery: fc.constantFrom('catalog_only_after_review', 'enable')}, {requiredKeys: ['attended']}), async args => {
    for (const s of [compact, legacy]) {
      const {calls} = await s.call('pcnx_connect', args);
      for (const k of calls) assert.ok(k.body === undefined || !Object.hasOwn(k.body, 'attended'), `${k.url} ${JSON.stringify(k.body)}`);
    }
    for (const s of [compact, legacy]) assert.equal(Object.hasOwn(s.tools.find(t => t.name === 'pcnx_connect').inputSchema.properties ?? {}, 'attended'), false);
  }), {examples: [[{attended: true}]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-159. Document detail returned up to three inline images by default. For every saved rendered preview with k images
// and every max_images m: the call returns min(k, m) images when m is 1-3 and min(k, 1) when m is absent; any other m is
// rejected with no request; each returned image is the hash-checked file of the matching row.
test('B-DOC-159 | document detail returns one inline image by default and at most max_images (1-3) on request', async () => {
  const bytes = i => Buffer.from(`synthetic png ${i}`);
  const files = new Map(Array.from({length: 8}, (_, i) => [`img${i}.png`, bytes(i)]));
  const det = await surfaceOf('compact', responder, async f => files.get(f));
  await fc.assert(fc.asyncProperty(fc.integer({min: 0, max: 8}), fc.option(fc.oneof(fc.integer({min: 1, max: 3}), fc.constantFrom(0, 4, 1.5, -1)), {nil: undefined}), async (k, m) => {
    responder.current = (url, body) => ({record_unit: 'rendered preview images', rows: Array.from({length: k}, (_, i) => ({source_file: `img${i}.png`, sha256: createHash('sha256').update(bytes(i)).digest('hex')})).slice(0, body.limit ?? 25)});
    const {result, calls} = await det.call('pcnx_document_detail', {snapshot_id: JOB, ...(m !== undefined ? {max_images: m} : {})});
    if (m !== undefined && !(Number.isInteger(m) && m >= 1 && m <= 3)) { assert.equal(result.isError, true); assert.equal(calls.length, 0); return; }
    assert.notEqual(result.isError, true, textOf(result));
    const images = result.content.filter(c => c.type === 'image');
    assert.equal(images.length, Math.min(k, m ?? 1));
    images.forEach((img, i) => assert.equal(img.data, bytes(i).toString('base64')));
  }), {examples: [[3, undefined], [5, 3]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-160 (MCP half). The saved-data tools must only reach read-only routes. For every schema-valid argument object:
// pcnx_changes, pcnx_worklist and pcnx_match each make exactly one request, to their documented saved-data route (which is
// on the client's read-only allowlist), with the arguments unchanged except the documented paging default (limit 25).
// (The HTTP half, answered from the store without queueing, is in prop-surface-http.test.mjs.)
const SAVED = {pcnx_changes: ['/api/data/changes-since', 120000], pcnx_worklist: ['/api/data/worklist', 60000], pcnx_match: ['/api/patient/match', 60000]};
test('B-DOC-160 | the three saved-data tools make one request each, to their read-only saved-data route, with only the documented paging default added', async () => {
  responder.current = () => ({state: 'available', items: []});
  const clientSrc = readFileSync(new URL('./client.mjs', import.meta.url), 'utf8');
  for (const [name, [url, timeout]] of Object.entries(SAVED)) {
    assert.ok(clientSrc.includes(`'${url}'`), `${url} not on the read-only allowlist`);
    const schema = compact.tools.find(t => t.name === name).inputSchema;
    await fc.assert(fc.asyncProperty(arb(schema), async args => {
      const {result, calls} = await compact.call(name, args);
      assert.notEqual(result.isError, true, `${name} ${textOf(result)}`);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, url); assert.equal(calls[0].opts.timeout, timeout);
      assert.deepEqual(calls[0].body, JSON.parse(JSON.stringify(name === 'pcnx_match' ? args : {...args, limit: args.limit ?? 25})));
    }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 60)});
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-246 (MCP half). The version was hard-coded in places. Both toolsets report the version in package.json, read at
// run time. (The HTTP half, /api/health and /api/status, is in prop-surface-http.test.mjs.) Not a random property: the
// domain is the one package.json in the checkout.
test('B-DOC-246 | the MCP server reports the package.json version in both toolsets', () => {
  const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  for (const s of [compact, legacy]) assert.deepEqual(s.client.getServerVersion(), {name: 'divine-pcnx', version});
});
