// CI only. Runs one shard of the test suite; if it fails, re-runs just the failing test files once.
//   node ../../.github/scripts/run-shard.mjs <shard> <total>      (cwd: outputs/pcnx-report-runner)
// A file that fails and then passes on the re-run is reported as FLAKY in the job summary and does not fail the job;
// a file that fails twice fails the job. Some tests race on timing under the slower CI runners (two concurrent jobs
// finishing in either order, a background Home observation resetting a counter first); they pass on the operator's PC.
// The flaky list in each summary is the work list for fixing them.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [shard, total] = process.argv.slice(2).map(Number);
if (!(shard >= 1 && total >= shard)) { console.error('usage: run-shard.mjs <shard> <total>'); process.exit(2); }

function runTests(args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; process.stdout.write(d); });
    child.on('close', code => resolve({ code, out }));
  });
}
// node --test lists each failure under "failing tests:" as "test at <file>:<line>:<col>" followed by a line starting
// with ✖ (a failure) or ⚠ (a todo / known open defect, which does not fail the run and is ignored here).
// Returns the test files (test.mjs or *.test.mjs) with a ✖, or null when a ✖ points at a helper module (which file ran it is unknown, so a
// partial re-run could pass without re-running it).
const failingFiles = out => {
  const tail = out.slice(out.lastIndexOf('failing tests:'));
  const files = new Set();
  for (const m of tail.matchAll(/test at (?:.*[\\/])?([\w.-]+\.m?js):\d+:\d+\s*\r?\n\s*(✖|⚠)/g)) {
    if (m[2] !== '✖') continue;
    if (!(m[1] === 'test.mjs' || m[1].endsWith('.test.mjs'))) return null; // test.mjs is a test entry run by name
    files.add(m[1]);
  }
  return [...files];
};
const counts = out => Object.fromEntries([...out.matchAll(/^ℹ (tests|pass|fail|skipped|todo) (\d+)/gm)].map(m => [m[1], +m[2]]));
const summary = lines => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n'); };

const first = await runTests([`--test-shard=${shard}/${total}`, 'test.mjs', '*.test.mjs']);
const c = counts(first.out);
const head = [`### ${process.platform} shard ${shard}/${total}`, `tests ${c.tests ?? '?'} · pass ${c.pass ?? '?'} · fail ${c.fail ?? '?'} · skipped ${c.skipped ?? 0} · todo ${c.todo ?? 0}`];
if (first.code === 0) { summary(head); process.exit(0); }

const files = failingFiles(first.out);
if (!files) { summary([...head, '', 'A failure points at a helper module, not a test file; not retried.']); process.exit(first.code || 1); }
if (!files.length) { summary([...head, '', 'Failed without a test-level failure list (crash or timeout); not retried.']); process.exit(first.code || 1); }

console.log(`\n=== Re-running ${files.length} failing file(s) once: ${files.join(', ')}\n`);
const second = await runTests(files);
const stillFailing = second.code === 0 ? [] : (failingFiles(second.out) ?? files);
const flaky = files.filter(f => !stillFailing.includes(f));
summary([...head, '',
  flaky.length ? `**Flaky** (failed, then passed on the re-run): ${flaky.map(f => '`' + f + '`').join(', ')}` : '',
  stillFailing.length ? `**Failed twice**: ${stillFailing.map(f => '`' + f + '`').join(', ')}` : '',
  second.code !== 0 && !stillFailing.length ? '**Re-run failed without a test-level failure list.**' : '']);
process.exit(second.code === 0 ? 0 : 1);
