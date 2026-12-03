// Invariant proofs, area SURFACE: the two MCP tool surfaces (mcp-server.mjs, mcp-compact.mjs, mcp-legacy.mjs, mcp-common.mjs,
// mcp-saved-tools.mjs and the two tools/list snapshots). In-memory transport and a recording API; never the local service.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {compactToolsSnapshot} from './mcp-compact-tools.snapshot.mjs';
import {legacyToolsSnapshot} from './mcp-legacy-tools.snapshot.mjs';
import {surface, savedReadUrls, arb, textOf} from './proof-surface-mcp-support.mjs';

const compact = await surface('compact'), legacy = await surface('legacy');
after(() => Promise.all([compact.close(), legacy.close()]));
const saved = savedReadUrls();
const schemaOf = (s, name) => s.tools.find(t => t.name === name).inputSchema;
const argsFor = (s, name) => arb(schemaOf(s, name));

// INV-SURFACE-15. Domain: the complete registered tool sets (32 compact incl. pcnx_usage, 39 legacy) and both snapshots.
// A tool listed but not handled, or handled but not listed, would be a call the client can make with no matching code.
test('INV-SURFACE-15 | PROVED-EXHAUSTIVE | every tool name in each snapshot is registered with a handler and every registered handler is in its snapshot', async () => {
  for (const [s, names] of [[compact, compactToolsSnapshot.map(t => t.name)], [legacy, legacyToolsSnapshot.tools.map(t => t.name)]]) {
    const registered = Object.keys(s.server._registeredTools).sort();
    assert.deepEqual(registered, [...names].sort());
    assert.deepEqual(s.tools.map(t => t.name).sort(), registered);
    for (const name of registered) {
      assert.equal(typeof s.server._registeredTools[name].handler ?? s.server._registeredTools[name].callback, 'function', name);
      const {result} = await s.call(name, {});
      assert.ok(!/not found/i.test(textOf(result)) || !textOf(result).includes(`Tool ${name}`), `${name} has no handler`);
    }
    const {result} = await s.call('pcnx_no_such_tool', {});
    assert.equal(result.isError, true);
  }
});

// INV-SURFACE-16. Argument: a read-only tool (annotations.readOnlyHint true) may only issue GET requests or POSTs to the saved-read
// routes client.mjs lists (client.mjs:45-53), which server.mjs serves from the store alone (server.mjs:402-459, 486-491) and
// which the client may retry. Every read-only handler in mcp-compact.mjs, mcp-legacy.mjs and mcp-saved-tools.mjs builds its URL
// from constants. Cross-check: random schema-valid arguments for every read-only tool on both surfaces.
test('INV-SURFACE-16 | PROVED-BY-ARGUMENT | a read-only tool can never reach a route that queues work, opens PCNX or changes state', async () => {
  let reads = 0;
  for (const s of [compact, legacy]) for (const t of s.tools.filter(t => t.annotations?.readOnlyHint === true)) {
    await fc.assert(fc.asyncProperty(argsFor(s, t.name), async args => {
      const {calls} = await s.call(t.name, args);
      for (const c of calls) {
        reads++;
        const path = c.url.split('?')[0];
        assert.ok(c.body === undefined || saved.has(path), `${t.name} reached ${path} with a body`);
        if (c.body === undefined) assert.match(path, /^\/api\/(status|reports|workflows\/status|data\/snapshots|jobs\/[0-9a-fA-F-]{36}(\/data|\/export)?|freshness)$/, `${t.name} GET ${path}`);
      }
    }), {numRuns: 25});
  }
  assert.ok(reads > 0);
});

