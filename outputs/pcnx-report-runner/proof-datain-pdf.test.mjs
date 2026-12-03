// Datain invariants for pdf_text.py (the bundled per-page PDF text reader). Starts Python: run through the limiter.
// Python: PCNX_PDF_PYTHON, else the DivineTools runtime; the test is skipped when neither exists. Invented text only.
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
let dir;
const make = `import sys, pymupdf
out, n = sys.argv[1], int(sys.argv[2])
d = pymupdf.open()
for i in range(n):
    p = d.new_page()
    if i < 3: p.insert_text((72, 72), f"Synthetic page {i + 1} \\u00e9 000999")
d.save(out)`;
// The pypdf fallback is reached exactly as on a machine without PyMuPDF: the import raises ModuleNotFoundError named pymupdf.
const viaPypdf = `import sys, runpy
sys.modules['pymupdf'] = None
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')`;
const read = async (file, reader) => {
  const args = reader === 'pymupdf' ? ['-I', SCRIPT, file] : ['-I', '-c', viaPypdf, SCRIPT, file];
  try { const {stdout} = await run(PY, args, {windowsHide: true, timeout: 120000, maxBuffer: 1 << 26}); return {ok: true, stdout}; }
  catch (e) { return {ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? ''}; }
};

before(async () => {
  if (!PY) return;
  dir = await mkdtemp(path.join(tmpdir(), 'proof-datain-pdf-'));
  for (const n of [1, 3, 200, 201]) await run(PY, ['-I', '-c', make, path.join(dir, `p${n}.pdf`), String(n)], {windowsHide: true, timeout: 120000});
});
after(async () => { if (dir) await rm(dir, {recursive: true, force: true}); });

// Argument (pdf_text.py:1-13): both readers expose a page sequence d; len(d) > 200 raises before any output line is printed;
// otherwise exactly one line 'PCNX_PDF_JSON=' + json.dumps(..., ensure_ascii=True) lists {page: i+1, text} for i over d in order.
// So the output is ASCII, pages are numbered 1..n without gaps, n is the page count, and an over-limit file yields no result.
// Cross-check: both readers on 1, 3, 200 and 201 pages.
test('INV-DATAIN-90 | PROVED-BY-ARGUMENT | the PDF reader returns one ASCII result line with pages numbered 1..n for at most 200 pages, and no result at all above 200, with either reader', {skip: !PY && 'no Python runtime'}, async () => {
  for (const reader of ['pymupdf', 'pypdf']) for (const n of [1, 3, 200, 201]) {
    const r = await read(path.join(dir, `p${n}.pdf`), reader), lines = r.stdout.split(/\r?\n/).filter(l => l.startsWith('PCNX_PDF_JSON='));
    if (n > 200) { assert.equal(r.ok, false, `${reader} ${n}`); assert.equal(lines.length, 0); assert.match(r.stderr, /200-page limit/); continue; }
    assert.ok(r.ok, `${reader} ${n}: ${r.stderr}`); assert.equal(lines.length, 1);
    assert.match(lines[0], /^[\x20-\x7e]*$/);
    const pages = JSON.parse(lines[0].slice('PCNX_PDF_JSON='.length));
    assert.deepEqual(pages.map(p => p.page), Array.from({length: n}, (_, i) => i + 1));
    for (const [i, p] of pages.slice(0, 3).entries()) assert.match(p.text, new RegExp(`Synthetic page ${i + 1} é 000999`));
  }
});

test('INV-DATAIN-91 | PROVED-BY-ARGUMENT | an unreadable or missing PDF never yields a result line', {skip: !PY && 'no Python runtime'}, async () => {
  // Argument: any exception propagates (no except clause around open/read), so the print on the last line is never reached.
  for (const reader of ['pymupdf', 'pypdf']) for (const f of [path.join(dir, 'missing.pdf'), SCRIPT]) {
    const r = await read(f, reader);
    assert.equal(r.ok, false); assert.doesNotMatch(r.stdout, /PCNX_PDF_JSON=/);
  }
});
