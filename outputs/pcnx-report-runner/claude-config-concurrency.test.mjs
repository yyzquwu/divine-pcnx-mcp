import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setServerFile, validateEntry } from './claude-config.mjs';

const entry = validateEntry({ type: 'stdio', command: 'C:\\runtime\\node.exe', args: ['C:\\rel\\mcp.mjs'], env: { PCNX_TOOLSET: 'compact' } });
const original = '{\n  "numStartups": 2,\n  "mcpServers": {\n    "keep": { "type": "stdio", "command": "x", "args": [] }\n  }\n}\n';

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-claude-cfg-conc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.claude.json');
  await writeFile(file, original);
  return { dir, file };
}

test('a concurrent write between read and replace is kept and the divine-pcnx entry is re-applied', async t => {
  const { dir, file } = await setup(t);
  const concurrent = JSON.stringify({ numStartups: 2, theme: 'dark', mcpServers: { keep: { type: 'stdio', command: 'x', args: [] } } }, null, 2) + '\n';
  const attempts = [];
  const result = await setServerFile(file, entry, {
    beforeReplace: async ({ attempt }) => {
      attempts.push(attempt);
      if (attempt === 1) await writeFile(file, concurrent);
    },
  });
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(await readFile(result.backup, 'utf8'), concurrent, 'backup must hold the content that was replaced, not the stale read');
  assert.notEqual(await readFile(result.backup, 'utf8'), original);
  assert.match(path.basename(result.backup), /^\.claude\.json\.bak-\d{8}T\d+Z$/);
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.theme, 'dark');
  assert.equal(after.numStartups, 2);
  assert.equal(after.mcpServers.keep.command, 'x');
  assert.deepEqual(after.mcpServers['divine-pcnx'], entry);
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.tmp')), []);
});

test('a concurrent write on every attempt fails after 5 tries, writes nothing of ours, and leaves no temp file', async t => {
  const { dir, file } = await setup(t);
  let last = null, calls = 0;
  await assert.rejects(setServerFile(file, entry, {
    beforeReplace: async ({ attempt }) => {
      calls++;
      last = `{"numStartups":2,"attempt":${attempt}}\n`;
      await writeFile(file, last);
    },
  }), /kept changing while it was being updated \(5 attempts\)/);
  assert.equal(calls, 5);
  assert.equal(await readFile(file, 'utf8'), last);
  const names = await readdir(dir);
  assert.deepEqual(names.filter(n => n.endsWith('.tmp')), []);
  assert.deepEqual(names.filter(n => n.includes('.bak-')), []);
});

test('without a concurrent change the behavior is unchanged: one attempt, backup equals the original', async t => {
  const { dir, file } = await setup(t);
  let calls = 0;
  const result = await setServerFile(file, entry, { beforeReplace: () => { calls++; } });
  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(result).sort(), ['backup', 'file', 'server']);
  assert.equal(result.server, 'divine-pcnx');
  assert.equal(await readFile(result.backup, 'utf8'), original);
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.numStartups, 2);
  assert.equal(after.mcpServers.keep.command, 'x');
  assert.deepEqual(after.mcpServers['divine-pcnx'], entry);
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.tmp')), []);
});

test('a missing config file is created without a backup, and a file appearing mid-update is retried', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-claude-cfg-conc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.claude.json');
  const created = await setServerFile(file, entry);
  assert.equal(created.backup, null);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).mcpServers['divine-pcnx'], entry);

  await writeFile(file, '{"numStartups":5}');
  const racing = await setServerFile(file, entry, {
    beforeReplace: async ({ attempt }) => { if (attempt === 1) await writeFile(file, '{"numStartups":6}'); },
  });
  assert.equal(await readFile(racing.backup, 'utf8'), '{"numStartups":6}');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).numStartups, 6);
});
