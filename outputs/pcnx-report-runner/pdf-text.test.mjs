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
import {catalogBrowser} from './catalog-browser.fixture.mjs';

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

test('both PDF backends admit covered report decorations and hold unproved paint',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-decoration-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import io,sys
from reportlab.pdfgen.canvas import Canvas
from pypdf import PdfWriter
from pypdf.generic import NameObject as N, DictionaryObject as D, DecodedStreamObject, ArrayObject, NumberObject

buf=io.BytesIO(); c=Canvas(buf)
def body():
 c.drawString(72,720,'PROGRESS NOTE PRINTOUT')
 c.drawString(72,688,'Synthetic clinical narrative.')
def box(y, gray):
 c.setFillGray(gray); c.rect(70,y,480,14,stroke=0,fill=1); c.setFillGray(0)
def link(width):
 c.linkURL('https://example.invalid/',(72,710,240,740),thickness=width)

body(); c.line(72,718,241,718); c.line(72,670,540,670); c.rect(70,650,472,95); c.showPage()
box(716,.9); box(684,1); body(); c.showPage()
c.setFillGray(1); c.rect(0,0,*c._pagesize,stroke=0,fill=1); c.setFillGray(0); body(); c.showPage()
body(); link(0); c.showPage()
body(); box(716,1); c.showPage()
body(); c.line(72,688,540,688); c.showPage()
body(); path=c.beginPath(); path.moveTo(72,650); path.curveTo(72,635,73,620,100,650); c.drawPath(path); c.showPage()
body(); c.rect(72,650,6,9); c.showPage()
body(); link(1); c.showPage()
body(); c.line(72,670,540,670); c.line(72,668,540,668); c.showPage()
body(); c.setFillAlpha(0); c.drawString(72,650,'Hidden synthetic row'); c.showPage()
body(); c.setFillGray(1); c.drawString(72,650,'White synthetic row'); c.showPage()
body(); link(0); c.showPage()
body(); c.showPage(); c.save(); buf.seek(0)

w=PdfWriter(clone_from=buf)
appearance=DecodedStreamObject()
appearance.set_data(b'0 0 0 rg 0 0 20 20 re f')
appearance.update({N('/Subtype'):N('/Form'), N('/BBox'):ArrayObject([NumberObject(i) for i in (0,0,20,20)])})
ref=w._add_object(appearance)
w.pages[-2].annotations[0].get_object()[N('/AP')]=D({N('/N'):ref})
appearance[N('/Group')]=D({N('/S'):N('/Transparency'),N('/CS'):N('/DeviceGray')})
masked=w.pages[-1]
masked['/Resources'][N('/ExtGState')]=D({N('/Mask'):D({N('/SMask'):D({N('/S'):N('/Luminosity'),N('/G'):ref})})})
part=DecodedStreamObject(); part.set_data(b'q /Mask gs '+masked.get_contents().get_data()+b' Q')
masked.replace_contents(part)
w.write(sys.argv[1])`,file],opts);
 const expected=[...Array(4).fill('text'),...Array(10).fill('uninspectable')];
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
});

test('both PDF backends prove translated complete grids and standard text beside styled rules',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-grid-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import sys
from reportlab.pdfgen.canvas import Canvas
c=Canvas(sys.argv[1])
def grid(variant):
 c.saveState(); c.translate(90,700)
 c.setLineWidth(.5); c.setLineCap(1); c.setLineJoin(1)
 def shade():
  c.setFillGray(.9); c.rect(0,40,140,-20,stroke=0,fill=1); c.setFillGray(0)
 if variant == 'shaded': shade()
 for y in (0,20,40): c.line(0,y,140,y)
 for x in (0,70,140):
  if variant.startswith('row-only'): continue
  if variant == 'open' and x == 140 or variant in ('ruled','ruled-empty') and x == 70: continue
  c.line(x,0,x,40)
 for x,y,label in [(6,25,'Program'),(77,25,'Outpatient'),(6,5,'Location'),(77,5,'Office')]:
  if variant == 'empty' and label == 'Office': continue
  if variant == 'ruled-empty' and y == 5: continue
  if variant == 'row-only-unmatched' and label == 'Office': x += 4
  if variant == 'row-only-overlap' and label == 'Office': y = 20
  c.drawString(69 if variant == 'overlap' and label == 'Office' else x,y,label)
 if variant == 'overpaint': shade()
 c.restoreState(); c.showPage()
for variant in ('complete','open','empty','overlap','ruled','ruled-empty','shaded','overpaint','row-only','row-only-unmatched','row-only-overlap'): grid(variant)
c.setFont('Helvetica-Bold',12); c.drawString(72,720,'SYNTHETIC TITLE')
c.setFont('Times-Roman',12); c.drawString(72,704,'Narrative for Jos\\u00e9.')
c.setLineWidth(2); c.setStrokeColorRGB(0,0,1); c.line(36,690,550,690); c.showPage()
c.drawString(72,720,'Synthetic narrative.'); c.line(65,689,65,751); c.showPage()
c.save()`,file],opts);
 const expected=['text','uninspectable','uninspectable','uninspectable','text','uninspectable','text','uninspectable',
  'text','uninspectable','uninspectable','text','uninspectable'];
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
});

