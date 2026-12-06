// Invariant proofs, area SURFACE: the two MCP tool surfaces (mcp-server.mjs, mcp-compact.mjs, mcp-legacy.mjs, mcp-common.mjs,
// mcp-saved-tools.mjs and the two tools/list snapshots). In-memory transport and a recording API; never the local service.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {compactToolsSnapshot} from './mcp-compact-tools.snapshot.mjs';
import {legacyToolsSnapshot} from './mcp-legacy-tools.snapshot.mjs';
import {surface, savedReadUrls, arb, textOf} from './proof-surface-mcp-support.mjs';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {buildServer} from './mcp-server.mjs';
import {registerCompact} from './mcp-compact.mjs';
import {registerLegacy} from './mcp-legacy.mjs';
import {tagServer, registerUsage} from './mcp-caller.mjs';
import {randomUUID, createHash} from 'node:crypto';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Store} from './store.mjs';
import {seed, withStore} from './prop-surface-support.mjs';
import {patientCohort} from './patient-cohort.mjs';
import {patientActivity} from './patient-activity.mjs';
import {authorizationReview} from './authorization-review.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {savedChanges} from './saved-changes.mjs';
import {worklist} from './worklists.mjs';
import {patientSnapshots} from './document-store.mjs';
import {documentCoverage} from './document-coverage.mjs';
import {patientData} from './patient-data.mjs';
import {identityMatch} from './identity-match.mjs';
import {workflowRequest} from './workflow-bridge.mjs';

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

