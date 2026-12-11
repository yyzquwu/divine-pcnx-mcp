import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './mcp-server.mjs';
import { createClient } from './client.mjs';
import { validateDocuments } from './documents.mjs';

const UUID = '11111111-1111-4111-8111-111111111111';
const JOB = '22222222-2222-4222-8222-222222222222';
const JOB2 = '33333333-3333-4333-8333-333333333333';

// Mock HTTP layer: records each call (url, body, timeout) and answers from a handler.
function fakeApi(handler = () => ({ ok: true })) {
  const calls = [];
  const api = async (url, body, opts) => {
    calls.push({ url, body, timeout: opts?.timeout });
    return handler(url, body, opts, calls);
  };
  api.calls = calls;
  return api;
}

async function connect(api, { readFile } = {}) {
  const server = buildServer({ api, readFile: readFile ?? (async () => Buffer.alloc(0)), toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'mapping-test', version: '1' });
  await client.connect(ct);
  return { client, close: () => client.close() };
}

// Returns the parsed JSON payload; fails the test on an MCP-level error result.
async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
  return JSON.parse(r.content[0].text);
}

test('compact JSON keeps exact bytes and does not mutate backend responses', async t => {
  function freeze(value) {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  }
  const saved = [{ notes: 'pcnx_fetch', tool: 'pcnx_census' }];
  const unchanged = {
    records: [null, { state: 'ready', count: 2 }],
    rows: saved, entries: saved, items: saved,
  };
  const input = {
    ...unchanged,
    records: [null, unchanged.records[1], 'Use pcnx_fetch.', {
      ['__proto__']: 'pcnx_jobs',
      next_query: { arguments: { patid: '123' }, tool: 'pcnx_patient_snapshots' },
      example_query: { tool: 'pcnx_census' },
    }],
  };
  const expected = {
    ...unchanged,
    records: [null, unchanged.records[1], 'Use pcnx_report (mode auto).', {
      ['__proto__']: 'pcnx_job (job_ids)',
      next_query: { tool: 'pcnx_snapshots', arguments: { patid: '123' } },
      example_query: { note: 'No compact continuation for this result; use the compact tool list.' },
    }],
  };
  const before = JSON.stringify(input);
  freeze(input);
  freeze(unchanged);
  let response = unchanged;
  const { client, close } = await connect(fakeApi(() => response));
  t.after(close);
  for (const [backend, output] of [[unchanged, unchanged], [input, expected], [input, expected]]) {
    response = backend;
    const result = await client.callTool({ name: 'pcnx_status', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(output) }]);
  }
  assert.equal(JSON.stringify(input), before);
});

test('billing auth probe queues only the empty metadata request',async()=>{
  const api=fakeApi(()=>({id:JOB,state:'queued'})),{client,close}=await connect(api);
  try{const out=await call(client,'pcnx_billing_auth_probe');assert.equal(out.id,JOB);assert.deepEqual(api.calls.map(c=>[c.url,c.body]),[['/api/reports/billing-auth-probe',{}]]);}finally{await close();}
});
test('billing auth probe is a compact metadata tool with a bounded description',async()=>{const {client,close}=await connect(fakeApi());try{const list=await client.listTools(),probe=list.tools.filter(t=>t.name==='pcnx_billing_auth_probe');assert.equal(probe.length,1);assert.equal(probe[0].annotations.readOnlyHint,false);const {requested_by,...props}=probe[0].inputSchema.properties;assert.deepEqual(props,{diagnose_netsmart_host:{type:'boolean'},diagnose_auth_surface:{type:'boolean'}});assert.equal(requested_by.type,'string');/* 0.18.45 caller label */assert.ok(probe[0].description.length<=300);}finally{await close();}});
test('billing hostname diagnostic requires an explicit boolean and forwards it only to auth probe',async()=>{
  const api=fakeApi(()=>({id:JOB,state:'queued'})),{client,close}=await connect(api);
  try{
    for(const value of [true,false])await call(client,'pcnx_billing_auth_probe',{diagnose_netsmart_host:value});
    for(const value of ['true',1,null])await callError(client,'pcnx_billing_auth_probe',{diagnose_netsmart_host:value});
    assert.deepEqual(api.calls.map(c=>[c.url,c.body]),[true,false].map(v=>['/api/reports/billing-auth-probe',{diagnose_netsmart_host:v}]));
  }finally{await close();}
});
// Handler errors are JSON {code,message}; SDK input-validation errors are plain text.
async function callError(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  assert.equal(r.isError, true, `${name} should fail`);
  try { return JSON.parse(r.content[0].text); } catch { return { code: 'SDK_VALIDATION', message: r.content[0].text }; }
}