test('both PDF backends prove detached rules and use the stroke width at paint time',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-margins-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import sys
from reportlab.pdfgen.canvas import Canvas
c=Canvas(sys.argv[1])
def body(font='Helvetica'):
 c.setFont(font,10)
 c.drawString(54,720,'SYNTHETIC REPORT')
 c.drawString(54,702,'Date of Service: 07/08/2026')
def stroke(commands):
 c._code.append(commands)
 c.showPage()
body('Times-Roman'); stroke('54 712 m 550 712 l .5 w S')
body(); stroke('54 712 m 550 712 l 2 w S')
body(); stroke('54 708 m 550 708 l 2 w S')
body(); stroke('40 680 m 40 740 l .5 w S')
body(); stroke('40 680 m 40 740 l .5 w S 35 680 m 35 740 l S')
body(); stroke('40 690 m 40 707 l .5 w S')
body(); stroke('54 60 m 550 60 l .5 w S')
body(); stroke('54 450 m 550 450 l .5 w S')
body(); stroke('40 680 510 60 re .5 w h S')
c.save()`,file],opts);
 const expected=['text','text','uninspectable','text','uninspectable','uninspectable','text','uninspectable','text'];
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
});

test('both PDF backends prove a blank body cell and an anchored dash with full ink clearance',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-blank-cell-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import sys
from reportlab.pdfgen.canvas import Canvas
c=Canvas(sys.argv[1])
for blank in ({(1,0)}, {(1,2)}, {(0,0),(1,0)}):
 c.saveState(); c.translate(90,650); c.setFont('Courier',10); c.setLineWidth(.5)
 for y in range(0,61,20): c.line(0,y,140,y)
 for x in (0,70,140): c.line(x,0,x,60)
 for row,names in enumerate((('Location','Office'),('Program','Outpatient'),('Field','Value'))):
  for col,label in enumerate(names):
   if (col,row) not in blank: c.drawString(col*70+6,row*20+5,label)
 c.restoreState(); c.showPage()
for y,pattern in ((712,[3,2]),(706,[3,2]),(712,[3,2,4,2]),(60,[3,2])):
 c.setFillGray(.33); c.setFont('Helvetica-BoldOblique',10); c.drawString(54,720,'SYNTHETIC REPORT')
 c.setFont('Times-Bold',10); c.drawString(54,702,'Date of Service: 07/08/2026')
 c.setDash(pattern); c.setLineWidth(.5); c.line(54,y,550,y); c.showPage()
for color,pattern,shade in [((.4,.4,.4),[1,2],False),((0,0,.5),[4,2,1,2],False),
                            ((.4,.4,.4),[1,2],True),((.6,.6,.6),[1,2],False),
                            ((0,0,.5),[1,1],False)]:
 if shade:
  c.setFillGray(.86); c.rect(0,0,*c._pagesize,stroke=0,fill=1)
 c.setFillColorRGB(*color); c.setFont('Helvetica',10); c.drawString(54,720,'SYNTHETIC REPORT')
 c.setDash(pattern); c.setLineWidth(.5); c.line(54,712,550,712); c.showPage()
for y in (712,680,703):
 c.setFont('Helvetica',10); c.drawString(54,720,'SYNTHETIC REPORT'); c.drawString(54,702,'Example detail')
 c.setDash([3,2]); c.setLineWidth(.5); c.line(54,y,550,y); c.line(54,60,550,60); c.showPage()
c.save()`,file],opts);
 const expected=['text','uninspectable','uninspectable','text','uninspectable','uninspectable','uninspectable',
  'text','text','uninspectable','uninspectable','uninspectable','text','uninspectable','uninspectable'];
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
});

