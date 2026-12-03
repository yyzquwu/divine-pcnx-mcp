// Support for prop-surface*.test.mjs (bug-history property tests, area SURFACE). Development-only: nothing in the service
// or the MCP process imports this file. Invented data only (000999-style IDs, invented site names).
import {Store, key} from './store.mjs';
import {fc} from './prop.mjs';
import {addDays} from './worklist-rules.mjs';

export const withStore = fn => { const s = new Store(':memory:'); try { return fn(s); } finally { s.close(); } };

// One saved snapshot, inserted the way the existing unit tests seed the store (batches + rows + a complete job).
let clock = 0;
export function seed(s, id, report, rows = [], {filters: extraFilters = {}, columns, ...extra} = {}) {
  const filters = {report, start_date: '2026-01-01', end_date: '2026-10-14', programs: ['ALL'], format: 'csv', ...extraFilters};
  const generated_at = new Date(Date.parse('2026-11-01T12:00:00Z') + ++clock * 1000).toISOString();
  const cols = columns ?? [...new Set(rows.flatMap(r => Object.keys(r)))].filter(k => k !== 'patid');
  const b = {id, report, filters, generated_at, records: rows.length, columns: cols, sha256: 'a'.repeat(64), empty: !rows.length, ...extra};
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), generated_at, JSON.stringify(b));
  s.save({id, filters, state: 'complete'});
  rows.forEach((r, i) => { const {patid, ...d} = r; s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, i, patid ?? '', '', '', '', null, JSON.stringify(d)); });
  return b;
}

// IDs that collide when leading zeros are ignored, and one that does not.
export const POOL = ['000999', '00999', '0999', '999', '000998'];
export const SITES = ['Cedar Alpha', 'Birch Beta'];
// Saved dates as PCNX writes them (M/D/YYYY), with the nasty cases: blank, text, impossible days, ISO form.
export const iso = fc.integer({min: -40, max: 40}).map(i => addDays('2026-10-14', i));
export const mdyOf = d => { const [y, m, dd] = d.split('-'); return `${+m}/${+dd}/${y}`; };
export const recorded = fc.oneof({weight: 8, arbitrary: iso.map(mdyOf)}, {weight: 1, arbitrary: iso},
  {weight: 2, arbitrary: fc.constantFrom('', '  ', null, 'n/a', '2/30/2026', '13/1/2026', '10/32/2026')});

// Shuffle with a fast-check-provided permutation key list.
export const permute = (xs, keys) => xs.map((x, i) => [keys[i % keys.length] + i / 1e6, x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

// A connected compact or legacy MCP surface with a recording API (like proof-surface-mcp-support.mjs `surface`, plus an
// injectable readFile for rendered previews). calls records every local API call with its options.
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {buildServer} from './mcp-server.mjs';
export async function mcpSurface(toolset, respond, readFile = async () => { throw Object.assign(new Error('no file'), {code: 'ENOENT'}); }) {
  const calls = [];
  const api = async (url, body, opts) => { calls.push({url, body: body === undefined ? undefined : structuredClone(body), opts: opts ? {...opts} : undefined}); return structuredClone(await respond(url, body, opts)); };
  const server = buildServer({api, toolset, readFile});
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({name: 'prop-surface', version: '1'});
  await client.connect(ct);
  const {tools} = await client.listTools();
  const call = async (name, args) => { calls.length = 0; const r = await client.callTool({name, arguments: args}); return {result: r, calls: [...calls]}; };
  return {server, client, tools, call, close: () => client.close()};
}
export const textOf = r => r.content?.find(c => c.type === 'text')?.text ?? '';
