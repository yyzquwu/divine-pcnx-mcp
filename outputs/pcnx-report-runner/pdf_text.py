import io,json,sys
src = sys.argv[1]
check = '--inspect' in sys.argv[2:]
if check:
 limit = 20 * 1024 * 1024
 with (sys.stdin.buffer if src == '-' else open(src, 'rb')) as pdf:
  data = pdf.read(limit + 1)
 if len(data) > limit: raise ValueError('Printout exceeds the PDF size limit')
else:
 data = sys.stdin.buffer.read() if src == '-' else None


def fallback_opaque(stream, resources, has_text, depth=0):
 from pypdf.generic import ContentStream
 if depth >= 24:
  return True
 for args, op in stream.operations:
  if op == b'Do':
   xobj = resources['/XObject'][args[0]]
   if xobj.get('/Subtype') != '/Form' or fallback_opaque(
       ContentStream(xobj, stream.pdf), xobj['/Resources'] if '/Resources' in xobj else resources, has_text, depth+1):
    return True
  elif op in {b'INLINE IMAGE', b'S', b's', b'f', b'F', b'f*', b'B', b'B*', b'b', b'b*', b'sh'} or op == b'Tr' and args[0] in (3, 7):
   return True
  elif op == b'Tf' and resources['/Font'][args[0]].get('/Subtype') == '/Type3':
   return True
  elif not has_text and op in {b'Tj', b'TJ', b"'", b'"'}:
   return True
 return False


try:
 import pymupdf as f
except ModuleNotFoundError as e:
 if e.name != 'pymupdf': raise
 from pypdf import PdfReader
 d = PdfReader(io.BytesIO(data) if data is not None else src).pages
 read = lambda p: p.extract_text() or ''
 def opaque(p, has_text):
  stream = p.get_contents()
  return (bool(p.annotations)
          or stream is not None and fallback_opaque(stream, p['/Resources'] if '/Resources' in p else {}, has_text))
else:
 f.TOOLS.mupdf_display_errors(False);f.TOOLS.mupdf_display_warnings(False)
 d,read = (f.open(stream=data,filetype='pdf') if data is not None else f.open(src)),lambda p: p.get_text()
 def opaque(p, has_text):
  return (bool(p.annot_xrefs()) or any(font[2] == 'Type3' for font in p.get_fonts()) or any(
      not has_text or kind not in ('fill-text', 'stroke-text') for kind, _ in p.get_bboxlog()))


def page_data(i, p):
 text = read(p)
 result = {'page': i+1, 'text': text}
 if check:
  has_text = bool(text.strip())
  result['coverage'] = 'uninspectable' if opaque(p, has_text) else 'text' if has_text else 'blank'
 return result


if len(d)>200: raise ValueError('Printout exceeds 200-page limit')
print('PCNX_PDF_JSON='+json.dumps([page_data(i,p) for i,p in enumerate(d)],ensure_ascii=True))
