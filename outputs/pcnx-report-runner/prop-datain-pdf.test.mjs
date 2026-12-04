// Datain bug properties for pdf_text.py (the per-page printout text reader). Starts Python: run through the limiter.
// Python: PCNX_PDF_PYTHON, else the DivineTools runtime (PyMuPDF and pypdf); skipped when neither exists. Invented text only.
// The domains are small and enumerated (each case is one Python process), not random.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {mkdtemp, rm, writeFile, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fc} from './prop.mjs';
import {pdfPageForms, readPdfInspection, PDF_PAGE_FORMS, PDF_PAGE_FORMS_OFF, LARGE_IMAGE_SHARE} from './pdf-inspection.mjs';
import {verifyPrintout} from './document-printout.mjs';

const run = promisify(execFile);
const PY = [process.env.PCNX_PDF_PYTHON, path.join(process.env.USERPROFILE ?? '', 'DivineTools', 'runtime', 'python', 'python.exe')].find(p => p && existsSync(p));
const SCRIPT = fileURLToPath(new URL('./pdf_text.py', import.meta.url));
const opts = {windowsHide: true, timeout: 120000, maxBuffer: 1 << 24};
let dir;
// Synthetic printouts. Labels: visible black text the identity/date checks read (with the Parameters, Provider and form
// lines verifyPrintout needs, so the page is accepted on its text alone). Kinds of paint that can carry text outside the
// text layer (or text that is in the layer but not visible): a small image of text, a large image of text, white text,
// text under a filled box, invisible text (render mode 3), fully transparent text. Control: black text with a rule.
const make = `import sys, pymupdf
out, kind = sys.argv[1], sys.argv[2]
hidden = "Client denies use." if kind.endswith("_plain") else "EXAMPLE,BETA (000998)"
kind = kind.replace("_plain", "")
d = pymupdf.open(); p = d.new_page()
p.insert_text((72, 72), "Patient Name (PATID): EXAMPLE,ALPHA (000999)")
p.insert_text((72, 90), "Date of Service: 07/08/2026 \\u00e9")
p.insert_text((72, 700), "PROGRESS NOTE PRINTOUT")
p.insert_text((72, 715), "Parameters Selected: Patient: EXAMPLE,ALPHA (000999), Date Range: 7/8/2026 - 7/8/2026")
p.insert_text((72, 730), "Provider: DIVINE HEALTHCARE SERVICES, INC.")
if kind in ("logos", "logos_image"):
    for x0, w in ((36, 120), (480, 90)):
        lg = pymupdf.open(); q = lg.new_page(width=w, height=40); q.draw_rect(q.rect, color=None, fill=(0.8, 0.8, 1)); q.insert_text((4, 20), "LOGO", fontsize=8)
        p.insert_image(pymupdf.Rect(x0, 10, x0 + w, 50), pixmap=q.get_pixmap(dpi=96))
    if kind == "logos_image": kind = "image"
if kind == "image":
    src = pymupdf.open(); q = src.new_page(width=300, height=40); q.insert_text((5, 25), "EXAMPLE,BETA (000998)", fontsize=14)
    p.insert_image(pymupdf.Rect(72, 120, 372, 160), pixmap=q.get_pixmap(dpi=150))
elif kind == "large_image":
    src = pymupdf.open(); q = src.new_page(width=400, height=300); q.insert_text((5, 25), "EXAMPLE,BETA (000998)", fontsize=14)
    p.insert_image(pymupdf.Rect(72, 120, 540, 600), pixmap=q.get_pixmap(dpi=72))
elif kind == "white":
    p.insert_text((72, 130), hidden, color=(1, 1, 1))
elif kind == "covered":
    p.insert_text((72, 130), hidden); p.draw_rect(pymupdf.Rect(70, 115, 300, 135), color=(0, 0, 0), fill=(0, 0, 0))
elif kind == "invisible":
    p.insert_text((72, 130), hidden, render_mode=3)
elif kind == "transparent":
    p.insert_text((72, 130), hidden, fill_opacity=0)
elif kind == "control":
    p.draw_line((72, 95), (300, 95))
elif kind == "pages":
    for i in range(2, 4):
        r = d.new_page(); r.insert_text((72, 72), f"Continuation page {i} \\u00e9 000999")
d.save(out)`;
// Runs pdf_text.py, optionally with the import of PyMuPDF made to fail in a given way (as on a host without it, or broken),
// or with PyMuPDF present but one inspection call missing or failing, or the inspection time budget spent.
const runner = `import sys, runpy, importlib.abc
mode = sys.argv[1]
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self, n, *a):
        if n != 'pymupdf' or mode in ('none', 'no-drawings', 'trace-error', 'slow'): return None
        if mode == 'absent': raise ModuleNotFoundError("No module named 'pymupdf'", name='pymupdf')
        if mode == 'missing-dependency': raise ModuleNotFoundError("No module named 'mupdf_native'", name='mupdf_native')
        if mode == 'nameless': raise ModuleNotFoundError("No module named ?")
        if mode == 'dll': raise ImportError("DLL load failed while importing _mupdf")
        if mode == 'attribute': raise AttributeError("module has no attribute TOOLS")
sys.meta_path.insert(0, Block())
if mode == 'no-drawings':
    import pymupdf; del pymupdf.Page.get_drawings
if mode == 'trace-error':
    import pymupdf
    def boom(self, *a, **k): raise RuntimeError('synthetic inspection failure')
    pymupdf.Page.get_texttrace = boom
if mode == 'slow':
    import time
    clock = [0.0]
    def monotonic(): clock[0] += 100.0; return clock[0]
    time.monotonic = monotonic
sys.argv = sys.argv[2:]
runpy.run_path(sys.argv[0], run_name='__main__')`;
const read = async (file, mode, inspect = false) => {
  try {
    const {stdout} = await run(PY, ['-I', '-c', runner, mode, SCRIPT, file, ...(inspect ? ['--inspect'] : [])], opts);
    const line = stdout.split(/\r?\n/).find(l => l.startsWith('PCNX_PDF_JSON='));
    return {ok: true, stdout, pages: line && JSON.parse(line.slice(14)), facts: readPdfInspection(stdout)};
  }
  catch (e) { return {ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? ''}; }
};
const KINDS = ['image', 'large_image', 'white', 'covered', 'invisible', 'transparent', 'control', 'pages', 'white_plain', 'covered_plain', 'invisible_plain', 'transparent_plain', 'logos', 'logos_image'];
// Today's pdf_text.py (2df5613), frozen as the oracle for the default output.
const BEFORE = `import json,sys
try:
 import pymupdf as f
except ModuleNotFoundError as e:
 if e.name != 'pymupdf': raise
 from pypdf import PdfReader
 d = PdfReader(sys.argv[1]).pages
 read = lambda p: p.extract_text() or ''
else:
 f.TOOLS.mupdf_display_errors(False);f.TOOLS.mupdf_display_warnings(False)
 d,read = f.open(sys.argv[1]),lambda p: p.get_text()
if len(d)>200: raise ValueError('Printout exceeds 200-page limit')
print('PCNX_PDF_JSON='+json.dumps([{'page':i+1,'text':read(p)} for i,p in enumerate(d)],ensure_ascii=True))
`;
// Ordinary printouts, as wide as can be imagined from the measured real ones (text layer on every page, exactly two small
// logo images under 5% of the page, vector lines and boxes): 1 to 8 pages (one file of 60), letter, legal and landscape,
// some pages rotated, light header bands drawn before text, a dark band with white heading text on it, a mid-grey cell
// with white text, coloured text, framed rows, table grids, underline rules, thin filled dark rules (also across text),
// a strike-through, a semi-transparent dark highlight, clinical lines with names, credentials, staff numbers, phone
// numbers, addresses, groups and doses; plus files written by reportlab (another producer) with the same elements.
const ordinary = `import sys, os, random, pymupdf
out, count = sys.argv[1], int(sys.argv[2])
LINES = ["Patient Name (PATID): EXAMPLE,ALPHA (000999)", "Date of Service: 07/08/2026", "SMITH, JANE, LCSW (12345)",
    "Phone: (555) 010-0199", "1 Example Way, City, ST 90805", "Attended Relapse Prevention Group (2)",
    "Sertraline 50 mg tab, 1 tab by mouth daily (AM)", "Final - Electronically Signed: 07/08/2026; 09:00 AM Date/Time: SYNTHETIC",
    "Heart Rate: 72  BP: 120/80", "Goal 1 (2026): reduce use", "Provider: DIVINE HEALTHCARE SERVICES, INC.", "Diagnosis: F10.20"]
def logo(rnd):
    w, h = rnd.randint(50, 150), rnd.randint(18, 60)
    s = pymupdf.open(); q = s.new_page(width=w, height=h)
    q.draw_rect(q.rect, color=None, fill=(rnd.random(), rnd.random(), rnd.random())); q.insert_text((3, h * 0.6), "LOGO", fontsize=max(5, h / 3))
    return w, h, q.get_pixmap(dpi=rnd.choice([72, 96, 150]))
def page(rnd, p, W, H, logos, i, n):
    for j, (w, h, px) in enumerate(logos):
        x = 36 if j == 0 else W - 36 - w
        p.insert_image(pymupdf.Rect(x, 18, x + w, 18 + h), pixmap=px)
    g = rnd.uniform(0.7, 0.95); p.draw_rect(pymupdf.Rect(36, 84, W - 36, 100), color=None, fill=(g, g, g))
    p.insert_text((40, 96), "PROGRESS NOTE PRINTOUT", fontsize=9)
    dk = rnd.uniform(0.0, 0.3); p.draw_rect(pymupdf.Rect(36, 104, W - 36, 120), color=None, fill=(dk, dk, dk + 0.1))
    p.insert_text((40, 116), "Patient Name (PATID): EXAMPLE,ALPHA (000999)", fontsize=9, color=(1, 1, 1))
    p.draw_rect(pymupdf.Rect(300, 104, 400, 120), color=None, fill=(0.5, 0.5, 0.5)); p.insert_text((304, 116), "Episode 1", fontsize=8, color=(1, 1, 1))
    y = 140
    while y < H - 60:
        line = rnd.choice(LINES); col = rnd.choice([(0, 0, 0), (0, 0, 0.5), (0.3, 0.3, 0.3), (0.5, 0, 0)])
        p.insert_text((40, y), line, fontsize=rnd.choice([6, 7, 8, 9, 10, 12]), color=col)
        r = rnd.random()
        if r < 0.15: p.draw_line((40, y + 2), (40 + 5 * len(line), y + 2), color=(0, 0, 0), width=rnd.choice([0.3, 0.5, 1]))
        elif r < 0.25: p.draw_rect(pymupdf.Rect(36, y - 10, W - 36, y + 3), color=(0, 0, 0), width=0.5)
        elif r < 0.32: p.draw_rect(pymupdf.Rect(36, y + 3, W - 36, y + 3 + rnd.uniform(0.2, 1.5)), color=None, fill=(0, 0, 0))
        elif r < 0.36: p.draw_rect(pymupdf.Rect(40, y - 4, 200, y - 2.8), color=None, fill=(0, 0, 0))
        elif r < 0.40: p.draw_rect(pymupdf.Rect(40, y - 9, 200, y + 2), color=None, fill=(0, 0, 0), fill_opacity=0.25)
        elif r < 0.45:
            for c in range(4): p.draw_rect(pymupdf.Rect(36 + c * (W - 72) / 4, y - 10, 36 + (c + 1) * (W - 72) / 4, y + 3), color=(0, 0, 0), width=0.5)
        y += rnd.randint(11, 18)
    p.draw_rect(pymupdf.Rect(36, 130, W - 36, y), color=(0, 0, 0), width=1)
    p.insert_text((40, H - 30), f"Page {i + 1} of {n}", fontsize=7)
    if rnd.random() < 0.2: p.set_rotation(rnd.choice([90, 180, 270]))
for k in range(count):
    rnd = random.Random(k)
    W, H = rnd.choice([(612, 792), (612, 1008), (792, 612)])
    n = 60 if k == 0 else rnd.randint(1, 8)
    if k % 5 == 4:
        from reportlab.pdfgen.canvas import Canvas
        logos = []
        for j in range(2):
            w, h, px = logo(rnd); f = os.path.join(out, f"logo-{k}-{j}.png"); px.save(f); logos.append((w, h, f))
        c = Canvas(os.path.join(out, f"ordinary-{k}.pdf"), pagesize=(W, H))
        for i in range(n):
            for j, (w, h, f) in enumerate(logos): c.drawImage(f, 36 if j == 0 else W - 36 - w, H - 18 - h, w, h)
            c.setFillGray(0.85); c.rect(36, H - 100, W - 72, 16, stroke=0, fill=1); c.setFillGray(0); c.drawString(40, H - 96, "PROGRESS NOTE PRINTOUT")
            c.setFillGray(0.1); c.rect(36, H - 120, W - 72, 16, stroke=0, fill=1); c.setFillGray(1); c.drawString(40, H - 116, "Patient Name (PATID): EXAMPLE,ALPHA (000999)")
            c.setFillGray(0); y = H - 140
            while y > 60:
                c.drawString(40, y, rnd.choice(LINES))
                if rnd.random() < 0.3: c.line(40, y - 2, 300, y - 2)
                if rnd.random() < 0.2: c.rect(36, y - 4, W - 72, 14, stroke=1, fill=0)
                y -= rnd.randint(11, 18)
            c.showPage()
        c.save()
        for _, _, f in logos: os.remove(f)
        continue
    d = pymupdf.open(); logos = [logo(rnd), logo(rnd)]
    for i in range(n): page(rnd, d.new_page(width=W, height=H), W, H, logos, i, n)
    d.save(os.path.join(out, f"ordinary-{k}.pdf"))`;