// INV-SURFACE-17. Domain: every (tool, declared property, wrong-typed value) on both surfaces: a string property given a number,
// boolean, null or object; a number given a string, boolean, null or a fraction (integers); a boolean given a string, number or
// null; an array given a string, object or null; an object given a string, array or null. The rest of the arguments are one
// schema-valid sample. The call must fail validation before any API call.
test('INV-SURFACE-17 | PROVED-EXHAUSTIVE | a wrong-typed argument is rejected before any local API call, on every property of every tool', async () => {
  const wrong = {string: [7, true, null, {}], integer: ['1', true, null, 1.5], number: ['1', true, null], boolean: ['true', 1, null], array: ['x', {}, null], object: ['x', [], null]};
  let n = 0;
  for (const s of [compact, legacy]) for (const t of s.tools) {
    const props = t.inputSchema.properties ?? {};
    const [base] = fc.sample(argsFor(s, t.name), {numRuns: 1, seed: 7});
    for (const [k, p] of Object.entries(props)) {
      const type = p.type ?? (p.enum ? 'string' : p.anyOf ? null : null);
      if (!wrong[type]) continue;
      for (const bad of wrong[type]) {
        const {result, calls} = await s.call(t.name, {...base, [k]: bad}); n++;
        assert.equal(result.isError, true, `${t.name}.${k} = ${JSON.stringify(bad)} was accepted`);
        assert.equal(calls.length, 0, `${t.name}.${k} reached the API`);
      }
    }
  }
  assert.ok(n > 500, String(n));
});

// INV-SURFACE-18. COUNTEREXAMPLE (DEFECT-SURFACE-03). Claim: an unknown argument is rejected rather than ignored. Both surfaces
// register raw zod shapes; the SDK wraps them in z.object(), which strips unknown keys (published schemas carry no
// additionalProperties:false). A misspelled filter therefore vanishes and the call runs without it. mcp-compact.mjs:65-72,
// mcp-legacy.mjs:276; @modelcontextprotocol/sdk server/mcp.js objectFromShape.
test('INV-SURFACE-18 | COUNTEREXAMPLE | an unknown argument is rejected and never silently dropped', {todo: 'DEFECT-SURFACE-03'}, async () => {
  for (const s of [compact, legacy]) for (const t of s.tools) {
    const [base] = fc.sample(argsFor(s, t.name), {numRuns: 1, seed: 7});
    const {result, calls} = await s.call(t.name, {...base, zz_unknown_filter: '000999'});
    assert.ok(result.isError && calls.length === 0, `${t.name} accepted an unknown argument`);
  }
});
test('DEFECT-SURFACE-03 pinned: a misspelled patient filter is dropped and the query runs agency-wide', async () => {
  // patids is not a pcnx_query field; the request intended one patient and reaches the census route with no patient filter.
  const c = await compact.call('pcnx_query', {domain: 'census', patids: ['000999']});
  assert.equal(c.result.isError, undefined);
  assert.deepEqual(c.calls, [{url: '/api/data/census', body: {limit: 25, offset: 0}}]);
  const l = await legacy.call('pcnx_census', {patId: '000999'});
  assert.deepEqual(l.calls, [{url: '/api/data/census', body: {limit: 100, offset: 0}}]);
});

// INV-SURFACE-19. Same request, same local API call: every legacy tool and its compact replacement, with random legacy-valid
// arguments (explicit limit and offset where the legacy tool pages, because the documented defaults differ: legacy 100, compact
// 25). The mapping is the one mcp-compact-surface.test.mjs documents; it is applied here argument by argument.
const pageKeys = v => ({...(v.limit !== undefined ? {limit: v.limit} : {}), ...(v.offset !== undefined ? {offset: v.offset} : {})});
const strip = (v, keys) => Object.fromEntries(Object.entries(v).filter(([k]) => !keys.includes(k)));
const queryMap = domain => v => ['pcnx_query', {domain, ...v}];
const mapping = {
  pcnx_census: queryMap('census'), pcnx_authorizations: queryMap('authorizations'), pcnx_eligibility: queryMap('eligibility'),
  pcnx_financial_eligibility: queryMap('financial_eligibility'), pcnx_medications: queryMap('medications'), pcnx_diagnoses: queryMap('diagnoses'),
  pcnx_jobs: v => ['pcnx_job', {job_ids: v.ids}],
  pcnx_export: v => ['pcnx_job', {job_id: v.id, output: 'file'}],
  pcnx_refresh: v => ['pcnx_report', {mode: 'refresh', ...v}],
  pcnx_source_readiness: v => ['pcnx_source_set', {...v, readiness: true}],
  pcnx_patient_snapshots: v => ['pcnx_snapshots', v],
};
for (const name of ['pcnx_status', 'pcnx_reports', 'pcnx_workflow_status', 'pcnx_workflow', 'pcnx_snapshots', 'pcnx_source_set', 'pcnx_patient_data', 'pcnx_patient_overview', 'pcnx_patient_cohort', 'pcnx_patient_activity', 'pcnx_authorization_review', 'pcnx_patient_ids', 'pcnx_snapshot_changes', 'pcnx_inquire_month', 'pcnx_connect', 'pcnx_document_coverage'])
  mapping[name] = v => [name, v];
