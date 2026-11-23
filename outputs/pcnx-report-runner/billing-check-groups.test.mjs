import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sharedFixture } from './billing-fixture.mjs';
import { billingFilters, exportBilling, backfillCapture } from './billing-export.mjs';
import { MAX_CHECKS } from './billing-expected.mjs';
import { DEFAULT_MAX_CHECKS, MAX_CHECKS_CEILING, checkLimits, configureCheckGroups, checkGroupConfig, jobCheckLimits, checkGroups, groupsPartial, groupStopNote, acceptPaddedEmpty, jobDeadline, groupDeadline } from './billing-check-groups.mjs';
import { JOB_BUDGET_MS } from './billing-export.mjs';

// Workstream I: Check/EFT jobs above 25 checks run in consecutive groups. All data is synthetic: fictional check numbers only.
const TODAY = '2026-10-23';
const req = () => billingFilters({ report: 'check-eft', start_date: '2026-07-01', end_date: '2026-10-22' }, TODAY);
const labels = n => Array.from({ length: n }, (_, i) => String(1001 + i));
const run = async (t, n, deps = {}, over = {}) => {
  const f = await sharedFixture(t, { checks: labels(n), ...over }), messages = [];
  let out, err;
  try { out = await exportBilling(f.r, req(), `groups-${n}`, m => messages.push(m), deps); } catch (e) { err = e; }
  return { f, out, err, messages };
};

// ---- Pure rules ---------------------------------------------------------------------------------------------------------
test('defaults: group size is the old 25-check limit, a job exports up to 100 checks, the ceiling is 150', () => {
  assert.equal(MAX_CHECKS, 25);
  configureCheckGroups({});
  assert.deepEqual(checkGroupConfig(), { max_checks: DEFAULT_MAX_CHECKS, group_size: 25, accept_padded_empty: false, source: 'default', errors: [] });
  assert.deepEqual(jobCheckLimits(undefined), { max_checks: 100, group_size: 25 });
  assert.equal(MAX_CHECKS_CEILING, 150);
});

test('config.json check_eft_max_checks / check_eft_group_size: valid values apply, invalid ones keep the default and are listed', () => {
  try {
    assert.deepEqual(configureCheckGroups({ check_eft_max_checks: 60, check_eft_group_size: 20 }), { max_checks: 60, group_size: 20, accept_padded_empty: false, source: 'config', errors: [] });
    // Review item 6: check_eft_accept_padded_empty is a strict boolean, default false; a bad value keeps false and is listed.
    assert.equal(configureCheckGroups({ check_eft_accept_padded_empty: true }).accept_padded_empty, true); assert.equal(acceptPaddedEmpty(), true);
    for (const bad of ['true', 1, null, {}]) { const c = configureCheckGroups({ check_eft_accept_padded_empty: bad }); assert.equal(c.accept_padded_empty, false, JSON.stringify(bad)); assert.match(c.errors[0], /check_eft_accept_padded_empty must be true or false/); assert.equal(acceptPaddedEmpty(), false); }
    assert.equal(configureCheckGroups({ check_eft_accept_padded_empty: false }).accept_padded_empty, false);
    configureCheckGroups({ check_eft_max_checks: 60, check_eft_group_size: 20 }); assert.deepEqual(jobCheckLimits(undefined), { max_checks: 60, group_size: 20 });
    for (const [v, k] of [[{ check_eft_max_checks: 151 }, 'max_checks'], [{ check_eft_max_checks: 0 }, 'max_checks'], [{ check_eft_max_checks: '50' }, 'max_checks'], [{ check_eft_max_checks: 2.5 }, 'max_checks'],
      [{ check_eft_group_size: 26 }, 'group_size'], [{ check_eft_group_size: 0 }, 'group_size'], [{ check_eft_group_size: null }, 'group_size']]) {
      const c = configureCheckGroups(v);
      assert.deepEqual([c.max_checks, c.group_size], [100, 25], JSON.stringify(v)); assert.equal(c.errors.length, 1); assert.match(c.errors[0], new RegExp(`check_eft_${k}`));
    }
    assert.deepEqual(configureCheckGroups(null).errors, []);
    assert.deepEqual(checkLimits({ max_checks: 150, group_size: 1 }), { max_checks: 150, group_size: 1 });
    const errs = []; assert.deepEqual(checkLimits('x', errs), { max_checks: 100, group_size: 25 }); assert.equal(errs.length, 1);
  } finally { configureCheckGroups({}); }
});

