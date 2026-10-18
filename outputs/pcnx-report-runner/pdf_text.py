import json,sys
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