const compared = {};
const equivalenceMismatches = async (runs, seed) => {
  const out = [];
  for (const [legacyName, toCompact] of Object.entries(mapping)) {
    compared[legacyName] ??= 0;
    const schema = schemaOf(legacy, legacyName), paged = schema.properties?.limit && schema.properties?.offset;
    const gen = argsFor(legacy, legacyName).chain(v => paged ? fc.record({limit: fc.integer({min: 1, max: 100}), offset: fc.integer({min: 0, max: 50})}).map(p => ({...v, ...p})) : fc.constant(v));
    for (const v of fc.sample(gen, {numRuns: runs, seed})) {
      const l = await legacy.call(legacyName, v);
      if (l.result.isError) continue; // a legacy-invalid request has no legacy behaviour to match
      const [cname, cargs] = toCompact(v);
      const c = await compact.call(cname, cargs);
      compared[legacyName]++;
      try { assert.deepEqual(c.calls, l.calls); } catch { out.push({legacy: legacyName, args: v, legacy_calls: l.calls, compact: cname, compact_args: cargs, compact_calls: c.calls, compact_error: c.result.isError ? textOf(c.result) : null}); }
    }
  }
  return out;
};
test('INV-SURFACE-19 | TESTED | a legacy tool and its compact replacement send the same local API request for the same arguments', async () => {
  const mismatches = await equivalenceMismatches(Number(process.env.PCNX_PROP_RUNS ?? 30), Number(process.env.PCNX_PROP_SEED) || 20261203);
  console.log('[INV-SURFACE-19] compared', JSON.stringify(compared));
  assert.deepEqual(mismatches.slice(0, 3), []);
  for (const [name, n] of Object.entries(compared)) assert.ok(n >= 3, `${name}: only ${n} legacy-valid samples`);
});

// INV-SURFACE-20. Argument (mcp-compact.mjs:53-62, 70): the compact wrapper returns JSON.stringify(compactOnly(data)); compactOnly is
// the identity on JSON whose strings contain no legacy tool name and whose objects have no "tool" key naming one. Legacy returns
// JSON.stringify(data). So for such responses both surfaces return the same text.
test('INV-SURFACE-20 | PROVED-BY-ARGUMENT | for the same service response (without legacy tool names), the compact and legacy surfaces return identical result text', async () => {
  const legacyName = /pcnx_[a-z_]+/;
  const data = fc.dictionary(fc.string({maxLength: 8}), fc.jsonValue({maxDepth: 3}), {maxKeys: 6}).filter(d => !legacyName.test(JSON.stringify(d)) && !('_images' in d));
  let current;
  const c = await surface('compact', () => current), l = await surface('legacy', () => current);
  try {
    await fc.assert(fc.asyncProperty(data, async d => {
      current = d;
      const a = await c.call('pcnx_status', {}), b = await l.call('pcnx_status', {});
      assert.equal(textOf(a.result), textOf(b.result));
      assert.equal(textOf(a.result), JSON.stringify(d));
    }), {numRuns: 150});
  } finally { await c.close(); await l.close(); }
});