test('checkGroups: consecutive groups of 25; 25 or fewer checks is one group', () => {
  assert.deepEqual(checkGroups(0, 25), [{ group: 1, of: 1, from: 1, to: 0 }]);
  assert.deepEqual(checkGroups(25, 25), [{ group: 1, of: 1, from: 1, to: 25 }]);
  assert.deepEqual(checkGroups(26, 25), [{ group: 1, of: 2, from: 1, to: 25 }, { group: 2, of: 2, from: 26, to: 26 }]);
  assert.deepEqual(checkGroups(50, 25).map(g => [g.from, g.to]), [[1, 25], [26, 50]]);
  assert.deepEqual(checkGroups(101, 25).map(g => [g.group, g.from, g.to]), [[1, 1, 25], [2, 26, 50], [3, 51, 75], [4, 76, 100], [5, 101, 101]]);
  assert.throws(() => checkGroups(3, 0)); assert.throws(() => checkGroups(-1, 25));
  assert.equal(groupsPartial(25, 25, 7), null, 'a single group adds nothing to the partial');
  assert.deepEqual(groupsPartial(60, 25, 30), { size: 25, count: 3, completed: 1, failed_group: 2, failed_range: { from: 26, to: 50 } });
  assert.deepEqual(groupsPartial(60, 25, 0), { size: 25, count: 3, completed: 3, failed_group: null });
  assert.equal(groupStopNote(groupsPartial(60, 25, 30)), ' Stopped in check group 2 of 3 (checks 26-50); group 1 finished.');
  assert.equal(groupStopNote(groupsPartial(80, 25, 77)), ' Stopped in check group 4 of 4 (checks 76-80); groups 1-3 finished.');
  assert.equal(groupStopNote(groupsPartial(60, 25, 3)), ' Stopped in check group 1 of 3 (checks 1-25); no earlier group finished.');
  assert.equal(groupStopNote(groupsPartial(60, 25, 0)), '');
});

test('review item 1: one absolute job deadline, independent of the group size (80 min at 100 checks, 120 min at 150)', () => {
  const m = 60000;
  assert.equal(JOB_BUDGET_MS, 20 * m);
  assert.equal(jobDeadline(0, 100, JOB_BUDGET_MS), 80 * m); assert.equal(jobDeadline(0, 150, JOB_BUDGET_MS), 120 * m);
  assert.equal(jobDeadline(0, 25, JOB_BUDGET_MS), 20 * m); assert.equal(jobDeadline(0, 1, JOB_BUDGET_MS), 20 * m); assert.equal(jobDeadline(0, 26, JOB_BUDGET_MS), 40 * m);
  assert.equal(groupDeadline(10 * m, 20 * m, 80 * m), 30 * m, 'a fresh budget inside the job deadline');
  assert.equal(groupDeadline(70 * m, 20 * m, 80 * m), 80 * m, 'capped at the job deadline');
  // Group size 1, 150 checks: even if every group used its whole budget, the sum of capped group deadlines never passes 120 min.
  let t = 20 * m; const end = jobDeadline(0, 150, JOB_BUDGET_MS);
  for (let g = 2; g <= 150; g++) t = groupDeadline(t, JOB_BUDGET_MS, end);
  assert.equal(t, 120 * m);
});