// Runs the frozen script, the new script and the new script with --inspect on every file in one process, per reader.
const compare = `import sys, io, json, runpy, contextlib
mode, before, after = sys.argv[1], sys.argv[2], sys.argv[3]
if mode == 'pypdf': sys.modules['pymupdf'] = None
def go(script, args):
    buf = io.StringIO(); sys.argv = [script, *args]
    with contextlib.redirect_stdout(buf): runpy.run_path(script, run_name='__main__')
    return buf.getvalue()
res = []
for file in sys.argv[4:]:
    old, new, ins = go(before, [file]), go(after, [file]), go(after, [file, '--inspect'])
    lines = ins.splitlines()
    res.append({'file': file, 'default_same': old == new, 'json_line_same': lines[0] == new.splitlines()[0], 'inspect_lines': len(lines), 'facts': json.loads(lines[1].split('=', 1)[1]) if len(lines) > 1 else None})
print('RESULT=' + json.dumps(res))`;
let ordinaryDir, beforeScript, ordinaryFiles = [];
before(async () => {
  if (!PY) return;
  dir = await mkdtemp(path.join(tmpdir(), 'prop-datain-pdf-'));
  for (const k of KINDS) await run(PY, ['-I', '-c', make, path.join(dir, `${k}.pdf`), k], opts);
  ordinaryDir = path.join(dir, 'ordinary'); await run(PY, ['-I', '-c', `import os,sys\nos.makedirs(sys.argv[1])`, ordinaryDir], opts);
  await run(PY, ['-I', '-c', ordinary, ordinaryDir, '40'], {...opts, timeout: 300000});
  ordinaryFiles = (await readdir(ordinaryDir)).filter(n => n.endsWith('.pdf')).map(n => path.join(ordinaryDir, n));
  beforeScript = path.join(dir, 'pdf_text_before.py'); await writeFile(beforeScript, BEFORE);
});
after(async () => { if (dir) await rm(dir, {recursive: true, force: true}); });
const ALL_FORMS = [...PDF_PAGE_FORMS, ...PDF_PAGE_FORMS_OFF];

