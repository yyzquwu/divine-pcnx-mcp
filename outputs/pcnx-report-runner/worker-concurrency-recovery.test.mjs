import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {access, copyFile, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {Store} from './store.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const childFile = 'worker-concurrency-recovery.fixture.mjs';
const weeks = day => ({report: 'census', start_date: `2020-01-0${day}`, end_date: '2020-01-08', programs: ['ALL'], format: 'xlsx'});
const doc = (child, query) => child.submit('/api/patient/documents', {action: 'lookup', query: `SYNTHETIC ${query}`});
const catalog = (child, day) => child.submit('/api/reports/export', weeks(day));
const reviewRoute = '/api/session/worker-review';
const watchRoute = id => `/api/jobs/${id}?wait_ms=20000`;

async function until(check, label, timeout = 15000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'pcnx-concurrency-recovery-')));
  const source = path.join(dir, 'runner'), state = path.join(dir, 'state');
  const children = [];
  let browserServer, inspector;
  // Block any browser request that escapes Playwright routing at a second, local boundary.
  const sink = createServer((_req, res) => res.writeHead(403).end());
  sink.on('connect', (_req, socket) => socket.destroy());
  sink.on('upgrade', (_req, socket) => socket.destroy());
  t.after(async () => {
    try {
      await Promise.all(children.map(child => child.stop('SIGKILL')));
    } finally {
      try {
        await inspector?.close();
      } finally {
        try {
          if (browserServer) {
            const process = browserServer.process();
            await browserServer.close();
            assert.ok(process.exitCode !== null || process.signalCode !== null, 'dedicated Chrome exited');
          }
        } finally {
          if (sink.listening) await new Promise(resolve => { sink.close(resolve); sink.closeAllConnections(); });
          await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
          await assert.rejects(access(dir), {code: 'ENOENT'});
        }
      }
    }
  });
  // The runner resolves configuration relative to its modules. Copy the code with its own empty environment.
  await mkdir(source);
  const names = (await readdir(root)).filter(name => name === childFile ||
    ['package.json', 'Vault.ps1', 'billing-kernel.ps1'].includes(name) ||
    name.endsWith('.mjs') && !/\.(test|bench|fixture)\.mjs$/.test(name));
  await Promise.all(names.map(name => copyFile(path.join(root, name), path.join(source, name))));
  await symlink(path.join(root, 'node_modules'), path.join(source, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(source, 'config.json'), JSON.stringify({auto_sign_in: false, reuse_session: false, headless: true}));
  sink.listen(0, '127.0.0.1');
  await once(sink, 'listening');
  // The harness owns Chrome independently from the service process so it can verify reclamation after SIGKILL.
  browserServer = await chromium.launchServer({channel: 'chrome', host: '127.0.0.1', port: 0,
    headless: true, chromiumSandbox: true, timeout: 15000,
    proxy: {server: `http://127.0.0.1:${sink.address().port}`, bypass: '<-loopback>'},
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  inspector = await chromium.connect(browserServer.wsEndpoint());
  const cdp = await inspector.newBrowserCDPSession();
  const contexts = async () => (await cdp.send('Target.getBrowserContexts')).browserContextIds;
  const initialContexts = await contexts();
  const read = callback => {
    const store = new Store(path.join(state, 'private', 'reports.sqlite'), {readOnly: true});
    try {return callback(store);} finally {store.close();}
  };

  async function start(scenario) {
    let stderr = '', seq = 0;
    const proc = fork(path.join(source, childFile), [state, browserServer.wsEndpoint(), scenario],
      {cwd: source, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [], windowsHide: true});
    const messages = [];
    proc.on('message', data => messages.push(data));
    proc.stderr.setEncoding('utf8').on('data', chunk => {stderr += chunk;});
    const exited = once(proc, 'exit');
    const stop = async signal => {
      if (signal && proc.exitCode === null && proc.signalCode === null) assert.ok(proc.kill(signal));
      await until(() => proc.exitCode !== null || proc.signalCode !== null, 'service process exit');
      return exited;
    };
    children.push({stop});
    const receive = (type, match = () => true) => until(() => {
      const event = messages.find(m => m.type === type && match(m));
      if (!event && (proc.exitCode !== null || proc.signalCode !== null)) assert.fail(`Child exited before ${type}\n${stderr}`);
      return event;
    }, type, 25000);
    const {base, token} = await receive('ready');
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    async function request(route, {body, signal, sameOrigin = true} = {}) {
      const response = await fetch(base + route, {method: body === undefined ? 'GET' : 'POST',
        headers: {'X-PCNX-Token': token, 'Content-Type': 'application/json',
          ...(sameOrigin ? {Origin: base, 'Sec-Fetch-Site': 'same-origin'} : {})},
        body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(25000)});
      return {status: response.status, data: await response.json()};
    }
    const command = async (action, fields = {}) => {
      const id = ++seq;
      proc.send({action, seq: id, ...fields});
      const {value, error} = await receive('reply', m => m.seq === id);
      assert.equal(error, undefined);
      return value;
    };
    const awaitContextsGone = async () => {
      await until(async () => (await contexts()).length === initialContexts.length, 'browser contexts reclaimed');
      assert.deepEqual(await contexts(), initialContexts);
      const socket = createConnection({host: '127.0.0.1', port: Number(new URL(base).port), signal: AbortSignal.timeout(2000)});
      try {await assert.rejects(once(socket, 'connect'), {code: 'ECONNREFUSED'});} finally {socket.destroy();}
    };
    return {request, command, receive, messages,
      submit: async (route, body) => {
        const result = await request(route, {body});
        assert.equal(result.status, 202, JSON.stringify(result.data));
        return result.data;
      },
      kill: async () => {
        assert.deepEqual(await stop('SIGKILL'), [null, 'SIGKILL']);
        await awaitContextsGone();
      },
      close: async () => {
        await command('close');
        assert.deepEqual(await stop(), [0, null]);
        await awaitContextsGone();
      },
    };
  }
  return {start, read, browserContextCount: async () => (await contexts()).length - initialContexts.length};
}

const terminal = async (child, job) => {
  const {status, data} = await child.request(watchRoute(job.id));
  assert.equal(status, 200);
  assert.ok(['failed', 'complete'].includes(data.state), JSON.stringify(data));
  return data;
};
const traces = children => children.flatMap(child => child.messages.filter(event => event.type === 'body'));
function assertExactlyOnce(children, jobs, exclusive) {
  const events = traces(children);
  assert.deepEqual(events.map(event => event.id).sort(), jobs.map(job => job.id).sort());
  assert.ok(events.every(event => event.clicks === 1));
  const acquisitions = children.flatMap(child => child.messages.filter(event => event.type === 'acquire').map(event => event.id));
  assert.deepEqual(acquisitions.sort(), jobs.filter(job => job !== exclusive).map(job => job.id).sort());
}

test('process death mid-wave keeps acquired catalog and document interrupted, and replays pre-browser catalog once', {timeout: 120000}, async t => {
  const f = await fixture(t), before = await f.start('wave');
  const pre = await catalog(before, 1), post = await catalog(before, 2), unsafe = await doc(before, 'CRASH');
  const finished = await doc(before, 'HOLD');
  await before.receive('preflight');
  for (const job of [post, unsafe]) await before.receive('body', event => event.id === job.id);
  assert.equal((await terminal(before, finished)).state, 'complete');
  await until(async () => !(await before.command('snapshot')).active.includes(finished.id), 'completed sibling retained for review');
  const checkpoint = f.read(store => ({jobs: store.jobs(), rows: store.workerHolds()}));
  assert.deepEqual(checkpoint.jobs.map(job => [job.id, job.state, job.attempts]),
    [[pre.id, 'running', 1], [post.id, 'running', 1], [unsafe.id, 'running', 1], [finished.id, 'complete', 1]]);
  assert.deepEqual(new Map(checkpoint.rows.map(row => [row.job_id, row.phase])),
    new Map([[post.id, 'pending'], [unsafe.id, 'pending'], [finished.id, 'held']]));
  assert.equal(await f.browserContextCount(), 4);
  await before.kill();

  const blocked = await f.start('recovery');
  const firstStatus = (await blocked.request('/api/status')).data;
  assert.equal(firstStatus.state, 'report_review_required');
  assert.equal(firstStatus.worker_review.count, 3);
  assert.equal(firstStatus.worker_review.state, 'acknowledgment_required');
  assert.deepEqual(f.read(store => store.workerHolds()), checkpoint.rows);
  assert.equal((await blocked.request(`/api/jobs/${pre.id}`)).data.state, 'queued');
  assert.equal((await blocked.request(`/api/jobs/${pre.id}`)).data.requeues, 1);
  for (const job of [post, unsafe]) {
    const interrupted = await terminal(blocked, job);
    assert.deepEqual([interrupted.state, interrupted.code, interrupted.attempts, interrupted.requeues],
      ['failed', 'INTERRUPTED', 1, undefined]);
  }
  const retained = await terminal(blocked, finished);
  assert.deepEqual([retained.state, retained.attempts, retained.result.fixture], ['complete', 1, 'SYNTHETIC HOLD']);
  const connect = await blocked.request('/api/session/open', {body: {interactive: false}});
  assert.equal(connect.data.code, 'WORKER_REVIEW_ACK_REQUIRED');
  assert.deepEqual(f.read(store => store.workerHolds()), checkpoint.rows);
  await blocked.kill();

  const after = await f.start('recovery');
  const current = (await after.request('/api/status')).data;
  const generation = current.worker_review.generation, acknowledge = {action: 'acknowledge', generation};
  assert.equal(current.worker_review.hold_since, firstStatus.worker_review.hold_since);
  assert.notEqual(generation, firstStatus.worker_review.generation);
  assert.equal((await after.request(reviewRoute, {body: acknowledge, sameOrigin: false})).status, 403);
  const stale = await after.request(reviewRoute, {body: {...acknowledge, generation: firstStatus.worker_review.generation}});
  assert.deepEqual([stale.status, stale.data.code], [409, 'WORKER_REVIEW_CHANGED']);
  const opened = await after.request(reviewRoute, {body: {action: 'open', generation}});
  assert.deepEqual([opened.status, opened.data.state], [200, 'worker_review_required']);
  await after.command('block-home');
  const dirty = await after.request(reviewRoute, {body: acknowledge});
  assert.deepEqual([dirty.status, dirty.data.code], [409, 'WORKER_REVIEW_HOME_REQUIRED']);
  await after.command('clear-home');
  assert.deepEqual(f.read(store => store.workerHolds()), checkpoint.rows);
  assert.equal(traces([blocked, after]).length, 0);

  const accepted = await after.request(reviewRoute, {body: acknowledge});
  assert.deepEqual([accepted.status, accepted.data.state, accepted.data.paused_for_report_review], [200, 'worker_review_acknowledged', false]);
  const replayed = await terminal(after, pre);
  assert.deepEqual([replayed.state, replayed.attempts, replayed.requeues, replayed.result.fixture], ['complete', 2, 1, '2020-01-01']);
  await until(async () => !(await after.command('snapshot')).active.length, 'replayed catalog cleanup');
  assertExactlyOnce([before, blocked, after], [pre, post, unsafe, finished]);
  assert.deepEqual([before, blocked, after].map(child => child.messages.filter(event => event.type === 'preflight').length), [1, 0, 1]);
  assert.deepEqual(f.read(store => store.workerHolds()), []);
  await after.close();
});

test('joined waiter survives peer cancellation, mixed outcomes recover capacity, and running billing never replays', {timeout: 120000}, async t => {
  const f = await fixture(t), before = await f.start('mixed');
  const shared = await doc(before, 'SHARED');
  await before.receive('body', event => event.id === shared.id);
  const joined = await doc(before, 'SHARED');
  assert.deepEqual([joined.id, joined.reused], [shared.id, true]);
  const aborter = new AbortController();
  const abandoned = before.request(watchRoute(shared.id), {signal: aborter.signal});
  const abandonedCheck = assert.rejects(abandoned, {name: 'AbortError'});
  const surviving = terminal(before, joined);
  await until(async () => (await before.command('snapshot')).waiters.some(([id, count]) => id === shared.id && count === 2), 'both HTTP waiters');
  aborter.abort();
  await abandonedCheck;
  await until(async () => (await before.command('snapshot')).waiters.some(([id, count]) => id === shared.id && count === 1), 'only joined waiter');

  const failed = await doc(before, 'FAIL');
  const held = await doc(before, 'HOLD');
  const failedResult = await terminal(before, failed);
  assert.deepEqual([failedResult.state, failedResult.code, failedResult.attempts], ['failed', 'PCNX_TIMEOUT', 1]);
  await terminal(before, held);
  const local = await until(async () => {
    const snapshot = await before.command('snapshot');
    return snapshot.capacity === 1 && !snapshot.active.includes(held.id) ? snapshot : null;
  }, 'local hold and cleanup');
  assert.deepEqual(local.active, [shared.id]);
  assert.equal((await before.command('snapshot', {id: held.id})).original, 'original');
  const heldResult = await terminal(before, held);
  assert.deepEqual([heldResult.state, heldResult.worker_hold.scope, heldResult.result.fixture], ['complete', 'worker', 'SYNTHETIC HOLD']);
  assert.equal(local.rows.find(row => row.job_id === held.id).phase, 'held');

  const next = await doc(before, 'NEXT');
  const following = await doc(before, 'AFTER');
  assert.equal((await before.request(`/api/jobs/${next.id}`)).data.state, 'queued');
  assert.equal((await before.request(`/api/jobs/${following.id}`)).data.state, 'queued');
  await before.command('release', {key: 'SYNTHETIC SHARED'});
  const sharedResult = await surviving;
  assert.deepEqual([sharedResult.id, sharedResult.state, sharedResult.result.fixture], [shared.id, 'complete', 'SYNTHETIC SHARED']);
  await before.receive('body', event => event.id === next.id);
  assert.equal((await before.request(`/api/jobs/${following.id}`)).data.state, 'queued');
  assert.equal((await before.command('snapshot', {id: held.id})).original, 'original');
  await before.command('clear-worker', {id: held.id});
  await before.receive('body', event => event.id === following.id);
  const recovered = await before.command('snapshot');
  assert.deepEqual(recovered.active.sort(), [next.id, following.id].sort());
  assert.equal(recovered.capacity, 2);
  assert.deepEqual(recovered.waiters, []);
  assert.ok(!recovered.rows.some(row => row.job_id === held.id));

  const bill = await before.submit('/api/reports/billing-export', {report: 'eob-summary', start_date: '2020-01-01', end_date: '2020-01-02'});
  assert.equal((await before.request(`/api/jobs/${bill.id}`)).data.state, 'queued');
  for (const [job, key] of [[next, 'SYNTHETIC NEXT'], [following, 'SYNTHETIC AFTER']]) {
    await before.command('release', {key});
    assert.equal((await terminal(before, job)).state, 'complete');
  }
  await before.receive('body', event => event.id === bill.id);
  assert.deepEqual((await before.command('snapshot')).active, [bill.id]);
  assert.equal(f.read(store => store.job(bill.id)).state, 'running');
  assert.deepEqual(f.read(store => store.workerHolds()), []);
  await before.kill();

  const after = await f.start('recovery'), interrupted = await terminal(after, bill);
  assert.deepEqual([interrupted.state, interrupted.code, interrupted.attempts, interrupted.process_outcome_unknown],
    ['failed', 'INTERRUPTED', 1, true]);
  const status = (await after.request('/api/status')).data;
  assert.deepEqual([status.state, status.hold.code, status.hold.job_id], ['report_review_required', 'INTERRUPTED', bill.id]);
  const pending = await catalog(after, 4);
  assert.equal((await after.request(`/api/jobs/${pending.id}`)).data.state, 'queued');
  assert.equal(traces([after]).length, 0);
  const recoveredBilling = await after.request('/api/session/open', {body: {attended: true, billing_recovery: 'catalog_only_after_review'}});
  assert.equal(recoveredBilling.status, 200, JSON.stringify(recoveredBilling.data));
  assert.equal((await terminal(after, pending)).state, 'complete');
  await until(async () => !(await after.command('snapshot')).active.length, 'catalog cleanup after billing review');
  assert.equal(f.read(store => store.queueHold()), null);
  assert.equal(f.read(store => store.job(bill.id)).state, 'failed');
  assertExactlyOnce([before, after], [shared, failed, held, next, following, bill, pending], bill);
  assert.equal(f.read(store => store.jobs().length), 7);
  await after.close();
});
