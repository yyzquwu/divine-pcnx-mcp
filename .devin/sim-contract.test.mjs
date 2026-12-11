import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./sim-contract.mjs', import.meta.url));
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
