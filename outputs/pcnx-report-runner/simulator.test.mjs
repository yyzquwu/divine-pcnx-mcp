import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium } from 'playwright';

async function isolated(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-simulator-'));
  const keys = ['PCNX_SIMULATOR', 'PCNX_STATE_DIR', 'PCNX_DOWNLOADS_DIR', 'PCNX_CONNECTION_FILE',
    'PCNX_SIM_SESSION_MODE', 'PCNX_SIM_SESSION_TTL_SECONDS', 'PCNX_SIM_DATA_SEED',
    'PCNX_SIM_FAULT', 'PCNX_SIM_FAULT_DELAYS_MS'];
  const saved = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  t.after(async () => {
    keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('the weekday replay CLI requires both an explicit simulator switch and the weekday profile', async t => {
  const dir = await isolated(t);
  for (const [enabled, profile] of [['0', 'weekday'], ['1', 'unknown']]) {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('./sim/replay.mjs', import.meta.url)), '--day', profile
    ], {
      env: { ...process.env, PCNX_SIMULATOR: enabled, PCNX_STATE_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    assert.deepEqual(await once(child, 'close'), [1, null]);
    assert.equal(stdout, '');
    assert.match(stderr, /^SIM_REPLAY_INVALID_CONFIG:/);
  }
});

test('the replay profile has distinct callers, overlapping morning demand and realistic date windows', async () => {
  const { weekdaySchedule, msPerMinute } = await import('./sim/replay-profile.mjs');
  const groups = weekdaySchedule();
  assert.deepEqual(groups, weekdaySchedule());
  assert.equal(new Set(groups.map(group => group.caller)).size, groups.length);
  const at = time => groups.find(group => group.caller.endsWith(time));
  assert.equal(at('0645').requests.length, 15);
  assert.equal(at('0730').requests.filter(r => r.name === 'pcnx_report').length, 12);
  assert.deepEqual(at('0815').requests, at('0825').requests);
  assert.equal(at('0825').delay - at('0815').delay, 10 * msPerMinute);
  assert.deepEqual(at('1045').requests, at('1630').requests);
  assert.ok(at('0930').requests.every(r => r.name === 'pcnx_query'));
  assert.equal(at('1300').requests.filter(r => r.name === 'pcnx_billing_export').length, 3);
});

test('the replay scorecard separates repeats, joins, waits and kept windows without copying payloads', async () => {
  const { scorecard } = await import('./sim/replay-scorecard.mjs');
  const stamp = ms => new Date(ms).toISOString();
  const filters = { report: 'census', start_date: '2026-01-01', end_date: '2026-01-02', programs: ['ALL', 'private-test-value'] };
  const complete = { filters, state: 'complete', created_at: stamp(0), started_at: stamp(40), finished_at: stamp(250) };
  const output = scorecard({
    jobs: [
      { ...complete, result: { rows: ['private-test-value'] }, performance: { worker_reused: false, worker_acquire_ms: 100 } },
      { ...complete, filters: { ...filters, programs: [...filters.programs].reverse() }, finished_at: stamp(600),
        performance: { worker_reused: true, worker_acquire_ms: 20 } },
      { ...complete, state: 'failed', code: 'REPORT_DATE_REVIEW_REQUIRED' },
      { filters, state: 'waiting_sign_in', created_at: stamp(0) }
    ],
    catalogRequests: 6, morningRequests: new Map([['caseload', 4]]),
    usage: [
      { kind: 'census', requested_by: 'caseload', reused: 1, joined: 1 },
      { kind: 'census', requested_by: 'leadership', reused: 1, joined: 0 },
      { kind: 'patient-documents:index', requested_by: 'caseload', reused: 99, joined: 99 }
    ],
    telemetry: { workMs: 60000, heldMs: 6000, heldJobs: new Set(['a', 'b']), personJobs: new Set(['a']) },
    readyMs: null, elapsedMs: 66000, browserLaunches: 2, scheduledCalls: 8, dispatchedCalls: 7, mcpErrors: {}
  });
  assert.deepEqual(output.catalog_exports, {
    completed: 2, distinct_windows: 1, repeated: 1, windows_by_export_count: { 2: 1 },
    exports_per_window_by_report: { census: [2] }
  });
  assert.deepEqual(output.catalog_requests, { all: 6, reused: 2, joined: 1, morning: 4, morning_reused: 1, morning_joined: 1 });
  assert.deepEqual(output.jobs, {
    submitted: 4, complete: 2, failed: 1, unfinished: 1, held: 2, needed_person: 1,
    failed_by_code: { REPORT_DATE_REVIEW_REQUIRED: 1 }
  });
  assert.deepEqual(output.by_report.census.latency_ms, { count: 3, p50: 250, p95: 600 });
  assert.deepEqual(output.queue_wait_ms, { count: 3, p50: 40, p95: 40 });
  assert.deepEqual(output.worker_acquire_ms, {
    kept_window: { count: 1, p50: 20, p95: 20 },
    new_window: { count: 1, p50: 100, p95: 100 },
    unclassified: { count: 0, p50: null, p95: null }
  });
  assert.equal(output.held_minutes, 0.1);
  assert.equal(output.work_minutes, 1);
  assert.equal(output.ready_at_home_ms, null);
  assert.doesNotMatch(JSON.stringify(output), /private-test-value|2026-01-/);
});

test('weekday wave timers start only at verified Home and retain their scheduled offsets', async () => {
  const { dispatchWeekdayWaves, msPerMinute, weekdaySchedule } = await import('./sim/replay-profile.mjs');
  const groups = weekdaySchedule().slice(0, 2);
  const offsets = [];
  const callers = [];
  const wait = async offset => { offsets.push(offset); };
  const dispatch = async ({ caller }) => { callers.push(caller); };
  const { promise: ready, resolve: markReady } = Promise.withResolvers();
  const running = dispatchWeekdayWaves(groups, ready, dispatch, wait);
  await Promise.resolve();
  assert.deepEqual(offsets, []);
  markReady(true);
  assert.deepEqual(await running, groups.map(() => ({ status: 'fulfilled', value: undefined })));
  assert.deepEqual(offsets, [5 * msPerMinute, 10 * msPerMinute]);
  assert.deepEqual(callers, groups.map(({ caller }) => caller));
  assert.deepEqual(await dispatchWeekdayWaves(groups, Promise.resolve(false), dispatch, wait), []);
  assert.equal(offsets.length, 2);
});

test('the production import graph excludes sim modules unless the switch is exactly 1', async t => {
  const dir = await isolated(t);
  const simulatorRoot = new URL('./sim/', import.meta.url).href;
  const loaded = [];
  const hook = registerHooks({
    load(url, context, next) {
      if (url.startsWith(simulatorRoot)) loaded.push(url);
      return next(url, context);
    }
  });
  t.after(() => hook.deregister());
  const { createTestServer } = await import('./test-vault.mjs');
  await import('./mcp-server.mjs');
  const localPage = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  process.env.PCNX_SIM_DATA_SEED = '42';
  process.env.PCNX_SIM_FAULT = 'invalid-when-enabled';
  for (const flag of [undefined, '0', 'true']) {
    if (flag === undefined) delete process.env.PCNX_SIMULATOR;
    else process.env.PCNX_SIMULATOR = flag;
    const app = await createTestServer({ port: 0, stateDir: dir, downloads: path.join(dir, 'downloads') });
    try {
      const status = await fetch(app.base + '/api/status', { headers: { 'x-pcnx-token': app.token } });
      assert.equal(status.status, 200);
      assert.equal(Object.hasOwn(await status.json(), 'simulator'), false);
      assert.equal(await (await fetch(app.base)).text(), localPage);
    } finally { await app.close(); }
  }
  assert.deepEqual(loaded, []);

  // Positive control: the same loader sees the import when the switch is enabled.
  const { createServer } = await import('./server.mjs');
  process.env.PCNX_SIMULATOR = '1';
  await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  assert.ok(loaded.includes(new URL('./sim/runtime.mjs', import.meta.url).href));
});

test('simulator refuses unsafe state paths and credentials before startup', async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  process.env.PCNX_SIMULATOR = '1';
  for (const value of ['relative', fileURLToPath(new URL('../../work/pcnx-runner', import.meta.url)),
    fileURLToPath(new URL('../../work/pcnx-runner/private', import.meta.url))]) {
    process.env.PCNX_STATE_DIR = value;
    await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  }
  process.env.PCNX_STATE_DIR = dir;
  for (const [folder, name] of [[dir, 'login.dpapi'], [path.join(dir, 'private'), 'session.dpapi']]) {
    const file = path.join(folder, name);
    await mkdir(folder, { recursive: true });
    await writeFile(file, 'opaque fixture');
    await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
    assert.equal(await readFile(file, 'utf8'), 'opaque fixture');
    await rm(file);
  }
  await assert.rejects(createServer({ port: 0, downloads: path.dirname(dir) }), { code: 'INVALID_CONFIG' });
  await rm(path.join(dir, 'private'), { recursive: true });
  const other = path.join(dir, 'other');
  await mkdir(other);
  await symlink(other, path.join(dir, 'private'), 'junction');
  await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
});

test('simulator status reaches the real MCP tool and its client refuses a production connection', async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { createClient } = await import('./client.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  try {
    await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
    assert.match(await (await fetch(app.base)).text(), /<strong>PCNX simulator<\/strong>/);
    const server = buildServer({ toolset: 'compact' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'simulator-test', version: '1' });
    await client.connect(ct);
    try {
      const result = await client.callTool({ name: 'pcnx_status', arguments: {} });
      assert.equal(result.isError, undefined);
      const status = JSON.parse(result.content[0].text);
      assert.equal(status.simulator, true);
      assert.equal(status.auto_sign_in, false);
    } finally { await client.close(); }
    const connection = JSON.parse(await readFile(path.join(dir, 'private', 'connection.json'), 'utf8'));
    const refuse = () => assert.fail('Mismatched mode must never dispatch or start the service');
    const call = createClient({ read: async () => JSON.stringify({ ...connection, simulator: false }), start: refuse, fetch: refuse });
    await assert.rejects(call('/api/status'), { code: 'INVALID_CONFIG' });
  } finally { await app.close(); }
  delete process.env.PCNX_SIMULATOR;
  await assert.rejects(createServer({
    port: 0, stateDir: dir,
    ownershipKernel: { lease: () => assert.fail('Production must refuse simulator state before leasing it') }
  }), { code: 'INVALID_CONFIG' });
  process.env.PCNX_SIMULATOR = '1';
  const reopened = await createServer({ port: 0 });
  await reopened.close();
});

test('the simulator CLI starts and stops with a fresh isolated state directory', async t => {
  const dir = await isolated(t);
  // Keep the real CLI entry point but use an ephemeral port so the test can run next to another service.
  const ephemeralPort = `import { Server } from 'node:net';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (port, ...args) { return listen.call(this, 0, ...args); };`;
  const child = spawn(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(ephemeralPort),
    fileURLToPath(new URL('./server.mjs', import.meta.url))
  ], {
    env: { ...process.env, PCNX_SIMULATOR: '1', PCNX_STATE_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000
  });
  const closed = once(child, 'close');
  try {
    const lines = createInterface({ input: child.stdout });
    const [ready] = await Promise.race([once(lines, 'line'), closed.then(() => [])]);
    assert.match(ready ?? '', /^PCNX Report Runner: http:\/\/127\.0\.0\.1:\d+/);
    const connection = JSON.parse(await readFile(path.join(dir, 'private', 'connection.json'), 'utf8'));
    assert.equal(connection.pid, child.pid);
    const headers = { 'x-pcnx-token': connection.token };
    const status = await fetch(connection.base + '/api/status', { headers, signal: AbortSignal.timeout(5000) });
    assert.equal((await status.json()).simulator, true);
    const stop = await fetch(connection.base + '/admin/shutdown', { method: 'POST', headers, signal: AbortSignal.timeout(5000) });
    assert.equal(stop.status, 200);
    assert.deepEqual(await closed, [0, null]);
  } finally {
    child.kill();
    await closed;
  }
});

test('simulator contexts serve local fixtures and block unhandled navigation and popups', async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { launchRunnerBrowser, newRunnerContext } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  try {
    const runner = app.runner;
    runner.pw = { chromium };
    runner.headless = true;
    runner.browser = await launchRunnerBrowser(runner, runner.pw, { channel: 'chrome' });
    const worker = await app.workers.reviewBrowser({ browser: runner.browser });
    assert.notEqual(worker, runner.browser);
    let requests = 0;
    app.server.on('request', () => { requests++; });
    for (const browser of [runner.browser, worker]) {
      const context = await newRunnerContext(runner, browser, { acceptDownloads: true });
      await context.route('https://example.invalid/fixture', route => route.fulfill({
        contentType: 'text/html', body: `<a href="${app.base}/unhandled" target="_blank">Synthetic popup</a>`
      }));
      const page = await context.newPage();
      await page.goto('https://example.invalid/fixture');
      const failure = context.waitForEvent('requestfailed', request => request.url() === app.base + '/unhandled');
      await page.getByText('Synthetic popup').click();
      assert.match((await failure).failure().errorText, /ERR_BLOCKED_BY_CLIENT/);
      const task = await context.newPage();
      await assert.rejects(task.goto(app.base + '/unhandled'), /ERR_BLOCKED_BY_CLIENT/);
      await context.close();
    }
    assert.equal(requests, 0);
  } finally { await app.close(); }
});

