import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, resolveToolset } from './mcp-server.mjs';
import { legacyToolsSnapshot } from './mcp-legacy-tools.snapshot.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

// Expected compact surface: name -> readOnlyHint. Dual-mode (saved read or live capture) tools are false.
const COMPACT = {
  pcnx_status: true, pcnx_reports: true, pcnx_connect: false, pcnx_discover_report: false, pcnx_billing_export: false, pcnx_billing_auth_probe: false,
  pcnx_workflow_status: true, pcnx_workflow: false,
  pcnx_report: false, pcnx_job: true, pcnx_source_set: true, pcnx_query: true, pcnx_snapshots: true,
  pcnx_patient_search: false, pcnx_sage_client_lookup: false, pcnx_patient_chart: false, pcnx_printout: false,
  pcnx_document_detail: false, pcnx_document_batch: false, pcnx_document_coverage: true,
  pcnx_patient_data: true, pcnx_patient_overview: true, pcnx_patient_cohort: true, pcnx_patient_activity: true,
  pcnx_authorization_review: true, pcnx_patient_ids: true, pcnx_snapshot_changes: true,
  pcnx_inquire_month: false,
  pcnx_usage: true, // 0.18.45
  pcnx_changes: true, pcnx_worklist: true, pcnx_match: true,
};

// Every legacy tool must be reachable from a compact tool (name or mode/parameter).
const LEGACY_TO_COMPACT = {
  pcnx_fetch: 'pcnx_report', pcnx_refresh: 'pcnx_report', pcnx_live_report: 'pcnx_report',
  pcnx_job: 'pcnx_job', pcnx_jobs: 'pcnx_job', pcnx_export: 'pcnx_job',
  pcnx_source_readiness: 'pcnx_source_set', pcnx_source_set: 'pcnx_source_set',
  pcnx_census: 'pcnx_query', pcnx_authorizations: 'pcnx_query', pcnx_eligibility: 'pcnx_query',
  pcnx_financial_eligibility: 'pcnx_query', pcnx_medications: 'pcnx_query', pcnx_diagnoses: 'pcnx_query',
  pcnx_snapshots: 'pcnx_snapshots', pcnx_patient_snapshots: 'pcnx_snapshots',
  pcnx_patient_profile: 'pcnx_patient_chart', pcnx_patient_documents: 'pcnx_patient_chart', pcnx_patient_loc: 'pcnx_patient_chart', pcnx_patient_chart: 'pcnx_patient_chart',
  pcnx_patients: 'pcnx_patient_search', pcnx_document: 'pcnx_printout',
  pcnx_document_detail: 'pcnx_document_detail', pcnx_document_batch: 'pcnx_document_batch', pcnx_document_coverage: 'pcnx_document_coverage',
  pcnx_status: 'pcnx_status', pcnx_reports: 'pcnx_reports', pcnx_connect: 'pcnx_connect', pcnx_discover_report: 'pcnx_discover_report',
  pcnx_workflow_status: 'pcnx_workflow_status', pcnx_workflow: 'pcnx_workflow', pcnx_patient_data: 'pcnx_patient_data',
  pcnx_patient_overview: 'pcnx_patient_overview', pcnx_patient_cohort: 'pcnx_patient_cohort', pcnx_patient_activity: 'pcnx_patient_activity',
  pcnx_authorization_review: 'pcnx_authorization_review', pcnx_patient_ids: 'pcnx_patient_ids', pcnx_snapshot_changes: 'pcnx_snapshot_changes',
  pcnx_inquire_month: 'pcnx_inquire_month',
};

const env = toolset => ({ ...process.env, PCNX_TOOLSET: toolset ?? '', PCNX_CONNECTION_FILE: path.join(tmpdir(), 'pcnx-no-such-connection.json') });

// Client-parsed view (SDK re-parses results through its zod schema, which can reorder keys).
async function listedTools(toolset) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp.mjs')], env: env(toolset), stderr: 'pipe' });
  const client = new Client({ name: 'surface-test', version: '1' });
  await client.connect(transport);
  try { return await client.listTools(); } finally { await client.close(); }
}

