import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {csvFor, fixtureDelayMs, marker, startFixture, viewerOrigin, workload} from './worker-throughput.fixture.mjs';

const baseRef = '4df2a5f';
const {values: options} = parseArgs({options: {
  'runner-root': {type: 'string'}, repeats: {type: 'string', default: '2'},
  'baseline-only': {type: 'boolean'}, 'headed-fixture': {type: 'boolean'}, help: {type: 'boolean'},
}});
if (options.help) {
  console.log('node worker-throughput.bench.mjs --runner-root <runner source directory> [--repeats 1-4] [--baseline-only] [--headed-fixture]');
  process.exit(0);
}
assert(options['runner-root'], 'Supply --runner-root explicitly. Use --help for usage.');
assert(/^[1-4]$/.test(options.repeats), '--repeats must be an integer from 1 to 4.');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8'}).trim();
const readModule = (root, file) => import(pathToFileURL(path.join(root, file)));
const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repo = git(benchDir, 'rev-parse', '--show-toplevel');
const source = await realpath(options['runner-root']);
const deps = await realpath(path.join(source, 'node_modules'));
const evidence = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pcnx-worker-throughput-')));
const writeJson = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n');
const baseline = path.join(evidence, 'published', 'outputs', 'pcnx-report-runner');
const candidate = path.join(evidence, 'candidate');
const headedFixture=options['headed-fixture']===true;
const config = {auto_sign_in: false, reuse_session: false, headless: !headedFixture};
const runtimeAssets = ['package.json', 'package-lock.json', 'Vault.ps1', 'billing-kernel.ps1'];
const sourceFiles = async root => (await readdir(root, {withFileTypes: true})).filter(entry =>
  entry.isFile() && (entry.name.endsWith('.mjs') || runtimeAssets.includes(entry.name)) &&
  !entry.name.startsWith('worker-throughput.')).map(entry => entry.name).sort();
const sourceHash = async root => Object.fromEntries(await Promise.all((await sourceFiles(root)).map(async name =>
  [name, sha(await readFile(path.join(root, name)))])));