const rowsOf = n => Array.from({ length: n }, (_, i) => ({ PATID: String(i).padStart(3, '0'), Name: `n${i}`, Site: 'S' }));

test('pcnx_report auto posts to fetch with 25-row default, 8s wait and 18s client timeout', async () => {
  const api = fakeApi(() => ({ state: 'complete', rows: rowsOf(2), read_mode: 'bounded_refresh', reused: false }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_report', { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02' });
    assert.equal(api.calls.length, 1);
    assert.equal(api.calls[0].url, '/api/data/fetch');
    assert.deepEqual(api.calls[0].body, { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02', programs: ['ALL'], max_age_minutes: 60, wait_ms: 8000, limit: 25, offset: 0 });
    assert.equal(api.calls[0].timeout, 18000);
    assert.equal(out.rows.length, 2);
  } finally { await close(); }
});

test('pcnx_report refresh queues only and maps priority, age and date basis', async () => {
  const api = fakeApi(() => ({ id: JOB, state: 'queued' }));
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_report', { mode: 'refresh', report: 'diagnosis-history', start_date: '2026-07-01', end_date: '2026-09-30', date_basis: 'diagnosis-date', priority: 'backfill', max_age_minutes: 0 });
    assert.equal(api.calls[0].url, '/api/data/refresh');
    assert.deepEqual(api.calls[0].body, { report: 'diagnosis-history', start_date: '2026-07-01', end_date: '2026-09-30', programs: ['ALL'], date_basis: 'diagnosis-date', max_age_minutes: 0, priority: 'backfill' });
    assert.equal(api.calls.length, 1);
  } finally { await close(); }
});

test('pcnx_report live posts to live without offset and never sends max_age', async () => {
  const api = fakeApi(() => ({ id: JOB, state: 'complete', rows: rowsOf(1), read_mode: 'new_export', live_refresh_performed: true }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_report', { mode: 'live', report: 'census', start_date: '2026-10-01', end_date: '2026-10-02', wait_ms: 500, limit: 10 });
    assert.equal(api.calls[0].url, '/api/data/live');
    assert.deepEqual(api.calls[0].body, { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02', programs: ['ALL'], wait_ms: 500, limit: 10 });
    assert.equal(out.read_mode, 'new_export');
    const err = await callError(client, 'pcnx_report', { mode: 'live', report: 'census', start_date: '2026-10-01', end_date: '2026-10-02', max_age_minutes: 60 });
    assert.equal(err.code, 'INVALID_REQUEST');
    assert.match(err.message, /"max_age_minutes" does not apply to mode "live"/);
  } finally { await close(); }
});

test('pcnx_report rejects parameters that do not apply to the selected mode', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    const base = { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02' };
    assert.match((await callError(client, 'pcnx_report', { ...base, priority: 'interactive' })).message, /"priority" does not apply to mode "auto"/);
    assert.match((await callError(client, 'pcnx_report', { ...base, mode: 'refresh', limit: 5 })).message, /"limit" does not apply to mode "refresh"/);
    assert.equal(api.calls.length, 0);
  } finally { await close(); }
});

test('pcnx_report follows a pending job with bounded reads of the same job page', async () => {
  const api = fakeApi((url, body, opts, calls) => calls.length === 1
    ? { id: JOB, state: 'queued', read_mode: 'bounded_refresh', reused: false }
    : { id: JOB, state: 'complete', rows: rowsOf(3), read_mode: 'pinned_job_result', records: 3 });
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_report', { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02', wait_ms: 1000, limit: 3, offset: 0, fields: ['PATID'] });
    assert.equal(api.calls.length, 2);
    assert.match(api.calls[1].url, new RegExp(`^/api/jobs/${JOB}/data\\?wait_ms=\\d+&limit=3&offset=0$`));
    assert.ok(Number(api.calls[1].url.match(/wait_ms=(\d+)/)[1]) <= 1000);
    assert.equal(api.calls[1].timeout, Number(api.calls[1].url.match(/wait_ms=(\d+)/)[1]) + 10000);
    assert.equal(out.read_mode, 'bounded_refresh');
    assert.equal(out.live_refresh_performed, true);
    assert.deepEqual(out.rows[0], { PATID: '000' });
  } finally { await close(); }
});