test('MCP Connect reaches synthetic Home and reuses its session in worker and relaunched windows', { timeout: 60000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  const { origin } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'simulator-test', version: '1' });
  try {
    await server.connect(st);
    await client.connect(ct);
    const connect = async () => {
      const result = await client.callTool({ name: 'pcnx_connect', arguments: {} });
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const connected = await connect();
    assert.equal(connected.state, 'ready', JSON.stringify(connected.auth_session.last_task));
    assert.deepEqual(connected.auth_session.last_task.actions, ['Enterprise', 'Next', 'DIVI']);
    assert.equal(connected.auth_session.last_task.open_popups, 0);
    assert.equal(connected.auth_session.session_saved, 1);
    await assert.rejects(readFile(path.join(dir, 'private', 'session.dpapi')), { code: 'ENOENT' });
    assert.equal(app.runner.page.url(), origin + '/#/home');
    const search = app.runner.page.getByRole('textbox', { name: 'What can I help you find?' });
    await search.fill('Synthetic report');
    await app.runner.page.getByText('No matching forms in the simulator.').waitFor();
    await search.clear();

    const workers = await Promise.all(['synthetic-worker-a', 'synthetic-worker-b'].map(id => app.workers.acquire(id)));
    assert.notEqual(workers[0].ctx, workers[1].ctx);
    for (const worker of workers) {
      assert.notEqual(worker.ctx, app.runner.ctx);
      assert.equal(await worker.reportReviewResolved(), true);
    }
    await app.workers.release('synthetic-worker-a');
    await app.workers.release('synthetic-worker-b');

    await app.runner.close();
    app.runner.auth = null; // Force the connector to reload its saved storageState.
    const restored = await connect();
    assert.equal(restored.state, 'ready');
    assert.equal(restored.auth_session.session_restored, 1);
    assert.equal(restored.auth_session.browser_launches, 2);
    await app.runner.page.getByRole('button', { name: 'Logout', exact: true }).click();
    await app.runner.page.getByRole('heading', { name: 'Locked' }).waitFor();
    await app.runner.page.goto(origin + '/sim/select-system');
    await app.runner.page.getByRole('heading', { name: 'Locked' }).waitFor();
    assert.equal(await app.runner.isAuthenticated(), false);
    const signedInAgain = await connect();
    assert.equal(signedInAgain.state, 'ready');
    assert.deepEqual(signedInAgain.auth_session.last_task.actions, ['Enterprise', 'Next', 'DIVI']);
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});