// A clean archive and a candidate source snapshot prevent either runner from reading local settings or state.
const revision = git(repo, 'rev-parse', baseRef + '^{commit}');
const archive = path.join(evidence, 'published.tar');
await mkdir(path.join(evidence, 'published'));
git(repo, 'archive', '--format=tar', '--output=' + archive, revision, 'outputs/pcnx-report-runner');
execFileSync('tar', ['-xf', archive, '-C', path.join(evidence, 'published')]);
const sources = [{label: 'published', root: baseline, revision}];
if (!options['baseline-only']) {
  await mkdir(candidate);
  const manifest = await sourceHash(source);
  for (const name of Object.keys(manifest)) await copyFile(path.join(source, name), path.join(candidate, name));
  assert.deepEqual(await sourceHash(candidate), manifest, 'Candidate changed during snapshot. Rerun with stable sources.');
  assert.deepEqual(await sourceHash(source), manifest, 'Candidate changed during snapshot. Rerun with stable sources.');
  const head = git(source, 'rev-parse', 'HEAD');
  sources.push({label: 'candidate', root: candidate, revision: head,
    sourceStatus: git(source, 'status', '--short', '--untracked-files=all', '--', '.').split('\n').filter(Boolean)});
}
async function dependencyLock(root) {
  const {packages} = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  // The runner's own release number can change while the installed dependency tree stays identical.
  const {version: _runnerVersion, ...main} = packages[''];
  return {...packages, '': main};
}
const lock = await dependencyLock(source);
for (const name of Object.keys(lock[''].dependencies)) {
  const installed = JSON.parse(await readFile(path.join(deps, name, 'package.json'), 'utf8'));
  assert.equal(installed.version, lock['node_modules/' + name].version, 'Installed dependency differs for ' + name);
}
for (const ref of sources) {
  assert.deepEqual(await dependencyLock(ref.root), lock, 'The installed dependency set must match both source locks.');
  ref.files = await sourceHash(ref.root);
  ref.sourceSha256 = sha(JSON.stringify(ref.files));
  await symlink(deps, path.join(ref.root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeJson(path.join(ref.root, 'config.json'), config);
}
const require = createRequire(path.join(source, 'package.json'));
const {chromium} = require('playwright');
const playwrightVersion = require('playwright/package.json').version;
console.log('Raw benchmark evidence:', evidence);
await writeJson(path.join(evidence, 'manifest.json'), {
  recordedAt: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch,
  playwrightVersion, sources, candidateSource: source,
  harness: Object.fromEntries(await Promise.all(['worker-throughput.bench.mjs', 'worker-throughput.fixture.mjs'].map(async name =>
    [name, sha(await readFile(path.join(benchDir, name)))]))),
  workload, fixtureDelayMs, repeats: Number(options.repeats), config,
  measurementLimits: [
    'The published and candidate service code run from isolated snapshots, with identical synthetic fixtures and freshly restored anonymous test sessions.',
    'Each batch starts with a warmed authenticated Home. A separate cold browser and restored session measurement starts each arm.',
    'Only the normal private connection file inside the unique temporary state is written. No install or launcher registration, production auth, archive/workflow bridges, or live session is used.',
    headedFixture ? 'The isolated synthetic service is configured with a headed owner. All browser launches honor the requested mode.' : 'All launches are forced headless. Requested options and effective mode are recorded separately.',
    'Page counts, browser launches, explicit Playwright bringToFront calls and document focus/visibility are observed. Native window visibility and OS foreground focus are not measured.',
    'Only verified synthetic report and lookup timings are representative of this batch. The fixture contains local delays and does not model live PCNX, MFA, or operator review.',
    'Queue wait uses persisted millisecond wall timestamps. Other timings use one monotonic clock per run. Setup is measured independently of timed batch throughput.',
    'Nearest-rank p95 has a small sample and may equal the maximum. Use n and maximum with it; these runs do not estimate a production tail.',
  ],
});

const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;
const scope = new AsyncLocalStorage();

function observeMethod(receiver, key, label, event, select = () => ({})) {
  const fn = receiver[key];
  assert.equal(typeof fn, 'function', 'Missing real method ' + key);
  receiver[key] = async function (...args) {
    const metadata = select(...args);
    event(label + '-start', metadata);
    try {
      const result = await fn.apply(this, args);
      event(label + '-end', metadata);
      return result;
    } catch (error) {
      event(label + '-error', {...metadata, code: error.code ?? error.name});
      throw error;
    }
  };
  return () => { receiver[key] = fn; };
}

function isolatedChromium(fixture, origin, event, browsers, pendingCloses) {
  let contexts = 0, pages = 0, launches = 0;
  async function configure(context, launch) {
    const contextNumber = ++contexts;
    event('browser-context', {context: contextNumber});
    context.on('page', page => {
      const pageNumber = ++pages;
      event('page-open', {page: pageNumber, context: contextNumber});
      page.on('close', () => event('page-close', {page: pageNumber, context: contextNumber}));
      if(headedFixture){
        void (async()=>{
          const session=await context.newCDPSession(page);
          try{
            const {windowId}=await session.send('Browser.getWindowForTarget');
            if(!page.isClosed())event('window-observed',{launch,page:pageNumber,windowId});
          }finally{await session.detach().catch(()=>{});}
        })().catch(()=>event('window-unmeasured',{launch,page:pageNumber}));
      }
      const bringToFront = page.bringToFront.bind(page);
      page.bringToFront = (...args) => {
        event('bring-to-front', {page: pageNumber, context: contextNumber});
        return bringToFront(...args);
      };
    });
    await context.routeWebSocket('**/*', ws => ws.close());
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      const allowed = req.method() === 'GET' && (
        (url.origin === origin && ['/', '/_synthetic/search', '/_synthetic/mark'].includes(url.pathname)) ||
        (url.origin === viewerOrigin && ['/AvatarNX-ReportViewer/View.aspx', '/_synthetic/controls',
          '/_synthetic/heading', '/_synthetic/download'].includes(url.pathname)));
      if (!allowed) {
        event('blocked-browser-request', {site: url.origin === origin || url.origin === viewerOrigin ? 'fixture' : 'external', path: url.pathname});
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      try {
        const response = await fetch(fixture.url + url.pathname + url.search, {redirect: 'error', signal: AbortSignal.timeout(8000)});
        await route.fulfill({
          status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()),
        });
      } catch (error) {
        event('fixture-route-error', {path: url.pathname, code: error.name});
        await route.abort('failed').catch(() => {});
      }
    });
    return context;
  }
  return {launch: async request => {
    const launch = ++launches;
    const actual = {...request, headless: headedFixture ? request.headless !== false : true, timeout: 12000, proxy: {
      server: fixture.url, bypass: '<-loopback>',
    }, args: [...(request.args ?? []), '--enable-automation', '--disable-background-networking',
      '--disable-quic', '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']};
    event('browser-launch-start', {launch, requested: request, effective: actual});
    const browser = await chromium.launch(actual);
    browsers.add(browser);
    const closeBrowser = browser.close.bind(browser);
    let closeCalls=0;
    browser.close = (...args) => {
      const closeCall=++closeCalls;
      event('browser-close-start', {launch,closeCall});
      const completion=closeBrowser(...args).finally(()=>{
        pendingCloses.delete(completion);
        event('browser-close-end',{launch,closeCall});
      });
      pendingCloses.add(completion);
      return completion;
    };
    browser.on('disconnected', () => event('browser-disconnected', {launch}));
    const protocol = await browser.newBrowserCDPSession();
    let relevantFlags;
    try {
      const {arguments: args} = await protocol.send('Browser.getBrowserCommandLine');
      relevantFlags = args.filter(arg => /^--(?:headless|proxy-server|proxy-bypass-list|remote-debugging-|host-resolver-rules|disable-quic|webrtc-ip-handling-policy)/.test(arg));
      assert.equal(relevantFlags.some(arg => /^--headless(?:=|$)/.test(arg)), actual.headless, 'Chromium reported an unexpected launch mode');
      assert(relevantFlags.includes('--proxy-server=' + fixture.url), 'Chromium did not report the isolated loopback proxy');
      assert(relevantFlags.includes('--remote-debugging-pipe') && !relevantFlags.some(a => a.startsWith('--remote-debugging-port')),
        'Chromium debug transport was not isolated to its owned pipe');
    } finally { await protocol.detach(); }
    event('browser-launch-end', {launch, chromeVersion: browser.version(), relevantFlags});
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async options => configure(await newContext({...options, serviceWorkers: 'block'}),launch);
    return browser;
  }};
}

