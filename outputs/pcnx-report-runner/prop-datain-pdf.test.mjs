// Datain bug properties for pdf_text.py (the per-page printout text reader). Starts Python: run through the limiter.
// Python: PCNX_PDF_PYTHON, else the DivineTools runtime (PyMuPDF and pypdf); skipped when neither exists. Invented text only.
// The domains are small and enumerated (each case is one Python process), not random.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const run = promisify(execFile);
const PY = [process.env.PCNX_PDF_PYTHON, path.join(process.env.USERPROFILE ?? '', 'DivineTools', 'runtime', 'python', 'python.exe')].find(p => p && existsSync(p));
const SCRIPT = fileURLToPath(new URL('./pdf_text.py', import.meta.url));
const opts = {windowsHide: true, timeout: 120000, maxBuffer: 1 << 24};
let dir;
// Synthetic printouts. Labels: visible black text the identity/date checks read. Kinds of paint that can carry text outside
// the text layer (or text that is in the layer but not visible): an image of text, white text, text under a filled box,
// invisible text (render mode 3). Control: black text with an underline rule.
const make = `import sys, pymupdf
out, kind = sys.argv[1], sys.argv[2]
d = pymupdf.open(); p = d.new_page()
p.insert_text((72, 72), "Patient Name (PATID): EXAMPLE,ALPHA (000999)")
p.insert_text((72, 90), "Date of Service: 07/08/2026 \\u00e9")
if kind == "image":
    src = pymupdf.open(); q = src.new_page(width=300, height=40); q.insert_text((5, 25), "EXAMPLE,BETA (000998)", fontsize=14)
    p.insert_image(pymupdf.Rect(72, 120, 372, 160), pixmap=q.get_pixmap(dpi=150))
elif kind == "white":
    p.insert_text((72, 130), "EXAMPLE,BETA (000998)", color=(1, 1, 1))
elif kind == "covered":
    p.insert_text((72, 130), "EXAMPLE,BETA (000998)"); p.draw_rect(pymupdf.Rect(70, 115, 300, 135), color=(0, 0, 0), fill=(0, 0, 0))
elif kind == "invisible":
    p.insert_text((72, 130), "EXAMPLE,BETA (000998)", render_mode=3)
elif kind == "control":
    p.draw_line((72, 95), (300, 95))
elif kind == "pages":
    for i in range(2, 4):
        r = d.new_page(); r.insert_text((72, 72), f"Continuation page {i} \\u00e9 000999")
d.save(out)`;
// Runs pdf_text.py, optionally with the import of PyMuPDF made to fail in a given way (as on a host without it, or broken).
const runner = `import sys, runpy, importlib.abc
mode = sys.argv[1]
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self, n, *a):
        if n != 'pymupdf' or mode == 'none': return None
        if mode == 'absent': raise ModuleNotFoundError("No module named 'pymupdf'", name='pymupdf')
        if mode == 'missing-dependency': raise ModuleNotFoundError("No module named 'mupdf_native'", name='mupdf_native')
        if mode == 'nameless': raise ModuleNotFoundError("No module named ?")
        if mode == 'dll': raise ImportError("DLL load failed while importing _mupdf")
        if mode == 'attribute': raise AttributeError("module has no attribute TOOLS")
sys.meta_path.insert(0, Block())
sys.argv = sys.argv[2:]
runpy.run_path(sys.argv[0], run_name='__main__')`;
const read = async (file, mode) => {
  try { const {stdout} = await run(PY, ['-I', '-c', runner, mode, SCRIPT, file], opts); const line = stdout.split(/\r?\n/).find(l => l.startsWith('PCNX_PDF_JSON=')); return {ok: true, pages: line && JSON.parse(line.slice(14))}; }
  catch (e) { return {ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? ''}; }
};
const KINDS = ['image', 'white', 'covered', 'invisible', 'control', 'pages'];
before(async () => {
  if (!PY) return;
  dir = await mkdtemp(path.join(tmpdir(), 'prop-datain-pdf-'));
  for (const k of KINDS) await run(PY, ['-I', '-c', make, path.join(dir, `${k}.pdf`), k], opts);
});
after(async () => { if (dir) await rm(dir, {recursive: true, force: true}); });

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

// ---- B-HIST-053 (open) --------------------------------------------------------------------------------------------------
test('B-HIST-053 | OPEN DEFECT | for every printout page whose paint can show text that is not in its text layer, or whose text layer holds text that is not visible (an image of text, white text, text under a filled box, invisible text), the reader does not report the page as fully inspected (it marks it uninspectable or refuses), with either reader', {skip: !PY && 'no Python runtime', todo: 'DEFECT-DATAIN-14'}, async () => {
  for (const mode of ['none', 'absent']) for (const k of ['image', 'white', 'covered', 'invisible']) {
    const r = await read(path.join(dir, `${k}.pdf`), mode);
    if (r.ok) assert.ok(r.pages.every(p => p.inspectable === false), `${mode} ${k}: page reported as plain text ${JSON.stringify(r.pages)}`);
  }
});
test('DEFECT-DATAIN-14 pin | today an image of another patient\'s name is invisible to the reader, and white or covered text naming another patient is returned as ordinary page text; the control page reads the same way', {skip: !PY && 'no Python runtime'}, async () => {
  for (const mode of ['none', 'absent']) {
    const image = await read(path.join(dir, 'image.pdf'), mode);
    assert.ok(image.ok); assert.deepEqual(Object.keys(image.pages[0]).sort(), ['page', 'text']); assert.doesNotMatch(image.pages[0].text, /BETA/);
    for (const k of ['white', 'covered']) { const r = await read(path.join(dir, `${k}.pdf`), mode); assert.ok(r.ok); assert.match(r.pages[0].text, /EXAMPLE,BETA \(000998\)/, `${mode} ${k}`); }
    const control = await read(path.join(dir, 'control.pdf'), mode);
    assert.ok(control.ok); assert.deepEqual(Object.keys(control.pages[0]).sort(), ['page', 'text']);
  }
});