// ---- B-DOC-172 -------------------------------------------------------------------------------------------------------
// Domain (exhaustive for the import failure kinds the script can see): no failure, PyMuPDF absent, a dependency of PyMuPDF
// missing, a nameless ModuleNotFoundError, an ImportError, an unrelated exception during import.
test('B-DOC-172 | for every way the PyMuPDF import can go, the reader falls back to pypdf only when PyMuPDF itself is absent, and then returns the same pages in the same order with the acceptance labels; a broken PyMuPDF (missing dependency, DLL failure, other error) yields no result', {skip: !PY && 'no Python runtime'}, async () => {
  const file = path.join(dir, 'pages.pdf'), primary = await read(file, 'none');
  assert.ok(primary.ok); assert.deepEqual(primary.pages.map(p => p.page), [1, 2, 3]);
  const fallback = await read(file, 'absent');
  assert.ok(fallback.ok, fallback.stderr); assert.deepEqual(fallback.pages.map(p => p.page), [1, 2, 3]);
  for (const [i, p] of fallback.pages.entries()) assert.match(p.text, i ? new RegExp(`Continuation page ${i + 1} é 000999`) : /Patient Name \(PATID\): EXAMPLE,ALPHA \(000999\)[\s\S]*Date of Service: 07\/08\/2026/);
  for (const mode of ['missing-dependency', 'nameless', 'dll', 'attribute']) {
    const r = await read(file, mode);
    assert.equal(r.ok, false, mode); assert.doesNotMatch(r.stdout, /PCNX_PDF_JSON=/, mode);
  }
});

