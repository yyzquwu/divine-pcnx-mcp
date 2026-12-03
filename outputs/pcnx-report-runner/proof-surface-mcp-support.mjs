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

// A connected compact or legacy surface. calls records every local API call; respond(url, body) gives the answer.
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
