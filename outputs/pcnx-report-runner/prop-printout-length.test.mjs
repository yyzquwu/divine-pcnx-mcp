// FINDING-PDF-01 and FINDING-PDF-02 (Dec 5 2026): what a failed run of the PDF text reader leaves on a printout job, and
// how many pages the printout reader reads. Starts Python: run through the limiter. Invented text only: every synthetic PDF
// is built here with PyMuPDF from fixed sample lines (EXAMPLE,ALPHA (000999)).
// Python: PCNX_PDF_PYTHON, else the DivineTools runtime (PyMuPDF and pypdf); the Python tests are skipped when neither exists.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {mkdtemp, rm, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fc} from './prop.mjs';
import {readPdfError, pdfReaderFailure, readPdfInspection, pdfPageForms, PRINTOUT_PAGE_LIMIT} from './pdf-inspection.mjs';
import {readPrintoutPdf, verifyPrintout, describePrintout, pagePrintoutMetadata} from './document-printout.mjs';
import {captureEmbeddedPdf} from './document-pdf.mjs';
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
font = pymupdf.Font("helv")
d = pymupdf.open(); W, H = 612, 792
for i in range(n):
    p = d.new_page(width=W, height=H)
    if i == 0: X1 = p.insert_image(pymupdf.Rect(36, 14, 156, 54), pixmap=L1); X2 = p.insert_image(pymupdf.Rect(486, 14, 576, 44), pixmap=L2)
    else: p.insert_image(pymupdf.Rect(36, 14, 156, 54), xref=X1); p.insert_image(pymupdf.Rect(486, 14, 576, 44), xref=X2)
    head = []
    if i == 0: head += ["Parameters Selected: Patient: EXAMPLE,ALPHA (000999), Date Range: 7/1/2026 - 12/31/2026", "Provider: DIVINE HEALTHCARE SERVICES, INC."]
    if i % 2 == 0:
        head += [f"Date of Service: {7 + (i // 2) % 6:02d}/{1 + (i // 2) % 28:02d}/2026", "Program: EXAMPLE OUTPATIENT PROGRAM", "Service Type: Group Counseling",
                 "Note Type: Progress Note", "Service Start Time: 04:00 PM", "Service End Time: 05:30 PM", "Provider Name: SMITH, JANE, LCSW"]
    else:
        head += ["Final - Electronically Signed: 07/08/2026; 09:00 AM Date/Time: SYNTHETIC STAFF 07/08/2026 09:00 AM"]
    sh = p.new_shape()
    sh.draw_rect(pymupdf.Rect(36, 60, W - 36, 74)); sh.finish(color=None, fill=(0.9, 0.9, 0.9))
    sh.draw_rect(pymupdf.Rect(36, 76, W - 36, 90)); sh.finish(color=None, fill=(0.15, 0.15, 0.25))
    y = 102
    for k in range(per):
        if k % 4 == 0: sh.draw_line((40, y + 2), (W - 40, y + 2)); sh.finish(color=(0, 0, 0), width=0.3)
        if k % 6 == 0: sh.draw_rect(pymupdf.Rect(36, y - 8, W - 36, y + 3)); sh.finish(color=(0, 0, 0), width=0.5)
        y += 11.4
    sh.draw_rect(pymupdf.Rect(36, 98, W - 36, y)); sh.finish(color=(0, 0, 0), width=1)
    sh.commit()
    tw = pymupdf.TextWriter(p.rect)
    tw.append((40, 71), "PROGRESS NOTE PRINTOUT", font=font, fontsize=8)
    tw.write_text(p)
    tw = pymupdf.TextWriter(p.rect, color=(1, 1, 1))
    tw.append((40, 87), "Patient Name (PATID): EXAMPLE,ALPHA (000999)", font=font, fontsize=8)
    tw.write_text(p)
    tw = pymupdf.TextWriter(p.rect); y = 102
    for k in range(per):
        tw.append((40, y), head[k] if k < len(head) else BODY[(i + k) % len(BODY)], font=font, fontsize=7); y += 11.4
    tw.append((40, H - 20), f"Page {i + 1} of {n}", font=font, fontsize=7)
    tw.write_text(p)
d.save(out, deflate=True, garbage=1)`;
// Runs pdf_text.py with the import of PyMuPDF made to fail as on a broken install (a missing dependency of PyMuPDF).
const BROKEN = script => `import sys, runpy, importlib.abc
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self, n, *a):
        if n == 'pymupdf': raise ModuleNotFoundError("No module named 'mupdf_native'", name='mupdf_native')