test('pcnx_report fields projection reports unknown fields instead of silently empty rows', async () => {
  const api = fakeApi(() => ({ state: 'complete', rows: rowsOf(2), read_mode: 'bounded_refresh', reused: true }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_report', { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02', fields: ['PATID', 'Missing'] });
    assert.deepEqual(out.rows, [{ PATID: '000' }, { PATID: '001' }]);
    assert.deepEqual(out.fields_not_found, ['Missing']);
  } finally { await close(); }
});

test('pcnx_job reads status, rows and file references from one tool with the right endpoints', async () => {
  const api = fakeApi((url) => url.endsWith('/export') ? { name: 'census.csv', sha256: 'abc' } : { id: JOB, state: 'complete', rows: rowsOf(2) });
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_job', { job_id: JOB });
    assert.equal(api.calls[0].url, `/api/jobs/${JOB}?wait_ms=0`);
    assert.equal(api.calls[0].timeout, 10000);

    await call(client, 'pcnx_job', { job_id: JOB, output: 'rows', offset: 50, fields: ['Name'] });
    assert.equal(api.calls[1].url, `/api/jobs/${JOB}/data?wait_ms=0&limit=25&offset=50`);

    const file = await call(client, 'pcnx_job', { job_id: JOB, output: 'file' });
    assert.equal(api.calls[2].url, `/api/jobs/${JOB}/export`);
    assert.equal(file.name, 'census.csv');

    await call(client, 'pcnx_job', { job_ids: [JOB, JOB2] });
    assert.deepEqual(api.calls[3], { url: '/api/jobs/read', body: { ids: [JOB, JOB2] }, timeout: undefined });
  } finally { await close(); }
});

test('pcnx_job rejects ambiguous selectors and paging without rows', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    assert.match((await callError(client, 'pcnx_job', {})).message, /exactly one of job_id or job_ids/);
    assert.match((await callError(client, 'pcnx_job', { job_id: JOB, job_ids: [JOB] })).message, /exactly one/);
    assert.match((await callError(client, 'pcnx_job', { job_id: JOB, limit: 5 })).message, /"limit" does not apply to job status/);
    assert.match((await callError(client, 'pcnx_job', { job_ids: [JOB], wait_ms: 100 })).message, /"wait_ms" does not apply to job_ids/);
    assert.match((await callError(client, 'pcnx_job', { job_id: JOB, output: 'file', wait_ms: 100 })).message, /"wait_ms" does not apply to output "file"/);
    assert.equal(api.calls.length, 0);
  } finally { await close(); }
});

test('pcnx_job sends a long wait as one request of up to 50 s, with its own client timeout', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const api = fakeApi(async (url) => {
    // Simulated server: the wait consumes its wait_ms of (fake) time while the job stays running.
    const ms = Number(new URL(url, 'http://x').searchParams.get('wait_ms'));
    t.mock.timers.tick(ms);
    return { id: JOB, state: 'running' };
  });
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_job', { job_id: JOB, wait_ms: 20000 });
    assert.equal(out.state, 'running');
    const waits = api.calls.map(c => Number(new URL(c.url, 'http://x').searchParams.get('wait_ms')));
    assert.deepEqual(waits, [20000]);
    assert.equal(api.calls[0].timeout, 30000);
    const big = await call(client, 'pcnx_job', { job_id: JOB, wait_ms: 50000 });
    assert.equal(big.state, 'running');
    assert.equal(api.calls[1].timeout, 60000);
    assert.match(api.calls[1].url, /wait_ms=50000/);
  } finally { await close(); t.mock.timers.reset(); }
});

test('pcnx_job waits return as soon as the job leaves queued/running', async () => {
  const api = fakeApi((url, body, opts, calls) => calls.length < 2 ? { id: JOB, state: 'running' } : { id: JOB, state: 'complete' });
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_job', { job_id: JOB, wait_ms: 30000 });
    assert.equal(out.state, 'complete');
    assert.equal(api.calls.length, 2);
  } finally { await close(); }
});

