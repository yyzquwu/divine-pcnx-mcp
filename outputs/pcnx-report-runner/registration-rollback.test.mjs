import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,rm,realpath,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

// Fake paths only: every config file, release and runtime lives in a temporary folder; no real registration is read or written.
const run = promisify(execFile), root = fileURLToPath(new URL('../../', import.meta.url)), common = fileURLToPath(new URL('./PCNX-Common.ps1', import.meta.url));
const claudeScript = path.join(path.dirname(common), 'claude-config.mjs');
const ps = (script, args, env) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, ...args], { timeout: 120000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env });
const tomlStr = s => '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
const appOf = rel => path.join(rel, 'outputs', 'pcnx-report-runner'), mcpOf = rel => path.join(appOf(rel), 'mcp.mjs');
const claudeJson = (rel, { state, downloads } = {}) => { const env = { PCNX_PYTHON: process.execPath, PCNX_TOOLSET: 'compact' }; if (state) env.PCNX_STATE_DIR = state; if (downloads) env.PCNX_DOWNLOADS_DIR = downloads; return JSON.stringify({ mcpServers: { 'divine-pcnx': { type: 'stdio', command: process.execPath, args: [mcpOf(rel)], env } } }); };
const codexToml = (rel, { state, downloads } = {}) => { const env = [`PCNX_PYTHON = ${tomlStr(process.execPath)}`]; if (state) env.push(`PCNX_STATE_DIR = ${tomlStr(state)}`); if (downloads) env.push(`PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}`); return `[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(rel))}]\nenv = { ${env.join(', ')} }\n`; };
const stageRelease = async (rel, version) => {
  const app = appOf(rel); await mkdir(app, { recursive: true });
  await copyFile(common, path.join(app, 'PCNX-Common.ps1')); await copyFile(claudeScript, path.join(app, 'claude-config.mjs'));
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ version })); await writeFile(path.join(app, 'mcp.mjs'), '// synthetic\n');
  for (const s of ['Install-PCNX.ps1', 'Update-PCNX.ps1']) await copyFile(path.join(root, s), path.join(rel, s));
  await writeFile(path.join(rel, 'manifest.json'), JSON.stringify({ version, repository: 'owner/repo', files: [] }));
  return rel;
};
const failingClaudeScript = async rel => writeFile(path.join(appOf(rel), 'claude-config.mjs'), 'process.exit(7);\n');
const fakeRuntime = async dir => { await mkdir(path.join(dir, 'runtime', 'python'), { recursive: true }); await writeFile(path.join(dir, 'runtime', 'python', 'python.exe'), 'SYNTHETIC'); };
const fixture = async () => { const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'pcnx-regroll-'))); return dir; };
const env = dir => ({ PCNX_NODE: process.execPath, DIVINE_RUNTIME: path.join(dir, 'runtime') });

