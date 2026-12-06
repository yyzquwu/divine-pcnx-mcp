import json,sys
# Dec 5 2026. The document readers (document-printout.mjs, document-pdf.mjs) pass --inspect; billing passes the file alone.
# Called with the file alone, everything here behaves exactly as before: the same output, limit, errors and exit status.
inspecting=sys.argv[2:]==['--inspect']
if inspecting:
 # FINDING-PDF-01: with --inspect a failure also prints one line saying what happened, numbers and a class name only (never
 # text or a path): the page limit with the page count, or the class of the error. Exit status and stderr are as before.
 def failed(t,e,tb,hook=sys.excepthook):
  try: print('PCNX_PDF_ERROR='+json.dumps(getattr(e,'pcnx_pdf_error',None) or {'reason':'reader_error','error':t.__name__[:80]},ensure_ascii=True),flush=True)
  finally: hook(t,e,tb)
 sys.excepthook=failed
try:
 import pymupdf as f
except ModuleNotFoundError as e:
 if e.name != 'pymupdf': raise
 from pypdf import PdfReader
 d = PdfReader(sys.argv[1]).pages
 read = lambda p: p.extract_text() or ''
 f = None
else:
 f.TOOLS.mupdf_display_errors(False);f.TOOLS.mupdf_display_warnings(False)
 d,read = f.open(sys.argv[1]),lambda p: p.get_text()
# FINDING-PDF-02: the document readers (--inspect) read up to 1,500 pages (PRINTOUT_PAGE_LIMIT in pdf-inspection.mjs); billing
# (the file alone) keeps 200. The longest real printout has 825 pages. 1,500 pages heavier than real ones are read and fully
# inspected in about 11 s with 7.9 MB of output (callers allow 30 s and 24 MiB; the inspection budget below is 15 s); at
# 2,000 the inspection reached its budget. document-pdf.mjs keeps its own 200-page limit for embedded previews.
limit=1500 if inspecting else 200
if len(d)>limit:
 e=ValueError(f'Printout exceeds {limit}-page limit');e.pcnx_pdf_error={'reason':'page_limit','pages':len(d),'limit':limit}
 raise e
print('PCNX_PDF_JSON='+json.dumps([{'page':i+1,'text':read(p)} for i,p in enumerate(d)],ensure_ascii=True))
# DEFECT-DATAIN-14. Opt-in, passed only by the document readers (document-printout.mjs, document-pdf.mjs; billing passes the
# file alone and gets the line above only, unchanged): one more line of per-page counts about paint the text layer above
# does not show faithfully. Numbers only, never text. pdf-inspection.mjs (pdfPageForms) decides what the counts mean.
# Facts that cannot be read (pypdf fallback, a PyMuPDF without a call used here, any error, the time budget) are reported
# as not inspected; nothing is refused here.
if sys.argv[2:]==['--inspect']:
 def inspect():
  import time
  if f is None: return {'inspected':False,'reason':'reader_without_inspection'}
  stop=time.monotonic()+15
  def ov(a,b):
   x=f.Rect(a)&f.Rect(b)
   return 0.0 if x.is_empty or not x.is_valid else x.width*x.height
  white=lambda c:(len(c)==1 and c[0]>=0.95) or (len(c)==3 and min(c)>=0.95) or (len(c)==4 and max(c)<=0.05)
  lum=lambda c:c[0] if len(c)==1 else 0.299*c[0]+0.587*c[1]+0.114*c[2] if len(c)==3 else (1-min(1,c[0]+c[3]))*0.299+(1-min(1,c[1]+c[3]))*0.587+(1-min(1,c[2]+c[3]))*0.114
  out=[]
  for i,p in enumerate(d):
   if time.monotonic()>stop: return {'inspected':False,'reason':'time_budget'}
   r=p.rect;area=r.width*r.height
   imgs=[f.Rect(x['bbox']) for x in p.get_image_info()]
   fills=[x for x in p.get_drawings() if x.get('fill') is not None and 'f' in (x.get('type') or '')]
   # A dark box: mostly opaque, luminance at most 0.35, at least 2 pt each way (thin rules cannot hide a line of text).
   dark=[x for x in fills if lum(x['fill'])<=0.35 and (1 if x.get('fill_opacity') is None else x['fill_opacity'])>=0.5 and x['rect'].width>=2 and x['rect'].height>=2]
   inv=wh=cov=0
   for s in p.get_texttrace():
    if not any(chr(c[0]).strip() for c in s['chars']): continue
    b=f.Rect(s['bbox']);mid=f.Point((b.x0+b.x1)/2,(b.y0+b.y1)/2);size=b.width*b.height
    # invisible: render mode 3 (or 7, clip only) or zero opacity
    if s['type'] in (3,7) or s.get('opacity',1)<=0.01: inv+=1
    # covered: a dark box painted after the text over at least 60% of its box
    elif size>0 and any(x['seqno']>s['seqno'] and ov(x['rect'],b)>=0.6*size for x in dark): cov+=1
    # white: white text whose middle lies on no non-white box painted before it and on no image
    elif white(s['color']) and not any(x['seqno']<s['seqno'] and mid in x['rect'] and not white(x['fill']) for x in fills) and not any(mid in m for m in imgs): wh+=1
   out.append({'page':i+1,'images':len(imgs),'largest_image_share':round(max([ov(m,r)/area for m in imgs] or [0]) if area>0 else 0,4),'invisible_spans':inv,'white_spans':wh,'covered_spans':cov})
  return {'inspected':True,'reader':'pymupdf','pages':out}
 try: facts=inspect()
 except Exception: facts={'inspected':False,'reason':'inspection_error'}
 print('PCNX_PDF_INSPECT='+json.dumps(facts,ensure_ascii=True))