// ---- B-HIST-053 / DEFECT-DATAIN-14 -------------------------------------------------------------------------------------
// Guard 1 (default output, the billing reader's call): over the generated ordinary files and every recorded synthetic case,
// with either reader, the script called with the file alone prints exactly what the frozen 2df5613 script prints, and with
// --inspect its first line is that same line. A handful are also compared byte for byte as separate processes.
test('B-HIST-053 DEFECT-DATAIN-14 | guard: called with the file alone the reader prints exactly what it printed before the fix, for every generated ordinary printout and every recorded case, with either reader; with --inspect the text line is the same and one facts line follows', {skip: !PY && 'no Python runtime'}, async t => {
  const files = [...ordinaryFiles, ...KINDS.map(k => path.join(dir, `${k}.pdf`))];
  assert.ok(ordinaryFiles.length >= 40);
  for (const mode of ['pymupdf', 'pypdf']) {
    const {stdout} = await run(PY, ['-I', '-c', compare, mode, beforeScript, SCRIPT, ...files], {...opts, timeout: 600000, maxBuffer: 1 << 28});
    const res = JSON.parse(stdout.split(/\r?\n/).find(l => l.startsWith('RESULT=')).slice(7));
    assert.equal(res.length, files.length);
    for (const r of res) { assert.ok(r.default_same, `${mode} ${r.file}`); assert.ok(r.json_line_same, `${mode} ${r.file}`); assert.equal(r.inspect_lines, 2, `${mode} ${r.file}`); }
    if (mode === 'pypdf') assert.ok(res.every(r => r.facts.inspected === false && r.facts.reason === 'reader_without_inspection'));
  }
  const pick = [ordinaryFiles[0], ordinaryFiles[4], path.join(dir, 'white.pdf'), path.join(dir, 'large_image.pdf')];
  for (const file of pick) for (const pre of [[], ['-c', `import sys, runpy\nsys.modules['pymupdf'] = None\nsys.argv = sys.argv[1:]\nrunpy.run_path(sys.argv[0], run_name='__main__')`]]) {
    const a = await run(PY, ['-I', ...pre, beforeScript, file], {...opts, encoding: 'buffer'}), b = await run(PY, ['-I', ...pre, SCRIPT, file], {...opts, encoding: 'buffer'});
    assert.ok(a.stdout.equals(b.stdout), `${pre.length ? 'pypdf' : 'pymupdf'} ${file}`); assert.ok(a.stdout.length > 20);
  }
  t.diagnostic(`${files.length} files, ${ordinaryFiles.length} ordinary`);
});