// Each test has its own mkdtemp fixture (releases, config files, runtime) and passes explicit config paths and env: they run at once.
describe('registration-rollback', { concurrency: 4 }, () => {
test('a Claude Code failure after Codex was rewritten puts Codex back, with its external state and downloads folders', { skip: process.platform !== 'win32' }, async t => {
  const dir = await fixture(); t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const oldRel = await stageRelease(path.join(dir, 'old'), '0.15.2'), rel = await stageRelease(path.join(dir, 'new'), '0.15.3');
  const state = path.join(dir, 'external-state'), downloads = path.join(dir, 'external-downloads'), codex = path.join(dir, 'config.toml'), claude = path.join(dir, 'claude.json');
  await fakeRuntime(dir); await failingClaudeScript(rel);
  await writeFile(codex, codexToml(oldRel, { state, downloads })); await writeFile(claude, claudeJson(oldRel, { state, downloads }));
  const codexBefore = await readFile(codex, 'utf8'), claudeBefore = await readFile(claude, 'utf8');
  await assert.rejects(ps(path.join(rel, 'Install-PCNX.ps1'), ['-ConfigPath', codex, '-ClaudeConfigPath', claude, '-SkipDependencies'], env(dir)), e => /Codex registration was put back/.test(e.stdout + e.stderr) || /put back/.test(e.stderr));
  const codexAfter = await readFile(codex, 'utf8');
  assert.ok(codexAfter.includes(mcpOf(oldRel).replaceAll('\\', '\\\\')), 'Codex is back on the old release');
  assert.equal(codexAfter.includes(mcpOf(rel).replaceAll('\\', '\\\\')), false);
  assert.ok(codexAfter.includes(`PCNX_STATE_DIR = ${tomlStr(state)}`)); assert.ok(codexAfter.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}`));
  assert.equal(await readFile(claude, 'utf8'), claudeBefore, 'the Claude Code file was never changed');
  assert.notEqual(codexBefore, undefined);
});

const helperSource = `param([string]$Common,[string]$OldCodexConfig,[string]$OldClaudeConfig,[string]$CodexConfig,[string]$ClaudeConfig,[string]$Script)
. $Common
$oc = Get-PCNXCodexEntry -ConfigPath $OldCodexConfig
$oa = Get-PCNXClaudeEntry -ConfigPath $OldClaudeConfig
$r = Restore-PCNXRegistrations -CodexConfigPath $CodexConfig -ClaudeConfigPath $ClaudeConfig -OldCodex $oc -OldClaude $oa -ClaudeScriptPath $Script
Write-Output ('RESULT:' + ($r | ConvertTo-Json -Compress -Depth 4))
`;
async function restoreFixture(t) {
  const dir = await fixture(); t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const oldRel = path.join(dir, 'old'), newRel = path.join(dir, 'new');
  const state = path.join(dir, 'external-state'), downloads = path.join(dir, 'external-downloads');
  const files = { oldCodex: path.join(dir, 'old-config.toml'), oldClaude: path.join(dir, 'old-claude.json'), codex: path.join(dir, 'config.toml'), claude: path.join(dir, 'claude.json'), helper: path.join(dir, 'helper.ps1') };
  await writeFile(files.oldCodex, codexToml(oldRel, { state, downloads })); await writeFile(files.oldClaude, claudeJson(oldRel, { state, downloads }));
  // The live files are in the half-switched or fully switched new state, and have lost the external folders.
  await writeFile(files.codex, codexToml(newRel)); await writeFile(files.claude, claudeJson(newRel));
  await writeFile(files.helper, helperSource);
  const call = async script => {
    const out = (await ps(files.helper, ['-Common', common, '-OldCodexConfig', files.oldCodex, '-OldClaudeConfig', files.oldClaude, '-CodexConfig', files.codex, '-ClaudeConfig', files.claude, '-Script', script])).stdout;
    return JSON.parse(out.split(/\r?\n/).find(l => l.startsWith('RESULT:')).slice(7));
  };
  return { dir, oldRel, newRel, state, downloads, files, call };
}

test('Restore-PCNXRegistrations restores both entries including the state and downloads folders and verifies them by reading back', { skip: process.platform !== 'win32' }, async t => {
  const f = await restoreFixture(t);
  const res = await f.call(claudeScript);
  assert.equal(res.Ok, true, JSON.stringify(res));
  const codex = await readFile(f.files.codex, 'utf8'), srv = JSON.parse(await readFile(f.files.claude, 'utf8')).mcpServers['divine-pcnx'];
  assert.ok(codex.includes(mcpOf(f.oldRel).replaceAll('\\', '\\\\'))); assert.ok(codex.includes(`PCNX_STATE_DIR = ${tomlStr(f.state)}`)); assert.ok(codex.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(f.downloads)}`));
  assert.equal(srv.args[0], mcpOf(f.oldRel)); assert.equal(srv.env.PCNX_STATE_DIR, f.state); assert.equal(srv.env.PCNX_DOWNLOADS_DIR, f.downloads); assert.equal(srv.env.PCNX_TOOLSET, 'compact');
});

test('a failing Claude restore is reported, Codex is still restored, and a command that exits non-zero is never taken as success', { skip: process.platform !== 'win32' }, async t => {
  const f = await restoreFixture(t);
  const failing = path.join(f.dir, 'failing-claude-config.mjs'); await writeFile(failing, 'process.exit(7);\n');
  const res = await f.call(failing);
  assert.equal(res.Ok, false); assert.ok(res.Problems.some(p => /Claude restore failed.*exited with code 7/.test(p)), JSON.stringify(res));
  assert.ok(res.Problems.some(p => /Claude Code registration does not read back/.test(p)), 'read-back still checks the file');
  const codex = await readFile(f.files.codex, 'utf8');
  assert.ok(codex.includes(mcpOf(f.oldRel).replaceAll('\\', '\\\\')) && codex.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(f.downloads)}`), 'Codex was restored although Claude failed');
  assert.equal(JSON.parse(await readFile(f.files.claude, 'utf8')).mcpServers['divine-pcnx'].args[0], mcpOf(f.newRel), 'the failed Claude restore left the file untouched');
});

test('a missing claude-config.mjs, or a Codex file that cannot be rewritten, is a reported problem, not an exception', { skip: process.platform !== 'win32' }, async t => {
  const f = await restoreFixture(t);
  const res = await f.call(path.join(f.dir, 'does-not-exist.mjs'));
  assert.equal(res.Ok, false); assert.ok(res.Problems.some(p => /claude-config\.mjs not found/.test(p)), JSON.stringify(res));
  await writeFile(f.files.codex, '[mcp_servers.divine-pcnx]\ncommand = "x"\nunsupported = [1,\n');
  const res2 = await f.call(claudeScript);
  assert.equal(res2.Ok, false); assert.ok(res2.Problems.some(p => /Codex/.test(p)), JSON.stringify(res2));
  assert.equal(JSON.parse(await readFile(f.files.claude, 'utf8')).mcpServers['divine-pcnx'].args[0], mcpOf(f.oldRel), 'Claude was still restored');
});
});
