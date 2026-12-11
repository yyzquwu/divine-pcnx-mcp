import { reports } from '../catalog.mjs';

const catalog = new Set(reports.map(({ id }) => id));
const elapsed = (start, end) => {
  const ms = Date.parse(end) - Date.parse(start);
  return ms >= 0 ? ms : null;
};
const timing = values => {
  const sorted = values.filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  const percentile = p => sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null;
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95) };
};
const increment = (obj, key) => { obj[key] = (obj[key] ?? 0) + 1; };
const minutes = ms => Math.round(ms / 60) / 1000;

export function scorecard({ jobs, catalogRequests, morningRequests, usage, telemetry, readyMs, elapsedMs, browserLaunches,
  scheduledCalls, dispatchedCalls, mcpErrors }) {
  const complete = jobs.filter(job => job.state === 'complete');
  const failed = jobs.filter(job => job.state === 'failed');
  const byReport = new Map(), windows = new Map();
  for (const job of jobs) {
    const { report, action } = job.filters;
    const name = action ? `${report}:${action}` : report;
    if (!byReport.has(name)) byReport.set(name, { latency: [], queue: [] });
    const group = byReport.get(name);
    group.latency.push(elapsed(job.created_at, job.finished_at));
    group.queue.push(elapsed(job.created_at, job.started_at));
    if (job.state === 'complete' && catalog.has(report)) {
      const { start_date, end_date, date_basis, programs } = job.filters;
      const key = JSON.stringify([report, start_date, end_date, date_basis, [...programs].sort()]);
      const window = windows.get(key) ?? { report, exports: 0 };
      window.exports++;
      windows.set(key, window);
    }
  }
  const windowHistogram = {}, byWindow = {}, failedCodes = {};
  let exported = 0;
  for (const { report, exports } of windows.values()) {
    increment(windowHistogram, exports);
    (byWindow[report] ??= []).push(exports);
    exported += exports;
  }
  for (const counts of Object.values(byWindow)) counts.sort((a, b) => b - a);
  for (const job of failed) {
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(job.code ?? '') ? job.code : 'UNSPECIFIED';
    increment(failedCodes, code);
  }
  const sum = (rows, kind) => rows.reduce((total, row) => total + row[kind], 0);
  const catalogUsage = usage.filter(row => catalog.has(row.kind));
  const morningUsage = catalogUsage.filter(row => morningRequests.has(row.requested_by));
  const acquisitions = jobs.map(job => job.performance).filter(value => Number.isFinite(value?.worker_acquire_ms));
  const acquire = match => timing(acquisitions.filter(p => match(p.worker_reused)).map(p => p.worker_acquire_ms));
  return {
    elapsed_ms: Math.round(elapsedMs),
    ready_at_home_ms: readyMs === null ? null : Math.round(readyMs),
    chrome_launches: browserLaunches,
    work_minutes: minutes(telemetry.workMs),
    held_minutes: minutes(telemetry.heldMs),
    jobs: {
      submitted: jobs.length, complete: complete.length, failed: failed.length,
      unfinished: jobs.length - complete.length - failed.length,
      held: telemetry.heldJobs.size, needed_person: telemetry.personJobs.size,
      failed_by_code: failedCodes
    },
    mcp: { scheduled: scheduledCalls, dispatched: dispatchedCalls, errors_by_code: mcpErrors },
    catalog_requests: {
      all: catalogRequests, reused: sum(catalogUsage, 'reused'), joined: sum(catalogUsage, 'joined'),
      morning: [...morningRequests.values()].reduce((total, n) => total + n, 0),
      morning_reused: sum(morningUsage, 'reused'), morning_joined: sum(morningUsage, 'joined')
    },
    catalog_exports: {
      completed: exported,
      distinct_windows: windows.size,
      repeated: exported - windows.size,
      windows_by_export_count: windowHistogram,
      exports_per_window_by_report: Object.fromEntries(Object.entries(byWindow).sort())
    },
    worker_acquire_ms: {
      kept_window: acquire(reused => reused === true),
      new_window: acquire(reused => reused === false),
      unclassified: acquire(reused => reused === undefined)
    },
    queue_wait_ms: timing(jobs.map(job => elapsed(job.created_at, job.started_at))),
    by_report: Object.fromEntries([...byReport].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, group]) =>
      [name, { latency_ms: timing(group.latency), queue_wait_ms: timing(group.queue) }]))
  };
}

export function sampleActivity(app) {
  const metrics = { workMs: 0, heldMs: 0, heldJobs: new Set(), personJobs: new Set() };
  let last = performance.now();
  let stopped = false;
  const sample = () => {
    const now = performance.now();
    if (app.queue.paused) {
      metrics.heldMs += now - last;
      for (const job of app.store.jobs(['queued', 'waiting_sign_in'])) metrics.heldJobs.add(job.id);
      const reviewJob = app.store.queueHold()?.job_id;
      if (reviewJob) {
        metrics.heldJobs.add(reviewJob);
        metrics.personJobs.add(reviewJob);
      }
      if (app.autoReconnect.snapshot().needs_person) {
        for (const job of app.store.jobs(['waiting_sign_in'])) metrics.personJobs.add(job.id);
      }
    } else if (app.queue.active.size) {
      metrics.workMs += now - last;
    }
    last = now;
  };
  const timer = setInterval(sample, 200);
  return () => {
    if (!stopped) {
      stopped = true;
      clearInterval(timer);
      sample();
    }
    return metrics;
  };
}