test('the simulator expires an open Home and blocks unmatched routes on the fixture origins', { timeout: 60000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { origin } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  process.env.PCNX_SIM_SESSION_TTL_SECONDS = '0';
  await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  process.env.PCNX_SIM_SESSION_TTL_SECONDS = '5';
  const app = await createServer({ port: 0, browserWorkers: 1 });
  try {
    const status = await app.runner.connect({ interactive: false });
    assert.equal(status.state, 'ready', JSON.stringify(status.auth_session.last_task));
    await app.runner.page.getByRole('heading', { name: 'Locked' }).waitFor({ timeout: 15000 });
    assert.equal(await app.runner.isAuthenticated(), false);
    const response = await fetch(app.base + '/api/session/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pcnx-token': app.token },
      body: JSON.stringify({ interactive: false })
    });
    const renewed = await response.json();
    assert.equal(response.status, 200, JSON.stringify(renewed));
    assert.equal(renewed.state, 'ready', JSON.stringify(renewed.auth_session.last_task));
    assert.deepEqual(renewed.auth_session.last_task.actions, ['Enterprise', 'Next', 'DIVI']);
    await assert.rejects(app.runner.page.goto(origin + '/sim/unhandled'), /ERR_BLOCKED_BY_CLIENT/);
  } finally {
    await app.close();
  }
});

test('idle expiry only appears on a server request and affects each seeded context', { timeout: 60000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { newRunnerContext, origin } = await import('./report.mjs');
  const { viewerOrigin, viewerPath } = await import('./sim/report-forms.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  process.env.PCNX_SIM_SESSION_MODE = 'unknown';
  await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  process.env.PCNX_SIM_SESSION_MODE = 'idle';
  const app = await createServer({ port: 0, browserWorkers: 3 });
  const minute = 60_000;
  const home = origin + '/#/home';
  const viewer = viewerOrigin + viewerPath;
  const report = viewer + '?report=census&start_date=2026-10-01&end_date=2026-10-31&programs=ALL';
  const logout = page => page.getByRole('button', { name: 'Logout', exact: true });
  const assertExpired = async (page, navigate) => {
    const [popup] = await Promise.all([page.waitForEvent('popup'), navigate()]);
    await popup.waitForURL('https://auth.netsmartcloud.com/sim/identifier');
    const dialog = page.getByRole('dialog', { name: 'Enterprise Login Error' });
    assert.equal(await dialog.getByText('Login session has expired.', { exact: true }).isVisible(), true);
    assert.equal(await logout(page).isVisible(), false);
    assert.equal(await popup.getByRole('textbox', { name: 'Netsmart ID' }).isEditable(), false);
    return popup;
  };
  try {
    const connected = await app.runner.connect({ interactive: false });
    assert.equal(connected.state, 'ready', JSON.stringify(connected.auth_session.last_task));
    const { advanceTime } = app.runner.simulator;
    assert.throws(() => advanceTime(-1), RangeError);
    const main = app.runner.page;
    const storageState = await app.runner.ctx.storageState();
    const seeded = () => newRunnerContext(app.runner, app.runner.browser, { storageState });

    advanceTime(119 * minute);
    const active = await seeded();
    try {
      const page = await active.newPage();
      assert.equal((await page.goto(report)).ok(), true);
      assert.equal(await page.locator('#Viewer').count(), 1);
      assert.equal(active.pages().length, 1);
    } finally { await active.close(); }

    advanceTime(119 * minute);
    assert.equal(await logout(main).isVisible(), true);
    const stillActive = await seeded();
    try {
      const page = await stillActive.newPage();
      await assert.rejects(page.goto(viewer + '?report=unknown'), /ERR_BLOCKED_BY_CLIENT/);
    } finally { await stillActive.close(); }
    await main.mouse.move(15, 15);
    advanceTime(minute);

    for (let i = 0; i < 3; i++) {
      if (i) advanceTime(5_000);
      const stale = await seeded();
      try {
        const denied = await stale.newPage();
        await assert.rejects(denied.goto(report), /ERR_BLOCKED_BY_CLIENT/);
        await denied.close();
        const page = await stale.newPage();
        await assertExpired(page, () => page.goto(home));
      } finally { await stale.close(); }
    }
    assert.equal(await logout(main).isVisible(), true);
    assert.equal(await app.runner.isAuthenticated(), true);
    assert.equal(app.runner.ctx.pages().length, 1);
    const popup = await assertExpired(main, () => main.reload());
    assert.equal(await app.runner.isAuthenticated(), false);
    await popup.close();
    await main.reload();
    await main.getByRole('heading', { name: 'Locked' }).waitFor();
    const renewed = await app.runner.connect({ interactive: false });
    assert.equal(renewed.state, 'ready', JSON.stringify(renewed.auth_session.last_task));
  } finally {
    await app.close();
  }
});

test('the simulator rejects unknown fault settings before acquiring state', async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { SIMULATOR_MARKER } = await import('./paths.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  for (const [name, delays] of [
    ['', undefined], ['not-a-scenario', undefined], [undefined, '10'], ['login-stall', '10'],
    ['slow-report', ''], ['slow-report', '1,'], ['slow-report', '-1'],
    ['webnow-delay', '10\n'], ['webnow-delay', '10001']
  ]) {
    if (name === undefined) delete process.env.PCNX_SIM_FAULT;
    else process.env.PCNX_SIM_FAULT = name;
    if (delays === undefined) delete process.env.PCNX_SIM_FAULT_DELAYS_MS;
    else process.env.PCNX_SIM_FAULT_DELAYS_MS = delays;
    await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
    await assert.rejects(readFile(path.join(dir, 'private', SIMULATOR_MARKER)), { code: 'ENOENT' });
  }
});

test('the simulator cycles delay schedules without random sampling', async t => {
  const { default: timers } = await import('node:timers/promises');
  const { simulatorFault } = await import('./sim/faults.mjs');
  const sleep = t.mock.method(timers, 'setTimeout', async () => {});
  const observed = () => sleep.mock.calls.map(call => call.arguments[0]);
  const report = simulatorFault('slow-report', '3,0,1');
  await report.wait();
  await report.wait();
  assert.deepEqual(observed(), [3]);
  await report.wait();
  await report.wait();
  assert.deepEqual(observed(), [3, 1, 3]);
  await simulatorFault('slow-report', '3,0,1').wait();
  assert.deepEqual(observed(), [3, 1, 3, 3]);
});

