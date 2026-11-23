import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {verifyPrintout} from './document-printout.mjs';
import {pdfPython} from './document-pdf.mjs';

const run=promisify(execFile),script=fileURLToPath(new URL('./pdf_text.py',import.meta.url));
const py=process.env.PCNX_PYTHON||path.join(os.homedir(),'.cache','codex-runtimes','codex-primary-runtime','dependencies','python','python.exe');
// Force the dependency-loss path even on hosts with PyMuPDF installed.
const fallback="import sys,runpy,importlib.abc\nclass Block(importlib.abc.MetaPathFinder):\n def find_spec(self,n,*a):\n  if n=='pymupdf': raise ModuleNotFoundError(\"No module named 'pymupdf'\",name=n)\nsys.meta_path.insert(0,Block());sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')";
const opts={windowsHide:true,timeout:30000,maxBuffer:1024*1024};
const read=async (file,...args)=>JSON.parse((await run(py,['-c',fallback,script,file,...args],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
const clean=dir=>{assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.match(path.basename(dir),/^pcnx-pdf-/);return rm(dir,{recursive:true,force:true});};

test('bundled pypdf fallback preserves page order and clinical acceptance labels',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-text-'));t.after(()=>clean(dir));const file=path.join(dir,'synthetic.pdf');
 const text='PROGRESS NOTE PRINTOUT\nParameters Selected: Patient: EXAMPLE,ALPHA (123), Date Range: 7/8/2026 - 7/8/2026\nProvider: DIVINE HEALTHCARE SERVICES, INC.\nPatient Name (PATID): EXAMPLE,ALPHA (123)\nDate of Service: 07/08/2026\nFinal - Electronically Signed: 07/08/2026; 09:00 AM Date/Time: SYNTHETIC';
 await run(py,['-c',"import sys\nfrom reportlab.pdfgen.canvas import Canvas\nc=Canvas(sys.argv[1]);y=800\nfor s in sys.argv[2].splitlines(): c.drawString(20,y,s);y-=15\nc.showPage();c.drawString(20,800,'Continuation: RBH discharge No');c.save()",file,text],opts);
 const pages=await read(file);assert.deepEqual(pages.map(p=>p.page),[1,2]);assert.match(pages[1].text,/RBH discharge No/);assert.match(pages[0].text,/Final - Electronically Signed/);
 const v={form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-08'},id={patid:'123',name:'ALPHA EXAMPLE'},check=verifyPrintout(pages,v,id);
 assert.equal(check.identity_ok,true);assert.equal(check.dates_ok,true);
 const primary=JSON.parse((await run(pdfPython(),[script,file],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.page),[1,2]);assert.match(primary[1].text,/RBH discharge No/);
 assert.equal(verifyPrintout(primary,v,id).identity_ok,true);assert.equal(verifyPrintout(primary,v,id).dates_ok,true);
 assert.equal(verifyPrintout(pages,v,{...id,patid:'124'}).identity_ok,false);
 assert.equal(verifyPrintout(pages,{...v,end_date:'2026-07-09'},id).dates_ok,false);
});

test('fallback retains the 200-page limit and rejects invalid PDF input',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-limit-'));t.after(()=>clean(dir));const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',"import sys\nfrom pypdf import PdfWriter\nw=PdfWriter()\nfor _ in range(201): w.add_blank_page(width=72,height=72)\nw.write(sys.argv[1])",file],opts);
 await assert.rejects(read(file),e=>/200-page limit/.test(e.stderr)&&!e.stdout.includes('PCNX_PDF_JSON='));
 await writeFile(file,'Not a PDF');await assert.rejects(read(file),e=>!e.stdout.includes('PCNX_PDF_JSON='));
});

test('printout inspection distinguishes text, blank pages and unreadable markings',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-coverage-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import sys
from PIL import Image
from reportlab.pdfgen.canvas import Canvas
c = Canvas(sys.argv[1])
image = Image.new('RGB', (20, 20), (1, 2, 3))
c.drawString(20, 800, 'Narrative continuation.')
c.showPage()
c.showPage()
c.rect(20, 700, 120, 20, fill=1)
c.showPage()
c.drawInlineImage(image, 20, 700)
c.showPage()
c.beginForm('scan')
c.drawInlineImage(image, 20, 700)
c.endForm()
c.drawString(20, 800, 'Page 5 of 5')
c.doForm('scan')
c.showPage()
c.beginForm('marks')
c.line(20, 700, 40, 700)
c.endForm()
c.drawString(20, 800, 'Page 6 of 6')
c.doForm('marks')
c.showPage()
c.save()`,file],opts);
 const expected=['text','blank','uninspectable','uninspectable','uninspectable','uninspectable'];
 const fallbackPages=await read(file,'--inspect');
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(fallbackPages.map(p=>p.coverage),expected);
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.match(fallbackPages[4].text,/Page 5 of 5/);
 assert.match(fallbackPages[5].text,/Page 6 of 6/);
});

test('a broken PyMuPDF dependency is not silently treated as an absent PyMuPDF package',async()=>{
 const broken=fallback.replace("name=n)","name='broken_native_dependency')");
 await assert.rejects(run(py,['-c',broken,script,'unused.pdf'],opts),e=>/ModuleNotFoundError/.test(e.stderr)&&!e.stdout.includes('PCNX_PDF_JSON='));
});