// Guard 2 (no ordinary page recognised): with --inspect, every page of every generated ordinary file is inspected and none
// is recognised in any form, including the extra_image form that is off by default.
test('B-HIST-053 DEFECT-DATAIN-14 | guard: no page of a generated ordinary printout (two small logos, light and dark bands, white heading text on a band, lines, boxes, thin rules, rotated pages, two producers) is recognised in any form, the off-by-default form included', {skip: !PY && 'no Python runtime'}, async t => {
  let pages = 0;
  for (const file of ordinaryFiles) {
    const r = await read(file, 'none', true);
    assert.ok(r.ok, r.stderr); const out = pdfPageForms(r.facts, r.pages.length, {forms: ALL_FORMS});
    assert.equal(out.inspected, true, file); assert.equal(out.pages_inspected, r.pages.length);
    assert.deepEqual(out.recognised_pages, [], `${file} ${JSON.stringify(r.facts.pages.filter((p, i) => out.recognised_pages.some(x => x.page === i + 1)))}`);
    for (const p of r.facts.pages) { assert.equal(p.images, 2, file); assert.ok(p.largest_image_share < 0.05, file); }
    pages += r.pages.length;
  }
  t.diagnostic(`${ordinaryFiles.length} files, ${pages} pages, 0 recognised`);
});