test('named simulator faults produce deterministic local browser states', { timeout: 120000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { launchRunnerBrowser, newRunnerContext, origin, workbookVerdict } = await import('./report.mjs');
  const { viewerOrigin, viewerPath } = await import('./sim/report-forms.mjs');
  const { webnowOrigin, webnowPath } = await import('./sim/chart-documents.mjs');
  const home = origin + '/#/home';
  const params = new URLSearchParams({
    report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: 'ALL'
  });
  const viewer = viewerOrigin + viewerPath + '?' + params;
  const billingParams = new URLSearchParams({ report: 'eob-summary', start_date: '2026-10-20', end_date: '2026-10-27' });
  const billingViewer = viewerOrigin + viewerPath + '?' + billingParams;
  const exportUrl = query => viewerOrigin + '/AvatarNX-ReportViewer/sim/export?' + query;
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = path.join(dir, 'baseline');
  const baseline = await createServer({ port: 0 });
  const browser = await launchRunnerBrowser(baseline.runner, { chromium }, { channel: 'chrome' })
    .finally(() => baseline.close());
  t.after(() => browser.close());

  const enterprise = page => page.getByRole('button', { name: 'Login with Enterprise Credentials', exact: true });
  const openPopup = async page => {
    const [popup] = await Promise.all([page.waitForEvent('popup'), enterprise(page).click()]);
    return popup;
  };
  const scenario = async (name, check, { signed = false, delays } = {}) => {
    await t.test(name, async () => {
      process.env.PCNX_STATE_DIR = path.join(dir, name);
      process.env.PCNX_SIM_FAULT = name;
      if (delays === undefined) delete process.env.PCNX_SIM_FAULT_DELAYS_MS;
      else process.env.PCNX_SIM_FAULT_DELAYS_MS = delays;
      const app = await createServer({ port: 0 });
      try {
        const ctx = await newRunnerContext(app.runner, browser, { acceptDownloads: true });
        try {
          const page = await ctx.newPage();
          await page.goto(home);
          if (signed) {
            const popup = await openPopup(page);
            await popup.getByRole('button', { name: 'Next', exact: true }).click();
            await page.locator('#synthetic-system').click();
            await page.getByRole('button', { name: 'Logout', exact: true }).waitFor();
          }
          await check(page, ctx, app.runner);
        } finally { await ctx.close(); }
      } finally { await app.close(); }
    });
  };

  for (const [name, marker, promptURL] of [
    ['mfa-push', /Okta Verify.*Approve sign-in request/, 'https://auth.netsmartcloud.com/sim/mfa-interruption'],
    ['mfa-code', /Verify your identity.*Enter the code/, 'https://login.microsoftonline.com/sim/mfa-interruption'],
    ['login-expired', 'Login session has expired.'], ['enterprise-overlay', 'Enterprise authentication in progress...'],
    ['login-stall', 'Logging you in...'], ['signin-unstyled', 'Locked']
  ]) {
    await scenario(name, async (page, ctx, runner) => {
      assert.equal(await page.getByText(marker, { exact: true }).isVisible(), true);
      assert.equal(await page.locator('input, textarea, [contenteditable], link[rel=stylesheet]').count(), 0);
      if (name === 'signin-unstyled') assert.equal(await enterprise(page).isDisabled(), true);
      assert.equal(ctx.pages().length, 1);
      assert.deepEqual(await ctx.cookies(), []);
      if (promptURL) {
        const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open(); })]);
        assert.equal((await popup.goto(promptURL)).status(), 200);
        assert.equal(await popup.getByRole('alert').getByText(marker).isVisible(), true);
        assert.equal(await popup.locator('form, input, textarea, button, a, [contenteditable]').count(), 0);
        const requests = [];
        ctx.on('request', request => requests.push(request.url()));
        const result = await runner.bootstrapTaskSession(page, () => runner.isAuthenticated(page), { timeout: 4000 });
        assert.equal(result.ready, false);
        assert.equal(result.reason, 'mfa_required');
        assert.equal(runner.autoReconnect.snapshot().person_needed, 'mfa_required');
        assert.deepEqual(result.popups, [popup]);
        assert.equal(popup.isClosed(), false);
        assert.equal(popup.url(), promptURL);
        assert.deepEqual(requests, []);
        assert.deepEqual(await ctx.cookies(), []);
      }
      await assert.rejects(page.goto(origin + '/sim/callback'), /ERR_BLOCKED_BY_CLIENT/);
      await assert.rejects(page.goto(viewer), /ERR_BLOCKED_BY_CLIENT/);
    });
  }
  await scenario('popup-left-open', async (page, ctx) => {
    const popup = await openPopup(page);
    await popup.getByText('Synthetic sign-in popup left open.').waitFor();
    assert.equal(new URL(popup.url()).origin, origin);
    assert.equal(await popup.locator('input, button, a').count(), 0);
    assert.equal(ctx.pages().length, 2);
    assert.deepEqual(await ctx.cookies(), []);
  });

  await scenario('report-date-warning', async page => {
    await page.goto(origin + '/#/form/census');
    const dates = page.locator('input[name=end]');
    await dates.fill('10/31/2001');
    await dates.press('Tab');
    const warn = page.getByRole('alertdialog').filter({ hasText: 'Future date entered.' });
    assert.equal(await warn.isVisible(), true);
    await warn.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await dates.inputValue(), '');
    await dates.fill('10/30/2001');
    await dates.press('Tab');
    assert.equal(await warn.isVisible(), false);
  }, { signed: true });
  await scenario('discard-form', async page => {
    assert.equal(page.url(), origin + '/#/form/census');
    assert.equal(await page.getByRole('button', { name: 'Discard', exact: true }).isVisible(), true);
    assert.equal(await page.locator('[id^=nxSubmitButton_]').count(), 1);
  }, { signed: true });
  await scenario('slow-report', async page => {
    const begin = performance.now();
    assert.equal((await page.goto(viewer)).ok(), true);
    assert.ok(performance.now() - begin >= 90);
    assert.equal(await page.locator('#Viewer').count(), 1);
  }, { signed: true, delays: '100,0' });
  await scenario('stuck-processing', async page => {
    await page.goto(viewer);
    assert.equal(await page.getByRole('status').textContent(), 'Processing Report');
    assert.equal(await page.locator('#Viewer').count(), 0);
    assert.equal((await page.goto(billingViewer)).ok(), true);
    assert.equal(await page.locator('#Viewer').count(), 1);
  }, { signed: true });
  await scenario('browser-disconnect', async page => {
    await assert.rejects(page.goto(viewer), /ERR_CONNECTION_ABORTED/);
    assert.equal(browser.isConnected(), true);
    assert.equal(page.isClosed(), false);
  }, { signed: true });
  await scenario('interrupted-download', async page => {
    assert.equal((await page.goto(viewer)).ok(), true);
    await assert.rejects(page.goto(viewerOrigin + '/AvatarNX-ReportViewer/sim/export?' + params + '&format=csv'), /ERR_CONNECTION_RESET/);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      assert.rejects(page.goto(exportUrl(billingParams + '&format=xlsx')), /Download is starting|ERR_ABORTED/)
    ]);
    assert.equal(workbookVerdict(await readFile(await download.path())).ok, true);
  }, { signed: true });
  await scenario('webnow-delay', async page => {
    const begin = performance.now();
    const url = webnowOrigin + webnowPath + '?document=synthetic-plan';
    assert.equal((await page.goto(url)).ok(), true);
    assert.ok(performance.now() - begin >= 90);
    assert.equal(await page.getByTitle('Current Page').inputValue(), '1');
    assert.equal(await page.locator('img').count(), 2);
  }, { signed: true, delays: '100' });
});

test('the connector rejects the synthetic corrupt export instead of completing the download', { timeout: 60000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  process.env.PCNX_SIM_FAULT = 'corrupt-download';
  const app = await createServer({ port: 0, browserWorkers: 1 });
  try {
    assert.equal((await app.runner.connect({ interactive: false })).state, 'ready');
    const headers = { 'x-pcnx-token': app.token, 'content-type': 'application/json' };
    const response = await fetch(app.base + '/api/reports/download', {
      method: 'POST', headers, signal: AbortSignal.timeout(45000),
      body: JSON.stringify({ report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'csv' })
    });
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.code, 'INVALID_DOWNLOAD');
    const job = await (await fetch(app.base + '/api/jobs/' + result.id, { headers })).json();
    assert.equal(job.state, 'failed');
  } finally { await app.close(); }
});