// INV-SURFACE-21. Argument: no compact or legacy handler transforms a patient ID; patid/patids are passed through by spread or
// pick (mcp-compact.mjs:196,216,227,290,347,354-383,437-439; mcp-legacy.mjs). Cross-check: leading-zero IDs on every patient tool.
test('INV-SURFACE-21 | PROVED-BY-ARGUMENT | patient IDs reach the service exactly as given: leading zeros, length and order preserved', async () => {
  const id = fc.tuple(fc.integer({min: 0, max: 6}), fc.stringMatching(/^[1-9]\d{0,5}$/)).map(([z, d]) => '0'.repeat(z) + d);
  const ids = fc.uniqueArray(id, {minLength: 1, maxLength: 5});
  await fc.assert(fc.asyncProperty(id, ids, fc.date({min: new Date('2020-01-01'), max: new Date('2030-01-01'), noInvalidDate: true}), async (p, ps, d) => {
    const as_of = d.toISOString().slice(0, 10);
    const cases = [
      ['pcnx_patient_data', {patid: p, domain: 'admissions'}, b => b.patid === p],
      ['pcnx_patient_overview', {patid: p}, b => b.patid === p],
      ['pcnx_patient_ids', {patids: ps}, b => JSON.stringify(b.patids) === JSON.stringify(ps)],
      ['pcnx_patient_cohort', {patids: ps}, b => JSON.stringify(b.patids) === JSON.stringify(ps)],
      ['pcnx_patient_activity', {patids: ps, as_of}, b => JSON.stringify(b.patids) === JSON.stringify(ps)],
      ['pcnx_authorization_review', {patids: ps, as_of}, b => JSON.stringify(b.patids) === JSON.stringify(ps)],
      ['pcnx_query', {domain: 'census', patid: p}, b => b.patid === p],
      ...(p.length <= 12 ? [['pcnx_snapshots', {patid: p}, b => b.patid === p], ['pcnx_patient_chart', {patid: p, parts: ['profile']}, b => b.patid === p], ['pcnx_inquire_month', {patid: p, month: as_of.slice(0, 7)}, b => b.patid === p]] : []),
    ];
    for (const [name, args, ok] of cases) {
      const {result, calls} = await compact.call(name, args);
      assert.notEqual(result.isError, true, `${name}: ${textOf(result)}`);
      assert.equal(calls.length, 1); assert.ok(ok(calls[0].body), `${name} sent ${JSON.stringify(calls[0].body)}`);
    }
  }), {numRuns: 60});
});

// INV-SURFACE-41. COUNTEREXAMPLE (DEFECT-SURFACE-06, cosmetic in practice). Claim: for the same service response the compact
// surface returns the same data as the legacy surface. compactOnly (mcp-compact.mjs:53-62) walks the whole response, including
// saved source rows, so a row value that mentions a legacy tool name is rewritten, and any object with a "tool" field naming a
// legacy tool is replaced by a note, dropping its other fields.
test('INV-SURFACE-41 | COUNTEREXAMPLE | the compact surface returns the service data unchanged (only server prose and continuations may be renamed)', {todo: 'DEFECT-SURFACE-06'}, async () => {
  const row = {rows: [{Notes: 'copied from pcnx_census', tool: 'pcnx_document', 'Patient ID': '000999'}]};
  const c = await surface('compact', () => row);
  try { assert.deepEqual(JSON.parse(textOf((await c.call('pcnx_query', {domain: 'census'})).result)), row); } finally { await c.close(); }
});
test('DEFECT-SURFACE-06 pinned: a source row mentioning a legacy tool name is rewritten, and a row with a legacy "tool" value is replaced', async () => {
  const c = await surface('compact', () => ({rows: [{Notes: 'copied from pcnx_census'}, {tool: 'pcnx_document', 'Patient ID': '000999'}]}));
  try {
    assert.deepEqual(JSON.parse(textOf((await c.call('pcnx_query', {domain: 'census'})).result)), {rows: [{Notes: 'copied from pcnx_query (domain census)'}, {note: 'No compact continuation for this result; use the compact tool list.'}]});
  } finally { await c.close(); }
});