// Raw wire view: the exact tools/list JSON the server writes, compared with the pre-change capture.
async function rawToolsList(toolset) {
  const child = spawn(process.execPath, [path.join(root, 'mcp.mjs')], { env: env(toolset), stdio: ['pipe', 'pipe', 'ignore'] });
  const replies = new Map();
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      if (line.trim()) { const m = JSON.parse(line); if (m.id !== undefined) replies.set(m.id, m); }
    }
  });
  const wait = async id => { for (let i = 0; i < 400 && !replies.has(id); i++) await new Promise(r => setTimeout(r, 10)); return replies.get(id); };
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'surface-test', version: '1' } } }) + '\n');
    await wait(1);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    return (await wait(2)).result.tools;
  } finally { child.kill(); }
}

test('legacy toolset is byte-identical to the 0.14.x tool list', async () => {
  const tools = await rawToolsList('legacy');
  assert.equal(tools.length, 39);
  assert.equal(JSON.stringify(tools), JSON.stringify(legacyToolsSnapshot.tools));
});

test('compact is the default toolset and lists the 26-tool surface', async () => {
  const { tools } = await listedTools(undefined);
  assert.deepEqual(tools.map(t => t.name).sort(), Object.keys(COMPACT).sort());
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, COMPACT[t.name], `${t.name} readOnlyHint`);
});

test('compact descriptions stay short and the whole list is far below the legacy size', async () => {
  const compact = (await listedTools('compact')).tools;
  const legacy = legacyToolsSnapshot.tools;
  for (const t of compact) assert.ok(t.description.length <= 300, `${t.name} description is ${t.description.length} chars`);
  const chars = list => JSON.stringify(list).length;
  // 0.18.45: 0.75 -> 0.866. The 0.18.44 list was within 94 characters of the old cap; 0.18.45 adds requested_by on the job tools,
  // pcnx_usage, pcnx_changes, pcnx_worklist, pcnx_match and the two plan/draft domains (40696 vs 47366 = 0.859, ~320 chars headroom).
  assert.ok(chars(compact) < chars(legacy) * 0.866, `compact ${chars(compact)} vs legacy ${chars(legacy)}`);
});

test('every legacy tool is reachable from the compact surface', () => {
  for (const [legacy, compact] of Object.entries(LEGACY_TO_COMPACT)) {
    assert.ok(COMPACT[compact] !== undefined, `${legacy} -> ${compact} is missing`);
  }
});

test('retired per-report names are not in the compact list', async () => {
  const names = new Set((await listedTools('compact')).tools.map(t => t.name));
  for (const retired of ['pcnx_fetch', 'pcnx_refresh', 'pcnx_live_report', 'pcnx_jobs', 'pcnx_export', 'pcnx_source_readiness', 'pcnx_census', 'pcnx_authorizations', 'pcnx_eligibility', 'pcnx_financial_eligibility', 'pcnx_medications', 'pcnx_diagnoses', 'pcnx_patient_profile', 'pcnx_patient_documents', 'pcnx_patient_loc', 'pcnx_patient_snapshots', 'pcnx_patients', 'pcnx_document']) {
    assert.equal(names.has(retired), false, retired);
  }
});

test('PCNX_TOOLSET accepts compact and legacy only', () => {
  assert.equal(resolveToolset(undefined), 'compact');
  assert.equal(resolveToolset(''), 'compact');
  assert.equal(resolveToolset(' Legacy '), 'legacy');
  assert.equal(resolveToolset('compact'), 'compact');
  assert.throws(() => resolveToolset('full'), /PCNX_TOOLSET must be "compact" or "legacy"/);
});

test('server version comes from package.json at runtime', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const server = buildServer({ api: async () => ({}), toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'version-test', version: '1' });
  await client.connect(ct);
  try { assert.equal(client.getServerVersion().version, pkg.version); } finally { await client.close(); }
});
