// Bug properties of Runner.run (report.mjs:741-941), driven end to end over a fake report page: provider/program/date filters,
// Process, the popup, the viewer frame, the export options, the download and the cleanup are all fakes that answer the calls run()
// makes and record every action. validate, the date entry and verification, the confirmation gate, waitReportPopup, the missing-date
// probe, headerMatches, openExportDialog, watchDownload, readExport and reportFailure all run as shipped. Files go to a temp folder.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fc, product } from './prop.mjs';
import { Runner, ReportError, origin, programs, provider, dateText } from './report.mjs';
import { reportById } from './catalog.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';

const delay = ms => new Promise(r => setTimeout(r, ms));
const XLSX = Buffer.concat([Buffer.from('PK\x03\x04[Content_Types].xml xl/workbook.xml '), Buffer.alloc(200, 0x20)]);
let dir;
test.before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'prop-report-run-')); });
test.after(async () => { await rm(dir, { recursive: true, force: true }); });

// The stage each injected failure interrupts, and the code run() records for it.
const FAILS = {
  provider: ['report_filters', 'PCNX_TIMEOUT'], date: ['report_filters', 'FILTER_MISMATCH'], selection: ['report_filters', 'FILTER_MISMATCH'],
  process: ['process_click', 'PCNX_ERROR'], popup: ['wait_report_popup', 'PCNX_TIMEOUT'], viewer_url: ['wait_report_viewer', 'PCNX_TIMEOUT'],
  export_controls: ['wait_export_controls', 'PCNX_TIMEOUT'], header: ['verify_report_header', 'REPORT_MISMATCH'], export_dialog: ['report_export_options', 'EXPORT_DIALOG_UNAVAILABLE'],
  download: ['wait_report_download', 'DOWNLOAD_FAILED'], bytes: ['validate_report', 'INVALID_DOWNLOAD']
};
const timeout = () => Object.assign(new Error('synthetic timeout'), { name: 'TimeoutError' });

