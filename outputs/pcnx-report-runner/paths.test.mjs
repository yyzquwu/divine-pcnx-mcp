import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { isFullyQualified, isFullyQualifiedWindows, envPath } from './paths.mjs';

const win = process.platform === 'win32';
// Refused on every platform: relative, drive-relative and root-relative values.
const REFUSED = ['rel\\x', 'rel/x', './x', 'C:rel', 'C:', '\\rel', '\\\\server'];
const ABSOLUTE = win ? 'C:\\pcnx\\x' : '/pcnx/x';

test('Windows fully qualified forms: drive-absolute, UNC and device paths are accepted', () => {
  for (const p of ['C:\\runtime\\node.exe', 'c:/runtime/node.exe', 'D:\\pcnx-releases\\0.15.0', 'Z:\\', '\\\\server\\share\\pcnx', '\\\\server\\share', '\\\\?\\C:\\pcnx', '\\\\?\\UNC\\server\\share\\pcnx'])
    assert.equal(isFullyQualifiedWindows(p), true, p);
});

test('Windows drive-relative, root-relative and relative forms are refused', () => {
  for (const p of ['C:foo', 'c:relative\\x', 'C:', '\\foo', '\\pcnx\\python.exe', '/foo', '/pcnx/python.exe', '\\\\server', '\\\\server\\', 'foo\\bar', 'foo/bar', './x', '..\\x', '', ' C:\\x', 'ab:\\x'])
    assert.equal(isFullyQualifiedWindows(p), false, JSON.stringify(p));
});

test('non-string values are never fully qualified', () => {
  for (const v of [undefined, null, 0, 1, true, {}, [], ['C:\\x'], Buffer.from('C:\\x')]) {
    assert.equal(isFullyQualifiedWindows(v), false);
    assert.equal(isFullyQualified(v), false);
  }
});

test('node win32 isAbsolute accepts root-relative paths, which is why config checks use the helper', () => {
  assert.equal(path.win32.isAbsolute('\\foo'), true);
  assert.equal(isFullyQualifiedWindows('\\foo'), false);
  assert.equal(path.win32.isAbsolute('C:foo'), false);
  assert.equal(isFullyQualifiedWindows('C:foo'), false);
});

test('isFullyQualified uses the Windows rule on win32 and path.isAbsolute elsewhere', () => {
  const samples = ['C:\\x', 'C:foo', '\\foo', '\\\\server\\share\\x', '/abs', 'rel/x', '', 'D:/x'];
  for (const p of samples) {
    const expected = process.platform === 'win32' ? isFullyQualifiedWindows(p) : path.isAbsolute(p);
    assert.equal(isFullyQualified(p), expected, JSON.stringify(p));
  }
});

test('envPath: unset and empty give undefined, qualified values pass through unchanged', () => {
  assert.equal(envPath('PCNX_STATE_DIR', {}), undefined);
  assert.equal(envPath('PCNX_STATE_DIR', { PCNX_STATE_DIR: '' }), undefined);
  assert.equal(envPath('PCNX_STATE_DIR', { PCNX_STATE_DIR: ABSOLUTE }), ABSOLUTE);
});

test('envPath: relative, drive-relative and root-relative values throw INVALID_CONFIG naming the variable', () => {
  const values = win ? [...REFUSED, '/pcnx/x'] : REFUSED;
  for (const v of values) {
    assert.throws(() => envPath('PCNX_DOWNLOADS_DIR', { PCNX_DOWNLOADS_DIR: v }),
      e => e.code === 'INVALID_CONFIG' && e.message.includes('PCNX_DOWNLOADS_DIR') && e.message.includes('fully qualified'), JSON.stringify(v));
  }
});

test('server refuses a relative or drive-relative PCNX_STATE_DIR / PCNX_DOWNLOADS_DIR before it binds', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Preloaded guard: any listen() exits 3, so a regression cannot bind the service port.
  const guard = path.join(dir, 'no-listen.mjs');
  await writeFile(guard, "import net from 'node:net';\nnet.Server.prototype.listen = function () { process.stderr.write('LISTEN_ATTEMPTED\\n'); process.exit(3); };\n");
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  for (const [name, value] of [['PCNX_STATE_DIR', 'rel\\state'], ['PCNX_STATE_DIR', 'C:state'], ['PCNX_DOWNLOADS_DIR', 'rel\\dl'], ['PCNX_DOWNLOADS_DIR', 'C:dl']]) {
    const env = { ...process.env };
    delete env.PCNX_STATE_DIR;
    delete env.PCNX_DOWNLOADS_DIR;
    env[name] = value;
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, server], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 1, `${name}=${value}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`not started: ${name} must be a fully qualified path`));
    assert.doesNotMatch(r.stderr + r.stdout, /LISTEN_ATTEMPTED|PCNX Report Runner:/, `${name}=${value}`);
  }
});
