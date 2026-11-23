import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setServer, validateEntry } from './claude-config.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'claude-config.mjs');
const entry = { type: 'stdio', command: 'C:\\runtime\\node.exe', args: ['C:\\rel\\mcp.mjs'], env: { PCNX_PYTHON: 'C:\\py\\python.exe', PCNX_TOOLSET: 'compact' } };

test('setServer replaces only the divine-pcnx entry and keeps other content in order', () => {
  const doc = { numStartups: 4, projects: { 'C:\\x': { allowedTools: [] } }, mcpServers: { other: { type: 'http' }, 'divine-pcnx': { command: 'old' } }, tail: 1 };
  setServer(doc, validateEntry(entry));
  assert.deepEqual(Object.keys(doc), ['numStartups', 'projects', 'mcpServers', 'tail']);
  assert.deepEqual(Object.keys(doc.mcpServers), ['other', 'divine-pcnx']);
  assert.deepEqual(doc.mcpServers.other, { type: 'http' });
  assert.deepEqual(doc.mcpServers['divine-pcnx'], entry);
  assert.deepEqual(doc.projects, { 'C:\\x': { allowedTools: [] } });
});

test('setServer creates mcpServers when absent and rejects a non-object', () => {
  assert.deepEqual(setServer({ a: 1 }, entry).mcpServers['divine-pcnx'], entry);
  assert.throws(() => setServer({ mcpServers: [] }, entry), /mcpServers must be an object/);
});

test('validateEntry rejects malformed entries', () => {
  assert.throws(() => validateEntry({ ...entry, type: 'http' }), /stdio/);
  assert.throws(() => validateEntry({ ...entry, args: 'x' }), /args/);
  assert.throws(() => validateEntry({ ...entry, env: { A: 1 } }), /env/);
  assert.throws(() => validateEntry({ ...entry, command: '' }), /command/);
});

test('CLI writes a timestamped backup and the edited file', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-claude-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.claude.json');
  const original = '{\n  "numStartups": 2,\n  "mcpServers": {\n    "keep": { "type": "stdio", "command": "x", "args": [] }\n  }\n}\n';
  await writeFile(file, original);
  const run = spawnSync(process.execPath, [script, 'set', file], { input: JSON.stringify(entry), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(await readFile(result.backup, 'utf8'), original);
  assert.match(path.basename(result.backup), /^\.claude\.json\.bak-\d{8}T\d+Z$/);
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.numStartups, 2);
  assert.equal(after.mcpServers.keep.command, 'x');
  assert.deepEqual(after.mcpServers['divine-pcnx'], entry);
});

test('CLI accepts a UTF-8 BOM on stdin and in the existing file (Windows PowerShell 5.1 piping)', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-claude-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.claude.json');
  await writeFile(file, '\uFEFF{"numStartups":3}');
  const run = spawnSync(process.execPath, [script, 'set', file], { input: '\uFEFF' + JSON.stringify(entry), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.numStartups, 3);
  assert.deepEqual(after.mcpServers['divine-pcnx'], entry);
});

test('CLI leaves the file untouched when the entry is invalid', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-claude-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.claude.json');
  await writeFile(file, '{"mcpServers":{}}');
  const run = spawnSync(process.execPath, [script, 'set', file], { input: '{"type":"http"}', encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(await readFile(file, 'utf8'), '{"mcpServers":{}}');
  assert.deepEqual((await readdir(dir)).filter(n => n.includes('.bak-')), []);
});
