import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {Runner, ReportError, origin} from './report.mjs';
import {createServer} from './server.mjs';
import {closeVaultWorkers} from './vault.mjs';

const [stateDir, endpoint, scenario] = process.argv.slice(2);
assert.ok(process.send && path.isAbsolute(stateDir) && /^ws:\/\/127\.0\.0\.1:\d+\//.test(endpoint));
const downloads = path.join(stateDir, 'downloads');
await mkdir(downloads, {recursive: true});

const home = `<!doctype html><div>AVPM | DIVI | Synthetic only</div><button>Logout</button>
  <input aria-label="What can I help you find?">
  <button onclick="this.dataset.calls = Number(this.dataset.calls || 0) + 1">Fixture operation</button>`;
async function connectBrowser() {
  const browser = await chromium.connect(endpoint);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async options => {
    const context = await newContext({...options, serviceWorkers: 'block'});
    await context.routeWebSocket('**/*', ws => ws.close());
    await context.route('**/*', route => route.request().url() === `${origin}/`
      ? route.fulfill({contentType: 'text/html', body: home}) : route.abort('blockedbyclient'));
    return context;
  };
  return browser;
}

const runner = new Runner(downloads, {chromium: {launch: connectBrowser}}, {
  bootstrapTaskSession: async (_page, authenticated) => ({ready: await authenticated(), popups: []}),
});
runner.browser = await connectBrowser();
runner.ctx = await runner.browser.newContext();
runner.page = await runner.ctx.newPage();
await runner.page.goto(`${origin}/#/home`);
runner.auth = {cfg: {reuse_session: false, auto_sign_in: false, headless: true}};
runner.headless = true;
runner.open = async ({interactive} = {}) => {
  if (scenario === 'recovery' && interactive) {
    // Simulate the headed presentation signal on the shared test browser.
    // The local headed regression exercises actual Chrome presentation.
    runner.browser = await connectBrowser();
    runner.ctx = await runner.browser.newContext();
    runner.page = await runner.ctx.newPage();
    await runner.page.goto(`${origin}/#/home`);
    runner.headless = false;
  }
  return runner.status();
};
runner.background = async () => {};
runner.connect = () => runner.status();

const app = await createServer({port: 0, stateDir, downloads, runner,
  browserWorkers: scenario === 'mixed' ? 2 : 4, alertWebhook: '',
  autoRecoverPollMs: 150, shutdownGraceMs: 1000, shutdownAbortMs: 6000});
closeVaultWorkers();
const {queue, workers, store} = app;
const emit = (type, fields = {}) => process.send({type, ...fields});
const gates = new Map();
const keyOf = filters => filters.query ?? (filters.report === 'census' ? filters.start_date : filters.report);
const block = key => {
  assert.ok(!gates.has(key), `duplicate blocked operation ${key}`);
  const {promise, resolve} = Promise.withResolvers();
  gates.set(key, resolve);
  return promise.finally(() => gates.delete(key));
};
queue.preflight = async filters => {
  const key = keyOf(filters);
  if (key !== '2020-01-01') return;
  const gate = scenario === 'wave' && block(key);
  emit('preflight', {key});
  await gate;
};

async function body(page, filters, id) {
  const key = keyOf(filters);
  const button = page.getByRole('button', {name: 'Fixture operation', exact: true});
  await button.click();
  emit('body', {id, key, clicks: Number(await button.getAttribute('data-calls'))});
  if (scenario === 'wave' && ['2020-01-02', 'SYNTHETIC CRASH'].includes(key) ||
      scenario === 'mixed' && ['SYNTHETIC SHARED', 'SYNTHETIC NEXT', 'SYNTHETIC AFTER', 'eob-summary'].includes(key)) {
    await block(key);
  }
  if (key === 'SYNTHETIC FAIL') throw new ReportError('PCNX_TIMEOUT', 'Synthetic worker timeout', 502);
  if (key === 'SYNTHETIC HOLD') {
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
      '<div role="dialog">Fixture review <input value="original"><button onclick="this.parentElement.remove()">Return Home</button></div>'));
    return {fixture: key, cleanup_warning: 'Synthetic review needed'};
  }
  return {fixture: key};
}

const acquire = workers.acquire.bind(workers);
workers.acquire = async id => {
  emit('acquire', {id});
  const worker = await acquire(id);
  worker.run = (filters, id) => body(worker.page, filters, id);
  return worker;
};
runner.run = () => assert.fail('Catalog fixture unexpectedly ran on the anchor');
queue.documents = (filters, id, _update, worker) => body(worker.page, filters, id);
queue.billing = (owner, filters, id) => body(owner.page, filters, id);

async function command({action, key, id, seq}) {
  if (action === 'release') {
    assert.ok(gates.has(key), `missing gate for ${key}`);
    gates.get(key)();
  } else if (action === 'snapshot') {
    return {waiters: [...queue.waiters].map(([id, set]) => [id, set.size]),
      rows: store.workerHolds(), active: [...queue.active.keys()], capacity: workers.capacity(),
      original: (await workers.held.get(workers.heldKey(id))?.page.locator('[role="dialog"] input').inputValue()) ?? null};
  } else if (action === 'clear-worker') {
    const page = workers.held.get(workers.heldKey(id)).page;
    await page.getByRole('button', {name: 'Return Home', exact: true}).click();
  } else if (action === 'block-home') {
    await runner.page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="review">Fixture review</div>'));
  } else if (action === 'clear-home') {
    await runner.page.locator('#review').evaluate(el => el.remove());
  } else if (action === 'close') {
    await app.close();
    process.send({type: 'reply', seq}, () => process.disconnect());
  } else {
    assert.fail(`unknown command ${action}`);
  }
}

process.on('message', async message => {
  try {
    const value = await command(message);
    if (message.action !== 'close') emit('reply', {seq: message.seq, value});
  } catch (e) {
    emit('reply', {seq: message.seq, error: e.stack});
  }
});
emit('ready', {base: app.base, token: app.token});