sys.meta_path.insert(0, Block())
sys.argv = [${JSON.stringify(script)}, *sys.argv[1:]]
runpy.run_path(sys.argv[0], run_name='__main__')`;
const SIZES = [3, 201, 825, PRINTOUT_PAGE_LIMIT, PRINTOUT_PAGE_LIMIT + 1];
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

// ==== FINDING-PDF-02 ======================================================================================================
// The printout reader (pdf_text.py with --inspect) reads up to PRINTOUT_PAGE_LIMIT pages, inside the callers' bounds.
test('FINDING-PDF-02 | TESTED fixed Dec 5 2026 | synthetic printouts of 201, 825 and the limit\'s pages are read completely by the printout reader, inside its 30 s and 24 MiB bounds, and verified and split into notes; one page more is refused with a named code that says to narrow the date range', {skip}, async t => {
  for (const n of [201, 825, PRINTOUT_PAGE_LIMIT]) {
    const t0 = performance.now(), stdout = await readPrintoutPdf(files[n], {python: PY}), seconds = (performance.now() - t0) / 1000;
    const pages = JSON.parse(stdout.split('\n').find(s => s.startsWith('PCNX_PDF_JSON=')).slice(14)), facts = readPdfInspection(stdout);
    assert.deepEqual(pages.map(p => p.page), Array.from({length: n}, (_, i) => i + 1));
    assert.ok(Buffer.byteLength(stdout) < 24 * 1024 * 1024 / 2, `${n}: output ${Buffer.byteLength(stdout)} bytes`);
    assert.ok(seconds < 30, `${n}: ${seconds} s`);
    const inspection = pdfPageForms(facts, pages.length);
    assert.ok(inspection.inspected === true || inspection.reason === 'time_budget', `${n}: ${JSON.stringify(facts?.reason)}`);
    assert.equal(inspection.pages_recognised, 0);
    const t1 = performance.now(), v = verifyPrintout(pages, V, ID, {inspection}), docs = describePrintout(pages, V.form, 'a'.repeat(64)), checkSeconds = (performance.now() - t1) / 1000;
    assert.deepEqual([v.identity_ok, v.dates_ok], [true, true], String(n));
    assert.equal(docs.length, Math.ceil(n / 2)); assert.equal(docs.at(-1).last_page, n);
    const page = pagePrintoutMetadata({pages, documents: docs, form: V.form}, {limit: 100, offset: n - 100});
    assert.equal(page.document_metadata_scope.last_page, n);
    t.diagnostic(`${n} pages: read ${seconds.toFixed(2)} s, output ${(Buffer.byteLength(stdout) / 1048576).toFixed(2)} MB, inspected ${inspection.inspected}, checks ${checkSeconds.toFixed(2)} s`);
  }
  await assert.rejects(readPrintoutPdf(files[PRINTOUT_PAGE_LIMIT + 1], {python: PY}), e => e.code === 'PRINTOUT_PAGE_LIMIT' && /Narrow the date range/.test(e.message));
});
// GUARD (billing): called with the file alone, as billing calls it, the reader keeps its 200-page limit: 201 and 825 pages
// are refused exactly as before (no result line, the same message, exit status 1), and 3 pages give a result.
test('FINDING-PDF-02 | guard: called with the file alone (billing\'s call) the reader still refuses more than 200 pages exactly as before and prints no failure line', {skip}, async () => {
  for (const n of [201, 825, PRINTOUT_PAGE_LIMIT + 1]) {
    const r = await settle(run(PY, ['-I', SCRIPT, files[n]], {windowsHide: true, timeout: 120000, maxBuffer: 1 << 26}));
    assert.equal(r.e?.code, 1, String(n)); assert.equal(r.e.stdout, '', String(n));
    assert.match(r.e.stderr, /ValueError: Printout exceeds 200-page limit\s*$/, String(n));
  }
  const ok = await run(PY, ['-I', SCRIPT, files[3]], {windowsHide: true, timeout: 120000});
  assert.match(ok.stdout, /^PCNX_PDF_JSON=\[/); assert.equal(ok.stdout.split('\n').filter(Boolean).length, 1);
});
// GUARD (embedded document previews, document-pdf.mjs): a preview of more than 200 pages is refused with the same code and
// message as before (then the reader refused it; now the preview reader keeps its own 200-page limit), and a short preview is
// read as before. The page is a minimal fake of one embedded data-URL PDF frame (no browser).
function previewContent(bytes) {
  const src = 'data:application/pdf;base64,' + bytes.toString('base64'), origin = 'https://example.invalid';
  const h = {evaluate: async (fn, arg) => arg === undefined ? {tag: 'IFRAME', src, srcdoc: false, origin} : true, dispose: async () => {}};
  const frames = {count: async () => 1, isVisible: async () => true, elementHandle: async () => h, evaluate: async () => true, getAttribute: async () => src};
  return {locator: () => frames};
}
test('FINDING-PDF-02 | guard: an embedded document preview of more than 200 pages is still refused with DOCUMENT_PDF_TEXT_UNAVAILABLE and its message; a 3-page preview is read', {skip}, async () => {
  const saved = process.env.PCNX_PYTHON; process.env.PCNX_PYTHON = PY;
  try {
    for (const n of [201, 825]) {
      const r = await settle(captureEmbeddedPdf({content: previewContent(await readFile(files[n])), verify: async () => {}, dir: path.join(dir, `preview-${n}`), id: '00000000-0000-4000-8000-00000000000' + (n % 10)}));
      assert.equal(r.e?.code, 'DOCUMENT_PDF_TEXT_UNAVAILABLE', String(n));
      assert.equal(r.e.message, 'The private preview PDF was retained, but its page structure could not be verified.');
    }
    const ok = await captureEmbeddedPdf({content: previewContent(await readFile(files[3])), verify: async () => {}, dir: path.join(dir, 'preview-3'), id: '00000000-0000-4000-8000-000000000003'});
    assert.equal(ok.preview_pdf.pages, 3); assert.equal(ok.source_extraction.page_count, 3);
  } finally { if (saved === undefined) delete process.env.PCNX_PYTHON; else process.env.PCNX_PYTHON = saved; }
});