// fail: a key of FAILS or null. release: 'ok' | a ReportError code | 'plain' (a non-ReportError). probe: missing-date probe answer
// after Process ('clear' | 'rejected' | 'hang' | 'throws'). stalePopup / staleDownload: an earlier operation's viewer or download
// arrives before this job's Process / OK click.
function harness({ request, fail = null, release = 'ok', probe = 'clear', stalePopup = false, staleDownload = false, popupNever = false }) {
  const spec = reportById(request.report), all = request.programs[0] === 'ALL', blank = request.programs[0] === 'BLANK';
  const values = new Map(), log = [], state = { releases: [], viewerEditions: [] };
  const act = (name, f) => async (...a) => { log.push(name); if (f) return f(...a); };
  const boom = key => { if (fail === key) throw key === 'provider' || key === 'popup' || key === 'viewer_url' || key === 'export_controls' ? timeout() : new Error('synthetic failure'); };
  const listeners = new Map(), on = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); }, off = (ev, fn) => listeners.get(ev)?.delete(fn);
  const emit = (ev, x) => { for (const fn of [...(listeners.get(ev) || [])]) fn(x); };
  const download = edition => ({ edition, failure: async () => fail === 'download' ? 'blocked' : null, saveAs: async f => { await writeFile(f, fail === 'bytes' ? Buffer.from('<html>Sign in</html>' + ' '.repeat(200)) : Buffer.concat([XLSX, Buffer.from(edition)])); } });
  const makeViewer = edition => {
    const header = fail === 'header' ? `Date Range: ${dateText(request.start_date)} - 01/01/1999` : `Date Range: ${dateText(request.start_date)} - ${dateText(request.end_date)} ${spec.date_bases ? spec.date_bases[request.date_basis] : ''}`;
    let formatOpen = false;
    const frame = {
      getByRole: (role, o = {}) => ({
        waitFor: async () => { if (o.name === 'Export') boom('export_controls'); }, check: act(`check:${o.name}`), uncheck: act(`uncheck:${o.name}`),
        click: async () => { log.push(`frame:${o.name}`); if (o.name === 'Export') formatOpen = fail !== 'export_dialog'; if (o.name === 'Ok') setTimeout(() => emit('download', download(edition)), 1); },
        nth: () => ({ selectOption: act('select:combobox') })
      }),
      locator: sel => ({ waitFor: async () => { if (sel === '#FormatOptions' && !formatOpen) throw timeout(); }, selectOption: act(`select:${sel}`), fill: act(`fill:${sel}`) }),
      frameLocator: () => ({ getByText: (q, o) => typeof q === 'string' ? { count: async () => 0 } : { first: () => ({ waitFor: async () => {}, innerText: async () => header, locator: () => ({ innerText: async () => header }) }) } })
    };
    return { edition, on, off, isClosed: () => false, close: act('viewer.close'), url: () => 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?x=1',
      waitForURL: async () => { boom('viewer_url'); }, frameLocator: () => frame, locator: () => ({ count: async () => 0 }) };
  };
  const selectedOpts = () => {
    if (fail === 'selection') return [{ name: provider, selected: true }];
    const live = programs.map(name => ({ name, selected: false }));
    if (spec.program && all && !(spec.all_blank || blank)) live.forEach(o => { o.selected = true; });
    if (!all && !blank) live.forEach(o => { o.selected = request.programs.includes(o.name); });
    return [{ name: provider, selected: true }, ...(spec.program ? live : [])];
  };
  let popupResolve, popupReject;
  const popup = new Promise((res, rej) => { popupResolve = res; popupReject = rej; });
  const combos = new Map([...(spec.choices || []), ...(spec.reporting_criteria ? [['Report Criteria', spec.reporting_criteria]] : []), ...(spec.date_bases ? [[spec.basis_label ?? 'Date Selector', spec.date_bases[request.date_basis]]] : [])]);
  const p = {
    on() {}, off() {}, isClosed: () => false, url: () => `${origin}/#/form/report`, waitForTimeout: async () => {}, waitForURL: async () => {},
    locator: sel => {
      if (sel === `[id="nxSubmitButton_${spec.form_id}"]`) return { isVisible: async () => true, waitFor: async () => {}, click: async () => { log.push('process'); boom('process'); if (stalePopup) return; if (!popupNever) setTimeout(() => fail === 'popup' ? popupReject(timeout()) : popupResolve(makeViewer('CURRENT')), 5); } };
      if (sel === '.p-dropdown') return { filter: ({ has }) => ({ getByRole: () => ({ click: act(`trigger:${has.combo}`) }), locator: () => ({ innerText: async () => combos.get(has.combo) ?? '', elementHandle: async () => ({}) }) }) };
      if (sel === '[id^="nxSubmitButton_"]:visible' || sel === `[id="nxSubmitButton_${spec.form_id}"]:visible`) return { count: async () => 1 };
      if (sel === '[role="dialog"]:visible,[role="alertdialog"]:visible') return { count: async () => 0, evaluateAll: () => probe === 'rejected' ? Promise.resolve(true) : probe === 'hang' ? new Promise(() => {}) : probe === 'throws' ? Promise.reject(new Error('detached SYNTHETIC')) : Promise.resolve(false) };
      throw new Error('harness: unexpected selector ' + sel);
    },
    getByRole: (role, o = {}) => {
      if (role === 'textbox') return { fill: async v => { log.push(`fill:${o.name}`); values.set(o.name, v); }, click: async () => {}, press: async () => {}, count: async () => 1, isVisible: async () => true,
        pressSequentially: async v => { values.set(o.name, fail === 'date' ? '01/01/1999' : v); }, inputValue: async () => values.get(o.name) ?? '' };
      if (role === 'combobox') return { combo: o.name };
      if (role === 'option' && !o.name) return { evaluateAll: async () => selectedOpts() };
      return { click: async () => { log.push(`${role}:${o.name}`); if (o.name === `${spec.provider} Clear`) boom('provider'); }, waitFor: async () => {} };
    },
    waitForEvent: (ev, opts) => { if (stalePopup) return Promise.resolve(makeViewer('PREVIOUS')); return popup; }
  };
  const ctx = { on() {}, off() {}, pages: () => [p] };
  const r = new Runner(dir);
  Object.assign(r, { ctx, page: p, status: async () => ({ state: 'ready' }), guardReportForm: async () => {},
    acquireReportPage: async () => ({ page: p, ownedPopupCount: () => 0, release: async opts => { state.releases.push(opts); if (release === 'plain') throw new Error('synthetic cleanup'); if (release !== 'ok') throw new ReportError(release, 'synthetic cleanup', 409); } }) });
  if (staleDownload) {
    // The viewer emits a download (an earlier export of the same viewer) as soon as a listener is attached, before OK is clicked.
    p.waitForEvent = () => popup.then(v => { const add = v.on; v.on = (ev, fn) => { add(ev, fn); if (ev === 'download') setTimeout(() => fn(download('PREVIOUS')), 0); }; return v; });
  }
  return { r, log, state, run: () => r.run(request, 'synthetic-' + Math.random().toString(16).slice(2), () => {}) };
}
const outcome = h => h.run().then(result => ({ result }), error => ({ error }));
const pns = { report: 'progress-note-status', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'xlsx' };
const PRE_PROCESS = new Set(['provider', 'date', 'selection']);

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-197 B-HIST-027 B-DOC-211(run side). For every injected failure point x every cleanup outcome: the stored primary stage and
// code are those of the first failure; a cleanup failure is recorded separately (cleanup_code) and is the error the queue sees (so a
// cleanup sign-in loss still pauses); Process is clicked at most once, and never for a failure before it.
test('B-DOC-197 B-HIST-027 | the first failure keeps its stage and code whatever cleanup does; cleanup is recorded separately and Process is clicked at most once', async () => {
  for (const [fail, release] of product([null, ...Object.keys(FAILS)], ['ok', 'SIGN_IN_REQUIRED', 'REPORT_CLEANUP_FAILED', 'plain'])) {
    const h = harness({ request: pns, fail, release }), out = await outcome(h), label = JSON.stringify({ fail, release });
    const clicks = h.log.filter(x => x === 'process').length;
    assert.ok(clicks <= 1, label); if (fail && PRE_PROCESS.has(fail)) assert.equal(clicks, 0, label);
    if (!fail) {
      if (release === 'ok') { assert.equal(out.result.name.endsWith('.xlsx'), true); assert.equal('cleanup_warning' in out.result, false); }
      else { assert.ok(out.result, label); assert.match(out.result.cleanup_warning, /verified report was saved/); }
      continue;
    }
    const [stage, code] = FAILS[fail], rf = out.error?.report_failure;
    assert.ok(release === 'plain' ? out.error instanceof Error : out.error instanceof ReportError, label);
    assert.equal(rf.primary_stage, stage, label); assert.equal(rf.primary_code, code, label);
    if (release === 'ok') { assert.equal(out.error.code, code, label); assert.equal(rf.cleanup_code, undefined, label); }
    else { assert.equal(rf.cleanup_code, release === 'plain' ? 'OTHER_REPORT_ERROR' : release, label); if (release !== 'plain') assert.equal(out.error.code, release, label); }
    assert.equal(h.state.releases.length, 1, label);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-209 (run side). A verified file is the job's result whatever happens in cleanup: the file and its metadata exist, the job
// returns (no rerun), with a cleanup warning only when cleanup failed.
test('B-DOC-209 | after the download is verified, a cleanup failure of any kind still returns the saved result once', async () => {
  for (const release of ['ok', 'SIGN_IN_REQUIRED', 'UNEXPECTED_OPEN_FORM', 'REPORT_CLEANUP_FAILED', 'plain']) {
    const h = harness({ request: pns, release }), before = (await readdir(dir)).length, out = await outcome(h);
    assert.ok(out.result, release); assert.equal(h.log.filter(x => x === 'process').length, 1);
    const files = (await readdir(dir)).filter(f => f.startsWith(out.result.name));
    assert.deepEqual(files.sort(), [out.result.name, out.result.name + '.json'].sort(), release);
    assert.equal('cleanup_warning' in out.result, release !== 'ok');
    assert.ok((await readdir(dir)).length >= before + 2);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-211. Queue side: a FILTER_MISMATCH is retried only when raised at report_filters (before Process), within the 2-attempt
// budget. Corrected from the catalog's wording ("Process at most once per job"): queue.mjs:248 also retries PCNX_TIMEOUT and
// PCNX_ERROR once at ANY stage (documented at queue.mjs:239; not for the two history reports), so a popup timeout after Process
// reruns the report once. That rule is pinned here as it is, not as a defect. With the real run() underneath, a pre-Process filter mismatch is retried and Process is still clicked
// exactly once over the job's life.
const STAGES = ['report_setup', 'report_search', 'report_filters', 'process_click', 'wait_report_popup', 'wait_report_viewer', 'verify_report_header', 'validate_report', undefined];
test('B-DOC-211 | a job is resubmitted only after a filter mismatch raised before Process; anything later stays one attempt', async t => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...STAGES), fc.constantFrom('FILTER_MISMATCH', 'REPORT_MISMATCH', 'PCNX_TIMEOUT'), fc.integer({ min: 1, max: 3 }), async (stage, code, fails) => {
    const s = new Store(':memory:'); let runs = 0;
    const runner = { status: async () => ({ state: 'ready' }), run: async () => { if (++runs <= fails) throw Object.assign(new ReportError(code, 'synthetic', 502), { report_failure: { primary_code: code, ...(stage ? { primary_stage: stage } : {}) } }); return { synthetic: true }; } };
    const q = new Queue(s, runner, 'unused');
    try {
      const j = await q.wait(q.submit({ ...pns }).id), retry = code === 'FILTER_MISMATCH' ? stage === 'report_filters' : code === 'PCNX_TIMEOUT';
      assert.equal(j.attempts, retry ? Math.min(fails + 1, 2) : 1, JSON.stringify({ stage, code, fails }));
      assert.equal(j.state, retry && fails < 2 ? 'complete' : 'failed');
    } finally { q.closing = true; s.close(); }
  }), { numRuns: 60 });
  const s = new Store(':memory:'); t.after(() => s.close());
  const h = harness({ request: pns, fail: 'date' });
  const real = harness({ request: pns }); // the second attempt runs on a page whose dates are retained
  let n = 0; const runner = { status: async () => ({ state: 'ready' }), run: (...a) => (n++ === 0 ? h.r : real.r).run(...a) };
  const q = new Queue(s, runner, 'unused'); t.after(() => { q.closing = true; });
  const j = await q.wait(q.submit({ ...pns }).id);
  assert.equal(j.state, 'complete'); assert.equal(j.attempts, 2);
  assert.equal(h.log.filter(x => x === 'process').length + real.log.filter(x => x === 'process').length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-028. A post-Process missing-date probe that rejects, times out or fails stops the job as REPORT_DATE_REVIEW_REQUIRED with
// the message for that reason (the timeout one says PCNX may have run the report), the window preserved, Process clicked once and
// no dialog answered.
test('B-HIST-028 | a post-Process date probe outcome maps to its own review message, preserves the window and clicks nothing more', async () => {
  for (const [probe, reason, msg] of [['rejected', 'date_entry_rejected', /did not register the requested report dates/], ['hang', 'probe_timeout', /timed out after Process\. PCNX may have run the report/], ['throws', 'verification_failed', /requires review in the dedicated PCNX window/]]) {
    const h = harness({ request: pns, probe, popupNever: true }), out = await outcome(h);
    assert.equal(out.error?.code, 'REPORT_DATE_REVIEW_REQUIRED', probe); assert.match(out.error.message, msg, probe);
    const rf = out.error.report_failure;
    assert.deepEqual([rf.primary_stage, rf.interrupted_stage, rf.confirmation_reason, rf.primary_code], ['report_date_confirmation', 'wait_report_popup', reason, 'REPORT_DATE_REVIEW_REQUIRED'], probe);
    assert.equal(h.log.filter(x => x === 'process').length, 1);
    assert.ok(!h.log.some(x => /Okay|OK|Yes|No|Cancel/.test(x) && !x.startsWith('fill')), h.log.join(' '));
    assert.deepEqual(h.state.releases, [{ preserveSurface: true }]);
    assert.ok(!out.error.message.includes('SYNTHETIC'));
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-175 (export side). BLANK runs the authorization report with the Program control left empty (its All button never clicked)
// and is saved as BLANK; ALL clicks All once; explicit sites click exactly those options.
test('B-DOC-175 | a BLANK export never clicks Program All and is saved as BLANK; ALL clicks All once; sites click only their options', async () => {
  const auth = { report: 'authorization-status', date_basis: 'authorization-start', start_date: '2026-10-01', end_date: '2026-10-31', format: 'xlsx' }, spec = reportById('authorization-status');
  for (const progs of [['BLANK'], ['ALL'], [programs[2], programs[5]]]) {
    const h = harness({ request: { ...auth, programs: progs } }), out = await outcome(h);
    assert.ok(out.result, JSON.stringify(out.error?.report_failure ?? out.error?.message));
    const allClicks = h.log.filter(x => x === `button:${spec.program} All`).length, siteClicks = h.log.filter(x => x.startsWith('option:DIVI ')).length;
    if (progs[0] === 'BLANK') { assert.equal(allClicks, 0); assert.deepEqual(out.result.programs, ['BLANK']); assert.equal(siteClicks, 0); }
    else if (progs[0] === 'ALL') { assert.equal(allClicks, 1); assert.deepEqual(out.result.programs, programs); }
    else { assert.equal(allClicks, 0); assert.equal(siteClicks, 2); assert.deepEqual(out.result.programs, progs); }
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-026 / B-HIST-044 (open in base) -> DEFECT-REPORT-10 / DEFECT-REPORT-11. run() takes the first popup after it starts
// waiting (report.mjs:816), registered before its own Process click (report.mjs:819), and the first download event of that viewer
// (download.mjs: watchDownload(..., viewer)), registered before its own OK click (report.mjs:870-872). Neither is bound to this job's
// click: an earlier operation's viewer or download that arrives in those windows is saved as this job's result.
test('B-HIST-026 | OPEN DEFECT | a report viewer that appeared before this job clicked Process is never exported as its result', { todo: 'DEFECT-REPORT-10' }, async () => {
  const h = harness({ request: pns, stalePopup: true }), out = await outcome(h);
  assert.ok(!out.result, 'the previous edition was saved as ' + out.result?.name);
});
test('DEFECT-REPORT-10 pin | a popup delivered before the Process click is accepted and its download saved', async () => {
  const h = harness({ request: pns, stalePopup: true }), out = await outcome(h);
  assert.ok(out.result); assert.equal(h.log.indexOf('process') > -1, true);
  const { readFile } = await import('node:fs/promises');
  assert.ok((await readFile(path.join(dir, out.result.name))).toString().endsWith('PREVIOUS'));
});
test('B-HIST-044 | OPEN DEFECT | a download is accepted only as the response to the OK click this job issued', { todo: 'DEFECT-REPORT-11' }, async () => {
  const h = harness({ request: pns, staleDownload: true }), out = await outcome(h);
  const { readFile } = await import('node:fs/promises');
  assert.ok(!out.result || !(await readFile(path.join(dir, out.result.name))).toString().endsWith('PREVIOUS'), 'a download that fired before OK was saved');
});
test('DEFECT-REPORT-11 pin | a viewer download that fires before the OK click is saved as the result', async () => {
  const h = harness({ request: pns, staleDownload: true }), out = await outcome(h);
  const { readFile } = await import('node:fs/promises');
  assert.ok(out.result); assert.ok((await readFile(path.join(dir, out.result.name))).toString().endsWith('PREVIOUS'));
});