test('simulator state can reopen for the same seed but cannot mix cohorts', async t => {
  const state = await isolated(t);
  const { createServer } = await import('./server.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = state;
  process.env.PCNX_SIM_DATA_SEED = '42';
  await (await createServer({ port: 0 })).close();
  process.env.PCNX_SIM_DATA_SEED = '43';
  await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  delete process.env.PCNX_SIM_DATA_SEED;
  await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  process.env.PCNX_SIM_DATA_SEED = '00042';
  await (await createServer({ port: 0 })).close();
});

test('weekday data is seed-stable, linked by episode, and models census and identity edge cases', async () => {
  const { generateWeekdayData, outpatientSite, weekdayCensus, weekdayDate } = await import('./sim/weekday-data.mjs');
  const { weekdaySearchClients } = await import('./sim/client-search.mjs');
  const data = generateWeekdayData(42);
  const other = generateWeekdayData(0);
  assert.deepEqual(generateWeekdayData(42), data);
  assert.notDeepEqual(other.notes, data.notes);
  assert.throws(() => generateWeekdayData(0x1_0000_0000), RangeError);
  assert.equal(generateWeekdayData(0xffff_ffff).clients.size, data.clients.size);

  for (const dataset of [data, other]) {
    assert.equal(dataset.admissions.filter(row => row.site === outpatientSite && !row.discharge).length, 190);
    const openHousing = dataset.admissions.filter(row => row.site !== outpatientSite && !row.discharge);
    assert.equal(openHousing.length, 480);
    assert.ok(new Set(openHousing.map(row => row.site)).size > 1);
    assert.ok([...dataset.clients.values()].every(row => row.name.startsWith('Fixture ') && /^0\d{5}$/.test(row.id)));
    const key = ({ id, episode }) => `${id}-${episode}`;
    const episode = new Map(dataset.admissions.map(row => [key(row), row]));
    assert.equal(episode.size, dataset.admissions.length);
    for (const group of ['authorizations', 'notes', 'services', 'discharges', 'eligibility', 'eligibilityChanges', 'diagnoses', 'medications', 'plans', 'drafts']) {
      assert.ok(dataset[group].length > 0, group);
      assert.ok(dataset[group].every(row => dataset.clients.has(row.id) && episode.get(key(row))?.site === row.site), group);
    }
    assert.ok(dataset.drafts.every(row => dataset.notes.some(note => key(note) === key(row) && note.day === row.day && note.status === 'Draft')));
    for (const status of ['Closed', 'Submitted']) assert.ok(dataset.services.some(row => row.status === status));
    assert.ok(dataset.services.every(row => dataset.notes.some(note => key(note) === key(row) && note.day === row.day && note.status === 'Final')));
    assert.ok(dataset.notes.some(row => row.status === 'Final'));
    assert.ok(dataset.eligibility.some(row => row.status === 'Inactive'));
    assert.ok(dataset.eligibility.some(row => row.status === 'Active Coverage' && row.day > row.periodEnd));
    assert.ok(dataset.admissions.some(row => !row.discharge && !dataset.eligibility.some(reply => key(reply) === key(row))));
    assert.ok(dataset.authorizations.some(row => row.loc.startsWith('RBH') && row.site !== outpatientSite));
    for (const loc of ['ASAM', 'RSS']) assert.ok(dataset.authorizations.some(row => row.loc.startsWith(loc) && row.site === outpatientSite));
    assert.equal(new Set(dataset.authorizations.map(row => row.number)).size, dataset.authorizations.length);
    assert.ok(dataset.authorizations.some(row => row.start > weekdayDate && row.status === 'Requested'));
    assert.ok(dataset.authorizations.some(row => row.status === 'Approved' && dataset.authorizations.some(next =>
      key(next) === key(row) && next.status === 'Approved' && row.start < next.start && next.start < row.end && row.end < next.end)));
    const days = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
    assert.ok(dataset.plans.every(row => row.site === outpatientSite
      ? days(row.signed, row.day) === 30 && days(row.signed, row.alternate) === 90
      : days(row.signed, row.day) === 15 && days(row.signed, row.alternate) === 30));
  }

  const { home, admission } = weekdaySearchClients(data);
  const [canonical] = home;
  const exact = rows => rows.filter(row => row.name === canonical.name && row.dob === canonical.dob);
  assert.deepEqual(exact(home).map(row => row.id), [canonical.id]);
  assert.deepEqual(exact(admission).map(row => row.id), [canonical.id, String(Number(canonical.id))]);
  assert.ok(admission.some(row => row.name === canonical.name + ' Q' && row.dob === canonical.dob));
  assert.ok(admission.some(row => row.name === canonical.name && row.dob !== canonical.dob));

  const final = data.discharges.find(row => row.day === '2026-10-17');
  const rangeStart = '2026-10-01';
  const asOf = end => weekdayCensus(data.admissions, rangeStart, end);
  const main = rows => rows.find(row => row.id === final.id && row.site === outpatientSite);
  assert.equal(main(asOf('2026-10-22')).discharge, final.day);
  assert.equal(main(asOf('2026-10-23')).discharge, '');
  assert.ok(main(asOf(weekdayDate)).admission < rangeStart);
  assert.ok(asOf(weekdayDate).some(row => row.id === final.id && row.site !== outpatientSite && !row.discharge));
  const referral = data.discharges.find(row => row.reason.includes('Referral'));
  assert.equal(asOf(weekdayDate).find(row => row.id === referral.id && row.episode === referral.episode).discharge, '');
});

test('seeded printouts use the patient and requested record type and dates', async () => {
  const { generateWeekdayData } = await import('./sim/weekday-data.mjs');
  const { readPrintoutFilters, printoutOutput } = await import('./sim/printouts.mjs');
  const data = generateWeekdayData(42);
  const clients = [...data.clients.values()];
  const output = (printout, patid, start_date = '2026-12-01', end_date = '2026-12-11') =>
    printoutOutput(readPrintoutFilters(new URLSearchParams({ printout, patid, start_date, end_date }), false, clients), data);
  const scoped = lines => lines.filter(line => /^(Date of Service|Medication Review Date):/.test(line));
  assert.deepEqual(scoped(output('progress-note-printout', clients[0].id).lines), [
    'Date of Service: 12/04/2026', 'Date of Service: 12/06/2026'
  ]);
  assert.deepEqual(scoped(output('progress-note-printout', clients[0].id, '2026-12-04', '2026-12-04').lines), ['Date of Service: 12/04/2026']);
  assert.deepEqual(scoped(output('medications-printout', clients[0].id).lines), ['Medication Review Date: 12/03/2026']);
  assert.equal(output('medications-printout', clients[2].id).empty, true);
  assert.equal(output('progress-note-printout', clients.at(-1).id).empty, true);
});

test('seeded catalog exports preserve linked record counts and service batch separation', async () => {
  const { generateWeekdayData } = await import('./sim/weekday-data.mjs');
  const { catalogOutput } = await import('./sim/report-data.mjs');
  const { crystalCsv } = await import('./sim/report-format.mjs');
  const { reportById } = await import('./catalog.mjs');
  const { inspectCsv } = await import('./csv.mjs');
  const data = generateWeekdayData(42);
  for (const [report, source, date_basis] of [
    ['progress-note-status', data.notes],
    ['provider-services-closed', data.services.filter(row => row.status === 'Closed')],
    ['provider-services-submitted', data.services.filter(row => row.status === 'Submitted')],
    ['discharge-reason', data.discharges],
    ['county-aid-code', data.eligibility],
    ['financial-eligibility-change', data.eligibilityChanges],
    ['diagnosis-history', data.diagnoses, 'diagnosis-entry'],
    ['medication-history', data.medications],
    ['problem-list-reminder', data.plans, 'next-update'],
    ['documents-in-draft', data.drafts]
  ]) {
    const spec = reportById(report);
    const filters = { report, start_date: '2026-10-01', end_date: '2027-03-01', date_basis, programs: ['ALL'], format: 'csv' };
    const { rows } = catalogOutput(spec, filters, 'No Data Found for Selected Parameters', data);
    assert.equal(inspectCsv(crystalCsv(rows), spec, filters).records, source.length, report);
  }
});

test('weekday census exports and identity searches use the configured seed through the unchanged connector', { timeout: 90000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  const { generateWeekdayData, outpatientSite, weekdayCensus, weekdayDate } = await import('./sim/weekday-data.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  for (const seed of ['', '-1', '4294967296', '0x42', '42\n']) {
    process.env.PCNX_SIM_DATA_SEED = seed;
    await assert.rejects(createServer({ port: 0 }), { code: 'INVALID_CONFIG' });
  }
  process.env.PCNX_SIM_DATA_SEED = '42';
  const data = generateWeekdayData(42);
  const [primary] = data.clients.values();
  const [last_name, first_name] = primary.name.split(', ');
  const [mm, dd, yyyy] = primary.dob.split('/');
  const app = await createServer({ port: 0, browserWorkers: 2 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'weekday-simulator-test', version: '1' });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const capture = async (name, args, selection = {}) => {
    const queued = await call(name, args);
    const job = await call('pcnx_job', { job_id: queued.id, wait_ms: 25000 });
    assert.equal(job.state, 'complete', name);
    return call(name, { snapshot_id: job.id, ...selection });
  };

  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await call('pcnx_connect', {})).state, 'ready');
    const start = '2026-10-01';
    const pull = async (report, options) => {
      const job = await call('pcnx_report', { report, start_date: start, end_date: weekdayDate,
        programs: ['ALL'], max_age_minutes: 0, wait_ms: 45000, ...options });
      assert.equal(job.state, 'complete', report);
      return job;
    };
    const census = await pull('census', { limit: 500 });
    const tail = await call('pcnx_job', { job_id: census.id, output: 'rows', offset: census.rows.length, limit: 500 });
    const rows = [...census.rows, ...tail.rows];
    const expected = weekdayCensus(data.admissions, start, weekdayDate);
    assert.equal(rows.length, expected.length);
    assert.equal(rows.filter(row => row.Program !== outpatientSite && row['Patient Status'] === 'Active').length, 480);
    assert.ok(rows.some(row => row['Patient ID'] === primary.id && row['Patient Name'] === primary.name));
    assert.ok(census.result.date_scope.before_start > 0);
    const carried = data.discharges.find(row => row.day === '2026-10-17');
    assert.equal(rows.find(row => row['Patient ID'] === carried.id && row.Program === outpatientSite)['Patient Status'], 'Active');
    const discharge = await pull('discharge-reason', { limit: 100 });
    assert.ok(discharge.rows.some(row => row.PATID === carried.id && row['Form Status'] === 'Final'));
    const [authorizations, coverage] = await Promise.all([
      pull('authorization-status', { limit: 500, date_basis: 'authorization-entry' }),
      pull('county-aid-code', { limit: 500 })
    ]);
    const forPrimary = authorizations.rows.filter(row => row['Member ID'] === primary.id);
    assert.ok(forPrimary.some(row => row['Authorization Level Of Care'].startsWith('RSS')));
    assert.ok(forPrimary.some(row => row['Authorization Level Of Care'].startsWith('RBH')));
    assert.ok(coverage.rows.some(row => row['Patid-Ep'] === `${primary.id}-01` && row.Name === primary.name));

    const home = await capture('pcnx_patient_search', { query: String(Number(primary.id)) });
    assert.deepEqual(home.rows.map(row => row.source_patid), [primary.id]);
    const lookup = await capture('pcnx_sage_client_lookup', { last_name, first_name, dob: `${yyyy}-${mm}-${dd}` });
    assert.equal(lookup.source.identity_match.status, 'ambiguous_ids');
    assert.deepEqual(lookup.source.identity_match.exact_source_patids, [primary.id, String(Number(primary.id))]);
    assert.ok(lookup.source.identity_match.near_candidates.some(row => row.reason === 'middle_initial'));
    const broad = await capture('pcnx_sage_client_lookup', { last_name });
    assert.equal(broad.records, data.clients.size + data.admissionOnly.length);
    assert.equal(broad.source.coverage.visible_results_exhausted, true);
    assert.ok(broad.source.coverage.captured_pages > 1);
    assert.equal(broad.source.identity_match.status, 'missing_identifiers');
    const chart = await capture('pcnx_patient_chart', { parts: ['profile'], patid: primary.id, expected_name: primary.name }, { parts: ['profile'] });
    assert.equal(chart.source.identity.source_patid, primary.id);
    assert.equal(chart.source.profile.identity.header_verified, true);
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});