test('B-HIST-053 | TESTED fixed Dec 3 2026 | every printout page whose paint shows text that is not in its text layer (a large image of text) or whose text layer holds text that is not visible (white text, text under a filled box, invisible or fully transparent text) is reported as not fully inspected: recognised with PyMuPDF; with the pypdf fallback the result says the pages were not inspected', {skip: !PY && 'no Python runtime'}, async () => {
  const want = {large_image: 'large_image', white: 'white_text', covered: 'covered_text', invisible: 'invisible_text', transparent: 'invisible_text'};
  for (const [k, form] of Object.entries(want)) {
    const r = await read(path.join(dir, `${k}.pdf`), 'none', true), out = pdfPageForms(r.facts, r.pages.length);
    assert.equal(out.inspected, true, k); assert.deepEqual(out.recognised_pages, [{page: 1, forms: [form]}], `${k} ${JSON.stringify(r.facts)}`);
    const fb = await read(path.join(dir, `${k}.pdf`), 'absent', true), none = pdfPageForms(fb.facts, fb.pages.length);
    assert.deepEqual([none.inspected, none.reason, none.pages_recognised], [false, 'reader_without_inspection', 0], k);
  }
  const control = await read(path.join(dir, 'control.pdf'), 'none', true);
  assert.deepEqual(pdfPageForms(control.facts, 1, {forms: ALL_FORMS}).recognised_pages, []);
});
test('B-HIST-053 | OPEN DEFECT (what is left of DEFECT-DATAIN-14) | a small image of text (under LARGE_IMAGE_SHARE of the page, here another patient\'s name) is recognised by default; today it is not, and the off-by-default extra_image form sees it only as a third image beside two logos', {skip: !PY && 'no Python runtime', todo: 'DEFECT-DATAIN-14'}, async () => {
  const r = await read(path.join(dir, 'image.pdf'), 'none', true);
  assert.equal(pdfPageForms(r.facts, r.pages.length).pages_recognised, 1);
});
test('DEFECT-DATAIN-14 pin | the text layer is read as before (an image of another patient\'s name is absent from the text, white or covered text naming another patient is returned as ordinary page text, page objects keep exactly page and text); with --inspect the white and covered pages are recognised, the small image only by the off-by-default extra_image form, and the control page by none', {skip: !PY && 'no Python runtime'}, async () => {
  for (const mode of ['none', 'absent']) {
    const image = await read(path.join(dir, 'image.pdf'), mode);
    assert.ok(image.ok); assert.deepEqual(Object.keys(image.pages[0]).sort(), ['page', 'text']); assert.doesNotMatch(image.pages[0].text, /BETA/); assert.equal(image.facts, null);
    for (const k of ['white', 'covered']) { const r = await read(path.join(dir, `${k}.pdf`), mode, true); assert.ok(r.ok); assert.match(r.pages[0].text, /EXAMPLE,BETA \(000998\)/, `${mode} ${k}`); assert.deepEqual(Object.keys(r.pages[0]).sort(), ['page', 'text']); assert.equal(pdfPageForms(r.facts, 1).pages_recognised, mode === 'none' ? 1 : 0, `${mode} ${k}`); }
    const control = await read(path.join(dir, 'control.pdf'), mode, true);
    assert.ok(control.ok); assert.deepEqual(Object.keys(control.pages[0]).sort(), ['page', 'text']); assert.equal(pdfPageForms(control.facts, 1, {forms: ALL_FORMS}).pages_recognised, 0);
  }
  // The record's page has no logos, so its one image is not even extra; with the two logos of a real page it is the third.
  const small = await read(path.join(dir, 'image.pdf'), 'none', true), framed = await read(path.join(dir, 'logos_image.pdf'), 'none', true), logos = await read(path.join(dir, 'logos.pdf'), 'none', true);
  assert.equal(small.facts.pages[0].images, 1); assert.equal(pdfPageForms(small.facts, 1, {forms: ALL_FORMS}).pages_recognised, 0);
  assert.equal(framed.facts.pages[0].images, 3); assert.equal(pdfPageForms(framed.facts, 1).pages_recognised, 0);
  assert.deepEqual(pdfPageForms(framed.facts, 1, {forms: ALL_FORMS}).recognised_pages, [{page: 1, forms: ['extra_image']}]);
  assert.equal(logos.facts.pages[0].images, 2); assert.equal(pdfPageForms(logos.facts, 1, {forms: ALL_FORMS}).pages_recognised, 0);
});

// Facts that cannot be read never refuse: PyMuPDF without get_drawings (as an older or changed release), an inspection
// call that raises, the 15 s budget spent: the text line is unchanged and the facts say not inspected.
test('B-HIST-053 DEFECT-DATAIN-14 | when inspection cannot run (a missing PyMuPDF call, an inspection error, the time budget) the text line is exactly as without --inspect and the facts say the pages were not inspected', {skip: !PY && 'no Python runtime'}, async () => {
  for (const k of ['white', 'pages']) {
    const plain = await read(path.join(dir, `${k}.pdf`), 'none');
    for (const [mode, reason] of [['no-drawings', 'inspection_error'], ['trace-error', 'inspection_error'], ['slow', 'time_budget']]) {
      const r = await read(path.join(dir, `${k}.pdf`), mode, true);
      assert.ok(r.ok, `${mode} ${r.stderr}`); assert.deepEqual(r.pages, plain.pages, mode);
      assert.deepEqual(r.facts, {inspected: false, reason}, mode);
      assert.deepEqual(pdfPageForms(r.facts, r.pages.length), {inspected: false, reason, pages_inspected: 0, pages_recognised: 0, form_counts: Object.fromEntries(PDF_PAGE_FORMS.map(x => [x, 0])), recognised_pages: []});
    }
  }
});