test('pcnx_source_set posts to source-set, and readiness routes to readiness with a 10-request limit', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    const requests = [{ report: 'census', start_date: '2026-10-01', end_date: '2026-10-31' }];
    await call(client, 'pcnx_source_set', { requests });
    assert.equal(api.calls[0].url, '/api/data/source-set');
    assert.deepEqual(api.calls[0].body, { requests: [{ ...requests[0], programs: ['ALL'] }], max_age_minutes: 60 });

    await call(client, 'pcnx_source_set', { requests, readiness: true, max_age_minutes: 5 });
    assert.equal(api.calls[1].url, '/api/data/readiness');
    assert.equal(api.calls[1].body.max_age_minutes, 5);

    const eleven = Array.from({ length: 11 }, () => requests[0]);
    assert.match((await callError(client, 'pcnx_source_set', { requests: eleven, readiness: true })).message, /1–10 requests/);
    await call(client, 'pcnx_source_set', { requests: eleven });
    assert.equal(api.calls[2].url, '/api/data/source-set');
  } finally { await close(); }
});

test('pcnx_query routes each domain to its endpoint with only that domain\'s parameters', async () => {
  const api = fakeApi(() => ({ rows: rowsOf(1) }));
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_query', { domain: 'census', patid: '007', site: 'Main', level_of_care: 'ASAM 3' });
    assert.equal(api.calls[0].url, '/api/data/census');
    assert.deepEqual(api.calls[0].body, { patid: '007', site: 'Main', level_of_care: 'ASAM 3', limit: 25, offset: 0 });

    await call(client, 'pcnx_query', { domain: 'authorizations', end_from: '2026-10-01', end_to: '2026-10-31', limit: 5, offset: 10 });
    assert.equal(api.calls[1].url, '/api/data/authorizations');
    assert.deepEqual(api.calls[1].body, { end_from: '2026-10-01', end_to: '2026-10-31', limit: 5, offset: 10 });

    await call(client, 'pcnx_query', { domain: 'eligibility', snapshot_id: 'snap-1', status: 'Posted' });
    assert.equal(api.calls[2].url, '/api/data/eligibility');

    await call(client, 'pcnx_query', { domain: 'financial_eligibility', patid: '7' });
    assert.equal(api.calls[3].url, '/api/data/financial-eligibility');

    await call(client, 'pcnx_query', { domain: 'medications', name: 'Sertraline', date_field: 'review_date', date_from: '2026-01-01' });
    assert.equal(api.calls[4].url, '/api/data/medications');
    assert.deepEqual(api.calls[4].body, { name: 'Sertraline', date_field: 'review_date', date_from: '2026-01-01', limit: 25, offset: 0 });

    await call(client, 'pcnx_query', { domain: 'diagnoses', code: 'F32.1', record_id: 'r1', date_field: 'resolved_date' });
    assert.equal(api.calls[5].url, '/api/data/diagnoses');
    assert.deepEqual(api.calls[5].body, { code: 'F32.1', record_id: 'r1', date_field: 'resolved_date', limit: 25, offset: 0 });
  } finally { await close(); }
});

test('pcnx_query rejects a parameter the domain does not use and a date_field from another domain', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    assert.match((await callError(client, 'pcnx_query', { domain: 'eligibility', site: 'Main' })).message, /"site" does not apply to domain "eligibility"/);
    assert.match((await callError(client, 'pcnx_query', { domain: 'census', end_from: '2026-10-01' })).message, /"end_from" does not apply/);
    assert.match((await callError(client, 'pcnx_query', { domain: 'medications', date_field: 'resolved_date' })).message, /date_field must be one of: review_date/);
    assert.equal(api.calls.length, 0);
  } finally { await close(); }
});

test('pcnx_query fields projects rows for CSV-derived domains', async () => {
  const api = fakeApi(() => ({ rows: rowsOf(2) }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_query', { domain: 'census', fields: ['Name'] });
    assert.deepEqual(out.rows, [{ Name: 'n0' }, { Name: 'n1' }]);
  } finally { await close(); }
});

test('pcnx_snapshots lists saved snapshots without patient fields and absorbs patient snapshot discovery', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_snapshots', {});
    assert.deepEqual(api.calls[0], { url: '/api/data/snapshots', body: undefined, timeout: undefined });

    await call(client, 'pcnx_snapshots', { patid: '0042', actions: ['profile', 'loc'], snapshots_per_action: 2, compact: true, max_age_minutes: 30 });
    assert.equal(api.calls[1].url, '/api/patient/snapshots');
    assert.deepEqual(api.calls[1].body, { patid: '0042', actions: ['profile', 'loc'], snapshots_per_action: 2, compact: true, max_age_minutes: 30 });
  } finally { await close(); }
});

