import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { api as defaultApi } from './client.mjs';
import { registerCompact } from './mcp-compact.mjs';
import { tagServer, registerUsage } from './mcp-caller.mjs';
import { strictRegistration } from './mcp-common.mjs';

const packageVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

// PCNX_TOOLSET: unset, blank or "compact" (trimmed, any case). The compact surface is the only one. The 0.14.x 39-tool
// legacy surface (PCNX_TOOLSET=legacy) was removed in 0.19.0 (Dec 5 2026); that value, like any other, stops the server at start.
export function resolveToolset(value = process.env.PCNX_TOOLSET) {
  const toolset = (value || '').trim().toLowerCase() || 'compact';
  if (toolset === 'legacy') throw new Error('PCNX_TOOLSET=legacy is no longer available: the legacy tool set was removed in 0.19.0. Unset PCNX_TOOLSET or set it to "compact".');
  if (toolset !== 'compact') throw new Error('PCNX_TOOLSET must be "compact" or unset.');
  return toolset;
}

// Dependencies are injectable so tests can exercise the tool surface without the live local service.
export function buildServer({ api = defaultApi, readFile: readSource = readFile, toolset = resolveToolset() } = {}) {
  resolveToolset(toolset);
  const server = new McpServer({ name: 'divine-pcnx', version: packageVersion });
  strictRegistration(server); // DEFECT-SURFACE-03: unknown arguments are refused (installed first: tagServer adds requested_by to the raw shape)
  const tagged = tagServer(server, api); // 0.18.45: caller label on every local API call
  registerCompact(server, { api: tagged, readFile: readSource });
  registerUsage(server, { api: tagged });
  return server;
}