const stats = values => {
  if (!values.length) return null;
  const order = [...values].sort((a, b) => a - b), at = q => order[Math.max(0, Math.ceil(q * order.length) - 1)];
  return {n: order.length, mean: Math.round(order.reduce((a, b) => a + b, 0) / order.length * 10) / 10,
    p50: at(0.5), p95: at(0.95), max: order.at(-1)};
};

function summarize(raw) {
  const {events, jobs, capacity} = raw;
  const at = (type, key) => events.find(e => e.type === type && (key === undefined || e.key === key))?.ms;
  function jobIntervals(reportStart) { return jobs.flatMap(job => {
    const start = at(job.kind === 'report' ? reportStart : 'search-request', job.key);
    const end = at(job.kind === 'report' ? 'download-request' : 'search-rendered', job.key);
    if (start !== undefined && end !== undefined) return [{key: job.key, kind: job.kind, start, end}];
    return [];
  }); }
  const intervals = jobIntervals('report-date-entered');
  const overlap = intervals.flatMap(a => intervals.filter(b => b.key > a.key && a.start < b.end && b.start < a.end)
    .map(b => ({keys: [a.key, b.key], overlapMs: Math.min(a.end, b.end) - Math.max(a.start, b.start)})));
  const bypasses = (spans) => spans.filter(i => i.kind === 'report').flatMap(report => jobs.filter(j => {
    const done = at('queue-execute-end', j.key);
    return j.kind === 'lookup' && j.verified && j.key > report.key && done > report.start && done < report.end;
  }).map(j => ({slow: report.key, fast: j.key, marginMs: report.end - at('queue-execute-end', j.key)})));
  const diffs = (begin, end) => workload.flatMap(({key}) => {
    const a = at(begin, key), b = at(end, key);
    return a === undefined || b === undefined ? [] : [b - a];
  });
  const end = at('batch-drained'), start = at('batch-enqueue-start'), dispatched = at('batch-dispatched');
  const wall = end - start;
  const verified = jobs.filter(job => job.verified).length;
  const queueWait = predicate => jobs.filter(predicate).flatMap(j => j.startedAt ? [Date.parse(j.startedAt) - Date.parse(j.createdAt)] : []);
  const samples = {
    queueWaitMs: queueWait(() => true),
    lookupQueueWaitMs: queueWait(j => j.kind === 'lookup'),
    reportQueueWaitMs: queueWait(j => j.kind === 'report'),
    anchorStartupMs: at('anchor-ready') === undefined ? [] : [at('anchor-ready') - at('anchor-opening')],
    workerStartupMs: diffs('worker-acquire-start', 'worker-acquire-end'),
    reportPageStartupMs: diffs('report-page-start', 'report-page-end'),
    lookupPageStartupMs: diffs('task-page-start', 'task-page-end'),
  };
  const launches = events.filter(e => e.type === 'browser-launch-start');
  const windows=new Set(),openPages=new Map();let peakWindows=0;
  for(const e of events){
    if(e.type==='window-observed'){
      const id=e.launch+'-'+e.windowId;
      windows.add(id);openPages.set(e.page,id);
      peakWindows=Math.max(peakWindows,new Set(openPages.values()).size);
    }else if(e.type==='page-close')openPages.delete(e.page);
  }
  return {
    capacity, verified, errors: jobs.filter(j => !j.verified || j.code || j.cleanupWarning).map(j => ({
      key: j.key, state: j.state, code: j.code, validation: j.validation, cleanupWarning: j.cleanupWarning,
    })),
    enqueueToDrainMs: Number.isFinite(wall) ? wall : null,
    dispatchToDrainMs: end === undefined || dispatched === undefined ? null : end - dispatched,
    jobsPerMinute: wall > 0 ? Math.round(verified * 600000 / wall) / 10 : null,
    samples, ...Object.fromEntries(Object.entries(samples).map(([metric, values]) => [metric, stats(values)])),
    substantiveIntervals: intervals, substantiveOverlap: overlap,
    peakSubstantiveOverlap: Math.max(0, ...intervals.map(a => intervals.filter(b => b.start <= a.start && a.start < b.end).length)),
    slowBypass: bypasses(intervals),
    bypassDuringRender: bypasses(jobIntervals('report-render-start')),
    browser: {
      requestedHeadedLaunches: launches.filter(e => e.requested.headless === false).length,
      requestedHeadlessLaunches: launches.filter(e => e.requested.headless === true).length,
      actualHeadedLaunches: launches.filter(e => e.effective.headless === false).length,
      contexts: events.filter(e => e.type === 'browser-context').length,
      pages: events.filter(e => e.type === 'page-open').length, focusSamples: events.filter(e => 'focused' in e).length,
      focusedSamples: events.filter(e => e.focused).length, blurEvents: events.filter(e => e.type === 'blur').length,
      blockedExternalRequests: events.filter(e => e.type === 'blocked-browser-request' && e.site === 'external').length,
      blockedUnexpectedFixturePaths: events.filter(e => e.type === 'blocked-browser-request' && e.site === 'fixture' && e.path !== '/favicon.ico').length,
      unexpectedFixtureRequests: events.filter(e => e.type === 'unexpected-fixture-request').length,
      explicitBringToFrontCalls: events.filter(e => e.type === 'bring-to-front').length,
      chromiumWindowSample:headedFixture?{distinct:windows.size,peak:peakWindows,
        pagesMeasured:events.filter(e=>e.type==='window-observed').length,
        pagesOpened:events.filter(e=>e.type==='page-open').length}:null,
      osForegroundFocus: 'unmeasured',
    },
  };
}

