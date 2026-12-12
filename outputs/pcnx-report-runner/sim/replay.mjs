import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { replayPython } from './replay-python.mjs';

const jobTools = new Set(['pcnx_report', 'pcnx_billing_export', 'pcnx_patient_chart', 'pcnx_sage_client_lookup']);

async function replay(day) {
  const python = replayPython();
  const state = await mkdtemp(path.join(tmpdir(), 'pcnx-weekday-'));
  let app, server, client, finishActivity;
  try {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase().startsWith('PCNX_')) delete process.env[key];
    }
    process.env.PCNX_SIMULATOR = '1';
    process.env.PCNX_STATE_DIR = state;
    process.env.PCNX_PYTHON = python;
    const { dispatchWeekdayWaves, weekdaySchedule, currentSchedule, shortSchedule, replaySeed, morning } = await import('./replay-profile.mjs');
    process.env.PCNX_SIM_DATA_SEED = String(replaySeed);
    const [{ createServer }, { createClient }, { buildServer }, { Client }, { InMemoryTransport },
      { sampleActivity, scorecard }, { pacificDay }] = await Promise.all([
      import('../server.mjs'), import('../client.mjs'), import('../mcp-server.mjs'),
      import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/inMemory.js'),
      import('./replay-scorecard.mjs'), import('../freshness.mjs')
    ]);
    app = await createServer({ port: 0, browserWorkers: 4 });
    let browserLaunches = 0;
    const simulator = app.runner.simulator;
    const launch = simulator.launchBrowser;
    simulator.launchBrowser = async (...args) => {
      const browser = await launch(...args);
      browserLaunches++;
      return browser;
    };
    const api = createClient({
      read: async () => JSON.stringify({ base: app.base, token: app.token, simulator: true }),
      start: async () => { throw new Error('Replay cannot start a different service.'); }
    });
    server = buildServer({ api, toolset: 'compact' });
    client = new Client({ name: `sim-${day}`, version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);

    const mcpErrors = {};
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 250000 });
      const data = JSON.parse(result.content[0].text);
      if (!result.isError) return data;
      const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(data.code ?? '') ? data.code : 'UNSPECIFIED';
      mcpErrors[code] = (mcpErrors[code] ?? 0) + 1;
      return null;
    };
    const pending = job => ['queued', 'running'].includes(job?.state);
    const follow = async job => {
      const deadline = performance.now() + 180000;
      while (job?.id && pending(job) && !app.queue.paused && performance.now() < deadline) {
        job = await call('pcnx_job', { job_id: job.id, wait_ms: 2000 });
      }
    };
    const started = performance.now();
    const firstDay = pacificDay(Date.now());
    const scheduled = ({ short: shortSchedule, weekday: weekdaySchedule, current: currentSchedule })[day]();
    const morningRequests = new Map();
    const scheduledCalls = scheduled.reduce((total, group) => total + group.requests.length, 1);
    let readyMs = null, catalogRequests = 0, dispatchedCalls = 1;
    finishActivity = sampleActivity(app);
    const connect = call('pcnx_connect', {}).then(result => {
      if (result?.state !== 'ready') return false;
      readyMs = performance.now() - started;
      return true;
    });
    const settled = await dispatchWeekdayWaves(scheduled, connect, async ({ minute, caller, requests }) => {
      if (app.queue.paused) return;
      dispatchedCalls += requests.length;
      const results = await Promise.allSettled(requests.map(async ({ name, args }) => {
        if (name === 'pcnx_report') {
          catalogRequests++;
          if (minute < morning) morningRequests.set(caller, (morningRequests.get(caller) ?? 0) + 1);
        }
        await follow(await call(name, jobTools.has(name) ? { ...args, requested_by: caller } : args));
      }));
      if (results.some(result => result.status === 'rejected')) throw new Error('MCP transport failed.');
    });
    if (settled.some(result => result.status === 'rejected')) throw new Error('MCP transport failed.');
    const usage = await call('pcnx_usage', { from: firstDay, to: pacificDay(Date.now()), include_freshness: false });
    const report = scorecard({
      jobs: app.store.jobs(), catalogRequests, morningRequests, scheduledCalls, dispatchedCalls,
      usage: usage?.by_day_caller_kind ?? [],
      elapsedMs: performance.now() - started, readyMs, browserLaunches, telemetry: finishActivity(), mcpErrors
    });
    const { failed, unfinished, complete } = report.jobs;
    // Every short-profile call after connecting is expected to produce one distinct job.
    const completedShortWork = day !== 'short' || complete === scheduledCalls - 1;
    if (day === 'current') report.profile = day;
    return { report, ok: readyMs !== null && dispatchedCalls === scheduledCalls && !failed && !unfinished && !Object.keys(mcpErrors).length && completedShortWork };
  } finally {
    finishActivity?.();
    try {
      try { await client?.close(); } finally { await server?.close(); }
    } finally {
      await app?.close();
      await rm(state, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

const [option, day, ...rest] = process.argv.slice(2);
if (process.env.PCNX_SIMULATOR !== '1' || option !== '--day' || !['weekday', 'short', 'current'].includes(day) || rest.length) {
  console.error('SIM_REPLAY_INVALID_CONFIG: Set PCNX_SIMULATOR=1 and pass --day weekday, --day short or --day current.');
  process.exitCode = 1;
} else {
  try {
    const { report, ok } = await replay(day);
    console.log(JSON.stringify(report, null, 2));
    if (!ok) process.exitCode = 1;
  } catch {
    console.error('SIM_REPLAY_FAILED');
    process.exitCode = 1;
  }
}