// ---- pdfPageForms, the pure decision ------------------------------------------------------------------------------------
const pageFacts = (over = {}) => fc.record({images: fc.integer({min: 0, max: 2}), largest_image_share: fc.double({min: 0, max: 0.0499, noNaN: true}), invisible_spans: fc.constant(0), white_spans: fc.constant(0), covered_spans: fc.constant(0), ...over});
const factsArb = (page = pageFacts()) => fc.array(page, {minLength: 1, maxLength: 200}).map(ps => ({inspected: true, reader: 'pymupdf', pages: ps.map((p, i) => ({page: i + 1, ...p}))}));
test('DEFECT-DATAIN-14 | guard: pdfPageForms recognises no page whose facts lie in the measured real range (at most two images, the larger under 5% of the page, no invisible, white or covered spans), with every form on', () => {
  fc.assert(fc.property(factsArb(), facts => {
    const out = pdfPageForms(facts, facts.pages.length, {forms: ALL_FORMS});
    assert.deepEqual([out.inspected, out.pages_inspected, out.pages_recognised], [true, facts.pages.length, 0]);
  }));
});
test('DEFECT-DATAIN-14 | TESTED | pdfPageForms recognises a page exactly when one switched-on form holds for it, counts each form, and never throws: unusable facts (missing, not inspected, wrong page count or numbering, a missing, negative or non-numeric field) give inspected false and nothing recognised', () => {
  const on = fc.subarray(ALL_FORMS);
  const any = pageFacts({images: fc.integer({min: 0, max: 5}), largest_image_share: fc.double({min: 0, max: 1, noNaN: true}), invisible_spans: fc.integer({min: 0, max: 3}), white_spans: fc.integer({min: 0, max: 3}), covered_spans: fc.integer({min: 0, max: 3})});
  fc.assert(fc.property(factsArb(any), on, (facts, forms) => {
    const out = pdfPageForms(facts, facts.pages.length, {forms}), holds = p => ({large_image: p.largest_image_share >= LARGE_IMAGE_SHARE, invisible_text: p.invisible_spans > 0, white_text: p.white_spans > 0, covered_text: p.covered_spans > 0, extra_image: p.images > 2});
    const want = facts.pages.map(p => ({page: p.page, forms: ALL_FORMS.filter(x => forms.includes(x) && holds(p)[x])})).filter(p => p.forms.length);
    assert.deepEqual(out.recognised_pages, want);
    assert.equal(out.pages_recognised, want.length);
    for (const x of forms) assert.equal(out.form_counts[x], want.filter(p => p.forms.includes(x)).length);
  }));
  // [facts, page count of the text result]; every pair is unusable. Recognising facts are used so a wrong verdict shows.
  const loud = factsArb(pageFacts({white_spans: fc.constant(1)}));
  const bad = fc.oneof(
    fc.tuple(fc.constantFrom(null, undefined, 'x', 7, {inspected: false}, {inspected: 'yes', pages: []}, {inspected: true}, {inspected: true, pages: 'x'}), fc.integer({min: 0, max: 200})),
    loud.map(f => [f, f.pages.length + 1]), loud.map(f => [f, f.pages.length - 1]), loud.map(f => [f, String(f.pages.length)]),
    loud.map(f => [{...f, pages: f.pages.map((p, i) => i ? p : {...p, page: 0})}, f.pages.length]),
    loud.map(f => [{...f, pages: f.pages.map((p, i) => i ? p : null)}, f.pages.length]),
    fc.tuple(loud, fc.constantFrom('images', 'largest_image_share', 'invisible_spans', 'white_spans', 'covered_spans'), fc.constantFrom(undefined, -1, '1', NaN, Infinity, null)).map(([f, k, v]) => [{...f, pages: f.pages.map((p, i) => i ? p : {...p, [k]: v})}, f.pages.length]));
  fc.assert(fc.property(bad, ([facts, n]) => {
    const out = pdfPageForms(facts, n, {forms: ALL_FORMS});
    assert.equal(out.inspected, false); assert.equal(out.pages_recognised, 0); assert.deepEqual(out.recognised_pages, []); assert.match(out.reason, /^[a-z_]+$/);
  }));
  for (const s of ['', 'PCNX_PDF_JSON=[]', 'PCNX_PDF_INSPECT={bad', null, 7]) assert.equal(readPdfInspection(s), null);
  assert.deepEqual(readPdfInspection('PCNX_PDF_JSON=[]\r\nPCNX_PDF_INSPECT={"inspected":false,"reason":"time_budget"}\r\n'), {inspected: false, reason: 'time_budget'});
});

