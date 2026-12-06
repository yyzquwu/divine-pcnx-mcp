// FINDING-PDF-01 and FINDING-PDF-02 (Dec 5 2026): what a failed run of the PDF text reader leaves on a printout job, and
// how many pages the printout reader reads. Starts Python: run through the limiter. Invented text only: every synthetic PDF
// is built here with PyMuPDF from fixed sample lines (EXAMPLE,ALPHA (000999)).
// Python: PCNX_PDF_PYTHON, else the DivineTools runtime (PyMuPDF and pypdf); the Python tests are skipped when neither exists.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fc} from './prop.mjs';
import {readPdfError, pdfReaderFailure, PRINTOUT_PAGE_LIMIT} from './pdf-inspection.mjs';
import {readPrintoutPdf} from './document-printout.mjs';
import {ReportError} from './report.mjs';

const run = promisify(execFile);
const PY = [process.env.PCNX_PDF_PYTHON, path.join(process.env.USERPROFILE ?? '', 'DivineTools', 'runtime', 'python', 'python.exe')].find(p => p && existsSync(p));
const SCRIPT = fileURLToPath(new URL('./pdf_text.py', import.meta.url));
const skip = !PY && 'no Python runtime';
// The job outcome queue.mjs gives a failed document job (queue.mjs, the last branch of the failure handler), frozen here:
// the error's code (or IMPORT_OR_EXPORT_FAILED when it has none), and its message only when it is a ReportError.
const jobOutcome = e => ({code: e.code || 'IMPORT_OR_EXPORT_FAILED', message: e instanceof ReportError ? e.message : 'Export/import failed. Previous validated data is retained.'});
// What printout() threw before the fix: the execFile error itself.
const settle = p => p.then(stdout => ({stdout}), e => ({e}));

// A synthetic Progress Note Printout of n pages: two small logos, light and dark header bands (white heading text on the
// dark one), framed rows and rules, 58 dense lines a page (heavier than the measured real average of about 2.2 KB a page).
// One note per two pages: a start page with the identity headings and the service date, a continuation with the signature.
const GEN = `import sys, pymupdf
out, n = sys.argv[1], int(sys.argv[2]); per = 58
BODY = ["Client reports cravings 3/10; denies use since last session (07/01/2026). Discussed triggers at home and work.",
        "SMITH, JANE, LCSW (12345) facilitated Relapse Prevention Group (2) 4:00-5:30 PM; 9 attendees.",
        "Phone: (555) 010-0199  Address: 1 Example Way, City, ST 90805  Emergency contact on file.",
        "Sertraline 50 mg tab, 1 tab by mouth daily (AM); Buprenorphine 8 mg/2 mg SL daily x 30 days.",
        "Goal 1 (2026): reduce use; Objective 1.2: attend 3 groups weekly; progress: partially met.",
        "Heart Rate: 72  BP: 120/80  Temp: 98.6 F  Diagnosis: F10.20, F11.20 (provisional).",
        "Plan: continue IOP 9 hrs/week; next individual session 07/15/2026 10:00 AM with assigned counselor."]
def logo(w, h, c):
    s = pymupdf.open(); q = s.new_page(width=w, height=h)
    q.draw_rect(q.rect, color=None, fill=c); q.insert_text((3, h * 0.6), "LOGO", fontsize=max(5, h / 3))
    return q.get_pixmap(dpi=96)
L1, L2 = logo(120, 40, (0.8, 0.8, 1)), logo(90, 30, (1, 0.9, 0.7))
d = pymupdf.open(); W, H = 612, 792
for i in range(n):
    p = d.new_page(width=W, height=H)
    p.insert_image(pymupdf.Rect(36, 14, 156, 54), pixmap=L1); p.insert_image(pymupdf.Rect(486, 14, 576, 44), pixmap=L2)
    p.draw_rect(pymupdf.Rect(36, 60, W - 36, 74), color=None, fill=(0.9, 0.9, 0.9)); p.insert_text((40, 71), "PROGRESS NOTE PRINTOUT", fontsize=8)
    p.draw_rect(pymupdf.Rect(36, 76, W - 36, 90), color=None, fill=(0.15, 0.15, 0.25)); p.insert_text((40, 87), "Patient Name (PATID): EXAMPLE,ALPHA (000999)", fontsize=8, color=(1, 1, 1))
    head = []
    if i == 0: head += ["Parameters Selected: Patient: EXAMPLE,ALPHA (000999), Date Range: 7/1/2026 - 12/31/2026", "Provider: DIVINE HEALTHCARE SERVICES, INC."]
    if i % 2 == 0:
        head += [f"Date of Service: {7 + (i // 2) % 6:02d}/{1 + (i // 2) % 28:02d}/2026", "Program: EXAMPLE OUTPATIENT PROGRAM", "Service Type: Group Counseling",
                 "Note Type: Progress Note", "Service Start Time: 04:00 PM", "Service End Time: 05:30 PM", "Provider Name: SMITH, JANE, LCSW"]
    else:
        head += ["Final - Electronically Signed: 07/08/2026; 09:00 AM Date/Time: SYNTHETIC STAFF 07/08/2026 09:00 AM"]
    y = 102
    for k in range(per):
        p.insert_text((40, y), head[k] if k < len(head) else BODY[(i + k) % len(BODY)], fontsize=7)
        if k % 4 == 0: p.draw_line((40, y + 2), (W - 40, y + 2), color=(0, 0, 0), width=0.3)
        if k % 6 == 0: p.draw_rect(pymupdf.Rect(36, y - 8, W - 36, y + 3), color=(0, 0, 0), width=0.5)
        y += 11.4
    p.draw_rect(pymupdf.Rect(36, 98, W - 36, y), color=(0, 0, 0), width=1)
    p.insert_text((40, H - 20), f"Page {i + 1} of {n}", fontsize=7)
d.save(out, garbage=3, deflate=True)`;
// Runs pdf_text.py with the import of PyMuPDF made to fail as on a broken install (a missing dependency of PyMuPDF).
const BROKEN = script => `import sys, runpy, importlib.abc
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self, n, *a):
        if n == 'pymupdf': raise ModuleNotFoundError("No module named 'mupdf_native'", name='mupdf_native')
sys.meta_path.insert(0, Block())
sys.argv = [${JSON.stringify(script)}, *sys.argv[1:]]
runpy.run_path(sys.argv[0], run_name='__main__')`;
const SIZES = [3, PRINTOUT_PAGE_LIMIT + 1];
let dir, files = {}, broken;
before(async () => {
  if (!PY) return;
  dir = await mkdtemp(path.join(tmpdir(), 'prop-printout-length-'));
  for (const n of SIZES) { files[n] = path.join(dir, `p${n}.pdf`); await run(PY, ['-I', '-c', GEN, files[n], String(n)], {windowsHide: true, timeout: 600000}); }
  files.text = path.join(dir, 'not-a-pdf.pdf'); await writeFile(files.text, 'Not a PDF, invented text only.');
  broken = path.join(dir, 'broken_reader.py'); await writeFile(broken, BROKEN(SCRIPT));
});
after(async () => { if (dir) await rm(dir, {recursive: true, force: true}); });
const V = {form: 'Progress Note Printout', start_date: '2026-07-01', end_date: '2026-12-31'}, ID = {patid: '999', name: 'ALPHA EXAMPLE'};