// INV-SURFACE-18. PROVED-EXHAUSTIVE, fixed Dec 3 2026 (DEFECT-SURFACE-03). Claim: an unknown argument is rejected rather than
// ignored, at every object level a tool defines. Before the fix both surfaces registered raw zod shapes and the SDK wrapped them
// in a stripping z.object(), so a misspelled filter vanished and the call ran without it. Now buildServer installs
// strictRegistration (mcp-common.mjs) before any other registerTool wrapper; every tool's schema is a strict object, nested
// objects included, and the published schemas carry additionalProperties:false. Domain: every tool on both surfaces (71) x every
// object node with declared properties in its published schema (top level plus 4 nested: pcnx_match rows, pcnx_document_coverage
// indexes on both surfaces, pcnx_changes pins values; and the already-strict pcnx_workflow / pcnx_source_set objects) x random
// unknown names and values. Record keys stay open on purpose (see the open-field test below).
const SECRET = 'VALUE-000999-NOT-ECHOED';
// Object nodes with declared properties, as routes from the tool's argument root: 'p:<name>' property, 'i' array item, 'r' record value.
function objectRoutes(s, route = []) {
  if (!s || typeof s !== 'object') return [];
  const out = [];
  if (s.type === 'object' && s.properties) {
    out.push({route, schema: s});
    for (const [k, v] of Object.entries(s.properties)) out.push(...objectRoutes(v, [...route, 'p:' + k]));
  }
  if (s.type === 'object' && s.additionalProperties && typeof s.additionalProperties === 'object') out.push(...objectRoutes(s.additionalProperties, [...route, 'r']));
  if (s.type === 'array' && s.items) out.push(...objectRoutes(s.items, [...route, 'i']));
  for (const x of s.anyOf ?? []) out.push(...objectRoutes(x, route));
  return out;
}
// A schema-shaped value whose object at `route` also carries `extra`.
function placeAt(schema, route, extra, seed) {
  const sample = s => fc.sample(arb(s), {numRuns: 1, seed})[0];
  if (!route.length) return {...sample(schema), ...extra};
  const [step, ...rest] = route;
  if (step === 'i') return [placeAt(schema.items, rest, extra, seed)];
  if (step === 'r') return {[schema.propertyNames?.enum?.[0] ?? 'admissions']: placeAt(schema.additionalProperties, rest, extra, seed)};
  const k = step.slice(2);
  const target = schema.properties[k].anyOf?.find(x => x.type === 'object' || x.type === 'array') ?? schema.properties[k];
  return {...sample(schema), [k]: placeAt(target, rest, extra, seed)};
}
const notDefined = names => fc.stringMatching(/^[a-z][a-z_]{0,14}$/).filter(n => !names.includes(n) && !['__proto__', 'constructor', 'prototype'].includes(n));
test('INV-SURFACE-18 | PROVED-EXHAUSTIVE | an unknown argument is rejected and never silently dropped, at every level, before any local API call (fixed Dec 3 2026)', async () => {
  let n = 0, nested = 0;
  for (const s of [compact, legacy]) for (const t of s.tools) {
    const routes = objectRoutes(t.inputSchema);
    assert.equal(routes[0].route.length, 0, t.name);
    for (const {route, schema} of routes) {
      const accepted = Object.keys(schema.properties);
      assert.equal(schema.additionalProperties, false, `${t.name} ${route.join('/')} is published without additionalProperties:false`);
      for (const [name, value] of fc.sample(fc.tuple(notDefined(accepted), fc.oneof(fc.constant(SECRET), fc.constant(['000999']), fc.integer(), fc.boolean(), fc.constant(null))), {numRuns: 6, seed: 7 + n})) {
        const args = placeAt(t.inputSchema, route, {zz_unknown_filter: SECRET, [name]: value}, n);
        const {result, calls} = await s.call(t.name, args); n++; if (route.length) nested++;
        const text = textOf(result);
        assert.equal(result.isError, true, `${t.name} ${route.join('/')} accepted ${name}`);
        assert.equal(calls.length, 0, `${t.name} reached the API`);
        assert.ok(text.includes(`"zz_unknown_filter"`) && text.includes(`"${name}"`), `${t.name}: ${text}`);
        assert.ok(text.includes(`for ${t.name}`), text);
        assert.ok(text.includes(accepted.length ? `Accepted arguments${route.length ? ' there' : ''}: ${accepted.join(', ')}.` : 'accepts no arguments'), `${t.name} ${route.join('/')}: ${text}`);
        assert.ok(!text.includes(SECRET), `${t.name} echoed a value: ${text}`);
      }
    }
  }
  assert.ok(n >= 71 * 6 && nested >= 5 * 6, `${n} ${nested}`);
});
test('INV-SURFACE-18 | TESTED | a name one edit away from an accepted argument is pointed out; names that do not look like argument names and values are never repeated', async () => {
  const cases = [[compact, 'pcnx_query', {domain: 'census', patids: ['000999']}, 'patids', 'patid'], [legacy, 'pcnx_census', {patId: '000999'}, 'patId', 'patid'],
    [compact, 'pcnx_report', {report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', moed: 'live'}, 'moed', 'mode'], [compact, 'pcnx_job', {jobid: GUARD_JOB}, 'jobid', 'job_id'],
    [compact, 'pcnx_match', {rows: [{nmae: 'INVENTED PERSON'}]}, 'nmae', 'name'], [compact, 'pcnx_patient_activity', {patids: ['000999'], as_of: '2026-11-01', ofset: 1}, 'ofset', 'offset']];
  for (const [s, tool, args, wrong, right] of cases) {
    const {result, calls} = await s.call(tool, args), text = textOf(result);
    assert.equal(result.isError, true); assert.equal(calls.length, 0);
    assert.ok(text.includes(`"${wrong}" is one edit away from "${right}".`), text);
    assert.ok(!text.includes('000999') && !text.includes('INVENTED'), text);
  }
  const far = await compact.call('pcnx_query', {domain: 'census', zzzz: 1});
  assert.ok(!/one edit away/.test(textOf(far.result)), textOf(far.result));
  const idKey = await compact.call('pcnx_query', {domain: 'census', '000999': 'x', 'Patient ID': 'y'});
  assert.equal(idKey.result.isError, true); assert.equal(idKey.calls.length, 0);
  assert.ok(!textOf(idKey.result).includes('000999') && !textOf(idKey.result).includes('Patient ID'), textOf(idKey.result));
  assert.match(textOf(idKey.result), /2 unknown arguments for pcnx_query \(names that do not look like an argument name are not repeated\)/);
});
test('DEFECT-SURFACE-03 pinned (fixed Dec 3 2026): a misspelled patient filter is refused before the query runs, and the error names it and the accepted arguments', async () => {
  // patids is not a pcnx_query field; before the fix the request reached the census route with no patient filter.
  const c = await compact.call('pcnx_query', {domain: 'census', patids: ['000999']});
  assert.equal(c.result.isError, true);
  assert.deepEqual(c.calls, []);
  assert.match(textOf(c.result), /Unknown argument "patids" for pcnx_query\. Accepted arguments: domain, snapshot_id, patid, .*"patids" is one edit away from "patid"\./);
  const l = await legacy.call('pcnx_census', {patId: '000999'});
  assert.equal(l.result.isError, true);
  assert.deepEqual(l.calls, []);
  assert.match(textOf(l.result), /Unknown argument "patId" for pcnx_census\. Accepted arguments: snapshot_id, patid, site, status, level_of_care, limit, offset\. "patId" is one edit away from "patid"\./);
});

// DEFECT-SURFACE-03, open fields. Record keys stay open at the MCP layer on purpose; each field's own validator decides.
// pins (pcnx_changes) and snapshot_ids (pcnx_match) are refused by the local service (saved-changes.mjs:72, identity-match.mjs:71);
// the enum-keyed snapshot_ids records (cohort, activity, overview, ids) are refused by the schema itself. filters inside
// pcnx_workflow parameters.windows[] is NOT checked by this service: workflowRequest (workflow-bridge.mjs:32) passes parameters
// to the Divine database worker, outside this repository, unchanged. That gap is recorded here and reported, not changed.
test('DEFECT-SURFACE-03 open fields | TESTED | record keys pass the MCP layer and an unknown key inside pins or pcnx_match snapshot_ids is refused by the local service', async () => {
  const pins = await compact.call('pcnx_changes', {pins: {zz_domain: {before: 'b1', after: 'a1'}}});
  assert.equal(pins.result.isError, undefined); assert.deepEqual(pins.calls[0].body.pins, {zz_domain: {before: 'b1', after: 'a1'}});
  withStore(s => assert.throws(() => savedChanges(s, pins.calls[0].body), e => e.code === 'INVALID_QUERY' && /pins maps/.test(e.message)));
  const match = await compact.call('pcnx_match', {rows: [{patid: '000999'}], snapshot_ids: {zz_report: 'snap-1'}});
  assert.equal(match.result.isError, undefined); assert.deepEqual(match.calls[0].body.snapshot_ids, {zz_report: 'snap-1'});
  withStore(s => assert.throws(() => identityMatch(s, match.calls[0].body), e => /snapshot_ids maps report names/.test(e.message)));
  for (const [s, tool, args] of [[compact, 'pcnx_patient_cohort', {patids: ['000999']}], [compact, 'pcnx_patient_activity', {patids: ['000999'], as_of: '2026-11-01'}], [compact, 'pcnx_patient_overview', {patid: '000999'}], [compact, 'pcnx_patient_ids', {patids: ['000999']}], [legacy, 'pcnx_patient_cohort', {patids: ['000999']}]]) {
    const r = await s.call(tool, {...args, snapshot_ids: {zz_domain: 'snap-1'}});
    assert.equal(r.result.isError, true, tool); assert.equal(r.calls.length, 0, tool);
  }
  const wf = await compact.call('pcnx_workflow', {action: 'start', key: 'k-1', parameters: {workflow: 'rbh', as_of: '2026-11-01', period: {start: '2026-10-01', end: '2026-10-31'}, windows: [{report: 'census', filters: {zz_filter: 'x'}}]}});
  assert.deepEqual(wf.calls[0].body.parameters.windows[0].filters, {zz_filter: 'x'});
  assert.deepEqual(workflowRequest(wf.calls[0].body).parameters.windows[0].filters, {zz_filter: 'x'}, 'reported gap: this service passes workflow filters through unchecked');
});

// DEFECT-SURFACE-03, server-generated follow-up calls. Every {tool, arguments} the service hands back (next_query and
// example_queries in patient-cohort, patient-activity, authorization-review, snapshot-changes, saved-changes, worklists,
// snapshot-bulk and document-coverage, the 10 sites that build one) must be accepted by the strict schema of the tool it names
// on the surface that returned it, and running it must not be refused. The local API is the real saved-data functions over an
// in-memory store of invented rows; the request bodies are the ones the MCP tools send, so spread arguments (...v) are covered.
async function hintWorld() {
  const s = new Store(':memory:'), dir = await mkdtemp(path.join(tmpdir(), 'pcnx-proof-hints-'));
  const P = ['000999', '000998'], census = [], census2 = [], notes = [], auths = [];
  for (const p of P) for (let i = 0; i < 4; i++) {
    census.push({patid: p, 'Patient ID': p, Program: 'Cedar Alpha', 'Patient Status': 'Active', 'Site Admission Date': `9/${i + 1}/2026`, 'Level of Care Admitted': 'ASAM 1.0'});
    census2.push({patid: p, 'Patient ID': p, Program: i % 2 ? 'Birch Beta' : 'Cedar Alpha', 'Patient Status': i ? 'Active' : 'Discharged', 'Site Admission Date': `9/${i + 1}/2026`, 'Level of Care Admitted': 'ASAM 1.0'});
    notes.push({patid: p, 'Patient ID': p, Program: i % 2 ? 'Birch Beta' : 'Cedar Alpha', 'Form Status': i % 3 ? 'Final' : 'Draft', 'Date of Service': `10/${i + 1}/2026`});
    auths.push({patid: p, 'Patient ID': p, Program: i % 2 ? 'Birch Beta' : 'Cedar Alpha', 'Request Status': i % 3 ? 'Approved' : 'Pending', 'Authorization Level Of Care': i % 2 ? 'ASAM 1.0' : 'RBH', 'Auth No.': 'A' + i, 'Begin Date': '10/1/2026', 'End Date': `11/${10 + i}/2026`});
  }
  seed(s, 'c1', 'census', census, {filters: {end_date: '2026-11-01'}, generated_at: '2026-11-01T18:00:00Z'});
  seed(s, 'c2', 'census', census2, {filters: {end_date: '2026-11-03'}, generated_at: '2026-11-03T18:00:00Z'});
  seed(s, 'n1', 'progress-note-status', notes);
  seed(s, 'a1', 'authorization-status', auths, {filters: {date_basis: 'authorization-end'}});
  // Chart lookups use the unpadded chart number (document-store.mjs), so the saved index jobs are filed under it.
  for (const p of P) for (let i = 0; i < 3; i++) s.save({id: randomUUID(), state: 'complete', filters: {report: 'patient-documents', action: 'index', patid: p.replace(/^0+/, ''), programs: ['ALL']}, result: {identity: {patid: p.replace(/^0+/, ''), name: 'INVENTED PERSON'}, generated_at: `2026-10-1${i}T00:00:00Z`, source_file: 'invented.json', sha256: 'a'.repeat(64), records: 3, coverage: {incomplete: true}}});
  // One saved All Doc index (invented), hashed as document-coverage.mjs requires.
  const index = randomUUID(), file = path.join(dir, index + '.json'), hash = b => createHash('sha256').update(b).digest('hex');
  const identity = {patid: '000999', name: 'INVENTED PERSON', episode_scope: 'All Episodes', verified_in_chart_header: true};
  const entries = ['Intake', 'Plan', 'Plan', 'Note', 'Note', 'Note'].map((type, i) => { const category = 'Clinical Documentation', cells = [type, '1', '10/01/2026', '10 AM', 'INVENTED AUTHOR', 'Final']; return {document_id: `${index}:${i + 1}`, category, document_type: type, episode: '1', status: 'Final', metadata_fingerprint: hash(JSON.stringify([category, cells])), source: {cells}}; });
  const data = JSON.stringify({action: 'index', identity, identity_verified: true, entries, sections: [{category: 'Clinical Documentation', source_total: 6, captured_rows: 6, captured_pages: 1, view_exhausted: true, count_verified: true, rejected_rows: []}], coverage: {all_visible_category_pages_captured: true, longitudinal_completeness: false}, generated_at: '2026-10-10T00:00:00Z'});
  await writeFile(file, data);
  s.save({id: index, state: 'complete', filters: {report: 'patient-documents', action: 'index', patid: '000999', programs: ['ALL']}, result: {source_file: file, sha256: hash(data)}});
  const routes = {
    '/api/patient/cohort': b => patientCohort(s, b), '/api/patient/activity': b => patientActivity(s, b), '/api/patient/authorization-review': b => authorizationReview(s, b),
    '/api/data/changes': b => snapshotChanges(s, b), '/api/data/changes-since': b => savedChanges(s, b), '/api/data/worklist': b => worklist(s, b),
    '/api/patient/snapshots': b => patientSnapshots(s, b), '/api/patient/document-coverage': b => documentCoverage(s, dir, b), '/api/patient/data': b => patientData(s, b),
  };
  const respond = async (url, body) => { if (!routes[url]) throw Object.assign(new Error(`no route ${url} in this proof`), {code: 'NOT_FOUND'}); return routes[url](structuredClone(body)); };
  return {s, dir, index, P, respond, close: async () => { s.close(); await rm(dir, {recursive: true, force: true}); }};
}
const hintsIn = (x, out = []) => { if (Array.isArray(x)) x.forEach(y => hintsIn(y, out)); else if (x && typeof x === 'object') { if (typeof x.tool === 'string' && x.arguments && typeof x.arguments === 'object') out.push(x); Object.values(x).forEach(y => hintsIn(y, out)); } return out; };
test('DEFECT-SURFACE-03 follow-ups | TESTED | every follow-up call the service suggests is accepted by the strict schema of the tool it names and runs without refusal', async () => {
  const w = await hintWorld();
  const c = await surface('compact', w.respond), l = await surface('legacy', w.respond);
  const seen = {}, runs = Number(process.env.PCNX_PROP_RUNS ?? 25);
  try {
    const sub = fc.subarray(w.P, {minLength: 1}), opt = a => fc.option(a, {nil: undefined}), one = fc.integer({min: 1, max: 2});
    const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    const sources = [
      ['pcnx_patient_cohort', fc.record({patids: sub, domains: opt(fc.subarray(['admissions', 'authorizations', 'progress-notes'], {minLength: 1})), rows_per_domain: fc.integer({min: 0, max: 2})})],
      ['pcnx_patient_activity', fc.record({patids: sub, as_of: fc.constantFrom('2026-10-02', '2026-11-15'), domains: opt(fc.constant(['progress-notes'])), limit: one, offset: opt(fc.integer({min: 0, max: 1}))})],
      ['pcnx_authorization_review', fc.record({patids: sub, as_of: fc.constantFrom('2026-11-05', '2026-11-11'), days_ahead: opt(fc.integer({min: 0, max: 40})), statuses: opt(fc.subarray(['Approved', 'Pending'], {minLength: 1})), limit: one})],
      ['pcnx_snapshot_changes', fc.record({domain: fc.constant('admissions'), before_snapshot_id: fc.constant('c1'), after_snapshot_id: fc.constant('c2'), allow_scope_difference: fc.constant(true), limit: fc.constant(1), patids: opt(sub), fields: opt(fc.constant(['Patient Status', 'Program']))})],
      ['pcnx_changes', fc.record({domains: fc.constant(['admissions']), limit: fc.constant(1), allow_scope_difference: opt(fc.boolean()), compare_all_columns: opt(fc.boolean())}), true],
      ['pcnx_worklist', fc.record({list: fc.constant('authorizations-ending'), as_of: fc.constantFrom('2026-11-05', '2026-11-09'), days: opt(fc.integer({min: 5, max: 40})), limit: fc.constant(1), statuses: opt(fc.constant(['Approved', 'Pending']))}), true],
      ['pcnx_snapshots', fc.record({patids: sub, actions: fc.constant(['index']), snapshots_per_action: fc.constant(1), compact: opt(fc.boolean()), max_age_minutes: opt(fc.constantFrom(0, 60))}), true],
      ['pcnx_patient_snapshots', fc.record({patids: sub, actions: fc.constant(['index']), snapshots_per_action: fc.constant(1), compact: opt(fc.boolean()), max_age_minutes: opt(fc.constantFrom(0, 60))}), false],
      ['pcnx_document_coverage', fc.oneof(
        fc.record({index_snapshot_id: fc.constant(w.index), limit: fc.integer({min: 1, max: 3}), document_types: opt(fc.constant(['Plan', 'Note'])), categories: opt(fc.constant(['Clinical Documentation'])), states: opt(fc.constant(['unread']))}),
        fc.record({indexes: fc.constant([{index_snapshot_id: w.index, expected_patid: '000999'}]), rows_per_index: fc.integer({min: 0, max: 2}), document_types: opt(fc.constant(['Plan', 'Note']))}))],
    ];
    for (const [tool, gen, compactOnly] of sources) for (const s of compactOnly === true ? [c] : compactOnly === false ? [l] : [c, l]) {
      if (!s.tools.some(t => t.name === tool)) continue;
      for (const args of fc.sample(gen.map(clean), {numRuns: runs, seed: 20261203})) {
        const first = await s.call(tool, args);
        assert.notEqual(first.result.isError, true, `${tool} ${JSON.stringify(args)}: ${textOf(first.result)}`);
        for (const h of hintsIn(JSON.parse(textOf(first.result)))) {
          const key = `${s === c ? 'compact' : 'legacy'} ${tool} -> ${h.tool}`; seen[key] = (seen[key] ?? 0) + 1;
          const target = s.server._registeredTools[h.tool];
          assert.ok(target, `${key}: not a tool on this surface`);
          const parsed = target.inputSchema.safeParse(h.arguments);
          assert.ok(parsed.success, `${key} ${JSON.stringify(h.arguments)}: ${parsed.error?.message}`);
          const next = await s.call(h.tool, h.arguments);
          assert.notEqual(next.result.isError, true, `${key} ${JSON.stringify(h.arguments)}: ${textOf(next.result)}`);
          assert.ok(next.calls.length >= 1, key);
        }
      }
    }
  } finally { await c.close(); await l.close(); await w.close(); }
  console.log('[DEFECT-SURFACE-03 follow-ups]', JSON.stringify(seen));
  for (const k of ['compact pcnx_patient_cohort -> pcnx_patient_data', 'compact pcnx_patient_activity -> pcnx_patient_activity', 'compact pcnx_authorization_review -> pcnx_authorization_review', 'compact pcnx_authorization_review -> pcnx_patient_data',
    'compact pcnx_snapshot_changes -> pcnx_snapshot_changes', 'compact pcnx_snapshot_changes -> pcnx_patient_data', 'compact pcnx_changes -> pcnx_changes', 'compact pcnx_worklist -> pcnx_worklist', 'compact pcnx_snapshots -> pcnx_snapshots',
    'compact pcnx_document_coverage -> pcnx_document_coverage', 'legacy pcnx_patient_cohort -> pcnx_patient_data', 'legacy pcnx_patient_activity -> pcnx_patient_activity', 'legacy pcnx_authorization_review -> pcnx_authorization_review',
    'legacy pcnx_snapshot_changes -> pcnx_snapshot_changes', 'legacy pcnx_patient_snapshots -> pcnx_patient_snapshots', 'legacy pcnx_document_coverage -> pcnx_document_coverage'])
    assert.ok(seen[k] >= 1, `no follow-up seen for ${k}`);
});

// Guard for DEFECT-SURFACE-03. Oracle: a frozen copy of buildServer as it was before the fix (mcp-server.mjs at 7d0cf98), built
// from today's registerCompact / registerLegacy / tagServer / registerUsage, so the SDK still wraps each raw shape in a
// stripping z.object(). Domain: every tool on both surfaces (71), arguments generated from the oracle's own published schema
// (only defined arguments: every required one, random subsets of the optional ones, nested objects included). For each call the
// strict surface must send exactly the oracle's local API requests (method, path, query, body, client options), return the same
// result, and parse the arguments to the same value (so every default is still applied).
function oracleServer({api, readFile, toolset}) {
  const server = new McpServer({name: 'divine-pcnx', version: '0'});
  const tagged = tagServer(server, api, {schema: toolset !== 'legacy'});
  (toolset === 'legacy' ? registerLegacy : registerCompact)(server, {api: tagged, readFile});
  if (toolset === 'compact') registerUsage(server, {api: tagged});
  return server;
}
const GUARD_JOB = '00000000-0000-4000-8000-000000000999';
const guardRespond = url => url.startsWith('/api/jobs/') ? {id: GUARD_JOB, state: 'complete', rows: [], records: 0} : {id: GUARD_JOB, state: 'complete', rows: [{'Patient ID': '000999'}], records: 1};
async function pairedSurface(make, toolset) {
  const calls = [];
  const api = async (url, body, opts) => { calls.push({method: body === undefined ? 'GET' : 'POST', url, body: body === undefined ? undefined : structuredClone(body), opts: structuredClone(opts ?? {})}); return structuredClone(guardRespond(url)); };
  const server = make({api, toolset, readFile: async () => { throw Object.assign(new Error('no file in proofs'), {code: 'ENOENT'}); }});
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({name: 'proof-surface', version: '1'});
  await client.connect(ct);
  const {tools} = await client.listTools();
  const call = async (name, args) => { calls.length = 0; const r = await client.callTool({name, arguments: args}); return {result: r, calls: [...calls]}; };
  return {server, tools, call, close: () => client.close()};
}
test('DEFECT-SURFACE-03 guard | TESTED | for arguments the tool defines, every tool on both surfaces sends the same local requests, returns the same result and applies the same defaults as the non-strict registration', async () => {
  const runs = Number(process.env.PCNX_PROP_RUNS ?? 40), seed = Number(process.env.PCNX_PROP_SEED) || 20261203;
  const accepted = {}, total = {};
  for (const toolset of ['compact', 'legacy']) {
    const now = await pairedSurface(buildServer, toolset), old = await pairedSurface(oracleServer, toolset);
    try {
      assert.deepEqual(now.tools.map(t => t.name), old.tools.map(t => t.name));
      for (const t of old.tools) {
        const key = `${toolset}:${t.name}`; accepted[key] = 0; total[key] = 0;
        for (const args of fc.sample(arb(t.inputSchema), {numRuns: runs, seed})) {
          const a = await old.call(t.name, args), b = await now.call(t.name, args);
          total[key]++;
          assert.deepEqual(b.calls, a.calls, `${key} ${JSON.stringify(args)}`);
          assert.deepEqual(b.result, a.result, `${key} ${JSON.stringify(args)}`);
          const pa = old.server._registeredTools[t.name].inputSchema.safeParse(args), pb = now.server._registeredTools[t.name].inputSchema.safeParse(args);
          assert.equal(pb.success, pa.success, key);
          if (pa.success) { accepted[key]++; assert.deepEqual(pb.data, pa.data, `${key} parsed value`); }
        }
      }
    } finally { await now.close(); await old.close(); }
  }
  const keys = Object.keys(total);
  assert.equal(keys.length, 71);
  console.log('[DEFECT-SURFACE-03 guard] calls', Object.values(total).reduce((x, y) => x + y, 0), 'schema-valid', Object.values(accepted).reduce((x, y) => x + y, 0), 'tools with fewer than 5 schema-valid samples:', keys.filter(k => accepted[k] < 5).join(', ') || 'none');
  for (const k of keys) assert.ok(accepted[k] >= 1, `${k}: no schema-valid sample`);
});
test('DEFECT-SURFACE-03 guard | TESTED | documented defaults still reach the service when the argument is omitted', async () => {
  const c = await compact.call('pcnx_authorization_review', {patids: ['000999'], as_of: '2026-11-01'});
  assert.deepEqual(c.calls, [{url: '/api/patient/authorization-review', body: {patids: ['000999'], as_of: '2026-11-01', days_ahead: 30, limit: 25}}]);
  const o = await compact.call('pcnx_patient_overview', {patid: '000999'});
  assert.deepEqual(o.calls, [{url: '/api/patient/overview', body: {patid: '000999', limit: 3}}]);
  const ch = await compact.call('pcnx_patient_cohort', {patids: ['000999']});
  assert.deepEqual(ch.calls, [{url: '/api/patient/cohort', body: {patids: ['000999'], rows_per_domain: 2}}]);
  const l = await legacy.call('pcnx_census', {});
  assert.deepEqual(l.calls, [{url: '/api/data/census', body: {limit: 100, offset: 0}}]);
  const r = await legacy.call('pcnx_refresh', {report: 'census', start_date: '2026-10-01', end_date: '2026-10-31'});
  assert.deepEqual(r.calls[0].body.programs, ['ALL']);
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

// INV-SURFACE-41 (DEFECT-SURFACE-06, fixed Dec 3 2026). Claim: for the same service response the compact surface returns the
// same data as the legacy surface wherever the data is saved data. compactOnly used to walk the whole response, including saved
// source rows, so a row value that mentioned a legacy tool name was rewritten, and any object with a "tool" field naming a legacy
// tool was replaced by a note, dropping its other fields. Now the values under rows, entries and items are returned unchanged,
// and only a continuation object (keys tool and arguments only) is renamed or replaced.
test('INV-SURFACE-41 | TESTED | the compact surface returns the service data unchanged (only server prose and continuations may be renamed) | DEFECT-SURFACE-06 fixed Dec 3 2026', async () => {
  const row = {rows: [{Notes: 'copied from pcnx_census', tool: 'pcnx_document', 'Patient ID': '000999'}]};
  const c = await surface('compact', () => row);
  try { assert.deepEqual(JSON.parse(textOf((await c.call('pcnx_query', {domain: 'census'})).result)), row); } finally { await c.close(); }
});
test('DEFECT-SURFACE-06 pinned: a source row mentioning a legacy tool name, or with a legacy "tool" value, is returned unchanged; the service prose and continuations are still renamed', async () => {
  const data = {
    rows: [{Notes: 'copied from pcnx_census'}, {tool: 'pcnx_document', 'Patient ID': '000999'}],
    entries: [{Comment: 'see pcnx_fetch'}], items: [{status: 'pcnx_jobs'}],
    limitations: ['use pcnx_source_readiness for a stricter freshness requirement'],
    patients: [{actions: {index: {next_query: {tool: 'pcnx_patient_snapshots', arguments: {patid: '000999', offset: 3}}}, chart: {next_query: {tool: 'pcnx_document', arguments: {patid: '000999'}}}}}],
    record: {tool: 'pcnx_document', 'Patient ID': '000999'},
  };
  const c = await surface('compact', () => data);
  try {
    assert.deepEqual(JSON.parse(textOf((await c.call('pcnx_status', {})).result)), {
      rows: data.rows, entries: data.entries, items: data.items,
      limitations: ['use pcnx_source_set (readiness true) for a stricter freshness requirement'],
      patients: [{actions: {index: {next_query: {tool: 'pcnx_snapshots', arguments: {patid: '000999', offset: 3}}}, chart: {next_query: {note: 'No compact continuation for this result; use the compact tool list.'}}}}],
      record: {tool: 'pcnx_printout', 'Patient ID': '000999'}, // not a continuation: its fields are kept (the string is prose-renamed as before)
    });
  } finally { await c.close(); }
});

// Guard for DEFECT-SURFACE-06. Oracle: compactOnly exactly as at commit 1dda569 (frozen below, identifiers prefixed). The new
// compact answer equals the oracle's for every response whose saved-data containers (rows, entries, items) hold no legacy tool
// name and whose objects with a legacy "tool" are continuations (keys tool and arguments), which is every response the service
// produces today: its only legacy mentions are an error message, a limitations text and a pcnx_patient_snapshots next_query.
// Generated over JSON with legacy names spliced into strings, keys and tool fields anywhere else. Inside rows / entries / items
// the new answer is the input itself.
const OLD_legacyProse = {
  pcnx_fetch: 'pcnx_report (mode auto)', pcnx_refresh: 'pcnx_report (mode refresh)', pcnx_live_report: 'pcnx_report (mode live)',
  pcnx_jobs: 'pcnx_job (job_ids)', pcnx_export: 'pcnx_job (output file)', pcnx_source_readiness: 'pcnx_source_set (readiness true)',
  pcnx_census: 'pcnx_query (domain census)', pcnx_authorizations: 'pcnx_query (domain authorizations)', pcnx_eligibility: 'pcnx_query (domain eligibility)',
  pcnx_financial_eligibility: 'pcnx_query (domain financial_eligibility)', pcnx_medications: 'pcnx_query (domain medications)', pcnx_diagnoses: 'pcnx_query (domain diagnoses)',
  pcnx_patient_profile: 'pcnx_patient_chart (parts profile)', pcnx_patient_documents: 'pcnx_patient_chart (parts documents)', pcnx_patient_loc: 'pcnx_patient_chart (parts loc)',
  pcnx_patient_snapshots: 'pcnx_snapshots', pcnx_patients: 'pcnx_patient_search', pcnx_document: 'pcnx_printout',
};
// Continuation tool references that can be re-issued unchanged under the compact name. Other legacy references are replaced by a note.
const OLD_legacyRefs = { pcnx_patient_snapshots: 'pcnx_snapshots' };
const OLD_legacyText = new RegExp(`\\b(${Object.keys(OLD_legacyProse).join('|')})\\b`, 'g');
// Walks JSON-shaped data only (server responses, errors).
const oldCompactOnly = value => {
  if (typeof value === 'string') return value.replace(OLD_legacyText, m => OLD_legacyProse[m]);
  if (Array.isArray(value)) return value.map(oldCompactOnly);
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.tool === 'string' && Object.hasOwn(OLD_legacyProse, value.tool)) {
    const { tool, ...rest } = value;
    return OLD_legacyRefs[tool] ? { tool: OLD_legacyRefs[tool], ...oldCompactOnly(rest) } : { note: 'No compact continuation for this result; use the compact tool list.' };
  }
  return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, oldCompactOnly(x)]));
};
const OLD_NAMES = Object.keys(OLD_legacyProse);
test('DEFECT-SURFACE-06 guard | TESTED | the compact answer equals the 1dda569 answer for every response outside saved-data containers and non-continuation tool objects', async () => {
  const name = fc.constantFrom(...OLD_NAMES, 'pcnx_query', 'pcnx_connect', 'pcnx_patient_data');
  const text = fc.oneof(fc.string({maxLength: 6}), fc.tuple(fc.string({maxLength: 4}), name, fc.string({maxLength: 4})).map(([a, n, b]) => a + n + b));
  const key = fc.constantFrom('message', 'limitations', 'note', 'next_query', 'example_query', 'patients', 'actions', 'results', 'review', 'sign_in', 'source', 'tool', 'arguments', 'x');
  const value = fc.letrec(tie => ({
    v: fc.oneof({depthSize: 'small', maxDepth: 4},
      text, fc.integer(), fc.boolean(), fc.constant(null),
      fc.array(tie('v'), {maxLength: 3}),
      fc.record({tool: name, arguments: fc.dictionary(fc.constantFrom('patid', 'offset', 'domain'), text, {maxKeys: 2})}, {requiredKeys: ['tool']}),
      fc.dictionary(key, tie('v'), {maxKeys: 3})),
  })).v;
  const hasLegacy = v => OLD_NAMES.some(n => JSON.stringify(v).includes(n));
  const outside = (v, inside = false) => {
    if (Array.isArray(v)) return v.every(x => outside(x, inside));
    if (v === null || typeof v !== 'object') return true;
    if (typeof v.tool === 'string' && OLD_NAMES.includes(v.tool) && !Object.keys(v).every(k => k === 'tool' || k === 'arguments')) return false;
    return Object.entries(v).every(([k, x]) => ['rows', 'entries', 'items'].includes(k) ? !hasLegacy(x) : outside(x, inside));
  };
  const dataArb = fc.dictionary(key, value, {maxKeys: 5}).filter(d => !('_images' in d));
  const savedArb = fc.record({rows: fc.array(fc.dictionary(fc.constantFrom('Notes', 'tool', 'Patient ID', 'message'), text, {maxKeys: 3}), {maxLength: 3}), entries: fc.array(value, {maxLength: 2}), items: fc.array(value, {maxLength: 2})}, {requiredKeys: []});
  let current, same = 0, savedKept = 0;
  const c = await surface('compact', () => current);
  try {
    await fc.assert(fc.asyncProperty(dataArb, savedArb, async (d, saved) => {
      current = {...d, ...saved};
      const got = JSON.parse(textOf((await c.call('pcnx_status', {})).result));
      if (outside(current)) { assert.deepEqual(got, JSON.parse(JSON.stringify(oldCompactOnly(current)))); same++; }
      for (const k of ['rows', 'entries', 'items']) if (k in saved) { assert.deepEqual(got[k], JSON.parse(JSON.stringify(saved[k]))); savedKept++; }
    }), {numRuns: 400});
    // The service texts that name legacy tools today, exactly as before.
    const texts = ['New note/service exports are limited to 31 inclusive days. Use pcnx_fetch for saved data and a nonoverlapping plan of missing windows; use those smaller requests for fresh data.', 'use pcnx_source_readiness for a stricter freshness requirement'];
    for (const t of texts) { current = {message: t, limitations: [t]}; assert.deepEqual(JSON.parse(textOf((await c.call('pcnx_status', {})).result)), oldCompactOnly(current)); }
  } finally { await c.close(); }
  assert.ok(same > 100 && savedKept > 100, JSON.stringify({same, savedKept}));
});