test('pcnx_patient_search performs live lookups and pages saved searches', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_patient_search', { query: 'Smith, Jo' });
    assert.deepEqual(api.calls[0], { url: '/api/patient/documents', body: { action: 'lookup', query: 'Smith, Jo' }, timeout: undefined });
    await call(client, 'pcnx_patient_search', { snapshot_id: UUID, limit: 5 });
    assert.equal(api.calls[1].url, '/api/patient/documents/read');
    assert.deepEqual(api.calls[1].body, { snapshot_id: UUID, limit: 5, offset: 0, expected_action: 'lookup' });
    assert.match((await callError(client, 'pcnx_patient_search', { snapshot_id: UUID, query: 'x' })).message, /snapshot_id alone/);
  } finally { await close(); }
});

test('pcnx_patient_chart maps parts to the matching live and saved actions', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_patient_chart', { patid: '0042', parts: ['profile'], name: 'Doe, Ann', max_age_minutes: 60 });
    assert.deepEqual(api.calls[0].body, { action: 'profile', patid: '0042', query: 'Doe, Ann', max_age_minutes: 60 });

    assert.match((await callError(client, 'pcnx_patient_chart', { patid: '0042', parts: ['documents'], category: 'ROI' })).message, /Metadata filters require a saved index snapshot_id/);
    assert.equal(api.calls.length, 1, 'a live category filter is rejected before any request');

    await call(client, 'pcnx_patient_chart', { patid: '0042', parts: ['loc'], episode: 'E-9' });
    assert.deepEqual(api.calls[1].body, { action: 'loc', patid: '0042', episode: 'E-9' });

    await call(client, 'pcnx_patient_chart', { patid: '0042' });
    assert.deepEqual(api.calls[2].body, { action: 'chart', patid: '0042' });

    await call(client, 'pcnx_patient_chart', { patid: '0042', parts: ['profile', 'documents', 'loc'], loc_episode: 'E-2' });
    assert.deepEqual(api.calls[3].body, { action: 'chart', patid: '0042', loc_episode: 'E-2' });
  } finally { await close(); }
});

test('pcnx_patient_chart accepts exactly one part or all three, and rejects every two-part pair', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    const single = { profile: 'profile', documents: 'index', loc: 'loc' };
    for (const [part, action] of Object.entries(single)) {
      await call(client, 'pcnx_patient_chart', { patid: '0042', parts: [part] });
      assert.equal(api.calls.at(-1).body.action, action, part);
    }
    await call(client, 'pcnx_patient_chart', { patid: '0042', parts: ['loc', 'profile', 'documents'] });
    assert.equal(api.calls.at(-1).body.action, 'chart');
    await call(client, 'pcnx_patient_chart', { patid: '0042' });
    assert.equal(api.calls.at(-1).body.action, 'chart');
    assert.equal(api.calls.length, 5);

    const before = api.calls.length;
    const pairs = [['profile', 'documents'], ['profile', 'loc'], ['documents', 'loc']];
    for (const pair of pairs) {
      for (const args of [{ parts: pair }, { parts: [...pair].reverse() }, { parts: pair, snapshot_id: UUID }]) {
        const err = await callError(client, 'pcnx_patient_chart', { patid: '0042', ...args });
        assert.equal(err.code, 'INVALID_REQUEST', JSON.stringify(args));
        assert.equal(err.message, 'Choose one part, or all three parts together.', JSON.stringify(args));
      }
    }
    assert.equal(api.calls.length, before, 'two-part subsets never reach the backend');
  } finally { await close(); }
});

test('pcnx_patient_chart rejects repeated parts, including all-duplicate lists', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    for (const parts of [['profile', 'profile'], ['documents', 'documents', 'documents'], ['profile', 'profile', 'loc'], ['loc', 'loc']]) {
      const err = await callError(client, 'pcnx_patient_chart', { patid: '0042', parts });
      assert.equal(err.code, 'INVALID_REQUEST', JSON.stringify(parts));
      assert.match(err.message, /must not repeat/, JSON.stringify(parts));
    }
    assert.equal(api.calls.length, 0);
  } finally { await close(); }
});

test('pcnx_patient_chart parts description matches the one-or-three rule', async () => {
  const { client, close } = await connect(fakeApi());
  try {
    const { tools } = await client.listTools();
    const chart = tools.find(t => t.name === 'pcnx_patient_chart');
    assert.match(chart.description, /one part .*or all three/);
    assert.match(chart.inputSchema.properties.parts.description, /One part .*or all three together .*other subsets are rejected/);
  } finally { await close(); }
});

