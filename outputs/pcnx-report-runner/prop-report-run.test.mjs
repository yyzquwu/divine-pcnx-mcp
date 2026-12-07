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
import { crc32 } from 'node:zlib';
import path from 'node:path';
import { fc, product } from './prop.mjs';
import { Runner, ReportError, origin, programs, provider, dateText } from './report.mjs';
import { reportById } from './catalog.mjs';
import { Store } from './store.mjs';
import { Queue } from './queue.mjs';

const delay = ms => new Promise(r => setTimeout(r, ms));
// A minimal real XLSX container: a stored ZIP whose central directory lists [Content_Types].xml and xl/workbook.xml (readExport
// reads the ZIP directory since DEFECT-REPORT-08, Dec 3 2026; before, the two names after "PK" were enough). The edition text the
// harness appends after it stays outside the archive, which readExport accepts as before.
function miniXlsx() {
  const h = (...f) => Buffer.concat(f.map(([v, n]) => { const b = Buffer.alloc(n); if (n === 2) b.writeUInt16LE(v); else b.writeUInt32LE(v >>> 0); return b; }));
  const parts = [['[Content_Types].xml', '<Types/>'], ['xl/workbook.xml', '<workbook/>'], ['xl/worksheets/sheet1.xml', ' '.repeat(200)]], loc = [], cen = [];
  let off = 0;
  for (const [name, text] of parts) {
    const nm = Buffer.from(name), d = Buffer.from(text), crc = crc32(d);
    const l = Buffer.concat([h([0x04034b50, 4], [20, 2], [0, 2], [0, 2], [0, 2], [0, 2], [crc, 4], [d.length, 4], [d.length, 4], [nm.length, 2], [0, 2]), nm, d]);
    cen.push(Buffer.concat([h([0x02014b50, 4], [20, 2], [20, 2], [0, 2], [0, 2], [0, 2], [0, 2], [crc, 4], [d.length, 4], [d.length, 4], [nm.length, 2], [0, 2], [0, 2], [0, 2], [0, 2], [0, 4], [off, 4]), nm]));
    loc.push(l); off += l.length;
  }
  const c = Buffer.concat(cen);
  return Buffer.concat([...loc, c, h([0x06054b50, 4], [0, 2], [0, 2], [parts.length, 2], [parts.length, 2], [c.length, 4], [off, 4], [0, 2])]);
}
const XLSX = miniXlsx();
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
// arrives before this job's Process / OK click (stalePopup true: and no viewer of this job follows; 'then-current': this job's viewer
// follows its click). popupAfter / downloadAfter: when this job's own viewer / download arrives after its click ('sync' = inside
// the click, before it returns; else milliseconds). downloadVia 'export-page': the viewer first opens an export page, which then
// downloads (Crystal's other route). popupTimeout: the fake popup wait rejects with a TimeoutError after this many ms (Playwright's
// own timeout is 180 s; without it the fake wait has no timer). lateStale: an earlier operation's viewer / download that arrives
// after this job's click was dispatched ('popup' | 'download'), i.e. the case no click binding can tell apart.
// Dec 3 2026: the page's waitForEvent is modelled as Playwright's (listeners, the predicate option, a timeout); before, the fake
// returned the stale viewer whatever the options said.
function harness({ request, fail = null, release = 'ok', probe = 'clear', stalePopup = false, staleDownload = false, popupNever = false, popupAfter = 5, downloadAfter = 1, downloadVia = 'viewer', popupTimeout = null, lateStale = null }) {
  const spec = reportById(request.report), all = request.programs[0] === 'ALL', blank = request.programs[0] === 'BLANK';
  const values = new Map(), log = [], state = { releases: [], viewerEditions: [] };
  const act = (name, f) => async (...a) => { log.push(name); if (f) return f(...a); };
  const boom = key => { if (fail === key) throw key === 'provider' || key === 'popup' || key === 'viewer_url' || key === 'export_controls' ? timeout() : new Error('synthetic failure'); };
  const listeners = new Map(), on = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); }, off = (ev, fn) => listeners.get(ev)?.delete(fn);
  const emit = (ev, x) => { for (const fn of [...(listeners.get(ev) || [])]) fn(x); };
  const download = edition => ({ edition, failure: async () => fail === 'download' ? 'blocked' : null, saveAs: async f => { await writeFile(f, fail === 'bytes' ? Buffer.from('<html>Sign in</html>' + ' '.repeat(200)) : Buffer.concat([XLSX, Buffer.from(edition)])); } });
  const later = (when, fn) => when === 'sync' ? fn() : setTimeout(fn, when);
  const exportPage = edition => { const own = new Map(); const pg = { on: (ev, fn) => { if (!own.has(ev)) own.set(ev, new Set()); own.get(ev).add(fn); }, off: (ev, fn) => own.get(ev)?.delete(fn) }; pg.emit = (ev, x) => { for (const fn of [...(own.get(ev) || [])]) fn(x); }; pg.edition = edition; return pg; };
  const okClicked = edition => {
    if (lateStale === 'download') setTimeout(() => emit('download', download('PREVIOUS')), 0);
    later(downloadAfter, () => { if (downloadVia === 'export-page') { const pg = exportPage(edition); emit('popup', pg); later(downloadAfter, () => pg.emit('download', download(edition))); } else emit('download', download(edition)); });
  };
  const makeViewer = edition => {
    const header = fail === 'header' ? `Date Range: ${dateText(request.start_date)} - 01/01/1999` : `Date Range: ${dateText(request.start_date)} - ${dateText(request.end_date)} ${spec.date_bases ? spec.date_bases[request.date_basis] : ''}`;
    let formatOpen = false;
    const frame = {
      getByRole: (role, o = {}) => ({
        waitFor: async () => { if (o.name === 'Export') boom('export_controls'); }, check: act(`check:${o.name}`), uncheck: act(`uncheck:${o.name}`),
        click: async () => { log.push(`frame:${o.name}`); if (o.name === 'Export') formatOpen = fail !== 'export_dialog'; if (o.name === 'Ok') okClicked(edition); },
        nth: () => ({ selectOption: act('select:combobox') })
      }),
      locator: sel => ({ waitFor: async () => { if (sel === '#FormatOptions' && !formatOpen) throw timeout(); }, selectOption: act(`select:${sel}`), fill: act(`fill:${sel}`) }),
      frameLocator: () => ({ getByText: (q, o) => typeof q === 'string' ? { count: async () => 0 } : { first: () => ({ waitFor: async () => {}, innerText: async () => header, locator: () => ({ innerText: async () => header }) }) } })
    };
    // staleDownload: an earlier export of this viewer is delivered to the download listener the moment it is attached, before OK.
    const onViewer = (ev, fn) => { on(ev, fn); if (staleDownload && ev === 'download') fn(download('PREVIOUS')); };
    return { edition, on: onViewer, off, isClosed: () => false, close: act('viewer.close'), url: () => 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?x=1',
      waitForURL: async () => { boom('viewer_url'); }, frameLocator: () => frame, locator: () => ({ count: async () => 0 }) };
  };
  const selectedOpts = () => {
    if (fail === 'selection') return [{ name: provider, selected: true }];
    const live = programs.map(name => ({ name, selected: false }));
    if (spec.program && all && !(spec.all_blank || blank)) live.forEach(o => { o.selected = true; });
    if (!all && !blank) live.forEach(o => { o.selected = request.programs.includes(o.name); });
    return [{ name: provider, selected: true }, ...(spec.program ? live : [])];
  };
  // Playwright's page.waitForEvent('popup', { predicate, timeout }): resolves with the first popup the predicate accepts, keeps
  // waiting past the ones it rejects, rejects with a TimeoutError at the timeout (modelled only when popupTimeout is given).
  const popupWaiters = new Set();
  const emitPopup = pg => { for (const w of [...popupWaiters]) w(pg); }, failPopup = err => { for (const w of [...popupWaiters]) w(null, err); };
  const waitPopup = (opts = {}) => new Promise((resolve, reject) => {
    const predicate = typeof opts === 'function' ? opts : opts.predicate; let timer;
    const w = (pg, err) => {
      if (err) { popupWaiters.delete(w); clearTimeout(timer); reject(err); return; }
      Promise.resolve(predicate ? predicate(pg) : true).then(yes => { if (!yes || !popupWaiters.has(w)) return; popupWaiters.delete(w); clearTimeout(timer); resolve(pg); });
    };
    popupWaiters.add(w);
    if (popupTimeout !== null) timer = setTimeout(() => { if (popupWaiters.delete(w)) reject(timeout()); }, popupTimeout);
    if (stalePopup) emitPopup(makeViewer('PREVIOUS'));
  });
  const combos = new Map([...(spec.choices || []), ...(spec.reporting_criteria ? [['Report Criteria', spec.reporting_criteria]] : []), ...(spec.date_bases ? [[spec.basis_label ?? 'Date Selector', spec.date_bases[request.date_basis]]] : [])]);
  const p = {
    on() {}, off() {}, isClosed: () => false, url: () => `${origin}/#/form/report`, waitForTimeout: async () => {}, waitForURL: async () => {},
    locator: sel => {
      if (sel === `[id="nxSubmitButton_${spec.form_id}"]`) return { isVisible: async () => true, waitFor: async () => {}, click: async () => {
        log.push('process'); boom('process');
        if (lateStale === 'popup') setTimeout(() => emitPopup(makeViewer('PREVIOUS')), 0);
        if (stalePopup === true || popupNever) return;
        later(lateStale === 'popup' && popupAfter !== 'sync' ? Math.max(5, popupAfter) : popupAfter, () => fail === 'popup' ? failPopup(timeout()) : emitPopup(makeViewer('CURRENT')));
      } };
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
    waitForEvent: (ev, opts) => { assert.equal(ev, 'popup'); return waitPopup(opts); }
  };
  const ctx = { on() {}, off() {}, pages: () => [p] };
  const r = new Runner(dir);
  Object.assign(r, { ctx, page: p, status: async () => ({ state: 'ready' }), guardReportForm: async () => {},
    acquireReportPage: async () => ({ page: p, ownedPopupCount: () => 0, release: async opts => { state.releases.push(opts); if (release === 'plain') throw new Error('synthetic cleanup'); if (release !== 'ok') throw new ReportError(release, 'synthetic cleanup', 409); } }) });
  // staleDownload (makeViewer onViewer): before Dec 3 2026 the fake delivered it on a 0 ms timer, which fires after run() has
  // already called the OK click; it is now delivered when the listener is attached, i.e. really before OK.
  const id = 'synthetic-' + Math.random().toString(16).slice(2);
  return { r, log, state, id, run: () => r.run(request, id, () => {}) };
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
// B-HIST-026 / B-HIST-044 -> DEFECT-REPORT-10 / DEFECT-REPORT-11 (fixed Dec 3 2026). Before the fix run() took the first popup after it
// started waiting, registered before its own Process click, and the first download event of that viewer, registered before its own
// OK click: an earlier operation's viewer or download that arrived in those windows was saved as this job's result. Now the popup
// wait has a predicate that is true only once this job has dispatched its Process click, and the download wait is armed only when
// this job dispatches its OK click (download.mjs REPORT_VIEWER_BINDING / REPORT_DOWNLOAD_BINDING). An earlier one is ignored and the
// wait goes on to its usual deadline; if nothing of this job's arrives, the usual timeout path runs and nothing is saved.
import { readFile } from 'node:fs/promises';
const saved = async out => (await readFile(path.join(dir, out.result.name))).toString();
const savedFor = async h => (await readdir(dir)).filter(f => f.includes(h.id));
test('B-HIST-026 | TESTED, fixed Dec 3 2026 | a report viewer that appeared before this job clicked Process is never exported as its result', async () => {
  const h = harness({ request: pns, stalePopup: true, popupTimeout: 60 }), out = await outcome(h);
  assert.ok(!out.result, 'the previous edition was saved as ' + out.result?.name);
  assert.equal(out.error.code, 'PCNX_TIMEOUT'); assert.equal(out.error.report_failure.primary_stage, 'wait_report_popup');
  assert.deepEqual(await savedFor(h), []); assert.equal(h.log.filter(x => x === 'process').length, 1); assert.ok(!h.log.includes('frame:Ok'));
});
test('DEFECT-REPORT-10 pin (fixed Dec 3 2026) | a popup delivered before the Process click is ignored: with no viewer of its own the job times out and saves nothing; when its own viewer follows, that one is exported', async () => {
  const h = harness({ request: pns, stalePopup: true, popupTimeout: 60 }), out = await outcome(h);
  assert.ok(!out.result); assert.equal(out.error.code, 'PCNX_TIMEOUT'); assert.equal(h.log.indexOf('process') > -1, true); assert.deepEqual(await savedFor(h), []);
  const g = harness({ request: pns, stalePopup: 'then-current', popupTimeout: 2000 }), next = await outcome(g);
  assert.ok(next.result, JSON.stringify(next.error?.report_failure)); assert.ok((await saved(next)).endsWith('CURRENT'));
});
test('B-HIST-044 | TESTED, fixed Dec 3 2026 | a download is accepted only as the response to the OK click this job issued', async () => {
  const h = harness({ request: pns, staleDownload: true }), out = await outcome(h);
  assert.ok(!out.result || !(await saved(out)).endsWith('PREVIOUS'), 'a download that fired before OK was saved');
  assert.ok(out.result); assert.ok((await saved(out)).endsWith('CURRENT'));
});
test('DEFECT-REPORT-11 pin (fixed Dec 3 2026) | a viewer download that fires before the OK click is ignored and the one after OK is saved, by either download route', async () => {
  for (const downloadVia of ['viewer', 'export-page']) {
    const h = harness({ request: pns, staleDownload: true, downloadVia }), out = await outcome(h);
    assert.ok(out.result, downloadVia); assert.ok((await saved(out)).endsWith('CURRENT'), downloadVia); assert.equal(h.log.filter(x => x === 'frame:Ok').length, 1);
  }
});

// What the binding cannot do (limitation, pinned): an earlier operation's viewer or download that arrives AFTER this job's click was
// dispatched is indistinguishable by timing from this job's own and is still taken if it comes first. Only the click order is bound.
test('DEFECT-REPORT-10/11 limitation pin | a stale viewer or download arriving after this job\'s own click is still taken when it comes first', async () => {
  const a = harness({ request: pns, lateStale: 'popup', popupTimeout: 2000 }), x = await outcome(a);
  assert.ok(x.result); assert.ok((await saved(x)).endsWith('PREVIOUS'));
  const b = harness({ request: pns, lateStale: 'download', downloadAfter: 5 }), y = await outcome(b);
  assert.ok(y.result); assert.ok((await saved(y)).endsWith('PREVIOUS'));
});

// GUARD for DEFECT-REPORT-10/11: in every ordinary flow the viewer and the download are caused by this job's click and come after it,
// at any speed: inside the click before it returns ('sync'), at once (0 ms), or later; directly from the viewer or through an export
// page the viewer opens first; for every report shape the harness models (CSV-less XLSX path, bases, programs). Expected: exactly
// the outcome of the default-timing run; every combination is run (4 x 5 x 5 x 2 = 200) (result saved from this job's viewer, the same actions in the same order). This property
// passes on the unfixed code as well (checked before the fix).
const TIMES = ['sync', 0, 1, 5, 30];
const REQS = [pns, { ...pns, report: 'census' }, { report: 'authorization-status', date_basis: 'authorization-end', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'xlsx' },
  { report: 'discharge-reason', start_date: '2026-10-01', end_date: '2026-10-31', programs: [programs[2], programs[5]], format: 'xlsx' }];
test('DEFECT-REPORT-10/11 GUARD | a viewer and a download caused by this job\'s own clicks are taken exactly as before, whatever their timing and route', async () => {
  const base = new Map();
  for (const request of REQS) { const h = harness({ request }), out = await outcome(h); assert.ok(out.result, request.report); base.set(request, { log: h.log.join('|'), result: { ...out.result, name: undefined } }); }
  let n = 0;
  for (const [request, popupAfter, downloadAfter, downloadVia] of product(REQS, TIMES, TIMES, ['viewer', 'export-page'])) {
    const h = harness({ request, popupAfter, downloadAfter, downloadVia, popupTimeout: 5000 }), out = await outcome(h), label = JSON.stringify({ report: request.report, popupAfter, downloadAfter, downloadVia });
    assert.ok(out.result, label + JSON.stringify(out.error?.report_failure)); assert.ok((await saved(out)).endsWith('CURRENT'), label);
    assert.equal(h.log.join('|'), base.get(request).log, label);
    assert.deepEqual({ ...out.result, name: undefined }, base.get(request).result, label);
    n++;
  }
  assert.equal(n, REQS.length * TIMES.length * TIMES.length * 2);
});

// watchDownload itself: unbound (every other caller) it takes the first download as before; bound, it ignores every download until
// arm() and then takes the first, from the source page or a popup of it; timeout and dispose behave as before.
import { watchDownload, REPORT_VIEWER_BINDING, REPORT_DOWNLOAD_BINDING } from './download.mjs';
import { EventEmitter } from 'node:events';
test('DEFECT-REPORT-11 | watchDownload: unbound takes the first download; bound ignores every download before arm() and takes the first after it; switches default on', async () => {
  assert.equal(REPORT_VIEWER_BINDING, true); assert.equal(REPORT_DOWNLOAD_BINDING, true);
  const ctx = () => Object.assign(new EventEmitter(), { pages: () => [] });
  for (const bound of [false, true]) for (const route of ['source', 'popup']) {
    const c = ctx(), src = new EventEmitter(), w = watchDownload(c, 1000, src, { bound }), target = route === 'source' ? src : new EventEmitter();
    if (route === 'popup') src.emit('popup', target);
    target.emit('download', { n: 'early' });
    w.arm(); target.emit('download', { n: 'own' }); target.emit('download', { n: 'later' });
    assert.equal((await w.promise).n, bound ? 'own' : 'early', `${bound} ${route}`);
    assert.equal(src.listenerCount('download') + target.listenerCount('download') + c.listenerCount('response'), 0);
  }
  const c = ctx(), src = new EventEmitter(), w = watchDownload(c, 20, src, { bound: true });
  src.emit('download', { n: 'early' });
  await assert.rejects(w.promise, e => e.name === 'TimeoutError'); assert.equal(src.listenerCount('download'), 0);
  const d = watchDownload(ctx(), 1000, src, { bound: true }); d.dispose(); assert.equal(src.listenerCount('download'), 0);
});