test('synthetic census and authorization CSVs go through MCP, report workers, downloads and the saved store', { timeout: 90000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  const { programs } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'simulator-test', version: '1' });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await call('pcnx_connect', {})).state, 'ready');
    const pull = async (report, settings = {}) => {
      const result = await call('pcnx_report', {
        report, start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'],
        max_age_minutes: 0, wait_ms: 20000, ...settings
      });
      assert.equal(result.state, 'complete', JSON.stringify(result));
      return result;
    };
    const census = await pull('census');
    assert.deepEqual(census.rows.map(row => row['Patient ID']), ['000901', '000902']);
    const saved = await call('pcnx_job', { job_id: census.id, output: 'rows' });
    assert.deepEqual(saved.rows, census.rows);
    const admissions = await call('pcnx_patient_data', {
      patid: '000901', domain: 'admissions', date_field: 'last_billed_date', date_from: '2026-10-20', date_to: '2026-10-20'
    });
    assert.equal(admissions.records, 1);
    const censusFile = await fetch(`${app.base}/api/jobs/${census.id}/download`, { headers: { 'x-pcnx-token': app.token } });
    assert.equal(censusFile.status, 200);
    assert.match(await censusFile.text(), /Provider Site Admission Dates: 10\/01\/2026 to 10\/31\/2026/);

    const authorization = await pull('authorization-status', { date_basis: 'authorization-entry' });
    assert.deepEqual(authorization.rows.map(row => row['Member ID']), ['000901', '000902']);
    const review = await call('pcnx_authorization_review', { patids: ['000901'], as_of: '2026-10-31' });
    assert.equal(review.state, 'available');
    assert.deepEqual(review.groups.map(group => group.level_of_care), ['RBH']);
    const blankScope = await pull('authorization-status', { date_basis: 'authorization-entry', programs: ['BLANK'] });
    assert.deepEqual(blankScope.rows.map(row => row['Auth No.']), ['SIM-000901-SITE', 'SIM-000902-SITE', 'SIM-000902-PROVIDER']);
    const empty = await pull('authorization-status', { date_basis: 'authorization-entry', programs: [programs[1]] });
    assert.deepEqual(empty.rows, []);
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});