test('pcnx_patient_chart saved reads send the expected action and reject live-only selectors', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_patient_chart', { snapshot_id: UUID, parts: ['documents'], category: 'ROI', limit: 10 });
    assert.deepEqual(api.calls[0].body, { snapshot_id: UUID, limit: 10, offset: 0, expected_action: 'index', category: 'ROI' });
    await call(client, 'pcnx_patient_chart', { snapshot_id: UUID, parts: ['loc'] });
    assert.equal(api.calls[1].body.expected_action, 'loc');
    await call(client, 'pcnx_patient_chart', { snapshot_id: UUID });
    assert.equal(api.calls[2].body.expected_action, 'chart');
    assert.match((await callError(client, 'pcnx_patient_chart', { snapshot_id: UUID, patid: '1' })).message, /snapshot_id alone/);
    assert.match((await callError(client, 'pcnx_patient_chart', { parts: ['profile'], category: 'ROI' })).message, /"category" does not apply to parts profile/);
    assert.match((await callError(client, 'pcnx_patient_chart', { parts: ['profile'], episode: 'E' })).message, /"episode" does not apply to parts profile/);
    assert.match((await callError(client, 'pcnx_patient_chart', { parts: ['loc'], episode: 'E', loc_episode: 'F' })).message, /loc_episode and episode conflict/);
  } finally { await close(); }
});

test('pcnx_printout maps the printout form and keeps saved reads paged', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_printout', { patid: '0042', kind: 'progress-note', start_date: '2026-10-01', end_date: '2026-10-31', expected_name: 'Doe, Ann' });
    assert.deepEqual(api.calls[0].body, { action: 'printout', patid: '0042', form: 'Progress Note Printout', start_date: '2026-10-01', end_date: '2026-10-31', expected_name: 'Doe, Ann' });
    await call(client, 'pcnx_printout', { snapshot_id: UUID, offset: 2 });
    assert.deepEqual(api.calls[1].body, { snapshot_id: UUID, limit: 25, offset: 2, expected_action: 'printout' });
    assert.match((await callError(client, 'pcnx_printout', { patid: '1', limit: 3 })).message, /"limit" does not apply to a live printout/);
  } finally { await close(); }
});

