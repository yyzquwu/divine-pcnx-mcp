import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { callerSlug, UNKNOWN } from './caller.mjs';
import { errorResult, date } from './mcp-common.mjs';

// 0.18.45: caller attribution for MCP. Every local API call carries X-PCNX-Requested-By. The label is, in order:
// the tool's own requested_by argument (job-creating tools only), PCNX_REQUESTED_BY, the MCP client's name from
// the initialize handshake, or "unknown". It is a usage label only and never changes which job or data is returned.
const NOT_TAGGED = new Set(['pcnx_connect', 'pcnx_workflow']);
export const requestedByField = z.string().max(200).optional().describe('Usage label only.');

// schema=false (legacy rollback toolset): its tool list stays byte-identical; calls are still tagged by the fallback.
export function tagServer(server, api, { env = process.env, schema = true } = {}) {
  const scope = new AsyncLocalStorage();
  const fixed = callerSlug(env.PCNX_REQUESTED_BY);
  const fallback = () => fixed ?? callerSlug(server.server?.getClientVersion?.()?.name) ?? UNKNOWN;
  const tagged = (url, body, opts = {}) => api(url, body, { ...opts, requestedBy: scope.getStore() ?? fallback() });
  const register = server.registerTool.bind(server);
  // Job-creating tools (readOnlyHint false, except connect/workflow, which create no connector job) accept requested_by.
  server.registerTool = (name, config, cb) => {
    if (!schema || config?.annotations?.readOnlyHint !== false || NOT_TAGGED.has(name) || !config.inputSchema || 'requested_by' in config.inputSchema) return register(name, config, cb);
    return register(name, { ...config, inputSchema: { ...config.inputSchema, requested_by: requestedByField } }, (v, extra) => {
      const { requested_by, ...rest } = v ?? {};
      return scope.run(callerSlug(requested_by) ?? fallback(), () => cb(rest, extra));
    });
  };
  return tagged;
}

// Read-only usage and freshness report (compact toolset).
export function registerUsage(server, { api }) {
  server.registerTool('pcnx_usage', {
    description: 'Usage from job metadata (no patient fields) per Pacific day, caller, kind: jobs, failures by code, reuses, browser s, queue wait p50/p90, long runs, repeated windows; latest capture per report. from/to default today (≤92 days).',
    inputSchema: {
      from: date.optional(), to: date.optional(),
      long_running_minutes: z.number().int().min(1).max(600).optional(),
      top_windows: z.number().int().min(1).max(50).optional(),
      include_freshness: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async v => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await api('/api/usage', v ?? {})) }] }; }
    catch (e) { return errorResult(e); }
  });
}
