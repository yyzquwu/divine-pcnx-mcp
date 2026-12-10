// Live read-only PCNX check for Devin Windows sessions. Talks to the connector over MCP (node mcp.mjs, which starts
// the local service on demand) exactly as Codex and Claude do. Never touches the PCNX window itself.
//
//   node .devin/live-check.mjs                    readiness only (pcnx_status, pcnx_connect); no export
//   node .devin/live-check.mjs --census-days 1    plus one small read-only census export
//
// Output is counts, states, codes and timings only. Every value is filtered through `safe()` below: strings are kept
// only for a short list of status keys, arrays become their length, and row data is never printed. Paste only this
// output into GitHub.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const app = path.join(repo, 'outputs', 'pcnx-report-runner');
const load = rel => import(pathToFileURL(path.join(app, rel)).href);
const { Client } = await load('node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js');
const { StdioClientTransport } = await load('node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js');

const args = process.argv.slice(2);
const daysAt = args.indexOf('--census-days');
const censusDays = daysAt >= 0 ? Number(args[daysAt + 1]) : 0;
if (!Number.isInteger(censusDays) || censusDays < 0 || censusDays > 7) {
  console.error('--census-days must be a whole number from 0 to 7.'); process.exit(2);
}
if (process.platform !== 'win32') { console.error('Live PCNX checks run only in Windows sessions.'); process.exit(2); }

// Keys whose short string values are status words, never patient data.
const STATUS_KEYS = new Set(['state', 'status', 'code', 'version', 'mode', 'report', 'reason', 'phase', 'kind', 'action',
  'required_action', 'auth_state', 'session_state', 'next', 'outcome', 'source', 'toolset', 'freshness']);
function safe(value, key = '', depth = 0) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return STATUS_KEYS.has(key) && value.length <= 60 && !/\d{5,}/.test(value) ? value : undefined;
  if (Array.isArray(value)) return { count: value.length };
  if (typeof value === 'object' && depth < 4) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(rows|records_preview|columns|patients?|clients?|names?|dob|patid|file|path|url|message)$/i.test(k)) {
        if (Array.isArray(v)) out[k] = { count: v.length };
        continue;
      }
      const s = safe(v, k, depth + 1);
      if (s !== undefined && !(typeof s === 'object' && s !== null && !Array.isArray(s) && !Object.keys(s).length)) out[k] = s;
    }
    return out;
  }
  return undefined;
}

const client = new Client({ name: 'devin-live-check', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(app, 'mcp.mjs')], cwd: app, stderr: 'ignore' }));
const call = async (name, a = {}) => {
  const started = Date.now();
  const r = await client.callTool({ name, arguments: a });
  let data = {};
  try { data = JSON.parse(r.content?.find(c => c.type === 'text')?.text ?? '{}'); } catch { data = { parse_error: true }; }
  const line = { tool: name, ms: Date.now() - started, error: !!r.isError, result: safe(data) };
  console.log(JSON.stringify(line));
  return { r, data };
};

let failed = false;
try {
  console.log(JSON.stringify({ check: 'devin-live', server_version: client.getServerVersion()?.version, census_days: censusDays, at: new Date().toISOString() }));
  // Readiness comes from pcnx_status: signed in (state "ready") and the dedicated window at PCNX Home. pcnx_connect is
  // asked only when status is not ready; it answers BUSY while another open (e.g. Connect-PCNX.ps1) is still in flight,
  // so BUSY is retried a few times instead of being read as signed out (Dec 9 2026 first live run).
  // Ready = signed in, at Home, no visible Discard (an open form) and no hold. A sign-in hold, MFA prompt or
  // needs-person flag means a person must act, so the check stops without asking the connector to open anything.
  const isReady = s => !s.r.isError && s.data.state === 'ready' && s.data.session_surface?.at_home === true
    && s.data.session_surface?.discard_visible !== true && !s.data.hold;
  const needsPerson = s => !s.r.isError && !!(s.data.paused_for_sign_in || s.data.paused_for_report_review || s.data.hold
    || s.data.auth_session?.mfa_pending || s.data.auto_reconnect?.needs_person || s.data.session_surface?.discard_visible);
  let status = await call('pcnx_status');
  let ready = isReady(status);
  for (let i = 0; !ready && !needsPerson(status) && i < 4; i++) {
    const conn = await call('pcnx_connect');
    if (conn.r.isError && conn.data.code !== 'BUSY') break;
    if (conn.r.isError) await new Promise(r => setTimeout(r, 15000));
    status = await call('pcnx_status');
    ready = isReady(status);
  }
  if (!ready && needsPerson(status)) console.log(JSON.stringify({ stop: 'needs_person', note: 'A sign-in, MFA, open form or hold needs Anson. Nothing was retried.' }));
  console.log(JSON.stringify({ readiness: ready ? 'ready_at_home' : 'not_ready' }));
  if (!ready) {
    console.log(JSON.stringify({ stop: 'not_signed_in', note: 'Ask Anson to finish sign-in in the Desktop tab (Connect-PCNX.ps1), then run again.' }));
    failed = true;
  } else if (censusDays > 0) {
    // Pacific calendar dates (PCNX's day), not UTC: an evening run must not ask for tomorrow.
    const ymd = d => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const end = new Date(), start = new Date(end.getTime() - (censusDays - 1) * 86400000);
    const rep = await call('pcnx_report', { mode: 'auto', report: 'census', start_date: ymd(start), end_date: ymd(end), max_age_minutes: 0, wait_ms: 50000, limit: 1 });
    // Report and job responses carry the stored job, whose identifier is `id`. Success means state "complete" only;
    // failed, cancelled, waiting_sign_in, an MCP error or an exhausted polling budget (about 10 minutes) all fail the check.
    const jobId = rep.data.id ?? rep.data.job_id;
    let state = rep.r.isError ? 'mcp_error' : rep.data.state;
    for (let i = 0; jobId && ['queued', 'running'].includes(state) && i < 12; i++) {
      const j = await call('pcnx_job', { job_id: jobId, wait_ms: 50000 });
      state = j.r.isError ? 'mcp_error' : j.data.state;
    }
    console.log(JSON.stringify({ census_export: state === 'complete' ? 'complete' : 'not_complete', final_state: safe(state, 'state') ?? 'unknown' }));
    if (state === 'waiting_sign_in') console.log(JSON.stringify({ stop: 'not_signed_in', note: 'Ask Anson to finish sign-in in the Desktop tab.' }));
    failed ||= state !== 'complete';
  }
} catch (e) {
  console.log(JSON.stringify({ error: e?.code || e?.name || 'Error' }));
  failed = true;
} finally {
  await client.close().catch(() => {});
}
process.exit(failed ? 1 : 0);