async function verify(job, expected, runDir) {
  if (job.state !== 'complete') return {};
  if (expected.kind === 'report') {
    const result = job.result, expectedCsv = Buffer.from(csvFor(expected));
    const artifact = await readFile(path.join(runDir, 'downloads', result.name));
    assert.equal(result.records, 1);
    assert.equal(result.bytes, expectedCsv.length);
    assert.deepEqual(artifact, expectedCsv);
    return {verified: true, artifact: result.name, sha256: sha(artifact)};
  }
  const file = path.join(runDir, 'state', 'private', 'documents', job.id + '.json');
  const artifact = await readFile(file);
  const snapshot = JSON.parse(artifact);
  const reference = rows => rows.map(({patid, name}) => [patid, name]);
  for (const candidates of [job.result.candidates, snapshot.candidates]) {
    assert.deepEqual(reference(candidates), [[expected.query, expected.name]]);
  }
  assert.equal(sha(artifact), job.result.sha256);
  return {verified: true, artifact: path.basename(file), sha256: sha(artifact)};
}

async function measure(ref, capacity, repetition) {
  const dir = path.join(evidence, `${ref.label}-r${repetition}-w${capacity}`);
  await mkdir(path.join(dir, 'downloads'), {recursive: true});
  const [{createServer}, {Runner, origin, provider, programs}, {reportById}, {closeVaultWorkers}, {BillingKernel}] = await Promise.all(
    ['server.mjs', 'report.mjs', 'catalog.mjs', 'vault.mjs', 'billing-kernel.mjs'].map(file => readModule(ref.root, file)));
  const events = [], jobs = [], browsers = new Set(), pendingCloses=new Set(), restores = [];
  const clock = performance.now();
  const event = (type, data = {}) => events.push({type, ms: elapsed(clock), ...data});
  const operationEvent = (type, data) => event(type, {...scope.getStore(), ...data});
  const fixture = await startFixture(event, reportById('progress-note-status'), provider, programs[0]);
  assert.notEqual(origin, viewerOrigin, 'Expected separate report application and viewer origins');
  const ownershipKernel=new BillingKernel();
  let app, failure;
  try {
    const downloads = path.join(dir, 'downloads');
    const owner = new Runner(downloads, {chromium: isolatedChromium(fixture, origin, event, browsers,pendingCloses)}, {
      prepareAuth: async () => ({cfg: config, session: {version: 2, storage_state: {cookies: [], origins: []},
        session_storage: {[origin]: [marker]}}}),
      localVault: async () => { throw Error('Synthetic run forbids credential or session vault access'); },
    });
    app = await createServer({
      port: 0, stateDir: path.join(dir, 'state'), downloads, runner: owner, ownershipKernel, browserWorkers: capacity,
      alertWebhook: '', autoRecoverPollMs: 120000, autoRecoverDelays: [120000],
      inquiry: async () => { throw Error('Synthetic inquiry is disabled'); },
    });
    const {queue, workers, store, base, token} = app;
    const registration = JSON.parse(await readFile(path.join(dir, 'state', 'private', 'connection.json'), 'utf8'));
    assert(registration.pid === process.pid && registration.base === base && registration.token === token,
      'Temporary service registration did not match its own listener');
    assert.equal(new URL(base).hostname, '127.0.0.1');
    assert.equal(app.archive, null, 'Archive bridge must be disabled');
    assert.equal(app.workflows, null, 'Workflow bridge must be disabled');
    event('temporary-registration-verified', {port: Number(new URL(base).port), archive: false, workflows: false});
    assert.equal(Boolean(workers), capacity === 4, 'Unexpected real service worker mode');
    if (workers) {
      assert.equal(workers.limit, capacity);
      restores.push(observeMethod(workers, 'acquire', 'worker-acquire', operationEvent));
      restores.push(observeMethod(workers, 'release', 'worker-release', operationEvent));
    }
    restores.push(observeMethod(Runner.prototype, 'acquireReportPage', 'report-page', operationEvent));
    restores.push(observeMethod(Runner.prototype, 'acquireTaskPage', 'task-page', operationEvent));
    const byId = new Map(), execute = queue.execute;
    queue.execute = function (job, ...rest) {
      return scope.run({key: byId.get(job.id)}, async () => {
        operationEvent('queue-execute-start', {parallel: rest[0] === true});
        try { return await execute.call(this, job, ...rest); }
        finally { operationEvent('queue-execute-end'); }
      });
    };
    event('anchor-opening');
    assert.equal((await owner.open({interactive: false})).state, 'ready');
    event('anchor-ready');
    // Queue creation and worker selection are the service's. The initial gate only makes the burst order repeatable.
    queue.paused = true;
    event('batch-enqueue-start');
    const enqueued = [];
    for (const item of workload) {
      const route = item.kind === 'report' ? '/api/reports/export' : '/api/patient/documents';
      const response = await fetch(base + route, {
        method: 'POST', headers: {'X-PCNX-Token': token, 'content-type': 'application/json'},
        body: JSON.stringify(item.body), signal: AbortSignal.timeout(8000),
      });
      const submitted = await response.json();
      assert.equal(response.status, 202, JSON.stringify(submitted));
      assert.equal(submitted.state, 'queued');
      byId.set(submitted.id, item.key);
      enqueued.push({id: submitted.id, item});
      event('enqueued', {key: item.key, id: submitted.id, createdAt: submitted.created_at});
    }
    const waits = Promise.all(enqueued.map(({id}) => queue.wait(id, {timeoutMs: 45000})));
    event('batch-dispatched');
    queue.resume();
    await waits;
    const deadline = performance.now() + 2000;
    while (queue.busy && performance.now() < deadline) await sleep(25);
    assert.equal(queue.busy, false, 'The service did not drain');
    event('batch-drained');
    for (const {id, item} of enqueued) {
      const job = store.job(id);
      const entry = {key: item.key, kind: item.kind, id, state: job.state, code: job.code ?? null,
        attempts: job.attempts, createdAt: job.created_at, startedAt: job.started_at,
        finishedAt: job.finished_at, performance: job.performance,
        cleanupWarning: job.cleanup_warning ?? job.result?.cleanup_warning ?? null};
      try { Object.assign(entry, await verify(job, item, dir)); }
      catch (error) { entry.validation = error.message; }
      jobs.push(entry);
    }
    assert(jobs.every(j => j.verified && j.attempts === 1 && !j.cleanupWarning), 'One or more jobs did not verify on the first attempt');
    assert.equal(events.filter(e => e.type === 'worker-acquire-end').length, capacity === 4 ? workload.length : 0,
      'A job ran outside the expected service worker path');
    assert.equal(new Set(jobs.map(j => j.sha256)).size, workload.length, 'Synthetic artifacts were not distinct');
    assert.equal(queue.paused, false, 'Service ended under a queue hold');
    assert.equal(workers?.held.size ?? 0, 0, 'A worker remained held');
  } catch (error) {
    failure = {code: error.code ?? error.name, message: error.message, stack: error.stack};
  } finally {
    for (const restore of restores) restore();
    const closeOwnedBrowsers = async () => {
      // A second Playwright close may resolve as soon as its transport disconnects.
      // Include the first close so a previous arm's Chrome cleanup cannot go unobserved.
      const closing=[...pendingCloses,...[...browsers].map(browser=>browser.close())];
      let timer;
      try{
        const result=await Promise.race([Promise.allSettled(closing),new Promise(resolve=>{
          timer=setTimeout(()=>resolve(null),60000);
        })]);
        if(!result||result.some(r=>r.status==='rejected')){
          event('fixture-browser-close-error',{pending:pendingCloses.size});
          failure??={code:'FIXTURE_BROWSER_CLOSE_INCOMPLETE',message:'Fixture browser cleanup did not settle successfully.'};
        }
      }finally{clearTimeout(timer);}
    };
    if (app?.queue.busy) await closeOwnedBrowsers();
    try { event('service-close-start'); await app?.close(); event('service-close-end'); } catch (error) {
      event('service-close-error', {code: error.code ?? error.name});
      failure ??= {code: error.code ?? error.name, message: error.message};
      await closeOwnedBrowsers();
      try { await app.close(); } catch (retry) {
        event('service-close-retry-error', {code: retry.code ?? retry.name});
        // Preserve both failures in the evidence, then dispose the benchmark's own
        // ephemeral listener so it cannot keep the command alive after the run.
        app.server.closeAllConnections();
        await new Promise(resolve=>app.server.close(resolve));
        if(ownershipKernel.guardian&&!ownershipKernel.guardian.exited()){
          try{await ownershipKernel.guardian.close();event('fixture-lease-released');}
          catch(leaseError){event('fixture-lease-release-error',{code:leaseError.code??leaseError.name});}
        }
      }
    }
    await closeOwnedBrowsers();
    closeVaultWorkers();
    await fixture.close();
  }
  const raw = {label: ref.label, revision: ref.revision, sourceSha256: ref.sourceSha256,
    repetition, capacity, fixturePort: new URL(fixture.url).port, servicePort: app ? new URL(app.base).port : null,
    jobs, events, failure};
  raw.summary = summarize(raw);
  await writeJson(path.join(dir, 'raw.json'), raw);
  return {label: ref.label, repetition, ...raw.summary, failure, raw: path.join(dir, 'raw.json')};
}

