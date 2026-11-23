import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './mcp-server.mjs';
import { compactToolsSnapshot } from './mcp-compact-tools.snapshot.mjs';

// 0.18.15: the compact registrar's tools/list must keep the 0.17.15 base names and input schemas byte for byte.
test('compact tools/list names and input schemas equal the 0.17.15 baseline exactly', async () => {
  const server = buildServer({ api: async () => ({}), toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'schema-baseline', version: '1' });
  await client.connect(ct);
  let tools;
  try { ({ tools } = await client.listTools()); } finally { await client.close(); }
  const now = tools.map(t => ({ name: t.name, inputSchema: t.inputSchema })).sort((a, b) => (a.name < b.name ? -1 : 1));
  assert.deepEqual(now.map(t => t.name), compactToolsSnapshot.map(t => t.name), 'tool names');
  for (const [i, t] of now.entries()) assert.equal(JSON.stringify(t.inputSchema), JSON.stringify(compactToolsSnapshot[i].inputSchema), `input schema of ${t.name}`);
});
