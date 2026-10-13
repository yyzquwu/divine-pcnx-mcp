import pymupdf as fitz,json,sys
fitz.TOOLS.mupdf_display_errors(False);fitz.TOOLS.mupdf_display_warnings(False)
with fitz.open(sys.argv[1]) as d:
 if len(d)>200: raise ValueError('Printout exceeds 200-page limit')
 print('PCNX_PDF_JSON='+json.dumps([{'page':i+1,'text':p.get_text()} for i,p in enumerate(d)],ensure_ascii=True))
