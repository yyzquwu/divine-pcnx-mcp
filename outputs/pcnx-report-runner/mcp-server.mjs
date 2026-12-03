import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { api as defaultApi } from './client.mjs';
import { registerLegacy } from './mcp-legacy.mjs';
import { registerCompact } from './mcp-compact.mjs';
import { tagServer, registerUsage } from './mcp-caller.mjs';
import { strictRegistration } from './mcp-common.mjs';

const packageVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

// PCNX_TOOLSET=compact (default) or legacy (the 0.14.x 39-tool surface, for rollback).
export function resolveToolset(value = process.env.PCNX_TOOLSET) {
  const toolset = (value || '').trim().toLowerCase() || 'compact';
  if (toolset !== 'compact' && toolset !== 'legacy') throw new Error('PCNX_TOOLSET must be "compact" or "legacy".');
  return toolset;
}

// Dependencies are injectable so tests can exercise the tool surface without the live local service.
export function buildServer({ api = defaultApi, readFile: readSource = readFile, toolset = resolveToolset() } = {}) {
  const server = new McpServer({ name: 'divine-pcnx', version: packageVersion });
  strictRegistration(server); // DEFECT-SURFACE-03: unknown arguments are refused (installed first: tagServer adds requested_by to the raw shape)
  const tagged = tagServer(server, api, { schema: toolset !== 'legacy' }); // 0.18.45: caller label on every local API call
  (toolset === 'legacy' ? registerLegacy : registerCompact)(server, { api: tagged, readFile: readSource });
  if (toolset === 'compact') registerUsage(server, { api: tagged });
  return server;
}