test('review item 2: backfill processes every completed entry beyond 100 and refuses a completed list longer than the listed count', async () => {
  const jid = '00000000-0000-4000-8000-000000000002', body = { job_id: jid };
  const job = (n, k) => ({ id: jid, state: 'failed', filters: { report: 'check-eft', start_date: '2026-08-25', end_date: '2026-08-25', programs: ['ALL'] }, partial: { checks_listed: n, completed: Array.from({ length: k }, (_, i) => ({ check_ordinal: i + 1, name: `x${i + 1}`, sha256: 'a'.repeat(64) })) } });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-check-groups-')); let e;
  try {
    await assert.rejects(backfillCapture({ job: () => job(140, 139) }, dir, body), x => (e = x, x.code === 'BILLING_CAPTURE_REFUSED'));
    assert.equal(e.refused.length, 139, 'entries 101-139 are refused (file missing) like the first 100, not skipped');
    assert.deepEqual(e.refused.slice(-1), [{ check_ordinal: 139, reason: 'file_missing' }]);
    await assert.rejects(backfillCapture({ job: () => job(3, 4) }, dir, body), x => (e = x, x.code === 'BILLING_CAPTURE_REFUSED' && /more completed files than checks/.test(x.message)));
    assert.equal(e.refused, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('backfill capture accepts a failed job that listed more than 25 checks, up to the ceiling', async () => {
  const job = n => ({ id: '00000000-0000-4000-8000-000000000001', state: 'failed', filters: { report: 'check-eft', start_date: '2026-08-25', end_date: '2026-08-25', programs: ['ALL'] }, partial: { checks_listed: n, completed: [{ check_ordinal: 1, name: 'x', sha256: 'a'.repeat(64) }] } });
  const store = j => ({ job: () => j });
  const body = { job_id: '00000000-0000-4000-8000-000000000001' };
  let e;
  await assert.rejects(backfillCapture(store(job(MAX_CHECKS_CEILING + 1)), '.', body), x => (e = x, x.code === 'BILLING_CAPTURE_REFUSED')); assert.equal(e.refused, undefined, 'refused on the listed count, before any file');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-check-groups-'));
  try { await assert.rejects(backfillCapture(store(job(60)), dir, body), x => (e = x, x.code === 'BILLING_CAPTURE_REFUSED')); } finally { await rm(dir, { recursive: true, force: true }); }
  assert.deepEqual(e.refused, [{ check_ordinal: 1, reason: 'file_missing' }], 'past the count gate: refused per file');
});

// ---- Browser fixture ------------------------------------------------------------------------------------------------------
test('25 checks: unchanged single-group job (no group fields, no group wording)', async t => {
  const { f, out, err, messages } = await run(t, 25);
  assert.equal(err, undefined, err?.message);
  assert.equal(out.file_count, 25); assert.equal(out.checks.listed, 25); assert.equal(out.checks.exported, 25); assert.equal(f.processed.length, 25);
  assert.equal('groups' in out.checks, false);
  assert.ok(messages.includes('Exporting check 25 of 25')); assert.ok(!messages.some(m => /group/i.test(m)));
  assert.deepEqual(out.files.map(x => x.check_ordinal), Array.from({ length: 25 }, (_, i) => i + 1));
  await f.clean();
});

test('26 checks: one job, two groups, every check exported and verified', async t => {
  const { f, out, err, messages } = await run(t, 26);
  assert.equal(err, undefined, err?.message);
  assert.equal(out.file_count, 26); assert.equal(out.checks.exported, 26); assert.equal(out.checks.not_attempted, 0); assert.equal(f.processed.length, 26);
  assert.deepEqual(out.checks.groups, { size: 25, count: 2 });
  assert.ok(out.files.every(x => x.check_identity_verified === true && x.title_verified === true && x.date_range_verified === true));
  assert.ok(messages.includes('Exporting check 25 of 26 (group 1 of 2)')); assert.ok(messages.includes('Starting check group 2 of 2 (checks 26-26)')); assert.ok(messages.includes('Exporting check 26 of 26 (group 2 of 2)'));
  assert.deepEqual(f.processed.map(s => s['Check/EFT Number']), labels(26), 'each check processed once, in list order');
  await f.clean();
});

test('50 checks: two full groups in one job', async t => {
  const { f, out, err } = await run(t, 50);
  assert.equal(err, undefined, err?.message);
  assert.equal(out.file_count, 50); assert.equal(out.checks.exported, 50); assert.deepEqual(out.checks.groups, { size: 25, count: 2 }); assert.equal(f.processed.length, 50);
  assert.equal(new Set(out.files.map(x => x.sha256)).size, 50);
  await f.clean();
});

test('bound + 1: a list longer than max_checks is still CHECK_LIST_TOO_LARGE before anything is processed', async t => {
  await t.test('default bound (100): 101 checks', async t => {
    const { f, err } = await run(t, DEFAULT_MAX_CHECKS + 1);
    assert.equal(err?.code, 'CHECK_LIST_TOO_LARGE'); assert.equal(err.status, 413); assert.match(err.message, /lists 101 checks, more than the 100 one job exports\. Nothing was exported/);
    assert.equal(err.process_started, undefined); assert.equal(err.review_required, true, 'unchanged: every failed pass is review_required (the RBH refresh clears its own too-large hold and splits)');
    assert.equal(err.partial, undefined); assert.equal(f.processed.length, 0); await f.clean();
  });
  await t.test('configured bound (30): 31 checks refused, 30 would run', async t => {
    const { f, err } = await run(t, 31, { checkGroups: { max_checks: 30 } });
    assert.equal(err?.code, 'CHECK_LIST_TOO_LARGE'); assert.match(err.message, /lists 31 checks, more than the 30/); assert.equal(f.processed.length, 0); await f.clean();
  });
});

test('a failure in the middle group stops the job there and names the group; earlier groups stay completed', async t => {
  // 26 checks in groups of 10: 1-10, 11-20, 21-26. Check 15 returns a non-report download (INVALID_DOWNLOAD).
  const { f, err } = await run(t, 26, { checkGroups: { group_size: 10 } }, { badCheck: '1015' });
  assert.equal(err?.code, 'INVALID_DOWNLOAD', err?.message);
  assert.equal(f.processed.length, 15, 'nothing after the failed check is processed');
  assert.equal(err.partial.completed.length, 14); assert.equal(err.partial.failed_check_ordinal, 15); assert.equal(err.partial.not_attempted, 11);
  assert.deepEqual(err.partial.groups, { size: 10, count: 3, completed: 1, failed_group: 2, failed_range: { from: 11, to: 20 } });
  assert.match(err.message, /Stopped in check group 2 of 3 \(checks 11-20\); group 1 finished\./); assert.match(err.message, /Check-list coverage: complete\.$/);
  assert.equal(err.partial.outcomes[14].outcome, 'failed'); assert.ok(err.partial.outcomes.slice(15).every(o => o.outcome === 'not_attempted'));
  assert.equal(err.process_started, true);
  await f.clean();
});

test('per-check identity verification is unchanged in later groups: a wrong file in group 3 is quarantined, the rest finish, the job ends REPORT_MISMATCH', async t => {
  const { f, err } = await run(t, 26, { checkGroups: { group_size: 10 } }, { fileCheckFn: l => (l === '1023' ? '9999' : l) });
  assert.equal(err?.code, 'REPORT_MISMATCH', err?.message); assert.equal(err.review_required, true);
  assert.equal(f.processed.length, 26); assert.equal(err.partial.completed.length, 25);
  assert.deepEqual(err.partial.review_counts, { exported: 25, empty: 0, label_not_run: 0, file_mismatch: 1 });
  assert.equal(err.partial.outcomes[22].reason, 'report_mismatch');
  assert.deepEqual(err.partial.groups, { size: 10, count: 3, completed: 3, failed_group: null });
  assert.match(err.message, /1 exported file did not verify the check identity and was quarantined\./);
  await f.clean();
});

// ---- Review item 3: time budgets with a short budget and group size 2. A skewed clock (deps.now, test-only) advanced by
// deps.beforeCheck stands in for slow passes, so the outcome is deterministic; the real budget is long enough never to trip.
const B = 10 * 60 * 1000;
const skewed = jumps => { let off = 0; return { now: () => Date.now() + off, beforeCheck: async ordinal => { off += (jumps[ordinal] ?? 0) * B; } }; };

test('group 2 gets a fresh budget: a job that outlives one budget completes when each group stays within its own', async t => {
  // 4 checks in groups of 2, max_checks 50 (job deadline 2B). 0.9B passes in group 1, 0.5B more in group 2 (1.4B in all > B).
  const { f, out, err } = await run(t, 4, { budgetMs: B, checkGroups: { group_size: 2, max_checks: 50 }, ...skewed({ 2: 0.9, 4: 0.5 }) });
  assert.equal(err, undefined, err?.message);
  assert.equal(out.checks.exported, 4); assert.deepEqual(out.checks.groups, { size: 2, count: 2 }); assert.equal(f.processed.length, 4);
  await f.clean();
});

test('running out inside group 2 stops with JOB_TIME_BUDGET, failed_group 2 and correct totals', async t => {
  // 0.9B in group 1, then 1.1B before check 4: group 2's own budget (from about 0.9B) is spent.
  const { f, err } = await run(t, 4, { budgetMs: B, checkGroups: { group_size: 2, max_checks: 50 }, ...skewed({ 2: 0.9, 4: 1.1 }) });
  assert.equal(err?.code, 'JOB_TIME_BUDGET', err?.message);
  assert.equal(f.processed.length, 3); assert.equal(err.partial.completed.length, 3); assert.equal(err.partial.failed_check_ordinal, 0); assert.equal(err.partial.not_attempted, 1);
  assert.deepEqual(err.partial.groups, { size: 2, count: 2, completed: 1, failed_group: 2, failed_range: { from: 3, to: 4 } }); assert.equal(err.partial.time_limit, 'group');
  assert.match(err.message, /used its time budget/); assert.match(err.message, /Stopped in check group 2 of 2 \(checks 3-4\); group 1 finished\./);
  assert.equal(err.process_started, true);
  await f.clean();
});

test('the absolute job deadline stops a job even when every group is within its own budget', async t => {
  // 6 checks in groups of 2, max_checks 25: job deadline = start + B. Group 2 spans 0.6B-1.1B and group 3 starts at 1.1B, each
  // well inside a fresh budget, but the job deadline (B) has passed: stop before check 5.
  const { f, err } = await run(t, 6, { budgetMs: B, checkGroups: { group_size: 2, max_checks: 25 }, ...skewed({ 3: 0.6, 5: 0.5 }) });
  assert.equal(err?.code, 'JOB_TIME_BUDGET', err?.message);
  assert.equal(f.processed.length, 4); assert.equal(err.partial.completed.length, 4); assert.equal(err.partial.not_attempted, 2);
  assert.equal(err.partial.groups.failed_group, 3); assert.equal(err.partial.groups.completed, 2); assert.equal(err.partial.time_limit, 'job');
  assert.match(err.message, /used its overall job time limit/);
  await f.clean();
});