test('the synthetic viewer returns a scoped XLSX through the queued download API', { timeout: 60000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { programs, workbookVerdict } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 1 });
  try {
    const { newRunnerContext } = await import('./report.mjs');
    assert.equal((await app.runner.connect({ interactive: false })).state, 'ready');
    const viewer = 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx';
    const params = new URLSearchParams({ report: 'authorization-status', date_basis: 'authorization-end',
      start_date: '2026-11-20', end_date: '2026-12-01', programs: programs[0] });
    const locked = await newRunnerContext(app.runner, app.runner.browser, {});
    try {
      const page = await locked.newPage();
      await assert.rejects(page.goto(viewer + '?' + params), /ERR_BLOCKED_BY_CLIENT/);
    } finally { await locked.close(); }

    const end = new Date();
    end.setUTCDate(end.getUTCDate() + 2);
    const headers = { 'x-pcnx-token': app.token, 'content-type': 'application/json' };
    const response = await fetch(app.base + '/api/reports/download', {
      method: 'POST', headers, body: JSON.stringify({
        report: 'authorization-status', date_basis: 'authorization-end', start_date: '2026-11-20',
        end_date: [end.toISOString().slice(0, 10), '2026-12-01'].sort().at(-1),
        programs: [programs[0]], format: 'xlsx'
      })
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.match(response.headers.get('content-type'), /spreadsheetml/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(workbookVerdict(bytes).ok, true);
    assert.ok(bytes.includes(Buffer.from('SIM-000901-SITE')));
    assert.ok(!bytes.includes(Buffer.from('SIM-000902-SITE')));
  } finally { await app.close(); }
});

test('the remaining catalog report forms export synthetic records through the connector', { timeout: 180000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  const { programs, workbookVerdict } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'simulator-test', version: '1' });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const pull = async (report, filters) => {
    const result = await call('pcnx_report', {
      report, start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'],
      max_age_minutes: 0, wait_ms: 20000, ...filters
    });
    assert.equal(result.state, 'complete', `${report}: ${JSON.stringify(result)}`);
    return result.rows;
  };
  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await call('pcnx_connect', {})).state, 'ready');
    for (const [report, column, expected, filters] of [
      ['progress-note-status', 'Patient ID', ['000901'], { programs: [programs[0]] }],
      ['provider-services-closed', 'Status', ['Closed', 'Closed']],
      ['provider-services-submitted', 'Status', ['Submitted', 'Submitted']],
      ['discharge-reason', 'PATID', ['000902'], { start_date: '2026-11-10', end_date: '2026-11-10' }],
      ['county-aid-code', 'Patid-Ep', ['000901-01', '000902-01']],
      ['financial-eligibility-change', 'Audit Value', ['Add', 'Add']],
      ['medication-history', 'Patient ID', ['000901', '000902']],
      ['diagnosis-history', 'Record ID', ['000901'], { date_basis: 'diagnosis-entry', start_date: '2026-10-22', end_date: '2026-10-22' }],
      ['problem-list-reminder', 'PATID', ['000901'], { date_basis: 'next-review', start_date: '2026-10-20', end_date: '2026-10-20' }],
      ['documents-in-draft', 'Form Status', ['Draft', 'Draft']]
    ]) {
      assert.deepEqual((await pull(report, filters)).map(row => row[column]), expected, report);
    }
    const future = new Date();
    future.setUTCDate(future.getUTCDate() + 2);
    const futureDay = future.toISOString().slice(0, 10);
    assert.deepEqual(await pull('problem-list-reminder', { date_basis: 'next-update', start_date: futureDay, end_date: futureDay }), []);

    const response = await fetch(app.base + '/api/reports/download', {
      method: 'POST', headers: { 'x-pcnx-token': app.token, 'content-type': 'application/json' },
      body: JSON.stringify({ report: 'diagnosis-history', date_basis: 'diagnosis-date', start_date: '2026-10-20',
        end_date: '2026-10-20', programs: ['ALL'], format: 'xlsx' })
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(workbookVerdict(bytes).ok, true);
    assert.ok(bytes.includes(Buffer.from('000901')));
    assert.ok(!bytes.includes(Buffer.from('000902')));
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});

test('the synthetic billing forms export verified files through MCP', { timeout: 180000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 1 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'simulator-billing-test', version: '1' });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await call('pcnx_connect', {})).state, 'ready');
    for (const [report, format, count] of [['contract-performance-2023', 'csv', 1], ['eob-summary', 'xlsx', 1], ['check-eft', 'xlsx', 2]]) {
      const job = await call('pcnx_billing_export', {
        report, start_date: '2026-10-20', end_date: '2026-10-27', wait_ms: 45000
      });
      assert.equal(job.state, 'complete', `${report}: ${JSON.stringify(job)}`);
      assert.equal(job.result.format, format, report);
      assert.equal(job.result.file_count, count, report);
      if (report === 'check-eft') {
        assert.equal(job.result.checks.list_coverage, 'complete');
        assert.equal(job.result.checks.list_evidence, 'declared_total');
      }
    }
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});

test('synthetic client searches and chart navigation go through MCP and saved snapshots', { timeout: 120000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  const { newRunnerContext, origin } = await import('./report.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'simulator-client-chart-test', version: '1' });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const run = async (name, args) => {
    const queued = await call(name, args);
    return call('pcnx_job', { job_id: queued.id, wait_ms: 25000 });
  };
  const capture = async (name, args, parts = {}) => {
    const job = await run(name, args);
    assert.equal(job.state, 'complete', `${name}: ${JSON.stringify(job)}`);
    return call(name, { snapshot_id: job.id, ...parts });
  };
  const sage = args => capture('pcnx_sage_client_lookup', { last_name: 'Synthetic', ...args });
  const chart = (part, args) => capture('pcnx_patient_chart', { parts: [part], ...args }, { parts: [part] });

  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await call('pcnx_connect', {})).state, 'ready');
    const { proveHomeCommaSpacing } = await import('./sim/proof-client-search.test.mjs');
    await proveHomeCommaSpacing(app.runner.page);
    const probe = (page, method) => page.evaluate(async method => {
      try {
        await fetch('/sim/client-search?last=Synthetic', { method });
        return 'served';
      } catch {
        return 'blocked';
      }
    }, method);
    assert.equal(await probe(app.runner.page, 'POST'), 'blocked');
    const locked = await newRunnerContext(app.runner, app.runner.browser, {});
    try {
      const page = await locked.newPage();
      await page.goto(origin + '/#/home');
      assert.equal(await probe(page, 'GET'), 'blocked');
    } finally { await locked.close(); }

    for (const query of ['Alpha Synthetic', '901']) {
      const home = await capture('pcnx_patient_search', { query });
      assert.equal(home.source.identity_verified, false);
      assert.deepEqual(home.rows.map(row => [row.source_patid, row.name]), [['000901', 'Synthetic, Alpha']]);
    }

    const duplicate = await sage({ first_name: 'Alpha', dob: '1990-01-02' });
    assert.equal(duplicate.source.read_only_surface_verified, true);
    assert.equal(duplicate.source.changed_clinical_records, false);
    assert.equal(duplicate.source.coverage.captured_pages, 2);
    assert.equal(duplicate.source.coverage.visible_results_exhausted, true);
    assert.equal(duplicate.source.identity_match.status, 'ambiguous_ids');
    assert.equal(duplicate.source.identity_match.source_patid, undefined);
    assert.deepEqual(duplicate.source.identity_match.exact_source_patids, ['000901', '901']);
    assert.deepEqual(duplicate.rows.map(row => row.source_patid), ['000901', '901']);
    const missingDob = await sage({ first_name: 'Alpha' });
    assert.equal(missingDob.source.identity_match.status, 'missing_identifiers');
    assert.deepEqual(missingDob.rows.map(row => row.source_patid), ['000901', '901', '000904']);

    const near = await sage({ first_name: 'Gamma', dob: '1992-03-04' });
    assert.equal(near.source.identity_match.status, 'no_exact_match');
    assert.deepEqual(near.source.identity_match.near_candidates.map(row => [row.source_patid, row.reason]),
      [['000903', 'middle_initial']]);
    const unique = await sage({ first_name: 'Beta', dob: '1991-02-03' });
    assert.equal(unique.source.identity_match.status, 'unique_name_dob_match');
    assert.equal(unique.source.identity_match.source_patid, '000902');
    assert.equal(unique.source.identity_verified, false);

    const wrongName = await run('pcnx_patient_chart', { parts: ['profile'], patid: '000901', expected_name: 'Synthetic, Beta' });
    assert.equal(wrongName.state, 'complete');
    assert.equal(wrongName.result.state, 'needs_selection');
    assert.equal(wrongName.result.identity_verified, false);

    const profile = await chart('profile', { patid: '000901', expected_name: 'Synthetic, Alpha' });
    assert.equal(profile.source.identity.source_patid, '000901');
    assert.equal(profile.source.profile.identity.header_verified, true);
    assert.equal(profile.source.profile.identity.selected_client_verified, true);
    assert.equal(profile.source.profile.demographics.date_of_birth.value, '1990-01-02');
    assert.equal(profile.source.profile.episode_scope, 'All Episodes');
    assert.equal(profile.source.profile.episode_summary.current_episode, null);
    assert.deepEqual(profile.rows.map(row => row.source_episode_id), ['01', '02']);

    const loc = await chart('loc', { patid: '000901', episode: 'episode-02' });
    assert.equal(loc.source.chart_summary.actual_scope.chart_view.value, 'episode-02');
    assert.equal(loc.source.chart_summary.actual_scope.header.label, 'All Episodes');
    assert.deepEqual(loc.rows.map(row => [row.PATID, row['Actual Level of Care']]), [['000901', '2.1']]);
    const invalid = await run('pcnx_patient_chart', { parts: ['loc'], patid: '000901', episode: '02' });
    assert.equal(invalid.state, 'failed');
    assert.equal(invalid.code, 'EPISODE_SELECTION_REQUIRED');
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});