// ---- verifyPrintout with inspection facts (printout()) ------------------------------------------------------------------
// The record's synthetic printout page is accepted on its text alone; with its inspection facts it is neither identity-
// nor date-verified, so printout() takes its existing review path (DOCUMENT_IDENTITY_REVIEW, original retained).
const V = {form: 'Progress Note Printout', start_date: '2026-07-08', end_date: '2026-07-08'}, ID = {patid: '999', name: 'ALPHA EXAMPLE'};
// The record's pages hide another patient's name written EXAMPLE,BETA (000998), which today's text checks do not read as a
// designation; the _plain variants hide harmless text. All are accepted on their text alone.
test('B-HIST-053 DEFECT-DATAIN-14 | a printout whose text alone is verified is not identity- or date-verified when a page is recognised (a large image; white, covered, invisible or transparent text), with count-only page_inspection; the control page, the small image and the pypdf fallback keep today\'s verdict', {skip: !PY && 'no Python runtime'}, async () => {
  for (const k of ['large_image', 'white_plain', 'covered_plain', 'invisible_plain', 'transparent_plain', 'white', 'covered', 'invisible', 'transparent', 'control', 'image']) {
    const r = await read(path.join(dir, `${k}.pdf`), 'none', true), plain = verifyPrintout(r.pages, V, ID);
    assert.deepEqual([plain.identity_ok, plain.dates_ok], [true, true], k);
    const inspection = pdfPageForms(r.facts, r.pages.length), v = verifyPrintout(r.pages, V, ID, {inspection}), seen = !['control', 'image'].includes(k);
    assert.deepEqual([v.identity_ok, v.dates_ok], seen ? [false, false] : [true, true], k);
    assert.deepEqual(v.page_inspection, inspection); assert.equal(v.page_inspection.pages_recognised, seen ? 1 : 0, k);
    const {page_inspection, identity_ok, dates_ok, ...rest} = v, {identity_ok: i0, dates_ok: d0, ...rest0} = plain;
    assert.deepEqual(rest, rest0, k);
    const fb = await read(path.join(dir, `${k}.pdf`), 'absent', true), u = verifyPrintout(fb.pages, V, ID, {inspection: pdfPageForms(fb.facts, fb.pages.length)});
    assert.deepEqual([u.identity_ok, u.dates_ok, u.page_inspection.inspected], [true, true, false], k);
  }
});
// Guard: for any printout pages and any inspection result that recognises no page (inspected or not), verifyPrintout's
// answer equals today's answer (the call without inspection) apart from the added page_inspection field.
const TEXTS = ['PROGRESS NOTE PRINTOUT', 'PATIENT MEDICATIONS PRINTOUT', 'Parameters Selected: Patient: EXAMPLE,ALPHA (000999), Date Range: 7/8/2026 - 7/8/2026', 'Parameters Selected: Patient: EXAMPLE,BETA (000998), Date Range: 7/8/2026 - 7/9/2026',
  'Provider: DIVINE HEALTHCARE SERVICES, INC.', 'Patient Name (PATID): EXAMPLE,ALPHA (000999)', 'Patient Name (PATID): EXAMPLE,BETA (000998)', 'Date of Service: 07/08/2026', 'Date of Service: 07/09/2026', 'Medication Review Date: 07/08/2026',
  'SMITH, JANE, LCSW (12345)', 'Phone: (555) 010-0199', 'City, ST 90805', 'Attended Relapse Prevention Group (2)', 'Sertraline 50 mg tab (AM)', 'Final - Electronically Signed: 07/08/2026; 09:00 AM Date/Time: SYNTHETIC'];
test('DEFECT-DATAIN-14 | guard: with inspection facts that recognise no page, verifyPrintout gives exactly today\'s answer plus page_inspection, for printouts that are and are not verified today', () => {
  const pagesArb = fc.array(fc.array(fc.constantFrom(...TEXTS), {minLength: 1, maxLength: 8}).map(ls => ls.join('\n')), {minLength: 1, maxLength: 4}).map(ts => ts.map((text, i) => ({page: i + 1, text})));
  const quiet = (n, kind) => kind === 'none' ? pdfPageForms(null, n) : kind === 'budget' ? pdfPageForms({inspected: false, reason: 'time_budget'}, n) : pdfPageForms({inspected: true, pages: Array.from({length: n}, (_, i) => ({page: i + 1, images: 2, largest_image_share: 0.04, invisible_spans: 0, white_spans: 0, covered_spans: 0}))}, n);
  let accepted = 0, total = 0;
  fc.assert(fc.property(pagesArb, fc.constantFrom('none', 'budget', 'clean'), fc.constantFrom(V, {...V, form: 'Patient Medications Printout'}), (pages, kind, v) => {
    const today = verifyPrintout(pages, v, ID), inspection = quiet(pages.length, kind), now = verifyPrintout(pages, v, ID, {inspection});
    total++; if (today.identity_ok && today.dates_ok) accepted++;
    assert.deepEqual(now, {...today, page_inspection: inspection});
  }), {examples: [[[{page: 1, text: TEXTS.slice(0, 1).concat(TEXTS[2], TEXTS[4], TEXTS[5], TEXTS[7]).join('\n')}], 'clean', V]]});
  assert.ok(accepted > 0, `${accepted} of ${total} verified today`);
});
