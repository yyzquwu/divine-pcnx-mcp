// Support for proof-surface-mcp.test.mjs: in-memory MCP servers with a recording API, and fast-check arbitraries built from
// the JSON input schemas the tool surfaces publish. Development-only.
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {fc} from './prop.mjs';
import {buildServer} from './mcp-server.mjs';

// The URLs client.mjs treats as saved reads (POSTs that change nothing), read from its source so the test follows the code.
export function savedReadUrls() {
  const src = readFileSync(new URL('./client.mjs', import.meta.url), 'utf8');
  const out = new Set();
  for (const line of src.split('\n')) if (/savedReads/.test(line)) for (const m of line.matchAll(/'(\/api\/[^']+)'/g)) out.add(m[1]);
  return out;
}

// The 39 tool names of the 0.14.x legacy surface (removed in 0.19.0, Dec 5 2026), frozen from mcp-legacy-tools.snapshot.mjs at
// 394e43c. The service still names some of them in messages and continuations; the compact surface must rewrite every one.
export const LEGACY_TOOL_NAMES = Object.freeze(["pcnx_status","pcnx_reports","pcnx_workflow_status","pcnx_workflow","pcnx_patients","pcnx_patient_documents","pcnx_document","pcnx_patient_profile","pcnx_patient_chart","pcnx_document_detail","pcnx_document_batch","pcnx_document_coverage","pcnx_authorization_review","pcnx_snapshot_changes","pcnx_patient_activity","pcnx_patient_cohort","pcnx_patient_loc","pcnx_patient_ids","pcnx_patient_data","pcnx_patient_overview","pcnx_patient_snapshots","pcnx_discover_report","pcnx_snapshots","pcnx_medications","pcnx_diagnoses","pcnx_source_readiness","pcnx_source_set","pcnx_refresh","pcnx_fetch","pcnx_live_report","pcnx_jobs","pcnx_eligibility","pcnx_inquire_month","pcnx_financial_eligibility","pcnx_job","pcnx_census","pcnx_authorizations","pcnx_export","pcnx_connect"]);

// A connected compact surface. calls records every local API call; respond(url, body) gives the answer.
export async function surface(toolset, respond = () => ({state: 'complete', rows: []})) {
  const calls = [];
  const api = async (url, body, opts) => { calls.push({url, body: body === undefined ? undefined : structuredClone(body)}); return structuredClone(await respond(url, body, opts)); };
  const server = buildServer({api, toolset, readFile: async () => { throw Object.assign(new Error('no file in proofs'), {code: 'ENOENT'}); }});
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({name: 'proof-surface', version: '1'});
  await client.connect(ct);
  const {tools} = await client.listTools();
  const call = async (name, args) => { calls.length = 0; const r = await client.callTool({name, arguments: args}); return {result: r, calls: [...calls]}; };
  return {server, client, tools, calls, call, close: () => client.close()};
}

export const textOf = r => r.content?.find(c => c.type === 'text')?.text ?? '';

// fast-check arbitrary for a JSON schema as published in tools/list. Optional properties are sometimes omitted.
export function arb(s, depth = 0) {
  if (!s || typeof s !== 'object') return fc.constant(undefined);
  if (s.enum) return fc.constantFrom(...s.enum);
  if (s.anyOf) return fc.oneof(...s.anyOf.map(x => arb(x, depth)));
  switch (s.type) {
    case 'string': {
      if (s.pattern) return fc.stringMatching(new RegExp(s.pattern)).filter(x => (s.maxLength === undefined || x.length <= s.maxLength) && (s.minLength === undefined || x.length >= s.minLength));
      if (s.format === 'uuid') return fc.uuid();
      return fc.string({minLength: s.minLength ?? 0, maxLength: Math.min(s.maxLength ?? 12, 12)}).map(x => x.length < (s.minLength ?? 0) ? x.padEnd(s.minLength, 'x') : x);
    }
    case 'integer': return fc.integer({min: s.minimum ?? -1000, max: Math.min(s.maximum ?? 100000, 100000)});
    case 'number': return fc.double({min: s.minimum ?? -1000, max: s.maximum ?? 1000, noNaN: true});
    case 'boolean': return fc.boolean();
    case 'array': return fc.array(arb(s.items, depth + 1), {minLength: s.minItems ?? 0, maxLength: Math.min(s.maxItems ?? 3, 3)});
    case 'object': {
      if (s.properties) {
        const req = new Set(s.required ?? []);
        const rec = {};
        for (const [k, v] of Object.entries(s.properties)) rec[k] = arb(v, depth + 1);
        return fc.record(rec, {requiredKeys: [...req]});
      }
      if (s.additionalProperties) {
        const keys = s.propertyNames?.enum ? fc.constantFrom(...s.propertyNames.enum) : fc.string({minLength: 1, maxLength: 6});
        return fc.dictionary(keys, arb(s.additionalProperties, depth + 1), {maxKeys: 3});
      }
      return fc.constant({});
    }
    default: return fc.constant(undefined);
  }
}

// Dec 5 2026. Several integration tests drove the service through the legacy toolset, removed in 0.19.0. compactClient wraps
// an MCP Client connected to the compact toolset so those tests keep their calls: a legacy tool name they use is sent as its
// compact replacement (the same local request; the map follows mcp-compact.mjs and the removed INV-SURFACE-19 mapping), and the
// one JSON text copy the compact toolset returns is parsed into structuredContent, which the legacy toolset used to fill.
const LEGACY_AS_COMPACT = {
  pcnx_patient_snapshots: a => ['pcnx_snapshots', a],
  pcnx_patient_profile: a => ['pcnx_patient_chart', {parts: ['profile'], ...a}],
  pcnx_patient_documents: a => ['pcnx_patient_chart', {parts: ['documents'], ...a}],
  pcnx_patient_loc: a => ['pcnx_patient_chart', {parts: ['loc'], ...a}],
  pcnx_patients: a => ['pcnx_patient_search', a],
  pcnx_document: a => ['pcnx_printout', a],
  pcnx_refresh: a => ['pcnx_report', {mode: 'refresh', ...a}],
  pcnx_census: a => ['pcnx_query', {domain: 'census', ...a}],
  pcnx_export: ({id, ...a}) => ['pcnx_job', {job_id: id, output: 'file', ...a}],
  pcnx_jobs: ({ids, ...a}) => ['pcnx_job', {job_ids: ids, ...a}],
  pcnx_source_readiness: a => ['pcnx_source_set', {...a, readiness: true}],
};
export function compactClient(client) {
  const callTool = client.callTool.bind(client);
  client.callTool = async ({name, arguments: args = {}}) => {
    let [n, a] = LEGACY_AS_COMPACT[name] ? LEGACY_AS_COMPACT[name](args) : [name, args];
    if (name === 'pcnx_job' && 'id' in a) { const {id, ...rest} = a; a = {job_id: id, ...rest}; }
    const r = await callTool({name: n, arguments: a});
    if (r.structuredContent !== undefined) throw new Error('the compact toolset returned structuredContent');
    return r.isError ? r : {...r, structuredContent: JSON.parse(r.content[0].text)};
  };
  return client;
}
