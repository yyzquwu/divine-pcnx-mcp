import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './mcp-server.mjs';
import { Store } from './store.mjs';
import { patientSnapshots } from './document-store.mjs';
import { LEGACY_TOOL_NAMES } from './proof-surface-mcp-support.mjs';

// Synthetic saved-snapshot rows only; the in-memory store never touches disk.
const seed = (store, patid, action) => {
  const id = randomUUID();
  store.save({
    id, state: 'complete',
    filters: { report: 'patient-documents', action, patid, programs: ['ALL'] },
    result: { identity: { patid, name: 'SYNTHETIC EXAMPLE' }, generated_at: '2026-10-15T00:00:00Z', source_file: 'fictional.json', sha256: 'a'.repeat(64), records: 7, coverage: { incomplete: true } },
  });
  return id;
};

// Records every backend call; the backend is a stub or the real saved-snapshot reader over a test store.
function stubApi(answer) {
  const calls = [];
  const api = async (url, body) => {
    calls.push({ url, body });
    return answer(url, body);
  };
  api.calls = calls;
  return api;
}

async function connect(api) {
  const server = buildServer({ api, readFile: async () => Buffer.alloc(0), toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'continuation-test', version: '1' });
  await client.connect(ct);
  return { client, close: () => client.close() };
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
  return { raw: r.content[0].text, data: JSON.parse(r.content[0].text) };
}

async function callError(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  assert.equal(r.isError, true, `${name} should fail`);
  return JSON.parse(r.content[0].text);
}

// Legacy-only names are the 0.14.x tools that the compact surface does not list.
async function compactNames(client) {
  return new Set((await client.listTools()).tools.map(t => t.name));
}
const legacyOnlyNames = names => LEGACY_TOOL_NAMES.filter(n => !names.has(n));

// Every continuation tool reference in a response must be a compact tool, and no legacy-only name may appear anywhere.
function assertCompactOnly(raw, names, label) {
  for (const [, tool] of raw.matchAll(/"tool":"([^"]+)"/g)) assert.ok(names.has(tool), `${label}: continuation tool ${tool} is not in the compact surface`);
  for (const legacy of legacyOnlyNames(names)) assert.doesNotMatch(raw, new RegExp(`\\b${legacy}\\b`), `${label}: leaked ${legacy}`);
}

test('snapshot bulk continuation is a compact tool and executes with the compact parameter shape', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const older = seed(store, '123', 'index');
  seed(store, '123', 'index');
  const api = stubApi((url, body) => {
    if (url === '/api/patient/snapshots') return patientSnapshots(store, body);
    throw new Error(`unexpected backend call ${url}`);
  });
  const { client, close } = await connect(api);
  try {
    const names = await compactNames(client);
    const first = await call(client, 'pcnx_snapshots', { patids: ['123'], actions: ['index'], snapshots_per_action: 1 });
    const next = first.data.patients[0].actions.index.next_query;
    assert.ok(next, 'a second completed capture produces a continuation');
    assert.equal(next.tool, 'pcnx_snapshots');
    assert.deepEqual(next.arguments, { patid: '123', action: 'index', limit: 1, offset: 1 });
    assertCompactOnly(first.raw, names, 'bulk');

    // Execute the continuation exactly as returned; it must be accepted and return the older capture.
    const page = await call(client, next.tool, next.arguments);
    assert.equal(page.data.snapshots.length, 1);
    assert.equal(page.data.snapshots[0].snapshot_id, older);
    assert.equal(page.data.records, 2);
    assertCompactOnly(page.raw, names, 'continuation page');
  } finally { await close(); }
});

test('snapshot bulk continuation keeps compact and max_age arguments through the compact tool', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const older = seed(store, '123', 'index');
  seed(store, '123', 'index');
  const api = stubApi((url, body) => patientSnapshots(store, body));
  const { client, close } = await connect(api);
  try {
    const names = await compactNames(client);
    const first = await call(client, 'pcnx_snapshots', { patids: ['123'], actions: ['index'], snapshots_per_action: 1, compact: true, max_age_minutes: 60 });
    const next = first.data.patients[0].actions.index.next_query;
    assert.equal(next.tool, 'pcnx_snapshots');
    assert.equal(next.arguments.compact, true);
    assert.equal(next.arguments.max_age_minutes, 60);
    assertCompactOnly(first.raw, names, 'bulk compact');

    const page = await call(client, next.tool, next.arguments);
    assert.equal(page.data.snapshots[0].snapshot_id, older);
    assertCompactOnly(page.raw, names, 'continuation page compact');
  } finally { await close(); }
});

