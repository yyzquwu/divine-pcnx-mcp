import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectCsvFormat, visibleReportFrame } from './sim-contract-probes.mjs';

const script = fileURLToPath(new URL('./sim-contract.mjs', import.meta.url));
const runnerRequire = createRequire(new URL('../outputs/pcnx-report-runner/package.json', import.meta.url));
function run(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', timeout: 90_000, env: { ...process.env, DEBUG: 'pw:api' }
  });
  if (result.error) throw result.error;
  return result;
}

test('matching Home and report fixtures pass the structural contract with counts only', () => {
  const { status, stdout, stderr } = run('--simulator');
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), { checked: 20, matched: 20, mismatched: 0, mismatch_probes: [] });
  assert.equal(status, 0);
});

test('a changed CSV column reports only the fixed probe name and exits nonzero', () => {
  const { status, stdout, stderr } = run('--simulator', '--mismatch');
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), {
    checked: 20, matched: 19, mismatched: 1, mismatch_probes: ['census.csv-columns']
  });
  assert.equal(status, 1);
});

test('the contract refuses non-simulator modes and caller-provided destinations', () => {
  for (const args of [[], ['--live'], ['--simulator', 'https://external.invalid']]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.equal(stderr.trim(), 'Usage: node .devin/sim-contract.mjs --simulator [--mismatch]');
  }
});

async function fixturePage(t) {
  const { chromium } = runnerRequire('playwright');
  const browser = await chromium.launch({
    channel: 'chrome', headless: true, chromiumSandbox: true,
    proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  await context.route('**/*', route => route.abort('blockedbyclient'));
  await context.routeWebSocket('**/*', socket => socket.close());
  const page = await context.newPage();
  page.setDefaultTimeout(500);
  return page;
}

test('the viewer frame probe rejects a visible placeholder with the expected ID', async t => {
  const page = await fixturePage(t);
  await page.setContent('<iframe id="report_iframe"></iframe>');
  assert.equal(await visibleReportFrame(page), true);
  await page.setContent('<div id="report_iframe">Synthetic placeholder</div>');
  await assert.rejects(visibleReportFrame(page), { name: 'TimeoutError' });
});

test('the CSV format probe requires the accessible label, not only the option value', async t => {
  const page = await fixturePage(t);
  const fixture = label => `<select id="FormatOptions"><option value="csv">${label}</option></select>`;
  await page.setContent(fixture('Separated Values (CSV)'));
  assert.deepEqual(await selectCsvFormat(page), ['csv']);
  await page.setContent(fixture('Renamed synthetic option'));
  await assert.rejects(selectCsvFormat(page), { name: 'TimeoutError' });
});
