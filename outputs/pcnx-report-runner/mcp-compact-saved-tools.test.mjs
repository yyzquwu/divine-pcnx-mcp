import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './mcp-server.mjs';
import { createServer } from './server.mjs';
import { key } from './store.mjs';

// Invented data only.
async function connect(api, toolset = 'compact') {
  const server = buildServer({ api, toolset });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'saved-tools-test', version: '1' });
  await client.connect(ct);
  return client;
}
const parse = r => JSON.parse(r.content[0].text);

test('the three saved-data tools route to read-only saved-data endpoints with paging defaults', async () => {
  const calls = [];
  const client = await connect(async (url, body, opts) => { calls.push([url, body, opts?.timeout]); return { ok: true, read_only: true }; });
  try {
    await client.callTool({ name: 'pcnx_changes', arguments: { domains: ['admissions'], since: '2026-11-09' } });
    await client.callTool({ name: 'pcnx_worklist', arguments: { list: 'drafts-aging', as_of: '2026-11-10', site: 'Site A' } });
    await client.callTool({ name: 'pcnx_match', arguments: { rows: [{ ref: 'a', patid: '00123' }, { name: 'Sample, Ana', dob: '1990-01-02' }] } });
    assert.deepEqual(calls.map(c => c[0]), ['/api/data/changes-since', '/api/data/worklist', '/api/patient/match']);
    assert.deepEqual(calls[0][1], { domains: ['admissions'], since: '2026-11-09', limit: 25 });
    assert.deepEqual(calls[1][1], { list: 'drafts-aging', as_of: '2026-11-10', site: 'Site A', limit: 25 });
    assert.equal(calls[2][1].rows[0].patid, '00123');
    const { tools } = await client.listTools();
    for (const n of ['pcnx_changes', 'pcnx_worklist', 'pcnx_match']) { const t = tools.find(x => x.name === n); assert.equal(t.annotations.readOnlyHint, true); assert.equal(t.annotations.openWorldHint, false); assert.ok(t.description.length <= 300, n); }
    const bad = await client.callTool({ name: 'pcnx_match', arguments: { rows: Array.from({ length: 201 }, () => ({ patid: '1' })) } });
    assert.equal(bad.isError, true); assert.equal(calls.length, 3);
  } finally { await client.close(); }
});

test('service errors surface as tool errors and the legacy rollback surface is unchanged', async () => {
  const client = await connect(async () => { throw Object.assign(new Error('No saved snapshot.'), { code: 'NO_SNAPSHOT' }); });
  try { const r = await client.callTool({ name: 'pcnx_worklist', arguments: { list: 'plans-due', as_of: '2026-11-10' } }); assert.equal(r.isError, true); assert.equal(parse(r).code, 'NO_SNAPSHOT'); } finally { await client.close(); }
  const legacy = await connect(async () => ({}), 'legacy');
  try { const names = (await legacy.listTools()).tools.map(t => t.name); for (const n of ['pcnx_changes', 'pcnx_worklist', 'pcnx_match']) assert.equal(names.includes(n), false); } finally { await legacy.close(); }
});

test('HTTP routes answer from the store without queuing jobs; changes run on the comparison worker', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-saved-tools-')), downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner: { status: async () => ({ state: 'ready' }), close: async () => {} } });
  try {
    const s = app.store, put = (id, report, rows, end, at) => { const filters = { report, start_date: '2026-01-01', end_date: end, programs: ['ALL'], format: 'csv' }, b = { id, report, filters, generated_at: at, records: rows.length, columns: ['Program', 'Patient Status', 'Patient Name', 'Date of Birth'], sha256: 'e'.repeat(64), empty: !rows.length }; const result=verifiedCatalogScopeFixture(b);s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), at, JSON.stringify(b)); s.save({ id, filters, state: 'complete', result }); rows.forEach((r, i) => s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, i, r.patid, '', '', '', null, JSON.stringify({ Program: 'Site A', 'Patient Status': 'Active', 'Patient Name': r.name, 'Date of Birth': '1/2/1990' }))); };
    const day = h => new Date(Date.now() - h * 36e5).toISOString();
    put('c1', 'census', [{ patid: '1', name: 'Sample,Ana' }], '2026-11-09', day(30)); put('c2', 'census', [{ patid: '1', name: 'Sample,Ana' }, { patid: '2', name: 'Other,Ben' }], '2026-11-10', day(1));
    const jobs = s.count(['queued', 'running']), headers = { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, post = async (p, b) => { const r = await fetch(app.base + p, { method: 'POST', headers, body: JSON.stringify(b) }); return [r.status, await r.json()]; };
    const [s1, ch] = await post('/api/data/changes-since', { domains: ['admissions'] }); assert.equal(s1, 200); assert.deepEqual(ch.domains.admissions.patients.map(p => p.patid), ['2']);
    const [s2, wl] = await post('/api/data/worklist', { list: 'no-recent-service', as_of: '2026-11-10' }); assert.equal(s2, 200); assert.equal(wl.sources[0].snapshot_id, 'c2');
    const [s3, m] = await post('/api/patient/match', { rows: [{ name: 'Sample, Ana', dob: '1990-01-02' }] }); assert.equal(s3, 200); assert.equal(m.results[0].patid, '1');
    const [s4, e] = await post('/api/data/worklist', { list: 'nope', as_of: '2026-11-10' }); assert.equal(s4, 400); assert.equal(e.code, 'INVALID_QUERY');
    assert.equal(s.count(['queued', 'running']), jobs);
  } finally { await app.close(); }
});