test('a legacy tool reference from the server is rewritten to the compact name and shape', async () => {
  const api = stubApi(() => ({
    patients: [{ patid: '123', actions: { index: { next_query: { tool: 'pcnx_patient_snapshots', arguments: { patid: '123', action: 'index', limit: 1, offset: 1 } } } } }],
  }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_status');
    assert.deepEqual(out.data.patients[0].actions.index.next_query, { tool: 'pcnx_snapshots', arguments: { patid: '123', action: 'index', limit: 1, offset: 1 } });
    assertCompactOnly(out.raw, await compactNames(client), 'rewritten reference');
  } finally { await close(); }
});

test('every legacy-only name in prose or in a tool reference leaves the compact response', async () => {
  const names = await (async () => {
    const { client, close } = await connect(stubApi(() => ({})));
    try { return await compactNames(client); } finally { await close(); }
  })();
  const legacy = legacyOnlyNames(names);
  assert.ok(legacy.length > 0);
  for (const name of legacy) {
    const api = stubApi(() => ({ message: `Use ${name} for saved data.`, next_query: { tool: name, arguments: { patid: '123' } } }));
    const { client, close } = await connect(api);
    try {
      const out = await call(client, 'pcnx_status');
      assertCompactOnly(out.raw, names, name);
      assert.ok(!out.raw.includes(name), name);
      assert.equal(out.data.next_query.tool === undefined || names.has(out.data.next_query.tool), true, name);
    } finally { await close(); }
  }
});

test('a legacy tool reference with no compact continuation becomes a note, not a legacy name', async () => {
  const api = stubApi(() => ({ next_query: { tool: 'pcnx_census', arguments: { snapshot_id: 'x' } } }));
  const { client, close } = await connect(api);
  try {
    const out = await call(client, 'pcnx_status');
    assert.equal(out.data.next_query.tool, undefined);
    assert.match(out.data.next_query.note, /use the compact tool list/);
    assertCompactOnly(out.raw, await compactNames(client), 'note');
  } finally { await close(); }
});

test('export window errors keep their code and name the compact replacement', async () => {
  const api = stubApi(() => {
    throw Object.assign(new Error('New note/service exports are limited to 31 inclusive days. Use pcnx_fetch for saved data and a nonoverlapping plan of missing windows; use those smaller requests for fresh data.'), { code: 'EXPORT_WINDOW_TOO_LARGE' });
  });
  const { client, close } = await connect(api);
  try {
    const err = await callError(client, 'pcnx_report', { report: 'progress-note-status', start_date: '2026-01-01', end_date: '2026-03-31' });
    assert.equal(err.code, 'EXPORT_WINDOW_TOO_LARGE');
    assert.match(err.message, /Use pcnx_report \(mode auto\) for saved data/);
    assert.doesNotMatch(err.message, /pcnx_fetch/);
  } finally { await close(); }
});

test('job errors include a compact next_query hint that executes through pcnx_job', async () => {
  const jobId = randomUUID();
  const api = stubApi(url => {
    if (url === '/api/data/live') {
      throw Object.assign(new Error('Saved CSV could not be read.'), { code: 'SOURCE_READ_FAILED', job_id: jobId, retry_after_seconds: 15 });
    }
    if (url === `/api/jobs/${jobId}?wait_ms=0`) {
      return { id: jobId, state: 'complete', status_url: `/api/jobs/${jobId}` };
    }
    throw new Error(`unexpected backend call ${url}`);
  });
  const { client, close } = await connect(api);
  try {
    const names = await compactNames(client);
    const err = await callError(client, 'pcnx_report', { mode: 'live', report: 'census', start_date: '2026-10-01', end_date: '2026-10-02' });
    assert.equal(err.code, 'SOURCE_READ_FAILED');
    assert.equal(err.job_id, jobId);
    assert.equal(err.status_url, `/api/jobs/${jobId}`);
    assert.equal(err.retry_after_seconds, 15);
    assert.deepEqual(err.next_query, { tool: 'pcnx_job', arguments: { job_id: jobId } });
    assertCompactOnly(JSON.stringify(err), names, 'job error');

    const status = await call(client, err.next_query.tool, err.next_query.arguments);
    assert.equal(status.data.id, jobId);
    assert.equal(status.data.state, 'complete');
    assertCompactOnly(status.raw, names, 'job error continuation');
  } finally { await close(); }
});

test('errors without job_id omit job_id, status_url and next_query', async () => {
  const api = stubApi(() => {
    throw Object.assign(new Error('Service busy.'), { code: 'PCNX_UNAVAILABLE', retry_after_seconds: 10 });
  });
  const { client, close } = await connect(api);
  try {
    const err = await callError(client, 'pcnx_status');
    assert.equal(err.code, 'PCNX_UNAVAILABLE');
    assert.equal(err.retry_after_seconds, 10);
    assert.equal('job_id' in err, false);
    assert.equal('status_url' in err, false);
    assert.equal('next_query' in err, false);
  } finally { await close(); }
});
