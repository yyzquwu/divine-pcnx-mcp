import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { replayPython } from './sim/replay-python.mjs';

const syntheticPython = path.join(path.parse(process.cwd()).root, 'synthetic-caf\u00e9', 'python.exe');

test('replay Python discovery preserves a non-ASCII path with a legacy stdout default', () => {
  const discover = (command, args, options) => execFileSync(process.env.PCNX_PYTHON || command, [
    ...args.slice(0, -1),
    `import sys; sys.executable = sys.argv[1]; sys.stdout.reconfigure(encoding='cp1252'); ${args.at(-1)}`,
    syntheticPython
  ], options);
  assert.equal(replayPython('', discover), syntheticPython);
});

test('replay Python accepts an explicit absolute override without discovery', () => {
  assert.equal(replayPython(syntheticPython, () => assert.fail('unexpected discovery')), syntheticPython);
});