// ==== FINDING-PDF-01 ======================================================================================================
// GUARD. Every failure that carries a named code today (a string code from Node, such as ENOENT or
// ERR_CHILD_PROCESS_STDIO_MAXBUFFER) or no code (a time-out: code null, killed) keeps today's outcome: pdfReaderFailure gives
// null and readPrintoutPdf rethrows the very error execFile raised. Domain: any error-shaped value whose code is not a number,
// with any stdout (including well-formed failure lines, which must not matter without an exit status).
const errorLine = fc.oneof(fc.constant(''), fc.string(), fc.record({reason: fc.constantFrom('page_limit', 'reader_error', 'other'), pages: fc.integer({min: -5, max: 5000}), limit: fc.integer({min: 0, max: 5000}), error: fc.string()}).map(x => `PCNX_PDF_ERROR=${JSON.stringify(x)}`));
const stdoutArb = fc.array(fc.oneof(errorLine, fc.constantFrom('PCNX_PDF_JSON=[]', 'PCNX_PDF_INSPECT={"inspected":false,"reason":"time_budget"}', 'PCNX_PDF_ERROR={bad', 'PCNX_PDF_ERROR=[1]', 'PCNX_PDF_ERROR=null')), {maxLength: 3}).map(ls => ls.join('\n'));
test('FINDING-PDF-01 | guard: a reader failure with a named code (a string) or no code (a time-out) keeps today\'s outcome: no translation, whatever the reader printed', () => {
  fc.assert(fc.property(fc.oneof(fc.string(), fc.constantFrom('ENOENT', 'EACCES', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'ABORT_ERR', null, undefined, '1', 1n, true)), stdoutArb, fc.boolean(), (code, stdout, killed) => {
    assert.equal(pdfReaderFailure(Object.assign(new Error('Command failed'), {code, stdout, stderr: '', killed, signal: killed ? 'SIGTERM' : null})), null);
  }));
  for (const x of [null, undefined, 'x', 1, {}, []]) assert.equal(pdfReaderFailure(x), null);
});
test('FINDING-PDF-01 | guard: the real named-code and time-out failures of the reader process (missing interpreter, time-out, output over the buffer) reach the job exactly as before: the same error object, the same job code and message', {skip}, async () => {
  const cases = [
    ['missing interpreter', {python: path.join(dir, 'no-such-python.exe')}, e => e.code === 'ENOENT'],
    ['time-out', {timeout: 1}, e => e.code === null && e.killed === true],
    ['output over the buffer', {maxBuffer: 64}, e => e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER']
  ];
  for (const [label, opts, is] of cases) {
    const now = await settle(readPrintoutPdf(files[3], {python: PY, ...opts}));
    assert.ok(now.e && is(now.e), `${label}: ${now.e?.code}`);
    assert.ok(!(now.e instanceof ReportError), label);
    // Before the fix printout() called execFile directly: the same call gives an error of the same shape and job outcome.
    const then = await settle(run(opts.python ?? PY, [SCRIPT, files[3], '--inspect'], {windowsHide: true, timeout: opts.timeout ?? 30000, maxBuffer: opts.maxBuffer ?? 24 * 1024 * 1024}));
    assert.deepEqual([then.e.code, then.e.constructor], [now.e.code, now.e.constructor], label);
    assert.deepEqual(jobOutcome(now.e), jobOutcome(then.e), label);
  }
  const ok = await readPrintoutPdf(files[3], {python: PY}), direct = await run(PY, [SCRIPT, files[3], '--inspect'], {windowsHide: true, timeout: 30000, maxBuffer: 24 * 1024 * 1024});
  assert.equal(ok, direct.stdout);
});
test('FINDING-PDF-01 | TESTED fixed Dec 5 2026 | every exit-status failure of the reader ends in a named code with a message saying what happened and what to do; before the fix the job code was the bare exit status', {skip}, async () => {
  const cases = [
    ['missing file', path.join(dir, 'missing.pdf'), PY, SCRIPT, 'PDF_TEXT_UNAVAILABLE', /exit code 1, FileNotFoundError\)/],
    ['not a PDF', files.text, PY, SCRIPT, 'PDF_TEXT_UNAVAILABLE', /exit code 1, \w+\)/],
    ['broken PyMuPDF install', files[3], PY, broken, 'PDF_TEXT_UNAVAILABLE', /exit code 1, ModuleNotFoundError\)/],
    ['over the page limit', files[PRINTOUT_PAGE_LIMIT + 1], PY, SCRIPT, 'PRINTOUT_PAGE_LIMIT', new RegExp(`has ${PRINTOUT_PAGE_LIMIT + 1} pages, more than the ${PRINTOUT_PAGE_LIMIT} pages[\\s\\S]*Narrow the date range`)]
  ];
  for (const [label, file, python, script, code, message] of cases) {
    const then = await settle(run(python, [script, file, '--inspect'], {windowsHide: true, timeout: 30000, maxBuffer: 24 * 1024 * 1024}));
    assert.equal(typeof then.e?.code, 'number', label); assert.equal(jobOutcome(then.e).code, then.e.code, label);
    const now = await settle(readPrintoutPdf(file, {python, script}));
    assert.ok(now.e instanceof ReportError, label);
    assert.equal(now.e.code, code, label); assert.match(now.e.message, message, label);
    assert.match(now.e.message, /kept privately but was not read or accepted/, label);
    assert.deepEqual(jobOutcome(now.e), {code, message: now.e.message}, label);
    assert.ok(!now.e.message.includes(dir), `${label}: a path in the message`);
  }
});
test('FINDING-PDF-01 | TESTED | pdfReaderFailure is total and names every exit status: page_limit only with a whole page count over a whole limit, an error class only when it is a plain identifier; the message never repeats other reader output', () => {
  fc.assert(fc.property(fc.oneof(fc.integer({min: -(2 ** 31), max: 2 ** 31 - 1}), fc.constantFrom(1, 2, 3221225477, 3221225725, 4294967295)), stdoutArb, (code, stdout) => {
    const out = pdfReaderFailure({code, stdout}), x = readPdfError(stdout);
    assert.ok(['PRINTOUT_PAGE_LIMIT', 'PDF_TEXT_UNAVAILABLE'].includes(out.code));
    const limit = x?.reason === 'page_limit' && Number.isSafeInteger(x.pages) && Number.isSafeInteger(x.limit) && x.pages > x.limit;
    assert.equal(out.code === 'PRINTOUT_PAGE_LIMIT', limit);
    if (!limit) {
      assert.ok(out.message.includes(`(exit code ${code}`)); assert.equal(out.status, 502);
      const cls = out.message.match(/\(exit code -?\d+(?:, (.*?))?\)/)[1];
      if (cls !== undefined) { assert.match(cls, /^[A-Za-z_][A-Za-z0-9_.]{0,79}$/); assert.equal(cls, x.error); }
    } else assert.equal(out.status, 422);
  }));
  assert.deepEqual(readPdfError('PCNX_PDF_JSON=[]\r\nPCNX_PDF_ERROR={"reason":"page_limit","pages":2001,"limit":2000}\r\n'), {reason: 'page_limit', pages: 2001, limit: 2000});
  for (const s of ['', 'PCNX_PDF_ERROR={bad', 'PCNX_PDF_ERROR=[1]', 'PCNX_PDF_ERROR=7', null, 7]) assert.equal(readPdfError(s), null);
});