test('both PDF backends verify standard-font accents and nearby rules',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-standard-font-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import sys
from reportlab.pdfgen.canvas import Canvas
c=Canvas(sys.argv[1])
for font in ('Times-Italic','Times-BoldItalic','Times-Bold','Courier','Courier-Bold','Courier-Oblique','Courier-BoldOblique','Helvetica-Oblique','Helvetica-BoldOblique'):
 c.setFont(font,10); c.drawString(54,720,'Synthetic title'); c.drawString(54,700,'Narrative for Jos\\u00e9.')
 c.setLineWidth(.5); c.line(54,712,558,712); c.showPage()
for y in (712,709):
 c.setFont('Helvetica',12); c.drawString(54,720,'SYNTHETIC TITLE'); c.drawString(54,702,'[Parameters] (synthetic)')
 c.setLineWidth(.5); c.line(54,y,558,y); c.showPage()
c.setFont('Times-Italic',10); c.drawString(54,720,'Synthetic title'); c.drawString(54,702,'\\u00c9pisode for Jos\\u00e9.')
c.setLineWidth(.5); c.line(54,710,558,710); c.showPage()
c.save()`,file],opts);
 const expected=[...Array(10).fill('text'),'uninspectable','uninspectable'];
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
});

test('both PDF backends prove wrapped and partially empty row-ruled tables',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-wrapped-table-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf');
 await run(py,['-c',`import sys
from reportlab.pdfgen.canvas import Canvas
c=Canvas(sys.argv[1])
for variant in ('clear','overlap','two-empty'):
 c.setFont('Helvetica',10)
 c.drawString(78,668,'Field'); c.drawString(240,668,'Value')
 c.drawString(78,644,'Comment')
 if variant != 'two-empty':
  text=c.beginText(240,650)
  text.setLeading(12)
  text.setFillGray(0)
  text.textLines(['Synthetic note', 'continued here'])
  c.drawText(text)
 c.drawString(78,620,'Location'); c.drawString(240,620,'Office')
 c.drawString(78,602,'Duration')
 for y in (594,612,638 if variant=='overlap' else 630,660,678):
  c.setLineWidth(1 if y==660 else .5); c.line(72,y,480,y)
 c.setLineWidth(.5); c.line(72,660,480,660)
 c.showPage()
for drift in (0,6):
 c.setFont('Helvetica',10)
 for i,(item,value) in enumerate([('Service','Minutes'),('Individual','60'),('Group','90'),('Case Management','15')]):
  c.drawString(78,668-i*18,item)
  c.drawRightString(474-(drift if i==2 else 0),668-i*18,value)
 c.setLineWidth(.5)
 for y in (606,624,642,660,678): c.line(72,y,480,y)
 c.showPage()
c.save()`,file],opts);
 const expected=['text','uninspectable','uninspectable','text','uninspectable'];
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
});

test('both PDF backends verify matching ReportLab TrueType subsets beside a clear rule',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-embedded-arial-'));
 t.after(()=>clean(dir));
 const file=path.join(dir,'synthetic.pdf'),mismatch=path.join(dir,'mismatched-map.pdf');
 const generated=await run(py,['-c',`import json,os,sys
from pathlib import Path
import reportlab
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas
fonts=Path(os.environ['SystemRoot'])/'Fonts'
pdfmetrics.registerFont(TTFont('ArialSynthetic',str(fonts/'arial.ttf')))
pdfmetrics.registerFont(TTFont('VeraSynthetic',str(Path(reportlab.__file__).parent/'fonts'/'Vera.ttf')))
cases=[('ArialSynthetic',712,'Narrative for Jos\\u00e9 N\\u00fa\\u00f1ez.','text'),
       ('ArialSynthetic',702,'Narrative for Jos\\u00e9 N\\u00fa\\u00f1ez.','uninspectable'),
       ('VeraSynthetic',712,'Synthetic note body.','uninspectable'),
       ('ArialSynthetic',712,'\\u201cSynthetic\\u201d \\u2013 note \\u2022 detail','text')]
for face,filename in (('ArialBoldSynthetic','arialbd.ttf'),('TimesSynthetic','times.ttf'),('CalibriSynthetic','calibri.ttf'),
                      ('SegoeSynthetic','segoeui.ttf'),('VerdanaSynthetic','verdana.ttf'),('TahomaSynthetic','tahoma.ttf'),
                      ('ArialItalicSynthetic','ariali.ttf'),('GeorgiaSynthetic','georgia.ttf'),
                      ('CalibriBoldSynthetic','calibrib.ttf'),('TimesBoldSynthetic','timesbd.ttf')):
 if (fonts/filename).is_file():
  pdfmetrics.registerFont(TTFont(face,str(fonts/filename)))
  cases.append((face,712,'Synthetic note body.','text'))
c=Canvas(sys.argv[1],pageCompression=1)
for font,y,body,_ in cases:
 c.setFont(font,10); c.drawString(54,720,'SYNTHETIC TITLE')
 if font=='ArialBoldSynthetic': c.setFont('ArialSynthetic',10)
 c.drawString(54,702,body)
 c.setLineWidth(.5); c.line(54,y,558,y); c.showPage()
c.save()
with PdfWriter() as w:
 w.append(sys.argv[1],pages=[0])
 font=w.pages[0]['/Resources']['/Font']['/F2+0']
 cmap=font['/ToUnicode'].get_data()
 altered=cmap.replace(b'<01> <00E9>', b'<01> <00EA>')
 assert altered!=cmap
 stream=DecodedStreamObject(); stream.set_data(altered)
 font[NameObject('/ToUnicode')]=w._add_object(stream)
 w.write(sys.argv[2])
print(json.dumps([v for *_,v in cases]))`,file,mismatch],opts);
 const expected=JSON.parse(generated.stdout);
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(primary.map(p=>p.coverage),expected);
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
 const bad=JSON.parse((await run(pdfPython(),[script,mismatch,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(bad.map(p=>p.coverage),['uninspectable']);
 assert.deepEqual((await read(mismatch,'--inspect')).map(p=>p.coverage),['uninspectable']);
});

test('both PDF backends prove Chrome underlines with skip-ink clearance',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-chrome-underline-'));
 t.after(()=>clean(dir));
 const browser=await catalogBrowser();
 t.after(()=>browser.close());
 const page=await browser.newPage(),file=path.join(dir,'synthetic.pdf');
 await page.route('**/*',route=>route.abort());
 for(const [font,extra,expected] of [
  ['Arial','',['text','text']],
  ['Arial','text-decoration-skip-ink:none',['text','uninspectable']],
  ['Courier New','',['uninspectable','uninspectable']]
 ]){
  await page.setContent(`<style>@page{size:letter;margin:.6in}body{font:12px "${font}";color:#000}
   p{margin:0 0 11px}section+section{break-before:page}.title{text-decoration:underline;${extra}}</style>
   <section><p class="title">PROGRESS NOTE PRINTOUT</p><p>First synthetic entry.</p></section>
   <section><p class="title">ALPHA EXAMPLE (000123)</p><p>Date of Service: 07/09/2026</p></section>`);
  await page.pdf({path:file,preferCSSPageSize:true,printBackground:true});
  const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
  assert.deepEqual(primary.map(p=>p.coverage),expected);
  assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),expected);
 }
 const content='<div>SYNTHETIC TITLE</div><div>Patient name (PATID): EXAMPLE, ALPHA (000123)</div><div>Synthetic note body.</div>';
 const grid=value=>`<table><tr><td>Field</td><td>Value</td></tr><tr><td>Location</td><td>${value}</td></tr></table>`;
 const larger='<table>'+[['Dose','Amount','Route'],['Medicine A','50 mg','PO'],['Medicine B','75 mg','PO'],['Medicine C','90 mg','PO']]
  .map(row=>'<tr>'+row.map(cell=>`<td>${cell}</td>`).join('')+'</tr>').join('')+'</table>';
 const variants=[
  ['rule','<hr>','text'],
  ['grid',grid('Office'),'text'],
  ['underline','','text'],
  ['band','','text'],
  ['crossing','<hr>','uninspectable'],
  ['grid',grid(''),'uninspectable'],
  ['checkbox','<input type="checkbox" checked>','uninspectable']
 ];
 const margin={top:'.75in',bottom:'.75in',left:'.75in',right:'.75in'};
 const render=async cases=>{
  await page.setContent(`<style>body{font:11pt Arial;margin:0}section{page-break-after:always;white-space:nowrap}
  td{border:1px solid #000;padding:2px 6px}table{border-collapse:collapse;margin-top:8px}
  .underline div:nth-child(-n+2){text-decoration:underline}.band div:first-child{background:#eee}
   .crossing hr{margin-top:-12px}.shade tr:first-child td,.misplaced-shade tr:nth-child(2) td{background:#ddd}
   .bold-rule div:first-child{font-weight:bold}</style>
   ${cases.map(([name,extra])=>`<section class="${name}">${content}${extra}</section>`).join('')}`);
  await page.pdf({path:file,format:'Letter',margin,printBackground:true});
 };
 await render(variants);
 const expected=variants.map(c=>c[2]);
 const primary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 for(const pages of [primary,await read(file,'--inspect')]){
  assert.deepEqual(pages.map(p=>p.coverage),expected);
  assert.match(pages[1].text,/\bLocation\s+Office\b/);
 }
 const changed=fallback.replace('sys.argv=sys.argv[1:];',`
from pypdf import PageObject
extract = PageObject.extract_text
def split_cell(self,*args,**kwargs):
 return extract(self,*args,**kwargs).replace('Location','Loc ation')
PageObject.extract_text = split_cell
sys.argv=sys.argv[1:]
`);
 const mismatched=JSON.parse((await run(py,['-c',changed,script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.match(mismatched[1].text,/Loc ation/);
 assert.deepEqual(mismatched.map(p=>p.coverage),expected.map((v,i)=>i===1?'uninspectable':v));
 const decorated=[
  ['rule-grid','<hr>'+grid('Office'),'text'],
  ['large',larger,'text'],
  ['shade',larger,'text'],
  ['misplaced-shade',larger,'uninspectable'],
  ['bold-rule','<hr>','text']
 ];
 // Keep generated page origins within the bounded Chrome coordinates.
 await render(decorated);
 const decoratedPrimary=JSON.parse((await run(pdfPython(),[script,file,'--inspect'],opts)).stdout.trim().slice('PCNX_PDF_JSON='.length));
 assert.deepEqual(decoratedPrimary.map(p=>p.coverage),decorated.map(c=>c[2]));
 assert.deepEqual((await read(file,'--inspect')).map(p=>p.coverage),decorated.map(c=>c[2]));
});