const results = [];
for (let repetition = 1; repetition <= Number(options.repeats); repetition++) {
  const order = repetition % 2 ? [1, 4] : [4, 1];
  for (const ref of repetition % 2 ? sources : [...sources].reverse()) {
    for (const capacity of order) {
      const result = await measure(ref, capacity, repetition);
      results.push(result);
      console.log(JSON.stringify({source: result.label, repetition, capacity, verified: result.verified,
        jobsPerMinute: result.jobsPerMinute, peakSubstantiveOverlap: result.peakSubstantiveOverlap,
        slowBypass: result.slowBypass.length, raw: result.raw, failure: result.failure?.message}));
    }
  }
}
await writeJson(path.join(evidence, 'summary.json'), results);
const arms = [];
for (const {label} of sources) {
  for (const capacity of [1, 4]) {
    const runs = results.filter(r => r.label === label && r.capacity === capacity);
    const verified = runs.reduce((total, r) => total + r.verified, 0);
    const elapsedMs = runs.reduce((total, r) => total + (r.enqueueToDrainMs ?? 0), 0);
    arms.push({
      source: label, capacity, repetitions: runs.length, verified, errors: runs.flatMap(r => r.errors),
      runsWithFailure: runs.filter(r => r.failure).length,
      jobsPerMinute: elapsedMs ? Math.round(verified * 600000 / elapsedMs) / 10 : null,
      wallMs: stats(runs.flatMap(r => r.enqueueToDrainMs ?? [])),
      peakSubstantiveOverlap: runs.map(r => r.peakSubstantiveOverlap),
      slowBypassPairs: runs.map(r => r.slowBypass.length),
      bypassDuringRenderPairs: runs.map(r => r.bypassDuringRender.length),
      ...Object.fromEntries(Object.keys(runs[0].samples).map(metric => [metric, stats(runs.flatMap(r => r.samples[metric]))])),
    });
  }
}
await writeJson(path.join(evidence, 'aggregate.json'), arms);
if (results.some(r => r.failure || r.verified !== workload.length || r.browser.blockedExternalRequests ||
    r.browser.blockedUnexpectedFixturePaths || r.browser.unexpectedFixtureRequests ||
    r.substantiveIntervals.length !== workload.length ||
    (r.capacity === 1 ? r.peakSubstantiveOverlap !== 1 || r.slowBypass.length : r.peakSubstantiveOverlap < 2 || !r.slowBypass.length))) {
  console.error('Verification failed. Inspect the raw evidence and summary.');
  // All raw and aggregate files have been flushed. A failed arm can leave a service timer alive.
  process.exit(1);
}