test('pcnx_document_detail returns one inline image by default and up to max_images on request', async () => {
  const bytes = Buffer.from('png-bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const pages = Array.from({ length: 3 }, (_, i) => ({ source_file: `/cache/${i}.png`, sha256, page: i + 1 }));
  const api = fakeApi((url, { limit, offset }) => ({
    record_unit: 'rendered preview images', limit, offset, rows: pages.slice(offset, offset + limit),
  }));
  const { client, close } = await connect(api, { readFile: async () => bytes });
  try {
    const one = await client.callTool({ name: 'pcnx_document_detail', arguments: { snapshot_id: UUID } });
    assert.equal(one.content.length, 2, 'text plus one image');
    assert.equal(one.content[1].type, 'image');
    assert.equal(JSON.parse(one.content[0].text).limit, 1);
    assert.deepEqual(api.calls.map(c => c.body.limit), [25]);

    // Three rows fit max_images=3, so the original request limit is unchanged.
    const three = await client.callTool({ name: 'pcnx_document_detail', arguments: { snapshot_id: UUID, max_images: 3 } });
    assert.equal(three.content.length, 4);
    assert.equal(api.calls.at(-1).body.limit, 25);
    assert.match((await callError(client, 'pcnx_document_detail', { snapshot_id: UUID, max_images: 4 })).message, /max_images|Invalid|too_big|expected/i);
    assert.match((await callError(client, 'pcnx_document_detail', { index_snapshot_id: UUID, document_id: 'd', max_images: 2 })).message, /"max_images" does not apply to a live preview/);
  } finally { await close(); }
});

test('pcnx_document_detail pages rendered previews with one saved read per page', async () => {
  const bytes = Array.from({ length: 6 }, (_, i) => Buffer.from(`png page ${i + 1}`));
  const pages = bytes.map((b, i) => ({
    source_file: `/cache/${i}.png`, sha256: createHash('sha256').update(b).digest('hex'), page: i + 1,
  }));
  const api = fakeApi((url, { limit, offset }) => ({
    record_unit: 'rendered preview images', records: pages.length, limit, offset,
    next_offset: offset + limit < pages.length ? offset + limit : null,
    rows: pages.slice(offset, offset + limit),
  }));
  const reads = [];
  const { client, close } = await connect(api, { readFile: async file => {
    reads.push(file);
    return bytes[pages.findIndex(row => row.source_file === file)];
  } });
  try {
    let offset = 0;
    for (const [limit, returnedLimit, nextOffset] of [[1, 1, 1], [3, 2, 3], [25, 2, 5], [1, 1, null]]) {
      const r = await client.callTool({
        name: 'pcnx_document_detail', arguments: { snapshot_id: UUID, offset, limit, max_images: 2 },
      });
      assert.ok(!r.isError, r.content[0].text);
      const pageRows = pages.slice(offset, offset + returnedLimit);
      const page = JSON.parse(r.content[0].text);
      assert.deepEqual(page, {
        record_unit: 'rendered preview images', records: pages.length, limit: returnedLimit, offset,
        next_offset: nextOffset, rows: pageRows,
      });
      assert.deepEqual(r.content.slice(1), bytes.slice(offset, offset + returnedLimit).map(b => ({
        type: 'image', mimeType: 'image/png', data: b.toString('base64'),
      })));
      assert.deepEqual(reads.splice(0), pageRows.map(row => row.source_file));
      assert.deepEqual(api.calls.splice(0), [{
        url: '/api/patient/documents/read', body: { snapshot_id: UUID, offset, limit, expected_action: 'document' }, timeout: undefined,
      }]);
      offset = page.next_offset;
    }
  } finally { await close(); }
});

test('pcnx_document_detail keeps saved text pagination independent of max_images', async () => {
  const page = {
    record_unit: 'visible document text lines', records: 10, limit: 3, offset: 2, next_offset: 5,
    rows: [{ line: 3, text: 'third' }, { line: 4, text: 'fourth' }, { line: 5, text: 'fifth' }],
  };
  const api = fakeApi(() => page);
  const { client, close } = await connect(api, { readFile: async () => assert.fail('text pages do not read image files') });
  try {
    const r = await client.callTool({
      name: 'pcnx_document_detail', arguments: { snapshot_id: UUID, offset: 2, limit: 3, max_images: 1 },
    });
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(r.content.length, 1);
    assert.deepEqual(JSON.parse(r.content[0].text), page);
    assert.deepEqual(api.calls, [{
      url: '/api/patient/documents/read',
      body: { snapshot_id: UUID, offset: 2, limit: 3, expected_action: 'document' }, timeout: undefined,
    }]);
  } finally { await close(); }
});

test('pcnx_document_detail and document_batch live captures map to the documents API', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_document_detail', { index_snapshot_id: UUID, document_id: 'doc-7' });
    assert.deepEqual(api.calls[0].body, { action: 'document', index_snapshot_id: UUID, document_id: 'doc-7' });
    await call(client, 'pcnx_document_batch', { index_snapshot_id: UUID, document_ids: ['a', 'b'] });
    assert.deepEqual(api.calls[1].body, { action: 'documents', index_snapshot_id: UUID, document_ids: ['a', 'b'] });
    await call(client, 'pcnx_document_batch', { snapshot_id: UUID });
    assert.equal(api.calls[2].body.expected_action, 'documents');
  } finally { await close(); }
});

