import io,json,sys
src = sys.argv[1]
data = sys.stdin.buffer.read() if src == '-' else None
check = '--inspect' in sys.argv[2:]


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
  elif op == b'INLINE IMAGE' or op == b'Tr' and args[0] in (3, 7):
   return True
  elif not has_text and op in {b'Tj', b'TJ', b"'", b'"', b'S', b's', b'f', b'F', b'f*', b'B', b'B*', b'b', b'b*', b'sh'}:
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
  return (any(a.get_object().get('/Subtype') != '/Link' for a in p.annotations or [])
          or stream is not None and fallback_opaque(stream, p['/Resources'] if '/Resources' in p else {}, has_text))
else:
 f.TOOLS.mupdf_display_errors(False);f.TOOLS.mupdf_display_warnings(False)
 d,read = (f.open(stream=data,filetype='pdf') if data is not None else f.open(src)),lambda p: p.get_text()
 def opaque(p, has_text):
  return p.first_annot is not None or p.first_widget is not None or any(
      not has_text or kind in ('fill-image', 'ignore-text') for kind, _ in p.get_bboxlog())


def page_data(i, p):
 text = read(p)
 result = {'page': i+1, 'text': text}
 if check:
  has_text = bool(text.strip())
  result['coverage'] = 'uninspectable' if opaque(p, has_text) else 'text' if has_text else 'blank'
 return result


if len(d)>200: raise ValueError('Printout exceeds 200-page limit')
print('PCNX_PDF_JSON='+json.dumps([page_data(i,p) for i,p in enumerate(d)],ensure_ascii=True))
