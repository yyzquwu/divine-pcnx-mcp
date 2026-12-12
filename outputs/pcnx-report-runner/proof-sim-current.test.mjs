import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { validate } from './report.mjs';
import { currentSchedule, weekdaySchedule, shortSchedule } from './sim/replay-profile.mjs';

test('original benchmark schedules match the 42fd90b fixtures byte for byte', () => {
  const digest = fn => createHash('sha256').update(JSON.stringify(fn())).digest('hex');
  assert.equal(digest(weekdaySchedule), 'ce239ab32fda2cf096a8996cef3cff324d492cf9d5e8e72445e9078477b3b6dd');
  assert.equal(digest(shortSchedule), '573d227363e6e518054270fc5c1653eee52b4892eb9ff5a7bed2096266273768');
});

test('current weekday retains only scheduled waves and safe evidence', () => {
  const groups = currentSchedule();
  assert.deepEqual(groups, currentSchedule());
  assert.deepEqual(groups.map(g => g.caller), [
    'preflight-0635', 'db-build-0640', 'daily-pulls-0645', 'preflight-0705', 'caseload-0730',
    'rbh-auth-list-0815', 'dmc-auth-list-0825', 'preflight-0905', 'dashboard-census-0915',
    'dashboards-0930', 'db-capture-1000', 'preflight-1035', 'daily-pulls-1045',
    'projection-1115', 'roster-crosscheck-1215'
  ]);
  for (const g of groups) assert.equal(g.delay, (g.minute - 395) * 200);
  const calls = groups.flatMap(g => g.requests);
  assert.equal(calls.length, 68);
  assert.deepEqual([...new Set(calls.map(c => c.name))].sort(), [
    'pcnx_patient_chart', 'pcnx_query', 'pcnx_report', 'pcnx_sage_client_lookup', 'pcnx_source_set', 'pcnx_status'
  ]);
  assert.deepEqual(calls.filter(c => c.name === 'pcnx_patient_chart').map(c => c.args.parts), [['documents']]);
  for (const c of calls) if (c.name === 'pcnx_report') {
    const { limit, wait_ms, max_age_minutes, ...filters } = c.args;
    validate(filters);
  }
});

test('current daily set has contiguous 93-day coverage and morning-only county aid', () => {
  const [am, pm] = currentSchedule().filter(g => g.caller.startsWith('daily-pulls')).map(g => g.requests);
  assert.equal(pm.length, 14);
  assert.deepEqual(am.slice(0, -1), pm);
  assert.equal(am.at(-1).args.report, 'county-aid-code');
  for (const id of ['progress-note-status', 'provider-services-closed', 'provider-services-submitted']) {
    const windows = pm.filter(c => c.args.report === id).map(c => [c.args.start_date, c.args.end_date]);
    assert.deepEqual(windows, [
      ...(id === 'progress-note-status' ? [] : [['2026-12-01', '2026-12-11']]),
      ['2026-11-11', '2026-12-11'], ['2026-10-11', '2026-11-10'], ['2026-09-10', '2026-10-10']
    ]);
  }
});