test('pcnx_patient_data does not forward fields and defaults to 25 rows', async () => {
  const api = fakeApi(() => ({ rows: rowsOf(2) }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_patient_data', { patid: '0042', domain: 'authorizations', fields: ['PATID'] });
    assert.deepEqual(api.calls[0].body, { patid: '0042', domain: 'authorizations', limit: 25, offset: 0 });
    assert.deepEqual(out.rows[0], { PATID: '000' });
  } finally { await close(); }
});

test('pcnx_patient_activity and pcnx_snapshot_changes default to 25 rows', async () => {
  const api = fakeApi();
  const { client, close } = await connect(api);
  try {
    await call(client, 'pcnx_patient_activity', { patids: ['0042'], as_of: '2026-10-21' });
    assert.equal(api.calls[0].body.limit, 25);
    await call(client, 'pcnx_snapshot_changes', { domain: 'admissions', before_snapshot_id: 'a', after_snapshot_id: 'b' });
    assert.equal(api.calls[1].body.limit, 25);
  } finally { await close(); }
});

test('compact responses carry one JSON copy in content and no structuredContent', async () => {
  const api = fakeApi(() => ({ state: 'complete', rows: rowsOf(25), read_mode: 'bounded_refresh', reused: true }));
  const { client, close } = await connect(api);
  try {
    const r = await client.callTool({ name: 'pcnx_report', arguments: { report: 'census', start_date: '2026-10-01', end_date: '2026-10-02' } });
    assert.equal(r.content.length, 1);
    assert.equal(r.content[0].type, 'text');
    assert.equal(r.structuredContent, undefined);
    assert.equal(r.content[0].text.includes('\n'), false, 'compact JSON, not indented');
    assert.equal(JSON.parse(r.content[0].text).rows.length, 25);
  } finally { await close(); }
});

test('client sends a per-call timeout override, used for wait requests', async () => {
  let seenSignal;
  const send = (url, init) => new Promise((resolve, reject) => {
    seenSignal = init.signal;
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const api = createClient({ read: async () => JSON.stringify({ base: 'http://127.0.0.1:4999', token: 'fictional-token' }), start: async () => assert.fail('no launch'), fetch: send, timeout: 60000 });
  const started = Date.now();
  await assert.rejects(api('/api/jobs/x?wait_ms=0', undefined, { timeout: 50 }), e => e.code === 'REQUEST_TIMEOUT');
  assert.ok(Date.now() - started < 5000);
  assert.ok(seenSignal);
});

test('pcnx_status passes the hold object through, and null means no hold', async () => {
  const hold = { reason: 'report_review', code: 'REPORT_DATE_REVIEW_REQUIRED', hold_since: '2026-10-21T10:00:00.000Z', job_id: JOB, report: 'census', blocked_queued: 2, next_step: 'Use pcnx_connect.' };
  for (const toolset of ['compact']) { // Dec 5 2026: the legacy toolset was removed in 0.19.0
    const api = fakeApi(url => (url === '/api/status' ? { state: 'report_review_required', hold } : { ok: true }));
    const server = buildServer({ api, readFile: async () => Buffer.alloc(0), toolset });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'status-test', version: '1' });
    await client.connect(ct);
    try {
      const out = await call(client, 'pcnx_status');
      assert.deepEqual(out.hold, hold, toolset);
      assert.equal(api.calls[0].url, '/api/status');
    } finally { await client.close(); }
  }
  const none = fakeApi(() => ({ state: 'ready', hold: null }));
  const { client, close } = await connect(none);
  try { assert.equal((await call(client, 'pcnx_status')).hold, null); } finally { await close(); }
});

test('auth-surface diagnostic boolean roundtrips only through the explicit probe API',async()=>{
 const api=fakeApi(()=>({id:JOB,state:'queued'})),{client,close}=await connect(api);
 try{for(const v of [true,false])await call(client,'pcnx_billing_auth_probe',{diagnose_auth_surface:v});for(const v of ['true',1,null,{}])await callError(client,'pcnx_billing_auth_probe',{diagnose_auth_surface:v});assert.deepEqual(api.calls.map(c=>[c.url,c.body]),[true,false].map(v=>['/api/reports/billing-auth-probe',{diagnose_auth_surface:v}]));}finally{await close();}
});

// Dec 5 2026 (decision: the code is right). The pcnx_printout description said progress-note ranges were limited to 31 days;
// documents.mjs accepts any printout range of at most 366 inclusive days for both kinds. The description now states that rule.
test('Dec 5 2026: the pcnx_printout description states the range the service enforces, 366 inclusive days for both kinds', async () => {
  const { client, close } = await connect(fakeApi());
  try {
    const d = (await client.listTools()).tools.find(t => t.name === 'pcnx_printout').description;
    assert.match(d, /Ranges ≤366 inclusive days\./); assert.doesNotMatch(d, /31/);
  } finally { await close(); }
  for (const form of ['Progress Note Printout', 'Patient Medications Printout']) {
    const base = { action: 'printout', patid: '000999', form };
    assert.equal(validateDocuments({ ...base, start_date: '2025-01-01', end_date: '2026-01-01' }).end_date, '2026-01-01');
    assert.equal(validateDocuments({ ...base, start_date: '2024-01-01', end_date: '2024-12-31' }).end_date, '2024-12-31');
    assert.throws(() => validateDocuments({ ...base, start_date: '2025-01-01', end_date: '2026-01-02' }), e => e.code === 'INVALID_RANGE' && /366 inclusive days/.test(e.message));
  }
});