test('synthetic document index, WebNow previews and PDF printouts go through MCP', { timeout: 180000 }, async t => {
  const dir = await isolated(t);
  const { createServer } = await import('./server.mjs');
  const { buildServer } = await import('./mcp-server.mjs');
  const { newRunnerContext } = await import('./report.mjs');
  const { viewerOrigin, viewerPath } = await import('./sim/report-forms.mjs');
  const { webnowOrigin, webnowPath } = await import('./sim/chart-documents.mjs');
  process.env.PCNX_SIMULATOR = '1';
  process.env.PCNX_STATE_DIR = dir;
  const app = await createServer({ port: 0, browserWorkers: 2 });
  const server = buildServer({ toolset: 'compact' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'simulator-document-test', version: '1' });
  const raw = (name, args) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await raw(name, args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const capture = async (name, args) => {
    const queued = await call(name, args);
    const job = await call('pcnx_job', { job_id: queued.id, wait_ms: 45000 });
    assert.equal(job.state, 'complete', `${name}: ${JSON.stringify(job)}`);
    return job.id;
  };
  const rejected = async (name, args, code) => {
    const result = await raw(name, args);
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).code, code);
  };
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await call('pcnx_connect', {})).state, 'ready');
    const locked = await newRunnerContext(app.runner, app.runner.browser, {});
    try {
      const page = await locked.newPage();
      for (const url of [webnowOrigin + webnowPath + '?document=synthetic-plan',
        viewerOrigin + viewerPath + '?printout=progress-note-printout&patid=000901&start_date=2026-10-19&end_date=2026-10-21']) {
        await assert.rejects(page.goto(url), /ERR_BLOCKED_BY_CLIENT/);
      }
    } finally { await locked.close(); }
    const patient = { patid: '000901', expected_name: 'Synthetic, Alpha' };
    const indexId = await capture('pcnx_patient_chart', { ...patient, parts: ['documents'] });
    const index = await call('pcnx_patient_chart', { snapshot_id: indexId, parts: ['documents'] });
    assert.equal(index.source.identity.episode_scope, 'All Episodes');
    assert.equal(index.source.identity_verified, true);
    assert.equal(index.source.coverage.all_visible_category_pages_captured, true);
    assert.equal(index.source.sections.length, 8);
    const section = index.source.sections.find(x => x.category === 'Clinical Documentation');
    assert.equal(section.captured_pages, 2);
    assert.equal(section.captured_rows, 2);
    const [textDoc, scan] = index.rows;
    assert.deepEqual(index.rows.map(row => row.document_type), ['Synthetic Progress Note', 'Problem List/Treatment Plan']);
    assert.equal(new Set(index.rows.map(row => row.document_id)).size, 2);
    const missing = await call('pcnx_document_detail', { index_snapshot_id: indexId, document_id: `${indexId}:999` });
    const missed = await call('pcnx_job', { job_id: missing.id, wait_ms: 45000 });
    assert.equal(missed.state, 'failed');
    assert.equal(missed.code, 'DOCUMENT_NOT_FOUND');

    const detailId = await capture('pcnx_document_detail', { index_snapshot_id: indexId, document_id: textDoc.document_id });
    const detail = await call('pcnx_document_detail', { snapshot_id: detailId });
    assert.equal(detail.source.document.source_selection_verified, true);
    assert.equal(detail.source.document.document.document_id, textDoc.document_id);
    assert.equal(detail.source.changed_clinical_records, false);
    assert.match(detail.rows.map(row => row.text).join('\n'), /Synthetic read-only preview/);
    const batchId = await capture('pcnx_document_batch', {
      index_snapshot_id: indexId, document_ids: [textDoc.document_id, scan.document_id]
    });
    const batch = await call('pcnx_document_batch', { snapshot_id: batchId });
    assert.equal(batch.source.batch_status, 'complete', JSON.stringify(batch.source.stop_error));
    assert.deepEqual(batch.rows.map(row => row.document_id), [textDoc.document_id, scan.document_id]);
    assert.deepEqual(batch.rows.map(row => row.cleanup_state), ['closed', 'not_needed_final_item']);
    assert.equal(batch.rows[1].final_preview_verified, true);
    const scanArgs = { snapshot_id: batch.rows[1].snapshot_id, max_images: 2 };
    const images = await raw('pcnx_document_detail', scanArgs);
    assert.equal(images.isError, undefined, images.content[0].text);
    const saved = JSON.parse(images.content[0].text);
    assert.equal(saved.source.document.source_extraction.viewer_kind, 'netsmart_contentapps');
    assert.equal(saved.records, 2);
    assert.deepEqual(images.content.slice(1).map(image => {
      assert.equal(image.mimeType, 'image/png');
      return sha256(Buffer.from(image.data, 'base64'));
    }), saved.rows.map(row => row.sha256));
    await writeFile(saved.rows[0].source_file, 'tampered synthetic image');
    await rejected('pcnx_document_detail', scanArgs, 'SOURCE_CHANGED');

    for (const [kind, dateLabel] of [['progress-note', 'Date of Service'], ['medications', 'Medication Review Date']]) {
      const id = await capture('pcnx_printout', {
        ...patient, kind, start_date: '2026-10-19', end_date: '2026-10-21'
      });
      const printout = await call('pcnx_printout', { snapshot_id: id });
      assert.equal(printout.source.document_identity_verified, true);
      assert.equal(printout.source.document_dates_verified, true);
      assert.equal(printout.source.request.verified_before_generation, true);
      assert.equal(printout.source.pdf.source_origin, viewerOrigin);
      const text = printout.rows.map(row => row.text).join('\n');
      assert.match(text, new RegExp(`${dateLabel}: 10/20/2026`));
      assert.match(text, /10\/19\/2026 - 10\/21\/2026/);
      assert.match(text, /DIVINE HEALTHCARE SERVICES, INC\./);
      const pdf = await readFile(printout.source.pdf.source_file);
      assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
      assert.equal(sha256(pdf), printout.source.pdf.sha256);
      await writeFile(printout.source.pdf.source_file, 'tampered synthetic PDF');
      await rejected('pcnx_printout', { snapshot_id: id }, 'SOURCE_CHANGED');
    }
  } finally {
    await client.close();
    await server.close();
    await app.close();
  }
});
